/**
 * Shadow Git snapshot engine for dsh-git-board checkpoints.
 *
 * Uses a bare repository under DSH_HOME/plugin-data/dsh-git-board/rollback/shadow-git
 * with explicit --git-dir and --work-tree so both plain non-Git directories and
 * existing Git repositories share one deduplicated Git-native snapshot store
 * without creating or touching any .git directory inside the workspace.
 */
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, rm, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { withShadowLock, normalizeLockPath } from './core.js'
import { gitBinary, sanitizedGitEnv } from './git.js'
import { pathExists, resolveInside, writeFileAtomic } from './fs-util.js'

const execFileAsync = promisify(execFile)

const MAX_FILE_BYTES = 8 * 1024 * 1024
const GIT_MAX_BUFFER = 64 * 1024 * 1024
const GIT_TIMEOUT_MS = 60_000

const DEFAULT_EXCLUDES = [
  '.git/',
  '.hg/',
  '.svn/',
  'node_modules/',
  '.tmp/',
  '.cache/',
  '.venv/',
  'venv/',
  'env/',
  '__pycache__/',
  '.pytest_cache/',
  '.mypy_cache/',
  '.ruff_cache/',
  '.tox/',
  '.next/',
  '.nuxt/',
  '.turbo/',
  '.parcel-cache/',
  '.gradle/',
  'dist/',
  'build/',
  'target/',
  'coverage/',
  'backup-*/',
  '_profile-backup-*/',
  '.plugin-upgrade-backup-*/',
  '_tmp*/',
  '_cc_reverse/',
  '_perf/',
]

let cachedGitAvailable = null

function toPosixPath(relPath) {
  return String(relPath).replace(/\\/g, '/')
}

