/**
 * Search and digest routes (docs/design/api.md sections 4.1, 6 and 7.1):
 * - cookie (`/api/v1`): `GET /projects/:slug/search`, `GET /projects/:slug/context` (admin preview);
 * - bearer (`/p/:slug/api`): `GET /context` for the SessionStart hook, `GET /recall` for the UserPromptSubmit hook.
 * None of them bumps `last_used_at`.
 */
import {
  ANCHOR_MAX_LENGTH,
  LIVE_HEADER,
  MEMORY_MODE_HEADER,
  SERVER_VERSION_HEADER,
  spaces,
} from '@spoor/shared'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { z } from 'zod'
import { MEMORY_TYPES } from '../../db/schema.js'
import { type LinkedProject, linksAsUsable } from '../../lib/auth-context.js'
import type { ServerDeps } from '../../lib/deps.js'
import { setLatestVersionHeader } from '../../lib/latest-version.js'
import { readQuery } from '../../lib/validate.js'
import type { AppEnv } from '../../types.js'
import { VERSION } from '../../version.js'
import { linkedProjectsOf, requireBearer, requireUser } from '../auth/index.js'
import { loadProjectAccess } from '../projects/index.js'
import { BUDGET_MAX, BUDGET_MIN, type ContextService } from './context.js'
import { loadItemSummaries } from './format.js'
import { RECALL_LIMIT_MAX, type RecallService } from './recall.js'
import type { SearchService } from './service.js'

const bool = (def: boolean) =>
  z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => (v === undefined ? def : v === 'true' || v === '1'))

const many = <T extends z.ZodType>(item: T, max: number) =>
  z.preprocess((v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]), z.array(item).max(max))

export const contextQuery = z.strictObject({
  budget: z.coerce.number().int().min(BUDGET_MIN).max(BUDGET_MAX).optional(),
  query: z.string().max(500).optional(),
  file: many(z.string().min(1).max(ANCHOR_MAX_LENGTH), 200),
  include_shared: bool(true),
  format: z.enum(['text', 'json']).default('text'),
})

/** `GET /recall`: `exclude` is a comma-separated list of handles the session already saw. */
export const recallQuery = z.strictObject({
  query: z.string().trim().min(1).max(500),
  limit: z.coerce.number().int().min(1).max(RECALL_LIMIT_MAX).optional(),
  min_cos: z.coerce.number().min(0).max(1).optional(),
  exclude: z.string().max(4000).optional(),
  include_shared: bool(true),
})

export const searchQuery = z.strictObject({
  q: z.string().trim().min(1).max(500),
  space: z.enum(spaces).optional(),
  type: z.enum(MEMORY_TYPES).optional(),
  tag: many(z.string().min(1).max(40), 5),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  include_shared: bool(true),
  include_inactive: bool(false),
  /** `own`: this project and `_shared` only; a linked slug: only that provider (project-links.md section 5b). */
  project: z.string().min(1).max(64).optional(),
})

export interface SearchRouteServices {
  search: SearchService
  context: ContextService
  recall: RecallService
}

async function contextResponse(
  c: Context<AppEnv>,
  services: SearchRouteServices,
  projectId: string,
  linked?: LinkedProject[],
) {
  const q = readQuery(c, contextQuery)
  const res = await services.context.build({
    projectId,
    budget: q.budget,
    query: q.query ?? null,
    files: q.file,
    includeShared: q.include_shared,
    linked,
  })
  // bearer calls: the request-log row of the digest (ADR-0018)
  const note = c.get('requestNote')
  if (note) {
    note.query = q.query
    note.handles = res.items
    note.data = { files: q.file, budget: q.budget }
    if (res.providers.length > 0) note.providers = res.providers
  }
  c.header('Cache-Control', 'no-store')
  // the SessionStart hook checks the repo's AGENTS.md block against it (cli-and-hooks.md section 5.1, ADR-0015)
  c.header(MEMORY_MODE_HEADER, res.memoryExclusive ? 'exclusive' : 'shared')
  // and tells the user when the installed CLI differs from this version (cli-and-hooks.md section 5.1)
  c.header(SERVER_VERSION_HEADER, VERSION)
  // and whether its live-session reporter should send (cli-and-hooks.md section 5.5): `off` pauses it for an hour
  c.header(LIVE_HEADER, res.liveEnabled ? 'on' : 'off')
  if (q.format === 'json') {
    return c.json({
      text: res.text,
      budget: res.budget,
      est_tokens: res.estTokens,
      items: res.items,
      dropped: res.dropped,
    })
  }
  c.header('Content-Type', 'text/plain; charset=utf-8')
  return c.body(res.text, 200)
}

/** Cookie routes, mounted on `/api/v1` after the cookie guards. */
export function searchRoutes(deps: ServerDeps, services: SearchRouteServices) {
  const access = async (c: Context<AppEnv>) => {
    const a = await loadProjectAccess(deps.db, requireUser(c), c.req.param('slug') ?? '')
    a.assert('project.read')
    return a
  }
  return new Hono<AppEnv>()
    .get('/projects/:slug/search', async (c) => {
      const a = await access(c)
      const q = readQuery(c, searchQuery)
      // a member reads the linked providers they are a member of, as a user token does (computed per request)
      const linked = a.shared
        ? []
        : await linkedProjectsOf(deps.db, a.project.id, {
            kind: 'user',
            userId: a.ctx.user.id,
            isAdmin: a.ctx.user.isAdmin,
          })
      const res = await services.search.search({
        projectId: a.project.id,
        query: q.q,
        spaces: q.space ? [q.space] : undefined,
        type: q.type ?? null,
        tags: q.tag,
        limit: q.limit,
        includeShared: q.include_shared && !a.shared,
        includeInactive: q.include_inactive,
        linked,
        project: q.project,
      })
      const summaries = await loadItemSummaries(
        deps.db,
        res.hits.map((h) => h.id),
        a.shared,
        a.shared ? undefined : a.project.id,
      )
      return c.json({
        items: res.hits.flatMap((h) => {
          const item = summaries.get(h.id)
          return item ? [{ item, score: h.score, snippet: h.snippet }] : []
        }),
        notes: res.notes,
      })
    })
    .get('/projects/:slug/context', async (c) => {
      const a = await access(c)
      return contextResponse(c, services, a.project.id)
    })
}

/** Bearer routes, mounted on `/p/:slug/api` after the bearer guards (any role). */
export function searchBearerRoutes(deps: ServerDeps, services: SearchRouteServices) {
  return new Hono<AppEnv>()
    .get('/context', async (c) => {
      const auth = requireBearer(c)
      // a newer Spoor release, for the digest's advisory line (cli-and-hooks.md section 5.1 step 9)
      setLatestVersionHeader(c, deps.ports.updates)
      return contextResponse(
        c,
        services,
        auth.project.id,
        auth.linked && linksAsUsable(auth.linked, auth.role),
      )
    })
    .get('/recall', async (c) => {
      const auth = requireBearer(c)
      const q = readQuery(c, recallQuery)
      const res = await services.recall.recall({
        projectId: auth.project.id,
        query: q.query,
        limit: q.limit,
        minCos: q.min_cos,
        exclude: q.exclude ? q.exclude.split(',').filter((h) => h !== '') : [],
        includeShared: q.include_shared,
      })
      const note = c.get('requestNote')
      if (note) {
        note.query = q.query
        note.handles = res.items
      }
      c.header('Cache-Control', 'no-store')
      c.header('Content-Type', 'text/plain; charset=utf-8')
      return c.body(res.text, 200)
    })
}
