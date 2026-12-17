/**
 * dsh-git-board host: shared keyed serial queue.
 *
 * All per-key workspaces (repository writes, shadow-git repository access and
 * per-session checkpoint mutations) use this primitive. AsyncLocalStorage
 * records the keys held by the current async context so a reentrant call for a
 * key the caller already owns runs immediately instead of waiting on itself.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import path from 'node:path'

/** Canonical path lock key: absolute, lower-cased on Windows. */
function normalizeLockPath(value) {
  const resolved = path.resolve(String(value))
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function createKeyedQueue({ normalizeKey = (key) => key, reentrant = false } = {}) {
  const tails = new Map()
  const held = new AsyncLocalStorage()

  function withKey(rawKey, work) {
    const key = normalizeKey(rawKey)
    const current = held.getStore()
    if (reentrant && current !== undefined && current.has(key)) {
      return Promise.resolve().then(() => work())
    }
    const inherited = current === undefined ? [] : [...current]
    const execute = () => {
      const next = new Set(inherited)
      next.add(key)
      return held.run(next, work)
    }
    const previous = tails.get(key)
    const run = previous === undefined ? Promise.resolve().then(execute) : previous.then(execute, execute)
    const settled = run.then(() => undefined, () => undefined)
    tails.set(key, settled)
    settled.then(() => {
      if (tails.get(key) === settled) tails.delete(key)
    })
    return run
  }

  async function whenIdle(rawKey) {
    const key = normalizeKey(rawKey)
    for (;;) {
      const tail = tails.get(key)
      if (tail === undefined) return
      await tail
      if (tails.get(key) === tail || tails.get(key) === undefined) return
    }
  }

  function clear() {
    tails.clear()
  }

  return { withKey, whenIdle, clear, size: () => tails.size }
}

export { createKeyedQueue, normalizeLockPath }
