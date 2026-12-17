/**
 * The env layer of the embedding configuration (docs/design/embedding-providers.md section 7.2, ADR-0066).
 *
 * For every field: env (set and non-empty) > database > built-in default. "Set" is read from the RAW environment
 * (`process.env`, or the `<NAME>_FILE` variant), never from the parsed config: the zod defaults of
 * `SPOOR_OPENAI_EMBED_MODEL`/`_DIMS` and `SPOOR_OLLAMA_EMBED_MODEL`/`_DIMS` are the built-in layer. They still give
 * the 0.9.1 tags, and they lock nothing.
 *
 * Env values are an in-memory overlay applied by the registry's `reload()`; they are never written to the
 * database. The seed (seed.ts) only inserts the rows that must exist.
 */
import {
  catalogFor,
  type EmbeddingModelOptions,
  embeddingTag,
  ollamaModelFamily,
  type ProviderConfig,
  trimEndChar,
  UNKNOWN_MODEL_PROFILE,
} from '@spoor/shared'
import type { Config } from '../../../config.js'

/** The config fields the env layer reads (the parsed values; "set" comes from the raw env). */
export type EmbeddingEnvConfig = Pick<
  Config,
  | 'SPOOR_EMBEDDING_DEFAULT'
  | 'SPOOR_OPENAI_API_KEY'
  | 'SPOOR_OPENAI_EMBED_MODEL'
  | 'SPOOR_OPENAI_EMBED_DIMS'
  | 'SPOOR_VOYAGE_API_KEY'
  | 'SPOOR_VOYAGE_EMBED_MODEL'
  | 'SPOOR_VOYAGE_EMBED_DIMS'
  | 'SPOOR_OLLAMA_URL'
  | 'SPOOR_OLLAMA_EMBED_MODEL'
  | 'SPOOR_OLLAMA_EMBED_DIMS'
> &
  Partial<Pick<Config, 'SPOOR_OLLAMA_AUTO_PULL'>>

type RawEnv = Readonly<Record<string, string | undefined>>

/** The fields env can lock. The API answers `locked_by: <ENV_VAR>` and a PATCH of them is 409 `env_locked`. */
export type LockableField = 'enabled' | 'secret' | 'base_url' | 'auto_pull' | 'default_model'

/** The three ids 0.9.1 configured from env (each reserved for its own kind). */
export type EnvProviderId = 'openai' | 'voyage' | 'ollama'

export interface EnvModel {
  model: string
  dims: number
  /** Exactly what 0.9.1 computed: `<id>:<model>/<dims>`, no variant. */
  tag: string
}

/** One provider env enables. */
export interface EnvProvider {
  readonly id: EnvProviderId
  readonly kind: EnvProviderId
  /** The non-secret fields env sets (`base_url`, `auto_pull`); they win over the stored config. */
  readonly config: ProviderConfig
  /** The key from env. A function, so the plaintext never ends up in a serialised object or a log line. */
  readonly secret: () => string | null
  /** The env model (from env, or from the zod defaults that are the built-in layer). */
  readonly model: EnvModel
  /**
   * Env names the model (the model or dims variable is set): the env model is the provider's default model and
   * cannot be changed or disabled. Otherwise it is the default only while the database names none.
   */
  readonly modelLocked: boolean
  /** Field → the env variable that locks it. */
  readonly locked: Readonly<Partial<Record<LockableField, string>>>
}

export interface EmbeddingEnv {
  readonly providers: readonly EnvProvider[]
  /** `SPOOR_EMBEDDING_DEFAULT` when set and non-empty: it locks the instance default. */
  readonly defaultProvider: string | null
}

const nonEmpty = (v: string | undefined): boolean => v !== undefined && v !== ''

/** Set in the raw environment: the variable or its `_FILE` variant, non-empty. */
export function envSet(raw: RawEnv, name: string): boolean {
  return nonEmpty(raw[name]) || nonEmpty(raw[`${name}_FILE`])
}

