/**
 * Cookie routes of proposals, mounted at /api/v1 (api.md section 8b). `:slug` is the target project (the provider).
 * Listing and showing are for any member; accept and reject need `proposal.decide`, re-checked on each call.
 */
import { proposalAcceptBody, proposalListQuery } from '@spoor/shared'
import { type Context, Hono } from 'hono'
import type { ServerDeps } from '../../lib/deps.js'
import { ApiError } from '../../lib/errors.js'
import { readJson, readQuery } from '../../lib/validate.js'
import type { AppEnv } from '../../types.js'
import { requireUser } from '../auth/index.js'
import type { Caller } from '../items/index.js'
import { loadProjectAccess, type ProjectAccess } from '../projects/index.js'
import type { ProposalService } from './service.js'

/** The deciding human as an item caller: their rights in the target, no linked scope (the replay stays inside it). */
const webCaller = (a: ProjectAccess): Caller => ({
  ctx: { ...a.ctx, linked: [] },
  via: 'web',
  project: { id: a.project.id, slug: a.project.slug, kind: a.project.kind },
  rights: {
    item: a.can('item.write'),
    library: a.can('library.write'),
    incoming: a.can('edge.remove_incoming'),
  },
})

function numberOf(c: Context<AppEnv>): number {
  const m = /^[1-9][0-9]{0,8}$/.exec(c.req.param('n') ?? '')
  if (!m) throw new ApiError('not_found', { message: 'No such proposal.' })
  return Number(m[0])
}

export function proposalRoutes(deps: ServerDeps, proposals: ProposalService) {
  const access = (c: Context<AppEnv>) => loadProjectAccess(deps.db, requireUser(c), c.req.param('slug') ?? '')
  return new Hono<AppEnv>()
    .get('/projects/:slug/proposals', async (c) => {
      const q = readQuery(c, proposalListQuery)
      return c.json(await proposals.list(await access(c), q.status))
    })
    .get('/projects/:slug/proposals/:n', async (c) =>
      c.json(await proposals.get(await access(c), numberOf(c))),
    )
    .post('/projects/:slug/proposals/:n/accept', async (c) => {
      const a = await access(c)
      const body = await readJson(c, proposalAcceptBody)
      return c.json(await proposals.accept(a, webCaller(a), numberOf(c), body))
    })
    .post('/projects/:slug/proposals/:n/reject', async (c) =>
      c.json(await proposals.reject(await access(c), numberOf(c))),
    )
}
