/**
 * Embedding observability (docs/design/embedding-providers.md sections 10 and 12): the read-side queries behind the
 * Embedding page, the Status card, the project list and the project settings, plus the one write the Failures tab
 * needs (`retryEmbeddings`).
 *
 * - pending, due and parked chunks per model (`chunks_pending_idx`) and per project (`chunks_pending_project_idx`);
 * - each model's health (`embedding_model_health`, written by the queue and the inline path, health.ts);
 * - throughput: `job_runs.stats.by_tag[tag].embedded` of `embed-pending`, summed over the last hour (inline embeds
 *   are not counted);
 * - the failures list (chunks with attempts, an error or parked) and the retry reset.
 *
 * Every query reads a handful of rows per model or project; nothing here reads item or chunk text except the length.
 * Error texts are already sanitised (section 3.6) and are returned to instance admins only; a member's view of a
 * project's last error is `{kind, at}` (`projectEmbedding`). No imports from the registry or the projects module at
 * run time, so both the projects and status modules can use it.
 */
import type {
  EmbeddingFailureJson,
  EmbedErrorLevel,
  HealthJson,
  ModelState,
  ProjectEmbeddingLastErrorJson,
  ProjectListEmbeddingJson,
} from '@spoor/shared'
import { sql } from 'drizzle-orm'
import { webActor, writeAudit } from '../../lib/audit.js'
import { type DbOrTx, withTx } from '../../lib/db.js'
import type { ServerDeps } from '../../lib/deps.js'
import { ApiError } from '../../lib/errors.js'
import type { EmbeddingProvider, Space } from '../../ports.js'
import type { UserContext } from '../auth/index.js'
import { itemHandle } from '../items/index.js'
import type { Snapshot, Unusable, UnusableKind } from './providers/registry.js'
import { textArray } from './sql.js'

// ---- the registry as these queries see it -------------------------------------------------------------------

/** What observability reads of a registry: the dynamic one adds `snapshot` and `stateOf`; a static one has neither. */
export interface RegistryView {
  byTag(tag: string): EmbeddingProvider | undefined
  forSettings?(stored: unknown): EmbeddingProvider | undefined
  stateOf?(tag: string): Unusable | null
  readonly snapshot?: Snapshot
}

const STATE_OF: Record<UnusableKind, ModelState> = {
  secret_unavailable: 'secret_unavailable',
  disabled_provider: 'provider_disabled',
  pulling: 'pulling',
  model_changed: 'model_changed',
  invalid_tag: 'error',
  env_conflict: 'error',
  error: 'error',
}

/** A model's state (section 10.1): `ok` when it can embed; a tag the registry does not know at all is `error`. */
export function modelState(registry: RegistryView, tag: string): ModelState {
  const u = registry.stateOf?.(tag) ?? null
  if (u) return STATE_OF[u.kind]
  return registry.byTag(tag) ? 'ok' : 'error'
}

/**
 * The model's label: its model name when it has none (as `ModelJson.label` and the picker's list), the tag only for
 * a model this instance does not configure.
 */
export function modelLabel(registry: RegistryView, tag: string): string {
  const row = registry.snapshot?.models.get(tag)
  return row?.label || row?.model || tag
}

/** The label of a model's provider (its id when it has none). */
export function providerLabel(registry: RegistryView, tag: string): string {
  const snap = registry.snapshot
  const id = snap?.models.get(tag)?.provider_id ?? registry.byTag(tag)?.name ?? tag.split(':')[0] ?? tag
  return snap?.providers.get(id)?.label || id
}

// ---- per-model counts ---------------------------------------------------------------------------------------

/** Chunks without a vector: `pending` (not parked), `due` (may be tried now) and `parked` (`'infinity'`). */
export interface QueueCounts {
  pending: number
  due: number
  parked: number
}

const NO_COUNTS: QueueCounts = { pending: 0, due: 0, parked: 0 }

