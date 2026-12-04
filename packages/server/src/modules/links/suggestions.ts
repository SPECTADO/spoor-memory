/**
 * Link suggestions of the `link-scan` job (docs/design/project-links.md section 10): the cookie side. A suggestion is a
 * pair (source item in the consumer, target item in the provider) found by embedding similarity. It is visible only to
 * a user who can read BOTH projects (an instance admin counts as a member of all), listed from either project, and
 * accepted (an edge through the normal relate path) or dismissed by a human. Accept re-checks everything at use: the
 * viewer's item right in the source project, their read of the target, an active link in the suggestion's direction
 * (ADR-0012). Agents never see suggestions.
 */
import {
  formatLinkedHandle,
  JUDGE_REASON_MAX,
  LINK_SUGGESTION_KINDS,
  type LinkSuggestionJson,
  type LinkSuggestionJudgeJson,
  type LinkSuggestionKind,
  type LinkSuggestionState,
  type LinkSuggestionsResponse,
} from '@spoor/shared'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { items, linkSuggestions, projectLinks, projects } from '../../db/schema.js'
import type { ServerDeps } from '../../lib/deps.js'
import { ApiError } from '../../lib/errors.js'
import { linkedProjectsOf } from '../auth/index.js'
import { type Caller, type ItemService, itemHandle, loadItems, summaryJson, viewOf } from '../items/index.js'
import { loadProjectAccess, type ProjectAccess } from '../projects/index.js'

/** The most rows one list returns (best cosine first). */
export const SUGGESTIONS_SHOWN = 200

/** The stored judge column as the API shape; the invalid-reply marker and anything malformed read as no judgement. */
function judgeJson(v: unknown): LinkSuggestionJudgeJson | null {
  if (!v || typeof v !== 'object') return null
  const j = v as Record<string, unknown>
  if (j.verdict !== 'related' && j.verdict !== 'unrelated') return null
  const kind = (LINK_SUGGESTION_KINDS as readonly unknown[]).includes(j.kind)
    ? (j.kind as LinkSuggestionKind)
    : null
  return {
    verdict: j.verdict,
    kind: j.verdict === 'related' ? kind : null,
    reason: typeof j.reason === 'string' ? [...j.reason].slice(0, JUDGE_REASON_MAX).join('') : '',
    provider_model: typeof j.provider_model === 'string' ? j.provider_model : '',
    at: typeof j.at === 'string' ? j.at : '',
  }
}

const notFound = () => new ApiError('not_found', { message: 'No such suggestion.' })

/** The viewer as an item caller of `a`'s project, with the providers they read through active links. */
async function callerOf(deps: ServerDeps, a: ProjectAccess): Promise<Caller> {
  return {
    ctx: {
      ...a.ctx,
      linked: await linkedProjectsOf(deps.db, a.project.id, {
        kind: 'user',
        userId: a.ctx.user.id,
        isAdmin: a.ctx.user.isAdmin,
      }),
    },
    via: 'web',
    project: { id: a.project.id, slug: a.project.slug, kind: a.project.kind },
    rights: {
      item: a.can('item.write'),
      library: a.can('library.write'),
      incoming: a.can('edge.remove_incoming'),
    },
  }
}

export class SuggestionService {
  constructor(
    private readonly deps: ServerDeps,
    private readonly items: ItemService,
  ) {}

