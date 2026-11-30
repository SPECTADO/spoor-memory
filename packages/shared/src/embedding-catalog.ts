/**
 * Embedding providers and models shared by the server and the web (docs/design/embedding-providers.md sections
 * 5 and 6.1, ADR-0072): the model tag pattern, the provider kinds and ids, the per-kind model name rules, the
 * model options, and the static catalog of known models with their dims, window, prompts and family.
 *
 * A model tag is `<provider id>:<model>[@<variant>]/<dims>`. It is stored in `chunks.model`,
 * `projects.embedding_model` and `embedding_models.tag`, and inlined into vector SQL, so every tag passes
 * `EMBEDDING_TAG_RE` (zod, `assertSafeTag` and, as text, the DB CHECK of `embedding_models.tag`).
 */
import { z } from 'zod'

// ---- tags and ids ---------------------------------------------------------------------------------------

/**
 * The characters a model tag may hold. The same text is the CHECK of `embedding_models.tag` (migration 0015)
 * and the pattern of the server's `assertSafeTag` (auth-and-security.md section 10). Named apart from
 * frontmatter's `TAG_RE` (item tags), which is another thing.
 */
export const EMBEDDING_TAG_RE = /^[A-Za-z0-9:/@._-]+$/
export const EMBEDDING_TAG_MAX = 200

export const embeddingTagSchema = z
  .string()
  .min(1)
  .max(EMBEDDING_TAG_MAX)
  .regex(EMBEDDING_TAG_RE, 'letters, digits and : / @ . _ - only')

/** `${provider}:${model}${variant ? '@' + variant : ''}/${dims}`. Read model and variant from the row, never parse. */
export function embeddingTag(provider: string, model: string, variant: string, dims: number): string {
  return `${provider}:${model}${variant ? `@${variant}` : ''}/${dims}`
}

/**
 * The provider id a tag starts with (`ollama` of `ollama:embeddinggemma/768`), or null. Only the prefix: the
 * model and variant are read from the model row.
 */
export function providerOfTag(tag: string): string | null {
  const i = tag.indexOf(':')
  return i > 0 ? tag.slice(0, i) : null
}

/** The dims at the end of a tag (`…/384`), or null. */
export function dimsOfEmbeddingTag(tag: string): number | null {
  const m = /\/(\d{1,4})$/.exec(tag)
  return m ? Number.parseInt(m[1] as string, 10) : null
}

export const PROVIDER_KINDS = [
  'local',
  'openai',
  'voyage',
  'ollama',
  'cloudflare',
  'gemini',
  'openai_compatible',
] as const
export type ProviderKind = (typeof PROVIDER_KINDS)[number]

/** The four ids of 0.9.1. Each is reserved for the kind of the same name (DB CHECK `embedding_providers_reserved_ids`). */
export const RESERVED_PROVIDER_IDS = ['local', 'openai', 'voyage', 'ollama'] as const

/** A provider id: the tag prefix and `settings.embedding.provider`. Same text as the DB CHECK. */
export const PROVIDER_ID_RE = /^[a-z][a-z0-9-]{0,31}$/
export const providerIdSchema = z
  .string()
  .regex(PROVIDER_ID_RE, 'a lower-case letter, then letters, digits or -')

/** True when `id` may be used for a provider of `kind` (a reserved id only for its own kind). */
export function providerIdAllowed(id: string, kind: ProviderKind): boolean {
  return (
    PROVIDER_ID_RE.test(id) && (!(RESERVED_PROVIDER_IDS as readonly string[]).includes(id) || id === kind)
  )
}

/** Where chunk text goes: in process, a server the operator runs, or a vendor's cloud (UI warnings). */
export type ProviderHostClass = 'builtin' | 'self_hosted' | 'vendor'

// ---- model names, variants and options ------------------------------------------------------------------