/** Pending, due and parked chunks per model tag, over `chunks_pending_idx`. */
export async function queueCountsByTag(db: DbOrTx): Promise<Map<string, QueueCounts>> {
  const r = await db.execute<{ tag: string; pending: number; due: number; parked: number }>(sql`
    SELECT model AS tag,
           count(*) FILTER (WHERE embed_next_at <> 'infinity')::int AS pending,
           count(*) FILTER (WHERE embed_next_at <= now())::int AS due,
           count(*) FILTER (WHERE embed_next_at = 'infinity')::int AS parked
    FROM chunks WHERE embedding IS NULL GROUP BY model`)
  return new Map(r.rows.map((x) => [x.tag, { pending: x.pending, due: x.due, parked: x.parked }]))
}

/** A row of `embedding_model_health`, times as ISO strings. */
export interface HealthRow {
  tag: string
  last_ok_at: string | null
  last_error_at: string | null
  last_error_kind: string | null
  last_error_level: EmbedErrorLevel | null
  last_error: string | null
  consecutive_failures: number
  backoff_until: string | null
  batch_size: number | null
  last_latency_ms: number | null
}

const iso = (v: Date | string | null): string | null =>
  v === null ? null : v instanceof Date ? v.toISOString() : new Date(v).toISOString()

/** Every model's health row. */
export async function healthRows(db: DbOrTx): Promise<Map<string, HealthRow>> {
  const r = await db.execute<Record<string, unknown>>(sql`
    SELECT tag, last_ok_at, last_error_at, last_error_kind, last_error_level, last_error, consecutive_failures,
           backoff_until, batch_size, last_latency_ms
    FROM embedding_model_health`)
  const out = new Map<string, HealthRow>()
  for (const x of r.rows) {
    out.set(String(x.tag), {
      tag: String(x.tag),
      last_ok_at: iso(x.last_ok_at as Date | null),
      last_error_at: iso(x.last_error_at as Date | null),
      last_error_kind: (x.last_error_kind as string | null) ?? null,
      last_error_level: (x.last_error_level as EmbedErrorLevel | null) ?? null,
      last_error: (x.last_error as string | null) ?? null,
      consecutive_failures: Number(x.consecutive_failures ?? 0),
      // a backoff that has run out is no backoff
      backoff_until:
        x.backoff_until && new Date(x.backoff_until as string).getTime() > Date.now()
          ? iso(x.backoff_until as Date)
          : null,
      batch_size: x.batch_size === null || x.batch_size === undefined ? null : Number(x.batch_size),
      last_latency_ms:
        x.last_latency_ms === null || x.last_latency_ms === undefined ? null : Number(x.last_latency_ms),
    })
  }
  return out
}

/** Chunks embedded per tag by the `embed-pending` job in the last hour (`job_runs.stats.by_tag[tag].embedded`). */
export async function embeddedLastHour(db: DbOrTx): Promise<Map<string, number>> {
  const r = await db.execute<{ tag: string; n: number }>(sql`
    SELECT t.key AS tag,
           sum(CASE WHEN jsonb_typeof(t.value->'embedded') = 'number'
                    THEN (t.value->>'embedded')::numeric ELSE 0 END)::int AS n
    FROM job_runs r,
         jsonb_each(CASE WHEN jsonb_typeof(r.stats->'by_tag') = 'object' THEN r.stats->'by_tag' ELSE '{}'::jsonb END) t
    WHERE r.name = 'embed-pending' AND r.started_at > now() - interval '1 hour'
    GROUP BY t.key`)
  return new Map(r.rows.map((x) => [x.tag, Number(x.n)]))
}

/** Everything the health of every model is built from, read at once. */
export interface ModelHealthSource {
  health: Map<string, HealthRow>
  counts: Map<string, QueueCounts>
  embedded: Map<string, number>
}

export async function readModelHealth(db: DbOrTx): Promise<ModelHealthSource> {
  const [health, counts, embedded] = await Promise.all([
    healthRows(db),
    queueCountsByTag(db),
    embeddedLastHour(db),
  ])
  return { health, counts, embedded }
}

