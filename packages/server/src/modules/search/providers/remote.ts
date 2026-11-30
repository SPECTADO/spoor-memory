/**
 * Vendor embedding providers over `fetch`, no SDKs (docs/design/embedding-providers.md section 4.3). Keys come
 * from env or the encrypted provider row, are held in `#private` fields and never appear in errors or logs.
 * Remote providers send chunk text off the instance; the settings UI says so before an admin selects one.
 */
import type { EmbeddingProvider, EmbedOptions } from '../../../ports.js'
import { ProviderError } from './errors.js'
import { embeddingResponseCap } from './http.js'
import { catalogModelRow, type ModelRowInput, sendsDimensions } from './model-input.js'
import { batches, checkVectors, type FetchFn, postJson, providerTag } from './util.js'

export type { FetchFn } from './util.js'

interface EmbeddingsResponse {
  data?: unknown
}

/**
 * `{data:[{index, embedding}]}` (both vendors) into vectors in input order: `index` decides the place when
 * present; a missing, repeated or out-of-range index is `bad_response`. Count and width are checked by
 * `checkVectors`.
 */
function parseVectors(body: unknown, n: number, dims: number): Float32Array[] {
  const rows = (body as EmbeddingsResponse | null)?.data
  if (!Array.isArray(rows)) return checkVectors(undefined, n, dims)
  const ordered: unknown[] = new Array(n)
  let seen = 0
  rows.forEach((row, i) => {
    const r = row as { index?: unknown; embedding?: unknown } | null
    const idx = typeof r?.index === 'number' ? r.index : i
    if (!Number.isInteger(idx) || idx < 0 || idx >= n || ordered[idx] !== undefined) {
      throw new ProviderError('bad_response', 'the response has vectors out of order')
    }
    ordered[idx] = r?.embedding
    seen++
  })
  if (rows.length !== n || seen !== n) return checkVectors(rows, n, dims)
  return checkVectors(ordered, n, dims)
}

/** What a vendor provider is built from: the provider id, the model row and the decrypted key. */
interface RemoteFields {
  name: string
  row: ModelRowInput
  apiKey: string | null
  fetch?: FetchFn
}

abstract class RemoteProvider implements EmbeddingProvider {
  readonly name: string
  abstract readonly kind: 'openai' | 'voyage'
  readonly remote = true
  readonly hostClass = 'vendor' as const
  readonly batch = { initial: 64, max: 128 }
  /** Vendors keep their models loaded: no longer first request. */
  readonly coldTimeoutMs = 30_000
  readonly testTimeoutMs = 60_000
  readonly model: string
  readonly variant: string
  readonly dims: number
  readonly maxInputTokens: number
  readonly tag: string
  protected readonly queryPrefix: string
  protected readonly passagePrefix: string
  protected readonly sendDimensions: boolean
  protected readonly fetchFn: FetchFn
  /** Never a public or protected field: `JSON.stringify` and pino must not see it (section 4.1). */
  readonly #apiKey: string | null

  constructor(f: RemoteFields) {
    this.name = f.name
    this.model = f.row.model
    this.variant = f.row.variant
    this.dims = f.row.dims
    this.maxInputTokens = f.row.maxInputTokens
    this.tag = providerTag(this.name, this.model, this.variant, this.dims)
    this.queryPrefix = f.row.queryPrefix
    this.passagePrefix = f.row.passagePrefix
    this.sendDimensions = sendsDimensions(f.row)
    this.#apiKey = f.apiKey ? f.apiKey : null
    this.fetchFn = f.fetch ?? ((input, init) => fetch(input, init))
  }

  /** 30 s + 0.25 s per input, at most 90 s. */
  timeoutMs(inputs: number): number {
    return Math.min(30_000 + 250 * inputs, 90_000)
  }