/** `^([a-z0-9._-]{1,32})?$`: the tag's `@variant` (dtype, pooling, or an admin's `v2`). Same text as the DB CHECK. */
export const MODEL_VARIANT_RE = /^([a-z0-9._-]{1,32})?$/
export const MODEL_NAME_MAX = 160
/** Cloudflare Workers AI model ids (`@cf/baai/bge-m3`); a `..` segment is refused on top (section 4.3). */
export const CLOUDFLARE_MODEL_RE = /^@cf\/[a-z0-9-]+\/[A-Za-z0-9._-]+$/
/** Gemini model names (`gemini-embedding-001`); the `models/` prefix is added by the provider. */
export const GEMINI_MODEL_RE = /^[a-z0-9][a-z0-9.-]{0,79}$/
/** Cloudflare account ids. */
export const CLOUDFLARE_ACCOUNT_ID_RE = /^[0-9a-f]{32}$/

/**
 * Why a model name is not allowed for a provider kind, or null when it is. Every name uses tag characters only
 * and has no `@` (the `@` starts the variant), except Cloudflare's own `@cf/` prefix; Cloudflare and Gemini
 * names also follow their API's pattern, so a name can never point a request at another endpoint.
 */
export function modelNameIssue(kind: ProviderKind, model: string): string | null {
  if (model.length < 1 || model.length > MODEL_NAME_MAX) return `1 to ${MODEL_NAME_MAX} characters`
  if (!EMBEDDING_TAG_RE.test(model)) return 'letters, digits and : / . _ - only'
  if (kind === 'cloudflare') {
    if (!CLOUDFLARE_MODEL_RE.test(model) || /(^|\/)\.\.(\/|$)/.test(model)) {
      return 'a Workers AI model id such as @cf/baai/bge-m3'
    }
    return null
  }
  if (model.includes('@')) return 'no @ (a variant is given apart)'
  if (kind === 'gemini' && !GEMINI_MODEL_RE.test(model))
    return 'a Gemini model name such as gemini-embedding-001'
  return null
}

/**
 * Per-model request options, stored on the model row (immutable with it). `send_dimensions`: send the row's dims
 * (`dimensions`, `output_dimension`, `outputDimensionality`). `pooling`: Cloudflare BGE v1.5 (`cls` is the tag's
 * variant). `request_format`: Cloudflare's body shape. `task_type_*`: Gemini task types.
 */
export const embeddingModelOptionsSchema = z.strictObject({
  send_dimensions: z.boolean().optional(),
  pooling: z.enum(['cls', 'mean']).optional(),
  request_format: z.enum(['text', 'input', 'contexts']).optional(),
  task_type_query: z
    .string()
    .regex(/^[A-Z_]{1,40}$/)
    .optional(),
  task_type_passage: z
    .string()
    .regex(/^[A-Z_]{1,40}$/)
    .optional(),
})
export type EmbeddingModelOptions = z.infer<typeof embeddingModelOptionsSchema>

// ---- the catalog (section 6.1) ---------------------------------------------------------------------------

export interface CatalogModel {
  /** `<kind>/<name>`, e.g. `ollama/embeddinggemma`. Stored on the model row as `catalog_key`. */
  key: string
  kind: ProviderKind
  /** As sent to the API. */
  model: string
  /** `cls` for Cloudflare BGE v1.5, `q8` for the built-in model; none otherwise. */
  variant?: string
  /** Spoor's default width (at most 2000). */
  dims: number
  /** Every width the API accepts for this model, `dims` first. A width other than `dims` needs `send_dimensions`. */
  dims_options?: number[]
  max_input_tokens: number
  query_prefix: string
  passage_prefix: string
  options?: EmbeddingModelOptions
  /** Stored on the model row; with kind and dims the key of the measured dedupe and recall defaults (section 6.2). */
  family: string
  multilingual: boolean
  label: string
  /** Ollama: the approximate download in MB, shown before a pull. */
  download_mb?: number
  deprecated?: boolean
  notes?: string
}

