/**
 * Fixtures for the 0.10 embedding API (embedding-providers.md sections 10.1 and 10.2): one factory per shape and
 * `embeddingRoutes`, a `mockApi` route table that answers every `/api/v1/embedding/*` route for the providers
 * and models of a config. Pages and hooks tests spread it and override single routes.
 */
import type {
  EmbeddingConfigResponse,
  EmbeddingFailureJson,
  EmbeddingHealthJson,
  EnabledModelJson,
  EnabledModelsResponse,
  ModelJson,
  ProjectJson,
  ProjectListEmbeddingJson,
  ProviderJson,
  ProviderTestResponse,
  PullJson,
  StatusEmbeddingModelJson,
  StatusOllamaJson,
} from '../api/types'
import { json, type Reply } from './utils'

export const LOCAL_TAG = 'local:Xenova/multilingual-e5-small@q8/384'
export const GEMMA_TAG = 'ollama:embeddinggemma/768'

export function healthFixture(over: Partial<EmbeddingHealthJson> = {}): EmbeddingHealthJson {
  return {
    last_ok_at: '2026-11-30T09:59:00Z',
    last_error_at: null,
    last_error_kind: null,
    last_error_level: null,
    last_error: null,
    consecutive_failures: 0,
    backoff_until: null,
    batch_size: 32,
    last_latency_ms: 120,
    pending: 0,
    due: 0,
    parked: 0,
    embedded_last_hour_by_job: 0,
    ...over,
  }
}

export function providerFixture(over: Partial<ProviderJson> = {}): ProviderJson {
  return {
    id: 'local',
    kind: 'local',
    label: 'Built-in',
    enabled: true,
    enabled_locked_by: null,
    remote: false,
    host_class: 'builtin',
    config: {},
    secret: null,
    default_model: LOCAL_TAG,
    state: 'ok',
    status: null,
    ...over,
  }
}

export function ollamaProviderFixture(over: Partial<ProviderJson> = {}): ProviderJson {
  return providerFixture({
    id: 'ollama',
    kind: 'ollama',
    label: 'Ollama',
    remote: true,
    host_class: 'self_hosted',
    config: {
      base_url: { value: 'http://ollama:11434', locked_by: 'SPOOR_OLLAMA_URL' }, // NOSONAR typescript:S5332: Ollama's own http endpoint on the compose network
      keep_alive: { value: null, locked_by: null },
      auto_pull: { value: true, locked_by: null },
      allow_plain_http: { value: true, locked_by: null },
    },
    secret: {
      required: false,
      set: false,
      readable: true,
      overridden_by_env: false,
      locked_by: null,
      updated_at: null,
    },
    default_model: GEMMA_TAG,
    status: { checked_at: '2026-11-30T09:58:00Z', reachable: true, version: '0.13.0', error: null },
    ollama: { models: [], loaded: [], auto_pull_stopped: [], pulls: [] },
    ...over,
  })
}

export function modelFixture(over: Partial<ModelJson> = {}): ModelJson {
  return {
    id: 'm-local',
    provider: 'local',
    tag: LOCAL_TAG,
    model: 'Xenova/multilingual-e5-small',
    variant: 'q8',
    dims: 384,
    family: 'multilingual-e5-small',
    calibrated: true,
    label: 'multilingual-e5-small',
    catalog_key: 'local/multilingual-e5-small',
    max_input_tokens: 512,
    query_prefix: 'query: ',
    passage_prefix: 'passage: ',
    options: {},
    origin: 'builtin',
    enabled: true,
    locked_by: null,
    state: 'ok',
    projects: { active: 3, target: 0, pinned: 0, shared: false },
    health: healthFixture(),
    ...over,
  }
}

export function gemmaModelFixture(over: Partial<ModelJson> = {}): ModelJson {
  return modelFixture({
    id: 'm-gemma',
    provider: 'ollama',
    tag: GEMMA_TAG,
    model: 'embeddinggemma',
    variant: '',
    dims: 768,
    family: 'embeddinggemma',
    label: 'EmbeddingGemma',
    catalog_key: 'ollama/embeddinggemma',
    max_input_tokens: 2048,
    query_prefix: 'task: search result | query: ',
    passage_prefix: 'title: none | text: ',
    origin: 'env',
    locked_by: 'SPOOR_OLLAMA_EMBED_MODEL',
    projects: { active: 1, target: 0, pinned: 0, shared: false },
    ...over,
  })
}

