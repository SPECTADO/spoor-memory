/**
 * OpenAI's embeddings API and the servers that copy it (docs/design/embedding-providers.md section 4.3, ADR-0071):
 * `POST {base}/embeddings` with `{model, input, encoding_format?, dimensions?}` and the answer
 * `{data: [{index, embedding}]}`. Kind `openai` has the fixed base `https://api.openai.com/v1` and needs a key;
 * kind `openai_compatible` (LM Studio, vLLM, OpenRouter, Mistral, ...) has the admin's `base_url` and an optional
 * key. Docs: https://platform.openai.com/docs/api-reference/embeddings
 */
import { trimEndChar } from '@spoor/shared'
import type { ProviderHostClass } from '../../../ports.js'
import { bareHost, isLocalHost } from './http.js'
import {
  type EmbedRole,
  type KindLimits,
  orderByIndex,
  ProviderConfigError,
  type ProviderModelInput,
  RowProvider,
  VENDOR_TIMEOUT,
} from './row-provider.js'
import { checkVectors } from './util.js'

export const OPENAI_BASE_URL = 'https://api.openai.com/v1'

const OPENAI_LIMITS: KindLimits = {
  batch: { initial: 64, max: 128 },
  timeout: VENDOR_TIMEOUT,
  coldTimeoutMs: 30_000,
  testTimeoutMs: 60_000,
}

/** Often a local GPU or CPU server: smaller batches, longer timeouts, a cold model load (section 3.5). */
const COMPATIBLE_LIMITS: KindLimits = {
  batch: { initial: 16, max: 64 },
  timeout: { base: 15_000, perInput: 1_000, cap: 120_000 },
  coldTimeoutMs: 120_000,
  testTimeoutMs: 120_000,
}

export interface OpenAICompatibleInput extends ProviderModelInput {
  kind: 'openai' | 'openai_compatible'
}

export class OpenAICompatibleProvider extends RowProvider {
  readonly kind: 'openai' | 'openai_compatible'
  readonly hostClass: ProviderHostClass
  protected readonly secretRequired: boolean
  readonly #baseUrl: string

  constructor(input: OpenAICompatibleInput) {
    super(input, input.kind === 'openai' ? OPENAI_LIMITS : COMPATIBLE_LIMITS)
    this.kind = input.kind
    this.secretRequired = input.kind === 'openai'
    if (input.row.model.includes('@')) throw new ProviderConfigError('the model name must not contain @')
    if (input.kind === 'openai') {
      this.#baseUrl = OPENAI_BASE_URL
      this.hostClass = 'vendor'
    } else {
      const raw = input.config.base_url
      if (!raw) throw new ProviderConfigError('an OpenAI-compatible provider needs base_url')
      let url: URL
      try {
        url = new URL(raw)
      } catch {
        throw new ProviderConfigError('base_url is not a valid URL')
      }
      this.#baseUrl = trimEndChar(raw, '/')
      this.hostClass = isLocalHost(bareHost(url.hostname)) ? 'self_hosted' : 'vendor'
    }
  }

  /**
   * One `POST {base}/embeddings`. `encoding_format: 'float'` unless the provider turned it off
   * (`send_encoding_format: false`, for servers that refuse unknown fields); `dimensions` only with the model's
   * `send_dimensions`.
   */
  protected async request(texts: string[], _role: EmbedRole, signal: AbortSignal): Promise<Float32Array[]> {
    const body: Record<string, unknown> = { model: this.model, input: texts }
    if (this.config.send_encoding_format !== false) body.encoding_format = 'float'
    if (this.options.send_dimensions) body.dimensions = this.dims
    const headers: Record<string, string> = {}
    if (this.secret) headers.authorization = `Bearer ${this.secret}`
    const res = await this.post(
      `${this.#baseUrl}/embeddings`,
      headers,
      body,
      texts.length,
      signal,
      this.#baseUrl,
    )
    const data = (res as { data?: unknown } | null)?.data
    return checkVectors(
      Array.isArray(data) ? orderByIndex(data, texts.length) : undefined,
      texts.length,
      this.dims,
    )
  }
}
