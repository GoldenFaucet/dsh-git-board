/** dsh-git-board host: POST /dsh-git-board/api/<method> and its trust fence. */

import { PanelError, badRequest, messageOf, withRepoLock, lockKeyOf } from './core.js'
import { ROUTE_META } from './routes.js'

import { summary, changes, stats, branches, log, me, mergePoint, commitDetail, diff, compare, gitLogs } from './read.js'

import {

  stage, unstage, discard, gitignoreAdd, commit, checkout, branchCreate, worktreeAdd, worktreeRemove,

  worktreePrune, branchUpstream, branchRename, branchDelete, merge, mergeAbort, rebase, rebaseAbort,

  remoteAdd, remoteRemove, branchDeleteRemote, tagDeleteRemote, pushTags, stashClear,

  cherryPick, revert, reset, fetch, pull, push, stashList, stashPush, stashApply,

  stashDrop, tagCreate, tagDelete, clone, repoInit, repoRemoveGit,

} from './write.js'

import { undoList, undoApply } from './undo.js'

import { repos, openRepo, version } from './repos.js'
import { diagnostics } from './git.js'

import { commitMessage, commitModels, commitEfforts } from './commit-message.js'
import { conflictGet, conflictSave, conflictTake, conflictContinue, conflictAbort, conflictResolveAi } from './conflict.js'
import {
  rollbackStatus, rollbackToPoint, rollbackRestore, rollbackTurnFiles, rollbackTurnDiff,
  rollbackDelete, rollbackClear, rollbackInventory, rollbackRestoreFiles, rollbackConfigGet, rollbackConfigSet,
} from './rollback.js'



const ROUTE_PREFIX = '/dsh-git-board/api'



const HANDLERS = {
  version,
  diagnostics,
  'commit-message': commitMessage,
  'commit-models': commitModels,
  'commit-efforts': commitEfforts,
  repos,
  openRepo,
  summary,
  changes,
  stats,
  branches,
  log,
  me,
  'merge-point': mergePoint,
  commitDetail,
  diff,
  compare,
  stage,
  unstage,
  discard,
  gitignoreAdd,
  commit,
  checkout,
  branchCreate,
  branchRename,
  'branch-upstream': branchUpstream,
  branchDelete,
  worktreeAdd,
  worktreeRemove,
  worktreePrune,
  merge,
  mergeAbort,
  rebase,
  cherryPick,
  revert,
  reset,
  fetch,
  pull,
  push,
  stashList,
  stashPush,
  stashApply,
  stashDrop,
  tagCreate,
  tagDelete,
  tagDeleteRemote,
  pushTags,
  clone,
  repoInit,
  repoRemoveGit,
  gitLogs,
  remoteAdd,
  remoteRemove,
  branchDeleteRemote,
  rebaseAbort,
  stashClear,
  undoList,
  undoApply,
  conflictGet,
  conflictSave,
  conflictTake,
  conflictContinue,
  conflictAbort,
  conflictResolveAi,
  rollbackStatus,
  rollbackToPoint,
  rollbackRestore,
  rollbackTurnFiles,
  rollbackTurnDiff,
  rollbackDelete,
  rollbackClear,
  rollbackInventory,
  rollbackRestoreFiles,
  rollbackConfigGet,
  rollbackConfigSet,
}

/**
 * Route table: handler + write flag joined from the single metadata source in
 * routes.js. Any handler without metadata (or metadata without a handler)
 * fails at module load instead of silently bypassing the write queue.
 */
const ROUTES = {}
for (const [method, meta] of Object.entries(ROUTE_META)) {
  const handler = HANDLERS[method]
  if (typeof handler !== 'function') {
    throw new Error('dsh-git-board: route metadata has no handler for "' + method + '"')
  }
  ROUTES[method] = { handler, write: meta.write === true }
}
for (const method of Object.keys(HANDLERS)) {
  if (Object.prototype.hasOwnProperty.call(ROUTES, method) === false) {
    throw new Error('dsh-git-board: handler "' + method + '" is missing from routes.js metadata')
  }
}

/* ============================== http plumbing ============================== */

function headerOf(req, name) {
  const value = req.headers[name]
  if (Array.isArray(value)) return value[0]
  return value
}

/* Normalize an authority ("host[:port]" or an absolute URL) to
   "hostname:port", filling the scheme default port when it is implicit.
   Returns '' for anything unparseable (including the "null" opaque origin). */
function authorityKey(value, protocol) {
  const text = String(value === undefined || value === null ? '' : value).trim()
  if (text === '') return ''
  let hostname = text
  let port = ''
  let scheme = protocol
  if (text.includes('://') === true) {
    let parsed = null
    try { parsed = new URL(text) } catch (error) { parsed = null }
    if (parsed === null) return ''
    hostname = parsed.hostname
    port = parsed.port
    scheme = parsed.protocol
  } else {
    const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(text)
    if (bracketed !== null) {
      hostname = bracketed[1]
      port = bracketed[2] === undefined ? '' : bracketed[2]
    } else {
      const plain = /^([^:]+)(?::(\d+))?$/.exec(text)
      if (plain === null) return ''
      hostname = plain[1]
      port = plain[2] === undefined ? '' : plain[2]
    }
  }
  if (hostname === '') return ''
  if (port === '') port = scheme === 'https:' ? '443' : '80'
  return hostname.toLowerCase() + ':' + port
}

