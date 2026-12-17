/**
 * Embedding providers, models, pulls and the queue's failures (0.10.0; docs/design/embedding-providers.md
 * section 10, api.md). Request schemas, response shapes and the value lists the server, its DB CHECKs and the
 * SPA share. Every `/api/v1/embedding/*` route needs `embedding.manage` (instance admins), except
 * `GET /embedding/models/enabled` (`embedding.models.read`, any signed-in user). Cookie only; no MCP tool.
 *
 * Secrets are write-only: a request may carry one, a response never does (only `SecretJson`).
 */
import { z } from 'zod'
import {
  type CatalogModel,
  CLOUDFLARE_ACCOUNT_ID_RE,
  EMBEDDING_TAG_RE,
  type EmbeddingModelOptions,
  embeddingModelOptionsSchema,
  embeddingTagSchema,
  MODEL_NAME_MAX,
  MODEL_VARIANT_RE,
  PROVIDER_KINDS,
  type ProviderHostClass,
  type ProviderKind,
  providerIdAllowed,
  providerIdSchema,
} from '../embedding-catalog.js'
import { trimEndChar } from '../strings.js'
import { cleanLine } from '../text.js'

// ---- value lists (also the DB CHECKs of migration 0015) --------------------------------------------------

export const MODEL_ORIGINS = ['builtin', 'env', 'admin'] as const
export type ModelOrigin = (typeof MODEL_ORIGINS)[number]

export const PULL_REASONS = ['startup', 'probe', 'enable', 'manual', 'not_found'] as const
export type PullReason = (typeof PULL_REASONS)[number]

export const PULL_STATUSES = ['queued', 'running', 'done', 'failed'] as const
export type PullStatus = (typeof PULL_STATUSES)[number]

export const PROVIDER_STATES = ['ok', 'secret_unavailable', 'disabled', 'env_conflict'] as const
export type ProviderState = (typeof PROVIDER_STATES)[number]

/** Every state but a disabled provider's still lets a project pick the model (section 6.3). */
export const MODEL_STATES = [
  'ok',
  'pulling',
  'secret_unavailable',
  'provider_disabled',
  'model_changed',
  'error',
] as const
export type ModelState = (typeof MODEL_STATES)[number]

export const EMBED_ERROR_LEVELS = ['provider', 'model', 'systemic', 'chunk'] as const
export type EmbedErrorLevel = (typeof EMBED_ERROR_LEVELS)[number]

// ---- field schemas ---------------------------------------------------------------------------------------

export const PROVIDER_LABEL_MAX = 80
export const MODEL_LABEL_MAX = 80
export const PREFIX_MAX = 200
export const BASE_URL_MAX = 300
export const SECRET_MAX = 4096
export const MAX_INPUT_TOKENS_MIN = 64
export const MAX_INPUT_TOKENS_MAX = 131_072
export const EMBEDDING_DIMS_MAX = 2000

const labelSchema = (max: number) => z.string().max(400).transform(cleanLine).pipe(z.string().max(max))

/**
 * A provider secret (API key, token): trimmed, printable ASCII without spaces (0x21 to 0x7E), at most 4 KiB
 * (section 7.1). Never echoed back.
 */
export const providerSecretSchema = z
  .string()
  .transform((s) => s.trim())
  .pipe(
    z
      .string()
      .min(1)
      .max(SECRET_MAX)
      .regex(/^[\x21-\x7e]+$/, 'printable ASCII without spaces'),
  )

/**
 * A provider base URL: `http:` or `https:`, no credentials, query or fragment, at most 300 characters; trailing
 * slashes are stripped. The server's `assertOutboundUrl` also refuses link-local and metadata hosts (section 9.5).
 */
