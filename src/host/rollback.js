/**
 * Durable per-turn workspace checkpoints and precise "undo to this point".
 *
 * Each root-session turn records the workspace before the turn starts and after
 * it ends, together with the turn-opening user message id, text and log seq.
 * Rewinding to a message (or turn) restores the files changed by every turn
 * from the latest down to the target turn after verifying that current content
 * still matches each recorded turn-end snapshot.
 *
 * Conversation truncation uses the DSH Session surface replacement API: an
 * empty marker `user/message` replaces the target message and every later
 * model-visible surface node, so the durable log persists the cut across
 * reloads. Our derive wrapper keeps the marker out of model history, and the
 * persisted rewind ranges tell the client which rendered turns to hide.
 *
 * Blobs and manifests live under DSH_HOME/plugin-data, never in the project
 * being snapshotted.
 */
import { createHash } from 'node:crypto'
import {
  access, chmod, lstat, mkdir, readFile, readdir, readlink, rename, rm, stat, symlink, unlink, writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PanelError, badRequest, messageOf } from './core.js'

const VERSION = 2
const MAX_FILE_BYTES = 8 * 1024 * 1024
const MAX_TOTAL_BYTES = 512 * 1024 * 1024
const MAX_FILES = 20_000
const MAX_CHECKPOINTS = 24
const MAX_LISTED_OMISSIONS = 80
const REWIND_PREFIX = 'board-rewind-'
const REWINDS_FILE = 'rewinds.json'
const EXCLUDED_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', '.tmp', '.cache', '.venv', 'venv', 'env',
  '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.next', '.nuxt',
  '.turbo', '.parcel-cache', '.gradle', 'dist', 'build', 'target', 'coverage',
])
const EXCLUDED_PREFIXES = [
  /^backup-/, /^_profile-backup-/, /^\.plugin-upgrade-backup-/, /^_tmp/, /^_cc_reverse$/, /^_perf$/,
]

/** Absolute path -> stat/hash cache; makes repeated snapshots read only new or changed files. */
const hashCache = new Map()
/** One serialized chain per session id. */
const sessionTails = new Map()
/** The active turn of each root session (started or recently closed). */
const activeTurns = new Map()
/** Sessions whose deriveMessages already filters our rewind markers. */
const wrappedDerive = new WeakSet()
/** Host context bound by installRollback; rollback handlers resolve live sessions through it. */
let rollbackContext = null

function enqueueSession(sessionId, task) {
  const previous = sessionTails.get(sessionId) || Promise.resolve()
  const run = previous.then(task, task)
  const settled = run.then(() => undefined, () => undefined)
  sessionTails.set(sessionId, settled)
  settled.finally(() => {
    if (sessionTails.get(sessionId) === settled) sessionTails.delete(sessionId)
  })
  return run
}

async function waitSession(sessionId) {
  for (;;) {
    const tail = sessionTails.get(sessionId)
    if (tail === undefined) return
    await tail
    if (sessionTails.get(sessionId) === tail || sessionTails.get(sessionId) === undefined) return
  }
}

function rollbackRoot() {
  const home = process.env.DSH_HOME !== undefined && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME
    : path.join(os.homedir(), '.dsh')
  return path.join(home, 'plugin-data', 'dsh-git-board', 'rollback')
}

