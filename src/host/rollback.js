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
import * as shadowGit from './shadow-git.js'

const VERSION = 2
const MAX_FILE_BYTES = 8 * 1024 * 1024
const MAX_TOTAL_BYTES = 512 * 1024 * 1024
const MAX_FILES = 20_000
const DEFAULT_MAX_CHECKPOINTS = 24
const DEFAULT_RETENTION_DAYS = 30
const MIN_MAX_CHECKPOINTS = 5
const MAX_MAX_CHECKPOINTS = 100
const MIN_RETENTION_DAYS = 1
const MAX_RETENTION_DAYS = 365
const DAY_MS = 24 * 60 * 60 * 1000
const MAX_LISTED_OMISSIONS = 80
const MAX_HASH_CACHE_ENTRIES = 20_000
const HASH_VERIFY_TTL_MS = 5 * 60 * 1000
const BLOB_GRACE_MS = 10 * 60 * 1000
const GC_THROTTLE_MS = 5 * 60 * 1000
const STORAGE_CACHE_TTL_MS = 30000
const MANIFEST_READ_BATCH_SIZE = 24
const REWIND_PREFIX = 'board-rewind-'
const REWINDS_FILE = 'rewinds.json'
const CONFIG_FILE = 'config.json'
const DEFAULT_ROLLBACK_CONFIG = Object.freeze({
  maxCheckpoints: DEFAULT_MAX_CHECKPOINTS,
  retentionDays: DEFAULT_RETENTION_DAYS,
})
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
/** Small mtime-validated cache for rollback config.json. */
let configCache = null
/** Cached storageInfo() result: { value, at } with a dirty flag and a shared refresh promise. */
let storageCache = null
let storageDirty = true
let storageRefreshPromise = null
/** Bumped on every mutation so an in-flight refresh never clears a newer dirty flag. */
let storageEpoch = 0
/** Parsed manifest summary cache: file -> { mtimeMs, size, record, summary }. */
const manifestCache = new Map()

function markStorageDirty() {
  storageDirty = true
  storageEpoch += 1
}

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

