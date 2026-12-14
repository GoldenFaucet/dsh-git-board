/**
 * dsh-git-board host: three-way conflict inspection and resolution.
 *
 * Every git call is argv-only. A conflict file is addressed by its exact
 * repository-relative path from porcelain output; only paths that the index
 * currently reports as unmerged can be written, staged, taken from a side or
 * completed. This keeps a stale editor from overwriting a file that has
 * already been resolved or was never conflicted.
 */
import { access, lstat, mkdtemp, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PanelError, badRequest, cwdOf } from './core.js'
import { git, runGit, repoRootOf, parsePorcelain } from './git.js'
import { operationOf } from './undo.js'
import { callSessionLlm } from './commit-message.js'

const MAX_CONFLICT_TEXT_BYTES = 1024 * 1024
const MAX_AI_CONFLICT_BYTES = 48 * 1024
const AI_CONTEXT_LINES = 20
const CONFLICT_MARKER_LINE = /^(?:<{7}|>{7}|\|{7}|={7})(?:\s|$)/m
const MAX_SAVED_TEXT_BYTES = 2 * 1024 * 1024
const MARKER_SIZE = 16
const MARKER_OURS = '<'.repeat(MARKER_SIZE) + ' OURS'
const MARKER_BASE = '|'.repeat(MARKER_SIZE) + ' BASE'
const MARKER_SEP = '='.repeat(MARKER_SIZE)
const MARKER_THEIRS = '>'.repeat(MARKER_SIZE) + ' THEIRS'
const UNMERGED = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'])
const SUPPORTED_OPERATIONS = new Set(['merge', 'rebase', 'cherry-pick', 'revert'])

function normalizeRepoPath(value) {
  if (typeof value !== 'string' || value.trim() === '') throw badRequest('path is required')
  const raw = value.replace(/\\/g, '/').trim()
  if (raw.includes('\u0000')) throw badRequest('path contains invalid characters')
  if (path.posix.isAbsolute(raw) || raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) {
    throw badRequest('path must be repository-relative')
  }
  const normalized = path.posix.normalize(raw)
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw badRequest('path must stay inside the repository')
  }
  return normalized
}

async function unmergedEntriesOf(root) {
  const result = await runGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=no'])
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || ('exit ' + result.code)
    throw new PanelError('git-failed', 'could not read conflict status: ' + detail, 409)
  }
  return parsePorcelain(result.stdout).filter((entry) => UNMERGED.has(entry.x + entry.y))
}

async function requireUnmerged(root, rel) {
  const entries = await unmergedEntriesOf(root)
  const hit = entries.find((entry) => entry.path === rel)
  if (hit === undefined) throw new PanelError('not-conflicted', 'this file is not currently conflicted: ' + rel, 409)
  return entries
}

async function pathExists(target) {
  try { await access(target); return true } catch { return false }
}

async function containedTarget(root, rel) {
  const realRoot = await realpath(root)
  const target = path.resolve(realRoot, rel)
  const relative = path.relative(realRoot, target)
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw badRequest('path must stay inside the repository')
  }
  const parent = await realpath(path.dirname(target))
  const parentRelative = path.relative(realRoot, parent)
  if (parentRelative.startsWith('..') || path.isAbsolute(parentRelative)) {
    throw badRequest('path must stay inside the repository')
  }
  let stat = null
  try { stat = await lstat(target) } catch (error) {
    if (error === null || typeof error !== 'object' || error.code !== 'ENOENT') throw error
  }
  if (stat !== null) {
    if (stat.isDirectory()) throw badRequest('conflict path is a directory')
    if (stat.isSymbolicLink()) throw new PanelError('not-editable', 'symlink conflicts can be resolved by taking one version', 409)
  }
  return target
}