function blobsDir() { return path.join(rollbackRoot(), 'blobs') }
function sessionsDir() { return path.join(rollbackRoot(), 'sessions') }
function sessionDir(sessionId) {
  return path.join(sessionsDir(), encodeURIComponent(String(sessionId)))
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function blobPath(hash) {
  return path.join(blobsDir(), hash.slice(0, 2), hash)
}

async function blobExists(target) {
  try { await access(target); return true } catch { return false }
}

async function storeBlob(hash, bytes) {
  const target = blobPath(hash)
  if (await blobExists(target)) return
  await mkdir(path.dirname(target), { recursive: true })
  try {
    await writeFile(target, bytes, { flag: 'wx' })
  } catch (error) {
    if (error === null || typeof error !== 'object' || error.code !== 'EEXIST') throw error
  }
}

async function readBlob(hash) {
  if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new PanelError('rollback-corrupt', 'invalid rollback blob id', 500)
  const bytes = await readFile(blobPath(hash))
  if (sha256(bytes) !== hash) throw new PanelError('rollback-corrupt', 'rollback blob failed its integrity check: ' + hash, 500)
  return bytes
}

function entryKey(entry) {
  if (entry === undefined || entry === null) return 'absent'
  if (entry.type === 'file') return 'file:' + entry.hash
  if (entry.type === 'symlink') return 'link:' + entry.target
  return 'other'
}

async function capturePath(abs) {
  try {
    const info = await lstat(abs)
    if (info.isSymbolicLink()) {
      const target = await readlink(abs)
      return { key: 'link:' + target, entry: { type: 'symlink', target } }
    }
    if (!info.isFile()) return { key: 'other', entry: { type: 'other' } }
    if (info.size > MAX_FILE_BYTES) return { key: 'omitted', entry: { type: 'omitted', reason: 'large', size: info.size } }
    const bytes = await readFile(abs)
    const hash = sha256(bytes)
    await storeBlob(hash, bytes)
    return { key: 'file:' + hash, entry: { type: 'file', hash, size: info.size, mode: info.mode & 0o777 } }
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return { key: 'absent', entry: undefined }
    throw error
  }
}

/** Capture every included regular file and symlink under root into the blob store. */
async function captureWorkspace(root) {
  const started = Date.now()
  const files = []
  const omitted = []
  const unreadable = []
  let totalBytes = 0
  let stopped = false

  async function addFile(abs, rel, info) {
    if (files.length >= MAX_FILES) { stopped = true; return }
    if (info.size > MAX_FILE_BYTES) {
      if (omitted.length < MAX_LISTED_OMISSIONS) omitted.push({ path: rel, reason: 'larger than 8 MiB', size: info.size })
      return
    }
    if (totalBytes + info.size > MAX_TOTAL_BYTES) { stopped = true; return }
    const cached = hashCache.get(abs)
    if (cached !== undefined && cached.size === info.size && cached.mtimeMs === info.mtimeMs && (await blobExists(blobPath(cached.hash)))) {
      files.push({ path: rel, type: 'file', hash: cached.hash, size: cached.size, mode: info.mode & 0o777 })
      totalBytes += info.size
      return
    }
    const bytes = await readFile(abs)
    const hash = sha256(bytes)
    await storeBlob(hash, bytes)
    hashCache.set(abs, { size: info.size, mtimeMs: info.mtimeMs, hash })
    files.push({ path: rel, type: 'file', hash, size: info.size, mode: info.mode & 0o777 })
    totalBytes += info.size
  }

  async function walk(dir) {
    if (stopped) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      const rel = path.relative(root, dir).replace(/\\/g, '/') || '.'
      if (unreadable.length < MAX_LISTED_OMISSIONS) unreadable.push({ path: rel, reason: messageOf(error) })
      return
    }
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const dirent of entries) {
      if (stopped) return
      const abs = path.join(dir, dirent.name)
      const rel = path.relative(root, abs).replace(/\\/g, '/')
      if (dirent.isSymbolicLink()) {
        try {
          const target = await readlink(abs)
          files.push({ path: rel, type: 'symlink', target })
        } catch (error) {
          if (unreadable.length < MAX_LISTED_OMISSIONS) unreadable.push({ path: rel, reason: messageOf(error) })
        }
        continue
      }
      if (dirent.isDirectory()) {
        if (EXCLUDED_DIRS.has(dirent.name) || EXCLUDED_PREFIXES.some((pattern) => pattern.test(dirent.name))) continue
        await walk(abs)
        continue
      }
      if (!dirent.isFile()) continue
      try {
        const info = await stat(abs)
        await addFile(abs, rel, info)
      } catch (error) {
        if (unreadable.length < MAX_LISTED_OMISSIONS) unreadable.push({ path: rel, reason: messageOf(error) })
      }
    }
  }

  const rootInfo = await lstat(root)
  if (!rootInfo.isDirectory()) throw new PanelError('rollback-root', 'session working directory is not a directory', 409)
  await walk(root)
  files.sort((left, right) => left.path.localeCompare(right.path))
  return {
    files,
    fileCount: files.length,
    totalBytes,
    omitted,
    unreadable,
    partial: stopped || unreadable.length > 0,
    durationMs: Date.now() - started,
  }
}

function snapshotMap(snapshot) {
  return new Map((snapshot && Array.isArray(snapshot.files) ? snapshot.files : []).map((entry) => [entry.path, entry]))
}

function changedPaths(before, after) {
  const oldMap = snapshotMap(before)
  const newMap = snapshotMap(after)
  const out = []
  for (const key of new Set([...oldMap.keys(), ...newMap.keys()])) {
    if (entryKey(oldMap.get(key)) !== entryKey(newMap.get(key))) out.push(key)
  }
  return out.sort()
}

