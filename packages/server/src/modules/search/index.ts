/**
 * Search module: chunker, embedding providers (local ONNX e5-small q8, OpenAI, Voyage, Ollama) and their registry,
 * the SearchPort implementation (prepare/index chunks, near-duplicate candidates), hybrid FTS + vector search
 * with RRF, the `spoor_context` digest, the anchor matcher, and the embed-pending / re-embed job functions.
 * Design: docs/design/search-and-digest.md (all sections), api.md 4.1, 6, 7.1.
 *
 * Wiring (src/runtime.ts, app.ts):
 *   const embeddings = new DynamicEmbeddingRegistry({ db, config, secrets, logger })   // Ports.embeddings
 *   startup: await seedEmbeddingConfig(db, embeddings.env, logger); await embeddings.reload(); embeddings.start()
 *   const search = createSearchModule({ ...deps, ports: { ...ports, embeddings } })
 *   ports.search = search.search                                   // SearchPort
 *   api.route('/', search.routes); bearerApi.route('/', search.bearerRoutes)
 *   jobs: search.jobs.embedPending(ctx), search.jobs.reembed(ctx), search.jobs.chunkSweep(ctx)
 *   startup step 7: await search.jobs.syncEmbeddingTargets()
 *   config writes (the embedding admin routes): new EmbeddingConfigService(deps, { secrets, registry: embeddings,
 *     health: search.search.health, onModelNeedsPull: (p, m) => rt.ollama.onModelNeedsPull(p, m),
 *     onModelEnabled: (p, m, t) => rt.ollama.onModelEnabled(p, m, t) })
 *   Ollama (runtime.ts): new OllamaManager({ db, logger, registry: embeddings, secrets, health, jobs }), its
 *     `probeJob` / `runPulls` as the `embedding-probe` / `ollama-pull` jobs, `search.queue.onNotFound` to it
 */
import type { ServerDeps } from '../../lib/deps.js'
import type { SearchJobs } from '../../ports.js'
import { ContextService } from './context.js'
import {
  consistencySweep,
  type EmbedQueueState,
  embedPending,
  type JobContext,
  reembed,
  syncEmbeddingTargets,
} from './jobs.js'
import { RecallService } from './recall.js'
import { searchBearerRoutes, searchRoutes } from './routes.js'
import { SearchService } from './service.js'
import { BatchTuner } from './tuner.js'

