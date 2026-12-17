/**
 * The embedding registry (docs/design/embedding-providers.md sections 6.5 and 7, ADR-0066, ADR-0069).
 *
 * `DynamicEmbeddingRegistry` serves one immutable `Snapshot` built from the `embedding_providers` and
 * `embedding_models` tables, `instance_settings.embedding`, and the raw-env overlay (env.ts). `reload()` builds a
 * new snapshot and swaps it in one assignment; in-flight work keeps the provider object it started with. Every
 * write to the config tables replaces `instance_settings.embedding_generation` with a fresh random id
 * (`bumpEmbeddingGeneration`, in the writer's transaction); every process compares that id with its snapshot's
 * every 15 s and at the start of each embed-pending and re-embed run, and reloads when it differs (`!==`, so a
 * restored older id also reloads).
 *
 * `ProviderRegistry` / `createEmbeddingRegistry(config)` is 0.9.1's env-only registry, kept for tests.
 *
 * A project's `settings.embedding.provider` names its provider (and `model` a pinned model); search and dedupe
 * read only chunks of `projects.embedding_model`.
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  compareStrings,
  EMBEDDING_TAG_MAX,
  EMBEDDING_TAG_RE,
  type EmbeddingModelOptions,
  embeddingTag,
  PROVIDER_FIXED_ORIGINS,
  PROVIDER_SECRET,
  type ProviderConfig,
  type ProviderHostClass,
  type ProviderKind,
} from '@spoor/shared'
import { sql } from 'drizzle-orm'
import type { Logger } from 'pino'
import type { Config } from '../../../config.js'
import type { Db, DbOrTx } from '../../../lib/db.js'
import {
  createSecrets,
  type SecretBinding,
  type Secrets,
  SecretUnavailable,
  secretOrigin,
} from '../../../lib/secrets.js'
import type { EmbeddingProvider, EmbeddingRegistry, EmbedOptions } from '../../../ports.js'
import { resolveSettings } from '../../projects/index.js'
import { readOllamaStates } from '../ollama-state.js'
import { CloudflareProvider } from './cloudflare.js'
import { type EmbeddingEnv, type EmbeddingEnvConfig, embeddingEnv, envModelProfile } from './env.js'
import { ProviderError, type ProviderErrorKind } from './errors.js'
import { GeminiProvider } from './gemini.js'
import type { LookupFn } from './http.js'
import { LOCAL_DIMS, LOCAL_DTYPE, LOCAL_MODEL, LOCAL_TAG, LocalE5Provider } from './local.js'
import type { ModelRowInput } from './model-input.js'
import { OllamaProvider } from './ollama.js'
import { OpenAICompatibleProvider } from './openai-compatible.js'
import { VoyageProvider } from './remote.js'
import { ProviderConfigError, type ProviderModelInput } from './row-provider.js'
import { type FetchFn, fallbackCount } from './util.js'

// ---- the env-only registry (0.9.1, tests) ---------------------------------------------------------------

/**
 * The registry built once from env (0.9.1 behaviour). `DynamicEmbeddingRegistry` replaces it at startup; tests
 * still use it. Its `generation` is fixed for its lifetime: nothing changes it.
 */
export class ProviderRegistry implements EmbeddingRegistry {
  readonly #providers: EmbeddingProvider[]
  readonly defaultProvider: EmbeddingProvider
  readonly generation: string = randomUUID()

  constructor(providers: EmbeddingProvider[], defaultName: string) {
    if (providers.length === 0) throw new Error('no embedding providers')
    this.#providers = providers
    this.defaultProvider =
      providers.find((p) => p.name === defaultName) ?? (providers[0] as EmbeddingProvider)
  }

  byName(name: string): EmbeddingProvider | undefined {
    return this.#providers.find((p) => p.name === name)
  }

  byTag(tag: string): EmbeddingProvider | undefined {
    return this.#providers.find((p) => p.tag === tag)
  }