function workspaceRootKey(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed === '') return ''
  const resolved = path.resolve(trimmed)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function sameWorkspaceRoot(left, right) {
  const a = workspaceRootKey(left)
  const b = workspaceRootKey(right)
  return a !== '' && a === b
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
function shadowRoot() { return path.join(rollbackRoot(), 'shadow-git') }
function configPath() { return path.join(rollbackRoot(), CONFIG_FILE) }
function sessionDir(sessionId) {
  return path.join(sessionsDir(), encodeURIComponent(String(sessionId)))
}

/* ---------- retention config (config.json) ---------- */

function normalizeStoredConfig(raw) {
  const out = { maxCheckpoints: DEFAULT_MAX_CHECKPOINTS, retentionDays: DEFAULT_RETENTION_DAYS }
  if (raw !== null && typeof raw === 'object') {
    if (Number.isInteger(raw.maxCheckpoints) && raw.maxCheckpoints >= MIN_MAX_CHECKPOINTS && raw.maxCheckpoints <= MAX_MAX_CHECKPOINTS) out.maxCheckpoints = raw.maxCheckpoints
    if (Number.isInteger(raw.retentionDays) && raw.retentionDays >= MIN_RETENTION_DAYS && raw.retentionDays <= MAX_RETENTION_DAYS) out.retentionDays = raw.retentionDays
  }
  return out
}

async function loadConfig() {
  const file = configPath()
  let info = null
  try { info = await stat(file) } catch { return { ...DEFAULT_ROLLBACK_CONFIG } }
  if (configCache !== null && configCache.file === file && configCache.mtimeMs === info.mtimeMs && configCache.size === info.size) {
    return { maxCheckpoints: configCache.value.maxCheckpoints, retentionDays: configCache.value.retentionDays }
  }
  let parsed = null
  try { parsed = JSON.parse(await readFile(file, 'utf8')) } catch { parsed = null }
  const value = normalizeStoredConfig(parsed)
  configCache = { file, mtimeMs: info.mtimeMs, size: info.size, value }
  return { maxCheckpoints: value.maxCheckpoints, retentionDays: value.retentionDays }
}

async function saveConfigValue(value) {
  const file = configPath()
  await mkdir(rollbackRoot(), { recursive: true })
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp'
  await writeFile(tmp, JSON.stringify(value, null, 2), 'utf8')
  await rename(tmp, file)
  try {
    const info = await stat(file)
    configCache = { file, mtimeMs: info.mtimeMs, size: info.size, value: { ...value } }
  } catch { configCache = null }
}

/* ---------- engine-aware record helpers ---------- */

function recordEngine(record) {
  return record !== null && record !== undefined && record.engine === 'shadow-git' ? 'shadow-git' : 'file-blobs'
}

function isShadowRecord(record) { return recordEngine(record) === 'shadow-git' }

function recordHasAfter(record) {
  if (isShadowRecord(record)) {
    return typeof record.beforeCommit === 'string' && record.beforeCommit !== ''
      && typeof record.afterCommit === 'string' && record.afterCommit !== ''
  }
  return record.after !== null && record.after !== undefined
}

function isCompletedRecord(record) {
  return record !== null && record !== undefined && record.closedAt !== null && record.closedAt !== undefined
    && recordHasAfter(record)
}

function isActiveRecord(record) {
  return isCompletedRecord(record) && !record.rewoundAt && !record.restoredAt
}

function safeRefSegment(value) {
  const encoded = encodeURIComponent(String(value))
  const replaced = encoded.replace(/[.!~*'()@]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'))
  return replaced === '' ? '_' : replaced
}

function shadowAvailable() {
  try {
    return Promise.resolve(shadowGit.isGitAvailable()).then((value) => value === true, () => false)
  } catch { return Promise.resolve(false) }
}

async function shadowBufferAt(shadowRootDir, cwd, commit, rel) {
  const bytes = await shadowGit.readFileAtCommit(shadowRootDir, cwd, commit, rel)
  if (bytes === null || bytes === undefined) return null
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
}

function shadowRefsOf(record) {
  const refs = []
  if (typeof record.beforeRef === 'string' && record.beforeRef !== '') refs.push(record.beforeRef)
  if (typeof record.afterRef === 'string' && record.afterRef !== '') refs.push(record.afterRef)
  return refs
}

async function releaseRecordRefsBestEffort(record) {
  if (!isShadowRecord(record)) return
  if (typeof record.cwd !== 'string' || record.cwd === '') return
  const cwd = path.resolve(record.cwd)
  for (const ref of shadowRefsOf(record)) {
    try { await shadowGit.deleteRef(shadowRoot(), cwd, ref) } catch { /* best effort */ }
  }
}

async function gcShadowForRecordsBestEffort(records) {
  const workspaces = new Set()
  for (const record of records) {
    if (record && isShadowRecord(record) && typeof record.cwd === 'string' && record.cwd !== '') workspaces.add(path.resolve(record.cwd))
  }
  for (const workspace of workspaces) {
    try { await shadowGit.gcShadow(shadowRoot(), workspace) } catch { /* best effort */ }
  }
}

async function gcShadowForWorkspacesBestEffort(workspaces) {
  for (const workspace of workspaces) {
    try { await shadowGit.gcShadow(shadowRoot(), workspace) } catch { /* best effort */ }
  }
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

function snapshotFootprintBytes(record) {
  const seen = new Set()
  let total = 0
  for (const snapshot of [record.before, record.after]) {
    if (!snapshot || !Array.isArray(snapshot.files)) continue
    for (const entry of snapshot.files) {
      if (!entry || entry.type !== 'file' || typeof entry.hash !== 'string' || seen.has(entry.hash)) continue
      seen.add(entry.hash)
      total += Number.isFinite(Number(entry.size)) ? Number(entry.size) : 0
    }
  }
  return total
}

function summaryOf(record) {
  const engine = recordEngine(record)
  const shadow = engine === 'shadow-git'
  const before = record.before || null
  const after = record.after || null
  return {
    id: record.id,
    sessionId: record.sessionId,
    turn: record.turn,
    messageId: record.messageId || null,
    messageText: record.messageText || '',
    messageSeq: Number.isFinite(Number(record.messageSeq)) ? Number(record.messageSeq) : null,
    cwd: record.cwd,
    workspaceRoot: record.cwd,
    createdAt: record.createdAt,
    baselineAt: record.baselineAt,
    closedAt: record.closedAt,
    reason: record.reason,
    engine,
    fileCount: before ? before.fileCount : 0,
    afterFileCount: after ? after.fileCount : 0,
    changedCount: shadow
      ? (Number.isFinite(Number(record.changedCount)) ? Number(record.changedCount) : 0)
      : (after ? changedPaths(record.before, record.after).length : 0),
    sizeBytes: shadow ? (Number.isFinite(Number(record.sizeBytes)) ? Number(record.sizeBytes) : 0) : snapshotFootprintBytes(record),
    partial: before ? before.partial === true : false,
    omittedCount: before && Array.isArray(before.omitted) ? before.omitted.length : 0,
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
  let retentionMs
  if (typeof options.retentionMs === 'number') retentionMs = options.retentionMs
  else {
    const config = await loadConfig()
    retentionMs = config.retentionDays * DAY_MS
  }
  const blobGraceMs = typeof options.blobGraceMs === 'number' ? options.blobGraceMs : BLOB_GRACE_MS
  if (!force && lastGcAt > 0 && (now - lastGcAt) < GC_THROTTLE_MS) {
    return { skipped: true, expiredCheckpoints: 0, deletedBlobs: 0, removedSessionDirs: 0 }
  }
  // Serialize passes: a forced/manual pass must run with its own options instead of borrowing an in-flight background pass result.
  while (gcInFlight !== null) {
    try { await gcInFlight } catch { /* previous pass failure is not ours */ }
  }
  if (!force && lastGcAt > 0 && (now - lastGcAt) < GC_THROTTLE_MS) {
    return { skipped: true, expiredCheckpoints: 0, deletedBlobs: 0, removedSessionDirs: 0 }
  }
  const run = (async () => {
    let expiredCheckpoints = 0
    let deletedBlobs = 0
    let removedSessionDirs = 0
    const referenced = new Set()
    const shadowWorkspaces = new Set()
    const releasedRecords = []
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
            manifestCache.delete(file)
            expiredCheckpoints += 1
            if (parsed !== null && typeof parsed === 'object') releasedRecords.push(parsed)
          } catch { remaining += 1 }
          continue
        }
        remaining += 1
        if (parsed !== null && typeof parsed === 'object' && isShadowRecord(parsed)
          && typeof parsed.cwd === 'string' && parsed.cwd !== '') {
          shadowWorkspaces.add(path.resolve(parsed.cwd))
        }
        collectSnapshotHashes(parsed.before, referenced)
        collectSnapshotHashes(parsed.after, referenced)
      }
      if (remaining === 0) {
        try {
          await rmdir(dir)
          evictManifestCacheDir(dir)
          removedSessionDirs += 1
        } catch { /* non-empty or concurrently written */ }
      }
    }
    for (const record of releasedRecords) {
      if (isShadowRecord(record) && typeof record.cwd === 'string' && record.cwd !== '') shadowWorkspaces.add(path.resolve(record.cwd))
      await releaseRecordRefsBestEffort(record)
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
    await gcShadowForWorkspacesBestEffort(shadowWorkspaces)
    lastGcAt = now
    markStorageDirty()
    return { skipped: false, expiredCheckpoints, deletedBlobs, removedSessionDirs }
  })()
  gcInFlight = run
  try { return await run } finally { if (gcInFlight === run) gcInFlight = null }
}

function scheduleRollbackGc() {
  void collectRollbackGarbage().catch(() => {})
}

async function pruneRecordsInDir(dir, maxCheckpoints) {
  const removed = []
  try {
    const names = (await readdir(dir)).filter((name) => name.endsWith('.json') && name !== REWINDS_FILE)
    if (names.length <= maxCheckpoints) return removed
    const active = []
    const staleRewound = []
    for (const name of names) {
      const file = path.join(dir, name)
      try {
        const parsed = JSON.parse(await readFile(file, 'utf8'))
        const entry = { file, createdAt: Number(parsed.createdAt) || 0, record: parsed }
        if (parsed.rewoundAt || parsed.restoredAt) staleRewound.push(entry)
        else active.push(entry)
      } catch {
        staleRewound.push({ file, createdAt: 0, record: null })
      }
    }
    for (const stale of staleRewound) {
      try {
        await rm(stale.file, { force: true })
        manifestCache.delete(stale.file)
        removed.push(stale.record)
      } catch { /* best effort */ }
    }
    if (active.length > maxCheckpoints) {
      active.sort((left, right) => left.createdAt - right.createdAt)
      for (const stale of active.slice(0, Math.max(0, active.length - maxCheckpoints))) {
        try {
          await rm(stale.file, { force: true })
          manifestCache.delete(stale.file)
          removed.push(stale.record)
        } catch { /* best effort */ }
      }
    }
  } catch { /* pruning is best effort */ }
  if (removed.length > 0) markStorageDirty()
  return removed
}

