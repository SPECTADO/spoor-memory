/**
 * Live module: what agent sessions report about themselves right now (0.9). `LiveService` applies the events of
 * the CLI reporter to `live_sessions` and reads the sessions for the Live page and the dashboard tile; the
 * `purge-ephemeral` job runs `livePruneStatement` for every project. Design: api.md 4.1 and 7.4, data-model.md 4,
 * cli-and-hooks.md 5.5.
 */
import type { ServerDeps } from '../../lib/deps.js'
import { liveAttribution, liveBearerRoutes, liveRoutes } from './routes.js'
import { LiveService, type LiveServiceOptions } from './service.js'

export { RateWindow } from './limiter.js'
export { livePruneStatement } from './prune.js'
export { LiveService, type LiveServiceOptions, liveOwner, sessionJson } from './service.js'

export function createLiveModule(deps: ServerDeps, opts: LiveServiceOptions = {}) {
  const service = new LiveService(deps, opts)
  return {
    name: 'live',
    service,
    routes: liveRoutes(deps, service),
    /** After `bearerApiGuards` on `/p/:slug/api`. */
    bearerRoutes: liveBearerRoutes(service),
    /** After the request log on `/p/:slug/api`: the `Spoor-Session` header of the hook's own REST calls. */
    attribution: liveAttribution(service),
  }
}

export type LiveModule = ReturnType<typeof createLiveModule>
