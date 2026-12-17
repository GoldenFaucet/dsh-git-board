/**
 * Rollback queries and checkpoint management: status, inventory, delete/clear
 * and retention config. Reads storage/manifest helpers from ./store.js.
 */
import { readFile, readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { PanelError, badRequest } from '../core.js'
import * as shadowGit from '../shadow-git.js'
import {
  MIN_MAX_CHECKPOINTS, MAX_MAX_CHECKPOINTS, MIN_RETENTION_DAYS, MAX_RETENTION_DAYS, REWINDS_FILE,
  collectRollbackGarbage, enqueueSession, gcShadowForRecordsBestEffort, hiddenRangesFromRewinds,
  hiddenTurnsFromRewinds, isActiveRecord, listAllRecordEntries, listRecordEntries, loadConfig, manifestCache,
  markStorageDirty, pruneRecordsInDir, readRewinds, releaseRecordRefsBestEffort, requireSessionId,
  sameWorkspaceRoot, saveConfigValue, sessionDir, sessionsDir, shadowRoot, storageInfo, waitSession,
  workspaceRootKey,
} from './store.js'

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
  const { removedCount, removedRecords } = await clearRecordsAcrossSessions(() => true)
  /* Never rm the shadow root behind active locks: enumerate known workspaces
     and every remaining shadow directory, deleting each under its own lock. */
  const workspaces = new Set()
  for (const record of removedRecords) {
    if (record && typeof record.cwd === 'string' && record.cwd.trim() !== '') workspaces.add(path.resolve(record.cwd.trim()))
  }
  for (const workspace of workspaces) {
    try { await shadowGit.deleteWorkspaceShadow(shadowRoot(), workspace) } catch { /* best effort */ }
  }
  try { await shadowGit.deleteAllWorkspaceShadows(shadowRoot()) } catch { /* best effort */ }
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

export { rollbackStatus, rollbackDelete, rollbackClear, rollbackInventory, rollbackConfigGet, rollbackConfigSet }