export const baseUrlSchema = z
  .string()
  .max(BASE_URL_MAX)
  .transform((s) => trimEndChar(s.trim(), '/'))
  .superRefine((s, ctx) => {
    let u: URL
    try {
      u = new URL(s)
    } catch {
      ctx.addIssue({ code: 'custom', message: 'not a URL' })
      return
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:')
      ctx.addIssue({ code: 'custom', message: 'http or https only' })
    if (u.username || u.password)
      ctx.addIssue({ code: 'custom', message: 'no user name or password in the URL' })
    if (u.search || u.hash || s.includes('?') || s.includes('#'))
      ctx.addIssue({ code: 'custom', message: 'no query or fragment' })
  })

/** Ollama `keep_alive`: `-1` (forever), `0`, or a duration such as `30m`, `1h`, `300s`. */
export const keepAliveSchema = z.string().regex(/^(-1|0|\d{1,6}(ms|s|m|h))$/, 'such as -1, 30m or 1h')

/** The non-secret config of a provider (section 7.1). Which fields a kind takes is `PROVIDER_CONFIG_FIELDS`. */
export const providerConfigSchema = z.strictObject({
  base_url: baseUrlSchema.optional(),
  keep_alive: keepAliveSchema.nullable().optional(),
  auto_pull: z.boolean().optional(),
  allow_plain_http: z.boolean().optional(),
  account_id: z.string().regex(CLOUDFLARE_ACCOUNT_ID_RE, '32 hex digits').optional(),
  send_encoding_format: z.boolean().optional(),
})
export type ProviderConfig = z.infer<typeof providerConfigSchema>
export type ProviderConfigField = keyof ProviderConfig

export const PROVIDER_CONFIG_FIELDS: Readonly<Record<ProviderKind, readonly ProviderConfigField[]>> = {
  local: [],
  openai: [],
  voyage: [],
  ollama: ['base_url', 'keep_alive', 'auto_pull', 'allow_plain_http'],
  cloudflare: ['account_id'],
  gemini: [],
  openai_compatible: ['base_url', 'send_encoding_format', 'allow_plain_http'],
}

/** Fields a provider of the kind must have when it is created. */
export const PROVIDER_REQUIRED_CONFIG: Readonly<Record<ProviderKind, readonly ProviderConfigField[]>> = {
  local: [],
  openai: [],
  voyage: [],
  ollama: ['base_url'],
  cloudflare: ['account_id'],
  gemini: [],
  openai_compatible: ['base_url'],
}

/** Whether a kind needs a secret (`required`), may have one (`optional`), or has none (`none`). */
export const PROVIDER_SECRET: Readonly<Record<ProviderKind, 'required' | 'optional' | 'none'>> = {
  local: 'none',
  openai: 'required',
  voyage: 'required',
  ollama: 'optional',
  cloudflare: 'required',
  gemini: 'required',
  openai_compatible: 'optional',
}

/** The fixed API origins of the vendor kinds (the secret's AAD binding, section 9.2). */
export const PROVIDER_FIXED_ORIGINS: Readonly<Partial<Record<ProviderKind, string>>> = {
  openai: 'https://api.openai.com:443',
  voyage: 'https://api.voyageai.com:443',
  cloudflare: 'https://api.cloudflare.com:443',
  gemini: 'https://generativelanguage.googleapis.com:443',
}

/** Config fields of `config` that the kind does not take, as `config.<field>` paths. */
export function unknownConfigFields(kind: ProviderKind, config: ProviderConfig): string[] {
  const allowed = new Set<string>(PROVIDER_CONFIG_FIELDS[kind])
  return Object.keys(config)
    .filter((k) => (config as Record<string, unknown>)[k] !== undefined && !allowed.has(k))
    .map((k) => `config.${k}`)
}

// ---- requests --------------------------------------------------------------------------------------------

/** `POST /embedding/providers`. `local` cannot be created; a reserved id only for its own kind. */
export const providerCreateRequest = z
  .strictObject({
    id: providerIdSchema,
    kind: z.enum(PROVIDER_KINDS),
    label: labelSchema(PROVIDER_LABEL_MAX).optional(),
    enabled: z.boolean().optional(),
    config: providerConfigSchema.default({}),
    secret: providerSecretSchema.optional(),
  })
  .superRefine((r, ctx) => {
    if (r.kind === 'local')
      ctx.addIssue({ code: 'custom', path: ['kind'], message: 'the built-in provider exists already' })
    if (!providerIdAllowed(r.id, r.kind))
      ctx.addIssue({
        code: 'custom',
        path: ['id'],
        message: 'reserved for the provider kind of the same name',
      })
    for (const path of unknownConfigFields(r.kind, r.config))
      ctx.addIssue({ code: 'custom', path: path.split('.'), message: `not a ${r.kind} field` })
    for (const f of PROVIDER_REQUIRED_CONFIG[r.kind])
      if (r.config[f] === undefined)
        ctx.addIssue({ code: 'custom', path: ['config', f], message: 'required' })
    if (PROVIDER_SECRET[r.kind] === 'none' && r.secret !== undefined)
      ctx.addIssue({ code: 'custom', path: ['secret'], message: 'this kind takes no secret' })
  })
export type ProviderCreateRequest = z.input<typeof providerCreateRequest>

/**
 * `PATCH /embedding/providers/:id`. `secret: "<new>"` sets or replaces, `secret: null` clears, absent keeps.
 * The per-kind field check needs the stored kind, so the server runs `unknownConfigFields` on it.
 */
export const providerPatchRequest = z.strictObject({
  label: labelSchema(PROVIDER_LABEL_MAX).optional(),
  enabled: z.boolean().optional(),
  config: providerConfigSchema.optional(),
  secret: providerSecretSchema.nullable().optional(),
})
export type ProviderPatchRequest = z.input<typeof providerPatchRequest>

/** `POST /embedding/providers/:id/test`: unsaved values allowed (section 9.4). */
export const providerTestRequest = z.strictObject({
  config: providerConfigSchema.optional(),
  secret: providerSecretSchema.nullable().optional(),
  model: z.string().min(1).max(MODEL_NAME_MAX).regex(EMBEDDING_TAG_RE).optional(),
})
export type ProviderTestRequest = z.input<typeof providerTestRequest>

/** `POST /embedding/providers/:id/pulls` (kind `ollama`): a model configured on the provider. */
export const pullCreateRequest = z.strictObject({
  model: z.string().min(1).max(MODEL_NAME_MAX).regex(EMBEDDING_TAG_RE),
})

/**
 * `POST /embedding/models`: from the catalog (`catalog_key`, optionally one of its `dims_options`) or custom
 * (`model`). The per-kind name rule (`modelNameIssue`) needs the provider's kind, so the server checks it.
 */
export const modelCreateRequest = z
  .strictObject({
    provider: providerIdSchema,
    catalog_key: z.string().min(1).max(80).optional(),
    model: z.string().min(1).max(MODEL_NAME_MAX).regex(EMBEDDING_TAG_RE).optional(),
    variant: z
      .string()
      .regex(MODEL_VARIANT_RE, 'lower-case letters, digits and . _ - (at most 32)')
      .optional(),
    dims: z.number().int().min(1).max(EMBEDDING_DIMS_MAX).optional(),
    label: labelSchema(MODEL_LABEL_MAX).optional(),
    max_input_tokens: z.number().int().min(MAX_INPUT_TOKENS_MIN).max(MAX_INPUT_TOKENS_MAX).optional(),
    query_prefix: z.string().max(PREFIX_MAX).optional(),
    passage_prefix: z.string().max(PREFIX_MAX).optional(),
    options: embeddingModelOptionsSchema.optional(),
  })
  .superRefine((r, ctx) => {
    if ((r.catalog_key === undefined) === (r.model === undefined))
      ctx.addIssue({ code: 'custom', path: ['model'], message: 'give either catalog_key or model' })
  })
export type ModelCreateRequest = z.input<typeof modelCreateRequest>

/** `PATCH /embedding/models/:id`: only the label and enabled change; the identity is immutable (ADR-0068). */
export const modelPatchRequest = z
  .strictObject({
    label: labelSchema(MODEL_LABEL_MAX).optional(),
    enabled: z.boolean().optional(),
  })
  .refine((r) => r.label !== undefined || r.enabled !== undefined, 'nothing to change')

/** `PUT /embedding/providers/:id/default-model`. `dry_run` lists the projects that would be re-targeted. */
export const providerDefaultModelRequest = z.strictObject({
  model: embeddingTagSchema,
  dry_run: z.boolean().optional(),
})

/** `PUT /embedding/default`: the instance default model (new projects, `_shared`). */
export const embeddingDefaultRequest = z.strictObject({ model: embeddingTagSchema })

/** `POST /embedding/retry`: at least one filter. */
export const embeddingRetryRequest = z
  .strictObject({
    model: embeddingTagSchema.optional(),
    project: z.string().min(1).max(40).optional(),
    /** Chunk ids as `GET /embedding/failures` gives them (`chunks.id` is a bigint, sent as a decimal string). */
    chunk_ids: z
      .array(z.string().regex(/^[1-9]\d{0,18}$/, 'a chunk id'))
      .min(1)
      .max(500)
      .optional(),
  })
  .refine((r) => r.model !== undefined || r.project !== undefined || r.chunk_ids !== undefined, {
    message: 'give model, project or chunk_ids',
  })

/** `GET /embedding/failures` query. */
export const embeddingFailuresQuery = z.strictObject({
  model: embeddingTagSchema.optional(),
  project: z.string().min(1).max(40).optional(),
  parked: z.enum(['true', 'false']).optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
})

/** `GET /embedding/pulls` query. */
export const embeddingPullsQuery = z.strictObject({
  provider: providerIdSchema.optional(),
  status: z.enum(PULL_STATUSES).optional(),
  open: z.enum(['true', 'false']).optional(),
})

// ---- responses (section 10.1) ----------------------------------------------------------------------------

export interface ConfigFieldJson {
  value: string | boolean | null
  /** The env variable that sets and locks the field, e.g. `SPOOR_OLLAMA_URL`. */
  locked_by: string | null
}

export interface SecretJson {
  required: boolean
  set: boolean
  /** False when a stored secret does not decrypt (unknown key id, another key or URL). */
  readable: boolean
  /** A stored secret is ignored while an env variable sets one. */
  overridden_by_env: boolean
  locked_by: string | null
  updated_at: string | null
}

export interface ProviderStatusJson {
  checked_at: string
  reachable: boolean
  version: string | null
  error: string | null
}

export interface PullJson {
  id: string
  /** The Ollama provider's id (two providers may pull the same model). */
  provider: string
  model: string
  reason: PullReason
  status: PullStatus
  status_text: string | null
  total: number | null
  completed: number | null
  error: string | null
  created_at: string
  started_at: string | null
  finished_at: string | null
}

export interface OllamaProviderJson {
  models: { name: string; size: number; present_for: string[] }[]
  loaded: { name: string; size_vram: number; expires_at: string | null }[]
  /** Model names whose auto-pull stopped after 3 failures in a row. */
  auto_pull_stopped: string[]
  pulls: PullJson[]
}

export interface ProviderJson {
  id: string
  kind: ProviderKind
  label: string
  enabled: boolean
  enabled_locked_by: string | null
  remote: boolean
  host_class: ProviderHostClass
  config: Partial<Record<ProviderConfigField, ConfigFieldJson>>
  /** Null for a kind without a secret. */
  secret: SecretJson | null
  /** The provider's default model tag. */
  default_model: string | null
  state: ProviderState
  status: ProviderStatusJson | null
  ollama?: OllamaProviderJson
}

export interface HealthJson {
  last_ok_at: string | null
  last_error_at: string | null
  last_error_kind: string | null
  last_error_level: EmbedErrorLevel | null
  last_error: string | null
  consecutive_failures: number
  backoff_until: string | null
  batch_size: number | null
  last_latency_ms: number | null
  pending: number
  due: number
  parked: number
  embedded_last_hour_by_job: number
}

export interface ModelJson {
  id: string
  provider: string
  tag: string
  model: string
  variant: string
  dims: number
  family: string | null
  /** Measured dedupe and recall defaults apply (`defaultsKey` is not null); else "uncalibrated". */
  calibrated: boolean
  label: string
  catalog_key: string | null
  max_input_tokens: number
  query_prefix: string
  passage_prefix: string
  options: EmbeddingModelOptions
  origin: ModelOrigin
  enabled: boolean
  locked_by: string | null
  state: ModelState
  /**
   * Projects that use the model, `_shared` not counted (the admin projects list does not show it); `shared` is true
   * when `_shared` uses it too (active, target or pinned), which also blocks disabling or deleting it.
   */
  projects: { active: number; target: number; pinned: number; shared: boolean }
  health: HealthJson | null
}

/** The error a project member sees: the kind only; the web shows a fixed text per kind (section 3.6). */
export interface ProjectEmbeddingErrorJson {
  kind: string
  at: string
}

/** `GET /embedding/config`. */
export interface EmbeddingConfigResponse {
  secrets: {
    key_set: boolean
    key_id: string | null
    previous_key_set: boolean
    on_previous_key: number
    unreadable: number
  }
  default: { model: string; locked_by: string | null }
  jobs_enabled: boolean
  providers: ProviderJson[]
  models: ModelJson[]
  catalog: CatalogModel[]
}

/** `POST /embedding/providers/:id/test`. */
export interface ProviderTestResponse {
  ok: boolean
  latency_ms: number | null
  load_duration_ms: number | null
  dims: number | null
  models: string[] | null
  error: { kind: string; message: string } | null
}

export interface PullsResponse {
  items: PullJson[]
}

/** `PUT /embedding/providers/:id/default-model`. */
export interface ProviderDefaultModelResponse {
  provider: ProviderJson
  retargeted: { slug: string; name: string }[]
}

export interface EmbeddingFailureJson {
  chunk_id: string
  project: { slug: string; name: string }
  item: { handle: string; title: string }
  ordinal: number
  attempts: number
  parked: boolean
  next_at: string
  error: string | null
  chars: number
}

export interface EmbeddingFailuresResponse {
  items: EmbeddingFailureJson[]
  next_cursor: string | null
}

export interface EmbeddingRetryResponse {
  reset: number
}

export interface SecretsRekeyResponse {
  rekeyed: number
}

/**
 * One assignable model for the project settings picker (`GET /embedding/models/enabled`): every enabled model on
 * an enabled provider (owner decision section 20 Q4: no per-model "offered to projects" flag). No URLs, config or
 * health.
 */
export interface EnabledModelJson {
  tag: string
  provider: string
  provider_label: string
  kind: ProviderKind
  host_class: ProviderHostClass
  label: string
  dims: number
  remote: boolean
  multilingual: boolean
  deprecated: boolean
  state: ModelState
  is_provider_default: boolean
}

export interface EnabledModelsResponse {
  /** The instance default model's tag. */
  default: string
  models: EnabledModelJson[]
}