async function saveRecord(record) {
  const dir = sessionDir(record.sessionId)
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, record.id + '.json')
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp'
  try {
    await writeFile(tmp, JSON.stringify(record, null, 2), 'utf8')
    await rename(tmp, file)
    manifestCache.delete(file)
    // Keep the newest active manifests only; pruned checkpoints release shadow refs and trigger throttled GC.
    const config = await loadConfig()
    const removed = await pruneRecordsInDir(dir, config.maxCheckpoints)
    if (removed.length > 0) {
      for (const stale of removed) {
        if (stale) await releaseRecordRefsBestEffort(stale)
      }
      await gcShadowForRecordsBestEffort(removed)
      scheduleRollbackGc()
    }
  } finally {
    markStorageDirty()
  }
}

function evictManifestCacheDir(dir) {
  for (const file of manifestCache.keys()) {
    if (sameWorkspaceRoot(path.dirname(file), dir)) manifestCache.delete(file)
  }
}

function evictMissingManifestCache(dir, presentNames) {
  for (const file of manifestCache.keys()) {
    if (sameWorkspaceRoot(path.dirname(file), dir) && !presentNames.has(path.basename(file))) manifestCache.delete(file)
  }
}

async function readCachedEntry(file) {
  try {
    const info = await stat(file)
    const cached = manifestCache.get(file)
    if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      return { file, record: cached.record, summary: cached.summary }
    }
    const record = JSON.parse(await readFile(file, 'utf8'))
    if (record === null || typeof record !== 'object') {
      manifestCache.delete(file)
      return null
    }
    const summary = summaryOf(record)
    manifestCache.set(file, { mtimeMs: info.mtimeMs, size: info.size, record, summary })
    return { file, record, summary }
  } catch {
    manifestCache.delete(file)
    return null
  }
}

/** Read manifests in bounded batches of 24 instead of spawning one read per file at once. */
async function readEntriesBounded(dir, names) {
  const out = []
  for (let start = 0; start < names.length; start += MANIFEST_READ_BATCH_SIZE) {
    const batch = names.slice(start, start + MANIFEST_READ_BATCH_SIZE)
    const entries = await Promise.all(batch.map((name) => readCachedEntry(path.join(dir, name))))
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]
      if (entry !== null) {
        out.push({ dir, name: batch[index], file: entry.file, record: entry.record, summary: entry.summary })
      }
    }
  }
  return out
}

async function listRecordEntries(sessionId) {
  const dir = sessionDir(sessionId)
  let names = []
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith('.json') && name !== REWINDS_FILE)
  } catch {
    evictManifestCacheDir(dir)
    return []
  }
  evictMissingManifestCache(dir, new Set(names))
  const out = await readEntriesBounded(dir, names)
  out.sort((left, right) => ((Number(right.record.createdAt) || 0) - (Number(left.record.createdAt) || 0))
    || ((Number(right.record.turn) || 0) - (Number(left.record.turn) || 0)))
  return out
}

