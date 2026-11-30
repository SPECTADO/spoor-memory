/**
 * The common base of the providers built from a model row (docs/design/embedding-providers.md sections 4.1 to
 * 4.3): `OpenAICompatibleProvider`, `CloudflareProvider` and `GeminiProvider`. A provider object is built from
 * three inputs, the effective provider config (env over DB, section 7), the model row and the decrypted secret,
 * and holds no reference to the database. The secret lives in a `#private` field, so `JSON.stringify` and pino
 * never see it.
 */
import type { EmbeddingModelOptions, ProviderConfig } from '@spoor/shared'
import type { EmbeddingProvider, EmbedOptions, ProviderHostClass, ProviderKind } from '../../../ports.js'
import { ProviderError, type SanitizeContext } from './errors.js'
import { assertOutboundUrl, embeddingResponseCap, type LookupFn } from './http.js'
import { batches, type FetchFn, fallbackCount, postJson, providerTag } from './util.js'

/** The identity of one enabled model (the `embedding_models` columns a provider needs). */
export interface ProviderModelRow {
  model: string
  /** The tag's `@variant` (`cls` for Cloudflare BGE v1.5); '' for none. */
  variant: string
  dims: number
  maxInputTokens: number
  queryPrefix: string
  passagePrefix: string
  options: EmbeddingModelOptions
  /** A catalog entry may lower the kind's `batch.max` (section 3.5); never raises it. */
  batchMax?: number
}

/** Everything a provider object is built from. */
export interface ProviderModelInput {
  /** The provider id: the tag prefix (`openai`, `lmstudio`, `cf`). */
  providerId: string
  /** The effective config (env over DB). */
  config: ProviderConfig
  row: ProviderModelRow
  /** The decrypted secret, or null when the provider has none. */
  secret: string | null
  fetch?: FetchFn
  /** For tests: the DNS lookup of the per-request destination check. */
  lookup?: LookupFn
}

/** A model row or provider config a provider object cannot be built from (the registry lists it as unusable). */
export class ProviderConfigError extends Error {
  readonly code = 'invalid_config'
  constructor(message: string) {
    super(message)
    this.name = 'ProviderConfigError'
  }
}

export type EmbedRole = 'query' | 'passage'

/** Per-kind constants (section 3.5). */
export interface KindLimits {
  batch: { initial: number; max: number }
  /** `base + perInput × n`, at most `cap`. */
  timeout: { base: number; perInput: number; cap: number }
  coldTimeoutMs: number
  testTimeoutMs: number
}

/** openai, voyage, gemini and cloudflare: vendors keep their models loaded, so the cold timeout adds nothing. */
export const VENDOR_TIMEOUT = { base: 30_000, perInput: 250, cap: 90_000 } as const

export abstract class RowProvider implements EmbeddingProvider {
  abstract readonly kind: ProviderKind
  readonly name: string
  readonly remote = true
  abstract readonly hostClass: ProviderHostClass
  readonly model: string
  readonly variant: string
  readonly dims: number
  readonly tag: string
  readonly maxInputTokens: number
  readonly batch: { readonly initial: number; readonly max: number }
  readonly coldTimeoutMs: number
  readonly testTimeoutMs: number
  readonly #timeout: KindLimits['timeout']
  readonly #secret: string | null
  readonly #queryPrefix: string
  readonly #passagePrefix: string
  protected readonly options: EmbeddingModelOptions
  protected readonly config: ProviderConfig
  protected readonly fetchFn: FetchFn
  readonly #lookup: LookupFn | undefined

  protected constructor(input: ProviderModelInput, limits: KindLimits) {
    const { row } = input
    if (!Number.isInteger(row.dims) || row.dims < 1 || row.dims > 2000) {
      throw new ProviderConfigError(`dims must be from 1 to 2000, not ${row.dims}`)
    }
    this.name = input.providerId
    this.model = row.model
    this.variant = row.variant
    this.dims = row.dims
    this.tag = providerTag(input.providerId, row.model, row.variant, row.dims)
    this.maxInputTokens = row.maxInputTokens
    const max = Math.max(1, Math.min(limits.batch.max, row.batchMax ?? limits.batch.max))
    this.batch = { initial: Math.min(limits.batch.initial, max), max }
    this.coldTimeoutMs = limits.coldTimeoutMs
    this.testTimeoutMs = limits.testTimeoutMs
    this.#timeout = limits.timeout
    const secret = input.secret?.trim()
    this.#secret = secret ? secret : null
    this.#queryPrefix = row.queryPrefix
    this.#passagePrefix = row.passagePrefix
    this.options = row.options ?? {}
    this.config = input.config
    this.fetchFn = input.fetch ?? ((url, init) => fetch(url, init))
    this.#lookup = input.lookup
  }

