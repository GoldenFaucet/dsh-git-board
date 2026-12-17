/**
 * Rollback storage core: paths, constants, in-memory caches, checkpoint
 * manifests, retention config, shadow-git helpers and garbage collection.
 * No HTTP handler lives here.
 */
import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PanelError, badRequest, messageOf } from '../core.js'
import { createKeyedQueue } from '../queue.js'
import * as shadowGit from '../shadow-git.js'
import { pathExists, writeFileAtomic } from '../fs-util.js'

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
/** The active turn of each root session (deleted once turn/end settles). */
const activeTurns = new Map()
/** One serialized chain per session id (shared keyed queue primitive). */
const sessionQueue = createKeyedQueue({ normalizeKey: (key) => String(key), reentrant: true })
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
  return sessionQueue.withKey(String(sessionId), task)
}

async function waitSession(sessionId) {
  await sessionQueue.whenIdle(String(sessionId))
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
  await writeFileAtomic(file, JSON.stringify(value, null, 2), 'utf8')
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
  return pathExists(target)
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
  const file = path.join(dir, record.id + '.json')
  try {
    await writeFileAtomic(file, JSON.stringify(record, null, 2), 'utf8')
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
  const file = path.join(sessionDir(sessionId), REWINDS_FILE)
  await writeFileAtomic(file, JSON.stringify(rewinds, null, 2), 'utf8')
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

/** Test hook: forget in-memory caches and active slots between temporary stores. */
function resetRollbackMemory() {
  hashCache.clear()
  manifestCache.clear()
  activeTurns.clear()
  sessionQueue.clear()
  lastGcAt = 0
  configCache = null
  storageCache = null
  storageDirty = true
  storageRefreshPromise = null
  storageEpoch += 1
}

export {
  VERSION, MAX_FILE_BYTES, MAX_TOTAL_BYTES, MAX_FILES, MAX_LISTED_OMISSIONS, MAX_HASH_CACHE_ENTRIES,
  DEFAULT_MAX_CHECKPOINTS, DEFAULT_RETENTION_DAYS, MIN_MAX_CHECKPOINTS, MAX_MAX_CHECKPOINTS,
  MIN_RETENTION_DAYS, MAX_RETENTION_DAYS, DAY_MS, HASH_VERIFY_TTL_MS, BLOB_GRACE_MS,
  GC_THROTTLE_MS, STORAGE_CACHE_TTL_MS, MANIFEST_READ_BATCH_SIZE, REWIND_PREFIX, REWINDS_FILE,
  DEFAULT_ROLLBACK_CONFIG, EXCLUDED_DIRS, EXCLUDED_PREFIXES,
  hashCache, manifestCache, activeTurns,
  markStorageDirty, setHashCache, getHashCache, workspaceRootKey, sameWorkspaceRoot,
  enqueueSession, waitSession, rollbackRoot, blobsDir, sessionsDir, shadowRoot, configPath, sessionDir,
  loadConfig, saveConfigValue, recordEngine, isShadowRecord, recordHasAfter, isCompletedRecord,
  isActiveRecord, safeRefSegment, shadowAvailable, shadowBufferAt, releaseRecordRefsBestEffort,
  gcShadowForRecordsBestEffort, sha256, blobPath, blobExists, storeBlob, readBlob, entryKey,
  snapshotMap, changedPaths, summaryOf, collectSnapshotHashes, collectRollbackGarbage, scheduleRollbackGc,
  pruneRecordsInDir, saveRecord, listRecordEntries, listRecords, readRewinds, writeRewinds,
  hiddenRangesFromRewinds, hiddenTurnsFromRewinds, requireSessionId, storageInfo, listAllRecordEntries,
  resetRollbackMemory, messageOf,
}