/** A model's `HealthJson`; null when nothing is known of it (no health row, no pending chunk, no throughput). */
export function healthJson(src: ModelHealthSource, tag: string): HealthJson | null {
  const h = src.health.get(tag)
  const q = src.counts.get(tag)
  const n = src.embedded.get(tag) ?? 0
  if (!h && !q && n === 0) return null
  const c = q ?? NO_COUNTS
  return {
    last_ok_at: h?.last_ok_at ?? null,
    last_error_at: h?.last_error_at ?? null,
    last_error_kind: h?.last_error_kind ?? null,
    last_error_level: h?.last_error_level ?? null,
    last_error: h?.last_error ?? null,
    consecutive_failures: h?.consecutive_failures ?? 0,
    backoff_until: h?.backoff_until ?? null,
    batch_size: h?.batch_size ?? null,
    last_latency_ms: h?.last_latency_ms ?? null,
    pending: c.pending,
    due: c.due,
    parked: c.parked,
    embedded_last_hour_by_job: n,
  }
}

/**
 * Projects per model tag: active (`embedding_model`), target (`embedding_target`) and pinned (`settings`). `_shared`
 * is not counted, because the admin projects list the counts link to does not list it; `shared` says whether
 * `_shared` uses the tag (any of the three), so the models table can still name it as a blocker of disable or delete.
 */
export interface ModelProjectCounts {
  active: number
  target: number
  pinned: number
  shared: boolean
}

export async function modelProjectCounts(db: DbOrTx): Promise<Map<string, ModelProjectCounts>> {
  const r = await db.execute<{
    tag: string
    active: number
    target: number
    pinned: number
    shared: boolean
  }>(sql`
    SELECT tag, sum(active)::int AS active, sum(target)::int AS target, sum(pinned)::int AS pinned,
           bool_or(shared) AS shared FROM (
      SELECT embedding_model AS tag, (kind <> 'shared')::int AS active, 0 AS target, 0 AS pinned,
             kind = 'shared' AS shared FROM projects
      UNION ALL
      SELECT embedding_target, 0, (kind <> 'shared')::int, 0, kind = 'shared' FROM projects
      WHERE embedding_target IS NOT NULL
      UNION ALL
      SELECT settings->'embedding'->>'model', 0, 0, (kind <> 'shared')::int, kind = 'shared' FROM projects
      WHERE jsonb_typeof(settings->'embedding'->'model') = 'string'
    ) u GROUP BY tag`)
  return new Map(
    r.rows.map((x) => [x.tag, { active: x.active, target: x.target, pinned: x.pinned, shared: x.shared }]),
  )
}

// ---- per project -------------------------------------------------------------------------------------------

/** What a project's embedding line is computed from. */
export interface ProjectEmbeddingRow {
  id: string
  embedding_model: string
  embedding_target: string | null
  /** The settings pin a model; the list reports it when given. */
  pinned?: boolean
}

/** Pending (not parked) and parked chunks of each project's active and target models, over `chunks_pending_project_idx`. */
export async function projectQueueCounts(
  db: DbOrTx,
  ids: readonly string[],
): Promise<Map<string, { pending: number; parked: number }>> {
  if (ids.length === 0) return new Map()
  const r = await db.execute<{ id: string; pending: number; parked: number }>(sql`
    SELECT c.project_id AS id,
           count(*) FILTER (WHERE c.embed_next_at <> 'infinity')::int AS pending,
           count(*) FILTER (WHERE c.embed_next_at = 'infinity')::int AS parked
    FROM chunks c JOIN projects p ON p.id = c.project_id
    WHERE c.embedding IS NULL AND c.project_id = ANY(${textArray(ids)}::uuid[])
      AND (c.model = p.embedding_model OR c.model = p.embedding_target)
    GROUP BY c.project_id`)
  return new Map(r.rows.map((x) => [x.id, { pending: x.pending, parked: x.parked }]))
}

/** Re-embed progress in chunks of the projects that have a target (section 3.8): not parked pending, and total. */
export async function projectTargetProgress(
  db: DbOrTx,
  ids: readonly string[],
): Promise<Map<string, { target_pending: number; target_total: number }>> {
  if (ids.length === 0) return new Map()
  const r = await db.execute<{ id: string; pending: number; total: number }>(sql`
    SELECT p.id, count(c.id)::int AS total,
           count(c.id) FILTER (WHERE c.embedding IS NULL AND c.embed_next_at <> 'infinity')::int AS pending
    FROM projects p JOIN chunks c ON c.project_id = p.id AND c.model = p.embedding_target
    WHERE p.id = ANY(${textArray(ids)}::uuid[]) AND p.embedding_target IS NOT NULL
    GROUP BY p.id`)
  return new Map(r.rows.map((x) => [x.id, { target_pending: x.pending, target_total: x.total }]))
}

