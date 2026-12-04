/**
 * Cross-module interfaces. Modules code against these, never against each other's internals, so each can
 * be built and tested alone: the item service calls SearchPort without knowing the chunker, the search
 * module calls EmbeddingProvider without knowing ONNX, everything that wants a job run calls JobsPort.
 *
 * The real implementations live in their modules (embeddings, search, jobs) and are bound in src/runtime.ts.
 * `NoopSearchPort` at the bottom is the placeholder runtime.ts starts with; the in-memory fakes for tests
 * (`FakeEmbeddingProvider`, `StaticEmbeddingRegistry`, `MemoryJobsPort`, `stubPorts`) live in test/ports.ts
 * and never ship. Design: docs/design/search-and-digest.md sections 1 to 5, cleanup-and-jobs.md.
 */
import type { EmbeddingDefaultsRow } from '@spoor/shared'
import type { SPACES } from './db/schema.js'
import type { DbOrTx, Tx } from './lib/db.js'

export type Space = (typeof SPACES)[number]

// ---- embeddings (search-and-digest.md section 2) ------------------------------------------------------

export type ProviderKind =
  | 'local'
  | 'openai'
  | 'voyage'
  | 'ollama'
  | 'cloudflare'
  | 'gemini'
  | 'openai_compatible'

/** Where chunk text goes: in process, a server the operator runs, or a vendor's cloud (for UI warnings). */
export type ProviderHostClass = 'builtin' | 'self_hosted' | 'vendor'

export interface EmbedOptions {
  /** Aborts the provider's requests (the job's signal joined with the per-request timeout). */
  signal?: AbortSignal
}

/**
 * One embedding model on one provider (docs/design/embedding-providers.md section 4.1). Failures are
 * `ProviderError`s (providers/errors.ts) with a sanitised message.
 */
export interface EmbeddingProvider {
  /** The provider id (`local`, `ollama`, `lmstudio`): the tag prefix and `settings.embedding.provider`. */
  readonly name: string
  readonly kind: ProviderKind
  /** Chunk text leaves the process (every kind but `local`). */
  readonly remote: boolean
  readonly hostClass: ProviderHostClass
  /** e.g. 'Xenova/multilingual-e5-small' */
  readonly model: string
  /** dtype for local ('q8'), '' for remote */
  readonly variant: string
  readonly dims: number
  /** `${name}:${model}${variant ? '@' + variant : ''}/${dims}`; stored in `chunks.model`. */
  readonly tag: string
  /** 512 for e5; the chunker keeps every chunk at most `maxInputTokens - 16`. */
  readonly maxInputTokens: number
  /** Job batch sizes (section 3.5): the tuner starts at `initial` and never asks for more than `max`. */
  readonly batch: { readonly initial: number; readonly max: number }
  /**
   * The first request after an idle period (the model may need loading) gets
   * `max(timeoutMs(n), coldTimeoutMs)`.
   */
  readonly coldTimeoutMs: number
  /** The test embed of a new or changed model (section 6.3). */
  readonly testTimeoutMs: number
  /** The per-request timeout for `inputs` texts. */
  timeoutMs(inputs: number): number
  /** Load the model / check the key; the readiness gate of /healthz for the default provider. */
  ready(): Promise<void>
  /** Chunker only. */
  countTokens(text: string): number
  /** L2-normalised. The provider adds any model-specific prefix (`query: `) itself. */
  embedQuery(text: string, opts?: EmbedOptions): Promise<Float32Array>
  /**
   * L2-normalised, same order as the input. The provider adds `passage: ` itself. At most `batch.max` texts
   * are one request.
   */
  embedPassages(texts: string[], opts?: EmbedOptions): Promise<Float32Array[]>
}

/**
 * The enabled models (embedding-providers.md section 4.1). Projects name theirs in `settings.embedding`
 * (`provider`, and `model` when pinned); `forSettings` resolves that.
 */