function summaryOf(record) {
  return {
    id: record.id,
    sessionId: record.sessionId,
    turn: record.turn,
    messageId: record.messageId || null,
    messageText: record.messageText || '',
    messageSeq: Number.isFinite(Number(record.messageSeq)) ? Number(record.messageSeq) : null,
    cwd: record.cwd,
    createdAt: record.createdAt,
    baselineAt: record.baselineAt,
    closedAt: record.closedAt,
    reason: record.reason,
    fileCount: record.before ? record.before.fileCount : 0,
    afterFileCount: record.after ? record.after.fileCount : 0,
    changedCount: record.after ? changedPaths(record.before, record.after).length : 0,
    partial: record.before ? record.before.partial === true : false,
    omittedCount: record.before && Array.isArray(record.before.omitted) ? record.before.omitted.length : 0,
    rewoundAt: record.rewoundAt || null,
    rewindId: record.rewindId || null,
    error: record.error || null,
  }
}

async function saveRecord(record) {
  const dir = sessionDir(record.sessionId)
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, record.id + '.json')
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp'
  await writeFile(tmp, JSON.stringify(record, null, 2), 'utf8')
  await rename(tmp, file)
  // Keep the newest manifests only. Blobs stay content-addressed and are reused.
  try {
    const names = (await readdir(dir)).filter((name) => name.endsWith('.json') && name !== REWINDS_FILE)
    if (names.length > MAX_CHECKPOINTS) {
      const info = []
      for (const name of names) {
        try {
          const parsed = JSON.parse(await readFile(path.join(dir, name), 'utf8'))
          info.push({ name, createdAt: Number(parsed.createdAt) || 0 })
        } catch { /* ignore corrupt */ }
      }
      info.sort((left, right) => left.createdAt - right.createdAt)
      for (const stale of info.slice(0, Math.max(0, info.length - MAX_CHECKPOINTS))) {
        await rm(path.join(dir, stale.name), { force: true })
      }
    }
  } catch { /* pruning is best effort */ }
}

async function listRecords(sessionId) {
  const dir = sessionDir(sessionId)
  let names = []
  try { names = (await readdir(dir)).filter((name) => name.endsWith('.json') && name !== REWINDS_FILE) } catch { return [] }
  const records = []
  for (const name of names) {
    try { records.push(JSON.parse(await readFile(path.join(dir, name), 'utf8'))) } catch { /* skip corrupt */ }
  }
  records.sort((left, right) => ((Number(right.createdAt) || 0) - (Number(left.createdAt) || 0))
    || ((Number(right.turn) || 0) - (Number(left.turn) || 0)))
  return records
}

async function readRewinds(sessionId) {
  try {
    const parsed = JSON.parse(await readFile(path.join(sessionDir(sessionId), REWINDS_FILE), 'utf8'))
    return Array.isArray(parsed) ? parsed.filter((entry) => entry !== null && typeof entry === 'object') : []
  } catch { return [] }
}

async function writeRewinds(sessionId, rewinds) {
  const dir = sessionDir(sessionId)
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, REWINDS_FILE)
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp'
  await writeFile(tmp, JSON.stringify(rewinds, null, 2), 'utf8')
  await rename(tmp, file)
}

function hiddenRangesFromRewinds(rewinds) {
  const ranges = []
  for (const entry of rewinds) {
    const start = Number(entry.targetTurn)
    const end = Number(entry.throughTurn)
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) continue
    ranges.push([start, end])
  }
  ranges.sort((left, right) => left[0] - right[0] || left[1] - right[1])
  const merged = []
  for (const range of ranges) {
    const last = merged[merged.length - 1]
    if (last !== undefined && range[0] <= last[1] + 1) last[1] = Math.max(last[1], range[1])
    else merged.push([range[0], range[1]])
  }
  return merged
}

function hiddenTurnsFromRewinds(rewinds) {
  const out = []
  for (const [start, end] of hiddenRangesFromRewinds(rewinds)) {
    for (let turn = start; turn <= end && out.length < 1000; turn += 1) out.push(turn)
  }
  return out
}

function resolveCwd(ctx, session) {
  let cwd = session && session.header ? session.header.cwd : undefined
  try {
    const service = ctx.get('workingDirectory')
    const current = service && typeof service.get === 'function' ? service.get(session) : undefined
    if (typeof current === 'string' && current !== '') cwd = current
  } catch { /* optional service */ }
  return typeof cwd === 'string' && cwd.trim() !== '' ? path.resolve(cwd) : null
}