const GEMMA_QUERY = 'task: search result | query: '
const GEMMA_PASSAGE = 'title: none | text: '
const NOMIC_QUERY = 'search_query: '
const NOMIC_PASSAGE = 'search_document: '
const BGE_QUERY = 'Represent this sentence for searching relevant passages: '
const QWEN3_QUERY =
  'Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: '

/**
 * The models Spoor knows for 0.10.0. Values marked † in the design are not on the provider's docs page; the test
 * embed of section 6.3 checks the width when a model is enabled. `openai_compatible` has no entries: its models
 * are always custom.
 */
export const EMBEDDING_CATALOG: readonly CatalogModel[] = [
  {
    key: 'local/multilingual-e5-small',
    kind: 'local',
    model: 'Xenova/multilingual-e5-small',
    variant: 'q8',
    dims: 384,
    max_input_tokens: 512,
    query_prefix: 'query: ',
    passage_prefix: 'passage: ',
    family: 'multilingual-e5-small',
    multilingual: true,
    label: 'multilingual-e5-small',
  },
  {
    key: 'openai/text-embedding-3-small',
    kind: 'openai',
    model: 'text-embedding-3-small',
    dims: 1536,
    dims_options: [1536, 1024, 512],
    max_input_tokens: 8191,
    query_prefix: '',
    passage_prefix: '',
    options: { send_dimensions: true },
    family: 'text-embedding-3-small',
    multilingual: true,
    label: 'text-embedding-3-small',
  },
  {
    key: 'openai/text-embedding-3-large',
    kind: 'openai',
    model: 'text-embedding-3-large',
    dims: 1536,
    dims_options: [1536, 1024],
    max_input_tokens: 8191,
    query_prefix: '',
    passage_prefix: '',
    options: { send_dimensions: true },
    family: 'text-embedding-3-large',
    multilingual: true,
    label: 'text-embedding-3-large',
    notes: 'Native width 3072 is above the 2000 Spoor stores; the dimensions are always sent.',
  },
  {
    key: 'voyage/voyage-3.5',
    kind: 'voyage',
    model: 'voyage-3.5',
    dims: 1024,
    dims_options: [1024, 512, 256],
    max_input_tokens: 32000,
    query_prefix: '',
    passage_prefix: '',
    options: { send_dimensions: true },
    family: 'voyage-3.5',
    multilingual: true,
    label: 'voyage-3.5',
    notes: 'Queries and passages are marked with input_type.',
  },
  {
    key: 'voyage/voyage-3.5-lite',
    kind: 'voyage',
    model: 'voyage-3.5-lite',
    dims: 1024,
    dims_options: [1024, 512, 256],
    max_input_tokens: 32000,
    query_prefix: '',
    passage_prefix: '',
    options: { send_dimensions: true },
    family: 'voyage-3.5-lite',
    multilingual: true,
    label: 'voyage-3.5-lite',
    notes: 'Queries and passages are marked with input_type.',
  },
  {
    key: 'ollama/embeddinggemma',
    kind: 'ollama',
    model: 'embeddinggemma',
    dims: 768,
    dims_options: [768, 512, 256, 128],
    max_input_tokens: 2048,
    query_prefix: GEMMA_QUERY,
    passage_prefix: GEMMA_PASSAGE,
    family: 'embeddinggemma',
    multilingual: true,
    label: 'EmbeddingGemma 300M',
    download_mb: 620,
  },
  {
    key: 'ollama/nomic-embed-text',
    kind: 'ollama',
    model: 'nomic-embed-text',
    dims: 768,
    max_input_tokens: 2048,
    query_prefix: NOMIC_QUERY,
    passage_prefix: NOMIC_PASSAGE,
    family: 'nomic-embed-text',
    multilingual: false,
    label: 'nomic-embed-text',
    download_mb: 270,
  },
  {
    key: 'ollama/nomic-embed-text-v2-moe',
    kind: 'ollama',
    model: 'nomic-embed-text-v2-moe',
    dims: 768,
    max_input_tokens: 512,
    query_prefix: NOMIC_QUERY,
    passage_prefix: NOMIC_PASSAGE,
    family: 'nomic-embed-text-v2-moe',
    multilingual: true,
    label: 'nomic-embed-text v2 MoE',
    download_mb: 960,
  },
  {
    key: 'ollama/bge-m3',
    kind: 'ollama',
    model: 'bge-m3',
    dims: 1024,
    max_input_tokens: 8192,
    query_prefix: '',
    passage_prefix: '',
    family: 'bge-m3',
    multilingual: true,
    label: 'BGE-M3',
    download_mb: 1200,
  },
  {
    key: 'ollama/mxbai-embed-large',
    kind: 'ollama',
    model: 'mxbai-embed-large',
    dims: 1024,
    max_input_tokens: 512,
    query_prefix: BGE_QUERY,
    passage_prefix: '',
    family: 'mxbai-embed-large',
    multilingual: false,
    label: 'mxbai-embed-large',
    download_mb: 670,
  },
  {
    key: 'ollama/qwen3-embedding-0.6b',
    kind: 'ollama',
    model: 'qwen3-embedding:0.6b',
    dims: 1024,
    max_input_tokens: 8192,
    query_prefix: QWEN3_QUERY,
    passage_prefix: '',
    family: 'qwen3-embedding-0.6b',
    multilingual: true,
    label: 'Qwen3-Embedding 0.6B',
    download_mb: 640,
  },
  {
    key: 'cloudflare/bge-m3',
    kind: 'cloudflare',
    model: '@cf/baai/bge-m3',
    dims: 1024,
    max_input_tokens: 8192,
    query_prefix: '',
    passage_prefix: '',
    options: { request_format: 'text' },
    family: 'bge-m3',
    multilingual: true,
    label: 'BGE-M3',
    notes: 'The model takes 60,000 tokens; Spoor chunks are at most 400.',
  },
  {
    key: 'cloudflare/bge-small-en-v1.5',
    kind: 'cloudflare',
    model: '@cf/baai/bge-small-en-v1.5',
    variant: 'cls',
    dims: 384,
    max_input_tokens: 512,
    query_prefix: BGE_QUERY,
    passage_prefix: '',
    options: { request_format: 'text', pooling: 'cls' },
    family: 'bge-small-en-v1.5-cls',
    multilingual: false,
    label: 'BGE small EN v1.5 (cls)',
  },
  {
    key: 'cloudflare/bge-base-en-v1.5',
    kind: 'cloudflare',
    model: '@cf/baai/bge-base-en-v1.5',
    variant: 'cls',
    dims: 768,
    max_input_tokens: 512,
    query_prefix: BGE_QUERY,
    passage_prefix: '',
    options: { request_format: 'text', pooling: 'cls' },
    family: 'bge-base-en-v1.5-cls',
    multilingual: false,
    label: 'BGE base EN v1.5 (cls)',
  },
  {
    key: 'cloudflare/bge-large-en-v1.5',
    kind: 'cloudflare',
    model: '@cf/baai/bge-large-en-v1.5',
    variant: 'cls',
    dims: 1024,
    max_input_tokens: 512,
    query_prefix: BGE_QUERY,
    passage_prefix: '',
    options: { request_format: 'text', pooling: 'cls' },
    family: 'bge-large-en-v1.5-cls',
    multilingual: false,
    label: 'BGE large EN v1.5 (cls)',
  },
  {
    key: 'cloudflare/embeddinggemma-2',
    kind: 'cloudflare',
    model: '@cf/google/embeddinggemma-2',
    dims: 768,
    dims_options: [768, 512, 256, 128],
    max_input_tokens: 8192,
    query_prefix: GEMMA_QUERY,
    passage_prefix: GEMMA_PASSAGE,
    options: { request_format: 'input' },
    family: 'embeddinggemma-2',
    multilingual: true,
    label: 'EmbeddingGemma 2',
  },
  {
    key: 'cloudflare/qwen3-embedding-0.6b',
    kind: 'cloudflare',
    model: '@cf/qwen/qwen3-embedding-0.6b',
    dims: 1024,
    max_input_tokens: 8192,
    query_prefix: QWEN3_QUERY,
    passage_prefix: '',
    options: { request_format: 'text' },
    family: 'qwen3-embedding-0.6b',
    multilingual: true,
    label: 'Qwen3-Embedding 0.6B',
  },
  {
    key: 'gemini/gemini-embedding-001',
    kind: 'gemini',
    model: 'gemini-embedding-001',
    dims: 768,
    dims_options: [768, 1536],
    max_input_tokens: 2048,
    query_prefix: '',
    passage_prefix: '',
    options: {
      send_dimensions: true,
      task_type_query: 'RETRIEVAL_QUERY',
      task_type_passage: 'RETRIEVAL_DOCUMENT',
    },
    family: 'gemini-embedding-001',
    multilingual: true,
    label: 'gemini-embedding-001',
    notes: 'The default width 3072 is above the 2000 Spoor stores; outputDimensionality is always sent.',
  },
  {
    key: 'gemini/gemini-embedding-2',
    kind: 'gemini',
    model: 'gemini-embedding-2',
    dims: 768,
    dims_options: [768, 1536],
    max_input_tokens: 8192,
    query_prefix: GEMMA_QUERY,
    passage_prefix: GEMMA_PASSAGE,
    options: { send_dimensions: true },
    family: 'gemini-embedding-2',
    multilingual: true,
    label: 'gemini-embedding-2',
  },
]

