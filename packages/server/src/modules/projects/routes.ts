/**
 * Cookie routes of projects and memberships, mounted at /api/v1 (api.md sections 4.1, 4.2).
 * Parsing and status codes only; visibility in access.ts, rules in the services. The embedding fields of the
 * project list and of one project (0.10, embedding-providers.md section 10.2) are the search module's
 * observability queries, added here.
 */
import {
  memberAddRequest,
  memberUpdateRequest,
  type ProjectJson,
  type ProjectListItem,
  projectCreateRequest,
  projectPatchRequest,
} from '@spoor/shared'
import { sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import type { ServerDeps } from '../../lib/deps.js'
import { readJson, readQuery, uuidOr404 } from '../../lib/validate.js'
import type { AppEnv } from '../../types.js'
import { requireUser, type UserContext } from '../auth/index.js'
import { projectEmbedding, projectListEmbedding } from '../search/observability.js'
import { textArray } from '../search/sql.js'
import { loadProjectAccess } from './access.js'
import type { MemberService } from './members.js'
import type { ProjectService } from './service.js'

const deleteQuery = z.strictObject({ confirm: z.string().max(100).optional() })

export function projectRoutes(deps: ServerDeps, s: { projects: ProjectService; members: MemberService }) {
  const access = (c: Parameters<typeof requireUser>[0]) =>
    loadProjectAccess(deps.db, requireUser(c), c.req.param('slug') ?? '')

  /** Each list item's `embedding` line: two grouped chunk queries for all projects, plus one for the targets. */
  const withListEmbedding = async (list: { items: ProjectListItem[] }) => {
    if (list.items.length === 0) return list
    const rows = await deps.db.execute<{
      id: string
      slug: string
      embedding_model: string
      embedding_target: string | null
      pinned: boolean
    }>(sql`SELECT id, slug, embedding_model, embedding_target,
                  coalesce((settings -> 'embedding') ? 'model', false) AS pinned FROM projects
           WHERE slug = ANY(${textArray(list.items.map((i) => i.slug))})`)
    const lines = await projectListEmbedding(deps.db, deps.ports.embeddings, rows.rows)
    const bySlug = new Map(rows.rows.map((r) => [r.slug, lines.get(r.id)]))
    return { items: list.items.map((i) => ({ ...i, embedding: bySlug.get(i.slug) })) }
  }
  /** One project's embedding detail; the error text only for an instance admin (section 3.6). */
  const withEmbedding = async (ctx: UserContext, p: ProjectJson): Promise<ProjectJson> => {
    const detail = await projectEmbedding(
      deps.db,
      deps.ports.embeddings,
      {
        id: p.id,
        embedding_model: p.embedding.model,
        embedding_target: p.embedding.target,
        pinned: p.settings.embedding.model !== undefined,
      },
      { admin: ctx.user.isAdmin },
    )
    return { ...p, embedding: { ...p.embedding, ...detail } }
  }

  return (
    new Hono<AppEnv>()
      // ---- 4.1 projects ----
      .get('/projects', async (c) => c.json(await withListEmbedding(await s.projects.list(requireUser(c)))))
      .post('/projects', async (c) => {
        const ctx = requireUser(c)
        const body = await readJson(c, projectCreateRequest)
        return c.json(await withEmbedding(ctx, await s.projects.create(ctx, body)), 201)
      })
      .get('/projects/:slug', async (c) => {
        const a = await access(c)
        return c.json(await withEmbedding(a.ctx, await s.projects.get(a)))
      })
      .patch('/projects/:slug', async (c) => {
        const a = await access(c)
        const body = await readJson(c, projectPatchRequest)
        return c.json(await withEmbedding(a.ctx, await s.projects.update(a, body)))
      })
      .delete('/projects/:slug', async (c) => {
        const ctx = requireUser(c)
        const q = readQuery(c, deleteQuery)
        await s.projects.delete(ctx, c.req.param('slug'), q.confirm)
        return c.body(null, 204)
      })

      // ---- 4.2 memberships ----
      .get('/projects/:slug/members', async (c) => c.json(await s.members.list(await access(c))))
      .post('/projects/:slug/members', async (c) => {
        const a = await access(c)
        const body = await readJson(c, memberAddRequest)
        return c.json(await s.members.add(a, body.email, body.role, body.library_editor), 201)
      })
      .put('/projects/:slug/members/:userId', async (c) => {
        const a = await access(c)
        const body = await readJson(c, memberUpdateRequest)
        return c.json(await s.members.update(a, uuidOr404(c.req.param('userId')), body))
      })
      .delete('/projects/:slug/members/:userId', async (c) => {
        const a = await access(c)
        await s.members.remove(a, uuidOr404(c.req.param('userId')))
        return c.body(null, 204)
      })
  )
}
