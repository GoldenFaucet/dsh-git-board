/**
 * Rollback restore engine: apply checkpoint before-states back to the
 * workspace (with conflict detection and failure rollback), and the precise
 * rollbackToPoint flow that also truncates the conversation.
 */
import { chmod, lstat, mkdir, rm, rmdir, symlink, unlink } from 'node:fs/promises'
import path from 'node:path'
import { PanelError, badRequest, messageOf, withRepoLock, lockKeyOf } from '../core.js'
import * as shadowGit from '../shadow-git.js'
import { resolveInside, writeFileAtomic } from '../fs-util.js'
import {
  activeTurns, collectRollbackGarbage, entryKey, gcShadowForRecordsBestEffort, hiddenRangesFromRewinds,
  hiddenTurnsFromRewinds, isActiveRecord, isShadowRecord, listRecords, manifestCache, markStorageDirty,
  readBlob, readRewinds, releaseRecordRefsBestEffort, requireSessionId, sameWorkspaceRoot, sessionDir,
  shadowBufferAt, shadowRoot, sha256, snapshotMap, writeRewinds, changedPaths, enqueueSession,
} from './store.js'
import { capturePath } from './capture.js'
import { getRollbackContext, truncateSessionAt } from './session.js'
import { checkpointPathOf, completedRecordsOf } from './diff.js'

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
  if (typeof rel !== 'string' || rel === '') throw new PanelError('rollback-corrupt', 'invalid path in checkpoint: ' + rel, 500)
  let target
  try {
    target = await resolveInside(cwd, rel)
  } catch (error) {
    if (error !== null && typeof error === 'object' && (error.code === 'path-escape' || error.code === 'ENOENT')) {
      throw new PanelError('rollback-corrupt', 'checkpoint path escapes workspace: ' + rel, 500)
    }
    throw error
  }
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
    if (current !== null && current.isDirectory()) throw new PanelError('rollback-conflict', 'expected a file but found a directory: ' + rel, 409)
    // writeFileAtomic renames a sibling temp over the target, so an existing
    // symlink is replaced rather than followed out of the workspace.
    await mkdir(path.dirname(target), { recursive: true })
    if (current !== null && current.isSymbolicLink()) await unlink(target)
    await writeFileAtomic(target, desired.bytes)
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
  const ctx = getRollbackContext()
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
    // Same per-repository write lock as every Git-panel mutation and rollbackToPoint (H3).
    return withRepoLock(lockKeyOf({ cwd: record.cwd }), async () => {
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
        const abs = await checkpointPathOf(cwd, rel)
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
  })
}

export { rollbackToPoint, rollbackRestore, rollbackRestoreFiles }
