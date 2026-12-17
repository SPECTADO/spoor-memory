/**
 * Embeddings from an Ollama server over `fetch` (ADR-0026, docs/design/embedding-providers.md section 4.3).
 * Chunk text goes to the provider's `base_url` and nowhere else. Ollama applies no task prompt of its own, so the
 * prefixes a model was trained with come from the model row (filled from the catalog, section 6.1) and are added
 * here, as the local provider does for e5. An optional bearer key covers an Ollama behind an authenticating proxy
 * or ollama.com; it is kept in a `#private` field and never serialised.
 */
import { trimEndChar } from '@spoor/shared'
import type { EmbeddingProvider, EmbedOptions } from '../../../ports.js'
import { classifyNetwork } from './errors.js'
import { assertOutboundUrl, embeddingResponseCap, type LookupFn } from './http.js'
import { catalogModelRow, type ModelRowInput, sendsDimensions } from './model-input.js'
import {
  batches,
  checkVectors,
  type FetchFn,
  fallbackCount,
  postJson,
  providerTag,
  raceSignal,
} from './util.js'

/** Moved to @spoor/shared with the catalog (section 4.2); re-exported for existing imports. */
export { ollamaModelFamily } from '@spoor/shared'

/** The effective provider config (env over DB, section 7) of an `ollama` provider. */
export interface OllamaProviderConfig {
  /** The provider id (`ollama`, or another id of kind `ollama`): the tag prefix. */
  readonly id: string
  readonly baseUrl: string
  /** Sent as `keep_alive` when set: `-1`, `0`, or a duration such as `30m`. */
  readonly keepAlive?: string
  readonly allowPlainHttp?: boolean
}

export interface OllamaProviderInput {
  readonly provider: OllamaProviderConfig
  readonly model: ModelRowInput
  /** The decrypted bearer key, when one is configured. */
  readonly secret?: string | null
  readonly fetch?: FetchFn
  /** DNS lookup of the destination check before each request (tests). */
  readonly lookup?: LookupFn
  /** Gets Ollama's `load_duration` of a request that loaded the model (debug level). */
  readonly logger?: { debug: (obj: object, msg: string) => void }
}

/** The 0.9.1 env shape (`SPOOR_OLLAMA_URL`, `…_EMBED_MODEL`, `…_EMBED_DIMS`): provider `ollama`, catalog row. */
export interface OllamaEnvOptions {
  readonly baseUrl: string
  readonly model: string
  readonly dims: number
  readonly fetch?: FetchFn
}

interface EmbedResponse {
  embeddings?: unknown
  load_duration?: unknown
}

/** `keep_alive` as Ollama parses it: a bare number means seconds, a string needs a unit (`-1` alone would not). */
export function ollamaKeepAlive(value: string): string | number {
  return /^-?\d+$/.test(value) ? Number(value) : value
}

function isRowInput(opts: OllamaProviderInput | OllamaEnvOptions): opts is OllamaProviderInput {
  return typeof opts.model === 'object'
}

export class OllamaProvider implements EmbeddingProvider {
  readonly name: string
  readonly kind = 'ollama' as const
  readonly remote = true
  readonly hostClass = 'self_hosted' as const
  readonly batch = { initial: 8, max: 32 }
  /** A cold Ollama loads the model before it answers. */
  readonly coldTimeoutMs = 120_000
  readonly testTimeoutMs = 120_000
  readonly model: string
  readonly variant: string
  readonly dims: number
  readonly maxInputTokens: number
  readonly tag: string
  /** Ollama's `load_duration` of the last answer in ms (the test embed shows it); null before the first. */
  lastLoadMs: number | null = null
  readonly #baseUrl: string
  readonly #queryPrefix: string
  readonly #passagePrefix: string
  readonly #sendDimensions: boolean
  readonly #keepAlive: string | number | undefined
  readonly #allowPlainHttp: boolean
  readonly #secret: string | null
  /** Check the destination before each request (section 9.5); not on the 0.9.1 env path. */
  readonly #checkUrl: boolean
  readonly #fetch: FetchFn
  readonly #lookup: LookupFn | undefined
  readonly #logger: OllamaProviderInput['logger']