  list(): EmbeddingProvider[] {
    return [...this.#providers]
  }

  forSettings(stored: unknown): EmbeddingProvider | undefined {
    return modelForSettings(this, stored)
  }
}

/**
 * The model stored settings name (embedding-providers.md section 10.3): a pinned `model` must be a model of
 * `provider` that the registry serves; without `model`, the provider's default model. `undefined` otherwise.
 */
export function modelForSettings(
  registry: Pick<EmbeddingRegistry, 'byName' | 'byTag'>,
  stored: unknown,
): EmbeddingProvider | undefined {
  const { provider, model } = resolveSettings(stored).embedding
  if (model === undefined) return registry.byName(provider)
  const pinned = registry.byTag(model)
  return pinned?.name === provider ? pinned : undefined
}

/** The config the registries read: the env layer plus the local model's directory and threads. */
export type RegistryConfig = EmbeddingEnvConfig & Pick<Config, 'SPOOR_MODEL_DIR' | 'SPOOR_EMBED_THREADS'>

/**
 * 0.9.1's registry from env alone (tests): the env-only snapshot of the dynamic registry, frozen. `local` always,
 * `openai`, `voyage` and `ollama` when their env is set, each built from its env model row.
 */
export function createEmbeddingRegistry(
  config: RegistryConfig,
  opts: { fetch?: FetchFn; lookup?: LookupFn } = {},
): ProviderRegistry {
  const snap = buildSnapshot(EMPTY_ROWS, {
    env: embeddingEnv(config, {}),
    secrets: createSecrets({}),
    build: buildProvider,
    local: { modelDir: config.SPOOR_MODEL_DIR, threads: config.SPOOR_EMBED_THREADS },
    fetch: opts.fetch,
    lookup: opts.lookup,
  })
  return new ProviderRegistry([...snap.byTag.values()], config.SPOOR_EMBEDDING_DEFAULT ?? 'local')
}

/** The model a project's settings name (falls back to the instance default when it is not enabled). */
export function providerForSettings(registry: EmbeddingRegistry, storedSettings: unknown): EmbeddingProvider {
  return registry.forSettings(storedSettings) ?? registry.defaultProvider
}

// ---- the stored configuration ---------------------------------------------------------------------------

/** `instance_settings` key of the generation id: `{id: uuid}` (section 5). */
export const EMBEDDING_GENERATION_KEY = 'embedding_generation'
/** `instance_settings` key of the instance default: `{default_model: tag | null}` (section 5). */
export const EMBEDDING_SETTINGS_KEY = 'embedding'
/**
 * The advisory transaction lock (`pg_advisory_xact_lock(hashtext(...))`) of every write to the embedding
 * config: the seed at startup, the config service, the secrets rekey.
 */
export const EMBEDDING_CONFIG_LOCK = 'spoor-embedding-config'

/** A row of `embedding_providers` as the registry reads it. */
export interface ProviderRow {
  id: string
  kind: ProviderKind
  label: string
  enabled: boolean
  config: ProviderConfig
  secret_enc: string | null
  default_model_id: string | null
}

/** A row of `embedding_models` as the registry reads it. */
export interface ModelRow {
  id: string
  provider_id: string
  kind: ProviderKind
  tag: string
  model: string
  variant: string
  dims: number
  family: string | null
  catalog_key: string | null
  label: string
  max_input_tokens: number
  query_prefix: string
  passage_prefix: string
  options: Record<string, unknown>
  ollama_digest: string | null
  origin: 'builtin' | 'env' | 'admin'
  enabled: boolean
}

/** Everything a snapshot is built from, read in one consistent view. */
export interface ConfigRows {
  /** `embedding_generation.id`; '' when the row does not exist. */
  generation: string
  providers: ProviderRow[]
  models: ModelRow[]
  /** `instance_settings.embedding.default_model`, or null. */
  defaultModel: string | null
  /** Tag → `pulling` / `model_changed`, derived from the Ollama probe and pull rows (ollama-state.ts, ADR-0070). */
  states?: ReadonlyMap<string, Unusable>
}

/** The current generation id ('' when the row does not exist). One primary-key read. */
export async function readEmbeddingGeneration(db: DbOrTx): Promise<string> {
  const r = await db.execute<{ id: string | null }>(
    sql`SELECT value->>'id' AS id FROM instance_settings WHERE key = ${EMBEDDING_GENERATION_KEY}`,
  )
  return r.rows[0]?.id ?? ''
}

/**
 * Replace the generation id with a fresh random uuid: one atomic statement, no read-modify-write. Call it in the
 * same transaction as any change to the config tables or to `instance_settings.embedding`, then `reload()` the
 * writing process's registry after the commit.
 */
export async function bumpEmbeddingGeneration(db: DbOrTx): Promise<void> {
  await db.execute(sql`
    INSERT INTO instance_settings (key, value)
    VALUES (${EMBEDDING_GENERATION_KEY}, jsonb_build_object('id', gen_random_uuid()::text))
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`)
}

/** The stored configuration, read in one repeatable-read, read-only transaction. */
export async function readConfigRows(db: Db): Promise<ConfigRows> {
  return db.transaction(
    async (tx) => {
      const generation = await readEmbeddingGeneration(tx)
      const providers = await tx.execute(sql`
        SELECT id, kind, label, enabled, config, secret_enc, default_model_id::text AS default_model_id
        FROM embedding_providers ORDER BY id`)
      const models = await tx.execute(sql`
        SELECT id::text AS id, provider_id, kind, tag, model, variant, dims, family, catalog_key, label,
               max_input_tokens, query_prefix, passage_prefix, options, ollama_digest, origin, enabled
        FROM embedding_models ORDER BY created_at, tag`)
      const def = await tx.execute<{ tag: string | null }>(
        sql`SELECT value->>'default_model' AS tag FROM instance_settings WHERE key = ${EMBEDDING_SETTINGS_KEY}`,
      )
      const modelRows = (models.rows as unknown as ModelRow[]).map((m) => ({ ...m, dims: Number(m.dims) }))
      return {
        generation,
        providers: providers.rows as unknown as ProviderRow[],
        models: modelRows,
        defaultModel: def.rows[0]?.tag ?? null,
        states: await readOllamaStates(tx, modelRows),
      }
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  )
}

// ---- the snapshot -----------------------------------------------------------------------------------------

/**
 * Why a model cannot embed right now (section 6.5). `pulling` and `model_changed` come with the Ollama manager
 * (ADR-0070); `error` is a model this version cannot build (an unsupported kind, a row that does not match its
 * provider class).
 */
export type UnusableKind =
  | 'secret_unavailable'
  | 'disabled_provider'
  | 'pulling'
  | 'model_changed'
  | 'invalid_tag'
  | 'env_conflict'
  | 'error'

export interface Unusable {
  kind: UnusableKind
  message: string
}

/** A provider with the env overlay applied (section 7.2). */
export interface EffectiveProvider {
  id: string
  kind: ProviderKind
  label: string
  enabled: boolean
  /** Env fields over stored fields. */
  config: ProviderConfig
  /** Where the secret comes from; env wins and the stored one is ignored while env sets it. */
  secretSource: 'env' | 'db' | null
  /** The row's `secret_enc` (hashed for object reuse, never the plaintext). */
  secretEnc: string | null
  /** Field → env variable. */
  locked: Readonly<Record<string, string>>
  /** The provider exists because env enables it (it cannot be disabled or deleted). */
  fromEnv: boolean
  /** null = usable; else the reason every model of it is unusable. */
  unusable: Unusable | null
  /** The provider's default model tag after the overlay, or null. */
  defaultModelTag: string | null
}

export interface Snapshot {
  /** The `embedding_generation` id it was built from ('' for the env-only snapshot before the first reload). */
  readonly generation: string
  /** Enabled models of enabled providers, usable or not (an unusable one carries `state`). */
  readonly byTag: ReadonlyMap<string, EmbeddingProvider>
  readonly defaultByProvider: ReadonlyMap<string, EmbeddingProvider>
  readonly defaultModel: EmbeddingProvider
  /** Tag → why it cannot embed (also models of a disabled provider and rows skipped for an unsafe tag). */
  readonly unusable: ReadonlyMap<string, Unusable>
  readonly providers: ReadonlyMap<string, EffectiveProvider>
  /** Tag → model row (env models without a stored row get one in memory, id `env:<tag>`). */
  readonly models: ReadonlyMap<string, ModelRow>
  /** Operator warnings: `default_unusable`, `env_conflict`, `invalid_tag`, `build_failed`. */
  readonly warnings: readonly { code: string; message: string }[]
  /** Tag → hash of the inputs its object was built from (object reuse across reloads). */
  readonly inputs: ReadonlyMap<string, string>
}

/** The inputs one provider object is built from (section 4.2): never a database handle. */
export interface BuildInput {
  provider: EffectiveProvider
  model: ModelRow
  /** The decrypted or env secret; null when the kind has none or it is optional and unset. */
  secret: string | null
  local: { modelDir: string; threads: number }
  fetch?: FetchFn
  /** The DNS lookup of the providers' per-request destination check (tests). */
  lookup?: LookupFn
}

export type BuildProvider = (input: BuildInput) => EmbeddingProvider | null

/** The model row in the shape the provider classes take (camelCase identity fields). */
export function modelInput(m: ModelRow): ModelRowInput {
  return {
    model: m.model,
    variant: m.variant,
    dims: m.dims,
    maxInputTokens: m.max_input_tokens,
    queryPrefix: m.query_prefix,
    passagePrefix: m.passage_prefix,
    options: m.options,
  }
}

/**
 * One provider object for one model row (section 4.2): the effective provider config, the row and the secret.
 * Every kind is built here; prompts, window and options come from the row, never from a table in code. A row the
 * class refuses (`ProviderConfigError`: a bad model name, a missing `base_url` or `account_id`) throws, and the
 * snapshot lists the model as an unusable `error`. The caller checks the object's tag equals the row's.
 */
export function buildProvider(input: BuildInput): EmbeddingProvider | null {
  const { provider, model, secret, fetch, lookup } = input
  const rowInput = (): ProviderModelInput => ({
    providerId: provider.id,
    config: provider.config,
    row: { ...modelInput(model), options: model.options as EmbeddingModelOptions },
    secret,
    fetch,
    lookup,
  })
  switch (provider.kind) {
    case 'local':
      return new LocalE5Provider({ modelDir: input.local.modelDir, threads: input.local.threads })
    case 'openai':
    case 'openai_compatible':
      return new OpenAICompatibleProvider({ kind: provider.kind, ...rowInput() })
    case 'cloudflare':
      return new CloudflareProvider(rowInput())
    case 'gemini':
      return new GeminiProvider(rowInput())
    case 'voyage':
      return new VoyageProvider({ provider: { id: provider.id }, model: modelInput(model), secret, fetch })
    case 'ollama': {
      const c = provider.config
      if (!c.base_url) return null
      return new OllamaProvider({
        provider: {
          id: provider.id,
          baseUrl: c.base_url,
          ...(c.keep_alive ? { keepAlive: c.keep_alive } : {}),
          ...(c.allow_plain_http ? { allowPlainHttp: true } : {}),
        },
        model: modelInput(model),
        secret,
        fetch,
        lookup,
      })
    }
    default:
      return null
  }
}

/**
 * What a provider's stored secret is bound to (section 9.2): its id, kind and the origin it is sent to, the fixed
 * API origin of the vendor kinds or the origin of the effective `base_url`. Null when there is no valid URL.
 */
export function secretBinding(p: {
  id: string
  kind: ProviderKind
  config: ProviderConfig
}): SecretBinding | null {
  let origin = PROVIDER_FIXED_ORIGINS[p.kind]
  if (!origin) {
    try {
      origin = p.config.base_url ? secretOrigin(p.config.base_url) : undefined
    } catch {
      origin = undefined
    }
  }
  return origin ? { providerId: p.id, kind: p.kind, origin } : null
}

const HOST_CLASS: Record<ProviderKind, ProviderHostClass> = {
  local: 'builtin',
  ollama: 'self_hosted',
  openai_compatible: 'self_hosted',
  openai: 'vendor',
  voyage: 'vendor',
  cloudflare: 'vendor',
  gemini: 'vendor',
}

const STUB_ERROR: Record<UnusableKind, ProviderErrorKind> = {
  secret_unavailable: 'secret_unavailable',
  disabled_provider: 'unreachable',
  pulling: 'not_found',
  model_changed: 'model_changed',
  invalid_tag: 'unreachable',
  env_conflict: 'unreachable',
  error: 'unreachable',
}

/**
 * An enabled model that cannot embed right now. It stays assignable (section 6.3): its chunks wait as pending,
 * embed-pending skips it (`state` is not `ok`), and `ready()` resolves so an unusable default never holds back
 * readiness. Embedding through it fails with a `ProviderError` of the matching kind.
 */
export class UnusableModel implements EmbeddingProvider {
  readonly name: string
  readonly kind: ProviderKind
  readonly remote: boolean
  readonly hostClass: ProviderHostClass
  readonly model: string
  readonly variant: string
  readonly dims: number
  readonly tag: string
  readonly maxInputTokens: number
  readonly batch = { initial: 1, max: 1 }
  readonly coldTimeoutMs = 30_000
  readonly testTimeoutMs = 30_000

  constructor(
    row: ModelRow,
    readonly state: UnusableKind,
    readonly stateMessage: string,
  ) {
    this.name = row.provider_id
    this.kind = row.kind
    this.remote = row.kind !== 'local'
    this.hostClass = HOST_CLASS[row.kind]
    this.model = row.model
    this.variant = row.variant
    this.dims = row.dims
    this.tag = row.tag
    this.maxInputTokens = row.max_input_tokens
  }

  timeoutMs(): number {
    return 30_000
  }

  async ready(): Promise<void> {}

  /** One per code point: no subword tokenizer counts more, so chunks made meanwhile fit the real model. */
  countTokens(text: string): number {
    return fallbackCount(text)
  }

  async embedQuery(_text: string, _opts?: EmbedOptions): Promise<Float32Array> {
    throw new ProviderError(STUB_ERROR[this.state], this.stateMessage)
  }

  async embedPassages(_texts: string[], _opts?: EmbedOptions): Promise<Float32Array[]> {
    throw new ProviderError(STUB_ERROR[this.state], this.stateMessage)
  }
}

/** The built-in model's row as migration 0015 seeds it (used when the row is missing). */
export function localModelRow(): ModelRow {
  return {
    id: `builtin:${LOCAL_TAG}`,
    provider_id: 'local',
    kind: 'local',
    tag: LOCAL_TAG,
    model: LOCAL_MODEL,
    variant: LOCAL_DTYPE,
    dims: LOCAL_DIMS,
    family: 'multilingual-e5-small',
    catalog_key: 'local/multilingual-e5-small',
    label: 'multilingual-e5-small',
    max_input_tokens: 512,
    query_prefix: 'query: ',
    passage_prefix: 'passage: ',
    options: {},
    ollama_digest: null,
    origin: 'builtin',
    enabled: true,
  }
}

/** The env model's row as the seed inserts it (`origin = 'env'`, values of `envModelProfile`). */
export function envModelRow(id: 'openai' | 'voyage' | 'ollama', model: string, dims: number): ModelRow {
  const p = envModelProfile(id, model, dims)
  const tag = embeddingTag(id, model, '', dims)
  return {
    id: `env:${tag}`,
    provider_id: id,
    kind: id,
    tag,
    model,
    variant: '',
    dims,
    family: p.family,
    catalog_key: p.catalog_key,
    label: p.label,
    max_input_tokens: p.max_input_tokens,
    query_prefix: p.query_prefix,
    passage_prefix: p.passage_prefix,
    options: p.options,
    ollama_digest: null,
    origin: 'env',
    enabled: true,
  }
}

export interface SnapshotContext {
  env: EmbeddingEnv
  secrets: Secrets
  build: BuildProvider
  local: { modelDir: string; threads: number }
  fetch?: FetchFn
  lookup?: LookupFn
}

const EMPTY_ROWS: ConfigRows = { generation: '', providers: [], models: [], defaultModel: null }

function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort(compareStrings)
      .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(v ?? null)
}

/**
 * The hash of the inputs of one provider object: the provider's effective config, the model's identity fields,
 * and the secret's source with `secret_enc` (never the plaintext; env cannot change while the process runs).
 */
function inputsHash(p: EffectiveProvider, m: ModelRow, local: SnapshotContext['local']): string {
  return createHash('sha256')
    .update(
      stableJson({
        provider: { id: p.id, kind: p.kind, config: p.config, secret: p.secretSource, enc: p.secretEnc },
        model: {
          tag: m.tag,
          model: m.model,
          variant: m.variant,
          dims: m.dims,
          family: m.family,
          max_input_tokens: m.max_input_tokens,
          query_prefix: m.query_prefix,
          passage_prefix: m.passage_prefix,
          options: m.options,
          ollama_digest: m.ollama_digest,
        },
        local: p.kind === 'local' ? local : null,
      }),
    )
    .digest('base64url')
}

const REASON_TEXT: Record<SecretUnavailable['reason'], string> = {
  malformed: 'the stored key is not in the expected format',
  unknown_kid:
    'the stored key was encrypted with a key this server does not have (set SPOOR_SECRETS_KEY or SPOOR_SECRETS_KEY_PREVIOUS)',
  decrypt_failed: 'the stored key cannot be decrypted with SPOOR_SECRETS_KEY',
}

/** The secret of a provider, or why it is unavailable. */
function providerSecret(
  p: EffectiveProvider,
  env: EmbeddingEnv,
  secrets: Secrets,
): { secret: string | null } | Unusable {
  const fromEnv = env.providers.find((e) => e.id === p.id)?.secret() ?? null
  if (fromEnv) return { secret: fromEnv }
  const need = PROVIDER_SECRET[p.kind]
  if (p.secretEnc) {
    const binding = secretBinding(p)
    if (!binding)
      return { kind: 'secret_unavailable', message: 'the provider has no valid base URL for its key' }
    if (!secrets.keySet) {
      return { kind: 'secret_unavailable', message: 'a key is stored but SPOOR_SECRETS_KEY is not set' }
    }
    const opened = secrets.open(binding, p.secretEnc)
    if (opened instanceof SecretUnavailable)
      return { kind: 'secret_unavailable', message: REASON_TEXT[opened.reason] }
    return { secret: opened }
  }
  if (need === 'required') return { kind: 'secret_unavailable', message: 'no API key is set' }
  return { secret: null }
}

/**
 * Build a snapshot from the stored rows and the env overlay (pure: no database). `previous` supplies objects to
 * reuse when their inputs did not change (the local ONNX model, the batch tuner's per-tag state).
 */
export function buildSnapshot(
  rows: ConfigRows,
  ctx: SnapshotContext,
  previous?: Snapshot,
  logger?: Pick<Logger, 'warn'>,
): Snapshot {
  const warnings: { code: string; message: string }[] = []
  const warn = (code: string, message: string) => {
    warnings.push({ code, message })
    logger?.warn({ code }, message)
  }

  // 1. providers with the env overlay; `local` always exists and is always enabled
  const providerRows = new Map(rows.providers.map((p) => [p.id, p]))
  if (!providerRows.has('local')) {
    providerRows.set('local', {
      id: 'local',
      kind: 'local',
      label: 'Built-in',
      enabled: true,
      config: {},
      secret_enc: null,
      default_model_id: null,
    })
  }
  for (const e of ctx.env.providers) {
    if (!providerRows.has(e.id)) {
      providerRows.set(e.id, {
        id: e.id,
        kind: e.kind,
        label: '',
        enabled: true,
        config: {},
        secret_enc: null,
        default_model_id: null,
      })
    }
  }
  const providers = new Map<string, EffectiveProvider>()
  for (const row of providerRows.values()) {
    const e = ctx.env.providers.find((x) => x.id === row.id && x.kind === row.kind)
    const envSecret = e?.secret() ?? null
    providers.set(row.id, {
      id: row.id,
      kind: row.kind,
      label: row.label,
      enabled: row.id === 'local' || e !== undefined || row.enabled,
      config: { ...(row.config ?? {}), ...(e?.config ?? {}) },
      secretSource: envSecret ? 'env' : row.secret_enc ? 'db' : null,
      secretEnc: envSecret ? null : row.secret_enc,
      locked: { ...(e?.locked ?? {}) },
      fromEnv: e !== undefined,
      unusable: null,
      defaultModelTag: null,
    })
  }

  // 2. model rows; the built-in model and every env model always have one (in memory when not stored)
  const models = new Map<string, ModelRow>()
  const modelsById = new Map<string, ModelRow>()
  for (const m of rows.models) {
    models.set(m.tag, m)
    modelsById.set(m.id, m)
  }
  if (!models.has(LOCAL_TAG)) models.set(LOCAL_TAG, localModelRow())
  for (const e of ctx.env.providers) {
    const p = providers.get(e.id) as EffectiveProvider
    const stored = models.get(e.model.tag)
    if (stored && stored.provider_id !== e.id) {
      p.unusable = {
        kind: 'env_conflict',
        message: `the env model's tag ${e.model.tag} belongs to provider ${stored.provider_id}`,
      }
      warn('env_conflict', `embedding provider ${e.id}: ${p.unusable.message}`)
      continue
    }
    // the env model cannot be disabled: the overlay enables it
    models.set(
      e.model.tag,
      stored ? { ...stored, enabled: true } : envModelRow(e.id, e.model.model, e.model.dims),
    )
  }

  // 3. one object per enabled model of an enabled provider
  const byTag = new Map<string, EmbeddingProvider>()
  const unusable = new Map<string, Unusable>()
  const inputs = new Map<string, string>()
  const secretOf = new Map<string, { secret: string | null } | Unusable>()
  for (const m of models.values()) {
    if (!m.enabled) continue
    const p = providers.get(m.provider_id)
    if (!p) continue
    if (!EMBEDDING_TAG_RE.test(m.tag) || m.tag.length > EMBEDDING_TAG_MAX) {
      unusable.set(m.tag, { kind: 'invalid_tag', message: 'the model tag has characters a tag may not have' })
      warn('invalid_tag', `embedding model skipped: unsafe tag on provider ${p.id}`)
      continue
    }
    if (!p.enabled) {
      unusable.set(m.tag, { kind: 'disabled_provider', message: `provider ${p.id} is disabled` })
      continue
    }
    if (p.unusable) {
      unusable.set(m.tag, p.unusable)
      byTag.set(m.tag, new UnusableModel(m, p.unusable.kind, p.unusable.message))
      continue
    }
    let s = secretOf.get(p.id)
    if (!s) {
      s = providerSecret(p, ctx.env, ctx.secrets)
      secretOf.set(p.id, s)
    }
    if ('kind' in s) {
      unusable.set(m.tag, s)
      byTag.set(m.tag, new UnusableModel(m, s.kind, s.message))
      continue
    }
    // the Ollama manager's states (ADR-0070): a pull still open, or weights that changed under the tag
    const state = rows.states?.get(m.tag)
    if (state) {
      unusable.set(m.tag, state)
      byTag.set(m.tag, new UnusableModel(m, state.kind, state.message))
      continue
    }
    const hash = inputsHash(p, m, ctx.local)
    const prev = previous?.inputs.get(m.tag) === hash ? previous.byTag.get(m.tag) : undefined
    let obj: EmbeddingProvider | null = prev && !(prev instanceof UnusableModel) ? prev : null
    let refused: string | null = null
    if (!obj) {
      try {
        obj = ctx.build({
          provider: p,
          model: m,
          secret: s.secret,
          local: ctx.local,
          fetch: ctx.fetch,
          lookup: ctx.lookup,
        })
      } catch (err) {
        obj = null
        // a row the class refuses (its own fixed texts, never a secret)
        if (err instanceof ProviderConfigError) refused = err.message
      }
    }
    if (!obj || obj.tag !== m.tag) {
      const message = obj
        ? 'the model row does not match its provider class'
        : (refused ?? `this server cannot build a model of kind ${p.kind} with this configuration`)
      unusable.set(m.tag, { kind: 'error', message })
      byTag.set(m.tag, new UnusableModel(m, 'error', message))
      warn('build_failed', `embedding model ${m.tag}: ${message}`)
      continue
    }
    byTag.set(m.tag, obj)
    inputs.set(m.tag, hash)
  }

  // 4. each provider's default model: env names it > stored default > env model (the built-in layer)
  const defaultByProvider = new Map<string, EmbeddingProvider>()
  for (const p of providers.values()) {
    if (!p.enabled) continue
    const e = ctx.env.providers.find((x) => x.id === p.id)
    const stored = providerRows.get(p.id)?.default_model_id
    const storedTag = stored ? modelsById.get(stored)?.tag : undefined
    const tag =
      e && (e.modelLocked || !storedTag || !byTag.has(storedTag))
        ? e.model.tag
        : (storedTag ?? (p.id === 'local' ? LOCAL_TAG : undefined))
    const obj = tag !== undefined ? byTag.get(tag) : undefined
    if (obj && obj.name === p.id) {
      defaultByProvider.set(p.id, obj)
      p.defaultModelTag = obj.tag
    }
  }

  // 5. the instance default: SPOOR_EMBEDDING_DEFAULT > instance_settings.embedding > local. An unusable model
  // stays the default; only one that is gone or disabled falls back to local, with a warning.
  const local = (defaultByProvider.get('local') ?? byTag.get(LOCAL_TAG)) as EmbeddingProvider
  let defaultModel = local
  if (ctx.env.defaultProvider !== null) {
    const named = defaultByProvider.get(ctx.env.defaultProvider)
    if (named) defaultModel = named
    else if (ctx.env.defaultProvider !== 'local') {
      warn(
        'default_unusable',
        `SPOOR_EMBEDDING_DEFAULT names provider ${ctx.env.defaultProvider}, which has no enabled default model; new projects get local`,
      )
    }
  } else if (rows.defaultModel) {
    const named = byTag.get(rows.defaultModel)
    if (named) defaultModel = named
    else {
      warn(
        'default_unusable',
        `the instance default model ${rows.defaultModel} is not enabled; new projects get local`,
      )
    }
  }
  if (defaultModel instanceof UnusableModel) {
    warn(
      'default_unusable',
      `the instance default model ${defaultModel.tag} cannot embed right now (${defaultModel.state}); its chunks wait as pending`,
    )
  }

  return {
    generation: rows.generation,
    byTag,
    defaultByProvider,
    defaultModel,
    unusable,
    providers,
    models,
    warnings,
    inputs,
  }
}

// ---- the dynamic registry -----------------------------------------------------------------------------------

export interface DynamicRegistryOptions {
  db: Db
  config: RegistryConfig
  secrets: Secrets
  logger: Logger
  /** The raw environment for the "env set" rule (default `process.env`). */
  rawEnv?: Readonly<Record<string, string | undefined>>
  /** Provider HTTP (tests). */
  fetch?: FetchFn
  /** The DNS lookup of the providers' destination check (tests). */
  lookup?: LookupFn
  /** Provider object factory (tests; default `buildProvider`). */
  build?: BuildProvider
}

/** How often each process compares the generation id (section 6.5). */
export const GENERATION_CHECK_MS = 15_000

/**
 * The registry of ADR-0069. Starts with a snapshot from env alone (so it is usable before the database is), then
 * `reload()` (startup, after the seed) reads the tables. Reloads run one at a time; a reload asked for while one
 * runs is done once after it, so it reads every commit made before it was asked for.
 */
export class DynamicEmbeddingRegistry implements EmbeddingRegistry {
  readonly env: EmbeddingEnv
  readonly #db: Db
  readonly #ctx: SnapshotContext
  readonly #logger: Logger
  #snap: Snapshot
  #running: Promise<void> | null = null
  #next: Promise<void> | null = null
  #timer: ReturnType<typeof setInterval> | null = null