/** The health rows of the given tags only. */
async function healthOf(db: DbOrTx, tags: readonly string[]): Promise<Map<string, HealthRow>> {
  if (tags.length === 0) return new Map()
  const all = await healthRows(db)
  return new Map([...all].filter(([t]) => tags.includes(t)))
}

/** An error that is newer than the last success. */
function openError(h: HealthRow | undefined): HealthRow | null {
  if (!h?.last_error_at || !h.last_error_kind) return null
  if (h.last_ok_at && new Date(h.last_ok_at).getTime() >= new Date(h.last_error_at).getTime()) return null
  return h
}

/** The newest open error of the given tags. */
function newestError(health: Map<string, HealthRow>, tags: readonly string[]): HealthRow | null {
  let best: HealthRow | null = null
  for (const t of tags) {
    const h = openError(health.get(t))
    if (h && (!best || (h.last_error_at as string) > (best.last_error_at as string))) best = h
  }
  return best
}

/** The `embedding` line of every project of the project list (section 10.2). */
export async function projectListEmbedding(
  db: DbOrTx,
  registry: RegistryView,
  rows: readonly ProjectEmbeddingRow[],
): Promise<Map<string, ProjectListEmbeddingJson>> {
  const ids = rows.map((r) => r.id)
  const withTarget = rows.filter((r) => r.embedding_target !== null).map((r) => r.id)
  const tags = [...new Set(rows.flatMap((r) => [r.embedding_model, r.embedding_target ?? []].flat()))]
  const [queue, progress, health] = await Promise.all([
    projectQueueCounts(db, ids),
    projectTargetProgress(db, withTarget),
    healthOf(db, tags),
  ])
  const out = new Map<string, ProjectListEmbeddingJson>()
  for (const r of rows) {
    const mine = [r.embedding_model, ...(r.embedding_target ? [r.embedding_target] : [])]
    const q = queue.get(r.id) ?? { pending: 0, parked: 0 }
    const t = progress.get(r.id) ?? { target_pending: 0, target_total: 0 }
    const failing = mine.some(
      (tag) => (health.get(tag)?.consecutive_failures ?? 0) > 0 || modelState(registry, tag) !== 'ok',
    )
    out.set(r.id, {
      model: r.embedding_model,
      label: modelLabel(registry, r.embedding_model),
      provider_label: providerLabel(registry, r.embedding_model),
      target: r.embedding_target,
      target_label: r.embedding_target ? modelLabel(registry, r.embedding_target) : null,
      remaining: null,
      target_pending: t.target_pending,
      target_total: t.target_total,
      pending: q.pending,
      parked: q.parked,
      error: failing,
      ...(r.pinned !== undefined && { pinned: r.pinned }),
    })
  }
  return out
}

/** The fields `GET /projects/:slug` adds to `embedding` (section 10.2). */
export interface ProjectEmbeddingDetail {
  label: string
  pinned: boolean
  pending: number
  parked: number
  provider_state: ModelState
  last_error: ProjectEmbeddingLastErrorJson | null
}

/**
 * One project's embedding detail. `last_error` is the newest error of the active or target model that is newer than
 * its last success: `{kind, message, at}` for an instance admin, `{kind, at}` for everyone else (section 3.6).
 */
export async function projectEmbedding(
  db: DbOrTx,
  registry: RegistryView,
  p: ProjectEmbeddingRow & { pinned: boolean },
  opts: { admin: boolean },
): Promise<ProjectEmbeddingDetail> {
  const tags = [p.embedding_model, ...(p.embedding_target ? [p.embedding_target] : [])]
  const [queue, health] = await Promise.all([projectQueueCounts(db, [p.id]), healthOf(db, tags)])
  const q = queue.get(p.id) ?? { pending: 0, parked: 0 }
  const e = newestError(health, tags)
  return {
    label: modelLabel(registry, p.embedding_model),
    pinned: p.pinned,
    pending: q.pending,
    parked: q.parked,
    provider_state: modelState(registry, p.embedding_model),
    last_error: e
      ? {
          kind: e.last_error_kind as string,
          ...(opts.admin && e.last_error ? { message: e.last_error } : {}),
          at: e.last_error_at as string,
        }
      : null,
  }
}

