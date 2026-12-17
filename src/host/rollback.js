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
  access, chmod, lstat, mkdir, readFile, readdir, readlink, rename, rm, rmdir, stat, symlink, unlink, writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PanelError, badRequest, messageOf, withRepoLock, lockKeyOf } from './core.js'

const VERSION = 2
const MAX_FILE_BYTES = 8 * 1024 * 1024
const MAX_TOTAL_BYTES = 512 * 1024 * 1024
const MAX_FILES = 20_000
const MAX_CHECKPOINTS = 24
const MAX_LISTED_OMISSIONS = 80
const MAX_HASH_CACHE_ENTRIES = 20_000
const HASH_VERIFY_TTL_MS = 5 * 60 * 1000
const SESSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
const BLOB_GRACE_MS = 10 * 60 * 1000
const GC_THROTTLE_MS = 5 * 60 * 1000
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

/** Absolute path -> stat/hash cache (LRU-capped); avoids rereading unchanged files. */
const hashCache = new Map()
/** One serialized chain per session id. */
const sessionTails = new Map()
/** The active turn of each root session (deleted once turn/end settles). */
const activeTurns = new Map()
/** Sessions whose deriveMessages already filters our rewind markers. */
const wrappedDerive = new WeakSet()
/** Host context bound by installRollback; rollback handlers resolve live sessions through it. */
let rollbackContext = null
/** In-flight GC promise and last completion timestamp for throttling. */
let gcInFlight = null
let lastGcAt = 0

function setHashCache(abs, entry) {
  if (hashCache.has(abs)) hashCache.delete(abs)
  hashCache.set(abs, entry)
  while (hashCache.size > MAX_HASH_CACHE_ENTRIES) {
    const oldest = hashCache.keys().next().value
    if (oldest === undefined) break
    hashCache.delete(oldest)
  }
}

function getHashCache(abs) {
  const entry = hashCache.get(abs)
  if (entry === undefined) return undefined
  hashCache.delete(abs)
  hashCache.set(abs, entry)
  return entry
}

function evictHashesFromCache(deletedHashes) {
  if (deletedHashes.size === 0) return
  for (const [abs, entry] of hashCache) {
    if (deletedHashes.has(entry.hash)) hashCache.delete(abs)
  }
}

function sameWorkspaceRoot(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || left === '' || right === '') return false
  const a = path.resolve(left)
  const b = path.resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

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

async function symlinkIsDir(abs) {
  try {
    const targetInfo = await stat(abs)
    return targetInfo.isDirectory()
  } catch {
    return false
  }
}

