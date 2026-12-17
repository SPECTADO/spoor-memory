/**
 * The judge clients (docs/design/project-links.md section 11): `JudgeClient` has three implementations over `fetch`
 * (no SDK): an OpenAI-compatible chat completions server, the Anthropic Messages API and Ollama's `/api/chat`. Each
 * sends the fixed system prompt and one user message and asks the API for structured output (a JSON schema, or the
 * server's JSON mode), and ALWAYS validates the reply with zod: a reply that is not JSON or does not match is
 * dropped as `bad_response` with a fixed text (the reply itself is never put in an error, a log or the database).
 *
 * Transport rules are the embedding providers' (search/providers/http.ts, errors.ts, util.ts): the destination is
 * checked before every request (no link-local or metadata address, no key over plain http to a public host), a
 * redirect is refused, the body is read with a size cap, and error texts are cleaned of the key and the base URL
 * (ADR-0073).
 */
import {
  JUDGE_ANTHROPIC_BASE_URL,
  JUDGE_JSON_SCHEMA,
  type JudgeKind,
  type JudgeVerdict,
  judgeVerdictSchema,
  trimEndChar,
} from '@spoor/shared'
import { ProviderError, type SanitizeContext } from '../search/providers/errors.js'
import { assertOutboundUrl, buildPath, type LookupFn } from '../search/providers/http.js'
import { type FetchFn, postJson } from '../search/providers/util.js'
import { buildUserMessage, JUDGE_SYSTEM_PROMPT, type JudgePair } from './prompt.js'

export interface JudgeUsage {
  inputTokens: number
  outputTokens: number
}

export interface JudgeResult {
  verdict: JudgeVerdict
  usage: JudgeUsage
}

export interface JudgeCallOptions {
  /** The input limit of the instance setting (`max_input_chars`). */
  maxInputChars: number
  signal?: AbortSignal
  /**
   * Called before every HTTP request after the first one of a `judge()` call (the JSON-mode retry): each request
   * that carries item text is one call in `judge_usage` and under the daily cap. Resolves false when the call may
   * not be made; the client then gives up with the first error.
   */
  reserveExtraCall?: () => Promise<boolean>
}

/** What a judge provider offers the rest of the server. */
export interface JudgeClient {
  readonly kind: JudgeKind
  /** One call. Throws a `ProviderError` (sanitised) on any failure, including a reply that fails the schema. */
  judge(pair: JudgePair, opts: JudgeCallOptions): Promise<JudgeResult>
}

/** A judge reply is a few dozen tokens; a body larger than this is not one. */
export const JUDGE_RESPONSE_CAP = 256 * 1024
/** Hosted APIs answer in seconds; a local or self-hosted model may load first. */
export const JUDGE_TIMEOUT_MS = { vendor: 60_000, self_hosted: 120_000 } as const
/**
 * The verdict itself is a few dozen tokens, but current Claude models think adaptively and thinking tokens count
 * against `max_tokens`: 400 can end in `stop_reason: max_tokens` before any text. A cut-off is still dropped as an
 * invalid reply, this only makes it rare. Non-Anthropic servers get the same limit (reasoning models there count
 * reasoning tokens too).
 */
const MAX_OUTPUT_TOKENS = 4096

/** A 400 that is about the request's structured-output support (`response_format` / `json_schema`), nothing else. */
const FORMAT_REFUSAL_RE = /response[_ ]format|json[_ ]schema|structured[ _]output/i

export interface JudgeClientInput {
  kind: JudgeKind
  /** Required for `openai_compatible` and `ollama`; ignored for `anthropic` (fixed address). */
  baseUrl: string | null
  model: string
  /** The decrypted key, or null. */
  secret: string | null
  fetch?: FetchFn
  lookup?: LookupFn
  /** Per-request timeout when the caller gives no signal. */
  timeoutMs?: number
}

abstract class BaseClient implements JudgeClient {
  abstract readonly kind: JudgeKind
  protected readonly model: string
  readonly #secret: string | null
  readonly #fetch: FetchFn
  readonly #lookup: LookupFn | undefined
  readonly #timeoutMs: number
  protected readonly base: string

  protected constructor(input: JudgeClientInput, base: string, defaultTimeoutMs: number) {
    this.model = input.model
    this.base = trimEndChar(base, '/')
    const s = input.secret?.trim()
    this.#secret = s ? s : null
    this.#fetch = input.fetch ?? ((url, init) => fetch(url, init))
    this.#lookup = input.lookup
    this.#timeoutMs = input.timeoutMs ?? defaultTimeoutMs
  }