async function listRecords(sessionId) {
  return (await listRecordEntries(sessionId)).map((entry) => entry.record)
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
          const checkpointId = recordId(slot.turn, createdAt)
          let record = null
          if (await shadowAvailable()) {
            const beforeRef = 'refs/dsh-checkpoints/' + safeRefSegment(sessionId) + '/' + checkpointId + '-before'
            const afterRef = 'refs/dsh-checkpoints/' + safeRefSegment(sessionId) + '/' + checkpointId + '-after'
            try {
              const before = await shadowGit.captureSnapshot(shadowRoot(), cwd, beforeRef, 'dsh checkpoint ' + checkpointId + ' before')
              record = {
                version: VERSION, id: checkpointId, sessionId, turn: slot.turn, cwd,
                messageId: slot.messageId, messageText: slot.messageText, messageSeq: slot.messageSeq,
                createdAt, baselineAt: Date.now(), closedAt: null, reason: null,
                engine: 'shadow-git', beforeRef, afterRef,
                beforeCommit: before && before.commit ? before.commit : null,
                beforeTree: before && before.tree ? before.tree : null,
                afterCommit: null, afterTree: null, changedCount: 0,
                before: null, after: null, restoredAt: null, undoneAt: null, rewoundAt: null, rewindId: null, error: null,
              }
              if (record.beforeCommit === null) {
                // Incomplete snapshot result: release any ref and fall back below.
                try { await shadowGit.deleteRef(shadowRoot(), cwd, beforeRef) } catch { /* best effort */ }
                record = null
              }
            } catch {
              record = null
              try { await shadowGit.deleteRef(shadowRoot(), cwd, beforeRef) } catch { /* best effort */ }
            }
          }
          if (record === null) {
            // Legacy file-blobs engine, also the graceful degradation target when Shadow Git fails.
            const before = await captureWorkspace(cwd)
            record = {
              version: VERSION, id: checkpointId, sessionId, turn: slot.turn, cwd,
              messageId: slot.messageId, messageText: slot.messageText, messageSeq: slot.messageSeq,
              createdAt, baselineAt: Date.now(), closedAt: null, reason: null,
              engine: 'file-blobs',
              before, after: null, restoredAt: null, undoneAt: null, rewoundAt: null, rewindId: null, error: null,
            }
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
          const reason = event.data && event.data.reason ? event.data.reason.kind || null : null
          if (isShadowRecord(record)) {
            try {
              const after = await shadowGit.captureSnapshot(shadowRoot(), slot.cwd, record.afterRef, 'dsh checkpoint ' + record.id + ' after')
              if (!after || typeof after.commit !== 'string' || after.commit === '') throw new Error('shadow git returned no commit')
              const diffs = await shadowGit.diffCommits(shadowRoot(), slot.cwd, record.beforeCommit, after.commit)
              record.afterCommit = after.commit
              record.afterTree = after.tree ? after.tree : null
              record.changedCount = Array.isArray(diffs) ? diffs.length : 0
              record.closedAt = Date.now()
              record.reason = reason
              record.error = null
              await saveRecord(record)
              return record
            } catch (error) {
              // Graceful degradation: never throw into the conversation; keep the manifest closed-less with the error recorded.
              record.error = 'after snapshot: ' + messageOf(error)
              record.closedAt = null
              await saveRecord(record).catch(() => {})
              return null
            }
          }
          const after = await captureWorkspace(slot.cwd)
          record.after = after
          record.closedAt = Date.now()
          record.reason = reason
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

async function computeStorageInfo() {
  const root = rollbackRoot()
  const engine = (await shadowAvailable()) ? 'shadow-git' : 'file-blobs'
  let totalCount = 0
  try {
    const dirs = await readdir(sessionsDir(), { withFileTypes: true })
    for (const dirent of dirs) {
      if (!dirent.isDirectory()) continue
      let names = []
      try { names = await readdir(path.join(sessionsDir(), dirent.name)) } catch { continue }
      for (const name of names) {
        if (name.endsWith('.json') && name !== REWINDS_FILE) totalCount += 1
      }
    }
  } catch { /* no sessions yet */ }
  let totalBytes = 0
  try { totalBytes = await shadowGit.measureDirBytes(root) } catch { totalBytes = 0 }
  return { engine, root, totalCount, totalBytes: Number.isFinite(Number(totalBytes)) ? Number(totalBytes) : 0 }
}

/** Deduplicated storageInfo refresh; loops when another mutation lands while it reads. */
function refreshStorageInfo() {
  if (storageRefreshPromise !== null) return storageRefreshPromise
  let tracked = null
  const run = async () => {
    for (;;) {
      const epoch = storageEpoch
      const value = await computeStorageInfo()
      if (storageRefreshPromise !== tracked) return value
      if (epoch !== storageEpoch) continue
      storageCache = { value, at: Date.now() }
      storageDirty = false
      return value
    }
  }
  tracked = run()
  storageRefreshPromise = tracked
  const settle = () => {
    if (storageRefreshPromise === tracked) storageRefreshPromise = null
  }
  tracked.then(settle, () => {
    if (storageRefreshPromise === tracked) storageRefreshPromise = null
    storageDirty = true
    storageEpoch += 1
  })
  return tracked
}

async function storageInfo() {
  if (storageCache !== null && !storageDirty) {
    if ((Date.now() - storageCache.at) < STORAGE_CACHE_TTL_MS) return { ...storageCache.value }
    // TTL expired but not dirty: return the cached value immediately and refresh in the background.
    void refreshStorageInfo().catch(() => {})
    return { ...storageCache.value }
  }
  // First call or a mutation happened: wait for the deduplicated refresh so totals are accurate.
  const value = await refreshStorageInfo()
  return { ...(storageCache !== null && !storageDirty ? storageCache.value : value) }
}

async function listAllRecordEntries() {
  const root = sessionsDir()
  let dirs = []
  try {
    dirs = await readdir(root, { withFileTypes: true })
  } catch {
    manifestCache.clear()
    return []
  }
  const out = []
  for (const dirent of dirs) {
    if (!dirent.isDirectory()) continue
    const dir = path.join(root, dirent.name)
    let names = []
    try {
      names = (await readdir(dir)).filter((name) => name.endsWith('.json') && name !== REWINDS_FILE)
    } catch {
      evictManifestCacheDir(dir)
      continue
    }
    evictMissingManifestCache(dir, new Set(names))
    const entries = await readEntriesBounded(dir, names)
    for (const entry of entries) out.push(entry)
  }
  return out
}

/** Current rollback availability and the persisted hidden conversation ranges. */
async function rollbackStatus(payload) {
  const source = payload === undefined || payload === null ? {} : payload
  const explicitScope = source.scope
  if (explicitScope !== undefined && explicitScope !== null && explicitScope !== 'session' && explicitScope !== 'repo') {
    throw badRequest("scope must be 'session' or 'repo'")
  }
  const hasSessionId = typeof source.sessionId === 'string' && source.sessionId.trim() !== ''
  const hasCwd = typeof source.cwd === 'string' && source.cwd.trim() !== ''
  let scope = explicitScope === 'session' || explicitScope === 'repo' ? explicitScope : null
  if (scope === null) scope = hasSessionId ? 'session' : (hasCwd ? 'repo' : 'session')
  if (scope === 'session') {
    const sessionId = requireSessionId(source)
    await waitSession(sessionId)
    const entries = await listRecordEntries(sessionId)
    const rewinds = await readRewinds(sessionId)
    const open = entries.find((entry) => isActiveRecord(entry.record)) || null
    return {
      scope: 'session',
      sessionId,
      available: open !== null,
      latest: open === null ? null : { ...open.summary },
      checkpoints: entries.slice(0, 8).map((entry) => ({ ...entry.summary })),
      hiddenTurns: hiddenTurnsFromRewinds(rewinds),
      hiddenRanges: hiddenRangesFromRewinds(rewinds),
      storage: await storageInfo(),
    }
  }
  if (!hasCwd) throw badRequest('cwd is required for repo scope')
  const cwd = path.resolve(source.cwd.trim())
  const entries = await listAllRecordEntries()
  const items = entries
    .filter(({ record }) => isActiveRecord(record) && typeof record.cwd === 'string' && sameWorkspaceRoot(record.cwd, cwd))
    .sort((left, right) => ((Number(right.record.createdAt) || 0) - (Number(left.record.createdAt) || 0))
      || ((Number(right.record.turn) || 0) - (Number(left.record.turn) || 0)))
  const checkpoints = items.map((entry) => ({ ...entry.summary }))
  return {
    scope: 'repo',
    sessionId: null,
    available: checkpoints.length > 0,
    latest: checkpoints[0] || null,
    checkpoints,
    hiddenTurns: [],
    hiddenRanges: [],
    storage: await storageInfo(),
  }
}

/* ---------- read-only checkpoint file inspection (rollbackTurnFiles / rollbackTurnDiff) ---------- */

const MAX_PATCH_CHARS = 400 * 1024
const DIFF_CONTEXT_LINES = 3
const MAX_DIFF_CELLS = 2_000_000

function completedRecordsOf(records) {
  return records
    .filter(isActiveRecord)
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

function pickCompletedRecord(records, payload) {
  const completed = completedRecordsOf(records)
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

async function resolveCompletedRecord(sessionId, payload) {
  await waitSession(sessionId)
  return pickCompletedRecord(await listRecords(sessionId), payload)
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

function shadowDescriptorOf(bytes) {
  if (bytes === null || bytes === undefined) return { exists: false, type: 'absent', size: 0 }
  return { exists: true, type: 'file', size: Buffer.isBuffer(bytes) ? bytes.length : Buffer.byteLength(bytes) }
}

function bufferIsBinary(bytes) {
  return Buffer.isBuffer(bytes) && bytes.includes(0)
}

function changeKindFromSides(before, after, fallback) {
  if (!before.exists && after.exists) return 'added'
  if (before.exists && !after.exists) return 'deleted'
  if (before.exists && after.exists) return 'modified'
  return typeof fallback === 'string' && fallback !== '' ? fallback : 'modified'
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
  const files = []
  if (isShadowRecord(record)) {
    const root = shadowRoot()
    const diffs = await shadowGit.diffCommits(root, cwd, record.beforeCommit, record.afterCommit)
    const list = (Array.isArray(diffs) ? diffs : [])
      .filter((item) => item && typeof item.path === 'string' && item.path !== '')
      .slice()
      .sort((left, right) => left.path.localeCompare(right.path))
    for (const diff of list) {
      const rel = diff.path
      const target = checkpointPathOf(cwd, rel)
      let beforeBytes = null
      let afterBytes = null
      try { beforeBytes = await shadowBufferAt(root, cwd, record.beforeCommit, rel) } catch { beforeBytes = null }
      try { afterBytes = await shadowBufferAt(root, cwd, record.afterCommit, rel) } catch { afterBytes = null }
      const before = shadowDescriptorOf(beforeBytes)
      const after = shadowDescriptorOf(afterBytes)
      files.push({
        path: rel,
        change: changeKindFromSides(before, after, diff.change),
        exists: await checkpointPathExists(target),
        before,
        after,
      })
    }
  } else {
    const beforeMap = snapshotMap(record.before)
    const afterMap = snapshotMap(record.after)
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
  let rel = payload.path.trim()
  if (isShadowRecord(record)) {
    const cwd = path.resolve(String(record.cwd))
    const root = shadowRoot()
    const diffs = await shadowGit.diffCommits(root, cwd, record.beforeCommit, record.afterCommit)
    const list = Array.isArray(diffs) ? diffs : []
    let entry = list.find((item) => item && item.path === rel) || null
    if (entry === null) {
      const alt = rel.replace(/\\/g, '/')
      entry = list.find((item) => item && item.path === alt) || null
      if (entry !== null) rel = alt
    }
    if (entry === null) {
      throw new PanelError('no-checkpoint-file', 'this file did not change in the selected checkpoint', 404)
    }
    const target = checkpointPathOf(cwd, rel)
    const beforeBytes = await shadowBufferAt(root, cwd, record.beforeCommit, rel)
    const afterBytes = await shadowBufferAt(root, cwd, record.afterCommit, rel)
    const before = shadowDescriptorOf(beforeBytes)
    const after = shadowDescriptorOf(afterBytes)
    const rawPatch = await shadowGit.diffFilePatch(root, cwd, record.beforeCommit, record.afterCommit, rel)
    const fullPatch = typeof rawPatch === 'string' ? rawPatch : ''
    const truncated = fullPatch.length > MAX_PATCH_CHARS
    return {
      sessionId,
      checkpointId: record.id,
      path: rel,
      change: changeKindFromSides(before, after, entry.change),
      exists: await checkpointPathExists(target),
      binary: bufferIsBinary(beforeBytes) || bufferIsBinary(afterBytes),
      patch: truncated ? fullPatch.slice(0, MAX_PATCH_CHARS) : fullPatch,
      truncated,
      before,
      after,
    }
  }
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

/** Convert a legacy snapshot entry into an engine-neutral desired file state. */
async function desiredFromEntry(entry) {
  if (entry === undefined || entry === null) return undefined
  if (entry.type === 'file') {
    const bytes = await readBlob(entry.hash)
    return {
      type: 'bytes',
      bytes,
      ...(typeof entry.mode === 'number' ? { mode: entry.mode & 0o777 } : {}),
    }
  }
  if (entry.type === 'symlink') return { type: 'symlink', target: entry.target, targetIsDir: entry.targetIsDir === true }
  return { type: 'other' }
}

function desiredKeyOf(desired) {
  if (desired === undefined || desired === null) return 'absent'
  if (desired.type === 'bytes') return 'file:' + sha256(desired.bytes)
  if (desired.type === 'symlink') return 'link:' + desired.target
  return 'other'
}

async function applyUnifiedDesired(cwd, rel, desired) {
  const root = path.resolve(cwd)
  if (typeof rel !== 'string' || rel === '') throw new PanelError('rollback-corrupt', 'invalid path in checkpoint: ' + rel, 500)
  const normalized = path.normalize(rel)
  if (normalized === '' || normalized.startsWith('..') || path.isAbsolute(normalized)) throw new PanelError('rollback-corrupt', 'invalid path in checkpoint: ' + rel, 500)
  const target = path.resolve(root, normalized)
  const inside = path.relative(root, target)
  if (inside === '' || inside.startsWith('..') || path.isAbsolute(inside)) throw new PanelError('rollback-corrupt', 'checkpoint path escapes workspace: ' + rel, 500)
  let current = null
  try { current = await lstat(target) } catch (error) { if (!(error && error.code === 'ENOENT')) throw error }
  if (desired === undefined || desired === null) {
    if (current === null) return
    if (current.isDirectory()) throw new PanelError('rollback-conflict', 'expected a missing file but found a directory: ' + rel, 409)
    await unlink(target)
    await pruneEmptyParents(cwd, target)
    return
  }
  if (desired.type === 'bytes') {
    await mkdir(path.dirname(target), { recursive: true })
    if (current !== null && current.isSymbolicLink()) await unlink(target)
    if (current !== null && current.isDirectory()) throw new PanelError('rollback-conflict', 'expected a file but found a directory: ' + rel, 409)
    await writeFile(target, desired.bytes)
    if (typeof desired.mode === 'number') {
      try { await chmod(target, desired.mode & 0o777) } catch { /* Windows ACLs may not map POSIX mode */ }
    }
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

async function recordChangedPaths(record, cwd) {
  if (isShadowRecord(record)) {
    const diffs = await shadowGit.diffCommits(shadowRoot(), cwd, record.beforeCommit, record.afterCommit)
    const list = Array.isArray(diffs) ? diffs : []
    return [...new Set(list.filter((item) => item && typeof item.path === 'string' && item.path !== '').map((item) => item.path))].sort()
  }
  return changedPaths(record.before, record.after)
}

async function recordAfterKey(record, cwd, rel) {
  if (isShadowRecord(record)) {
    const bytes = await shadowBufferAt(shadowRoot(), cwd, record.afterCommit, rel)
    return bytes === null ? 'absent' : 'file:' + sha256(bytes)
  }
  return entryKey(snapshotMap(record.after).get(rel))
}

async function recordBeforeDesired(record, cwd, rel) {
  if (isShadowRecord(record)) {
    const bytes = await shadowBufferAt(shadowRoot(), cwd, record.beforeCommit, rel)
    return bytes === null ? undefined : { type: 'bytes', bytes }
  }
  return desiredFromEntry(snapshotMap(record.before).get(rel))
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
    const completed = records.filter(isActiveRecord)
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
      const changedByRecord = new Map()
      for (const record of selected) changedByRecord.set(record, await recordChangedPaths(record, cwd))
      for (const record of selected) {
        for (const rel of changedByRecord.get(record)) {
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
            const originalDesired = await desiredFromEntry(actual.entry)
            state = { key: actual.key, desired: originalDesired, originalDesired }
          }
          const afterKey = await recordAfterKey(record, cwd, rel)
          if (state.key !== afterKey) {
            if (!seenConflict.has(rel)) {
              seenConflict.add(rel)
              conflicts.push({ path: rel, turn: record.turn, reason: 'changed after the recorded turn' })
            }
            continue
          }
          const beforeDesired = await recordBeforeDesired(record, cwd, rel)
          state.key = desiredKeyOf(beforeDesired)
          state.desired = beforeDesired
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
          await applyUnifiedDesired(cwd, rel, virtual.get(rel).desired)
          applied.push(rel)
        }
      } catch (error) {
        for (const rel of applied.reverse()) {
          try { await applyUnifiedDesired(cwd, rel, virtual.get(rel).originalDesired) } catch { /* best effort */ }
        }
        throw error instanceof PanelError ? error : new PanelError('rollback-failed', 'file rollback failed: ' + messageOf(error), 500)
      }

      let truncation
      try {
        truncation = await truncateSessionAt(ctx, sessionId, target)
      } catch (error) {
        for (const rel of files.slice().reverse()) {
          try { await applyUnifiedDesired(cwd, rel, virtual.get(rel).originalDesired) } catch { /* best effort */ }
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
        const manifestFile = path.join(dir, path.basename(String(record.id)) + '.json')
        try { await rm(manifestFile, { force: true }) } catch { /* best effort */ }
        manifestCache.delete(manifestFile)
        await releaseRecordRefsBestEffort(record)
      }
      await gcShadowForRecordsBestEffort(selected)
      await collectRollbackGarbage().catch(() => {})
      markStorageDirty()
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

/**
 * Restore-only checkpoint file recovery: writes the selected (or all changed)
 * files back to the checkpoint's before state without truncating the
 * conversation, writing rewinds.json or consuming the checkpoint.
 */
async function rollbackRestoreFiles(payload) {
  const source = payload === undefined || payload === null ? {} : payload
  const sessionId = requireSessionId(source)
  const checkpointId = typeof source.checkpointId === 'string' && source.checkpointId.trim() !== ''
    ? source.checkpointId.trim() : null
  if (checkpointId === null) throw badRequest('checkpointId is required')
  let requested = null
  if (source.paths !== undefined && source.paths !== null) {
    if (!Array.isArray(source.paths)) throw badRequest('paths must be an array')
    requested = []
    for (const item of source.paths) {
      if (typeof item !== 'string' || item.trim() === '') throw badRequest('paths must contain non-empty strings')
      const normalized = item.trim().replace(/\\/g, '/')
      if (!requested.includes(normalized)) requested.push(normalized)
    }
  }
  return enqueueSession(sessionId, async () => {
    const active = activeTurns.get(sessionId)
    if (active !== undefined && !active.closed) throw new PanelError('turn-in-progress', '当前回合仍在进行，无法恢复文件', 409)
    const completed = completedRecordsOf(await listRecords(sessionId))
    const record = completed.find((item) => item.id === checkpointId) || null
    if (record === null) throw new PanelError('no-checkpoint', 'this checkpoint does not exist for the session', 409)
    const cwd = path.resolve(String(record.cwd))
    if (typeof source.cwd === 'string' && source.cwd.trim() !== '' && !sameWorkspaceRoot(source.cwd.trim(), cwd)) {
      throw new PanelError('rollback-root', 'checkpoint belongs to a different working directory', 409)
    }
    const changed = await recordChangedPaths(record, cwd)
    let targets
    if (requested !== null && requested.length > 0) {
      const wanted = new Set(requested)
      targets = changed.filter((rel) => wanted.has(rel)).sort()
    } else {
      targets = changed.slice().sort()
    }
    const plan = []
    for (const rel of targets) {
      const abs = checkpointPathOf(cwd, rel)
      let actual
      try { actual = await capturePath(abs) } catch (error) {
        throw new PanelError('rollback-failed', 'unable to read current file before restore: ' + messageOf(error), 500)
      }
      const originalDesired = await desiredFromEntry(actual.entry)
      const beforeDesired = await recordBeforeDesired(record, cwd, rel)
      plan.push({ rel, originalDesired, beforeDesired })
    }
    const applied = []
    try {
      for (const item of plan) {
        await applyUnifiedDesired(cwd, item.rel, item.beforeDesired)
        applied.push(item)
      }
    } catch (error) {
      for (const item of applied.reverse()) {
        try { await applyUnifiedDesired(cwd, item.rel, item.originalDesired) } catch { /* best effort */ }
      }
      throw error instanceof PanelError ? error : new PanelError('rollback-failed', 'file restore failed: ' + messageOf(error), 500)
    }
    markStorageDirty()
    return { restoredPaths: plan.map((item) => item.rel), checkpointId: record.id }
  })
}

/* ---------- checkpoint management: delete / clear / config ---------- */

async function rollbackDelete(payload) {
  const source = payload === undefined || payload === null ? {} : payload
  const sessionId = requireSessionId(source)
  const checkpointId = typeof source.checkpointId === 'string' && source.checkpointId.trim() !== ''
    ? source.checkpointId.trim() : null
  if (checkpointId === null) throw badRequest('checkpointId is required')
  return enqueueSession(sessionId, async () => {
    const entries = await listRecordEntries(sessionId)
    const entry = entries.find((item) => item.record.id === checkpointId) || null
    if (entry === null) throw new PanelError('no-checkpoint', 'this checkpoint does not exist for the session', 409)
    await rm(entry.file, { force: true })
    manifestCache.delete(entry.file)
    markStorageDirty()
    await releaseRecordRefsBestEffort(entry.record)
    await gcShadowForRecordsBestEffort([entry.record])
    await collectRollbackGarbage().catch(() => {})
    return { deleted: true, checkpointId, storage: await storageInfo() }
  })
}

async function clearRecordsAcrossSessions(filter) {
  let dirs = []
  try { dirs = await readdir(sessionsDir(), { withFileTypes: true }) } catch { return { removedCount: 0, removedRecords: [] } }
  let removedCount = 0
  const removedRecords = []
  for (const dirent of dirs) {
    if (!dirent.isDirectory()) continue
    let sessionKey = dirent.name
    try { sessionKey = decodeURIComponent(dirent.name) } catch { /* keep encoded key */ }
    await enqueueSession(sessionKey, async () => {
      const dir = path.join(sessionsDir(), dirent.name)
      let names = []
      try { names = (await readdir(dir)).filter((name) => name.endsWith('.json') && name !== REWINDS_FILE) } catch { return }
      for (const name of names) {
        const file = path.join(dir, name)
        let parsed = null
        try { parsed = JSON.parse(await readFile(file, 'utf8')) } catch { parsed = null }
        if (parsed === null || typeof parsed !== 'object') continue
        if (!filter(parsed)) continue
        try {
          await rm(file, { force: true })
          manifestCache.delete(file)
          removedCount += 1
          removedRecords.push(parsed)
        } catch { /* best effort */ }
      }
    })
  }
  for (const record of removedRecords) await releaseRecordRefsBestEffort(record)
  if (removedCount > 0) markStorageDirty()
  return { removedCount, removedRecords }
}

async function rollbackClear(payload) {
  const source = payload === undefined || payload === null ? {} : payload
  if (source.expiredOnly === true) {
    const result = await collectRollbackGarbage({ force: true })
    markStorageDirty()
    return { removedCount: Number(result.expiredCheckpoints) || 0, storage: await storageInfo() }
  }
  const explicit = source.scope
  if (explicit !== undefined && explicit !== null && explicit !== 'session' && explicit !== 'repo' && explicit !== 'all') {
    throw badRequest("scope must be 'session', 'repo', or 'all'")
  }
  const hasSessionId = typeof source.sessionId === 'string' && source.sessionId.trim() !== ''
  const hasCwd = typeof source.cwd === 'string' && source.cwd.trim() !== ''
  const scope = explicit === 'session' || explicit === 'repo' || explicit === 'all'
    ? explicit
    : (hasSessionId ? 'session' : (hasCwd ? 'repo' : 'all'))
  if (scope === 'session') {
    const sessionId = requireSessionId(source)
    return enqueueSession(sessionId, async () => {
      const dir = sessionDir(sessionId)
      let names = []
      try { names = (await readdir(dir)).filter((name) => name.endsWith('.json') && name !== REWINDS_FILE) } catch { names = [] }
      let removedCount = 0
      const removedRecords = []
      for (const name of names) {
        const file = path.join(dir, name)
        let parsed = null
        try { parsed = JSON.parse(await readFile(file, 'utf8')) } catch { parsed = null }
        try {
          await rm(file, { force: true })
          manifestCache.delete(file)
          removedCount += 1
          if (parsed !== null && typeof parsed === 'object') removedRecords.push(parsed)
        } catch { /* best effort */ }
      }
      for (const record of removedRecords) await releaseRecordRefsBestEffort(record)
      await gcShadowForRecordsBestEffort(removedRecords)
      await collectRollbackGarbage().catch(() => {})
      markStorageDirty()
      return { removedCount, storage: await storageInfo() }
    })
  }
  if (scope === 'repo') {
    if (!hasCwd) throw badRequest('cwd is required for repo scope')
    const cwd = path.resolve(source.cwd.trim())
    const { removedCount, removedRecords } = await clearRecordsAcrossSessions(
      (record) => typeof record.cwd === 'string' && sameWorkspaceRoot(record.cwd, cwd),
    )
    const workspaces = new Set([cwd])
    for (const record of removedRecords) {
      if (typeof record.cwd === 'string' && record.cwd.trim() !== '') workspaces.add(path.resolve(record.cwd.trim()))
    }
    for (const workspace of workspaces) {
      try { await shadowGit.deleteWorkspaceShadow(shadowRoot(), workspace) } catch { /* best effort */ }
    }
    await collectRollbackGarbage().catch(() => {})
    markStorageDirty()
    return { removedCount, storage: await storageInfo() }
  }
  const { removedCount } = await clearRecordsAcrossSessions(() => true)
  try { await rm(shadowRoot(), { recursive: true, force: true }) } catch { /* best effort */ }
  await collectRollbackGarbage().catch(() => {})
  markStorageDirty()
  return { removedCount, storage: await storageInfo() }
}

function recordTimestampOf(record) {
  const raw = (record.closedAt !== undefined && record.closedAt !== null && record.closedAt !== '')
    ? record.closedAt
    : ((record.createdAt !== undefined && record.createdAt !== null && record.createdAt !== '') ? record.createdAt : '')
  if (raw === '') return { value: '', ms: 0 }
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? { value: raw, ms: raw } : { value: '', ms: 0 }
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed === '') return { value: '', ms: 0 }
    const asNum = Number(trimmed)
    if (Number.isFinite(asNum)) return { value: trimmed, ms: asNum }
    const parsed = Date.parse(trimmed)
    return { value: trimmed, ms: Number.isFinite(parsed) ? parsed : 0 }
  }
  return { value: '', ms: 0 }
}

function isNewerTimestamp(ts, turn, prevMs, prevValue, prevTurn) {
  if (ts.ms !== prevMs) return ts.ms > prevMs
  if (ts.value !== prevValue) {
    const cmp = String(ts.value).localeCompare(String(prevValue))
    if (cmp !== 0) return cmp > 0
  }
  return turn > prevTurn
}

function formatPreviewText(raw) {
  if (typeof raw !== 'string') return ''
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  if (collapsed === '') return ''
  if (collapsed.length <= 80) return collapsed
  return collapsed.slice(0, 79).trimEnd() + '…'
}

function recordSizeBytesOf(entry) {
  const record = entry.record
  if (record.sizeBytes !== undefined && record.sizeBytes !== null && record.sizeBytes !== '') {
    const n = Number(record.sizeBytes)
    return Number.isFinite(n) && n > 0 ? n : 0
  }
  if (entry.summary && Number.isFinite(Number(entry.summary.sizeBytes))) {
    const n = Number(entry.summary.sizeBytes)
    return n > 0 ? n : 0
  }
  return 0
}

function entrySessionIdOf(entry) {
  const record = entry.record
  if (typeof record.sessionId === 'string' && record.sessionId.trim() !== '') return record.sessionId.trim()
  if (typeof entry.dir === 'string' && entry.dir !== '') {
    const base = path.basename(entry.dir)
    try { return decodeURIComponent(base).trim() } catch { return base.trim() }
  }
  return ''
}

async function rollbackInventory() {
  const [storage, entries] = await Promise.all([storageInfo(), listAllRecordEntries()])
  const workspaceMap = new Map()
  const sessionMap = new Map()

  for (const entry of entries) {
    if (!entry || !entry.record || typeof entry.record !== 'object') continue
    const record = entry.record
    const ts = recordTimestampOf(record)
    const turn = Number.isFinite(Number(record.turn)) ? Number(record.turn) : 0
    const sizeBytes = recordSizeBytesOf(entry)
    const cwd = typeof record.cwd === 'string' ? record.cwd.trim() : ''
    const sessionId = entrySessionIdOf(entry)
    const preview = formatPreviewText(record.messageText)

    if (cwd !== '') {
      const wsKey = workspaceRootKey(cwd)
      let ws = workspaceMap.get(wsKey)
      if (ws === undefined) {
        ws = { cwd, count: 0, sizeBytes: 0, sessionIds: new Set(), latestAt: '', latestMs: -1, latestTurn: -Infinity }
        workspaceMap.set(wsKey, ws)
      }
      ws.count += 1
      ws.sizeBytes += sizeBytes
      if (sessionId !== '') ws.sessionIds.add(sessionId)
      if (isNewerTimestamp(ts, turn, ws.latestMs, ws.latestAt, ws.latestTurn)) {
        ws.latestMs = ts.ms
        ws.latestTurn = turn
        ws.latestAt = ts.value
        ws.cwd = cwd
      }
    }

    if (sessionId !== '') {
      let sess = sessionMap.get(sessionId)
      if (sess === undefined) {
        sess = {
          sessionId, cwd: '', count: 0, sizeBytes: 0, latestAt: '', latestMs: -1, latestTurn: -Infinity,
          cwdMs: -1, cwdVal: '', cwdTurn: -Infinity,
          previewText: '', previewMs: -1, previewVal: '', previewTurn: -Infinity,
        }
        sessionMap.set(sessionId, sess)
      }
      sess.count += 1
      sess.sizeBytes += sizeBytes
      if (isNewerTimestamp(ts, turn, sess.latestMs, sess.latestAt, sess.latestTurn)) {
        sess.latestMs = ts.ms
        sess.latestTurn = turn
        sess.latestAt = ts.value
      }
      if (cwd !== '' && isNewerTimestamp(ts, turn, sess.cwdMs, sess.cwdVal, sess.cwdTurn)) {
        sess.cwdMs = ts.ms
        sess.cwdVal = ts.value
        sess.cwdTurn = turn
        sess.cwd = cwd
      }
      if (preview !== '' && isNewerTimestamp(ts, turn, sess.previewMs, sess.previewVal, sess.previewTurn)) {
        sess.previewMs = ts.ms
        sess.previewVal = ts.value
        sess.previewTurn = turn
        sess.previewText = preview
      }
    }
  }

  const workspaces = Array.from(workspaceMap.values())
    .sort((left, right) => (right.latestMs - left.latestMs)
      || String(right.latestAt).localeCompare(String(left.latestAt))
      || left.cwd.localeCompare(right.cwd))
    .map((ws) => ({
      cwd: ws.cwd,
      count: ws.count,
      sizeBytes: ws.sizeBytes,
      sessionCount: ws.sessionIds.size,
      latestAt: ws.latestAt,
    }))

  const sessions = Array.from(sessionMap.values())
    .sort((left, right) => (right.latestMs - left.latestMs)
      || String(right.latestAt).localeCompare(String(left.latestAt))
      || left.sessionId.localeCompare(right.sessionId))
    .map((sess) => ({
      sessionId: sess.sessionId,
      cwd: sess.cwd,
      count: sess.count,
      sizeBytes: sess.sizeBytes,
      latestAt: sess.latestAt,
      previewText: sess.previewText,
    }))

  return { storage, workspaces, sessions }
}

async function rollbackConfigGet() {
  const config = await loadConfig()
  return {
    maxCheckpoints: config.maxCheckpoints,
    retentionDays: config.retentionDays,
    storage: await storageInfo(),
  }
}

async function rollbackConfigSet(payload) {
  const source = payload === undefined || payload === null ? {} : payload
  const current = await loadConfig()
  const next = { maxCheckpoints: current.maxCheckpoints, retentionDays: current.retentionDays }
  if (source.maxCheckpoints !== undefined && source.maxCheckpoints !== null) {
    const value = typeof source.maxCheckpoints === 'number' ? source.maxCheckpoints : Number(source.maxCheckpoints)
    if (!Number.isInteger(value) || value < MIN_MAX_CHECKPOINTS || value > MAX_MAX_CHECKPOINTS) {
      throw badRequest('maxCheckpoints must be an integer between ' + MIN_MAX_CHECKPOINTS + ' and ' + MAX_MAX_CHECKPOINTS)
    }
    next.maxCheckpoints = value
  }
  if (source.retentionDays !== undefined && source.retentionDays !== null) {
    const value = typeof source.retentionDays === 'number' ? source.retentionDays : Number(source.retentionDays)
    if (!Number.isInteger(value) || value < MIN_RETENTION_DAYS || value > MAX_RETENTION_DAYS) {
      throw badRequest('retentionDays must be an integer between ' + MIN_RETENTION_DAYS + ' and ' + MAX_RETENTION_DAYS)
    }
    next.retentionDays = value
  }
  await saveConfigValue(next)
  markStorageDirty()
  // Apply a possibly tighter checkpoint cap to existing sessions best-effort.
  try {
    const dirs = await readdir(sessionsDir(), { withFileTypes: true })
    for (const dirent of dirs) {
      if (!dirent.isDirectory()) continue
      let sid = dirent.name
      try { sid = decodeURIComponent(dirent.name) } catch { /* keep encoded */ }
      await enqueueSession(sid, async () => {
        const removed = await pruneRecordsInDir(path.join(sessionsDir(), dirent.name), next.maxCheckpoints)
        for (const stale of removed) { if (stale) await releaseRecordRefsBestEffort(stale) }
        await gcShadowForRecordsBestEffort(removed)
      })
    }
  } catch { /* best effort */ }
  markStorageDirty()
  return { maxCheckpoints: next.maxCheckpoints, retentionDays: next.retentionDays, storage: await storageInfo() }
}

/** Test hook: forget in-memory caches and active slots between temporary stores. */
function resetRollbackMemory() {
  hashCache.clear()
  manifestCache.clear()
  activeTurns.clear()
  sessionTails.clear()
  lastGcAt = 0
  configCache = null
  storageCache = null
  storageDirty = true
  storageRefreshPromise = null
  storageEpoch += 1
}

export {
  MAX_FILE_BYTES, EXCLUDED_DIRS, REWIND_PREFIX, MAX_HASH_CACHE_ENTRIES,
  installRollback, rollbackStatus, rollbackToPoint, rollbackRestore, resetRollbackMemory,
  rollbackTurnFiles, rollbackTurnDiff,
  rollbackDelete, rollbackClear, rollbackInventory, rollbackRestoreFiles, rollbackConfigGet, rollbackConfigSet,
  wrapSessionDeriveMessages, collectRollbackGarbage,
}