  /** Rows where `access`'s project is either side, readable by the viewer on both sides, in an active link's direction. */
  async list(access: ProjectAccess, state: LinkSuggestionState): Promise<LinkSuggestionsResponse> {
    access.assert('project.read')
    if (access.project.kind !== 'project') return { suggestions: [] }
    const { db } = this.deps
    const me = access.ctx.user
    const rows = await db
      .select()
      .from(linkSuggestions)
      .where(
        and(
          eq(linkSuggestions.state, state),
          sql`(${linkSuggestions.srcProjectId} = ${access.project.id} OR ${linkSuggestions.dstProjectId} = ${access.project.id})`,
          // the link of the suggestion's direction is still active (a revoke deletes the open rows; this closes the race)
          state === 'open'
            ? sql`EXISTS (SELECT 1 FROM ${projectLinks} l WHERE l.consumer_id = ${linkSuggestions.srcProjectId}
                          AND l.provider_id = ${linkSuggestions.dstProjectId} AND l.status = 'active')`
            : undefined,
          // visible only to a user who can read both projects
          me.isAdmin
            ? undefined
            : sql`EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = ${me.id} AND m.project_id = ${linkSuggestions.srcProjectId})
                  AND EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = ${me.id} AND m.project_id = ${linkSuggestions.dstProjectId})`,
          // an open pair whose items have since changed or been related by hand is not offered
          state === 'open'
            ? sql`NOT EXISTS (SELECT 1 FROM edges e WHERE (e.src_id = ${linkSuggestions.srcId} AND e.dst_id = ${linkSuggestions.dstId})
                    OR (e.src_id = ${linkSuggestions.dstId} AND e.dst_id = ${linkSuggestions.srcId}))
                  AND NOT EXISTS (SELECT 1 FROM items i WHERE i.id IN (${linkSuggestions.srcId}, ${linkSuggestions.dstId})
                    AND (i.lifecycle = 'archived' OR i.status IN ('superseded','deprecated')
                         OR (i.expires_at IS NOT NULL AND i.expires_at <= now())))`
            : undefined,
        ),
      )
      // a pair the judge found unrelated stays open but sorts last
      .orderBy(
        sql`coalesce(${linkSuggestions.judge} ->> 'verdict' = 'unrelated', false)`,
        desc(linkSuggestions.cos),
        desc(linkSuggestions.createdAt),
      )
      .limit(SUGGESTIONS_SHOWN)
    return { suggestions: await this.toJson(rows, access) }
  }

  private async toJson(
    rows: (typeof linkSuggestions.$inferSelect)[],
    access: ProjectAccess,
  ): Promise<LinkSuggestionJson[]> {
    const { db } = this.deps
    const me = access.ctx.user
    if (rows.length === 0) return []
    const ids = [...new Set(rows.flatMap((r) => [r.srcId, r.dstId]))]
    const loaded = new Map((await loadItems(db, inArray(items.id, ids))).map((r) => [r.id, r]))
    const view = viewOf(access.project, true)
    const projectIds = [...new Set(rows.flatMap((r) => [r.srcProjectId, r.dstProjectId]))]
    const slugs = new Map(
      (
        await db
          .select({ id: projects.id, slug: projects.slug })
          .from(projects)
          .where(inArray(projects.id, projectIds))
      ).map((p) => [p.id, p.slug]),
    )
    // the viewer's rights in each source project: an editor there (an instance admin everywhere)
    const editorIn = new Set<string>()
    if (me.isAdmin) for (const id of projectIds) editorIn.add(id)
    else {
      const mine = await db.execute<{ project_id: string }>(sql`
        SELECT project_id FROM memberships WHERE user_id = ${me.id} AND role IN ('editor','admin')
          AND project_id IN (${sql.join(
            projectIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})`)
      for (const r of mine.rows) editorIn.add(r.project_id)
    }
    const suggestions: LinkSuggestionJson[] = rows.flatMap((r) => {
      const src = loaded.get(r.srcId)
      const dst = loaded.get(r.dstId)
      if (!src || !dst) return []
      return [
        {
          id: r.id,
          state: r.state,
          cos: Math.round(r.cos * 1000) / 1000,
          created_at: r.createdAt.toISOString(),
          decided_at: r.decidedAt?.toISOString() ?? null,
          src: summaryJson(src, view),
          dst: summaryJson(dst, view),
          src_project: slugs.get(r.srcProjectId) ?? '',
          dst_project: slugs.get(r.dstProjectId) ?? '',
          can_accept: r.state === 'open' && editorIn.has(r.srcProjectId),
          judge: judgeJson(r.judge),
        },
      ]
    })
    return suggestions
  }

  private async load(access: ProjectAccess, id: string) {
    const [row] = await this.deps.db.select().from(linkSuggestions).where(eq(linkSuggestions.id, id)).limit(1)
    const me = access.ctx.user
    if (!row || (row.srcProjectId !== access.project.id && row.dstProjectId !== access.project.id))
      throw notFound()
    if (!me.isAdmin) {
      const [n] = (
        await this.deps.db.execute<{ n: number }>(sql`
          SELECT count(*)::int AS n FROM memberships
          WHERE user_id = ${me.id} AND project_id IN (${row.srcProjectId}::uuid, ${row.dstProjectId}::uuid)`)
      ).rows
      if ((n?.n ?? 0) < 2) throw notFound()
    }
    return row
  }