async function capturePath(abs) {
  try {
    const info = await lstat(abs)
    if (info.isSymbolicLink()) {
      const target = await readlink(abs)
      const isDir = await symlinkIsDir(abs)
      return { key: 'link:' + target, entry: { type: 'symlink', target, ...(isDir ? { targetIsDir: true } : {}) } }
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
    const cached = getHashCache(abs)
    const now = Date.now()
    if (cached !== undefined && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
      const fresh = typeof cached.verifiedAt === 'number' && (now - cached.verifiedAt) < HASH_VERIFY_TTL_MS
      if (fresh || (await blobExists(blobPath(cached.hash)))) {
        if (!fresh) cached.verifiedAt = now
        files.push({ path: rel, type: 'file', hash: cached.hash, size: cached.size, mode: info.mode & 0o777 })
        totalBytes += info.size
        return
      }
      hashCache.delete(abs)
    }
    const bytes = await readFile(abs)
    const hash = sha256(bytes)
    await storeBlob(hash, bytes)
    setHashCache(abs, { size: info.size, mtimeMs: info.mtimeMs, hash, verifiedAt: now })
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
          const isDir = await symlinkIsDir(abs)
          files.push({ path: rel, type: 'symlink', target, ...(isDir ? { targetIsDir: true } : {}) })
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

function collectSnapshotHashes(snapshot, out) {
  if (!snapshot || !Array.isArray(snapshot.files)) return
  for (const entry of snapshot.files) {
    if (entry && entry.type === 'file' && typeof entry.hash === 'string' && entry.hash !== '') out.add(entry.hash)
  }
}

/**
 * Reclaim expired session checkpoints (preserving rewinds.json) and unreferenced
 * content-addressed blobs older than blobGraceMs. Safe to run concurrently with
 * active turns because in-memory activeTurns references and the grace window
 * protect newly written blobs.
 */
async function collectRollbackGarbage(options = {}) {
  const force = options.force === true
  const now = typeof options.now === 'number' ? options.now : Date.now()
  const retentionMs = typeof options.retentionMs === 'number' ? options.retentionMs : SESSION_RETENTION_MS
  const blobGraceMs = typeof options.blobGraceMs === 'number' ? options.blobGraceMs : BLOB_GRACE_MS
  if (!force && lastGcAt > 0 && (now - lastGcAt) < GC_THROTTLE_MS) {
    return { skipped: true, expiredCheckpoints: 0, deletedBlobs: 0, removedSessionDirs: 0 }
  }
  if (gcInFlight !== null) return gcInFlight
  gcInFlight = (async () => {
    let expiredCheckpoints = 0
    let deletedBlobs = 0
    let removedSessionDirs = 0
    const referenced = new Set()
    for (const slot of activeTurns.values()) {
      if (slot && slot.record) {
        collectSnapshotHashes(slot.record.before, referenced)
        collectSnapshotHashes(slot.record.after, referenced)
      }
    }
    const sessionsRoot = sessionsDir()
    let sessionEntries = []
    try { sessionEntries = await readdir(sessionsRoot, { withFileTypes: true }) } catch { sessionEntries = [] }
    for (const dirent of sessionEntries) {
      if (!dirent.isDirectory()) continue
      const dir = path.join(sessionsRoot, dirent.name)
      let names = []
      try { names = await readdir(dir) } catch { continue }
      let remaining = 0
      for (const name of names) {
        if (name === REWINDS_FILE) { remaining += 1; continue }
        if (!name.endsWith('.json')) { remaining += 1; continue }
        const file = path.join(dir, name)
        let parsed = null
        try { parsed = JSON.parse(await readFile(file, 'utf8')) } catch { parsed = null }
        let mtimeMs = 0
        try { mtimeMs = (await stat(file)).mtimeMs } catch { mtimeMs = 0 }
        const stamp = parsed !== null
          ? Math.max(Number(parsed.closedAt) || 0, Number(parsed.createdAt) || 0, mtimeMs)
          : mtimeMs
        const expired = retentionMs >= 0 && stamp > 0 && (now - stamp) > retentionMs
        const alreadyRewound = parsed !== null && Boolean(parsed.rewoundAt || parsed.restoredAt)
        if (expired || alreadyRewound || parsed === null) {
          try {
            await rm(file, { force: true })
            expiredCheckpoints += 1
          } catch { remaining += 1 }
          continue
        }
        remaining += 1
        collectSnapshotHashes(parsed.before, referenced)
        collectSnapshotHashes(parsed.after, referenced)
      }
      if (remaining === 0) {
        try {
          await rmdir(dir)
          removedSessionDirs += 1
        } catch { /* non-empty or concurrently written */ }
      }
    }
    // Re-collect activeTurns after scanning sessions so any turn started mid-GC stays protected.
    for (const slot of activeTurns.values()) {
      if (slot && slot.record) {
        collectSnapshotHashes(slot.record.before, referenced)
        collectSnapshotHashes(slot.record.after, referenced)
      }
    }
    const blobsRoot = blobsDir()
    const deletedHashes = new Set()
    let buckets = []
    try { buckets = await readdir(blobsRoot, { withFileTypes: true }) } catch { buckets = [] }
    for (const bucket of buckets) {
      if (!bucket.isDirectory()) continue
      const bucketPath = path.join(blobsRoot, bucket.name)
      let blobNames = []
      try { blobNames = await readdir(bucketPath) } catch { continue }
      let kept = 0
      for (const hash of blobNames) {
        if (referenced.has(hash)) { kept += 1; continue }
        const target = path.join(bucketPath, hash)
        let info = null
        try { info = await lstat(target) } catch { continue }
        if (!info.isFile()) { kept += 1; continue }
        if (blobGraceMs > 0 && (now - info.mtimeMs) < blobGraceMs) { kept += 1; continue }
        try {
          await unlink(target)
          deletedBlobs += 1
          deletedHashes.add(hash)
        } catch { kept += 1 }
      }
      if (kept === 0) {
        try { await rmdir(bucketPath) } catch { /* ignore */ }
      }
    }
    evictHashesFromCache(deletedHashes)
    lastGcAt = now
    return { skipped: false, expiredCheckpoints, deletedBlobs, removedSessionDirs }
  })().finally(() => { gcInFlight = null })
  return gcInFlight
}

function scheduleRollbackGc() {
  void collectRollbackGarbage().catch(() => {})
}

async function saveRecord(record) {
  const dir = sessionDir(record.sessionId)
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, record.id + '.json')
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp'
  await writeFile(tmp, JSON.stringify(record, null, 2), 'utf8')
  await rename(tmp, file)
  // Keep the newest active manifests only; pruned checkpoints trigger throttled blob GC.
  let pruned = false
  try {
    const names = (await readdir(dir)).filter((name) => name.endsWith('.json') && name !== REWINDS_FILE)
    if (names.length > MAX_CHECKPOINTS) {
      const active = []
      const staleRewound = []
      for (const name of names) {
        try {
          const parsed = JSON.parse(await readFile(path.join(dir, name), 'utf8'))
          const entry = { name, createdAt: Number(parsed.createdAt) || 0 }
          if (parsed.rewoundAt || parsed.restoredAt) staleRewound.push(entry)
          else active.push(entry)
        } catch {
          staleRewound.push({ name, createdAt: 0 })
        }
      }
      for (const stale of staleRewound) {
        await rm(path.join(dir, stale.name), { force: true })
        pruned = true
      }
      if (active.length > MAX_CHECKPOINTS) {
        active.sort((left, right) => left.createdAt - right.createdAt)
        for (const stale of active.slice(0, Math.max(0, active.length - MAX_CHECKPOINTS))) {
          await rm(path.join(dir, stale.name), { force: true })
          pruned = true
        }
      }
    }
  } catch { /* pruning is best effort */ }
  if (pruned) scheduleRollbackGc()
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
  const startupGcTimer = setTimeout(() => { scheduleRollbackGc() }, 1500)
  if (typeof startupGcTimer.unref === 'function') startupGcTimer.unref()
  const offCreated = ctx.on('session/created', (session) => { wrapSessionDeriveMessages(session) })
  const offEvent = ctx.on('session/event', (session, event) => {
    if (!session || !event || !isRootSession(session)) return
    // Also wrap resumed/lazily loaded sessions that never fired session/created.
    wrapSessionDeriveMessages(session)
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
        } finally {
          if (activeTurns.get(sessionId) === slot) activeTurns.delete(sessionId)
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
    } else {
      // Subagent / side tools sharing a root workspace must also wait for its baseline.
      const execCwd = (exec && typeof exec.cwd === 'string' && exec.cwd !== '')
        ? exec.cwd
        : (exec && exec.session ? resolveCwd(ctx, exec.session) : null)
      for (const candidate of activeTurns.values()) {
        if (candidate.closed || candidate.promise === null) continue
        if (execCwd === null || sameWorkspaceRoot(candidate.cwd, execCwd)) {
          try { await candidate.promise } catch { /* do not block tools */ }
        }
      }
    }
    return next()
  })
  return () => {
    clearTimeout(startupGcTimer)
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

/* ---------- read-only checkpoint file inspection (rollbackTurnFiles / rollbackTurnDiff) ---------- */

const MAX_PATCH_CHARS = 400 * 1024
const DIFF_CONTEXT_LINES = 3
const MAX_DIFF_CELLS = 2_000_000

function completedRecordsOf(records) {
  return records
    .filter((record) => record.closedAt !== null && record.closedAt !== undefined
      && record.after !== null && record.after !== undefined
      && !record.rewoundAt && !record.restoredAt)
    .sort((left, right) => ((Number(right.turn) || 0) - (Number(left.turn) || 0))
      || ((Number(right.createdAt) || 0) - (Number(left.createdAt) || 0)))
}

function checkpointSelectorOf(payload) {
  const source = payload === undefined || payload === null ? {} : payload
  const messageId = typeof source.messageId === 'string' && source.messageId.trim() !== ''
    ? source.messageId.trim() : null
  let turn = null
  if (source.turn !== undefined && source.turn !== null && String(source.turn).trim() !== '') {
    const parsed = Number(source.turn)
    if (!Number.isFinite(parsed) || !Number.isSafeInteger(parsed) || parsed < 0) {
      throw badRequest('turn must be a non-negative integer')
    }
    turn = parsed
  }
  const checkpointId = typeof source.checkpointId === 'string' && source.checkpointId.trim() !== ''
    ? source.checkpointId.trim() : null
  return { messageId, turn, checkpointId }
}

async function resolveCompletedRecord(sessionId, payload) {
  await waitSession(sessionId)
  const completed = completedRecordsOf(await listRecords(sessionId))
  const selector = checkpointSelectorOf(payload)
  let target = null
  if (selector.messageId !== null) target = completed.find((record) => record.messageId === selector.messageId) || null
  else if (selector.turn !== null) target = completed.find((record) => Number(record.turn) === selector.turn) || null
  else if (selector.checkpointId !== null) target = completed.find((record) => record.id === selector.checkpointId) || null
  else target = completed[0] || null
  if (target === null) {
    const selected = selector.messageId !== null || selector.turn !== null || selector.checkpointId !== null
    throw new PanelError(
      'no-checkpoint',
      selected ? 'this checkpoint does not exist for the session' : 'this session has no file checkpoint for a completed turn yet',
      409,
    )
  }
  return target
}

function checkpointPathOf(cwd, rel) {
  if (typeof rel !== 'string' || rel === '') throw new PanelError('rollback-corrupt', 'invalid path in checkpoint', 500)
  const root = path.resolve(cwd)
  const target = path.resolve(root, path.normalize(rel))
  const inside = path.relative(root, target)
  if (inside === '' || inside.startsWith('..') || path.isAbsolute(inside)) {
    throw new PanelError('rollback-corrupt', 'checkpoint path escapes workspace: ' + rel, 500)
  }
  return target
}

async function checkpointPathExists(target) {
  try {
    await lstat(target)
    return true
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return false
    return false
  }
}

function descriptorOf(entry) {
  if (entry === undefined || entry === null) return { exists: false, type: 'absent', size: 0 }
  const out = { exists: true, type: entry.type }
  if (typeof entry.size === 'number') out.size = entry.size
  if (entry.type === 'symlink' && typeof entry.target === 'string') out.target = entry.target
  if (typeof entry.mode === 'number') out.mode = entry.mode
  return out
}

function changeKindOf(before, after) {
  if (before === undefined || before === null) return 'added'
  if (after === undefined || after === null) return 'deleted'
  if (before.type === 'file' && after.type === 'file') return 'modified'
  return 'changed'
}

function gitModeOf(entry) {
  if (entry !== undefined && entry !== null && entry.type === 'symlink') return '120000'
  const mode = entry !== undefined && entry !== null && typeof entry.mode === 'number' ? entry.mode & 0o777 : 0o644
  return (0o100000 | mode).toString(8)
}

/** Resolve a checkpoint's before/after file content for the inline diff viewer. */
async function checkpointContentOf(entry) {
  if (entry === undefined || entry === null) {
    return { present: false, binary: false, text: '', gitMode: '' }
  }
  const gitMode = gitModeOf(entry)
  if (entry.type === 'file') {
    const bytes = await readBlob(entry.hash)
    if (bytes.includes(0)) return { present: true, binary: true, text: null, gitMode }
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      return { present: true, binary: false, text, gitMode }
    } catch {
      return { present: true, binary: true, text: null, gitMode }
    }
  }
  if (entry.type === 'symlink') {
    return { present: true, binary: false, text: String(entry.target), gitMode }
  }
  return { present: true, binary: true, text: null, gitMode }
}

function splitTextLines(text) {
  if (text === '') return []
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** Line edit script ('ctx' | 'del' | 'add') between two texts. */
function lineOpsOf(oldText, newText) {
  const oldLines = splitTextLines(oldText)
  const newLines = splitTextLines(newText)
  const n = oldLines.length
  const m = newLines.length
  const ops = []
  if (n === 0 && m === 0) return ops
  if (n === 0) {
    for (const line of newLines) ops.push({ kind: 'add', text: line })
    return ops
  }
  if (m === 0) {
    for (const line of oldLines) ops.push({ kind: 'del', text: line })
    return ops
  }
  /* A DP table keeps hunks tidy for normal source files; very large files fall
     back to a whole-file replacement hunk so the reader still gets an exact
     before/after patch without allocating an unbounded table. */
  if (n * m > MAX_DIFF_CELLS) {
    for (const line of oldLines) ops.push({ kind: 'del', text: line })
    for (const line of newLines) ops.push({ kind: 'add', text: line })
    return ops
  }
  const width = m + 1
  const table = new Uint32Array((n + 1) * width)
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i * width + j] = oldLines[i] === newLines[j]
        ? table[(i + 1) * width + (j + 1)] + 1
        : Math.max(table[(i + 1) * width + j], table[i * width + (j + 1)])
    }
  }
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ kind: 'ctx', text: oldLines[i] })
      i += 1
      j += 1
    } else if (table[(i + 1) * width + j] >= table[i * width + (j + 1)]) {
      ops.push({ kind: 'del', text: oldLines[i] })
      i += 1
    } else {
      ops.push({ kind: 'add', text: newLines[j] })
      j += 1
    }
  }
  while (i < n) { ops.push({ kind: 'del', text: oldLines[i] }); i += 1 }
  while (j < m) { ops.push({ kind: 'add', text: newLines[j] }); j += 1 }
  return ops
}