// ---- failures and retry -------------------------------------------------------------------------------------

export interface FailuresFilter {
  model?: string
  /** A project slug. */
  project?: string
  parked?: boolean
  cursor?: string
  limit?: number
}

export const FAILURES_LIMIT_DEFAULT = 50

/** `<attempts>.<chunk id>` of the last row, base64url. */
function encodeCursor(attempts: number, id: string): string {
  return Buffer.from(`${attempts}.${id}`).toString('base64url')
}

function decodeCursor(cursor: string): { attempts: number; id: string } {
  const m = /^(\d{1,5})\.([1-9]\d{0,18})$/.exec(Buffer.from(cursor, 'base64url').toString('utf8'))
  if (!m) throw new ApiError('invalid_input', { message: 'Invalid cursor.' })
  return { attempts: Number(m[1]), id: m[2] as string }
}

/**
 * `GET /embedding/failures`: chunks without a vector that failed (attempts, an error) or are parked, most attempts
 * first, then by id. Keyset pagination over `(attempts DESC, id ASC)`.
 */
export async function embeddingFailures(
  db: DbOrTx,
  f: FailuresFilter,
): Promise<{ items: EmbeddingFailureJson[]; next_cursor: string | null }> {
  const limit = f.limit ?? FAILURES_LIMIT_DEFAULT
  const after = f.cursor ? decodeCursor(f.cursor) : null
  const r = await db.execute<{
    id: string
    slug: string
    name: string
    space: Space
    number: number
    adr_number: number | null
    title: string
    ordinal: number
    attempts: number
    parked: boolean
    next_at: Date | string | null
    next_inf: string | null
    error: string | null
    chars: number
  }>(sql`
    SELECT c.id::text AS id, p.slug, p.name, i.space, i.number, i.adr_number, i.title, c.ordinal,
           c.embed_attempts::int AS attempts, c.embed_next_at = 'infinity' AS parked,
           CASE WHEN isfinite(c.embed_next_at) THEN c.embed_next_at END AS next_at,
           CASE WHEN NOT isfinite(c.embed_next_at) THEN c.embed_next_at::text END AS next_inf,
           c.embed_error AS error,
           length(c.text)::int AS chars
    FROM chunks c
    JOIN projects p ON p.id = c.project_id
    JOIN items i ON i.id = c.item_id
    WHERE c.embedding IS NULL
      AND (c.embed_attempts > 0 OR c.embed_error IS NOT NULL OR c.embed_next_at = 'infinity')
      ${f.model !== undefined ? sql`AND c.model = ${f.model}` : sql``}
      ${f.project !== undefined ? sql`AND p.slug = ${f.project}` : sql``}
      ${f.parked === true ? sql`AND c.embed_next_at = 'infinity'` : sql``}
      ${f.parked === false ? sql`AND c.embed_next_at <> 'infinity'` : sql``}
      ${
        after
          ? sql`AND (c.embed_attempts < ${after.attempts}
                     OR (c.embed_attempts = ${after.attempts} AND c.id > ${after.id}::bigint))`
          : sql``
      }
    ORDER BY c.embed_attempts DESC, c.id ASC
    LIMIT ${limit + 1}`)
  const rows = r.rows.slice(0, limit)
  // `next_at`: an ISO time, or `infinity` (parked) / `-infinity` (due now, never tried)
  const items = rows.map((x) => ({
    chunk_id: x.id,
    project: { slug: x.slug, name: x.name },
    item: {
      handle: itemHandle({ space: x.space, number: x.number, adrNumber: x.adr_number }),
      title: x.title,
    },
    ordinal: x.ordinal,
    attempts: x.attempts,
    parked: x.parked,
    next_at: x.next_at !== null ? (iso(x.next_at) as string) : (x.next_inf ?? 'infinity'),
    error: x.error,
    chars: x.chars,
  }))
  const last = rows.at(-1)
  return {
    items,
    next_cursor: r.rows.length > limit && last ? encodeCursor(last.attempts, last.id) : null,
  }
}