export interface EmbeddingRegistry {
  /**
   * The id of the config this registry was built from, replaced on every config change; compare with `!==`
   * (section 6.5, ADR-0069). A registry built from env alone has one fixed id for its lifetime.
   */
  readonly generation: string
  /** The instance default model (new projects, `_shared`). May be unusable (pending), never silently replaced. */
  readonly defaultProvider: EmbeddingProvider
  /** The provider's default model (`settings.embedding.provider` without `model`). */
  byName(providerId: string): EmbeddingProvider | undefined
  /** `undefined` for a tag no enabled model serves (an old model after a cut-over, a restore: FTS-only). */
  byTag(tag: string): EmbeddingProvider | undefined
  /** Every enabled model, usable or not. */
  list(): EmbeddingProvider[]
  /**
   * The model a project's stored settings name (section 10.3): the pinned `model` when it is an enabled model of
   * `provider`, else, without `model`, the provider's default model. `undefined` when it is not enabled.
   */
  forSettings(stored: unknown): EmbeddingProvider | undefined
  /**
   * The model row of a tag, for the measured dedupe and recall defaults (`defaultsKey`, section 6.2): kind,
   * family, width and prompts decide. Registries without rows (env-only, tests) leave it out; the tag alone then
   * decides, as in 0.9.1.
   */
  modelRow?(tag: string): EmbeddingDefaultsRow | undefined
}

// ---- search (search-and-digest.md sections 1, 3, 5) ---------------------------------------------------

/** The text an item is chunked from: title, tags line, body (frontmatter is never embedded). */
export interface ChunkSource {
  projectId: string
  space: Space
  title: string
  tags: string[]
  body: string
}

export interface PreparedChunk {
  model: string
  dims: number
  ordinal: number
  text: string
  /** `null` = embedding pending (provider failed or timed out); the embed-pending job fills it in. */
  embedding: Float32Array | null
}

/**
 * Chunks built and embedded BEFORE the write transaction (embedding takes time; the transaction must not
 * wait on it). `models` is the model set read when preparing; `indexItemChunks` re-reads it under
 * `FOR SHARE` and stores NULL-embedding chunks for any model missing here.
 */
export interface PreparedChunks {
  source: ChunkSource
  models: string[]
  chunks: PreparedChunk[]
  /** true when any chunk has no embedding. */
  pending: boolean
}

export interface DedupeQuery {
  projectId: string
  space: Space
  /** Candidate memory type; non-observations never match observations. `null` outside memories. */
  type: string | null
  /** The `supersedes` target, never reported as a duplicate. */
  excludeItemId?: string | null
  /** Chunk 0 of `prepared` is the probe vector. */
  prepared: PreparedChunks
}

export interface DedupeCandidate {
  id: string
  number: number
  adrNumber: number | null
  space: Space
  title: string
  type: string | null
  revision: number
  lifecycle: string
  cos: number
  /** Same title and body as the probe, ignoring case and runs of whitespace: the only refused duplicate. */
  sameText: boolean
  /** Values (numbers, identifiers, ...) each chunk 0 states and the other lacks; non-null = a different claim. */
  values: { new: string[]; existing: string[] } | null
}

export interface DedupeResult {
  /**
   * Best first, at most 5; a hit is the first with `cos >= threshold` and `values === null` (the caller applies
   * the setting).
   */
  candidates: DedupeCandidate[]
  /** true when no probe vector exists (embedding pending, FTS-only project): `note: duplicate check skipped`. */
  skipped: boolean
}

/** Related-item candidates (ADR-0022): nearest unlinked items by best-chunk cosine, nothing stored. */
export interface RelatedQuery {
  /** The probe item's project: its active model, its items, and `_shared` when `includeShared`. */
  projectId: string
  /** The probe item: never a candidate, nor any item joined to it by an edge in either direction. */
  itemId: string
  /** Probe vectors (e.g. just prepared by a write); omitted = the item's stored chunks of the active model. */
  chunks?: PreparedChunk[]
  /** Add `_shared` items when `_shared`'s active model equals the project's (ignored for `_shared` itself). */
  includeShared: boolean
  /** Further items never suggested (e.g. linked in the same call). */
  excludeIds?: string[]
  /** Floor (inclusive) on the best-chunk cosine. */
  minCos: number
  limit: number
  /**
   * Linked providers the caller reads (0.11): their memories, decisions and docs are candidates too when the provider's
   * active model tag equals the probe project's. The caller has checked the links; foreign candidates obey the foreign
   * floor (`foreignMinCos` of `relatedCandidates`'s options), never below `minCos`. Ignored for `_shared` and with `scanPeerId`.
   */
  linkedProjectIds?: string[]
  /**
   * Foreign candidates (of `linkedProjectIds`) must be human-reviewed (`provenance = 'human'`): set for an agent caller,
   * since unreviewed items of a linked project are found by explicit search only (0.11, owner decision).
   */
  linkedHumanOnly?: boolean
  /**
   * The `link-scan` job (0.11): candidates are the items of this one project only (the peer of an active link on the
   * same model), at `minCos` and above, below `maxCos` when given. Neither `_shared` nor the probe project's own items.
   */
  scanPeerId?: string
  /** Exclusive upper bound on the cosine (the scan keeps below the duplicate band). */
  maxCos?: number
}

