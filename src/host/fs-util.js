/**
 * dsh-git-board host: shared async filesystem helpers.
 *
 * Every write in the host goes through writeFileAtomic (unique temp sibling +
 * rename) and every path that is derived from repository-relative input goes
 * through resolveInside, which checks the nearest existing ancestor directory
 * against the realpath of the workspace root so a symlinked parent cannot
 * escape the checkout.
 */
import { randomUUID } from 'node:crypto'
import { access, mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

function escapeError(message = 'path escapes root') {
  const error = new Error(message)
  error.code = 'path-escape'
  return error
}

/** True when anything (file, directory, symlink) exists at target. */
async function pathExists(target) {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

/**
 * Write a sibling temp file (process id + random UUID, so two writes in the
 * same millisecond never collide) and atomically rename it over `file`.
 */
async function writeFileAtomic(file, data, options = {}) {
  const target = path.resolve(file)
  const dir = path.dirname(target)
  await mkdir(dir, { recursive: true })
  const tmp = target + '.' + process.pid + '.' + randomUUID() + '.tmp'
  const encoding = typeof options === 'string' ? options : options.encoding
  const writeOptions = encoding === undefined ? {} : { encoding }
  const mode = typeof options === 'object' && options !== null ? options.mode : undefined
  if (mode !== undefined) writeOptions.mode = mode
  try {
    await writeFile(tmp, data, writeOptions)
    /* Windows can briefly refuse a rename-over-existing destination while
       another writer or scanner holds it; retry transient sharing errors. */
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(tmp, target)
        break
      } catch (error) {
        const transient = error !== null && typeof error === 'object'
          && (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'EBUSY')
        if (!transient || attempt >= 8) throw error
        await new Promise((resolve) => setTimeout(resolve, 5 * (attempt + 1)))
      }
    }
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
  return target
}

/**
 * Resolve `relPath` under `root` and refuse anything that is not contained in
 * the real workspace tree. The target itself does not need to exist yet: the
 * nearest existing ancestor directory is resolved with realpath and checked
 * against realpath(root). Throws an Error with code 'path-escape' otherwise.
 */
async function resolveInside(root, relPath) {
  if (typeof relPath !== 'string' || relPath === '' || relPath.includes('\u0000')) {
    throw escapeError('invalid relative path')
  }
  const resolvedRoot = path.resolve(root)
  let realRoot
  try { realRoot = await realpath(resolvedRoot) } catch { realRoot = resolvedRoot }
  const target = path.resolve(realRoot, relPath)
  const rel = path.relative(realRoot, target)
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) throw escapeError()

  // Validate the nearest existing ancestor directory (the target itself may be
  // a symlink that a caller intentionally replaces, so start from its parent).
  let ancestor = path.dirname(target)
  for (;;) {
    let realAncestor
    try {
      realAncestor = await realpath(ancestor)
    } catch (error) {
      if (error !== null && typeof error === 'object' && error.code === 'ENOENT') {
        const parent = path.dirname(ancestor)
        if (parent === ancestor) throw escapeError()
        ancestor = parent
        continue
      }
      throw error
    }
    const inside = path.relative(realRoot, realAncestor)
    if (inside.startsWith('..') || path.isAbsolute(inside)) throw escapeError()
    return target
  }
}

export { pathExists, writeFileAtomic, resolveInside }
