/**
 * Background work of the search module, exposed for the jobs module (scheduler, leases, job_runs) to run
 * (docs/design/search-and-digest.md section 3, embedding-providers.md sections 3.4 and 3.8, cleanup-and-jobs.md
 * section 4):
 * - `embedPending`: the only background embedding path. Runs the embedding queue (embed-queue.ts, ADR-0075) over
 *   the due chunks (`embedding IS NULL AND embed_next_at <= now()`) of every tag a usable provider serves;
 * - `reembed`: per project with `embedding_target`: create the target's partial HNSW index, re-chunk items 16 at
 *   a time into pending target chunks (no provider call, ADR-0065), nudge embed-pending, cut over under
 *   `FOR UPDATE` once every target chunk is embedded or parked, delete old-model chunks, drop unused indexes.
 *   Projects whose ACTIVE tag has no provider (default-model upgrade, FTS-only per I36) go first;
 * - `syncEmbeddingTargets`: at startup and after a provider default changes, a project whose settings resolve
 *   (`forSettings`: pinned model, else the provider default) to a tag other than its active model gets
 *   `embedding_target` (e.g. the env model or the provider default changed);
 * - `consistencySweep`: items with no chunk for the active model at their current revision are re-chunked
 *   (at most 200 per run), for the hourly cleanup job.
 * Every step is idempotent and can be re-run after a crash.
 */
import { sql } from 'drizzle-orm'
import { chunks as chunksTable } from '../../db/schema.js'
import { lockProjectForWrite, withTx } from '../../lib/db.js'
import type { ServerDeps } from '../../lib/deps.js'
import {
  type BatchContext,
  type EmbeddingProvider,
  JobError,
  type JobStats,
  LeaseLostError,
  type Space,
} from '../../ports.js'
import { resolveSettings } from '../projects/index.js'
import { chunkItem } from './chunker.js'
import {
  type BlameResult,
  emptyEmbedStats,
  PARK_AT,
  type QueueClock,
  type QueueStore,
  runEmbedQueue,
  Stop,
} from './embed-queue.js'
import { EmbeddingHealth } from './health.js'
import { dropHnswIndexIfUnused, ensureHnswIndex } from './hnsw.js'
import { ERROR_TEXT_MAX, type ProviderError } from './providers/errors.js'
import { withTimeout } from './providers/util.js'
import { EMBED_TIMEOUT_MS, itemsMissingActiveChunks, type SearchService } from './service.js'
import { vectorLiteral } from './sql.js'
import { BatchTuner } from './tuner.js'

export { dropHnswIndexIfUnused, ensureHnswIndex } from './hnsw.js'

/**
 * The scheduler's `BatchContext` (src/ports.ts), every part optional so the functions also run on their own
 * (tests, a one-off call): no signal, a 4-minute deadline from the start, no lease.
 */
export type JobContext = Partial<BatchContext>

const DEFAULT_DEADLINE_MS = 4 * 60_000
const REEMBED_BATCH = 16
const DELETE_BATCH = 1000
const SWEEP_MAX = 200

function guard(ctx: JobContext, started: number): void {
  if (ctx.signal?.aborted) throw new Stop('aborted')
  if (Date.now() > (ctx.deadline ?? started + DEFAULT_DEADLINE_MS)) throw new Stop('deadline')
}

async function renew(ctx: JobContext): Promise<void> {
  try {
    await ctx.renewLease?.()
  } catch (err) {
    if (err instanceof LeaseLostError) throw new Stop('lease', err)
    throw err
  }
}

/**
 * The end of a run stopped early: the deadline returns the stats (the next run continues); an abort
 * (shutdown) or a lost lease ends the run as an error that still carries the stats gathered so far.
 */
function stopped<S extends JobStats>(err: unknown, ctx: JobContext, stats: S): S {
  if (!(err instanceof Stop)) throw err
  if (err.why === 'deadline') return stats
  if (err.why === 'lease') throw new JobError((err.lost as LeaseLostError).message, stats)
  const reason: unknown = ctx.signal?.reason
  throw new JobError(reason instanceof Error ? reason.message : 'aborted', stats)
}

// ---- embed-pending ----------------------------------------------------------------------------------------

