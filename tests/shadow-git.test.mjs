import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import {
  captureSnapshot,
  deleteRef,
  deleteWorkspaceShadow,
  diffCommits,
  diffFilePatch,
  gcShadow,
  isGitAvailable,
  measureDirBytes,
  readFileAtCommit,
  restoreFilesFromCommit,
} from '../src/host/shadow-git.js'

const execFileAsync = promisify(execFile)

async function makeTempDir(prefix) {
  return mkdtemp(path.join(os.tmpdir(), prefix))
}

test('shadow-git works on plain non-Git directory without creating .git inside workspace', async (t) => {
  if (!(await isGitAvailable())) {
    t.skip('git not available in test environment')
    return
  }

  const root = await makeTempDir('dsh-sg-plain-')
  const workspace = path.join(root, 'plain-work')
  const shadowRoot = path.join(root, 'shadow-store')
  await mkdir(workspace, { recursive: true })

  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })

  await writeFile(path.join(workspace, 'hello.txt'), 'line 1\nline 2\n', 'utf8')
  await writeFile(path.join(workspace, '中文 文件.txt'), '初始内容\n', 'utf8')
  await mkdir(path.join(workspace, 'node_modules', 'pkg'), { recursive: true })
  await writeFile(path.join(workspace, 'node_modules', 'pkg', 'index.js'), 'ignored', 'utf8')

  const before = await captureSnapshot(shadowRoot, workspace, 'refs/dsh-checkpoints/s1/cp1-before', 'before')
  assert.ok(before.commit)

  // Verify no .git directory was created inside the plain workspace
  await assert.rejects(() => stat(path.join(workspace, '.git')))

  // Mutate workspace: modify, add, delete
  await writeFile(path.join(workspace, 'hello.txt'), 'line 1\nline 2 edited\n', 'utf8')
  await writeFile(path.join(workspace, 'added.txt'), 'brand new\n', 'utf8')
  await rm(path.join(workspace, '中文 文件.txt'))

  const after = await captureSnapshot(shadowRoot, workspace, 'refs/dsh-checkpoints/s1/cp1-after', 'after')
  assert.ok(after.commit)
  assert.notEqual(before.commit, after.commit)

  const changed = await diffCommits(shadowRoot, workspace, before.commit, after.commit)
  const map = new Map(changed.map((c) => [c.path, c.change]))
  assert.equal(map.get('hello.txt'), 'modified')
  assert.equal(map.get('added.txt'), 'added')
  assert.equal(map.get('中文 文件.txt'), 'deleted')
  assert.equal(map.has('node_modules/pkg/index.js'), false)

  const patch = await diffFilePatch(shadowRoot, workspace, before.commit, after.commit, 'hello.txt')
  assert.match(patch, /-line 2/)
  assert.match(patch, /\+line 2 edited/)

  const oldBytes = await readFileAtCommit(shadowRoot, workspace, before.commit, '中文 文件.txt')
  assert.equal(oldBytes.toString('utf8'), '初始内容\n')

  // Restore all changed files back to before state
  const restored = await restoreFilesFromCommit(
    shadowRoot,
    workspace,
    before.commit,
    ['hello.txt', 'added.txt', '中文 文件.txt'],
  )
  assert.equal(restored.length, 3)
  assert.equal(await readFile(path.join(workspace, 'hello.txt'), 'utf8'), 'line 1\nline 2\n')
  assert.equal(await readFile(path.join(workspace, '中文 文件.txt'), 'utf8'), '初始内容\n')
  await assert.rejects(() => stat(path.join(workspace, 'added.txt')))

  // Size measurement, deleteRef, gc, deleteWorkspaceShadow
  const bytes = await measureDirBytes(shadowRoot)
  assert.ok(bytes > 0)
  assert.equal(await deleteRef(shadowRoot, workspace, 'refs/dsh-checkpoints/s1/cp1-before'), true)
  assert.equal(await deleteRef(shadowRoot, workspace, 'refs/dsh-checkpoints/s1/cp1-after'), true)
  await gcShadow(shadowRoot, workspace)
  await deleteWorkspaceShadow(shadowRoot, workspace)
  assert.equal(await measureDirBytes(before.shadowDir), 0)
})

test('shadow-git does not pollute existing Git repository status or HEAD', async (t) => {
  if (!(await isGitAvailable())) {
    t.skip('git not available in test environment')
    return
  }

  const root = await makeTempDir('dsh-sg-gitrepo-')
  const workspace = path.join(root, 'repo')
  const shadowRoot = path.join(root, 'shadow-store')
  await mkdir(workspace, { recursive: true })

  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })

  await execFileAsync('git', ['init', '--quiet'], { cwd: workspace })
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: workspace })
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: workspace })
  await writeFile(path.join(workspace, 'a.txt'), 'v1\n', 'utf8')
  await execFileAsync('git', ['add', 'a.txt'], { cwd: workspace })
  await execFileAsync('git', ['commit', '-m', 'init', '--quiet'], { cwd: workspace })

  const headBefore = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: workspace })).stdout.trim()
  const statusBefore = (await execFileAsync('git', ['status', '--porcelain'], { cwd: workspace })).stdout

  await captureSnapshot(shadowRoot, workspace, 'refs/dsh-checkpoints/s2/cp1-before', 'before')
  await writeFile(path.join(workspace, 'a.txt'), 'v2\n', 'utf8')
  await captureSnapshot(shadowRoot, workspace, 'refs/dsh-checkpoints/s2/cp1-after', 'after')

  const headAfter = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: workspace })).stdout.trim()
  assert.equal(headAfter, headBefore)
  const statusAfter = (await execFileAsync('git', ['status', '--porcelain'], { cwd: workspace })).stdout
  assert.equal(statusBefore, '')
  assert.match(statusAfter, /M a\.txt/)
})