/* Same-origin fallback for browsers that send no Sec-Fetch-* headers. A page
   served over plain HTTP from a non-loopback address is not a secure context,
   and the fetch-metadata headers are omitted there (issue #20: the git panel
   answered 403 on a LAN address). Origin and Referer are forbidden headers a
   page cannot forge — a cross-site request always carries the caller's own
   origin — so comparing either against the Host header restores the
   same-origin fence without trusting anything the request body claims. */
function sameOriginOf(req, host) {
  const hostKey = authorityKey(host, 'http:')
  if (hostKey === '') return false
  /* A Host header without a port says nothing about the scheme, so either
     scheme default may be the one the browser used in Origin. */
  const candidates = new Set([hostKey])
  if (/:\d+$/.test(String(host).trim()) !== true) candidates.add(authorityKey(host, 'https:'))
  const matches = (value) => {
    const key = authorityKey(value, 'http:')
    return key !== '' && candidates.has(key)
  }
  if (matches(headerOf(req, 'origin')) === true) return true
  return matches(headerOf(req, 'referer'))
}

/** Loopback authority, or a same-origin browser request (desktop shell / remote UI).
 *  Browser-originated requests targeting loopback still carry Sec-Fetch-Site or
 *  Origin/Referer; rejecting cross-site/foreign-origin headers blocks CSRF from
 *  arbitrary web pages while preserving non-browser local clients. */
function isTrusted(req) {
  const host = headerOf(req, 'host')
  if (host === undefined || host === '') return false
  const hostname = host.replace(/^\[/, '').replace(/\]:\d+$/, '').replace(/:\d+$/, '')
  const isLoopback = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '0.0.0.0' || /^127\./.test(hostname)
  const site = headerOf(req, 'sec-fetch-site')
  const origin = headerOf(req, 'origin')
  const referer = headerOf(req, 'referer')
  if (isLoopback) {
    if (site !== undefined && site !== '' && site !== 'same-origin' && site !== 'same-site' && site !== 'none') return false
    if ((origin !== undefined && origin !== '') || (referer !== undefined && referer !== '')) {
      return sameOriginOf(req, host)
    }
    return true
  }
  if (site === 'same-origin' || site === 'same-site') return true
  return sameOriginOf(req, host)
}

function hasBrowserFetchHeaders(req) {
  const site = headerOf(req, 'sec-fetch-site')
  const origin = headerOf(req, 'origin')
  return (site !== undefined && site !== '') || (origin !== undefined && origin !== '')
}

function isJsonContentType(req) {
  const ct = headerOf(req, 'content-type')
  if (ct === undefined || ct === '') return false
  return /^application\/json(?:\s*;|$)/i.test(ct.trim())
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

function readJsonBody(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new PanelError('too-large', 'request body is too large', 413))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (raw.trim() === '') { resolve({}); return }
      try {
        const parsed = JSON.parse(raw)
        resolve(parsed !== null && typeof parsed === 'object' ? parsed : {})
      } catch {
        reject(badRequest('request body must be JSON'))
      }
    })
    req.on('error', (error) => { reject(new PanelError('transport', messageOf(error), 500)) })
  })
}

async function handle(req, res) {
  if (!isTrusted(req)) {
    sendJson(res, 403, {
      ok: false,
      error: {
        code: 'forbidden',
        message: 'forbidden: a non-loopback request must be same-origin (open this host from its own page) or come through the remote pairing proxy',
      },
    })
    return
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: { code: 'method-error', message: 'POST required' } })
    return
  }
  if (hasBrowserFetchHeaders(req) && headerOf(req, 'content-type') !== undefined && !isJsonContentType(req)) {
    sendJson(res, 415, { ok: false, error: { code: 'unsupported-media-type', message: 'application/json content-type required' } })
    return
  }
  const pathname = new URL(req.url === undefined ? '/' : req.url, 'http://dsh.internal').pathname
  const method = pathname.startsWith(ROUTE_PREFIX + '/') ? pathname.slice(ROUTE_PREFIX.length + 1) : ''
  const route = Object.prototype.hasOwnProperty.call(ROUTES, method) ? ROUTES[method] : undefined
  if (route === undefined || method.includes('/')) {
    sendJson(res, 404, { ok: false, error: { code: 'not-found', message: 'unknown method "' + method + '"' } })
    return
  }
  try {
    const payload = await readJsonBody(req)
    const data = route.write
      ? await withRepoLock(lockKeyOf(payload), () => route.handler(payload))
      : await route.handler(payload)
    sendJson(res, 200, { ok: true, data: data })
  } catch (error) {
    if (error instanceof PanelError) {
      sendJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
    const message = messageOf(error)
    sendJson(res, 500, { ok: false, error: { code: 'internal', message } })
  }
}

export { ROUTE_PREFIX, ROUTES, handle }