export interface RetryFilter {
  model?: string
  project?: string
  chunk_ids?: string[]
}

/**
 * `POST /embedding/retry`: the matching chunks without a vector that have attempts, an error or are parked start
 * over (`embed_attempts = 0`, `embed_next_at = '-infinity'`, no error), and the backoff of every model they belong
 * to (and of `model`) is cleared, in one transaction with the `embedding.retry` audit row. The caller then nudges
 * `embed-pending` and drops the inline health cache. 404 for an unknown project slug.
 */
export async function retryEmbeddings(
  deps: Pick<ServerDeps, 'db'>,
  ctx: UserContext,
  f: RetryFilter,
): Promise<{ reset: number; tags: string[] }> {
  return withTx(deps.db, async (tx) => {
    let projectId: string | null = null
    if (f.project !== undefined) {
      const p = await tx.execute<{ id: string }>(sql`SELECT id FROM projects WHERE slug = ${f.project}`)
      projectId = p.rows[0]?.id ?? null
      if (projectId === null) throw new ApiError('not_found', { message: 'No such project.' })
    }
    const ids = f.chunk_ids ?? null
    const reset = await tx.execute<{ model: string }>(sql`
      UPDATE chunks SET embed_attempts = 0, embed_next_at = '-infinity', embed_error = NULL
      WHERE embedding IS NULL
        AND (embed_attempts > 0 OR embed_error IS NOT NULL OR embed_next_at = 'infinity')
        ${f.model !== undefined ? sql`AND model = ${f.model}` : sql``}
        ${projectId !== null ? sql`AND project_id = ${projectId}` : sql``}
        ${ids !== null ? sql`AND id = ANY(${textArray(ids)}::bigint[])` : sql``}
      RETURNING model`)
    const tags = [
      ...new Set([...reset.rows.map((x) => x.model), ...(f.model !== undefined ? [f.model] : [])]),
    ]
    if (tags.length > 0) {
      await tx.execute(sql`
        UPDATE embedding_model_health SET backoff_until = NULL, consecutive_failures = 0, updated_at = now()
        WHERE tag = ANY(${textArray(tags)}) AND (backoff_until IS NOT NULL OR consecutive_failures > 0)`)
    }
    await writeAudit(tx, webActor(ctx), {
      action: 'embedding.retry',
      summary: `${ctx.user.email} reset ${reset.rows.length} failed embedding chunk(s)`,
      data: {
        ...(f.model !== undefined ? { model: f.model } : {}),
        ...(f.project !== undefined ? { project: f.project } : {}),
        ...(ids !== null ? { chunk_ids: ids.length } : {}),
        reset: reset.rows.length,
      },
    })
    return { reset: reset.rows.length, tags }
  })
}

// ---- provider status and pulls -------------------------------------------------------------------------------

export interface ProviderStatusRow {
  provider_id: string
  checked_at: string
  reachable: boolean
  version: string | null
  models: { name: string; size?: number; digest?: string }[]
  loaded: { name: string; size_vram?: number; expires_at?: string | null }[]
  error: string | null
}

/** Every provider's last probe or saved-config test (`embedding_provider_status`). */
export async function providerStatusRows(db: DbOrTx): Promise<Map<string, ProviderStatusRow>> {
  const r = await db.execute<Record<string, unknown>>(sql`
    SELECT provider_id, checked_at, reachable, version, models, loaded, error FROM embedding_provider_status`)
  return new Map(
    r.rows.map((x) => [
      String(x.provider_id),
      {
        provider_id: String(x.provider_id),
        checked_at: iso(x.checked_at as Date) as string,
        reachable: Boolean(x.reachable),
        version: (x.version as string | null) ?? null,
        models: Array.isArray(x.models) ? (x.models as ProviderStatusRow['models']) : [],
        loaded: Array.isArray(x.loaded) ? (x.loaded as ProviderStatusRow['loaded']) : [],
        error: (x.error as string | null) ?? null,
      },
    ]),
  )
}