export function pullFixture(over: Partial<PullJson> = {}): PullJson {
  return {
    id: 'pull-1',
    provider: 'ollama',
    model: 'embeddinggemma',
    reason: 'manual',
    status: 'running',
    status_text: 'pulling manifest',
    total: 600_000_000,
    completed: 150_000_000,
    error: null,
    created_at: '2026-11-30T10:00:00Z',
    started_at: '2026-11-30T10:00:01Z',
    finished_at: null,
    ...over,
  }
}

export function embeddingConfigFixture(over: Partial<EmbeddingConfigResponse> = {}): EmbeddingConfigResponse {
  return {
    secrets: {
      key_set: true,
      key_id: 'k1a2b3c4',
      previous_key_set: false,
      on_previous_key: 0,
      unreadable: 0,
    },
    default: { model: LOCAL_TAG, locked_by: null },
    jobs_enabled: true,
    providers: [providerFixture(), ollamaProviderFixture()],
    models: [modelFixture(), gemmaModelFixture()],
    catalog: [],
    ...over,
  }
}

export function enabledModelFixture(over: Partial<EnabledModelJson> = {}): EnabledModelJson {
  return {
    tag: LOCAL_TAG,
    provider: 'local',
    provider_label: 'Built-in',
    kind: 'local',
    host_class: 'builtin',
    label: 'multilingual-e5-small',
    dims: 384,
    remote: false,
    multilingual: true,
    deprecated: false,
    state: 'ok',
    is_provider_default: true,
    ...over,
  }
}

export function enabledModelsFixture(over: Partial<EnabledModelsResponse> = {}): EnabledModelsResponse {
  return {
    default: LOCAL_TAG,
    models: [
      enabledModelFixture(),
      enabledModelFixture({
        tag: GEMMA_TAG,
        provider: 'ollama',
        provider_label: 'Ollama',
        kind: 'ollama',
        host_class: 'self_hosted',
        label: 'EmbeddingGemma',
        dims: 768,
        remote: true,
      }),
    ],
    ...over,
  }
}

export function failureFixture(over: Partial<EmbeddingFailureJson> = {}): EmbeddingFailureJson {
  return {
    chunk_id: '00000000-0000-4000-8000-000000000001',
    project: { slug: 'acme', name: 'Acme' },
    item: { handle: 'm1', title: 'A memory' },
    ordinal: 0,
    attempts: 5,
    parked: true,
    next_at: 'infinity',
    error: 'bad_input: input too long',
    chars: 1800,
    ...over,
  }
}

export function testResultFixture(over: Partial<ProviderTestResponse> = {}): ProviderTestResponse {
  return { ok: true, latency_ms: 85, load_duration_ms: null, dims: 768, models: null, error: null, ...over }
}

/** `GET /projects/:slug` `embedding` with the 0.10 fields. */
export function projectEmbeddingFixture(
  over: Partial<ProjectJson['embedding']> = {},
): ProjectJson['embedding'] {
  return {
    model: LOCAL_TAG,
    target: null,
    remaining: 0,
    target_pending: 0,
    target_total: 0,
    label: 'multilingual-e5-small',
    pinned: false,
    pending: 0,
    parked: 0,
    provider_state: 'ok',
    last_error: null,
    ...over,
  }
}

/** A `GET /projects` item's `embedding` (0.10). */
export function projectListEmbeddingFixture(
  over: Partial<ProjectListEmbeddingJson> = {},
): ProjectListEmbeddingJson {
  return {
    model: LOCAL_TAG,
    label: 'multilingual-e5-small',
    provider_label: 'Built-in',
    target: null,
    target_label: null,
    remaining: null,
    target_pending: 0,
    target_total: 0,
    pending: 0,
    parked: 0,
    error: false,
    ...over,
  }
}

