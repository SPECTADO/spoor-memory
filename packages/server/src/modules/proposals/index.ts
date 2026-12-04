/**
 * Proposals module (0.11): writes an agent of a linked project filed into this project, decided by a human here.
 * Design: docs/design/project-links.md section 8. The MCP tools file through `ProposalService.file`; the cookie routes
 * list, show, accept and reject.
 */
import type { ServerDeps } from '../../lib/deps.js'
import type { ItemService } from '../items/index.js'
import { proposalRoutes } from './routes.js'
import { ProposalService } from './service.js'

export { expireForConsumer, expireForLink, expireOne, expireStale } from './expire.js'
export { type Filed, type ProposalInput, ProposalService, proposalPath } from './service.js'

export function createProposalsModule(deps: ServerDeps, items: ItemService) {
  const proposals = new ProposalService(deps, items)
  return { name: 'proposals', proposals, routes: proposalRoutes(deps, proposals) }
}

export type ProposalsModule = ReturnType<typeof createProposalsModule>
