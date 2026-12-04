/**
 * The search module's SearchPort implementation plus hybrid search (docs/design/search-and-digest.md
 * sections 1 to 5):
 * - prepareChunks: chunk + embed OUTSIDE any transaction, per model of the project's model set (active and,
 *   during a re-embed, target), 20 s timeout with an abort signal; a failure leaves `embedding = NULL`
 *   (embed-pending fills it), and a model that is backing off is not called at all (embedding-providers.md
 *   section 3.5). Inline outcomes update the model's health (health.ts);
 * - indexItemChunks: inside the item write transaction, lock the model set `FOR SHARE` and replace the item's
 *   chunks for every model of the locked set (a model not prepared gets NULL-embedding chunks);
 * - dedupeCandidates: chunk-0 cosine within (project, space, active model), exclusions per section 5;
 * - relatedCandidates: best-chunk cosine over the project (+ `_shared` on the same model), unlinked only
 *   (related.ts, ADR-0022);
 * - search: FTS (`simple` + unaccent, prefix tsquery) and vector cosine on the active model, fused by RRF
 *   (k = 60), project and shared merged by score; shared skills that are not active in the project
 *   (ADR-0044) are left out unless inactive items are asked for.
 */
import { type EmbeddingDefaultsRow, recallMinCos, spaces } from '@spoor/shared'
import { and, eq, inArray, type SQL, sql } from 'drizzle-orm'
import { chunks as chunksTable, projectLinks } from '../../db/schema.js'
import type { LinkedProject } from '../../lib/auth-context.js'
import type { DbOrTx, Tx } from '../../lib/db.js'
import type { ServerDeps } from '../../lib/deps.js'
import { ApiError } from '../../lib/errors.js'
import type {
  ChunkSource,
  DedupeCandidate,
  DedupeQuery,
  DedupeResult,
  EmbeddingProvider,
  IndexedItem,
  PreparedChunk,
  PreparedChunks,
  RelatedQuery,
  RelatedResult,
  SearchPort,
  Space,
} from '../../ports.js'
import { inactiveSharedSkill } from '../items/index.js'
import { chunkItem, type TokenCounter } from './chunker.js'
import { toProviderError } from './embed-queue.js'
import { EmbeddingHealth } from './health.js'
import { LocalE5Provider } from './providers/local.js'
import { dimsOfTag, fallbackCount, withTimeout } from './providers/util.js'
import { buildTsQuery, makeSnippet, mergeCapped, normalizeQuery, queryTokens } from './query.js'
import { relatedCandidates } from './related.js'
import {
  DIGEST_ELIGIBLE,
  inList,
  type ProjectModels,
  projectModels,
  sharedProjectModels,
  tagLiteral,
  textArray,
  vectorLiteral,
  vectorType,
} from './sql.js'
import { differentValues } from './values.js'

export const EMBED_TIMEOUT_MS = 20_000
export const BRANCH_LIMIT = 50
export const NOTE_VECTOR_UNAVAILABLE = 'vector search unavailable'
export const NOTE_REEMBEDDING = 'vector search unavailable (re-embedding)'
export const SPACES_ALL: Space[] = [...spaces]
/** Spaces of a linked project that search reaches: its library pages and skills are read by handle only. */
export const LINKED_SEARCH_SPACES: Space[] = ['memories', 'decisions', 'docs']
/**
 * The cosine floor of a linked scope whose model has no measured recall floor (docs/design/project-links.md
 * section 5b): high on purpose, so only a strong match crosses a link.
 */
export const LINKED_FALLBACK_MIN_COS = 0.8
/** `project` value that narrows search to the project's own items (and `_shared`). */
export const PROJECT_OWN = 'own'

// ---- token counters ---------------------------------------------------------------------------------

/** A counter that never needs a loaded model (FTS-only tags, a provider that failed to load). */
export function fallbackCounter(maxInputTokens = 512): TokenCounter {
  return { maxInputTokens, countTokens: fallbackCount }
}

