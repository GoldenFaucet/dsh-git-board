/**
 * dsh-git-board — host entry. The implementation lives under src/host/: this file
 * only re-exports the public surface and wires the HTTP route plus the optional
 * llm/sessions services used by the AI commit-message button.
 *
 *   POST /dsh-git-board/api/<method>   -> { ok: true, data } | { ok: false, error }
 */
import { Config } from './host/config.js'
import { handle, ROUTE_PREFIX } from './host/http.js'
import { setCommitServices } from './host/commit-message.js'
import { installRollback } from './host/rollback.js'

export { Config }
export { repoScanCache, REPOS_CACHE_TTL_MS } from './host/repos.js'

export const name = 'dsh-git-board'
export const inject = ['webServer']

export function apply(ctx) {
  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler: handle }),
    'dsh-git-board: /dsh-git-board/api git routes',
  )
  ctx.effect(() => installRollback(ctx), 'dsh-git-board: per-turn workspace checkpoints')
  /* AI commit message (issue #6). `llm` and `sessions` are injected HERE and not
     in `export const inject`: a composition without them must still load the
     whole plugin, it just answers commit-message with no-host-service. */
  if (typeof ctx.inject !== 'function') return
  ctx.inject(['llm', 'sessions'], (injected) => {
    const llm = injected.get('llm')
    const sessions = injected.get('sessions')
    if (llm === undefined || llm === null || sessions === undefined || sessions === null) return
    injected.effect(() => {
      setCommitServices({ llm: llm, sessions: sessions })
      return () => { setCommitServices(null) }
    }, 'dsh-git-board: ai commit message')
  })
}