  /** No network call: only that the key is there. */
  async ready(): Promise<void> {
    if (!this.#apiKey)
      throw new ProviderError('secret_unavailable', `the ${this.name} provider has no API key`)
  }

  /** chars / 3, rounded up: conservative for the remote models' large input limits. */
  countTokens(text: string): number {
    return Math.ceil(text.length / 3)
  }

  protected abstract request(
    texts: string[],
    kind: 'query' | 'document',
    signal: AbortSignal,
  ): Promise<Float32Array[]>

  /** One POST with the key as bearer; errors are `ProviderError`s with the key redacted (section 3.6). */
  protected async post(
    url: string,
    payload: unknown,
    n: number,
    signal: AbortSignal,
    baseUrl: string,
  ): Promise<Float32Array[]> {
    if (!this.#apiKey)
      throw new ProviderError('secret_unavailable', `the ${this.name} provider has no API key`)
    const body = await postJson(this.fetchFn, {
      url,
      headers: { authorization: `Bearer ${this.#apiKey}`, 'content-type': 'application/json' },
      body: payload,
      signal,
      cap: embeddingResponseCap(n, this.dims),
      sanitize: { secrets: [this.#apiKey], baseUrl, providerId: this.name },
    })
    return parseVectors(body, n, this.dims)
  }

  async embedQuery(text: string, opts: EmbedOptions = {}): Promise<Float32Array> {
    const signal = opts.signal ?? AbortSignal.timeout(this.timeoutMs(1))
    const [v] = await this.request([this.queryPrefix + text], 'query', signal)
    return v as Float32Array
  }

  /** One request for up to `batch.max` texts (one job batch); more are split, all under the one signal. */
  async embedPassages(texts: string[], opts: EmbedOptions = {}): Promise<Float32Array[]> {
    const signal = opts.signal ?? AbortSignal.timeout(this.timeoutMs(Math.min(texts.length, this.batch.max)))
    const out: Float32Array[] = []
    for (const b of batches(texts, this.batch.max)) {
      const prefixed = this.passagePrefix ? b.map((t) => this.passagePrefix + t) : b
      out.push(...(await this.request(prefixed, 'document', signal)))
    }
    return out
  }
}

/** The 0.9.1 env shape of a vendor provider (`SPOOR_<VENDOR>_API_KEY`, `…_EMBED_MODEL`, `…_EMBED_DIMS`). */
export interface RemoteEnvOptions {
  apiKey: string
  model: string
  dims: number
  fetch?: FetchFn
  baseUrl?: string
}

/**
 * OpenAI `POST /v1/embeddings`; `dimensions` is sent for the text-embedding-3 family.
 * @deprecated Replaced by `OpenAICompatibleProvider` (openai-compatible.ts, kinds `openai` and
 * `openai_compatible`); kept only until the registry switches its import (slice S4a), then removed.
 */
export class OpenAIProvider extends RemoteProvider {
  readonly kind = 'openai' as const
  readonly #baseUrl: string

  constructor(opts: RemoteEnvOptions) {
    super({
      name: 'openai',
      row: {
        model: opts.model,
        variant: '',
        dims: opts.dims,
        maxInputTokens: 8191,
        queryPrefix: '',
        passagePrefix: '',
        options: { send_dimensions: opts.model.startsWith('text-embedding-3') },
      },
      apiKey: opts.apiKey,
      fetch: opts.fetch,
    })
    this.#baseUrl = opts.baseUrl ?? 'https://api.openai.com/v1'
  }

  protected request(texts: string[], _kind: 'query' | 'document', signal: AbortSignal) {
    const payload: Record<string, unknown> = { model: this.model, input: texts, encoding_format: 'float' }
    if (this.sendDimensions) payload.dimensions = this.dims
    return this.post(`${this.#baseUrl}/embeddings`, payload, texts.length, signal, this.#baseUrl)
  }
}

/** The fixed Voyage API (section 7.1: no base URL to configure). */
export const VOYAGE_BASE_URL = 'https://api.voyageai.com/v1'

export interface VoyageProviderInput {
  /** The provider id (`voyage`). */
  readonly provider: { readonly id: string }
  readonly model: ModelRowInput
  /** The decrypted API key; without one every request is `secret_unavailable`. */
  readonly secret: string | null
  readonly fetch?: FetchFn
}

function isVoyageRowInput(opts: VoyageProviderInput | RemoteEnvOptions): opts is VoyageProviderInput {
  return typeof opts.model === 'object'
}

function voyageFields(opts: VoyageProviderInput | RemoteEnvOptions): RemoteFields {
  if (isVoyageRowInput(opts)) {
    return { name: opts.provider.id, row: opts.model, apiKey: opts.secret, fetch: opts.fetch }
  }
  // 0.9.1 gave every Voyage model a 32,000-token window; the catalog's entries say the same.
  return {
    name: 'voyage',
    row: { ...catalogModelRow('voyage', opts.model, opts.dims), maxInputTokens: 32000 },
    apiKey: opts.apiKey,
    fetch: opts.fetch,
  }
}

/**
 * Voyage `POST /v1/embeddings` with `input_type` query/document and `output_dimension` (the request is the same
 * as in 0.9.1). Built from the provider id, the model row and the key, or from the 0.9.1 env shape (provider
 * `voyage`, the row from the catalog).
 */
export class VoyageProvider extends RemoteProvider {
  readonly kind = 'voyage' as const
  readonly #baseUrl: string

  constructor(opts: VoyageProviderInput | RemoteEnvOptions) {
    super(voyageFields(opts))
    this.#baseUrl = isVoyageRowInput(opts) ? VOYAGE_BASE_URL : (opts.baseUrl ?? VOYAGE_BASE_URL)
  }

  protected request(texts: string[], kind: 'query' | 'document', signal: AbortSignal) {
    return this.post(
      `${this.#baseUrl}/embeddings`,
      { model: this.model, input: texts, input_type: kind, output_dimension: this.dims },
      texts.length,
      signal,
      this.#baseUrl,
    )
  }
}
