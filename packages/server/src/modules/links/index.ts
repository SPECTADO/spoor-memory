/**
 * Links module (0.11): project links between a consumer and a provider project, their cookie routes and the
 * service that governs them. Design: docs/design/project-links.md. Grants no read access in this slice.
 */
import { Hono } from 'hono'
import type { ServerDeps } from '../../lib/deps.js'
import type { AppEnv } from '../../types.js'
import type { ItemService } from '../items/index.js'
import { linkRoutes } from './routes.js'
import { runLinkScan } from './scan.js'
import { LinkService } from './service.js'
import { suggestionRoutes } from './suggestion-routes.js'
import { SuggestionService } from './suggestions.js'

export { runLinkScan } from './scan.js'
export { LinkService } from './service.js'
export { SuggestionService } from './suggestions.js'

export function createLinksModule(deps: ServerDeps, items: ItemService) {
  const links = new LinkService(deps)
  const suggestions = new SuggestionService(deps, items)
  const routes = new Hono<AppEnv>()
    .route('/', linkRoutes(deps, links))
    .route('/', suggestionRoutes(deps, suggestions))
  return {
    name: 'links',
    links,
    suggestions,
    routes,
    /** The `link-scan` job handler (project-links.md section 10). */
    scanJobHandler: (ctx: Parameters<typeof runLinkScan>[1]) => runLinkScan(deps, ctx),
  }
}

export type LinksModule = ReturnType<typeof createLinksModule>
