/**
 * dsh-git-board — real-git tests for the three-way conflict resolver.
 * Uses local bare remotes only; no network, no user repositories.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  conflictGet, conflictSave, conflictTake, conflictContinue, conflictAbort, conflictResolveAi, parseConflictOutput,
} from '../src/host/conflict.js'
import { setCommitServices } from '../src/host/commit-message.js'

function raw(cwd, args, allowFail = false) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' },
  })
  if (!allowFail && result.status !== 0) {
    throw new Error('git ' + args.join(' ') + ' failed: ' + (result.stderr || result.stdout))
  }
  return result
}

function configure(repo) {
  raw(repo, ['config', 'user.name', 'DSH Conflict Test'])
  raw(repo, ['config', 'user.email', 'conflict-test@example.invalid'])
  raw(repo, ['config', 'commit.gpgsign', 'false'])
}

/** A diverged local/peer pair over a bare remote, both editing the same line. */
function makeConflictFixture(options = {}) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'dsh-gsa-test-'))
  const bare = path.join(base, 'remote.git')
  const local = path.join(base, 'local')
  const peer = path.join(base, 'peer')
  raw(base, ['init', '--bare', '-b', 'main', bare])
  raw(base, ['clone', bare, local])
  configure(local)
  const name = options.file || 'story.txt'
  const initial = options.initial || 'line one\nbase value\nline three\n'
  const localText = options.local || 'line one\nours value\nline three\n'
  const peerText = options.peer || 'line one\ntheirs value\nline three\n'
  writeFileSync(path.join(local, name), initial)
  raw(local, ['add', name])
  raw(local, ['commit', '-m', 'base'])
  raw(local, ['push', '-u', 'origin', 'main'])
  raw(base, ['clone', bare, peer])
  configure(peer)
  writeFileSync(path.join(local, name), localText)
  raw(local, ['add', name])
  raw(local, ['commit', '-m', 'local work'])
  writeFileSync(path.join(peer, name), peerText)
  raw(peer, ['add', name])
  raw(peer, ['commit', '-m', 'peer work'])
  raw(peer, ['push', 'origin', 'main'])
  const payload = { cwd: local, repoRoot: local }
  return { base, bare, local, peer, name, payload }
}

test('diff3 parser splits plain text and three-way conflict blocks', () => {
  const open = '<'.repeat(16)
  const bar = '|'.repeat(16)
  const eq = '='.repeat(16)
  const gt = '>'.repeat(16)
  const text = 'head\r\n' + open + ' OURS\r\nours\r\n' + bar + ' BASE\r\nbase\r\n' + eq + '\r\ntheirs\r\n' + gt + ' THEIRS\r\ntail\r\n'
  assert.deepEqual(parseConflictOutput(text), [
    { type: 'text', text: 'head\r\n' },
    { type: 'conflict', ours: 'ours\r\n', base: 'base\r\n', theirs: 'theirs\r\n' },
    { type: 'text', text: 'tail\r\n' },
  ])
  assert.throws(() => parseConflictOutput(open + ' OURS\nhalf a block\n'), /incomplete/)
})