  /** "Link": the edge from the consumer's item to the provider's, through the same path as `spoor_relate`. */
  async accept(
    access: ProjectAccess,
    id: string,
    kind: LinkSuggestionKind,
  ): Promise<{ suggestion: LinkSuggestionJson; edgeId: string }> {
    access.assert('project.read')
    const row = await this.load(access, id)
    if (row.state !== 'open')
      throw new ApiError('link_state', { message: `This suggestion was already ${row.state}.` })
    // the viewer needs the item right in the SOURCE project, whichever project's page they work from
    const srcAccess =
      row.srcProjectId === access.project.id
        ? access
        : await loadProjectAccess(this.deps.db, access.ctx, await this.slugOf(row.srcProjectId))
    srcAccess.assert('item.write')
    const caller = await callerOf(this.deps, srcAccess)
    // an active link in the suggestion's direction, and the viewer reads the provider through it (re-read now)
    const provider = (caller.ctx.linked ?? []).find((l) => l.projectId === row.dstProjectId)
    if (!provider) {
      throw new ApiError('link_state', {
        message: 'The link between these projects is no longer active, or you cannot read the other project.',
      })
    }
    const [src] = await loadItems(this.deps.db, eq(items.id, row.srcId))
    const [dst] = await loadItems(this.deps.db, eq(items.id, row.dstId))
    if (!src || !dst) throw notFound()
    const toRef = formatLinkedHandle(provider.slug, itemHandle(dst, false))
    const fromRef = itemHandle(src, false)
    // claim the row first: only one decision wins, a concurrent dismiss or second accept is refused
    const claimed = await this.deps.db
      .update(linkSuggestions)
      .set({ state: 'accepted', decidedBy: access.ctx.user.id, decidedAt: sql`now()` })
      .where(and(eq(linkSuggestions.id, row.id), eq(linkSuggestions.state, 'open')))
      .returning({ id: linkSuggestions.id })
    if (claimed.length === 0)
      throw new ApiError('link_state', { message: 'This suggestion was already decided.' })
    let done: Awaited<ReturnType<ItemService['relate']>>
    try {
      // the edge is audited in the source project by the relate path (`edge.add` with `suggestion_id`, `source: 'scan'`, or `'judge'` when the pair carries a judge verdict);
      // nothing is written into the provider's project
      done = await this.items.relate(caller, fromRef, kind, toRef, false, {
        suggestion_id: row.id,
        source: judgeJson(row.judge) ? 'judge' : 'scan',
      })
    } catch (e) {
      await this.deps.db
        .update(linkSuggestions)
        .set({ state: 'open', decidedBy: null, decidedAt: null })
        .where(and(eq(linkSuggestions.id, row.id), eq(linkSuggestions.state, 'accepted')))
      throw e
    }
    const suggestion = await this.decided(access, row.id)
    if (!done.edge) throw notFound()
    return { suggestion, edgeId: done.edge.id }
  }

  /** "Dismiss": the pair stays as `dismissed`, so the scan never suggests it again. */
  async dismiss(access: ProjectAccess, id: string): Promise<LinkSuggestionJson> {
    access.assert('item.write')
    const row = await this.load(access, id)
    if (row.state !== 'open')
      throw new ApiError('link_state', { message: `This suggestion was already ${row.state}.` })
    const claimed = await this.deps.db
      .update(linkSuggestions)
      .set({ state: 'dismissed', decidedBy: access.ctx.user.id, decidedAt: sql`now()` })
      .where(and(eq(linkSuggestions.id, row.id), eq(linkSuggestions.state, 'open')))
      .returning({ id: linkSuggestions.id })
    if (claimed.length === 0)
      throw new ApiError('link_state', { message: 'This suggestion was already decided.' })
    return this.decided(access, row.id)
  }

  /** The decided row by id (not through the capped list). */
  private async decided(access: ProjectAccess, id: string): Promise<LinkSuggestionJson> {
    const rows = await this.deps.db.select().from(linkSuggestions).where(eq(linkSuggestions.id, id)).limit(1)
    const [suggestion] = await this.toJson(rows, access)
    if (!suggestion) throw notFound()
    return suggestion
  }

  private async slugOf(projectId: string): Promise<string> {
    const [p] = await this.deps.db
      .select({ slug: projects.slug })
      .from(projects)
      .where(eq(projects.id, projectId))
    if (!p) throw notFound()
    return p.slug
  }
}