/** The env layer from the parsed config and the raw environment (default `process.env`). */
export function embeddingEnv(config: EmbeddingEnvConfig, raw: RawEnv = process.env): EmbeddingEnv {
  const providers: EnvProvider[] = []
  const openaiKey = config.SPOOR_OPENAI_API_KEY
  if (openaiKey) {
    const modelLocked = envSet(raw, 'SPOOR_OPENAI_EMBED_MODEL') || envSet(raw, 'SPOOR_OPENAI_EMBED_DIMS')
    providers.push({
      id: 'openai',
      kind: 'openai',
      config: {},
      secret: () => openaiKey,
      model: envModel('openai', config.SPOOR_OPENAI_EMBED_MODEL, config.SPOOR_OPENAI_EMBED_DIMS),
      modelLocked,
      locked: {
        enabled: 'SPOOR_OPENAI_API_KEY',
        secret: 'SPOOR_OPENAI_API_KEY',
        ...(modelLocked
          ? { default_model: lockName(raw, 'SPOOR_OPENAI_EMBED_MODEL', 'SPOOR_OPENAI_EMBED_DIMS') }
          : {}),
      },
    })
  }
  const voyageKey = config.SPOOR_VOYAGE_API_KEY
  if (voyageKey && config.SPOOR_VOYAGE_EMBED_MODEL && config.SPOOR_VOYAGE_EMBED_DIMS) {
    // both are required with the key (config.ts), so env always names the voyage model
    providers.push({
      id: 'voyage',
      kind: 'voyage',
      config: {},
      secret: () => voyageKey,
      model: envModel('voyage', config.SPOOR_VOYAGE_EMBED_MODEL, config.SPOOR_VOYAGE_EMBED_DIMS),
      modelLocked: true,
      locked: {
        enabled: 'SPOOR_VOYAGE_API_KEY',
        secret: 'SPOOR_VOYAGE_API_KEY',
        default_model: 'SPOOR_VOYAGE_EMBED_MODEL',
      },
    })
  }
  if (config.SPOOR_OLLAMA_URL) {
    const modelLocked = envSet(raw, 'SPOOR_OLLAMA_EMBED_MODEL') || envSet(raw, 'SPOOR_OLLAMA_EMBED_DIMS')
    const autoPull = config.SPOOR_OLLAMA_AUTO_PULL
    providers.push({
      id: 'ollama',
      kind: 'ollama',
      config: {
        base_url: trimEndChar(config.SPOOR_OLLAMA_URL, '/'),
        ...(autoPull !== undefined ? { auto_pull: autoPull } : {}),
      },
      secret: () => null,
      model: envModel('ollama', config.SPOOR_OLLAMA_EMBED_MODEL, config.SPOOR_OLLAMA_EMBED_DIMS),
      modelLocked,
      locked: {
        enabled: 'SPOOR_OLLAMA_URL',
        base_url: 'SPOOR_OLLAMA_URL',
        ...(autoPull !== undefined ? { auto_pull: 'SPOOR_OLLAMA_AUTO_PULL' } : {}),
        ...(modelLocked
          ? { default_model: lockName(raw, 'SPOOR_OLLAMA_EMBED_MODEL', 'SPOOR_OLLAMA_EMBED_DIMS') }
          : {}),
      },
    })
  }
  const def = config.SPOOR_EMBEDDING_DEFAULT
  return { providers, defaultProvider: def !== undefined && def !== '' ? def : null }
}

const lockName = (raw: RawEnv, model: string, dims: string): string => (envSet(raw, model) ? model : dims)

function envModel(id: EnvProviderId, model: string, dims: number): EnvModel {
  return { model, dims, tag: embeddingTag(id, model, '', dims) }
}

/** The identity fields of an env model row: what the seed inserts and what the registry builds from. */
export interface EnvModelProfile {
  family: string | null
  catalog_key: string | null
  label: string
  max_input_tokens: number
  query_prefix: string
  passage_prefix: string
  options: EmbeddingModelOptions
}

/** The Ollama families 0.9.1's `PROFILES` table knew (ollama.ts); every other name had no prompt and 512 tokens. */
const OLLAMA_PROFILED_FAMILIES: ReadonlySet<string> = new Set([
  'embeddinggemma',
  'nomic-embed-text',
  'nomic-embed-text-v2-moe',
])

/**
 * The row values of an env model, chosen so the upgrade from 0.9.1 changes nothing (embedding-providers.md
 * sections 7.3 and 14): the same prompts, the same window and the same request options as 0.9.1's classes.
 *
 * - `ollama`: the catalog entry only for the three families 0.9.1 had prompts for (matched by
 *   `ollamaModelFamily`, so `embeddinggemma:300m` and `hf.co/org/EmbeddingGemma:300m` count). Every other name
 *   keeps 0.9.1's profile, no prompt and 512 tokens, even when the catalog now knows better (bge-m3,
 *   mxbai-embed-large, qwen3-embedding): another query prompt would change recall, and another window would
 *   change the chunker. The family is the name-based one (section 6.2).
 * - `openai`: 8191 tokens, `dimensions` sent for the text-embedding-3 family only (as 0.9.1).
 * - `voyage`: 32000 tokens, `output_dimension` always sent (as 0.9.1).
 */
export function envModelProfile(kind: EnvProviderId, model: string, dims: number): EnvModelProfile {
  const entry = catalogFor(kind, model)
  if (kind === 'ollama') {
    const family = ollamaModelFamily(model)
    const legacy =
      entry && OLLAMA_PROFILED_FAMILIES.has(family) && entry.family === family ? entry : undefined
    return {
      family: legacy?.family ?? family,
      catalog_key: legacy && legacy.dims === dims ? legacy.key : null,
      label: legacy?.label ?? '',
      max_input_tokens: legacy?.max_input_tokens ?? UNKNOWN_MODEL_PROFILE.max_input_tokens,
      query_prefix: legacy?.query_prefix ?? UNKNOWN_MODEL_PROFILE.query_prefix,
      passage_prefix: legacy?.passage_prefix ?? UNKNOWN_MODEL_PROFILE.passage_prefix,
      options: {},
    }
  }
  const exact = entry && entry.dims === dims ? entry : undefined
  const sendDims = kind === 'voyage' || model.startsWith('text-embedding-3')
  return {
    family: entry?.family ?? null,
    catalog_key: exact?.key ?? null,
    label: entry?.label ?? '',
    max_input_tokens: kind === 'voyage' ? 32000 : 8191,
    query_prefix: '',
    passage_prefix: '',
    options: sendDims ? { send_dimensions: true } : {},
  }
}