/** The provider's own counter when usable right now (no I/O), else the fallback. */
export function syncCounter(provider: EmbeddingProvider | undefined): TokenCounter {
  if (!provider) return fallbackCounter()
  if (provider instanceof LocalE5Provider && !provider.loaded) return fallbackCounter(provider.maxInputTokens)
  try {
    provider.countTokens('probe')
    return provider
  } catch {
    return fallbackCounter(provider.maxInputTokens)
  }
}

// ---- query vector cache -----------------------------------------------------------------------------

/** LRU of query vectors keyed by (tag, normalised query): 256 entries, 10 minutes. */
export class QueryVectorCache {
  readonly #map = new Map<string, { v: Float32Array; at: number }>()
  constructor(
    private readonly max = 256,
    private readonly ttlMs = 10 * 60_000,
  ) {}

  get(tag: string, q: string): Float32Array | undefined {
    const key = `${tag}\0${q}`
    const hit = this.#map.get(key)
    if (!hit) return undefined
    this.#map.delete(key)
    if (Date.now() - hit.at > this.ttlMs) return undefined
    this.#map.set(key, hit)
    return hit.v
  }

  set(tag: string, q: string, v: Float32Array): void {
    const key = `${tag}\0${q}`
    this.#map.delete(key)
    this.#map.set(key, { v, at: Date.now() })
    while (this.#map.size > this.max) {
      const oldest = this.#map.keys().next().value as string
      this.#map.delete(oldest)
    }
  }
}

// ---- search types -----------------------------------------------------------------------------------

export interface SearchParams {
  projectId: string
  query: string
  spaces?: Space[]
  type?: string | null
  tags?: string[]
  limit: number
  includeShared: boolean
  includeInactive: boolean
  /** Digest tier 4: only digest-eligible items (active, not drafted into an accepted ADR, …). */
  digestEligible?: boolean
  /**
   * Prompt recall: keep only hits whose best vector cosine reaches the floor this returns for the scope's model
   * tag (`null`: keep none). A hit found by full text alone has no cosine and is dropped.
   */
  minCos?: (modelTag: string) => number | null
  /**
   * The linked providers the caller may read (`AuthContext.linked`). Absent or empty: no linked scope. Each is
   * searched under its own embedding model, with a cosine floor, at most a third of `limit` hits in all.
   */
  linked?: LinkedProject[]
  /** Linked scopes return human-provenance items only (the digest; a foreign agent item never enters it). */
  linkedHumanOnly?: boolean
  /** `own`: no linked scope. A linked slug: only that project. Anything else is `not_found`. */
  project?: string
}

export interface SearchHit {
  id: string
  projectId: string
  /** The item lives in `_shared` and the search ran from a regular project (handle gets `S:`). */
  shared: boolean
  /** The item lives in this linked provider project (handle gets `<slug>:`); `null` for an own or shared item. */
  linkedSlug: string | null
  space: Space
  number: number
  adrNumber: number | null
  title: string
  type: string | null
  status: string
  lifecycle: string
  revision: number
  provenance: string
  confidence: string | null
  decidedOn: string | null
  expiresAt: Date | null
  pinned: boolean
  score: number
  /** Best cosine of the item's chunks among the vector branch's candidates; `null` when found by full text only. */
  cos: number | null
  snippet: string
}

export interface SearchResult {
  hits: SearchHit[]
  /** `vector search unavailable` / `vector search unavailable (re-embedding)`, deduplicated. */
  notes: string[]
  /** The linked providers whose rows were searched, for the provider-side request-log row. */
  searched: { projectId: string; slug: string }[]
}

/** The provider id of a model tag (`ollama:model/768` gives `ollama`). */
const providerOfTag = (tag: string) => tag.slice(0, Math.max(0, tag.indexOf(':')))

type HitRow = {
  id: string
  project_id: string
  space: Space
  number: number
  adr_number: number | null
  title: string
  type: string | null
  status: string
  lifecycle: string
  revision: number
  provenance: string
  confidence: string | null
  decided_on: string | null
  expires_at: Date | string | null
  pinned: boolean
  score: number
  cos: number | null
  chunk_text: string
}