export interface RelatedCandidate {
  id: string
  cos: number
}

export interface RelatedResult {
  /** Best first (cos desc, then updated_at desc), at most `limit`. */
  candidates: RelatedCandidate[]
  /** true when no probe vector exists (embedding pending, unknown model dims). */
  pending: boolean
}

export interface IndexedItem {
  id: string
  projectId: string
  space: Space
  revision: number
}

export interface SearchPort {
  /** Chunk + embed outside any transaction (20 s timeout per design; failure gives NULL embeddings). */
  prepareChunks(source: ChunkSource): Promise<PreparedChunks>
  /** Near-duplicate candidates within (project, space), search-and-digest.md section 5. */
  dedupeCandidates(db: DbOrTx, query: DedupeQuery): Promise<DedupeResult>
  /**
   * Inside the item write transaction: lock the project's model set `FOR SHARE`, replace the item's chunks
   * for the active (and target) model at `item.revision`. Returns whether any embedding is pending.
   */
  indexItemChunks(tx: Tx, item: IndexedItem, prepared: PreparedChunks): Promise<{ embeddingPending: boolean }>
  /** Related unlinked items by embedding similarity (ADR-0022), for `GET …/related` and the MCP replies. */
  relatedCandidates(db: DbOrTx, query: RelatedQuery): Promise<RelatedResult>
}

// ---- jobs (cleanup-and-jobs.md section 4) ---------------------------------------------------------------

export const JOB_NAMES = [
  'cleanup',
  'embed-pending',
  'reembed',
  'purge-ephemeral',
  'resource-sample',
  'backup',
  'exports',
  'embedding-probe',
  'ollama-pull',
  'link-scan',
  'link-judge',
] as const
export type JobName = (typeof JOB_NAMES)[number]

export interface JobsPort {
  /**
   * Ask for a run soon (e.g. `reembed` after a provider change, `embed-pending` after a write with NULL
   * embeddings). A nudge, not a queue: the job still takes its DB lease, and a no-op when jobs are off.
   */
  enqueue(name: JobName, opts?: { projectId?: string }): void
}

/** `job_runs.stats`: small counters, never secrets or item text. */
export type JobStats = Record<string, unknown>

/**
 * What a long-running job function needs from the scheduler, the ONE context shape both modules use (the
 * jobs module's `JobContext` extends it; the search module's job functions take it directly, review C7).
 * Contract: check `signal` between batches and stop when aborted; stop starting batches after `deadline`;
 * call `renewLease()` after each batch (it throws `LeaseLostError` when another holder took the lease).
 */
export interface BatchContext {
  /** Aborted at shutdown or when the lease is lost. */
  readonly signal: AbortSignal
  /** Wall-clock budget end (ms since epoch); `Infinity` when the job has none. */
  readonly deadline: number
  renewLease(): Promise<void>
}

export class LeaseLostError extends Error {
  constructor(name: string) {
    super(`lease of job ${name} was lost`)
    this.name = 'LeaseLostError'
  }
}

/** A handler failure that still carries the stats gathered so far (an abort, a lost lease, a failing project). */
export class JobError extends Error {
  constructor(
    message: string,
    readonly stats: JobStats,
  ) {
    super(message)
    this.name = 'JobError'
  }
}

/**
 * The search module's background work as the scheduler runs it (search-and-digest.md section 3). Every write
 * is idempotent (`AND embedding IS NULL`, re-checked cut-over), so a re-run after a crash is safe. A stop by
 * deadline returns the stats; an abort or a lost lease throws `JobError` with them.
 */
export interface SearchJobs {
  /** Fill `chunks.embedding IS NULL`, 64 per batch. Stats: `{embedded, ...}`. */
  embedPending(ctx: BatchContext): Promise<JobStats>
  /** Re-embed projects with an `embedding_target` and cut over. */
  reembed(ctx: BatchContext): Promise<JobStats>
  /** Re-chunk items missing chunks for the active model at their revision (at most 200 per run). */
  chunkSweep(ctx: BatchContext): Promise<{ rechunked: number }>
}

