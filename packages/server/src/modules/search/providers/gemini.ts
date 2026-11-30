/**
 * Google Gemini embeddings over the Generative Language API (docs/design/embedding-providers.md section 4.3,
 * ADR-0071): `POST https://generativelanguage.googleapis.com/v1beta/models/{model}:batchEmbedContents` with the
 * key in `x-goog-api-key` (never in the URL). Body:
 * `{requests: [{model: 'models/{model}', content: {parts: [{text}]}, embedContentConfig: {taskType?,
 * outputDimensionality}}]}`; answer `{embeddings: [{values}]}` in request order.
 * - `outputDimensionality` is always sent: the default width 3072 is above the 2000 Spoor stores.
 * - `taskType` comes from the model's options (`task_type_query`, `task_type_passage`: gemini-embedding-001
 *   takes `RETRIEVAL_QUERY` and `RETRIEVAL_DOCUMENT`). gemini-embedding-2 takes no task type; its task goes into
 *   the text through the row's prefixes (`task: search result | query: `, `title: none | text: `).
 * - `taskType` and `outputDimensionality` go in `embedContentConfig`; the API's discovery document (revision
 *   20261130) marks the same fields at the top level of the request as deprecated.
 * - Vectors of gemini-embedding-001 below 3072 are not normalised by Google; every vector is normalised here.
 * Docs: https://aistudio.google.com/docs/embeddings, https://aistudio.google.com/api-reference/embeddings
 */
import { modelNameIssue } from '@spoor/shared'
import { ProviderError } from './errors.js'
import { buildPath } from './http.js'
import {
  type EmbedRole,
  type KindLimits,
  ProviderConfigError,
  type ProviderModelInput,
  RowProvider,
  VENDOR_TIMEOUT,
} from './row-provider.js'
import { checkVectors } from './util.js'

export const GEMINI_API = 'https://generativelanguage.googleapis.com/v1beta'

/** The docs give no batch limit; 100 until the release's live check confirms or corrects it. */
const LIMITS: KindLimits = {
  batch: { initial: 32, max: 100 },
  timeout: VENDOR_TIMEOUT,
  coldTimeoutMs: 30_000,
  testTimeoutMs: 60_000,
}

export class GeminiProvider extends RowProvider {
  readonly kind = 'gemini' as const
  readonly hostClass = 'vendor' as const
  protected readonly secretRequired = true
  readonly #url: string

  constructor(input: ProviderModelInput) {
    super(input, LIMITS)
    const issue = modelNameIssue('gemini', input.row.model)
    if (issue) throw new ProviderConfigError(`model: ${issue}`)
    // `models/{model}:batchEmbedContents` is one path segment; buildPath checks that the name keeps it one
    this.#url = buildPath(`${GEMINI_API}/models`, [`${input.row.model}:batchEmbedContents`])
  }

  protected async request(texts: string[], role: EmbedRole, signal: AbortSignal): Promise<Float32Array[]> {
    const taskType = role === 'query' ? this.options.task_type_query : this.options.task_type_passage
    const config: Record<string, unknown> = { outputDimensionality: this.dims }
    if (taskType) config.taskType = taskType
    const model = `models/${this.model}`
    const body = {
      requests: texts.map((text) => ({ model, content: { parts: [{ text }] }, embedContentConfig: config })),
    }
    const headers: Record<string, string> = {}
    if (this.secret) headers['x-goog-api-key'] = this.secret
    const res = await this.post(this.#url, headers, body, texts.length, signal, GEMINI_API)
    const embeddings = (res as { embeddings?: unknown } | null)?.embeddings
    if (!Array.isArray(embeddings)) {
      throw new ProviderError('bad_response', `the response has no vectors for ${texts.length} inputs`)
    }
    return checkVectors(
      embeddings.map((e) => (e as { values?: unknown } | null)?.values),
      texts.length,
      this.dims,
    )
  }
}