/** The 0.10 fields of `GET /status` `embedding`, to spread over a status fixture's block. */
export function statusEmbeddingFixture(
  over: Partial<{
    providers: { id: string; kind: ProviderJson['kind']; enabled: boolean; state: ProviderJson['state'] }[]
    models: StatusEmbeddingModelJson[]
    default_unusable: boolean
    projects_on_disabled_model: { slug: string; name: string; model: string }[]
    ollama: StatusOllamaJson[]
    pull_active: boolean
  }> = {},
) {
  return {
    providers: [
      { id: 'local', kind: 'local' as const, enabled: true, state: 'ok' as const, status: null },
      {
        id: 'ollama',
        kind: 'ollama' as const,
        enabled: true,
        state: 'ok' as const,
        status: { checked_at: '2026-11-30T09:58:00Z', reachable: true, version: '0.13.0', error: null },
      },
    ],
    models: [
      {
        tag: LOCAL_TAG,
        label: 'multilingual-e5-small',
        provider: 'local',
        kind: 'local' as const,
        state: 'ok' as const,
        health: healthFixture(),
      },
      {
        tag: GEMMA_TAG,
        label: 'EmbeddingGemma',
        provider: 'ollama',
        kind: 'ollama' as const,
        state: 'ok' as const,
        health: healthFixture({ pending: 4, due: 4 }),
      },
    ],
    default_unusable: false,
    projects_on_disabled_model: [],
    ollama: [
      {
        provider: 'ollama',
        reachable: true,
        version: '0.13.0',
        checked_at: '2026-11-30T09:58:00Z',
        error: null,
        models: [{ name: 'embeddinggemma', enabled: true, present: true }],
        loaded: [],
        pulls: [],
      },
    ],
    pull_active: false,
    ...over,
  }
}

const A = '/api/v1/embedding'

/**
 * A `mockApi` route table answering every `/api/v1/embedding/*` route (section 10.2) with success, for the
 * providers and models of `config`: per-id routes are listed for each of them. Spread it and override a route
 * to test an error, e.g. `{ ...embeddingRoutes(), 'POST /api/v1/embedding/models': apiError(422, 'test_failed') }`.
 */
export function embeddingRoutes(
  config: EmbeddingConfigResponse = embeddingConfigFixture(),
  enabled: EnabledModelsResponse = enabledModelsFixture(),
): Record<string, Reply> {
  const routes: Record<string, Reply> = {
    [`GET ${A}/config`]: [200, config],
    [`POST ${A}/providers`]: (req) => {
      const b = req.body as { id: string; kind: ProviderJson['kind']; label?: string }
      return json(201, providerFixture({ id: b.id, kind: b.kind, label: b.label ?? b.id }))
    },
    [`GET ${A}/pulls`]: [200, { items: [] }],
    [`POST ${A}/models`]: (req) => {
      const b = req.body as { provider: string; model?: string; label?: string }
      return json(
        201,
        modelFixture({
          id: 'm-new',
          provider: b.provider,
          model: b.model ?? 'new-model',
          tag: `${b.provider}:${b.model ?? 'new-model'}/768`,
          dims: 768,
          label: b.label ?? b.model ?? 'new-model',
          origin: 'admin',
          projects: { active: 0, target: 0, pinned: 0, shared: false },
        }),
      )
    },
    [`PUT ${A}/default`]: (req) => json(200, { model: (req.body as { model: string }).model }),
    [`GET ${A}/failures`]: [200, { items: [failureFixture()], next_cursor: null }],
    [`POST ${A}/retry`]: [200, { reset: 1 }],
    [`POST ${A}/secrets/rekey`]: [200, { rekeyed: config.secrets.on_previous_key }],
    [`GET ${A}/models/enabled`]: [200, enabled],
  }
  for (const p of config.providers) {
    const base = `${A}/providers/${encodeURIComponent(p.id)}`
    routes[`PATCH ${base}`] = (req) =>
      json(200, { ...p, ...(req.body as Partial<ProviderJson>), config: p.config, secret: p.secret })
    routes[`DELETE ${base}`] = [204]
    routes[`POST ${base}/test`] = [200, testResultFixture()]
    routes[`POST ${base}/probe`] = [200, p]
    routes[`POST ${base}/pulls`] = (req) =>
      json(202, pullFixture({ model: (req.body as { model: string }).model, status: 'queued' }))
    routes[`PUT ${base}/default-model`] = (req) => {
      const b = req.body as { model: string; dry_run?: boolean }
      return json(200, {
        provider: b.dry_run ? p : { ...p, default_model: b.model },
        retargeted: [{ slug: 'acme', name: 'Acme' }],
      })
    }
  }
  for (const m of config.models) {
    const base = `${A}/models/${encodeURIComponent(m.id)}`
    routes[`PATCH ${base}`] = (req) => json(200, { ...m, ...(req.body as Partial<ModelJson>) })
    routes[`DELETE ${base}`] = [204]
    routes[`POST ${base}/accept-digest`] = [200, { ...m, state: 'ok' }]
  }
  return routes
}