async function stageOf(root, stage, rel) {
  const result = await runGit(root, ['show', ':' + String(stage) + ':' + rel])
  if (result.code !== 0) return null
  return {
    bytes: result.stdoutBuffer === undefined ? Buffer.from(result.stdout, 'utf8') : result.stdoutBuffer,
    truncated: result.truncated === true,
  }
}

function decodeUtf8(bytes) {
  if (bytes.includes(0)) return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

function splitLinesKeepEnds(text) {
  if (text === '') return []
  const lines = text.match(/[^\n]*\n|[^\n]+$/g)
  return lines === null ? [] : lines
}

function lineBody(line) {
  return line.replace(/\r?\n$/, '')
}

/**
 * Parse `git merge-file --diff3` output into ordered text and conflict blocks.
 * The custom marker size makes collisions with ordinary two-way markers (and
 * almost any source line) implausible; the labels pin the exact format.
 */
function parseConflictOutput(output) {
  const lines = splitLinesKeepEnds(output)
  const segments = []
  let plain = []
  let index = 0
  const flushPlain = () => {
    if (plain.length === 0) return
    segments.push({ type: 'text', text: plain.join('') })
    plain = []
  }
  while (index < lines.length) {
    if (lineBody(lines[index]) !== MARKER_OURS) {
      plain.push(lines[index])
      index += 1
      continue
    }
    flushPlain()
    index += 1
    const ours = []
    const base = []
    const theirs = []
    let state = 'ours'
    while (index < lines.length) {
      const body = lineBody(lines[index])
      if (state === 'ours' && body === MARKER_BASE) { state = 'base'; index += 1; continue }
      if (state === 'base' && body === MARKER_SEP) { state = 'theirs'; index += 1; continue }
      if (state === 'theirs' && body === MARKER_THEIRS) { state = 'done'; index += 1; break }
      if (state === 'ours') ours.push(lines[index])
      else if (state === 'base') base.push(lines[index])
      else theirs.push(lines[index])
      index += 1
    }
    if (state !== 'done') throw new PanelError('conflict-parse', 'merge-file returned an incomplete conflict block', 500)
    segments.push({ type: 'conflict', ours: ours.join(''), base: base.join(''), theirs: theirs.join('') })
  }
  flushPlain()
  return segments
}

function editorEnvironment() {
  /* Git always launches its editor through its own POSIX shell, including on
     Windows, where `true` is a shell builtin. A multi-word Windows command
     such as `cmd /c exit 0` gets word-split into GIT_EDITOR* arguments and is
     not a valid editor command there. */
  const noop = 'true'
  return { GIT_EDITOR: noop, GIT_SEQUENCE_EDITOR: noop, EDITOR: noop }
}

async function resolveRoot(payload) {
  const cwd = cwdOf(payload)
  const root = await repoRootOf(cwd, payload)
  return { cwd, root }
}

/** Read the three index stages and compute a diff3 view for the editor. */
async function conflictGet(payload) {
  const { root } = await resolveRoot(payload)
  const rel = normalizeRepoPath(payload.path)
  await requireUnmerged(root, rel)
  const operation = await operationOf(root)
  const [baseStage, oursStage, theirsStage] = await Promise.all([
    stageOf(root, 1, rel), stageOf(root, 2, rel), stageOf(root, 3, rel),
  ])
  const versions = { base: baseStage !== null, ours: oursStage !== null, theirs: theirsStage !== null }
  const unsupported = (mode, reason) => ({ path: rel, operation, mode, reason, versions, segments: [], conflicts: 0 })
  if (!versions.ours || !versions.theirs) return unsupported('delete-modify', 'delete-modify')
  for (const stage of [baseStage, oursStage, theirsStage]) {
    if (stage === null) continue
    if (stage.truncated || stage.bytes.length > MAX_CONFLICT_TEXT_BYTES) return unsupported('unsupported', 'too-large')
  }
  if (decodeUtf8(oursStage.bytes) === null || decodeUtf8(theirsStage.bytes) === null) return unsupported('unsupported', 'binary')
  if (baseStage !== null && decodeUtf8(baseStage.bytes) === null) return unsupported('unsupported', 'binary')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-git-board-'))
  try {
    const oursFile = path.join(dir, 'ours')
    const baseFile = path.join(dir, 'base')
    const theirsFile = path.join(dir, 'theirs')
    await writeFile(oursFile, oursStage.bytes)
    await writeFile(baseFile, baseStage === null ? Buffer.alloc(0) : baseStage.bytes)
    await writeFile(theirsFile, theirsStage.bytes)
    const result = await runGit(root, [
      'merge-file', '--diff3', '-p', '--marker-size', String(MARKER_SIZE),
      '-L', 'OURS', '-L', 'BASE', '-L', 'THEIRS', oursFile, baseFile, theirsFile,
    ])
    if (result.code < 0 || result.code > 127 || result.truncated || (result.code !== 0 && result.stdoutBuffer.length === 0)) {
      const detail = result.stderr.trim() || result.stdout.trim() || ('exit ' + result.code)
      throw new PanelError('merge-file-failed', 'could not compute three-way view: ' + detail, 409)
    }
    const segments = parseConflictOutput(result.stdoutBuffer.toString('utf8'))
    const conflicts = segments.reduce((count, segment) => count + (segment.type === 'conflict' ? 1 : 0), 0)
    return { path: rel, operation, mode: 'text', reason: null, versions, segments, conflicts }
  } finally {
    try { await rm(dir, { recursive: true, force: true }) } catch (error) { void error }
  }
}

async function stageWithLiteralPath(root, rel) {
  const result = await runGit(root, ['--literal-pathspecs', 'add', '-A', '--', rel])
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || ('exit ' + result.code)
    throw new PanelError('git-failed', 'could not stage resolved file: ' + detail, 409)
  }
}