function isRootSession(session) {
  const header = session && session.header ? session.header : {}
  if (header.origin === 'subagent' || header.origin === 'side') return false
  if (Number(header.delegationDepth || 0) > 0) return false
  return true
}

function recordId(turn, createdAt) {
  return String(createdAt).padStart(13, '0') + '-t' + String(turn).padStart(4, '0')
}

function userTextOf(event) {
  const data = event && event.data ? event.data : {}
  const content = data.content
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!block) continue
    if (typeof block === 'string') { parts.push(block); continue }
    if (block.type === 'text' || typeof block.text === 'string') parts.push(String(block.text === undefined || block.text === null ? '' : block.text))
  }
  return parts.join('').trim()
}

function isHumanPromptEvent(event) {
  if (!event || event.type !== 'user/message') return false
  if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') return false
  const source = event.data && event.data.source ? event.data.source : {}
  if (source.kind !== undefined && source.kind !== 'user') return false
  return userTextOf(event) !== ''
}

function isBoardRewindMessage(message) {
  return message !== null && message !== undefined && typeof message.id === 'string' && message.id.startsWith(REWIND_PREFIX)
}

function wrapSessionDeriveMessages(session) {
  if (!session || typeof session.deriveMessages !== 'function' || wrappedDerive.has(session)) return
  const original = session.deriveMessages.bind(session)
  const wrapped = function deriveMessagesWithoutBoardRewinds() {
    const messages = original()
    if (!Array.isArray(messages)) return []
    return messages.filter((message) => !isBoardRewindMessage(message))
  }
  try {
    session.deriveMessages = wrapped
    wrappedDerive.add(session)
  } catch { /* frozen host object: nothing else we can do */ }
}

function serviceOf(ctx, name) {
  try {
    return ctx !== undefined && ctx !== null && typeof ctx.get === 'function' ? ctx.get(name) : undefined
  } catch { return undefined }
}

function resolveLiveSession(ctx, sessionId) {
  const sessions = serviceOf(ctx, 'sessions')
  if (!sessions || typeof sessions.get !== 'function') return { sessions: null, session: null }
  try { return { sessions, session: sessions.get(sessionId) || null } } catch { return { sessions, session: null } }
}

async function readSessionEvents(session) {
  try {
    if (session && typeof session.readEvents === 'function') {
      const events = await session.readEvents()
      if (Array.isArray(events)) return events
    }
  } catch { /* fall through */ }
  try {
    if (session && typeof session.snapshotEvents === 'function') {
      const events = session.snapshotEvents()
      if (Array.isArray(events)) return events
      if (events && typeof events[Symbol.iterator] === 'function') return [...events]
    }
  } catch { /* fall through */ }
  return []
}

function openTurnOf(events) {
  let open = null
  for (const event of events) {
    if (!event) continue
    if (event.type === 'turn/start') open = event.data && event.data.turn !== undefined ? event.data.turn : 0
    else if (event.type === 'turn/end') {
      if (open === null || event.data === undefined || event.data.turn === open) open = null
    }
  }
  return open
}

function invalidateDerivedCache(session) {
  if (!session) return
  try { session.derived = [] } catch { /* ignore */ }
  try { session.derivedNodes = 0 } catch { /* ignore */ }
  try { session.derivedGeneration = -1 } catch { /* ignore */ }
}

function resetRequestSeries(ctx, sessionId) {
  const agents = serviceOf(ctx, 'agents')
  let agent
  try {
    agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
    if (agent === undefined && agents && typeof agents.agent === 'function') agent = agents.agent(sessionId)
  } catch { agent = undefined }
  if (!agent) return
  try { agent.requestHeaderLogged = false } catch { /* ignore */ }
  try { agent.requestSurfaceGeneration = -1 } catch { /* ignore */ }
  try { agent.frozenMessages?.clear?.() } catch { /* ignore */ }
}