function rangeText(start, count) {
  return count === 1 ? String(start) : String(start) + ',' + String(count)
}

/** Build a git-style unified patch that the Git panel's DiffBody can render. */
function unifiedPatchOf(rel, before, after) {
  const head = ['diff --git a/' + rel + ' b/' + rel]
  if (!before.present && after.present) head.push('new file mode ' + after.gitMode)
  if (before.present && !after.present) head.push('deleted file mode ' + before.gitMode)
  if (before.binary || after.binary) {
    const left = before.present ? 'a/' + rel : '/dev/null'
    const right = after.present ? 'b/' + rel : '/dev/null'
    head.push('Binary files ' + left + ' and ' + right + ' differ')
    return head.join('\n') + '\n'
  }
  if (before.present && after.present && before.gitMode !== after.gitMode) {
    head.push('old mode ' + before.gitMode)
    head.push('new mode ' + after.gitMode)
  }
  const ops = lineOpsOf(before.text, after.text)
  if (ops.length === 0) return head.join('\n') + '\n'
  const oldAt = new Array(ops.length + 1)
  const newAt = new Array(ops.length + 1)
  oldAt[0] = 0
  newAt[0] = 0
  for (let index = 0; index < ops.length; index += 1) {
    oldAt[index + 1] = oldAt[index] + (ops[index].kind === 'add' ? 0 : 1)
    newAt[index + 1] = newAt[index] + (ops[index].kind === 'del' ? 0 : 1)
  }
  const changes = []
  for (let index = 0; index < ops.length; index += 1) {
    if (ops[index].kind !== 'ctx') changes.push(index)
  }
  const lines = head.slice()
  lines.push('--- ' + (before.present ? 'a/' + rel : '/dev/null'))
  lines.push('+++ ' + (after.present ? 'b/' + rel : '/dev/null'))
  let cursor = 0
  while (cursor < changes.length) {
    const firstChange = changes[cursor]
    let lastChange = firstChange
    cursor += 1
    while (cursor < changes.length && changes[cursor] - lastChange - 1 <= DIFF_CONTEXT_LINES * 2) {
      lastChange = changes[cursor]
      cursor += 1
    }
    const start = Math.max(0, firstChange - DIFF_CONTEXT_LINES)
    const end = Math.min(ops.length - 1, lastChange + DIFF_CONTEXT_LINES)
    const oldCount = oldAt[end + 1] - oldAt[start]
    const newCount = newAt[end + 1] - newAt[start]
    const oldStart = oldCount === 0 ? oldAt[start] : oldAt[start] + 1
    const newStart = newCount === 0 ? newAt[start] : newAt[start] + 1
    lines.push('@@ -' + rangeText(oldStart, oldCount) + ' +' + rangeText(newStart, newCount) + ' @@')
    for (let index = start; index <= end; index += 1) {
      const op = ops[index]
      const prefix = op.kind === 'ctx' ? ' ' : op.kind === 'del' ? '-' : '+'
      lines.push(prefix + op.text)
    }
  }
  return lines.join('\n') + '\n'
}