  /**
   * From the provider config, the model row and the secret (section 4.2), or from the 0.9.1 env shape (provider
   * `ollama`, the row from the catalog), which the env registry uses until the dynamic registry replaces it.
   */
  constructor(opts: OllamaProviderInput | OllamaEnvOptions) {
    const input: OllamaProviderInput = isRowInput(opts)
      ? opts
      : {
          provider: { id: 'ollama', baseUrl: opts.baseUrl },
          model: catalogModelRow('ollama', opts.model, opts.dims),
          fetch: opts.fetch,
        }
    const row = input.model
    this.name = input.provider.id
    this.model = row.model
    this.variant = row.variant
    this.dims = row.dims
    this.maxInputTokens = row.maxInputTokens
    this.tag = providerTag(this.name, this.model, this.variant, this.dims)
    this.#baseUrl = trimEndChar(input.provider.baseUrl, '/')
    this.#queryPrefix = row.queryPrefix
    this.#passagePrefix = row.passagePrefix
    this.#sendDimensions = sendsDimensions(row)
    this.#keepAlive = input.provider.keepAlive ? ollamaKeepAlive(input.provider.keepAlive) : undefined
    this.#allowPlainHttp = input.provider.allowPlainHttp === true
    this.#secret = input.secret ? input.secret : null
    this.#checkUrl = isRowInput(opts)
    this.#fetch = input.fetch ?? ((url, init) => fetch(url, init))
    this.#lookup = input.lookup
    this.#logger = input.logger
  }

  /** 15 s + 1.5 s per input, at most 180 s (often a CPU). */
  timeoutMs(inputs: number): number {
    return Math.min(15_000 + 1_500 * inputs, 180_000)
  }

  /** No network call: Ollama loads a model on first use, and an outage only leaves embeddings pending. */
  async ready(): Promise<void> {}

  /**
   * Ollama exposes no tokenizer. Models with a 2048-token window get chars / 3 (a 400-token chunk is at most
   * 1200 UTF-16 units, so it fits even at one token per unit); smaller windows get the one-per-code-point
   * count that no subword tokenizer exceeds, because `truncate: false` turns an overlong input into an error.
   */
  countTokens(text: string): number {
    return this.maxInputTokens >= 2048 ? Math.ceil(text.length / 3) : fallbackCount(text)
  }

  async embedQuery(text: string, opts: EmbedOptions = {}): Promise<Float32Array> {
    const signal = opts.signal ?? AbortSignal.timeout(this.timeoutMs(1))
    const [v] = await this.#embed([this.#queryPrefix + text], signal)
    return v as Float32Array
  }

  /** One request for up to `batch.max` texts (one job batch); more are split, all under the one signal. */
  async embedPassages(texts: string[], opts: EmbedOptions = {}): Promise<Float32Array[]> {
    const signal = opts.signal ?? AbortSignal.timeout(this.timeoutMs(Math.min(texts.length, this.batch.max)))
    const out: Float32Array[] = []
    for (const b of batches(texts, this.batch.max)) {
      out.push(
        ...(await this.#embed(
          b.map((t) => this.#passagePrefix + t),
          signal,
        )),
      )
    }
    return out
  }

  /**
   * `POST /api/embed`; `truncate: false` so an input over the model's window fails (`too_long`) instead of losing
   * its tail; `dimensions` only with `options.send_dimensions`; `keep_alive` when configured. The destination is
   * checked first (section 9.5; the 0.9.1 env path, an operator's own URL, skips it). Errors are `ProviderError`s with Ollama's own `error` text, cleaned (section 3.6).
   */
  async #embed(input: string[], signal: AbortSignal): Promise<Float32Array[]> {
    if (this.#checkUrl) await this.#assertDestination(signal)
    const body: Record<string, unknown> = { model: this.model, input, truncate: false }
    if (this.#keepAlive !== undefined) body.keep_alive = this.#keepAlive
    if (this.#sendDimensions) body.dimensions = this.dims
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (this.#secret !== null) headers.authorization = `Bearer ${this.#secret}`
    const res = (await postJson(this.#fetch, {
      url: `${this.#baseUrl}/api/embed`,
      headers,
      body,
      signal,
      cap: embeddingResponseCap(input.length, this.dims),
      sanitize: { secrets: [this.#secret], baseUrl: this.#baseUrl, providerId: this.name },
    })) as EmbedResponse | null
    const vectors = checkVectors(res?.embeddings, input.length, this.dims)
    this.#noteLoad(res?.load_duration)
    return vectors
  }

  /** Refuse a blocked destination or a key over plain http, also by the addresses the host resolves to now. */
  async #assertDestination(signal: AbortSignal): Promise<void> {
    try {
      const check = assertOutboundUrl(this.#baseUrl, {
        withSecret: this.#secret !== null,
        allowPlainHttp: this.#allowPlainHttp,
        resolve: true,
        lookup: this.#lookup,
      })
      await raceSignal(check, signal)
      signal.throwIfAborted()
    } catch (err) {
      throw classifyNetwork(err)
    }
  }

  /** `load_duration` is in nanoseconds; a cold load explains a slow first batch. */
  #noteLoad(raw: unknown): void {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return
    this.lastLoadMs = Math.round(raw / 1e6)
    if (this.lastLoadMs > 0) {
      this.#logger?.debug({ tag: this.tag, load_ms: this.lastLoadMs }, 'ollama loaded the model')
    }
  }
}