  /** The secret, for the subclass's auth header only. */
  protected get secret(): string | null {
    return this.#secret
  }

  timeoutMs(inputs: number): number {
    const t = this.#timeout
    return Math.min(t.base + t.perInput * inputs, t.cap)
  }

  /** No network call: only that the secret the kind needs is there (a provider that is down must not fail /healthz). */
  async ready(): Promise<void> {
    if (this.secretRequired && !this.#secret) {
      throw new ProviderError('secret_unavailable', `the ${this.kind} provider has no API key`)
    }
  }

  protected abstract readonly secretRequired: boolean

  /**
   * No remote tokenizer (section 4.4): `chars / 3` for windows of at least 2048 tokens, else the conservative
   * one-per-code-point count, so a chunk always fits.
   */
  countTokens(text: string): number {
    return this.maxInputTokens >= 2048 ? Math.ceil(text.length / 3) : fallbackCount(text)
  }

  async embedQuery(text: string, opts: EmbedOptions = {}): Promise<Float32Array> {
    const signal = opts.signal ?? AbortSignal.timeout(this.timeoutMs(1))
    const [v] = await this.request([this.#queryPrefix + text], 'query', signal)
    return v as Float32Array
  }

  /** One request for up to `batch.max` texts (one job batch); more are split, all under the one signal. */
  async embedPassages(texts: string[], opts: EmbedOptions = {}): Promise<Float32Array[]> {
    const signal = opts.signal ?? AbortSignal.timeout(this.timeoutMs(Math.min(texts.length, this.batch.max)))
    const out: Float32Array[] = []
    for (const b of batches(texts, this.batch.max)) {
      out.push(
        ...(await this.request(
          b.map((t) => this.#passagePrefix + t),
          'passage',
          signal,
        )),
      )
    }
    return out
  }

  /** One HTTP request for `texts` (prefixes already applied); vectors checked, normalised, in input order. */
  protected abstract request(texts: string[], role: EmbedRole, signal: AbortSignal): Promise<Float32Array[]>

  /** What error texts are cleaned of (section 3.6): the secret, `baseUrl` and its host. */
  protected sanitizeContext(baseUrl: string): SanitizeContext {
    return { secrets: [this.#secret], baseUrl, providerId: this.name }
  }

  /**
   * The destination check before each request (section 9.5, with a DNS lookup), then one JSON `POST`. Every
   * failure is a `ProviderError`.
   */
  protected async post(
    url: string,
    headers: Record<string, string>,
    body: unknown,
    n: number,
    signal: AbortSignal,
    sanitizeBase: string,
  ): Promise<unknown> {
    await assertOutboundUrl(url, {
      resolve: true,
      // `headers` holds only the auth header, when there is a secret
      withSecret: Object.keys(headers).length > 0,
      allowPlainHttp: this.config.allow_plain_http === true,
      ...(this.#lookup ? { lookup: this.#lookup } : {}),
    })
    return postJson(this.fetchFn, {
      url,
      headers: { 'content-type': 'application/json', ...headers },
      body,
      signal,
      cap: embeddingResponseCap(n, this.dims),
      sanitize: this.sanitizeContext(sanitizeBase),
    })
  }
}

/**
 * `[{index?, embedding}]` into the embeddings in input order: `index` decides the place when every entry has one;
 * a repeated or out-of-range index is `bad_response`. Count and width are checked by the caller (`checkVectors`).
 */
export function orderByIndex(rows: unknown[], n: number): unknown[] {
  const hasIndex = rows.every((r) => typeof (r as { index?: unknown } | null)?.index === 'number')
  if (!hasIndex) return rows.map((r) => (r as { embedding?: unknown } | null)?.embedding)
  if (rows.length !== n) return rows.map((r) => (r as { embedding?: unknown }).embedding)
  const ordered: unknown[] = new Array(n)
  for (const row of rows) {
    const r = row as { index: number; embedding?: unknown }
    if (!Number.isInteger(r.index) || r.index < 0 || r.index >= n || ordered[r.index] !== undefined) {
      throw new ProviderError('bad_response', 'the response has vectors out of order')
    }
    ordered[r.index] = r.embedding ?? null
  }
  return ordered
}