/** Save a manual or hunk-merged result and stage it as resolved. */
async function conflictSave(payload) {
  const { root } = await resolveRoot(payload)
  const rel = normalizeRepoPath(payload.path)
  if (typeof payload.content !== 'string') throw badRequest('content must be a string')
  if (Buffer.byteLength(payload.content, 'utf8') > MAX_SAVED_TEXT_BYTES) throw badRequest('resolved content is too large')
  await requireUnmerged(root, rel)
  const view = await conflictGet(payload)
  if (view.mode !== 'text') {
    throw new PanelError('not-editable', 'this conflict cannot be edited as text (' + (view.reason || view.mode) + '); take one whole version instead', 409)
  }
  const target = await containedTarget(root, rel)
  await writeFile(target, payload.content, 'utf8')
  await stageWithLiteralPath(root, rel)
  return { path: rel, staged: true }
}

/** Take the whole ours/theirs side, including deletions and binary files. */
async function conflictTake(payload) {
  const { root } = await resolveRoot(payload)
  const rel = normalizeRepoPath(payload.path)
  if (payload.side !== 'ours' && payload.side !== 'theirs') throw badRequest('side must be ours or theirs')
  await requireUnmerged(root, rel)
  const side = payload.side
  const stage = await stageOf(root, side === 'ours' ? 2 : 3, rel)
  if (stage !== null) {
    const flag = side === 'ours' ? '--ours' : '--theirs'
    const result = await runGit(root, ['--literal-pathspecs', 'checkout', flag, '--', rel])
    if (result.code !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim() || ('exit ' + result.code)
      throw new PanelError('git-failed', 'could not take ' + side + ' version: ' + detail, 409)
    }
  } else {
    const target = await containedTarget(root, rel)
    if (await pathExists(target)) await unlink(target)
  }
  await stageWithLiteralPath(root, rel)
  return { path: rel, side, deleted: stage === null, staged: true }
}

function failureDetail(result) {
  return result.stderr.trim() || result.stdout.trim() || ('exit ' + result.code)
}