/** Text compared for a duplicate's `sameText`: trimmed, whitespace runs as one space, lower-cased. */
const norm = (e: SQL) => sql`lower(regexp_replace(btrim(${e}), '[[:space:]]+', ' ', 'g'))`

// ---- the service --------------------------------------------------------------------------------------

/** The model tag's dims for a pending chunk: the provider's, else the tag's `/<dims>` suffix (section 3.9). */
function dimsFor(tag: string, provider: EmbeddingProvider | undefined): number {
  if (provider) return provider.dims
  const d = dimsOfTag(tag)
  // a tag without a valid `/<dims>` suffix (manual SQL, a very old restore) cannot be embedded anyway
  return d !== null && d >= 1 && d <= 2000 ? d : 1
}

export class SearchService implements SearchPort {
  readonly queryCache = new QueryVectorCache()
  /** The process's `embedding_model_health` store: inline reads and writes, shared with embed-pending. */
  readonly health: EmbeddingHealth

  constructor(
    private readonly deps: ServerDeps,
    opts: { health?: EmbeddingHealth } = {},
  ) {
    this.health = opts.health ?? new EmbeddingHealth(deps.db)
  }

  /** The model row of a tag (the measured recall and dedupe defaults, section 6.2), when the registry has one. */
  modelRow(tag: string): EmbeddingDefaultsRow | undefined {
    return this.deps.ports.embeddings.modelRow?.(tag)
  }