function findTargetMessageEvent(events, targetRecord) {
  const messageId = typeof targetRecord.messageId === 'string' && targetRecord.messageId !== '' ? targetRecord.messageId : null
  if (messageId !== null) {
    const byId = events.find((event) => event && event.type === 'user/message'
      && event.data && event.data.id === messageId)
    if (byId !== undefined) return byId
  }
  const seq = Number(targetRecord.messageSeq)
  if (Number.isSafeInteger(seq) && seq >= 0) {
    const bySeq = events.find((event) => event && Number(event.seq) === seq)
    if (bySeq !== undefined) return bySeq
  }
  const turn = Number(targetRecord.turn)
  if (Number.isSafeInteger(turn)) {
    let currentTurn = null
    for (const event of events) {
      if (!event) continue
      if (event.type === 'turn/start') currentTurn = event.data ? event.data.turn : null
      else if (event.type === 'turn/end' && currentTurn === turn) currentTurn = null
      else if (currentTurn === turn && isHumanPromptEvent(event)) return event
    }
  }
  return null
}

/**
 * Append a surface replacement marker that removes the target user message and
 * every later model-visible node from the session. The append-only log keeps
 * the original events; the durable marker persists the cut across reloads.
 */
async function truncateSessionAt(ctx, sessionId, targetRecord) {
  const { sessions, session } = resolveLiveSession(ctx, sessionId)
  if (session === null) throw new PanelError('session-unavailable', '无法截断对话：找不到当前会话', 409)
  const events = await readSessionEvents(session)
  if (openTurnOf(events) !== null) throw new PanelError('turn-in-progress', '当前回合仍在进行，无法回退', 409)
  const targetEvent = findTargetMessageEvent(events, targetRecord)
  if (targetEvent === null) throw new PanelError('session-truncate-failed', '目标用户消息不在当前会话记录中', 409)
  const nodes = session.surface && Array.isArray(session.surface.nodes)
    ? session.surface.nodes.map((seq) => Number(seq))
    : null
  if (nodes === null || nodes.length === 0) throw new PanelError('session-truncate-failed', '当前会话缺少消息表面，无法截断', 409)
  const targetSeq = Number(targetEvent.seq)
  const startIdx = nodes.indexOf(targetSeq)
  if (startIdx < 0) throw new PanelError('session-truncate-failed', '目标消息已不在当前对话表面上', 409)
  if (startIdx === 0) {
    const head = events.find((event) => event && Number(event.seq) === nodes[0])
    if (head && head.type === 'system/message') throw new PanelError('session-truncate-failed', '不能截断系统提示', 409)
  }
  const endSeq = nodes[nodes.length - 1]
  const shadowed = nodes.slice(startIdx)
  if (shadowed.length === 0) throw new PanelError('session-truncate-failed', '目标消息范围为空', 409)
  const markerId = REWIND_PREFIX + Date.now().toString(36) + '-' + shadowed.length
  const markerData = { id: markerId, role: 'user', content: [], source: { kind: 'user' } }
  let marker
  try {
    marker = session.append('user/message', markerData, {
      surfaceOp: { op: 'replace', startSeq: targetSeq, endSeq: endSeq },
      sourceEventSeqs: shadowed,
    })
  } catch (error) {
    throw new PanelError('session-truncate-failed', '截断会话失败：' + messageOf(error), 409)
  }
  const afterNodes = session.surface && Array.isArray(session.surface.nodes)
    ? session.surface.nodes.map((seq) => Number(seq))
    : null
  if (afterNodes !== null && afterNodes.includes(targetSeq)) {
    throw new PanelError('session-truncate-failed', '截断后目标消息仍在会话表面上', 409)
  }
  wrapSessionDeriveMessages(session)
  invalidateDerivedCache(session)
  resetRequestSeries(ctx, sessionId)
  if (sessions && typeof sessions.flush === 'function') {
    try { await sessions.flush(session) } catch { /* next durable checkpoint retries buffered events */ }
  }
  return {
    markerId,
    markerSeq: marker && Number.isFinite(Number(marker.seq)) ? Number(marker.seq) : null,
    startSeq: targetSeq,
    endSeq,
    shadowedCount: shadowed.length,
  }
}

function attachPromptToSlot(sessionId, event) {
  const slot = activeTurns.get(sessionId)
  if (slot === undefined || slot.closed || slot.messageId !== null) return
  const messageId = event.data && typeof event.data.id === 'string' && event.data.id !== '' ? event.data.id : null
  if (messageId === null) return
  slot.messageId = messageId
  slot.messageText = userTextOf(event)
  slot.messageSeq = Number.isFinite(Number(event.seq)) ? Number(event.seq) : null
  if (slot.record !== null) {
    slot.record.messageId = slot.messageId
    slot.record.messageText = slot.messageText
    slot.record.messageSeq = slot.messageSeq
    enqueueSession(sessionId, async () => {
      try { await saveRecord(slot.record) } catch { /* final turn/end save retries */ }
    })
  }
}