/** Continue merge/rebase/cherry-pick/revert after every conflict is staged. */
async function conflictContinue(payload) {
  const { root } = await resolveRoot(payload)
  const operation = await operationOf(root)
  if (operation === null) throw new PanelError('no-operation', 'no merge, rebase, cherry-pick or revert is in progress', 409)
  if (!SUPPORTED_OPERATIONS.has(operation)) throw new PanelError('unsupported-operation', 'cannot continue ' + operation, 409)
  const pending = await unmergedEntriesOf(root)
  if (pending.length > 0) {
    throw new PanelError('conflict-pending', pending.length + ' conflict(s) still unresolved: ' + pending.map((entry) => entry.path).join(', '), 409)
  }
  const args = operation === 'merge' ? ['commit', '--no-edit'] : [operation, '--continue']
  const result = await runGit(root, args, { env: editorEnvironment() })
  if (result.code !== 0) throw new PanelError('git-failed', 'could not continue ' + operation + ': ' + failureDetail(result), 409)
  return { operation, output: (result.stdout + '\n' + result.stderr).trim() || 'continued ' + operation }
}

/** Abort the in-progress operation and restore the pre-operation state. */
async function conflictAbort(payload) {
  const { root } = await resolveRoot(payload)
  const operation = await operationOf(root)
  if (operation === null) throw new PanelError('no-operation', 'no operation is in progress', 409)
  if (!SUPPORTED_OPERATIONS.has(operation)) throw new PanelError('unsupported-operation', 'cannot abort ' + operation, 409)
  const args = operation === 'merge' ? ['merge', '--abort'] : [operation, '--abort']
  const result = await runGit(root, args)
  if (result.code !== 0) throw new PanelError('git-failed', 'could not abort ' + operation + ': ' + failureDetail(result), 409)
  return { operation, output: (result.stdout + '\n' + result.stderr).trim() || 'aborted ' + operation }
}

function stripCodeFence(text) {
  const raw = String(text === undefined || text === null ? '' : text)
  const trimmed = raw.trim()
  const match = /^```[^\r\n]*\r?\n([\s\S]*?)\r?\n```$/.exec(trimmed)
  if (match !== null) return match[1]
  const emptyMatch = /^```[^\r\n]*\r?\n```$/.exec(trimmed)
  if (emptyMatch !== null) return ''
  return raw
}

function tailLines(text, maxLines) {
  if (!text) return ''
  const lines = text.split('\n')
  return lines.slice(Math.max(0, lines.length - maxLines)).join('\n')
}

function headLines(text, maxLines) {
  if (!text) return ''
  const lines = text.split('\n')
  return lines.slice(0, maxLines).join('\n')
}

function formatDiff3ForAi(segments) {
  let out = ''
  for (const seg of segments) {
    if (seg.type === 'text') {
      out += seg.text
    } else {
      out += '<<<<<<< OURS\n' + seg.ours
      if (seg.ours !== '' && !seg.ours.endsWith('\n')) out += '\n'
      out += '||||||| BASE\n' + seg.base
      if (seg.base !== '' && !seg.base.endsWith('\n')) out += '\n'
      out += '=======\n' + seg.theirs
      if (seg.theirs !== '' && !seg.theirs.endsWith('\n')) out += '\n'
      out += '>>>>>>> THEIRS\n'
    }
  }
  return out
}

let aiConflictBusy = false

/** Ask the session's LLM to suggest a merged result for one hunk or the whole file.
    Read-only: never writes to disk; the browser previews the suggestion for review. */