test('merge pull: inspect three stages, block continue, save resolution, continue', async () => {
  const fx = makeConflictFixture()
  try {
    const pulled = raw(fx.local, ['pull', '--no-rebase', 'origin', 'main'], true)
    assert.notEqual(pulled.status, 0)
    const view = await conflictGet({ ...fx.payload, path: fx.name })
    assert.equal(view.operation, 'merge')
    assert.equal(view.mode, 'text')
    assert.equal(view.conflicts, 1)
    assert.deepEqual(view.versions, { base: true, ours: true, theirs: true })
    const block = view.segments.find((segment) => segment.type === 'conflict')
    assert.match(block.ours, /ours value/)
    assert.match(block.theirs, /theirs value/)
    assert.match(block.base, /base value/)
    assert.equal(view.segments.filter((s) => s.type === 'conflict').length, 1)

    await assert.rejects(conflictSave({ ...fx.payload, path: '../outside.txt', content: 'x' }), /inside the repository/)
    await assert.rejects(conflictSave({ ...fx.payload, path: 'other.txt', content: 'x' }), /not currently conflicted/)
    await assert.rejects(conflictContinue(fx.payload), /still unresolved/)

    const saved = await conflictSave({ ...fx.payload, path: fx.name, content: 'line one\nresolved manually\nline three\n' })
    assert.equal(saved.staged, true)
    assert.equal(readFileSync(path.join(fx.local, fx.name), 'utf8'), 'line one\nresolved manually\nline three\n')
    assert.equal(raw(fx.local, ['ls-files', '-u']).stdout.trim(), '')
    await assert.rejects(conflictGet({ ...fx.payload, path: fx.name }), /not currently conflicted/)
    const continued = await conflictContinue(fx.payload)
    assert.equal(continued.operation, 'merge')
    assert.notEqual(raw(fx.local, ['rev-parse', '--verify', '-q', 'MERGE_HEAD'], true).status, 0)
    assert.equal(raw(fx.local, ['log', '-1', '--pretty=%p']).stdout.trim().split(/\s+/).length, 2)
    assert.equal(readFileSync(path.join(fx.local, fx.name), 'utf8'), 'line one\nresolved manually\nline three\n')
  } finally {
    rmSync(fx.base, { recursive: true, force: true })
  }
})

test('rebase pull: resolve with whole incoming version and continue the replay', async () => {
  const fx = makeConflictFixture()
  try {
    const pulled = raw(fx.local, ['pull', '--rebase', 'origin', 'main'], true)
    assert.notEqual(pulled.status, 0)
    const view = await conflictGet({ ...fx.payload, path: fx.name })
    assert.equal(view.operation, 'rebase')
    assert.equal(view.mode, 'text')
    assert.equal(view.conflicts, 1)
    const taken = await conflictTake({ ...fx.payload, path: fx.name, side: 'theirs' })
    assert.equal(taken.deleted, false)
    assert.equal(taken.staged, true)
    assert.match(readFileSync(path.join(fx.local, fx.name), 'utf8'), /ours value/)
    const continued = await conflictContinue(fx.payload)
    assert.equal(continued.operation, 'rebase')
    const status = raw(fx.local, ['status', '--porcelain=v1']).stdout.trim()
    assert.equal(status, '')
    const subjects = raw(fx.local, ['log', '--format=%s']).stdout.trim().split(/\r?\n/)
    assert.deepEqual(subjects.slice(0, 3), ['local work', 'peer work', 'base'])
    assert.equal(raw(fx.local, ['rev-list', '--merges', 'HEAD~2..HEAD']).stdout.trim(), '')
  } finally {
    rmSync(fx.base, { recursive: true, force: true })
  }
})

test('abort restores the pre-merge working tree and clears the operation', async () => {
  const fx = makeConflictFixture()
  try {
    assert.notEqual(raw(fx.local, ['pull', '--no-rebase', 'origin', 'main'], true).status, 0)
    assert.equal((await conflictGet({ ...fx.payload, path: fx.name })).operation, 'merge')
    const aborted = await conflictAbort(fx.payload)
    assert.equal(aborted.operation, 'merge')
    assert.notEqual(raw(fx.local, ['rev-parse', '--verify', '-q', 'MERGE_HEAD'], true).status, 0)
    assert.equal(raw(fx.local, ['status', '--porcelain=v1']).stdout.trim(), '')
    assert.match(readFileSync(path.join(fx.local, fx.name), 'utf8'), /ours value/)
  } finally {
    rmSync(fx.base, { recursive: true, force: true })
  }
})