/** Subscribe to root-session turns; baseline finishes before any tool of that turn runs. */
function installRollback(ctx) {
  if (typeof ctx.on !== 'function') return () => {}
  rollbackContext = ctx
  const wrapExisting = () => {
    const sessions = serviceOf(ctx, 'sessions')
    if (!sessions || typeof sessions.list !== 'function') return
    try {
      for (const session of sessions.list()) wrapSessionDeriveMessages(session)
    } catch { /* optional service */ }
  }
  wrapExisting()
  const offCreated = ctx.on('session/created', (session) => { wrapSessionDeriveMessages(session) })
  const offEvent = ctx.on('session/event', (session, event) => {
    if (!session || !event || !isRootSession(session)) return
    const sessionId = String(session.id)
    if (event.type === 'user/message') {
      if (isHumanPromptEvent(event)) attachPromptToSlot(sessionId, event)
      return
    }
    if (event.type === 'turn/start') {
      const turn = event.data && event.data.turn
      const cwd = resolveCwd(ctx, session)
      if (cwd === null || !Number.isFinite(Number(turn))) return
      const slot = {
        turn: Number(turn), cwd, promise: null, closePromise: null, record: null, error: null, closed: false,
        messageId: null, messageText: '', messageSeq: null,
      }
      activeTurns.set(sessionId, slot)
      const createdAt = Date.now()
      slot.promise = enqueueSession(sessionId, async () => {
        try {
          const before = await captureWorkspace(cwd)
          const record = {
            version: VERSION, id: recordId(slot.turn, createdAt), sessionId, turn: slot.turn, cwd,
            messageId: slot.messageId, messageText: slot.messageText, messageSeq: slot.messageSeq,
            createdAt, baselineAt: Date.now(), closedAt: null, reason: null,
            before, after: null, restoredAt: null, undoneAt: null, rewoundAt: null, rewindId: null, error: null,
          }
          await saveRecord(record)
          slot.record = record
          return record
        } catch (error) {
          slot.error = messageOf(error)
          throw error
        }
      })
      slot.promise.catch(() => {})
      return
    }
    if (event.type === 'turn/end') {
      const slot = activeTurns.get(sessionId)
      const turn = event.data && event.data.turn
      if (!slot || slot.turn !== Number(turn) || slot.closed) return
      slot.closed = true
      slot.closePromise = enqueueSession(sessionId, async () => {
        let record
        try { record = await slot.promise } catch { return null }
        if (!record) return null
        try {
          const after = await captureWorkspace(slot.cwd)
          record.after = after
          record.closedAt = Date.now()
          record.reason = event.data && event.data.reason ? event.data.reason.kind || null : null
          await saveRecord(record)
          return record
        } catch (error) {
          record.error = 'after snapshot: ' + messageOf(error)
          await saveRecord(record).catch(() => {})
          return null
        }
      })
      slot.closePromise.catch(() => {})
    }
  })
  const offTools = ctx.on('tools/pre-execute', async (exec, next) => {
    const sessionId = exec && exec.agent && exec.agent.id ? String(exec.agent.id) : ''
    const slot = activeTurns.get(sessionId)
    if (slot !== undefined && !slot.closed && slot.promise !== null) {
      try { await slot.promise } catch { /* a failed baseline records no checkpoint; do not block tools */ }
    }
    return next()
  })
  return () => {
    if (rollbackContext === ctx) rollbackContext = null
    try { offCreated() } catch { /* ignore */ }
    try { offEvent() } catch { /* ignore */ }
    try { offTools() } catch { /* ignore */ }
  }
}

function requireSessionId(payload) {
  if (typeof payload.sessionId !== 'string' || payload.sessionId.trim() === '') throw badRequest('sessionId is required')
  return payload.sessionId.trim()
}

/** Current rollback availability and the persisted hidden conversation ranges. */
async function rollbackStatus(payload) {
  const sessionId = requireSessionId(payload)
  await waitSession(sessionId)
  const records = await listRecords(sessionId)
  const rewinds = await readRewinds(sessionId)
  const open = records.find((record) => record.closedAt !== null && record.after !== null && record.after !== undefined
    && !record.rewoundAt && !record.restoredAt) || null
  return {
    sessionId,
    available: open !== null,
    latest: open === null ? null : summaryOf(open),
    checkpoints: records.slice(0, 8).map(summaryOf),
    hiddenTurns: hiddenTurnsFromRewinds(rewinds),
    hiddenRanges: hiddenRangesFromRewinds(rewinds),
  }
}