/** `hf.co/org/EmbeddingGemma:300m` -> `embeddinggemma`: the name without registry path and `:tag`, lower case. */
export function ollamaModelFamily(model: string): string {
  const last = model.slice(model.lastIndexOf('/') + 1)
  const colon = last.indexOf(':')
  return (colon === -1 ? last : last.slice(0, colon)).toLowerCase()
}

/** An Ollama name without a `:tag` means `:latest`. */
function ollamaFullName(model: string): string {
  const last = model.slice(model.lastIndexOf('/') + 1)
  return (last.includes(':') ? model : `${model}:latest`).toLowerCase()
}

/** The catalog entry with this key. */
export function catalogByKey(key: string): CatalogModel | undefined {
  return EMBEDDING_CATALOG.find((e) => e.key === key)
}

/**
 * The catalog entry of a model on a provider kind. For `ollama` an exact name wins (`qwen3-embedding:0.6b`,
 * `embeddinggemma` = `embeddinggemma:latest`); else the entry whose family (`ollamaModelFamily`) matches, so
 * `embeddinggemma:300m` and `hf.co/org/EmbeddingGemma:300m` get embeddinggemma's prompts and window as in 0.9.1.
 * Every other kind needs the same model name. `openai_compatible` has no entries.
 */
export function catalogFor(kind: ProviderKind, model: string): CatalogModel | undefined {
  const ofKind = EMBEDDING_CATALOG.filter((e) => e.kind === kind)
  if (kind !== 'ollama') return ofKind.find((e) => e.model === model)
  const full = ollamaFullName(model)
  const exact = ofKind.find((e) => ollamaFullName(e.model) === full)
  if (exact) return exact
  const family = ollamaModelFamily(model)
  return ofKind.find((e) => ollamaModelFamily(e.model) === family)
}

/** The window and prompts of an Ollama model no catalog entry knows (0.9.1's `UNKNOWN` profile). */
export const UNKNOWN_MODEL_PROFILE = { max_input_tokens: 512, query_prefix: '', passage_prefix: '' } as const