// ---- update check (operations.md "Update check") -------------------------------------------------------

/** The newest published Spoor release, as the update check last read it. */
export interface UpdateInfo {
  /** `x.y.z`, never a pre-release. */
  latest: string
  /** `latest` is newer than this server's version. */
  available: boolean
  /** Its release notes, always on https://github.com/SPECTADO/. */
  url: string
}

export interface UpdatePort {
  /** `false` when `SPOOR_UPDATE_CHECK=off`: `current()` is always null and nothing is fetched. */
  readonly enabled: boolean
  /**
   * The cached result, never waiting on the network: a stale or empty cache starts one background refresh.
   * null while off, before the first answer, and after a failed fetch.
   */
  current(): UpdateInfo | null
}

// ---- one-click update (operations.md section 7) --------------------------------------------------------

/** `run` of the updater's `GET /v1/status`: the one update run it knows, open or finished. */
export interface UpdaterRun {
  update_id: string
  from: string
  to: string
  /** `pulling`, `pulled`, `launching`, `stopping`, `starting`, `waiting`, then an outcome. */
  phase: string
  error_code?: string
  warnings?: string[]
  started_at: string
  deadline_at?: string
  finished_at?: string
}

export interface UpdaterStatus {
  updater_version: string
  run: UpdaterRun | null
}

/** Why a call to the updater failed. `refused` carries the updater's reason (a fixed code of its own). */
export type UpdaterErrorKind = 'unreachable' | 'outdated' | 'refused' | 'failed'

export class UpdaterError extends Error {
  constructor(
    readonly kind: UpdaterErrorKind,
    /** `refused`: the updater's reason; `failed`: its error code or `http_<status>`. */
    readonly reason: string | null = null,
  ) {
    super(reason ? `updater ${kind}: ${reason}` : `updater ${kind}`)
    this.name = 'UpdaterError'
  }
}

/**
 * The optional `updater` compose service, which alone holds the Docker socket. Every call throws
 * `UpdaterError`: `unreachable` (no answer in time), `outdated` (a protocol this server does not speak),
 * `refused` (its own checks said no) or `failed` (any other answer).
 */
export interface UpdaterPort {
  /** `false` without `SPOOR_UPDATER_SECRET`: the feature is off and no call is made. */
  readonly enabled: boolean
  status(): Promise<UpdaterStatus>
  /** Every check of the updater, without side effects. */
  preflight(version: string): Promise<{ ok: true } | { ok: false; reason: string }>
  /** Start pulling `version` as run `updateId`; the run is then read with `status()`. */
  pull(version: string, updateId: string): Promise<UpdaterRun>
  /** Replace the container with the pulled image. */
  apply(updateId: string): Promise<UpdaterRun>
}

export interface Ports {
  embeddings: EmbeddingRegistry
  search: SearchPort
  jobs: JobsPort
  updates: UpdatePort
  updater: UpdaterPort
}

// ---- placeholder ----------------------------------------------------------------------------------------

/** The update check switched off: the placeholder for tests and for `SPOOR_UPDATE_CHECK=off`. */
export const NO_UPDATES: UpdatePort = { enabled: false, current: () => null }

const noUpdater = () => Promise.reject(new UpdaterError('unreachable'))
/** No updater configured (`SPOOR_UPDATER_SECRET` unset): the placeholder for tests too. */
export const NO_UPDATER: UpdaterPort = {
  enabled: false,
  status: noUpdater,
  preflight: noUpdater,
  pull: noUpdater,
  apply: noUpdater,
}

/** No chunks, no dedupe: the SearchPort before the search module is bound (src/runtime.ts) and in tests. */
export class NoopSearchPort implements SearchPort {
  readonly indexed: IndexedItem[] = []

  async prepareChunks(source: ChunkSource): Promise<PreparedChunks> {
    return { source, models: [], chunks: [], pending: false }
  }

  async dedupeCandidates(): Promise<DedupeResult> {
    return { candidates: [], skipped: true }
  }

  async indexItemChunks(_tx: Tx, item: IndexedItem): Promise<{ embeddingPending: boolean }> {
    this.indexed.push(item)
    return { embeddingPending: false }
  }

  async relatedCandidates(): Promise<RelatedResult> {
    return { candidates: [], pending: true }
  }
}
