/**
 * Rollback read-only inspection: checkpoint selection plus before/after file
 * lists and unified patches for the inline diff viewer.
 */
import path from 'node:path'
import { PanelError, badRequest } from '../core.js'
import * as shadowGit from '../shadow-git.js'
import { pathExists, resolveInside } from '../fs-util.js'
import {
  isActiveRecord, isShadowRecord, listRecords, waitSession, readBlob, shadowRoot,
  requireSessionId, changedPaths, snapshotMap, summaryOf,
} from './store.js'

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

/** Repository-relative checkpoint path -> absolute target, refusing escapes and symlinked parents. */
async function checkpointPathOf(cwd, rel) {
  if (typeof rel !== 'string' || rel === '') throw new PanelError('rollback-corrupt', 'invalid path in checkpoint', 500)
  try {
    return await resolveInside(cwd, rel)
  } catch (error) {
    if (error !== null && typeof error === 'object' && (error.code === 'path-escape' || error.code === 'ENOENT')) {
      throw new PanelError('rollback-corrupt', 'checkpoint path escapes workspace: ' + rel, 500)
    }
    throw error
  }
}

async function checkpointPathExists(target) {
  return pathExists(target)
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
      const target = await checkpointPathOf(cwd, rel)
      let beforeBytes = null
      let afterBytes = null
      try { beforeBytes = await shadowGit.readFileAtCommit(root, cwd, record.beforeCommit, rel) } catch { beforeBytes = null }
      try { afterBytes = await shadowGit.readFileAtCommit(root, cwd, record.afterCommit, rel) } catch { afterBytes = null }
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
      const target = await checkpointPathOf(cwd, rel)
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
    const target = await checkpointPathOf(cwd, rel)
    const beforeBytes = await shadowGit.readFileAtCommit(root, cwd, record.beforeCommit, rel).catch(() => null)
    const afterBytes = await shadowGit.readFileAtCommit(root, cwd, record.afterCommit, rel).catch(() => null)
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
  const target = await checkpointPathOf(cwd, rel)
  return {
    sessionId,
    checkpointId: record.id,
    path: rel,
    change: changeKindOf(beforeEntry, afterEntry),
    exists: await checkpointPathExists(target),
    binary: before.binary || after.binary,
    patch: truncated ? fullPatch.slice(0, MAX_PATCH_CHARS) : fullPatch,
    truncated,
    before: descriptorOf(beforeEntry),
    after: descriptorOf(afterEntry),
  }
}

export { completedRecordsOf, checkpointPathOf, checkpointPathExists, rollbackTurnFiles, rollbackTurnDiff }