  constructor(opts: DynamicRegistryOptions) {
    this.#db = opts.db
    this.#logger = opts.logger
    this.env = embeddingEnv(opts.config, opts.rawEnv)
    this.#ctx = {
      env: this.env,
      secrets: opts.secrets,
      build: opts.build ?? buildProvider,
      local: { modelDir: opts.config.SPOOR_MODEL_DIR, threads: opts.config.SPOOR_EMBED_THREADS },
      fetch: opts.fetch,
      lookup: opts.lookup,
    }
    this.#snap = buildSnapshot(EMPTY_ROWS, this.#ctx)
  }

  get generation(): string {
    return this.#snap.generation
  }

  get defaultProvider(): EmbeddingProvider {
    return this.#snap.defaultModel
  }

  /** The current snapshot (immutable; the next reload replaces it). */
  get snapshot(): Snapshot {
    return this.#snap
  }

  byName(providerId: string): EmbeddingProvider | undefined {
    return this.#snap.defaultByProvider.get(providerId)
  }

  byTag(tag: string): EmbeddingProvider | undefined {
    return this.#snap.byTag.get(tag)
  }

  list(): EmbeddingProvider[] {
    return [...this.#snap.byTag.values()]
  }

  forSettings(stored: unknown): EmbeddingProvider | undefined {
    return modelForSettings(this, stored)
  }

  /** The snapshot's row of a tag (also env models and the built-in one), for the measured defaults. */
  modelRow(tag: string): ModelRow | undefined {
    return this.#snap.models.get(tag)
  }

  /** Why a tag cannot embed right now, or null when it can (or is not configured at all). */
  stateOf(tag: string): Unusable | null {
    return this.#snap.unusable.get(tag) ?? null
  }

  /**
   * The validation-miss refresh (section 6.5): when the snapshot does not know the model stored settings name,
   * reload synchronously and resolve again before a caller answers 400.
   */
  async forSettingsFresh(stored: unknown): Promise<EmbeddingProvider | undefined> {
    const hit = this.forSettings(stored)
    if (hit) return hit
    await this.#reloadQuietly()
    return this.forSettings(stored)
  }

  /** As `forSettingsFresh`, for a tag. */
  async byTagFresh(tag: string): Promise<EmbeddingProvider | undefined> {
    const hit = this.byTag(tag)
    if (hit) return hit
    await this.#reloadQuietly()
    return this.byTag(tag)
  }

  /** Read the stored config and swap the snapshot. Throws when the database cannot be read (the old one stays). */
  reload(): Promise<void> {
    if (!this.#running) {
      this.#running = this.#load().finally(() => {
        this.#running = null
      })
      return this.#running
    }
    this.#next ??= this.#running
      .catch(() => {})
      .then(() => {
        this.#next = null
        return this.reload()
      })
    return this.#next
  }

  /** Reload when the stored generation id differs from the snapshot's. Never throws; true when it reloaded. */
  async refreshIfStale(): Promise<boolean> {
    try {
      const id = await readEmbeddingGeneration(this.#db)
      if (id === this.#snap.generation) return false
      await this.reload()
      return true
    } catch (err) {
      this.#logger.warn(
        { err: (err as Error).message },
        'embedding config reload failed; keeping the last one',
      )
      return false
    }
  }

  /** Start the periodic generation check (an unref'd timer). */
  start(intervalMs = GENERATION_CHECK_MS): void {
    if (this.#timer) return
    this.#timer = setInterval(() => void this.refreshIfStale(), intervalMs)
    this.#timer.unref?.()
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer)
    this.#timer = null
  }

  /**
   * `SPOOR_EMBEDDING_DEFAULT` naming a provider that is configured neither by env nor in the database: a startup
   * error naming the variable (section 7.2). A configured but unusable provider is not an error.
   */
  missingEnvDefault(): string | null {
    const id = this.env.defaultProvider
    if (id === null || this.#snap.providers.has(id)) return null
    return `SPOOR_EMBEDDING_DEFAULT names embedding provider "${id}", which is not configured (set its env variables or add it under Admin, Embedding)`
  }

  async #load(): Promise<void> {
    const rows = await readConfigRows(this.#db)
    this.#snap = buildSnapshot(rows, this.#ctx, this.#snap, this.#logger)
  }

  async #reloadQuietly(): Promise<void> {
    await this.reload().catch((err: unknown) => {
      this.#logger.warn(
        { err: (err as Error).message },
        'embedding config reload failed; keeping the last one',
      )
    })
  }
}

/** The registry is the reloadable one (runtime.ts runs the seed and the reload only for it). */
export function isDynamicRegistry(r: EmbeddingRegistry): r is DynamicEmbeddingRegistry {
  return r instanceof DynamicEmbeddingRegistry
}