function validateRelativePath(workspaceRoot, relPath) {
  const posix = toPosixPath(relPath).replace(/^\/+/, '')
  if (posix === '' || posix.includes('\u0000')) {
    throw new Error(`Invalid relative path: ${relPath}`)
  }
  const resolvedRoot = path.resolve(workspaceRoot)
  const target = path.resolve(resolvedRoot, posix)
  const rel = path.relative(resolvedRoot, target)
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path escapes workspace root: ${relPath}`)
  }
  return { posix, abs: target }
}

async function runShadowGit(args, options = {}) {
  const execOpts = {
    cwd: options.cwd,
    env: sanitizedGitEnv(options.env),
    maxBuffer: GIT_MAX_BUFFER,
    timeout: options.timeoutMs || GIT_TIMEOUT_MS,
    windowsHide: true,
    encoding: options.encoding === 'buffer' ? 'buffer' : 'utf8',
  }
  const { stdout } = await execFileAsync(gitBinary(), args, execOpts)
  return stdout
}

export function resetGitAvailableCache() {
  cachedGitAvailable = null
}

export async function isGitAvailable() {
  if (cachedGitAvailable !== null) return cachedGitAvailable
  try {
    await runShadowGit(['--version'], { timeoutMs: 5000 })
    cachedGitAvailable = true
  } catch {
    cachedGitAvailable = false
  }
  return cachedGitAvailable
}

export function shadowDirForWorkspace(shadowRoot, workspaceRoot) {
  const key = normalizeLockPath(workspaceRoot)
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 24)
  return path.join(path.resolve(shadowRoot), `${hash}.git`)
}

export async function ensureShadowRepo(shadowRoot, workspaceRoot) {
  const shadowDir = shadowDirForWorkspace(shadowRoot, workspaceRoot)
  const headFile = path.join(shadowDir, 'HEAD')
  const exists = await pathExists(headFile)

  if (!exists) {
    await mkdir(shadowDir, { recursive: true })
    await runShadowGit(['init', '--bare', '--quiet', shadowDir])
    const configs = [
      ['user.name', 'dsh-git-board'],
      ['user.email', 'checkpoints@dsh-git-board.local'],
      ['core.autocrlf', 'false'],
      ['core.safecrlf', 'false'],
      ['core.quotepath', 'false'],
      ['core.longpaths', 'true'],
      ['gc.auto', '0'],
    ]
    for (const [key, val] of configs) {
      await runShadowGit(['--git-dir', shadowDir, 'config', '--local', key, val])
    }
  }

  const infoDir = path.join(shadowDir, 'info')
  await mkdir(infoDir, { recursive: true })
  const excludePath = path.join(infoDir, 'exclude')
  await writeFileAtomic(excludePath, `${DEFAULT_EXCLUDES.join('\n')}\n`, 'utf8')

  return shadowDir
}

async function removeOversizedFromIndex(shadowDir, indexFile) {
  const env = { GIT_INDEX_FILE: indexFile }
  const raw = await runShadowGit(
    ['--git-dir', shadowDir, 'ls-files', '-s', '-z'],
    { env },
  )
  if (!raw) return
  const records = raw.split('\0').filter(Boolean)
  if (records.length === 0) return

  const entries = []
  for (const rec of records) {
    const tab = rec.indexOf('\t')
    if (tab === -1) continue
    const meta = rec.slice(0, tab).split(' ')
    const mode = meta[0]
    const oid = meta[1]
    const filePath = rec.slice(tab + 1)
    if (mode === '160000' || !oid) continue // skip gitlinks
    entries.push({ oid, filePath })
  }
  if (entries.length === 0) return

  // Check blob sizes via git cat-file --batch-check in chunks if needed
  const oversized = []
  const chunkSize = 500
  for (let i = 0; i < entries.length; i += chunkSize) {
    const slice = entries.slice(i, i + chunkSize)
    const oidsInput = `${slice.map((e) => e.oid).join('\n')}\n`
    const sizesOut = await new Promise((resolve, reject) => {
      const child = execFile(
        gitBinary(),
        ['--git-dir', shadowDir, 'cat-file', '--batch-check=%(objectsize)'],
        {
          env: sanitizedGitEnv(),
          maxBuffer: GIT_MAX_BUFFER,
          timeout: GIT_TIMEOUT_MS,
          windowsHide: true,
          encoding: 'utf8',
        },
        (err, stdout) => {
          if (err) reject(err)
          else resolve(stdout)
        },
      )
      child.stdin.end(oidsInput)
    })
    const lines = sizesOut.split(/\r?\n/)
    for (let j = 0; j < slice.length; j += 1) {
      const bytes = Number(lines[j])
      if (Number.isFinite(bytes) && bytes > MAX_FILE_BYTES) {
        oversized.push(slice[j].filePath)
      }
    }
  }

  if (oversized.length > 0) {
    await runShadowGit(
      ['--git-dir', shadowDir, 'rm', '--cached', '--ignore-unmatch', '-f', '--', ...oversized],
      { env },
    )
  }
}

export async function captureSnapshot(shadowRoot, workspaceRoot, refName, message = 'dsh checkpoint') {
  const resolvedWorkspace = path.resolve(workspaceRoot)
  const shadowDir = shadowDirForWorkspace(shadowRoot, resolvedWorkspace)
  return withShadowLock(shadowDir, async () => {
    await ensureShadowRepo(shadowRoot, resolvedWorkspace)
    const indexFile = path.join(shadowDir, `tmp-index-${randomUUID()}`)
    const env = { GIT_INDEX_FILE: indexFile }

    try {
      await runShadowGit(
        ['--git-dir', shadowDir, '--work-tree', resolvedWorkspace, 'add', '-A', '--', '.'],
        { env, cwd: resolvedWorkspace },
      )
      await removeOversizedFromIndex(shadowDir, indexFile)

      const tree = (await runShadowGit(
        ['--git-dir', shadowDir, 'write-tree'],
        { env },
      )).trim()

      const commit = (await runShadowGit(
        ['--git-dir', shadowDir, 'commit-tree', tree, '-m', String(message || 'dsh checkpoint')],
        { env },
      )).trim()

      if (refName) {
        await runShadowGit(['--git-dir', shadowDir, 'update-ref', refName, commit])
      }

      return { commit, tree, shadowDir }
    } finally {
      await rm(indexFile, { force: true }).catch(() => {})
    }
  })
}

export async function diffCommits(shadowRoot, workspaceRoot, fromCommit, toCommit) {
  const shadowDir = shadowDirForWorkspace(shadowRoot, workspaceRoot)
  return withShadowLock(shadowDir, async () => {
    const raw = await runShadowGit([
      '--git-dir', shadowDir,
      'diff-tree', '-r', '--no-renames', '--name-status', '-z',
      fromCommit, toCommit,
    ])
    if (!raw) return []
    const tokens = raw.split('\0')
    const result = []
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const status = tokens[i]
      const filePath = tokens[i + 1]
      if (!status || !filePath) continue
      let change = 'modified'
      if (status.startsWith('A')) change = 'added'
      else if (status.startsWith('D')) change = 'deleted'
      else change = 'modified'
      result.push({ path: filePath, change })
    }
    return result
  })
}

export async function diffFilePatch(shadowRoot, workspaceRoot, fromCommit, toCommit, relPath) {
  const shadowDir = shadowDirForWorkspace(shadowRoot, workspaceRoot)
  const posix = toPosixPath(relPath).replace(/^\/+/, '')
  return withShadowLock(shadowDir, async () => {
    const out = await runShadowGit([
      '--git-dir', shadowDir,
      'diff', '--no-color', '--no-ext-diff',
      fromCommit, toCommit, '--', posix,
    ])
    return out
  })
}

export async function readFileAtCommit(shadowRoot, workspaceRoot, commit, relPath) {
  const shadowDir = shadowDirForWorkspace(shadowRoot, workspaceRoot)
  const posix = toPosixPath(relPath).replace(/^\/+/, '')
  return withShadowLock(shadowDir, async () => {
    try {
      const buf = await runShadowGit(
        ['--git-dir', shadowDir, 'show', `${commit}:${posix}`],
        { encoding: 'buffer' },
      )
      return Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
    } catch {
      return null
    }
  })
}

export async function restoreFilesFromCommit(shadowRoot, workspaceRoot, commit, paths) {
  const resolvedWorkspace = path.resolve(workspaceRoot)
  const list = Array.isArray(paths) ? paths : []
  const shadowDir = shadowDirForWorkspace(shadowRoot, resolvedWorkspace)
  return withShadowLock(shadowDir, async () => {
    const restored = []
    for (const item of list) {
      const { posix } = validateRelativePath(resolvedWorkspace, item)
      const abs = await resolveInside(resolvedWorkspace, posix)
      const content = await readFileAtCommit(shadowRoot, resolvedWorkspace, commit, posix)
      if (content !== null) {
        await writeFileAtomic(abs, content)
      } else {
        await unlink(abs).catch((err) => {
          if (err && err.code !== 'ENOENT') throw err
        })
      }
      restored.push(posix)
    }
    return restored
  })
}

export async function deleteRef(shadowRoot, workspaceRoot, refName) {
  const shadowDir = shadowDirForWorkspace(shadowRoot, workspaceRoot)
  return withShadowLock(shadowDir, async () => {
    try {
      await stat(path.join(shadowDir, 'HEAD'))
    } catch {
      return false
    }
    try {
      await runShadowGit(['--git-dir', shadowDir, 'update-ref', '-d', refName])
      return true
    } catch {
      return false
    }
  })
}

export async function deleteWorkspaceShadow(shadowRoot, workspaceRoot) {
  const shadowDir = shadowDirForWorkspace(shadowRoot, workspaceRoot)
  return withShadowLock(shadowDir, async () => {
    await rm(shadowDir, { recursive: true, force: true })
  })
}

/**
 * Delete every shadow repository under shadowRoot one by one, each under its
 * own lock, so a clear-all never races an in-flight capture/diff/restore.
 */
export async function deleteAllWorkspaceShadows(shadowRoot) {
  const resolvedRoot = path.resolve(shadowRoot)
  let entries = []
  try {
    entries = await readdir(resolvedRoot, { withFileTypes: true })
  } catch {
    return 0
  }
  let removed = 0
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.endsWith('.git')) continue
    const shadowDir = path.join(resolvedRoot, entry.name)
    await withShadowLock(shadowDir, async () => {
      await rm(shadowDir, { recursive: true, force: true })
      removed += 1
    })
  }
  return removed
}

export async function gcShadow(shadowRoot, workspaceRoot) {
  const shadowDir = shadowDirForWorkspace(shadowRoot, workspaceRoot)
  return withShadowLock(shadowDir, async () => {
    try {
      await stat(path.join(shadowDir, 'HEAD'))
    } catch {
      return
    }
    try {
      await runShadowGit(['--git-dir', shadowDir, 'gc', '--prune=now', '--quiet'])
    } catch {
      // Ignore transient gc lock failures
    }
  })
}

export async function measureDirBytes(dirPath) {
  let total = 0
  async function walk(current) {
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
      } else if (entry.isFile()) {
        try {
          const info = await stat(full)
          total += info.size
        } catch {
          // ignore race
        }
      }
    }
  }
  await walk(dirPath)
  return total
}