  /** The key, for the subclass's auth header only. */
  protected get secret(): string | null {
    return this.#secret
  }

  abstract judge(pair: JudgePair, opts: JudgeCallOptions): Promise<JudgeResult>

  /** The destination check, then one JSON POST. */
  protected async post(
    path: readonly string[],
    headers: Record<string, string>,
    body: unknown,
    signal: AbortSignal | undefined,
  ): Promise<unknown> {
    const url = buildPath(this.base, path)
    await assertOutboundUrl(url, {
      resolve: true,
      withSecret: this.#secret !== null,
      ...(this.#lookup ? { lookup: this.#lookup } : {}),
    })
    const sanitize: SanitizeContext = { secrets: [this.#secret], baseUrl: this.base, providerId: 'judge' }
    return postJson(this.#fetch, {
      url,
      headers: { 'content-type': 'application/json', ...headers },
      body,
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(this.#timeoutMs)])
        : AbortSignal.timeout(this.#timeoutMs),
      cap: JUDGE_RESPONSE_CAP,
      sanitize,
    })
  }
}

/** Parse and validate the model's text. The text is never echoed. */
export function parseVerdict(text: unknown): JudgeVerdict {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new ProviderError('bad_response', 'the reply has no text')
  }
  let json: unknown
  try {
    json = JSON.parse(stripFence(text))
  } catch {
    throw new ProviderError('bad_response', 'the reply is not JSON')
  }
  const parsed = judgeVerdictSchema.safeParse(json)
  if (!parsed.success) throw new ProviderError('bad_response', 'the reply does not match the verdict schema')
  return parsed.data
}

/** Some servers wrap JSON in a markdown fence even in JSON mode. */
function stripFence(text: string): string {
  const t = text.trim()
  // as `/^```(?:json)?\s*([\s\S]*?)\s*```$/`, without its quadratic backtracking on long whitespace runs
  if (t.length < 6 || !t.startsWith('```') || !t.endsWith('```')) return t
  let start = t.startsWith('```json') && t.length >= 10 ? 7 : 3
  let end = t.length - 3
  while (start < end && /\s/.test(t[start] as string)) start++
  while (end > start && /\s/.test(t[end - 1] as string)) end--
  return t.slice(start, end)
}

function requireUrl(input: JudgeClientInput, who: string): string {
  if (!input.baseUrl) throw new ProviderError('bad_input', `${who} needs a base URL`)
  return input.baseUrl
}

const count = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0

// ---- OpenAI-compatible --------------------------------------------------------------------------------------

/**
 * `POST {base}/chat/completions` with `response_format: json_schema` (strict). A server that refuses it (an HTTP 400
 * whose text is about `response_format` / `json_schema`; any other 400 is final) gets one retry in plain JSON mode
 * (`json_object`); the schema is in the system prompt either way and the reply is validated the same. The retry is
 * a second request with item text, so it is reserved as a call of its own (`reserveExtraCall`).
 */
export class OpenAICompatibleJudge extends BaseClient {
  readonly kind = 'openai_compatible' as const

  constructor(input: JudgeClientInput) {
    super(input, requireUrl(input, 'an OpenAI-compatible judge'), JUDGE_TIMEOUT_MS.self_hosted)
  }

  async judge(pair: JudgePair, opts: JudgeCallOptions): Promise<JudgeResult> {
    const headers: Record<string, string> = {}
    if (this.secret) headers.authorization = `Bearer ${this.secret}`
    const body = (format: unknown) => ({
      model: this.model,
      temperature: 0,
      max_tokens: MAX_OUTPUT_TOKENS,
      messages: [
        { role: 'system', content: JUDGE_SYSTEM_PROMPT },
        { role: 'user', content: buildUserMessage(pair, opts.maxInputChars) },
      ],
      response_format: format,
    })
    let res: unknown
    try {
      res = await this.post(
        ['chat', 'completions'],
        headers,
        body({
          type: 'json_schema',
          json_schema: { name: 'judge_verdict', strict: true, schema: JUDGE_JSON_SCHEMA },
        }),
        opts.signal,
      )
    } catch (err) {
      if (!(err instanceof ProviderError) || err.status !== 400 || !FORMAT_REFUSAL_RE.test(err.message))
        throw err
      if (opts.reserveExtraCall && !(await opts.reserveExtraCall())) throw err
      res = await this.post(['chat', 'completions'], headers, body({ type: 'json_object' }), opts.signal)
    }
    const r = res as {
      choices?: { message?: { content?: unknown }; finish_reason?: unknown }[]
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown }
    } | null
    const choice = r?.choices?.[0]
    if (choice?.finish_reason === 'content_filter')
      throw new ProviderError('bad_response', 'the model declined to answer')
    if (choice?.finish_reason === 'length') throw new ProviderError('bad_response', 'the reply was cut off')
    return {
      verdict: parseVerdict(choice?.message?.content),
      usage: {
        inputTokens: count(r?.usage?.prompt_tokens),
        outputTokens: count(r?.usage?.completion_tokens),
      },
    }
  }
}

// ---- Anthropic ---------------------------------------------------------------------------------------------

/** The Messages API version header; the API's only stable value. */
export const ANTHROPIC_VERSION = '2023-06-01'

/**
 * `POST https://api.anthropic.com/v1/messages` with `output_config.format` (a JSON schema). Forced `tool_choice`,
 * sampling parameters, `budget_tokens` and prefill are refused by current models and are never sent; `thinking` is
 * left out (current models think adaptively by default, and thinking tokens count against `max_tokens`, which is
 * why the limit is generous). A `max_tokens` or `refusal` stop is an invalid reply: no verdict, the call counted. Headers `x-api-key` and
 * `anthropic-version`. The model is whatever the admin typed.
 */
export class AnthropicJudge extends BaseClient {
  readonly kind = 'anthropic' as const

  constructor(input: JudgeClientInput) {
    super(input, JUDGE_ANTHROPIC_BASE_URL, JUDGE_TIMEOUT_MS.vendor)
  }

  async judge(pair: JudgePair, opts: JudgeCallOptions): Promise<JudgeResult> {
    if (!this.secret) throw new ProviderError('secret_unavailable', 'the Anthropic judge has no API key')
    const res = (await this.post(
      ['v1', 'messages'],
      { 'x-api-key': this.secret, 'anthropic-version': ANTHROPIC_VERSION },
      {
        model: this.model,
        max_tokens: MAX_OUTPUT_TOKENS,
        system: JUDGE_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: buildUserMessage(pair, opts.maxInputChars) }],
        output_config: { format: { type: 'json_schema', schema: JUDGE_JSON_SCHEMA } },
      },
      opts.signal,
    )) as {
      content?: { type?: unknown; text?: unknown }[]
      stop_reason?: unknown
      usage?: { input_tokens?: unknown; output_tokens?: unknown }
    } | null
    if (res?.stop_reason === 'refusal')
      throw new ProviderError('bad_response', 'the model declined to answer')
    if (res?.stop_reason === 'max_tokens') throw new ProviderError('bad_response', 'the reply was cut off')
    const text = (Array.isArray(res?.content) ? res.content : [])
      .filter((b) => b?.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text as string)
      .join('')
    return {
      verdict: parseVerdict(text),
      usage: { inputTokens: count(res?.usage?.input_tokens), outputTokens: count(res?.usage?.output_tokens) },
    }
  }
}