async function conflictResolveAi(payload) {
  if (aiConflictBusy) throw new PanelError('busy', 'an AI conflict suggestion is already being generated', 409)
  aiConflictBusy = true
  try {
    const view = await conflictGet(payload)
    if (view.mode !== 'text') {
      throw new PanelError('not-editable', 'this conflict cannot be resolved as text (' + (view.reason || view.mode) + ')', 409)
    }
    const hasHunk = payload.hunkIndex !== undefined && payload.hunkIndex !== null
    let system = ''
    let user = ''
    let scope = 'file'
    let hunkIndex = null

    if (hasHunk) {
      if (!Number.isInteger(payload.hunkIndex) || payload.hunkIndex < 0 || payload.hunkIndex >= view.conflicts) {
        throw badRequest('hunkIndex out of range')
      }
      scope = 'hunk'
      hunkIndex = payload.hunkIndex
      let ordinal = 0
      let segIndex = -1
      for (let i = 0; i < view.segments.length; i += 1) {
        if (view.segments[i].type !== 'conflict') continue
        if (ordinal === hunkIndex) { segIndex = i; break }
        ordinal += 1
      }
      const target = view.segments[segIndex]
      const before = segIndex > 0 && view.segments[segIndex - 1].type === 'text' ? tailLines(view.segments[segIndex - 1].text, AI_CONTEXT_LINES) : ''
      const after = segIndex + 1 < view.segments.length && view.segments[segIndex + 1].type === 'text' ? headLines(view.segments[segIndex + 1].text, AI_CONTEXT_LINES) : ''
      system = [
        'You resolve a single Git three-way merge conflict region.',
        'Output ONLY the exact replacement text for the conflict region itself.',
        'Do NOT include surrounding context, conflict markers (<<<<<<<, |||||||, =======, >>>>>>>), markdown code fences, or any explanation.',
        'Preserve indentation, style, and line endings of the file.',
      ].join('\n')
      user = [
        'File: ' + view.path,
        'Operation: ' + (view.operation || 'merge'),
        before !== '' ? '\n--- CONTEXT BEFORE (do not repeat) ---\n' + before : '',
        '\n--- BASE (common ancestor) ---\n' + target.base,
        '\n--- OURS (current branch) ---\n' + target.ours,
        '\n--- THEIRS (incoming branch) ---\n' + target.theirs,
        after !== '' ? '\n--- CONTEXT AFTER (do not repeat) ---\n' + after : '',
      ].filter(Boolean).join('\n')
      if (Buffer.byteLength(user, 'utf8') > MAX_AI_CONFLICT_BYTES) {
        throw new PanelError('too-large', 'conflict hunk is too large for AI resolution', 413)
      }
    } else {
      const diff3Text = formatDiff3ForAi(view.segments)
      if (Buffer.byteLength(diff3Text, 'utf8') > MAX_AI_CONFLICT_BYTES) {
        throw new PanelError('too-large', 'file is too large for whole-file AI resolution; resolve individual hunks instead', 413)
      }
      system = [
        'You resolve all Git three-way merge conflicts in a file.',
        'Output ONLY the complete resolved file content.',
        'Do NOT include conflict markers (<<<<<<<, |||||||, =======, >>>>>>>), markdown code fences, or any explanation.',
        'Preserve unchanged lines verbatim and keep original formatting.',
      ].join('\n')
      user = 'File: ' + view.path + '\nOperation: ' + (view.operation || 'merge') + '\n\n' + diff3Text
    }

    const result = await callSessionLlm(payload, { system, user, temperature: 0.1 })
    const content = stripCodeFence(result.text)
    if (content.trim() === '' && scope === 'file') {
      throw new PanelError('empty-output', 'the model returned empty conflict resolution', 502)
    }
    if (CONFLICT_MARKER_LINE.test(content)) {
      throw new PanelError('unresolved-markers', 'the model output still contains Git conflict markers', 502)
    }
    return {
      path: view.path,
      scope,
      hunkIndex,
      content,
      provider: result.provider,
      model: result.model,
      routeSource: result.routeSource,
      elapsedMs: result.elapsedMs,
    }
  } finally {
    aiConflictBusy = false
  }
}

export {
  MAX_CONFLICT_TEXT_BYTES,
  conflictGet, conflictSave, conflictTake, conflictContinue, conflictAbort, conflictResolveAi,
  parseConflictOutput,
}