test('binary conflict reports unsupported for text editing but accepts a whole side byte-for-byte', async () => {
  const initial = Buffer.from([0, 1, 2, 3, 4, 5])
  const localBytes = Buffer.from([0, 1, 99, 3, 4, 5])
  const peerBytes = Buffer.from([0, 1, 77, 3, 4, 5])
  const base = mkdtempSync(path.join(os.tmpdir(), 'dsh-gsa-binary-'))
  try {
    const bare = path.join(base, 'remote.git')
    const local = path.join(base, 'local')
    const peer = path.join(base, 'peer')
    raw(base, ['init', '--bare', '-b', 'main', bare])
    raw(base, ['clone', bare, local])
    configure(local)
    writeFileSync(path.join(local, 'asset.bin'), initial)
    raw(local, ['add', 'asset.bin'])
    raw(local, ['commit', '-m', 'base'])
    raw(local, ['push', '-u', 'origin', 'main'])
    raw(base, ['clone', bare, peer])
    configure(peer)
    writeFileSync(path.join(local, 'asset.bin'), localBytes)
    raw(local, ['add', 'asset.bin'])
    raw(local, ['commit', '-m', 'local binary'])
    writeFileSync(path.join(peer, 'asset.bin'), peerBytes)
    raw(peer, ['add', 'asset.bin'])
    raw(peer, ['commit', '-m', 'peer binary'])
    raw(peer, ['push', 'origin', 'main'])
    assert.notEqual(raw(local, ['pull', '--no-rebase', 'origin', 'main'], true).status, 0)
    const view = await conflictGet({ cwd: local, repoRoot: local, path: 'asset.bin' })
    assert.equal(view.mode, 'unsupported')
    assert.equal(view.reason, 'binary')
    await assert.rejects(conflictSave({ cwd: local, repoRoot: local, path: 'asset.bin', content: 'text' }), /cannot be edited as text/)
    await conflictTake({ cwd: local, repoRoot: local, path: 'asset.bin', side: 'theirs' })
    assert.deepEqual(readFileSync(path.join(local, 'asset.bin')), peerBytes)
    await conflictContinue({ cwd: local, repoRoot: local })
    assert.deepEqual(readFileSync(path.join(local, 'asset.bin')), peerBytes)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('conflictResolveAi suggests hunk and whole-file merges without writing disk', async () => {
  const fx = makeConflictFixture()
  try {
    assert.notEqual(raw(fx.local, ['pull', '--no-rebase', 'origin', 'main'], true).status, 0)
    const beforeDisk = readFileSync(path.join(fx.local, fx.name), 'utf8')

    setCommitServices(null)
    await assert.rejects(
      conflictResolveAi({ ...fx.payload, path: fx.name, sessionId: 's1' }),
      (err) => err && err.code === 'no-host-service',
    )

    let nextReply = '```txt\nresolved hunk\n```'
    setCommitServices({
      sessions: {
        list: () => [{ id: 's1', requestHeader: () => ({ config: { provider: 'mock', model: 'mock-1' } }) }],
      },
      llm: {
        listProviders: () => [{ id: 'mock' }],
        listModels: async () => [{ id: 'mock-1' }],
        stream: async function* () {
          yield { type: 'text-delta', text: nextReply }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
    })

    const hunkRes = await conflictResolveAi({ ...fx.payload, path: fx.name, hunkIndex: 0, sessionId: 's1' })
    assert.equal(hunkRes.scope, 'hunk')
    assert.equal(hunkRes.hunkIndex, 0)
    assert.equal(hunkRes.content, 'resolved hunk')
    assert.equal(readFileSync(path.join(fx.local, fx.name), 'utf8'), beforeDisk)

    nextReply = 'header\nmerged line\nfooter\n'
    const fileRes = await conflictResolveAi({ ...fx.payload, path: fx.name, sessionId: 's1' })
    assert.equal(fileRes.scope, 'file')
    assert.equal(fileRes.content, 'header\nmerged line\nfooter\n')

    nextReply = '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> branch\n'
    await assert.rejects(
      conflictResolveAi({ ...fx.payload, path: fx.name, sessionId: 's1' }),
      (err) => err && err.code === 'unresolved-markers',
    )
  } finally {
    setCommitServices(null)
    rmSync(fx.base, { recursive: true, force: true })
  }
})
