/**
 * Projects and their settings (api.md section 4.1; data-model.md sections 2, 2.1, 4; auth-and-security.md
 * sections 7, 8). The shared space is the `kind='shared'` row with slug `_shared`, created at startup.
 */
import {
  compareStrings,
  dedupeOrderIssue,
  mergeSettings,
  type ProjectJson,
  type ProjectListItem,
  type ProjectRole,
  type ProjectSettings,
  type ProjectSettingsPatch,
  projectSettings,
  providerOfTag,
  resolveProjectSettings,
  SHARED_PROJECT_SLUG,
  settingsPatchPaths,
} from '@spoor/shared'
import { type AnyColumn, and, asc, eq, inArray, ne, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import {
  auditLog,
  duplicatePairs,
  edges,
  items,
  liveSessions,
  memberships,
  projectLinks,
  projects,
} from '../../db/schema.js'
import { systemActor, webActor, writeAudit } from '../../lib/audit.js'
import { allowPurge, type DbOrTx, isUniqueViolation, withTx } from '../../lib/db.js'
import type { ServerDeps } from '../../lib/deps.js'
import { ApiError, zodIssues } from '../../lib/errors.js'
import { notInHumanOnlySpace } from '../../lib/spaces.js'
import type { EmbeddingProvider, EmbeddingRegistry } from '../../ports.js'
import { assertCan, type UserContext, webPrincipal } from '../auth/index.js'
import { expireForConsumer } from '../proposals/expire.js'
import {
  embeddingIssuePath,
  embeddingSettingsFor,
  lockAssignable,
  modelByTagFresh,
  resolveModelFresh,
} from '../search/assignable.js'
import { ensureHnswIndex } from '../search/hnsw.js'
import { reembedProgress } from '../search/progress.js'
import { accessFor, type ProjectAccess, type ProjectRow, projectNotFound } from './access.js'

/**
 * Stored settings with defaults filled in; a stored value the schema no longer accepts falls back to defaults.
 * Pass the project's active model tag wherever `dedupe` is read or shown: its defaults are per model (ADR-0028),
 * and the registry too, so the model's row (kind, family, width, prompts: ADR-0072) decides them; without a row
 * the tag alone does, as in 0.9.1.
 */
export function resolveSettings(
  stored: unknown,
  modelTag?: string | null,
  registry?: Pick<EmbeddingRegistry, 'modelRow'>,
): ProjectSettings {
  return resolveProjectSettings(stored, modelTag, modelTag ? registry?.modelRow?.(modelTag) : null)
}

/** Validate a merged settings object, reporting issues under `settings.` (400 `invalid_input`). */
function validateSettings(stored: Record<string, unknown>): ProjectSettings {
  const order = dedupeOrderIssue(stored)
  if (order) {
    throw new ApiError('invalid_input', {
      message: 'Invalid settings.',
      details: { issues: [{ path: `settings.${order.path}`, message: order.message }] },
    })
  }
  const parsed = projectSettings.safeParse(stored)
  if (!parsed.success) {
    throw new ApiError('invalid_input', {
      message: 'Invalid settings.',
      details: { issues: zodIssues(parsed.error).map((i) => ({ ...i, path: `settings.${i.path}` })) },
    })
  }
  return parsed.data
}

const NO_COUNTS: ProjectListItem['counts'] = { memories: 0, decisions: 0, docs: 0, library: 0, skills: 0 }
/** The human-only spaces (library, skills) never reach the review queue. */
const reviewable = notInHumanOnlySpace(items.space)

/** Counts per space (not archived) and the review-queue total, for the project list. */
async function listStats(db: DbOrTx, ids: string[]) {
  const out = new Map<string, { counts: ProjectListItem['counts']; review: number }>()
  if (ids.length === 0) return out
  for (const id of ids) out.set(id, { counts: { ...NO_COUNTS }, review: 0 })
  const notArchived = sql`${items.lifecycle} <> 'archived'`
  const rows = await db
    .select({
      projectId: items.projectId,
      memories: sql<number>`(count(*) FILTER (WHERE ${items.space} = 'memories' AND ${notArchived}))::int`,
      decisions: sql<number>`(count(*) FILTER (WHERE ${items.space} = 'decisions' AND ${notArchived}))::int`,
      docs: sql<number>`(count(*) FILTER (WHERE ${items.space} = 'docs' AND ${notArchived}))::int`,
      library: sql<number>`(count(*) FILTER (WHERE ${items.space} = 'library' AND ${notArchived}))::int`,
      skills: sql<number>`(count(*) FILTER (WHERE ${items.space} = 'skills' AND ${notArchived}))::int`,
      // review-queue sections of cleanup-and-jobs.md section 6 (conflicts and duplicates counted below)
      review: sql<number>`(
        count(*) FILTER (WHERE ${items.lifecycle} = 'stale' AND ${reviewable})
        + count(*) FILTER (WHERE ${items.lifecycle} = 'archived' AND ${reviewable}
                             AND ${items.archivedAt} > now() - interval '30 days')
        + count(*) FILTER (WHERE ${items.type} = 'observation' AND ${items.lifecycle} = 'active'
                             AND ${items.expiresAt} < now() + interval '48 hours')
        + count(*) FILTER (WHERE ${items.pushConflictAt} IS NOT NULL))::int`,
    })
    .from(items)
    .where(inArray(items.projectId, ids))
    .groupBy(items.projectId)
  for (const r of rows) {
    out.set(r.projectId, {
      counts: {
        memories: r.memories,
        decisions: r.decisions,
        docs: r.docs,
        library: r.library,
        skills: r.skills,
      },
      review: r.review,
    })
  }
  // open conflicts: both ends not archived and active/accepted. An edge belongs to its source's project, and
  // nothing in `_shared` points out of it (spoor_edge_scope), so `_shared` counts only shared-shared edges.
  const a = alias(items, 'a')
  const b = alias(items, 'b')
  const live = (t: { lifecycle: AnyColumn; status: AnyColumn }) =>
    sql`${t.lifecycle} <> 'archived' AND ${t.status} IN ('active', 'accepted')`
  const conflicts = await db
    .select({ projectId: edges.projectId, n: sql<number>`count(*)::int` })
    .from(edges)
    .innerJoin(a, eq(a.id, edges.srcId))
    .innerJoin(b, eq(b.id, edges.dstId))
    .where(and(eq(edges.kind, 'conflicts_with'), inArray(edges.projectId, ids), live(a), live(b)))
    .groupBy(edges.projectId)
  for (const c of conflicts) {
    const s = out.get(c.projectId)
    if (s) s.review += c.n
  }
  // open possible duplicates: not dismissed, both items live (the review queue's `duplicates` section)
  const n = alias(items, 'n')
  const x = alias(items, 'x')
  const dups = await db
    .select({ projectId: duplicatePairs.projectId, n: sql<number>`count(*)::int` })
    .from(duplicatePairs)
    .innerJoin(n, eq(n.id, duplicatePairs.newItemId))
    .innerJoin(x, eq(x.id, duplicatePairs.existingItemId))
    .where(
      and(
        inArray(duplicatePairs.projectId, ids),
        sql`${duplicatePairs.dismissedAt} IS NULL`,
        live(n),
        live(x),
        notInHumanOnlySpace(n.space), // as the review queue: no pair of library pages or skills
      ),
    )
    .groupBy(duplicatePairs.projectId)
  for (const d of dups) {
    const s = out.get(d.projectId)
    if (s) s.review += d.n
  }
  return out
}

/**
 * Create the `_shared` project row if it is missing (startup step 5, deployment.md section 4). Idempotent.
 * Like `ProjectService.create`, the row names the instance default model's provider in
 * `settings.embedding.provider` (and pins the model when it is not that provider's default, so it resolves to the
 * instance default; pass `registry` for that) AND stores its tag as the active model: without the setting the
 * project would resolve to the built-in default (`local`) and startup's embedding-target sync would re-embed it
 * away from the default.
 */
export async function ensureSharedProject(
  db: DbOrTx,
  provider: Pick<EmbeddingProvider, 'name' | 'tag'>,
  registry?: Pick<EmbeddingRegistry, 'byName'>,
): Promise<{ created: boolean }> {
  const embedding = registry ? embeddingSettingsFor(registry, provider) : { provider: provider.name }
  const rows = await db
    .insert(projects)
    .values({
      kind: 'shared',
      slug: SHARED_PROJECT_SLUG,
      name: 'Shared',
      description: 'Org-wide knowledge, readable from every project.',
      settings: mergeSettings({}, { embedding }),
      embeddingModel: provider.tag,
    })
    .onConflictDoNothing()
    .returning({ id: projects.id })
  return { created: rows.length > 0 }
}

/** 400 `invalid_input` at the settings path that names a model this instance cannot assign. */
function notAssignable(stored: unknown): ApiError {
  const path = embeddingIssuePath(stored)
  const { provider, model } = resolveSettings(stored).embedding
  return new ApiError('invalid_input', {
    message:
      model !== undefined
        ? `Embedding model "${model}" is not enabled on provider "${provider}".`
        : `Embedding provider "${provider}" is not enabled on this instance.`,
    details: {
      issues: [{ path, message: model !== undefined ? 'model not enabled' : 'provider not enabled' }],
    },
  })
}

export class ProjectService {
  constructor(private readonly deps: ServerDeps) {}

  /**
   * The model stored settings resolve to (section 10.3: the pinned model, else the provider's default), after a
   * synchronous reload when the snapshot does not know it; 400 `invalid_input` when it is not assignable.
   */
  async #model(stored: Record<string, unknown>): Promise<EmbeddingProvider> {
    const p = await resolveModelFresh(this.deps.ports.embeddings, stored)
    if (!p) throw notAssignable(stored)
    return p
  }

  /**
   * A patch's `embedding` made explicit (section 10.3): `model` alone fills `provider` from the model (400 when
   * both are sent with different providers), and choosing another provider without a model unpins.
   */
  async #embeddingPatch(
    patch: ProjectSettingsPatch,
    current: { provider: string; model?: string } | null,
  ): Promise<ProjectSettingsPatch> {
    const e = patch.embedding
    if (!e) return patch
    if (typeof e.model === 'string') {
      const owner =
        (await modelByTagFresh(this.deps.ports.embeddings, e.model))?.name ?? providerOfTag(e.model)
      if (e.provider !== undefined && owner !== null && e.provider !== owner) {
        throw new ApiError('invalid_input', {
          message: `Embedding model "${e.model}" is not a model of provider "${e.provider}".`,
          details: { issues: [{ path: 'settings.embedding.model', message: 'not a model of the provider' }] },
        })
      }
      return { ...patch, embedding: { ...e, provider: e.provider ?? owner ?? undefined } }
    }
    if (e.provider !== undefined && e.model === undefined && current?.model !== undefined) {
      if (e.provider !== current.provider) return { ...patch, embedding: { ...e, model: null } }
    }
    return patch
  }

  /** 400 unless the model row is still assignable; holds `FOR SHARE` on it until the transaction ends. */
  async #assertAssignable(tx: Parameters<typeof lockAssignable>[0], stored: unknown, tag: string) {
    if (!(await lockAssignable(tx, this.deps.ports.embeddings, tag))) throw notAssignable(stored)
  }

  /** Projects the user is a member of (an instance admin: all), without `_shared`. Not paginated. */
  async list(ctx: UserContext): Promise<{ items: ProjectListItem[] }> {
    const { db } = this.deps
    const rows = await db
      .select({ project: projects, membership: memberships.role })
      .from(projects)
      .leftJoin(memberships, and(eq(memberships.projectId, projects.id), eq(memberships.userId, ctx.user.id)))
      .where(
        and(
          eq(projects.kind, 'project'),
          ctx.user.isAdmin ? undefined : sql`${memberships.userId} IS NOT NULL`,
        ),
      )
      .orderBy(asc(projects.slug))
    const stats = await listStats(
      db,
      rows.map((r) => r.project.id),
    )
    return {
      items: rows.map((r) => {
        const s = stats.get(r.project.id)
        return {
          slug: r.project.slug,
          name: r.project.name,
          description: r.project.description,
          role: ctx.user.isAdmin ? 'admin' : (r.membership as ProjectRole),
          counts: s?.counts ?? { ...NO_COUNTS },
          review_total: s?.review ?? 0,
        }
      }),
    }
  }

  /**
   * `GET /projects/:slug`. While a re-embed runs, `remaining` counts items without target-model chunks and
   * `target_pending` of `target_total` the target chunks still without a vector (not parked).
   */
  async get(access: ProjectAccess): Promise<ProjectJson> {
    const p = access.project
    const progress = await reembedProgress(this.deps.db, p.id, p.embeddingTarget)
    return {
      id: p.id,
      slug: p.slug,
      name: p.name,
      description: p.description,
      kind: p.kind,
      settings: resolveSettings(p.settings, p.embeddingModel, this.deps.ports.embeddings),
      role: access.role,
      can_edit_library: access.can('library.write'),
      embedding: { model: p.embeddingModel, target: p.embeddingTarget, ...progress },
      created_at: p.createdAt.toISOString(),
      restored_from: p.restoredFrom ?? null,
    }
  }

  /**
   * Instance admins only. 409 `slug_taken`. Without `settings.embedding` the project follows the instance default
   * model's provider (unpinned; pinned only when the instance default is not that provider's default). A request
   * that names a model pins it (`provider` filled from the model). The model must be assignable (section 6.3).
   */
  async create(
    ctx: UserContext,
    input: { slug: string; name: string; description: string; settings?: ProjectSettingsPatch },
  ): Promise<ProjectJson> {
    assertCan(webPrincipal(ctx.user, null), 'project.create')
    const registry = this.deps.ports.embeddings
    let patch: ProjectSettingsPatch = { ...(input.settings ?? {}) }
    if (patch.embedding?.provider === undefined && typeof patch.embedding?.model !== 'string') {
      // the instance default: its provider only (unpinned) unless it is not that provider's default model
      const embedding = embeddingSettingsFor(registry, registry.defaultProvider)
      patch.embedding = { ...patch.embedding, ...embedding }
    } else {
      patch = await this.#embeddingPatch(patch, null)
    }
    const stored = mergeSettings({}, patch)
    validateSettings(stored)
    const provider = await this.#model(stored)
    const row = await withTx(this.deps.db, async (tx) => {
      await this.#assertAssignable(tx, stored, provider.tag)
      let created: ProjectRow | undefined
      try {
        ;[created] = await tx
          .insert(projects)
          .values({
            kind: 'project',
            slug: input.slug,
            name: input.name,
            description: input.description,
            settings: stored,
            embeddingModel: provider.tag,
            createdBy: ctx.user.id,
          })
          .returning()
      } catch (err) {
        if (isUniqueViolation(err, 'projects_slug_key')) {
          throw new ApiError('slug_taken', {
            message: `The project slug "${input.slug}" is taken.`,
            details: { slug: input.slug },
          })
        }
        throw err
      }
      const p = created as ProjectRow
      await writeAudit(tx, webActor(ctx), {
        action: 'project.create',
        summary: `${ctx.user.email} created project ${p.slug}`,
        data: { project_id: p.id, slug: p.slug, name: p.name },
      })
      return p
    })
    // a project created on a model no other project uses gets its vector index now, not at its first re-embed
    try {
      await ensureHnswIndex(this.deps, provider.tag, provider.dims)
    } catch (err) {
      this.deps.logger.warn(
        { project: row.id, tag: provider.tag, err: (err as Error).message },
        'could not create the HNSW index of the project model',
      )
    }
    return this.get(accessFor(ctx, row, null))
  }

  /**
   * PA / IA (`_shared`: IA). `settings` is a partial object deep-merged over the stored one and validated.
   * Choosing another embedding provider or model (`settings.embedding.model`: pin, `null`: unpin; section 10.3)
   * sets `embedding_target` to the model the settings now resolve to (the re-embed job takes over); resolving to
   * the active model again clears it. The model must be assignable, checked with `FOR SHARE` on its row. `skills.optional` (the optional `_shared` skills this project switched on,
   * ADR-0044) is replaced as a whole and stored sorted without repeats; `_shared` itself has none.
   */
  async update(
    access: ProjectAccess,
    patch: { name?: string; description?: string; settings?: ProjectSettingsPatch },
  ): Promise<ProjectJson> {
    access.assert('settings.manage')
    const { ctx } = access
    let reembed = false
    const row = await withTx(this.deps.db, async (tx) => {
      const [cur] = await tx.select().from(projects).where(eq(projects.id, access.project.id)).for('update')
      if (!cur) throw projectNotFound()
      const set: Partial<typeof projects.$inferInsert> = {}
      const fields: string[] = []
      if (patch.name !== undefined && patch.name !== cur.name) {
        set.name = patch.name
        fields.push('name')
      }
      if (patch.description !== undefined && patch.description !== cur.description) {
        set.description = patch.description
        fields.push('description')
      }
      const paths = patch.settings ? settingsPatchPaths(patch.settings) : []
      if (patch.settings && paths.length > 0) {
        const optional = patch.settings.skills?.optional
        if (optional !== undefined && cur.kind === 'shared') {
          throw new ApiError('invalid_input', {
            message: 'The shared space has no optional skills to switch on.',
            hint: 'Mark a shared skill as required or optional on the skill itself.',
            details: { issues: [{ path: 'settings.skills.optional', message: 'projects only' }] },
          })
        }
        const settingsPatch = await this.#embeddingPatch(
          patch.settings,
          resolveSettings(cur.settings).embedding,
        )
        const stored = mergeSettings(
          cur.settings,
          optional === undefined
            ? settingsPatch
            : { ...settingsPatch, skills: { optional: [...new Set(optional)].sort(compareStrings) } },
        )
        const next = validateSettings(stored)
        set.settings = stored
        // live sessions switched off: what agents reported so far goes with it
        if (patch.settings.live?.enabled === false && !next.live.enabled) {
          await tx.delete(liveSessions).where(eq(liveSessions.projectId, cur.id))
        }
        // the provider or the pinned model changed: the resolved model becomes the target (or clears it)
        const before = resolveSettings(cur.settings).embedding
        if (
          patch.settings.embedding !== undefined &&
          (next.embedding.provider !== before.provider || next.embedding.model !== before.model)
        ) {
          const tag = (await this.#model(stored)).tag
          await this.#assertAssignable(tx, stored, tag)
          const target = tag === cur.embeddingModel ? null : tag
          if (target !== cur.embeddingTarget) {
            set.embeddingTarget = target
            reembed = target !== null
          }
        }
      }
      if (Object.keys(set).length === 0) return cur
      const [updated] = await tx.update(projects).set(set).where(eq(projects.id, cur.id)).returning()
      if (fields.length > 0) {
        await writeAudit(tx, webActor(ctx), {
          projectId: cur.id,
          action: 'project.update',
          summary: `${ctx.user.email} changed ${fields.join(', ')} of ${cur.slug}`,
          data: { fields },
        })
      }
      if (set.settings !== undefined) {
        await writeAudit(tx, webActor(ctx), {
          projectId: cur.id,
          action: 'project.settings',
          summary: `${ctx.user.email} changed settings of ${cur.slug}: ${paths.join(', ')}`,
          data: {
            changed: paths,
            settings: patch.settings ?? {},
            ...(set.embeddingTarget !== undefined ? { embedding_target: set.embeddingTarget } : {}),
          },
        })
      }
      return updated as ProjectRow
    })
    if (reembed) this.deps.ports.jobs.enqueue('reembed', { projectId: row.id })
    return this.get(accessFor(ctx, row, access.membership, access.libraryEditor))
  }

  /**
   * Instance admins only; `confirm` must equal the slug. `_shared` cannot be deleted (403 `forbidden`).
   * Purge transaction: items, revisions, chunks, edges, memberships, tokens and device codes cascade, and the
   * project's audit rows go with it (data-model.md section 4). One instance-level `project.delete` row stays.
   */
  async delete(ctx: UserContext, slug: string, confirm: string | undefined): Promise<void> {
    assertCan(webPrincipal(ctx.user, null), 'project.delete')
    const [row] = await this.deps.db.select().from(projects).where(eq(projects.slug, slug)).limit(1)
    if (!row) throw projectNotFound()
    if (row.kind === 'shared') {
      throw new ApiError('forbidden', { message: 'The shared space cannot be deleted.' })
    }
    if (confirm !== row.slug) {
      throw new ApiError('invalid_input', {
        message: 'confirm must equal the project slug.',
        details: { issues: [{ path: 'confirm', message: 'must equal the slug' }] },
      })
    }
    await withTx(this.deps.db, async (tx) => {
      await allowPurge(tx)
      // relations other projects wrote into this one dangle from now on (their edges stay, 0018): each of those
      // projects gets an audit row, since its data changed
      const incoming = await tx
        .select({ projectId: edges.projectId, n: sql<number>`count(*)::int` })
        .from(edges)
        .where(and(eq(edges.dstProjectId, row.id), ne(edges.projectId, row.id)))
        .groupBy(edges.projectId)
      for (const i of incoming) {
        // a system actor and no provider slug: the consumer's log reveals neither who nor which project
        await writeAudit(tx, systemActor, {
          action: 'edge.dangling',
          summary: `${i.n} relation(s) to items of a linked project now dangle: the project was deleted`,
          projectId: i.projectId,
          data: { provider_id: row.id, count: i.n },
        })
      }
      // what this project filed into others and nobody decided yet ends with it (its link cascades away): expired,
      // with an audit row in each target, instead of staying acceptable without a consumer
      // the link rows on BOTH sides are locked first, as filing locks the link and then the provider's project row:
      // a concurrent filing either commits before and is expired here, or finds no active link afterwards, and the
      // DELETE below (project row, then the cascade into its links) never waits on a filer holding a link row
      await tx
        .select({ id: projectLinks.id })
        .from(projectLinks)
        .where(or(eq(projectLinks.consumerId, row.id), eq(projectLinks.providerId, row.id)))
        .orderBy(projectLinks.id)
        .for('update')
      await expireForConsumer(tx, row.id, 'the consuming project was deleted', webActor(ctx))
      const [gone] = await tx
        .delete(projects)
        .where(and(eq(projects.id, row.id), ne(projects.kind, 'shared')))
        .returning({ id: projects.id })
      if (!gone) throw projectNotFound()
      await tx.delete(auditLog).where(eq(auditLog.projectId, row.id))
      await writeAudit(tx, webActor(ctx), {
        action: 'project.delete',
        summary: `${ctx.user.email} deleted project ${row.slug}`,
        data: { project_id: row.id, slug: row.slug, name: row.name },
      })
    })
  }
}