// ---- Ollama -----------------------------------------------------------------------------------------------

/** `POST {base}/api/chat` with `format` set to the JSON schema (structured outputs), `stream: false`, temperature 0. */
export class OllamaJudge extends BaseClient {
  readonly kind = 'ollama' as const

  constructor(input: JudgeClientInput) {
    super(input, requireUrl(input, 'an Ollama judge'), JUDGE_TIMEOUT_MS.self_hosted)
  }

  async judge(pair: JudgePair, opts: JudgeCallOptions): Promise<JudgeResult> {
    const headers: Record<string, string> = {}
    if (this.secret) headers.authorization = `Bearer ${this.secret}`
    const res = (await this.post(
      ['api', 'chat'],
      headers,
      {
        model: this.model,
        stream: false,
        format: JUDGE_JSON_SCHEMA,
        options: { temperature: 0, num_predict: MAX_OUTPUT_TOKENS },
        messages: [
          { role: 'system', content: JUDGE_SYSTEM_PROMPT },
          { role: 'user', content: buildUserMessage(pair, opts.maxInputChars) },
        ],
      },
      opts.signal,
    )) as { message?: { content?: unknown }; prompt_eval_count?: unknown; eval_count?: unknown } | null
    return {
      verdict: parseVerdict(res?.message?.content),
      usage: { inputTokens: count(res?.prompt_eval_count), outputTokens: count(res?.eval_count) },
    }
  }
}

export function createJudgeClient(input: JudgeClientInput): JudgeClient {
  switch (input.kind) {
    case 'openai_compatible':
      return new OpenAICompatibleJudge(input)
    case 'anthropic':
      return new AnthropicJudge(input)
    case 'ollama':
      return new OllamaJudge(input)
  }
}