/** What embed-pending keeps between runs in one process: the health store (with its inline cache) and the tuner. */
export interface EmbedQueueState {
  health: EmbeddingHealth
  tuner: BatchTuner
  /** For tests: the clock of the request timeouts and the deadline checks. */
  clock?: QueueClock
  /** A model answered `not_found`; the Ollama manager (S5) queues a pull. A no-op until then. */
  onNotFound?: (provider: EmbeddingProvider, tag: string) => void
}

/** The queue's store over the `chunks` table (embedding-providers.md sections 3.2 and 3.4). */
export function chunkQueueStore(db: ServerDeps['db']): QueueStore {
  return {
    async dueTags() {
      const res = await db.execute<{ model: string }>(sql`
        SELECT model FROM chunks WHERE embedding IS NULL AND embed_next_at <= now() GROUP BY model ORDER BY model`)
      return res.rows.map((r) => r.model)
    },
    async dueRows(tag, limit) {
      const res = await db.execute<{ id: string; text: string }>(sql`
        SELECT id::text AS id, text FROM chunks
        WHERE embedding IS NULL AND model = ${tag} AND embed_next_at <= now()
        ORDER BY embed_next_at, id LIMIT ${limit}`)
      return res.rows
    },
    async write(tag, dims, rows, vectors) {
      if (rows.length === 0) return 0
      const ids = rows.map((r) => r.id)
      const vecs = vectors.map((v) => vectorLiteral(v))
      // `dims` is set with the vector: the tag encodes it, and a row stored with another value would fail the
      // vector-width CHECK (the 0014 repair covers only tags that end in their dims)
      const res = await db.execute(sql`
        UPDATE chunks c SET embedding = v.e::vector, dims = ${dims}, embed_error = NULL
        FROM (SELECT unnest(${`{${ids.join(',')}}`}::bigint[]) AS id, unnest(${pgTextArray(vecs)}::text[]) AS e) v
        WHERE c.id = v.id AND c.embedding IS NULL AND c.model = ${tag}`)
      return res.rowCount ?? 0
    },
    async blame(row, err) {
      const park = err.kind === 'too_long'
      const res = await db.execute<{ parked: boolean }>(sql`
        UPDATE chunks SET
          embed_attempts = least(embed_attempts + 1, 32767),
          embed_next_at = CASE
            WHEN ${park} OR embed_attempts + 1 >= ${PARK_AT} THEN 'infinity'::timestamptz
            ELSE now() + least(power(2, least(embed_attempts + 1, 16)) * interval '1 minute', interval '6 hours')
          END,
          embed_error = ${errorText(err)}
        WHERE id = ${row.id} AND embedding IS NULL
        RETURNING embed_next_at = 'infinity'::timestamptz AS parked`)
      const r = res.rows[0]
      return (r === undefined ? 'gone' : r.parked ? 'parked' : 'blamed') satisfies BlameResult
    },
    async defer(row, err) {
      await db.execute(sql`
        UPDATE chunks SET embed_next_at = greatest(embed_next_at, now()), embed_error = ${errorText(err)}
        WHERE id = ${row.id} AND embedding IS NULL`)
    },
    async countDue(tags) {
      const res = await db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM chunks
        WHERE embedding IS NULL AND embed_next_at <= now()
          AND model IN (SELECT jsonb_array_elements_text(${JSON.stringify(tags)}::jsonb))`)
      return res.rows[0]?.n ?? 0
    },
  }
}

function errorText(err: ProviderError): string {
  return err.message.slice(0, ERROR_TEXT_MAX)
}

/**
 * One run of the embedding queue (embed-queue.ts) over the chunks table, until nothing is due, the deadline
 * (4 minutes), or abort. `state` is the process's health store and tuner (the search module passes its own);
 * without it a fresh pair is used (tests, one-off calls).
 */
export async function embedPending(
  deps: ServerDeps,
  ctx: JobContext = {},
  state?: EmbedQueueState,
): Promise<JobStats> {
  const started = Date.now()
  const stats = emptyEmbedStats()
  const queue = state ?? { health: new EmbeddingHealth(deps.db), tuner: new BatchTuner() }
  const registry = deps.ports.embeddings as typeof deps.ports.embeddings & {
    refreshIfStale?: () => Promise<void>
  }
  try {
    // the dynamic registry (ADR-0069) checks its generation id once per run; the static one has nothing to do
    await registry.refreshIfStale?.()
    await runEmbedQueue(
      {
        registry,
        store: chunkQueueStore(deps.db),
        health: queue.health,
        tuner: queue.tuner,
        logger: deps.logger,
        ...(queue.clock ? { clock: queue.clock } : {}),
        ...(queue.onNotFound ? { onNotFound: queue.onNotFound } : {}),
      },
      {
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        deadline: ctx.deadline ?? started + DEFAULT_DEADLINE_MS,
        ...(ctx.renewLease ? { renewLease: ctx.renewLease } : {}),
      },
      stats,
    )
  } catch (err) {
    return stopped(err, ctx, stats)
  }
  return stats
}

/** A Postgres text[] literal of vector strings (they contain only digits, `.`, `-`, `e`, `,`, brackets). */
function pgTextArray(values: string[]): string {
  return `{${values.map((v) => `"${v}"`).join(',')}}`
}

// ---- re-embed -----------------------------------------------------------------------------------------

type ItemContent = {
  id: string
  project_id: string
  space: Space
  revision: number
  title: string
  tags: string[]
  body: string
}

/**
 * Re-chunk one item for `tag` and replace its `tag` chunks with pending ones, unless the item changed meanwhile.
 * No provider call (ADR-0065): embed-pending fills the vectors. The rows are due at `now()`, behind fresh writes
 * (`-infinity`), so a re-embed backlog does not delay new memories of the same model.
 */
async function rebuildItemChunks(
  deps: ServerDeps,
  provider: EmbeddingProvider,
  item: ItemContent,
): Promise<number | 'changed'> {
  const texts = chunkItem({ title: item.title, tags: item.tags, body: item.body }, provider)
  return withTx(deps.db, async (tx) => {
    const cur = await tx.execute<{ revision: number }>(
      sql`SELECT revision FROM items WHERE id = ${item.id} FOR UPDATE`,
    )
    if (cur.rows[0]?.revision !== item.revision) return 'changed' as const
    await tx.execute(sql`DELETE FROM chunks WHERE item_id = ${item.id} AND model = ${provider.tag}`)
    await tx.insert(chunksTable).values(
      texts.map((text, ordinal) => ({
        itemId: item.id,
        projectId: item.project_id,
        space: item.space,
        ordinal,
        itemRevision: item.revision,
        text,
        model: provider.tag,
        dims: provider.dims,
        embedding: null,
        embedNextAt: sql`now()`,
      })),
    )
    return texts.length
  })
}

/** Delete chunks of models that are neither the project's active nor its target model, 1000 per statement. */
async function deleteOldChunks(deps: ServerDeps, projectId: string, ctx: JobContext, started: number) {
  const removed = new Set<string>()
  let deleted = 0
  for (;;) {
    guard(ctx, started)
    const res = await deps.db.execute<{ model: string }>(sql`
      DELETE FROM chunks WHERE id IN (
        SELECT c.id FROM chunks c JOIN projects p ON p.id = c.project_id
        WHERE c.project_id = ${projectId} AND c.model <> p.embedding_model
          AND c.model IS DISTINCT FROM p.embedding_target
        LIMIT ${DELETE_BATCH})
      RETURNING model`)
    for (const r of res.rows) removed.add(r.model)
    deleted += res.rows.length
    if (res.rows.length < DELETE_BATCH) break
  }
  return { deleted, models: [...removed] }
}

/**
 * One run of the `reembed` job over every project with a target (and every project with leftover old-model
 * chunks). Returns stats incl. `remaining` (items still without target chunks), `pending` (target chunks still
 * without a vector, not parked) and `parked` (target chunks parked by embed-pending).
 *
 * Cut-over (ADR-0065) happens when no item lacks a target chunk, every target chunk is embedded or parked, and the
 * target model is not backing off. A parked chunk only lacks a vector; full-text search still finds its item.
 */
export async function reembed(deps: ServerDeps, ctx: JobContext = {}): Promise<JobStats> {
  const started = Date.now()
  const registry = deps.ports.embeddings
  // the dynamic registry (ADR-0069) checks its generation id once per run, as embed-pending does
  await (registry as { refreshIfStale?: () => Promise<unknown> }).refreshIfStale?.()
  const stats = {
    projects: 0,
    items: 0,
    changed: 0,
    chunks: 0,
    pending: 0,
    parked: 0,
    backoff: 0,
    cutovers: 0,
    deleted: 0,
    remaining: 0,
    no_provider: 0,
  }
  const projects = await deps.db.execute<{
    id: string
    embedding_model: string
    embedding_target: string | null
  }>(sql`
    SELECT id, embedding_model, embedding_target FROM projects p
    WHERE embedding_target IS NOT NULL
       OR EXISTS (SELECT 1 FROM chunks c WHERE c.project_id = p.id AND c.model <> p.embedding_model LIMIT 1)
    ORDER BY id`)
  // default-model upgrades (active tag without a provider) first
  const ordered = [...projects.rows].sort(
    (a, b) =>
      Number(registry.byTag(a.embedding_model) !== undefined) -
      Number(registry.byTag(b.embedding_model) !== undefined),
  )
  const droppedTags = new Set<string>()
  try {
    for (const p of ordered) {
      guard(ctx, started)
      stats.projects++
      if (p.embedding_target) {
        const target = p.embedding_target
        const provider = registry.byTag(target)
        if (!provider) {
          stats.no_provider++
          deps.logger.warn({ project: p.id, target }, 're-embed: no provider for the target tag')
          continue
        }
        try {
          await withTimeout(provider.ready(), EMBED_TIMEOUT_MS)
        } catch (err) {
          stats.no_provider++
          deps.logger.warn(
            { project: p.id, target, err: (err as Error).message },
            're-embed: provider not ready',
          )
          continue
        }
        // 1. the target's HNSW index
        await ensureHnswIndex(deps, target, provider.dims)
        // 2. items without current target chunks, 16 at a time, written as pending chunks
        let written = 0
        let more = true
        while (more) {
          guard(ctx, started)
          const batch = await deps.db.execute<ItemContent>(sql`
            SELECT i.id, i.project_id, i.space, i.revision, i.title, i.tags, i.body FROM items i
            WHERE i.project_id = ${p.id} AND NOT EXISTS (
              SELECT 1 FROM chunks c WHERE c.item_id = i.id AND c.model = ${target} AND c.item_revision = i.revision)
            ORDER BY i.id LIMIT ${REEMBED_BATCH}`)
          for (const item of batch.rows) {
            const r = await rebuildItemChunks(deps, provider, item)
            if (r === 'changed') stats.changed++
            else {
              stats.items++
              written += r
            }
          }
          // an item written meanwhile got target chunks from its own write (the model set includes the target)
          more = batch.rows.length === REEMBED_BATCH
          if (batch.rows.length > 0) await renew(ctx)
        }
        stats.chunks += written
        // 3. cut over, re-checked under FOR UPDATE
        const cut = await withTx(deps.db, async (tx) => {
          const cur = await tx.execute<{ embedding_target: string | null }>(
            sql`SELECT embedding_target FROM projects WHERE id = ${p.id} FOR UPDATE`,
          )
          if (cur.rows[0]?.embedding_target !== target) {
            return { done: false, remaining: 0, pending: 0, parked: 0, backoff: false }
          }
          const counts = await tx.execute<{
            remaining: number
            pending: number
            parked: number
            backoff: boolean
          }>(sql`
            SELECT
              (SELECT count(*)::int FROM items i WHERE i.project_id = ${p.id} AND NOT EXISTS (
                 SELECT 1 FROM chunks c WHERE c.item_id = i.id AND c.model = ${target}
                   AND c.item_revision = i.revision)) AS remaining,
              (SELECT count(*)::int FROM chunks WHERE project_id = ${p.id} AND model = ${target}
                 AND embedding IS NULL AND embed_next_at <> 'infinity') AS pending,
              (SELECT count(*)::int FROM chunks WHERE project_id = ${p.id} AND model = ${target}
                 AND embedding IS NULL AND embed_next_at = 'infinity') AS parked,
              EXISTS (SELECT 1 FROM embedding_model_health WHERE tag = ${target} AND backoff_until > now())
                AS backoff`)
          const c = counts.rows[0] ?? { remaining: 0, pending: 0, parked: 0, backoff: false }
          const state = { remaining: c.remaining, pending: c.pending, parked: c.parked }
          // a target that is backing off keeps its project waiting: its parked chunks may not be the inputs' fault
          if (c.remaining > 0 || c.pending > 0 || c.backoff)
            return { done: false, ...state, backoff: c.backoff }
          await tx.execute(
            sql`UPDATE projects SET embedding_model = ${target}, embedding_target = NULL WHERE id = ${p.id}`,
          )
          return { done: true, ...state, backoff: false }
        })
        stats.remaining += cut.remaining
        stats.pending += cut.pending
        stats.parked += cut.parked
        if (cut.backoff) stats.backoff++
        if (!cut.done) {
          // pending target chunks: embed-pending fills them (nudged now), the cut-over retries next run
          if (written > 0 || cut.pending > 0) deps.ports.jobs.enqueue('embed-pending', { projectId: p.id })
          continue
        }
        stats.cutovers++
      }
      // 4. old-model chunks, then indexes no project uses any more
      const del = await deleteOldChunks(deps, p.id, ctx, started)
      stats.deleted += del.deleted
      for (const tag of [...del.models, ...(p.embedding_target ? [p.embedding_model] : [])]) {
        if (droppedTags.has(tag)) continue
        droppedTags.add(tag)
        try {
          await dropHnswIndexIfUnused(deps, tag)
        } catch (err) {
          deps.logger.warn({ tag, err: (err as Error).message }, 're-embed: could not drop an old index')
        }
      }
    }
  } catch (err) {
    return stopped(err, ctx, stats)
  }
  return stats
}

// ---- startup and consistency ------------------------------------------------------------------------------

/**
 * Startup (deployment step 7), a changed provider default and a reload: every project whose settings resolve
 * (`registry.forSettings`: the pinned model, else the provider's default model) to a tag other than its active
 * model gets that tag as `embedding_target` (unless already set to it). A project whose model or provider is
 * not enabled keeps its active model, with a warning (`projects_on_disabled_model` on the Status page). Returns
 * the project ids that changed.
 */
export async function syncEmbeddingTargets(deps: ServerDeps): Promise<string[]> {
  const rows = await deps.db.execute<{
    id: string
    embedding_model: string
    embedding_target: string | null
    settings: Record<string, unknown>
  }>(sql`SELECT id, embedding_model, embedding_target, settings FROM projects ORDER BY id`)
  const changed: string[] = []
  for (const r of rows.rows) {
    const provider = deps.ports.embeddings.forSettings(r.settings)
    if (!provider) {
      // e.g. a remote provider whose key is gone, or a disabled pinned model: never re-embed a project to
      // another model silently
      deps.logger.warn(
        { project: r.id, settings: resolveSettings(r.settings).embedding },
        'project names an embedding model this instance does not enable',
      )
      continue
    }
    const tag = provider.tag
    const target = tag === r.embedding_model ? null : tag
    if (target === r.embedding_target) continue
    // only ever SET a target here; clearing one is the settings PATCH's job
    if (target === null) continue
    await deps.db.execute(sql`UPDATE projects SET embedding_target = ${target} WHERE id = ${r.id}`)
    changed.push(r.id)
  }
  return changed
}

/**
 * Hourly sweep (inside the cleanup job): items with no chunk for the active model at their current revision
 * are re-chunked, at most 200. A non-zero count is logged as a warning (nothing should match).
 */
export async function consistencySweep(
  deps: ServerDeps,
  search: SearchService,
  ctx: JobContext = {},
): Promise<{ rechunked: number }> {
  const started = Date.now()
  const items = await itemsMissingActiveChunks(deps.db, SWEEP_MAX)
  const stats = { rechunked: 0 }
  try {
    for (const it of items) {
      // each item can take an embedding call of up to 20 s: honour shutdown, the budget and the lease
      // between items, like every other batch job (review C7)
      guard(ctx, started)
      const content = await deps.db.execute<{ title: string; tags: string[]; body: string }>(
        sql`SELECT title, tags, body FROM items WHERE id = ${it.id}`,
      )
      const c = content.rows[0]
      if (!c) continue
      const prepared = await search.prepareChunks({
        projectId: it.project_id,
        space: it.space,
        title: c.title,
        tags: c.tags,
        body: c.body,
      })
      const ok = await withTx(deps.db, async (tx) => {
        await lockProjectForWrite(tx, it.project_id) // project row before the item row (lock order)
        const cur = await tx.execute<{ revision: number }>(
          sql`SELECT revision FROM items WHERE id = ${it.id} FOR UPDATE`,
        )
        if (cur.rows[0]?.revision !== it.revision) return false
        await search.indexItemChunks(
          tx,
          { id: it.id, projectId: it.project_id, space: it.space, revision: it.revision },
          prepared,
        )
        return true
      })
      if (ok) stats.rechunked++
      await renew(ctx)
    }
  } catch (err) {
    stopped(err, ctx, stats)
  }
  const { rechunked } = stats
  if (rechunked > 0) deps.logger.warn({ rechunked }, 'consistency sweep re-chunked items')
  return { rechunked }
}