  /**
   * The provider is ready for an inline call: not backing off (embedding-providers.md section 3.5) and `ready()`
   * within the 20 s budget. A failed `ready()` is recorded as the model's last error.
   */
  async #usable(provider: EmbeddingProvider): Promise<boolean> {
    if (await this.health.inBackoff(provider.tag)) return false
    try {
      await withTimeout(provider.ready(), EMBED_TIMEOUT_MS)
      return true
    } catch (err) {
      await this.#failed(provider, 'embedding provider not ready', err)
      return false
    }
  }

  /**
   * One inline embedding request (write path or query) under the 20 s budget, with an abort signal. Success and
   * failure go to the model's health; a failure never changes the backoff or a chunk's attempts (only
   * embed-pending decides those).
   */
  async #inline<T>(
    provider: EmbeddingProvider,
    what: string,
    call: (signal: AbortSignal) => Promise<T>,
  ): Promise<T | null> {
    const started = Date.now()
    try {
      const got = await withTimeout(call(AbortSignal.timeout(EMBED_TIMEOUT_MS)), EMBED_TIMEOUT_MS)
      await this.health.inlineSuccess(provider.tag, Date.now() - started).catch(() => {})
      return got
    } catch (err) {
      await this.#failed(provider, what, err)
      return null
    }
  }

  async #failed(provider: EmbeddingProvider, what: string, err: unknown): Promise<void> {
    const e = toProviderError(err, EMBED_TIMEOUT_MS)
    this.deps.logger.warn({ tag: provider.tag, kind: e.kind, message: e.message }, what)
    await this.health.inlineFailure(provider.tag, e).catch(() => {})
  }

  get #registry() {
    return this.deps.ports.embeddings
  }

  /** Chunk and embed for one model tag (no transaction open). */
  async prepareForTag(tag: string, source: ChunkSource): Promise<PreparedChunk[]> {
    const provider = this.#registry.byTag(tag)
    // ready first, so a local model counts with its own tokenizer; a model backing off is not called at all
    const usable = provider ? await this.#usable(provider) : false
    const texts = chunkItem(source, usable && provider ? provider : syncCounter(provider))
    let vectors: (Float32Array | null)[] = texts.map(() => null)
    if (usable && provider && texts.length > 0) {
      const got = await this.#inline(provider, 'embedding failed; chunks stored as pending', (signal) =>
        provider.embedPassages(texts, { signal }),
      )
      if (got && got.length === texts.length) vectors = got
    }
    const dims = dimsFor(tag, provider)
    return texts.map((text, ordinal) => ({
      model: tag,
      dims,
      ordinal,
      text,
      embedding: vectors[ordinal] ?? null,
    }))
  }

  async prepareChunks(source: ChunkSource): Promise<PreparedChunks> {
    const p = await projectModels(this.deps.db, source.projectId)
    const models = p ? [...new Set([p.model, ...(p.target ? [p.target] : [])])] : []
    const out: PreparedChunk[] = []
    for (const tag of models) out.push(...(await this.prepareForTag(tag, source)))
    return { source, models, chunks: out, pending: out.some((c) => c.embedding === null) }
  }

  async indexItemChunks(
    tx: Tx,
    item: IndexedItem,
    prepared: PreparedChunks,
  ): Promise<{ embeddingPending: boolean }> {
    // serialises against the re-embed cut-over, which takes FOR UPDATE on the same row
    const locked = await tx.execute<{ embedding_model: string; embedding_target: string | null }>(
      sql`SELECT embedding_model, embedding_target FROM projects WHERE id = ${item.projectId} FOR SHARE`,
    )
    const row = locked.rows[0]
    if (!row) throw new Error(`indexItemChunks: no project ${item.projectId}`)
    const models = [
      ...new Set([row.embedding_model, ...(row.embedding_target ? [row.embedding_target] : [])]),
    ]

    // every chunk of the item goes: models of the locked set are rebuilt below, any other model's are leftovers
    await tx.delete(chunksTable).where(eq(chunksTable.itemId, item.id))

    let pending = false
    for (const tag of models) {
      let rows = prepared.chunks.filter((c) => c.model === tag)
      if (rows.length === 0) {
        // the model set changed after prepareChunks (or nothing was prepared): NULL-embedding chunks now
        const provider = this.#registry.byTag(tag)
        const texts = chunkItem(prepared.source, syncCounter(provider))
        const dims = dimsFor(tag, provider)
        rows = texts.map((text, ordinal) => ({ model: tag, dims, ordinal, text, embedding: null }))
      }
      if (rows.some((r) => r.embedding === null)) pending = true
      await tx.insert(chunksTable).values(
        rows.map((r) => ({
          itemId: item.id,
          projectId: item.projectId,
          space: item.space,
          ordinal: r.ordinal,
          itemRevision: item.revision,
          text: r.text,
          model: r.model,
          dims: r.dims,
          embedding: r.embedding ? Array.from(r.embedding) : null,
        })),
      )
    }
    return { embeddingPending: pending }
  }

  async dedupeCandidates(db: DbOrTx, q: DedupeQuery): Promise<DedupeResult> {
    const p = await projectModels(db, q.projectId)
    if (!p) return { candidates: [], skipped: true }
    const provider = this.#registry.byTag(p.model)
    if (!provider) return { candidates: [], skipped: true } // FTS-only until the re-embed cuts over (I36)
    const probe = q.prepared.chunks.find(
      (c) => c.model === p.model && c.ordinal === 0 && c.embedding !== null,
    )
    if (!probe?.embedding) return { candidates: [], skipped: true }
    const vt = vectorType(provider.dims)
    const tag = tagLiteral(p.model)
    const v = vectorLiteral(probe.embedding)
    const src = q.prepared.source
    const rows = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL hnsw.ef_search = 100`)
      await tx.execute(sql`SET LOCAL hnsw.iterative_scan = relaxed_order`)
      const res = await tx.execute<{
        id: string
        number: number
        adr_number: number | null
        space: Space
        title: string
        type: string | null
        revision: number
        lifecycle: string
        cos: number
        text: string
        same_text: boolean
      }>(sql`
        SELECT i.id, i.number, i.adr_number, i.space, i.title, i.type, i.revision, i.lifecycle,
               (1 - (c.embedding::${vt} <=> ${v}::${vt}))::float8 AS cos, c.text,
               (${norm(sql`i.title`)} = ${norm(sql`${src.title}::text`)}
                AND ${norm(sql`coalesce(i.body, '')`)} = ${norm(sql`${src.body}::text`)}) AS same_text
        FROM chunks c JOIN items i ON i.id = c.item_id
        WHERE c.project_id = ${q.projectId} AND c.space = ${q.space} AND c.model = ${tag} AND c.ordinal = 0
          AND c.embedding IS NOT NULL
          AND i.lifecycle <> 'archived' AND i.status NOT IN ('superseded','deprecated')
          AND (i.expires_at IS NULL OR i.expires_at > now())
          AND (${q.type}::text IS NULL OR i.type IS DISTINCT FROM 'observation' OR ${q.type}::text = 'observation')
          AND i.id IS DISTINCT FROM ${q.excludeItemId ?? null}::uuid
        ORDER BY c.embedding::${vt} <=> ${v}::${vt}
        LIMIT 5`)
      return res.rows
    })
    const candidates: DedupeCandidate[] = rows.map((r) => ({
      id: r.id,
      number: r.number,
      adrNumber: r.adr_number,
      space: r.space,
      title: r.title,
      type: r.type,
      revision: r.revision,
      lifecycle: r.lifecycle,
      cos: Number(r.cos),
      sameText: r.same_text,
      values: differentValues(probe.text, r.text),
    }))
    return { candidates, skipped: false }
  }

  relatedCandidates(db: DbOrTx, q: RelatedQuery): Promise<RelatedResult> {
    return relatedCandidates(this.#registry, db, q, {
      // a foreign candidate obeys the foreign floor of the search (project-links.md section 5b)
      foreignMinCos: (tag) => recallMinCos(tag, this.modelRow(tag)) ?? LINKED_FALLBACK_MIN_COS,
    })
  }

  /** The query vector for a tag (LRU cached), or null when the provider fails. */
  async #queryVector(provider: EmbeddingProvider, q: string): Promise<Float32Array | null> {
    const hit = this.queryCache.get(provider.tag, q)
    if (hit) return hit
    if (!(await this.#usable(provider))) return null
    const v = await this.#inline(provider, 'query embedding failed', (signal) =>
      provider.embedQuery(q, { signal }),
    )
    if (v) this.queryCache.set(provider.tag, q, v)
    return v
  }

  async #searchScope(
    scope: ProjectModels,
    sharedFromProject: boolean,
    tsq: string,
    normQuery: string,
    p: SearchParams,
    notes: Set<string>,
    /** A further condition on the item row `i` (the shared scope: skills not active in the project). */
    extraFilter?: SQL,
    /** Keywords only: the query text is not embedded (a linked scope behind an unacknowledged egress). */
    noVector = false,
    /** The provider the egress decision was taken with (linked scope): the model is not looked up a second time. */
    decided?: { provider: EmbeddingProvider | undefined },
  ): Promise<SearchHit[]> {
    const provider = decided ? decided.provider : this.#registry.byTag(scope.model)
    let vector: Float32Array | null = null
    if (noVector) {
      // nothing is embedded and no text leaves the server
    } else if (!provider) notes.add(NOTE_REEMBEDDING)
    else {
      vector = await this.#queryVector(provider, normQuery)
      if (!vector) notes.add(NOTE_VECTOR_UNAVAILABLE)
    }
    if (tsq === '' && !vector) return []

    const tag = tagLiteral(scope.model)
    const spaces = p.spaces && p.spaces.length > 0 ? p.spaces : SPACES_ALL
    const filtered = !!p.type || (p.tags?.length ?? 0) > 0 || !!p.digestEligible
    const branch = filtered ? Math.max(BRANCH_LIMIT, p.limit * 3) : BRANCH_LIMIT
    const emptyBranch = sql`SELECT NULL::uuid AS item_id, NULL::bigint AS chunk_id, NULL::bigint AS r WHERE false`
    const emptyVec = sql`SELECT NULL::uuid AS item_id, NULL::bigint AS chunk_id, NULL::bigint AS r, NULL::float8 AS dist WHERE false`

    const fts =
      tsq === ''
        ? emptyBranch
        : sql`SELECT item_id, chunk_id, row_number() OVER (ORDER BY rank DESC, chunk_id) AS r
              FROM (SELECT c.item_id, c.id AS chunk_id, ts_rank_cd(c.tsv, q, 32) AS rank
                    FROM chunks c, to_tsquery('simple', ${tsq}) q
                    WHERE c.project_id = ${scope.id} AND c.model = ${tag} AND c.space IN ${inList(spaces)}
                      AND c.tsv @@ q
                    ORDER BY rank DESC, c.id LIMIT ${branch}) s`
    let vec = emptyVec
    if (vector && provider) {
      const vt = vectorType(provider.dims)
      const v = vectorLiteral(vector)
      vec = sql`SELECT item_id, chunk_id, row_number() OVER (ORDER BY dist, chunk_id) AS r, dist
                FROM (SELECT c.item_id, c.id AS chunk_id, c.embedding::${vt} <=> ${v}::${vt} AS dist
                      FROM chunks c
                      WHERE c.project_id = ${scope.id} AND c.model = ${tag} AND c.space IN ${inList(spaces)}
                        AND c.embedding IS NOT NULL
                      ORDER BY c.embedding::${vt} <=> ${v}::${vt} LIMIT ${branch}) s`
    }
    const filters = [
      sql`(i.expires_at IS NULL OR i.expires_at > now())`,
      p.includeInactive
        ? sql`true`
        : sql`(i.lifecycle <> 'archived' AND i.status NOT IN ('superseded','deprecated'))`,
    ]
    if (p.type) filters.push(sql`i.type = ${p.type}`)
    if (p.tags && p.tags.length > 0) filters.push(sql`i.tags @> ${textArray(p.tags)}`)
    if (p.digestEligible) filters.push(DIGEST_ELIGIBLE)
    if (extraFilter) filters.push(extraFilter)

    const rows = await this.deps.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL hnsw.ef_search = 100`)
      await tx.execute(sql`SET LOCAL hnsw.iterative_scan = relaxed_order`)
      const res = await tx.execute<HitRow>(sql`
        WITH fts AS (${fts}), vec AS (${vec}),
        fused AS (
          SELECT COALESCE(f.item_id, v.item_id) AS item_id, COALESCE(f.chunk_id, v.chunk_id) AS chunk_id,
                 COALESCE(1.0 / (60 + f.r), 0) + COALESCE(1.0 / (60 + v.r), 0) AS score,
                 (1 - v.dist)::float8 AS cos
          FROM fts f FULL OUTER JOIN vec v ON f.chunk_id = v.chunk_id
        ), best AS (
          SELECT DISTINCT ON (item_id) item_id, chunk_id, score, max(cos) OVER (PARTITION BY item_id) AS cos
          FROM fused ORDER BY item_id, score DESC, chunk_id
        )
        SELECT i.id, i.project_id, i.space, i.number, i.adr_number, i.title, i.type, i.status, i.lifecycle,
               i.revision, i.provenance, i.confidence, i.decided_on::text AS decided_on, i.expires_at, i.pinned,
               b.score::float8 AS score, b.cos::float8 AS cos, ch.text AS chunk_text
        FROM best b JOIN items i ON i.id = b.item_id JOIN chunks ch ON ch.id = b.chunk_id
        WHERE ${sql.join(filters, sql` AND `)}
        ORDER BY b.score DESC, i.id
        LIMIT ${p.limit}`)
      return res.rows
    })
    const tokens = queryTokens(normQuery)
    const floor = p.minCos ? p.minCos(scope.model) : undefined
    const kept =
      floor === undefined
        ? rows
        : rows.filter((r) => floor !== null && r.cos !== null && Number(r.cos) >= floor)
    return kept.map((r) => ({
      id: r.id,
      projectId: r.project_id,
      shared: sharedFromProject,
      linkedSlug: null,
      space: r.space,
      number: r.number,
      adrNumber: r.adr_number,
      title: r.title,
      type: r.type,
      status: r.status,
      lifecycle: r.lifecycle,
      revision: r.revision,
      provenance: r.provenance,
      confidence: r.confidence,
      decidedOn: r.decided_on,
      expiresAt: r.expires_at === null ? null : new Date(r.expires_at),
      pinned: r.pinned,
      score: Number(r.score),
      cos: r.cos === null ? null : Number(r.cos),
      snippet: makeSnippet(r.chunk_text, tokens),
    }))
  }

  /** `SELECT spoor_unaccent($1)` then the sanitised tsquery text (empty = no FTS branch). */
  async tsQueryFor(normQuery: string): Promise<string> {
    if (normQuery === '') return ''
    const res = await this.deps.db.execute<{ u: string | null }>(
      sql`SELECT spoor_unaccent(${normQuery}) AS u`,
    )
    return buildTsQuery(res.rows[0]?.u ?? '')
  }

  /**
   * The linked scopes to search, each with how: under its model with a floor (`vector`), or by keywords only
   * (`keyword`: the provider's embedding provider differs and the link carries no egress acknowledgement, so the
   * query text must not be sent to it; only reached with an explicit `project`). Notes say what was left out.
   */
  async #linkedScopes(
    own: ProjectModels,
    p: SearchParams,
    target: LinkedProject | undefined,
    notes: Set<string>,
  ): Promise<
    {
      link: LinkedProject
      scope: ProjectModels
      keywordOnly: boolean
      provider: EmbeddingProvider | undefined
    }[]
  > {
    const candidates = target ? [target] : (p.linked ?? [])
    if (candidates.length === 0) return []
    // the link is read again here: a revoked link stops working within the request, and the ack is the link's
    const rows = await this.deps.db
      .select({
        providerId: projectLinks.providerId,
        ack: projectLinks.embeddingEgressAck,
        ackProvider: projectLinks.embeddingEgressProvider,
      })
      .from(projectLinks)
      .where(
        and(
          eq(projectLinks.consumerId, p.projectId),
          eq(projectLinks.status, 'active'),
          inArray(
            projectLinks.providerId,
            candidates.map((l) => l.projectId),
          ),
        ),
      )
    const acked = new Map(rows.map((r) => [r.providerId, r]))
    const out: {
      link: LinkedProject
      scope: ProjectModels
      keywordOnly: boolean
      provider: EmbeddingProvider | undefined
    }[] = []
    for (const link of candidates) {
      const row = acked.get(link.projectId)
      if (row === undefined) continue
      const scope = await projectModels(this.deps.db, link.projectId)
      if (scope?.kind !== 'project') continue
      // the decision is taken here, once: the provider found now is the one that embeds the query (or none does)
      const provider = this.#registry.byTag(scope.model)
      // the query would be embedded by the provider's model: remote and a different provider is egress (defect 2)
      const egress = providerOfTag(scope.model) !== providerOfTag(own.model) && provider?.remote === true
      // an acknowledgement counts for the provider it was given for only
      const ack = row.ack && row.ackProvider !== null && row.ackProvider === providerOfTag(scope.model)
      if (egress && !ack) {
        notes.add(
          target
            ? `linked project ${link.slug} is excluded from vector search: its embedding provider (${providerOfTag(scope.model)}) differs from this project's (${providerOfTag(own.model)}) and the link has no embedding egress acknowledgement, so the query text is not sent to it (keyword matching only)`
            : `linked project ${link.slug} is left out of search: its embedding provider (${providerOfTag(scope.model)}) differs from this project's (${providerOfTag(own.model)}) and the link has no embedding egress acknowledgement; search it with project="${link.slug}" for keyword matching`,
        )
        if (!target) continue
      }
      out.push({ link, scope, keywordOnly: egress && !ack, provider })
    }
    return out
  }

  /**
   * Hybrid search over the project, `_shared` when asked and the linked providers (section 4;
   * project-links.md section 5b). Never bumps `last_used_at`, in any project.
   */
  async search(p: SearchParams): Promise<SearchResult> {
    const notes = new Set<string>()
    const wanted = p.project
    let target: LinkedProject | undefined
    if (wanted !== undefined && wanted !== PROJECT_OWN) {
      target = (p.linked ?? []).find((l) => l.slug === wanted)
      // a slug that is not linked, a revoked link and a provider the user is not a member of read the same
      if (!target) {
        const own = await projectModels(this.deps.db, p.projectId)
        if (!own || own.slug !== wanted) {
          throw new ApiError('not_found', {
            message: `No linked project ${JSON.stringify(wanted.slice(0, 64))} readable from this project; use project="own" or a linked project's slug.`,
          })
        }
      }
    }
    const normQuery = normalizeQuery(p.query)
    const project = await projectModels(this.deps.db, p.projectId)
    if (!project || normQuery === '') return { hits: [], notes: [], searched: [] }
    const tsq = await this.tsQueryFor(normQuery)
    let own: SearchHit[] = []
    let shared: SearchHit[] = []
    if (!target) {
      own = await this.#searchScope(project, false, tsq, normQuery, p, notes)
      if (p.includeShared && project.kind !== 'shared') {
        const s = await sharedProjectModels(this.deps.db)
        // a shared skill that is not active in this project (optional and not switched on, or replaced by an
        // own skill of the same name: ADR-0044) is left out, unless inactive items are asked for
        const activeOnly = p.includeInactive ? undefined : sql`NOT ${inactiveSharedSkill(project.id)}`
        if (s) shared = await this.#searchScope(s, true, tsq, normQuery, p, notes, activeOnly)
      }
    }
    const foreign: SearchHit[] = []
    const searched: SearchResult['searched'] = []
    const wantedSpaces = (p.spaces && p.spaces.length > 0 ? p.spaces : SPACES_ALL).filter((sp) =>
      LINKED_SEARCH_SPACES.includes(sp),
    )
    if (project.kind !== 'shared' && wanted !== PROJECT_OWN && wanted !== project.slug) {
      if (target && wantedSpaces.length === 0) {
        notes.add(
          'library pages and skills of a linked project are read by handle only; search does not list them',
        )
      } else if (wantedSpaces.length > 0) {
        for (const { link, scope, keywordOnly, provider } of await this.#linkedScopes(
          project,
          p,
          target,
          notes,
        )) {
          // a hit counts only above the model's floor: a weak foreign hit must not ride rank fusion upward
          const floor = (tag: string) => recallMinCos(tag, this.modelRow(tag)) ?? LINKED_FALLBACK_MIN_COS
          const sp = { ...p, spaces: wantedSpaces, minCos: keywordOnly ? undefined : floor }
          const hits = await this.#searchScope(
            scope,
            false,
            tsq,
            normQuery,
            sp,
            notes,
            p.linkedHumanOnly ? sql`i.provenance = 'human'` : undefined,
            keywordOnly,
            { provider },
          )
          searched.push({ projectId: link.projectId, slug: link.slug })
          foreign.push(...hits.map((h) => ({ ...h, linkedSlug: link.slug })))
        }
      }
    }
    // at most floor(limit / 3) foreign hits in the returned list (none below a limit of 3, however few own hits there
    // are); an explicit `project` is the caller's own choice of scope and is not capped
    const cap = target ? p.limit : Math.floor(p.limit / 3)
    return { hits: mergeCapped(own, shared, foreign, p.limit, cap), notes: [...notes], searched }
  }
}

/** Re-export for callers that only need the check: is a candidate a duplicate at this threshold? */
export function firstDuplicate(result: DedupeResult, threshold: number): DedupeCandidate | undefined {
  return result.candidates.find((c) => c.cos >= threshold && c.values === null)
}

/** Items lacking chunks for the active model at their current revision (consistency sweep). */
export async function itemsMissingActiveChunks(db: DbOrTx, limit: number, projectId?: string) {
  const res = await db.execute<{ id: string; project_id: string; space: Space; revision: number }>(sql`
    SELECT i.id, i.project_id, i.space, i.revision
    FROM items i JOIN projects p ON p.id = i.project_id
    WHERE ${projectId ? sql`i.project_id = ${projectId}` : sql`true`}
      AND NOT EXISTS (SELECT 1 FROM chunks c WHERE c.item_id = i.id AND c.model = p.embedding_model
                        AND c.item_revision = i.revision)
    ORDER BY i.id LIMIT ${limit}`)
  return res.rows
}
