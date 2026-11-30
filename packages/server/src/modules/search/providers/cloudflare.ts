/**
 * Cloudflare Workers AI over its native REST API (docs/design/embedding-providers.md section 4.3, ADR-0071):
 * `POST https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/run/{model}` with the API token as bearer.
 * The body depends on the model (`options.request_format`):
 * - `text` (BGE, Qwen3, PLaMo): `{text: string[], pooling?}`; `pooling: 'cls'` is BGE v1.5's tag variant, its
 *   vectors are not compatible with `mean` ones;
 * - `input` (`@cf/google/embeddinggemma-2`): `{input: string[], dimensions?}`;
 * - `contexts` (bge-m3's documented schema): `{contexts: [{text}]}`.
 * The answer is an envelope `{success, errors, result}`; `result.data` is `number[][]` (with `shape`) or
 * `[{index, embedding}]` (embeddinggemma-2). `success: false` is an error even with HTTP 200.
 * Docs: https://developers.cloudflare.com/workers-ai/models/bge-m3/ (and bge-base-en-v1.5, embeddinggemma-2,
 * qwen3-embedding-0.6b). `truncate_inputs` is not sent: an overlong input fails instead of losing its tail.
 */
import { CLOUDFLARE_ACCOUNT_ID_RE, modelNameIssue } from '@spoor/shared'
import { classifyCloudflareEnvelope, ProviderError } from './errors.js'
import { buildPath } from './http.js'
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

export const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4'

const LIMITS: KindLimits = {
  batch: { initial: 32, max: 100 },
  timeout: VENDOR_TIMEOUT,
  coldTimeoutMs: 30_000,
  testTimeoutMs: 60_000,
}

export class CloudflareProvider extends RowProvider {
  readonly kind = 'cloudflare' as const
  readonly hostClass = 'vendor' as const
  protected readonly secretRequired = true
  /** `…/accounts/{id}`: also what error texts are cleaned of, so the account id never shows. */
  readonly #accountBase: string
  readonly #url: string

  constructor(input: ProviderModelInput) {
    super(input, LIMITS)
    const issue = modelNameIssue('cloudflare', input.row.model)
    if (issue) throw new ProviderConfigError(`model: ${issue}`)
    const accountId = input.config.account_id
    if (!accountId || !CLOUDFLARE_ACCOUNT_ID_RE.test(accountId)) {
      throw new ProviderConfigError('account_id must be 32 hex digits')
    }
    this.#accountBase = `${CLOUDFLARE_API}/accounts/${accountId}`
    // the model id keeps its `@` and slashes; buildPath refuses any name that changes the path (`..`)
    this.#url = buildPath(`${this.#accountBase}/ai/run`, [input.row.model])
  }

  protected async request(texts: string[], _role: EmbedRole, signal: AbortSignal): Promise<Float32Array[]> {
    const headers: Record<string, string> = {}
    if (this.secret) headers.authorization = `Bearer ${this.secret}`
    const res = await this.post(
      this.#url,
      headers,
      this.#body(texts),
      texts.length,
      signal,
      this.#accountBase,
    )
    const failed = classifyCloudflareEnvelope(res, this.sanitizeContext(this.#accountBase))
    if (failed) throw failed
    const data = (res as { result?: { data?: unknown } } | null)?.result?.data
    if (!Array.isArray(data)) {
      throw new ProviderError('bad_response', `the response has no vectors for ${texts.length} inputs`)
    }
    const rows = data.every((v) => Array.isArray(v)) ? data : orderByIndex(data, texts.length)
    return checkVectors(rows, texts.length, this.dims)
  }

  #body(texts: string[]): Record<string, unknown> {
    switch (this.options.request_format ?? 'text') {
      case 'input': {
        const body: Record<string, unknown> = { input: texts }
        if (this.options.send_dimensions) body.dimensions = this.dims
        return body
      }
      case 'contexts':
        return { contexts: texts.map((text) => ({ text })) }
      default: {
        const body: Record<string, unknown> = { text: texts }
        if (this.options.pooling) body.pooling = this.options.pooling
        return body
      }
    }
  }
}
