/**
 * Host refactor guard tests: single route metadata source, keyed reentrant
 * queue, sanitized git environment, shared numstat parsing and fs helpers.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, rmdir, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ROUTE_META, WRITE_METHODS as ROUTE_WRITE_METHODS } from '../src/host/routes.js'
import { WRITE_METHODS as CORE_WRITE_METHODS, createKeyedQueue, withRepoLock } from '../src/host/core.js'
import { ROUTES } from '../src/host/http.js'
import { createKeyedQueue as createQueue, normalizeLockPath } from '../src/host/queue.js'
import { sanitizedGitEnv, parseNumstatZ } from '../src/host/git.js'
import { pathExists, resolveInside, writeFileAtomic } from '../src/host/fs-util.js'
import { snapshotForUndo } from '../src/host/undo.js'

const WRITE_METHODS = CORE_WRITE_METHODS

test('route metadata is the single source of truth and includes rebaseAbort', () => {
  assert.equal(CORE_WRITE_METHODS, ROUTE_WRITE_METHODS)
  const routeNames = Object.keys(ROUTES).sort()
  assert.deepEqual(routeNames, Object.keys(ROUTE_META).sort(), 'every route has metadata and vice versa')
  for (const [method, route] of Object.entries(ROUTES)) {
    assert.equal(typeof route.handler, 'function', method + ' has a handler')
    assert.equal(route.write, ROUTE_META[method].write === true, method + ' write flag matches metadata')
    assert.equal(WRITE_METHODS.has(method), route.write, method + ' WRITE_METHODS agrees with route table')
  }
  assert.equal(ROUTES.rebaseAbort.write, true)
  assert.equal(WRITE_METHODS.has('rebaseAbort'), true)
  for (const readOnly of ['changes', 'stats', 'rollbackStatus', 'rollbackConfigGet', 'undoList', 'gitLogs']) {
    assert.equal(ROUTES[readOnly].write, false)
    assert.equal(WRITE_METHODS.has(readOnly), false)
  }
})

test('createKeyedQueue serializes one key and lets reentrant calls through', async () => {
  const queue = createKeyedQueue({ normalizeKey: (key) => String(key).toLowerCase(), reentrant: true })
  const events = []
  let releaseFirst
  const gate = new Promise((resolve) => { releaseFirst = resolve })
  const first = queue.withKey('A', async () => {
    events.push('first-start')
    await gate
    // Same-key reentrant call must not deadlock behind the outer holder.
    const inner = await queue.withKey('a', async () => { events.push('inner'); return 'inner-result' })
    events.push('first-end')
    return inner
  })
  const second = queue.withKey('a', async () => { events.push('second'); return 'second-result' })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(events, ['first-start'], 'second holder waits for the first')
  releaseFirst()
  assert.deepEqual(await Promise.all([first, second]), ['inner-result', 'second-result'])
  assert.deepEqual(events, ['first-start', 'inner', 'first-end', 'second'])
  await queue.whenIdle('A')
  assert.equal(queue.size(), 0)
})

test('withRepoLock is reentrant for the same normalized path (rollback self-deadlock M5)', async () => {
  const key = process.platform === 'win32' ? 'C:\\Temp\\Lock-A' : '/tmp/Lock-A'
  const variant = process.platform === 'win32' ? 'c:/temp/lock-a/' : '/tmp/./Lock-A/'
  let innerRan = false
  const result = await withRepoLock(key, async () => {
    return await withRepoLock(variant, async () => { innerRan = true; return 42 })
  })
  assert.equal(result, 42)
  assert.equal(innerRan, true)
  assert.equal(normalizeLockPath(key), normalizeLockPath(variant))
})

test('sanitizedGitEnv strips ambient repository-selection variables and applies extras', () => {
  const saved = {}
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'DSH_TEST_EXTRA']) saved[name] = process.env[name]
  try {
    process.env.GIT_DIR = '/ambient/dir'
    process.env.GIT_WORK_TREE = '/ambient/tree'
    process.env.GIT_INDEX_FILE = '/ambient/index'
    process.env.GIT_OBJECT_DIRECTORY = '/ambient/objects'
    process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = '/ambient/alt'
    process.env.GIT_COMMON_DIR = '/ambient/common'
    process.env.DSH_TEST_EXTRA = 'keep'
    const clean = sanitizedGitEnv()
    for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR']) {
      assert.equal(clean[name], undefined, name + ' must be stripped')
    }
    assert.equal(clean.GIT_TERMINAL_PROMPT, '0')
    assert.equal(clean.DSH_TEST_EXTRA, 'keep')
    const withIndex = sanitizedGitEnv({ GIT_INDEX_FILE: '/shadow/tmp-index' })
    assert.equal(withIndex.GIT_INDEX_FILE, '/shadow/tmp-index', 'explicit extras are allowed back in')
    assert.equal(withIndex.GIT_DIR, undefined)
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test('parseNumstatZ resolves rename destinations and never emits an empty path (M3)', () => {
  const stdout = [
    '3\t1\tsrc/main.js',
    '5\t0\t', 'old name.txt', 'new name.txt',
    '-\t-\tbinary.bin',
    '0\t2\t', 'dir/old.js', 'dir/new.js',
    '',
  ].join('\u0000')
  const entries = parseNumstatZ(stdout)
  assert.deepEqual(entries, [
    { path: 'src/main.js', additions: 3, deletions: 1, binary: false },
    { path: 'new name.txt', origPath: 'old name.txt', additions: 5, deletions: 0, binary: false },
    { path: 'binary.bin', additions: 0, deletions: 0, binary: true },
    { path: 'dir/new.js', origPath: 'dir/old.js', additions: 0, deletions: 2, binary: false },
  ])
  for (const entry of entries) assert.ok(entry.path !== '', 'no entry has an empty path')
  assert.deepEqual(parseNumstatZ(''), [])
})

test('fs-util: atomic writes never collide in the same millisecond and leave no temp files', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-board-fsutil-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const target = path.join(dir, 'nested', 'record.json')
  const payloads = Array.from({ length: 24 }, (_, index) => JSON.stringify({ index }))
  await Promise.all(payloads.map((payload) => writeFileAtomic(target, payload, 'utf8')))
  const settled = await readFile(target, 'utf8')
  assert.ok(payloads.includes(settled), 'file content is one complete payload, never interleaved')
  const names = await readdir(path.dirname(target))
  assert.deepEqual(names, ['record.json'], 'no temp sibling survives a successful atomic write')
  assert.equal(await pathExists(target), true)
  assert.equal(await pathExists(path.join(dir, 'missing')), false)
})

test('snapshotForUndo rejects an oversized file from stat.size before reading it (H1)', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-board-undo-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const big = path.join(dir, 'big.bin')
  await writeFile(big, Buffer.alloc(4 * 1024 * 1024 + 1, 0x61))
  assert.equal(await snapshotForUndo(dir, ['big.bin']), null)
  await writeFile(path.join(dir, 'small.txt'), 'ok')
  const small = await snapshotForUndo(dir, ['small.txt'])
  assert.ok(Array.isArray(small) && small.length === 1 && small[0].rel === 'small.txt')
})

test('fs-util: resolveInside rejects traversal and symlinked parent escapes (M4)', async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'dsh-board-inside-'))
  const root = path.join(base, 'root')
  const outside = path.join(base, 'outside')
  await mkdir(root, { recursive: true })
  await mkdir(outside, { recursive: true })
  t.after(async () => {
    // On Windows a directory junction must be removed before its parent tree;
    // recursive rm of the parent otherwise trips over the reparse point.
    try { await rmdir(path.join(root, 'link')) } catch { /* not created or not a junction */ }
    await rm(base, { recursive: true, force: true, maxRetries: 5 })
  })
  const ok = await resolveInside(root, 'a/b/new.txt')
  assert.equal(ok, path.resolve(root, 'a', 'b', 'new.txt'))
  await assert.rejects(() => resolveInside(root, '../outside/evil.txt'), (error) => error.code === 'path-escape')
  await assert.rejects(() => resolveInside(root, '..\\outside\\evil.txt'), (error) => error.code === 'path-escape')
  await assert.rejects(() => resolveInside(root, ''), (error) => error.code === 'path-escape')
  let linked = false
  try {
    await symlink(outside, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    linked = true
  } catch (error) {
    if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error
  }
  if (linked) {
    await assert.rejects(() => resolveInside(root, 'link/evil.txt'), (error) => error.code === 'path-escape')
    await assert.rejects(() => resolveInside(root, 'link/sub/new.txt'), (error) => error.code === 'path-escape')
  }
})