export { CHUNK_MAX, CHUNK_OVERLAP, type ChunkInput, chunkItem, type TokenCounter } from './chunker.js'
export {
  createEmbeddingConfigService,
  EmbeddingConfigService,
  type EmbeddingConfigServiceOptions,
  type ModelCreateResult,
  type ModelUse,
  type StoredProvider,
  TEST_EMBED_TEXT,
} from './config-service.js'
export { BUDGET_MAX, BUDGET_MIN, type ContextParams, ContextService } from './context.js'
export {
  buildDigest,
  type DigestCandidate,
  type DigestResult,
  FRAMING_LINE,
  formatDigestLine,
  itemTag,
  truncateTitle,
} from './digest.js'
export {
  createEmbeddingModule,
  type EmbeddingModule,
  type EmbeddingModuleOptions,
  type EmbeddingRoutesOptions,
  embeddingRoutes,
  enabledModels,
  listPulls,
  type OllamaManagerPort,
  ProbeLimiter,
  publicProviders,
} from './embedding-routes.js'
export { formatSearchLine, formatSearchResults, loadItemSummaries, searchHitHandle } from './format.js'
export {
  consistencySweep,
  dropHnswIndexIfUnused,
  embedPending,
  ensureHnswIndex,
  type JobContext,
  reembed,
  syncEmbeddingTargets,
} from './jobs.js'
export {
  embeddingFailures,
  healthJson,
  type ModelHealthSource,
  modelLabel,
  modelState,
  type ProjectEmbeddingDetail,
  projectEmbedding,
  projectListEmbedding,
  providerLabel,
  providerStatusRows,
  type QueueCounts,
  queueCountsByTag,
  type RegistryView,
  readModelHealth,
  retryEmbeddings,
} from './observability.js'
export {
  AUTO_PULL_FAILURES_MAX,
  OLLAMA_TIMINGS,
  OllamaManager,
  type OllamaManagerOptions,
  type ProbeResult,
  type PullRow,
  pullJson,
} from './ollama-manager.js'
export { ollamaModelStates, presentEntry, readOllamaStates } from './ollama-state.js'
export {
  type EmbeddingEnv,
  type EnvProvider,
  embeddingEnv,
  envModelProfile,
  type LockableField,
} from './providers/env.js'
export { LOCAL_TAG, LocalE5Provider } from './providers/local.js'
export { OllamaProvider } from './providers/ollama.js'
export {
  type BuildInput,
  type BuildProvider,
  buildProvider,
  bumpEmbeddingGeneration,
  type ConfigRows,
  createEmbeddingRegistry,
  DynamicEmbeddingRegistry,
  type EffectiveProvider,
  EMBEDDING_CONFIG_LOCK,
  EMBEDDING_GENERATION_KEY,
  EMBEDDING_SETTINGS_KEY,
  isDynamicRegistry,
  type ModelRow,
  modelForSettings,
  ProviderRegistry,
  type ProviderRow,
  providerForSettings,
  readConfigRows,
  readEmbeddingGeneration,
  type Snapshot,
  secretBinding,
  type Unusable,
  type UnusableKind,
  UnusableModel,
} from './providers/registry.js'
export { OpenAIProvider, VoyageProvider } from './providers/remote.js'
export { lockEmbeddingConfig, type SeedResult, seedEmbeddingConfig } from './providers/seed.js'
export { buildTsQuery, RRF_K, rrfFuse } from './query.js'
export { RELATED_KNN, RELATED_KNN_PER_RESULT, RELATED_PROBE_MAX, relatedKnn } from './related.js'
export { contextQuery, searchQuery } from './routes.js'
export {
  firstDuplicate,
  NOTE_REEMBEDDING,
  NOTE_VECTOR_UNAVAILABLE,
  type SearchHit,
  type SearchParams,
  type SearchResult,
  SearchService,
} from './service.js'
export { differentValues, factValues } from './values.js'

export function createSearchModule(deps: ServerDeps) {
  const search = new SearchService(deps)
  const context = new ContextService(deps, search)
  const recall = new RecallService(search)
  // one health store (with its inline cache) and one batch tuner per process: embed-pending learns batch sizes
  // across runs, and inline writes see the backoff the job sets
  const queue: EmbedQueueState = { health: search.health, tuner: new BatchTuner() }
  return {
    name: 'search',
    /** Implements SearchPort; also `search.search()` for spoor_search. */
    search,
    /** `context.build()` for spoor_context and the REST digest. */
    context,
    /** `recall.recall()` for the UserPromptSubmit hook's `GET recall` (ADR-0037). */
    recall,
    /** embed-pending's per-process state; runtime.ts sets `onNotFound` to the Ollama manager (ADR-0070). */
    queue,
    routes: searchRoutes(deps, { search, context, recall }),
    bearerRoutes: searchBearerRoutes(deps, { search, context, recall }),
    /** `SearchJobs` of src/ports.ts (src/runtime.ts registers it with the scheduler as is), plus startup's sync. */
    jobs: {
      embedPending: (ctx?: JobContext) => embedPending(deps, ctx, queue),
      reembed: (ctx?: JobContext) => reembed(deps, ctx),
      chunkSweep: (ctx?: JobContext) => consistencySweep(deps, search, ctx),
      syncEmbeddingTargets: () => syncEmbeddingTargets(deps),
    } satisfies SearchJobs & { syncEmbeddingTargets: () => Promise<string[]> },
  }
}

export type SearchModule = ReturnType<typeof createSearchModule>