async function applyDesired(cwd, rel, desired, root) {
  const normalized = path.normalize(rel)
  if (normalized === '' || normalized.startsWith('..') || path.isAbsolute(normalized)) throw new PanelError('rollback-corrupt', 'invalid path in checkpoint: ' + rel, 500)
  const target = path.resolve(cwd, normalized)
  const inside = path.relative(cwd, target)
  if (inside === '' || inside.startsWith('..') || path.isAbsolute(inside)) throw new PanelError('rollback-corrupt', 'checkpoint path escapes workspace: ' + rel, 500)
  let current = null
  try { current = await lstat(target) } catch (error) { if (!(error && error.code === 'ENOENT')) throw error }
  if (desired === undefined) {
    if (current === null) return
    if (current.isDirectory()) throw new PanelError('rollback-conflict', 'expected a missing file but found a directory: ' + rel, 409)
    await unlink(target)
    return
  }
  if (desired.type === 'file') {
    const bytes = await readBlob(desired.hash)
    await mkdir(path.dirname(target), { recursive: true })
    if (current !== null && current.isSymbolicLink()) await unlink(target)
    if (current !== null && current.isDirectory()) throw new PanelError('rollback-conflict', 'expected a file but found a directory: ' + rel, 409)
    await writeFile(target, bytes)
    try { await chmod(target, desired.mode & 0o777) } catch { /* Windows ACLs may not map POSIX mode */ }
    return
  }
  if (desired.type === 'symlink') {
    if (current !== null) {
      if (current.isDirectory()) throw new PanelError('rollback-conflict', 'expected a symlink but found a directory: ' + rel, 409)
      await unlink(target)
    }
    await mkdir(path.dirname(target), { recursive: true })
    await symlink(desired.target, target)
    return
  }
  throw new PanelError('rollback-corrupt', 'unsupported checkpoint entry for ' + rel, 500)
}

/**
 * Restore the workspace from the latest completed turn back through the target
 * message/turn, then truncate the conversation surface at that user message.
 * A conversation truncation failure rolls the restored files back.
 */