/**
 * Read-only: list the files changed by one completed turn checkpoint, with
 * whether each path currently exists in the workspace (for one-click staging).
 */
async function rollbackTurnFiles(payload) {
  const sessionId = requireSessionId(payload)
  const record = await resolveCompletedRecord(sessionId, payload)
  const cwd = path.resolve(String(record.cwd))
  const beforeMap = snapshotMap(record.before)
  const afterMap = snapshotMap(record.after)
  const files = []
  for (const rel of changedPaths(record.before, record.after)) {
    const target = checkpointPathOf(cwd, rel)
    files.push({
      path: rel,
      change: changeKindOf(beforeMap.get(rel), afterMap.get(rel)),
      exists: await checkpointPathExists(target),
      before: descriptorOf(beforeMap.get(rel)),
      after: descriptorOf(afterMap.get(rel)),
    })
  }
  return { sessionId, checkpointId: record.id, checkpoint: summaryOf(record), files }
}

/**
 * Read-only: the before -> after unified patch for one changed file of one
 * completed turn checkpoint. The Git panel's inline diff viewer consumes it.
 */
async function rollbackTurnDiff(payload) {
  const sessionId = requireSessionId(payload)
  const record = await resolveCompletedRecord(sessionId, payload)
  if (payload === null || payload === undefined || typeof payload.path !== 'string' || payload.path.trim() === '') {
    throw badRequest('path is required')
  }
  const rel = payload.path.trim()
  const changed = changedPaths(record.before, record.after)
  if (!changed.includes(rel)) {
    throw new PanelError('no-checkpoint-file', 'this file did not change in the selected checkpoint', 404)
  }
  const cwd = path.resolve(String(record.cwd))
  const beforeEntry = snapshotMap(record.before).get(rel)
  const afterEntry = snapshotMap(record.after).get(rel)
  const before = await checkpointContentOf(beforeEntry)
  const after = await checkpointContentOf(afterEntry)
  const fullPatch = unifiedPatchOf(rel, before, after)
  const truncated = fullPatch.length > MAX_PATCH_CHARS
  return {
    sessionId,
    checkpointId: record.id,
    path: rel,
    change: changeKindOf(beforeEntry, afterEntry),
    exists: await checkpointPathExists(checkpointPathOf(cwd, rel)),
    binary: before.binary || after.binary,
    patch: truncated ? fullPatch.slice(0, MAX_PATCH_CHARS) : fullPatch,
    truncated,
    before: descriptorOf(beforeEntry),
    after: descriptorOf(afterEntry),
  }
}

