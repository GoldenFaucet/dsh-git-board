/**
 * Durable per-turn workspace checkpoints for real file rollback.
 *
 * The official conversation rewind (dsh-purge) only rewinds the session
 * surface. This module records the files a workspace held at turn start and
 * turn end, so the UI can restore the files that actually changed during that
 * turn. Blobs and manifests live under DSH_HOME/plugin-data, never in the
 * project being snapshotted.
 *
 * Scope is deliberately explicit: regular files and symlinks under the
 * session working directory, excluding dependency/cache/build/VCS directories
 * and files larger than MAX_FILE_BYTES. Rollback applies only the files that
 * differed between the turn-start and turn-end snapshots, and refuses to touch
 * a file that changed again afterwards.
 */
import { createHash } from 'node:crypto'
import {
  access, chmod, lstat, mkdir, readFile, readdir, readlink, rename, rm, stat, symlink, unlink, writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PanelError, badRequest } from './core.js'

const VERSION = 1
const MAX_FILE_BYTES = 8 * 1024 * 1024
const MAX_TOTAL_BYTES = 512 * 1024 * 1024
const MAX_FILES = 20_000
const MAX_CHECKPOINTS = 24
const MAX_LISTED_OMISSIONS = 80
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

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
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

async function capturePath(abs) {
  try {
    const info = await lstat(abs)
    if (info.isSymbolicLink()) return { key: 'link:' + await readlink(abs), entry: { type: 'symlink', target: await readlink(abs) } }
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
    restoredAt: record.restoredAt || null,
    undoneAt: record.undoneAt || null,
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
    const names = (await readdir(dir)).filter((name) => name.endsWith('.json'))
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
  try { names = (await readdir(dir)).filter((name) => name.endsWith('.json')) } catch { return [] }
  const records = []
  for (const name of names) {
    try { records.push(JSON.parse(await readFile(path.join(dir, name), 'utf8'))) } catch { /* skip corrupt */ }
  }
  records.sort((left, right) => (Number(right.createdAt) || 0) - (Number(left.createdAt) || 0))
  return records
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

/** Subscribe to root-session turns; baseline finishes before any tool of that turn runs. */
function installRollback(ctx) {
  if (typeof ctx.on !== 'function') return () => {}
  const offEvent = ctx.on('session/event', (session, event) => {
    if (!session || !event || !isRootSession(session)) return
    const sessionId = String(session.id)
    if (event.type === 'turn/start') {
      const turn = event.data && event.data.turn
      const cwd = resolveCwd(ctx, session)
      if (cwd === null || !Number.isFinite(Number(turn))) return
      const slot = { turn: Number(turn), cwd, promise: null, closePromise: null, record: null, error: null, closed: false }
      activeTurns.set(sessionId, slot)
      const createdAt = Date.now()
      slot.promise = enqueueSession(sessionId, async () => {
        try {
          const before = await captureWorkspace(cwd)
          const record = {
            version: VERSION, id: recordId(slot.turn, createdAt), sessionId, turn: slot.turn, cwd,
            createdAt, baselineAt: Date.now(), closedAt: null, reason: null,
            before, after: null, restoredAt: null, undoneAt: null, error: null,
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
    try { offEvent() } catch { /* ignore */ }
    try { offTools() } catch { /* ignore */ }
  }
}

function requireSessionId(payload) {
  if (typeof payload.sessionId !== 'string' || payload.sessionId.trim() === '') throw badRequest('sessionId is required')
  return payload.sessionId.trim()
}

/** Current rollback availability for the composer indicator. */
async function rollbackStatus(payload) {
  const sessionId = requireSessionId(payload)
  await waitSession(sessionId)
  const records = await listRecords(sessionId)
  const latest = records.find((record) => record.closedAt !== null && record.after !== null && record.after !== undefined && !record.restoredAt) || null
  return {
    sessionId,
    available: latest !== null,
    latest: latest === null ? null : summaryOf(latest),
    checkpoints: records.slice(0, 8).map(summaryOf),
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

async function restoreOneSide(payload, direction) {
  const sessionId = requireSessionId(payload)
  return enqueueSession(sessionId, async () => {
    const records = await listRecords(sessionId)
    const record = direction === 'rollback'
      ? records.find((item) => item.closedAt !== null && item.after !== null && item.after !== undefined && !item.restoredAt)
      : records.find((item) => item.restoredAt && !item.undoneAt)
    if (!record) {
      throw new PanelError(direction === 'rollback' ? 'no-checkpoint' : 'nothing-to-undo', direction === 'rollback'
        ? 'this session has no file checkpoint for a completed turn yet'
        : 'there is no file rollback to undo', 409)
    }
    const cwd = path.resolve(record.cwd)
    const beforeMap = snapshotMap(record.before)
    const afterMap = snapshotMap(record.after)
    const changed = changedPaths(record.before, record.after)
    const expectedMap = direction === 'rollback' ? afterMap : beforeMap
    const desiredMap = direction === 'rollback' ? beforeMap : afterMap
    const conflicts = []
    for (const rel of changed) {
      let actual
      try {
        actual = await capturePath(path.resolve(cwd, rel))
      } catch (error) {
        conflicts.push({ path: rel, reason: messageOf(error) })
        continue
      }
      if (actual.key !== entryKey(expectedMap.get(rel))) conflicts.push({ path: rel, reason: 'changed after the recorded turn' })
    }
    if (conflicts.length > 0) {
      const listed = conflicts.slice(0, 6).map((item) => item.path).join(', ')
      throw new PanelError('rollback-conflict', '这些文件在本轮之后又被修改，未执行回退：' + listed + (conflicts.length > 6 ? ' …' : ''), 409)
    }
    const applied = []
    try {
      for (const rel of changed) {
        await applyDesired(cwd, rel, desiredMap.get(rel))
        applied.push(rel)
      }
    } catch (error) {
      // Put back the side already restored for the paths processed above.
      for (const rel of applied.reverse()) {
        try { await applyDesired(cwd, rel, expectedMap.get(rel)) } catch { /* best effort */ }
      }
      throw error instanceof PanelError ? error : new PanelError('rollback-failed', 'file rollback failed: ' + messageOf(error), 500)
    }
    if (direction === 'rollback') {
      record.restoredAt = Date.now()
      record.undoneAt = null
    } else {
      record.restoredAt = null
      record.undoneAt = Date.now()
    }
    await saveRecord(record)
    return {
      ok: true,
      direction,
      sessionId,
      turn: record.turn,
      checkpointId: record.id,
      changed: changed.length,
      files: changed,
      restored: direction === 'rollback',
    }
  })
}

/** Restore the files changed during the latest completed, not-yet-restored turn. */
function rollbackRestore(payload) { return restoreOneSide(payload, 'rollback') }

/** Undo a rollback, restoring the post-turn side if nothing changed since. */
function rollbackUndo(payload) { return restoreOneSide(payload, 'undo') }

/** Test hook: forget in-memory caches and active slots between temporary stores. */
function resetRollbackMemory() {
  hashCache.clear()
  activeTurns.clear()
  sessionTails.clear()
}

export {
  MAX_FILE_BYTES, EXCLUDED_DIRS,
  installRollback, rollbackStatus, rollbackRestore, rollbackUndo, resetRollbackMemory,
}
