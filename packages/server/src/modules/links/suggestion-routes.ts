/**
 * Cookie routes of link suggestions, mounted at /api/v1 (api.md section 4.6). `:slug` is either project of the pair.
 * Listing needs `project.read`; dismiss and accept need an item editor, accept in the SOURCE project (checked in the
 * service, again on every call).
 */
import { linkSuggestionAcceptBody, linkSuggestionListQuery } from '@spoor/shared'
import { Hono } from 'hono'
import type { ServerDeps } from '../../lib/deps.js'
import { readJson, readQuery, uuidOr404 } from '../../lib/validate.js'
import type { AppEnv } from '../../types.js'
import { requireUser } from '../auth/index.js'
import { loadProjectAccess } from '../projects/index.js'
import type { SuggestionService } from './suggestions.js'

export function suggestionRoutes(deps: ServerDeps, suggestions: SuggestionService) {
  const access = (c: Parameters<typeof requireUser>[0]) =>
    loadProjectAccess(deps.db, requireUser(c), c.req.param('slug') ?? '')

  return new Hono<AppEnv>()
    .get('/projects/:slug/link-suggestions', async (c) => {
      const q = readQuery(c, linkSuggestionListQuery)
      return c.json(await suggestions.list(await access(c), q.state))
    })
    .post('/projects/:slug/link-suggestions/:id/accept', async (c) => {
      const a = await access(c)
      const body = await readJson(c, linkSuggestionAcceptBody)
      const out = await suggestions.accept(a, uuidOr404(c.req.param('id')), body.kind)
      return c.json({ suggestion: out.suggestion, edge_id: out.edgeId })
    })
    .post('/projects/:slug/link-suggestions/:id/dismiss', async (c) =>
      c.json({ suggestion: await suggestions.dismiss(await access(c), uuidOr404(c.req.param('id'))) }),
    )
}