async function pruneEmptyParents(cwd, fileTarget) {
  const root = path.resolve(cwd)
  let dir = path.dirname(fileTarget)
  while (!sameWorkspaceRoot(dir, root)) {
    const rel = path.relative(root, dir)
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) break
    try {
      await rmdir(dir)
    } catch {
      break
    }
    dir = path.dirname(dir)
  }
}

async function applyDesired(cwd, rel, desired) {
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
    await pruneEmptyParents(cwd, target)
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
    const linkType = process.platform === 'win32'
      ? (desired.targetIsDir === true ? 'junction' : 'file')
      : undefined
    try {
      await symlink(desired.target, target, linkType)
    } catch (error) {
      if (process.platform === 'win32' && error && error.code === 'EPERM') {
        throw new PanelError('rollback-symlink-eperm', '无法在 Windows 上恢复符号链接（需要开发者模式或管理员权限）：' + rel, 409)
      }
      throw error
    }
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
      if (!sameWorkspaceRoot(String(record.cwd), cwd)) {
        throw new PanelError('rollback-root', 'checkpoints span different working directories', 409)
      }
    }

    // Serialize workspace file mutation against Git panel write operations on the same root.
    const executeRewind = async () => {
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
      // Remove rewound manifests so they stop consuming the 24-checkpoint cap and their blobs become GC-eligible.
      const dir = sessionDir(sessionId)
      for (const record of selected) {
        try { await rm(path.join(dir, record.id + '.json'), { force: true }) } catch { /* best effort */ }
      }
      scheduleRollbackGc()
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
    }
    return withRepoLock(lockKeyOf({ cwd }), executeRewind)
  })
}

/** Backward-compatible entry for a single/latest rollback; accepts messageId/turn too. */
function rollbackRestore(payload) { return rollbackToPoint(payload) }

/** Test hook: forget in-memory caches and active slots between temporary stores. */
function resetRollbackMemory() {
  hashCache.clear()
  activeTurns.clear()
  sessionTails.clear()
  lastGcAt = 0
}

export {
  MAX_FILE_BYTES, EXCLUDED_DIRS, REWIND_PREFIX, MAX_HASH_CACHE_ENTRIES,
  installRollback, rollbackStatus, rollbackToPoint, rollbackRestore, resetRollbackMemory,
  rollbackTurnFiles, rollbackTurnDiff,
  wrapSessionDeriveMessages, collectRollbackGarbage,
}
