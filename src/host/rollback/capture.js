/**
 * Rollback capture engine: content-addressed blobs plus the file-blobs
 * workspace snapshot (the legacy engine and graceful fallback when shadow-git
 * is unavailable).
 */
import { lstat, readFile, readdir, readlink, stat } from 'node:fs/promises'
import path from 'node:path'
import { PanelError, messageOf } from '../core.js'
import {
  MAX_FILE_BYTES, MAX_TOTAL_BYTES, MAX_FILES, MAX_LISTED_OMISSIONS, EXCLUDED_DIRS, EXCLUDED_PREFIXES, HASH_VERIFY_TTL_MS,
  blobPath, blobExists, storeBlob, getHashCache, setHashCache, hashCache, sha256,
} from './store.js'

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

export { capturePath, captureWorkspace }