async function rollbackToPoint(payload) {
  const sessionId = requireSessionId(payload)
  const ctx = rollbackContext
  const targetMessageId = typeof payload.messageId === 'string' && payload.messageId.trim() !== ''
    ? payload.messageId.trim() : null
  let targetTurn = null
  if (payload.turn !== undefined && payload.turn !== null && String(payload.turn).trim() !== '') {
    const parsed = Number(payload.turn)
    if (!Number.isFinite(parsed) || !Number.isSafeInteger(parsed) || parsed < 0) throw badRequest('turn must be a non-negative integer')
    targetTurn = parsed
  }
  const checkpointId = typeof payload.checkpointId === 'string' && payload.checkpointId.trim() !== ''
    ? payload.checkpointId.trim() : null
  return enqueueSession(sessionId, async () => {
    const records = await listRecords(sessionId)
    const completed = records.filter((record) => record.closedAt !== null && record.after !== null
      && record.after !== undefined && !record.rewoundAt && !record.restoredAt)
    completed.sort((left, right) => ((Number(right.turn) || 0) - (Number(left.turn) || 0))
      || ((Number(right.createdAt) || 0) - (Number(left.createdAt) || 0)))
    let target = null
    if (targetMessageId !== null) target = completed.find((record) => record.messageId === targetMessageId) || null
    else if (targetTurn !== null) target = completed.find((record) => Number(record.turn) === targetTurn) || null
    else if (checkpointId !== null) target = completed.find((record) => record.id === checkpointId) || null
    else target = completed[0] || null
    if (target === null) {
      if (targetMessageId !== null || targetTurn !== null || checkpointId !== null) {
        throw new PanelError('no-checkpoint', 'this message has no file checkpoint for rollback', 409)
      }
      throw new PanelError('no-checkpoint', 'this session has no file checkpoint for a completed turn yet', 409)
    }
    const active = activeTurns.get(sessionId)
    if (active !== undefined && !active.closed) throw new PanelError('turn-in-progress', '当前回合仍在进行，无法回退', 409)
    const latest = completed[0]
    const selected = completed.filter((record) => Number(record.turn) >= Number(target.turn))
    const cwd = path.resolve(String(latest.cwd || target.cwd))
    for (const record of selected) {
      if (path.resolve(String(record.cwd)) !== cwd) {
        throw new PanelError('rollback-root', 'checkpoints span different working directories', 409)
      }
    }

    const virtual = new Map()
    const touched = []
    const conflicts = []
    const seenConflict = new Set()
    for (const record of selected) {
      const beforeMap = snapshotMap(record.before)
      const afterMap = snapshotMap(record.after)
      for (const rel of changedPaths(record.before, record.after)) {
        let state = virtual.get(rel)
        if (state === undefined) {
          let actual
          try {
            actual = await capturePath(path.resolve(cwd, rel))
          } catch (error) {
            if (!seenConflict.has(rel)) {
              seenConflict.add(rel)
              conflicts.push({ path: rel, turn: record.turn, reason: messageOf(error) })
            }
            continue
          }
          state = { key: actual.key, entry: actual.entry, originalEntry: actual.entry }
        }
        if (state.key !== entryKey(afterMap.get(rel))) {
          if (!seenConflict.has(rel)) {
            seenConflict.add(rel)
            conflicts.push({ path: rel, turn: record.turn, reason: 'changed after the recorded turn' })
          }
          continue
        }
        state.key = entryKey(beforeMap.get(rel))
        state.entry = beforeMap.get(rel)
        if (!virtual.has(rel)) touched.push(rel)
        virtual.set(rel, state)
      }
    }
    if (conflicts.length > 0) {
      const listed = conflicts.slice(0, 6).map((item) => item.path).join(', ')
      throw new PanelError('rollback-conflict', '这些文件在回退范围之后又被修改，未执行回退：' + listed + (conflicts.length > 6 ? ' …' : ''), 409)
    }

    const files = touched.slice().sort()
    const applied = []
    try {
      for (const rel of files) {
        await applyDesired(cwd, rel, virtual.get(rel).entry)
        applied.push(rel)
      }
    } catch (error) {
      for (const rel of applied.reverse()) {
        try { await applyDesired(cwd, rel, virtual.get(rel).originalEntry) } catch { /* best effort */ }
      }
      throw error instanceof PanelError ? error : new PanelError('rollback-failed', 'file rollback failed: ' + messageOf(error), 500)
    }

    let truncation
    try {
      truncation = await truncateSessionAt(ctx, sessionId, target)
    } catch (error) {
      for (const rel of files.slice().reverse()) {
        try { await applyDesired(cwd, rel, virtual.get(rel).originalEntry) } catch { /* best effort */ }
      }
      throw new PanelError(
        'rollback-truncate-failed',
        '会话截断失败，已撤销文件回退：' + messageOf(error),
        error instanceof PanelError ? error.status : 500,
      )
    }

    const now = Date.now()
    const rewindId = 'rewind-' + now.toString(36) + '-' + String(target.turn)
    for (const record of selected) {
      record.rewoundAt = now
      record.rewindId = rewindId
      await saveRecord(record)
    }
    const rewinds = await readRewinds(sessionId)
    rewinds.push({
      id: rewindId,
      targetTurn: Number(target.turn),
      throughTurn: Number(latest.turn),
      messageId: target.messageId || null,
      messageSeq: truncation.startSeq,
      text: target.messageText || '',
      markerId: truncation.markerId,
      at: now,
    })
    await writeRewinds(sessionId, rewinds)
    return {
      ok: true,
      direction: 'rollback',
      sessionId,
      restored: true,
      truncated: true,
      turn: target.turn,
      messageId: target.messageId || null,
      messageSeq: truncation.startSeq,
      checkpointId: target.id,
      checkpointIds: selected.map((record) => record.id),
      changed: files.length,
      files,
      text: target.messageText || '',
      markerId: truncation.markerId,
      hiddenTurns: hiddenTurnsFromRewinds(rewinds),
      hiddenRanges: hiddenRangesFromRewinds(rewinds),
    }
  })
}

/** Backward-compatible entry for a single/latest rollback; accepts messageId/turn too. */
function rollbackRestore(payload) { return rollbackToPoint(payload) }

/** Test hook: forget in-memory caches and active slots between temporary stores. */
function resetRollbackMemory() {
  hashCache.clear()
  activeTurns.clear()
  sessionTails.clear()
}

export {
  MAX_FILE_BYTES, EXCLUDED_DIRS, REWIND_PREFIX,
  installRollback, rollbackStatus, rollbackToPoint, rollbackRestore, resetRollbackMemory,
  wrapSessionDeriveMessages,
}
