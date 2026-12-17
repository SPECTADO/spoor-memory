/**
 * Classified, sanitised provider errors (docs/design/embedding-providers.md sections 3.3 and 3.6, ADR-0075 and
 * ADR-0073). Every provider throws `ProviderError`; raw `fetch` errors and response bodies are never logged or
 * stored, they are turned into one first. `message` is `<kind>: <text>`, at most 300 characters, with keys,
 * hosts and opaque tokens redacted, and is shown in full to instance admins only.
 */
import { trimEndChar } from '@spoor/shared'

export const PROVIDER_ERROR_KINDS = [
  'unreachable',
  'auth',
  'secret_unavailable',
  'not_found',
  'rate_limited',
  'dims_mismatch',
  'model_changed',
  'timeout',
  'too_long',
  'bad_input',
  'server',
  'bad_response',
] as const

export type ProviderErrorKind = (typeof PROVIDER_ERROR_KINDS)[number]

/**
 * What a failure says about its cause (section 3.3): the whole provider (every model of it backs off), one
 * model (its tag backs off), a slow answer (the batch shrinks, never bisected), or the inputs (bisected).
 */
export type ProviderErrorLevel = 'provider' | 'model' | 'adaptive' | 'input'

const LEVELS: Record<ProviderErrorKind, ProviderErrorLevel> = {
  unreachable: 'provider',
  auth: 'provider',
  secret_unavailable: 'provider',
  not_found: 'model',
  rate_limited: 'model',
  dims_mismatch: 'model',
  model_changed: 'model',
  timeout: 'adaptive',
  too_long: 'input',
  bad_input: 'input',
  server: 'input',
  bad_response: 'input',
}

export function errorLevel(kind: ProviderErrorKind): ProviderErrorLevel {
  return LEVELS[kind]
}

/** The cap of a stored error text (`chunks.embed_error`, `embedding_model_health.last_error`). */
export const ERROR_TEXT_MAX = 300

export class ProviderError extends Error {
  readonly kind: ProviderErrorKind
  readonly status?: number
  readonly retryAfterMs?: number

  /** `text` must already be sanitised (or be a fixed text of ours); the message is `<kind>: <text>`. */
  constructor(kind: ProviderErrorKind, text: string, opts: { status?: number; retryAfterMs?: number } = {}) {
    super(`${kind}: ${text}`.slice(0, ERROR_TEXT_MAX))
    this.name = 'ProviderError'
    this.kind = kind
    if (opts.status !== undefined) this.status = opts.status
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs
  }

  get level(): ProviderErrorLevel {
    return LEVELS[this.kind]
  }
}

export function isProviderError(err: unknown): err is ProviderError {
  return err instanceof ProviderError
}

// ---- sanitising (section 3.6) -------------------------------------------------------------------

/** What a provider knows about itself for cleaning a text: its secrets, its base URL and its id. */
export interface SanitizeContext {
  /** The stored secret and, during "Test connection", the submitted one. Shorter than 4 characters: ignored. */
  secrets?: readonly (string | null | undefined)[]
  baseUrl?: string
  /** Replaces the base URL and its host: `<ollama>`. */
  providerId?: string
}

const REDACTED = '[redacted]'

const PATTERNS: readonly RegExp[] = [
  /Bearer\s+\S+/gi,
  /sk-[A-Za-z0-9_-]{8,}/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
  /key=[^&\s]+/gi,
  /token=[^&\s]+/gi,
  // opaque runs (Cloudflare and Mistral keys have no prefix), but not a `sha256:<hex>` digest
  /(?<![A-Za-z0-9_-])(?<!sha256:)[A-Za-z0-9_-]{32,}/g,
]

function replaceAll(text: string, needle: string, by: string): string {
  return needle ? text.split(needle).join(by) : text
}

/** Every form of a secret that may appear in a text: raw, trimmed, URL-encoded. */
function secretForms(secret: string): string[] {
  const trimmed = secret.trim()
  const forms = new Set([secret, trimmed, encodeURIComponent(trimmed)])
  return [...forms].filter((f) => f.length >= 4).sort((a, b) => b.length - a.length)
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * The forms of a base URL that may appear in a text, longest first so the full URL goes before its host: the
 * URL and `scheme://host` as plain substrings (they cannot occur inside a word), the host (`name:port`) and the
 * bare hostname only as a whole host token, so a short compose service name (`o`, `embed`) does not cut into
 * words such as "model" or "embedding".
 */
function urlForms(baseUrl: string): (string | RegExp)[] {
  let u: URL
  try {
    u = new URL(baseUrl)
  } catch {
    return [baseUrl]
  }
  const base = trimEndChar(u.toString(), '/')
  const plain = [base, `${u.protocol}//${u.host}`].filter((f, i, all) => f && all.indexOf(f) === i)
  const hosts = [u.host, u.hostname].filter((f, i, all) => f && all.indexOf(f) === i)
  return [
    ...plain,
    ...hosts.map(
      (h) => new RegExp(`(?<![A-Za-z0-9._-])${escapeRegExp(h)}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`, 'gi'),
    ),
  ]
}

/**
 * Clean a provider's text for storage and display: secrets (all forms) first, on the raw text; then the base
 * URL and host; then key-like patterns; control characters stripped, whitespace collapsed, at most 300
 * characters. The URL is replaced before the patterns so that a long path segment (a Cloudflare account id)
 * does not hide the URL from it; the result holds no more than the order of section 3.6 allows.
 */
export function sanitizeProviderText(text: string, ctx: SanitizeContext = {}): string {
  let out = text
  for (const s of ctx.secrets ?? []) {
    if (!s) continue
    for (const form of secretForms(s)) out = replaceAll(out, form, REDACTED)
  }
  if (ctx.baseUrl) {
    const id = `<${ctx.providerId ?? 'provider'}>`
    for (const form of urlForms(ctx.baseUrl))
      out = typeof form === 'string' ? replaceAll(out, form, id) : out.replace(form, id)
  }
  for (const re of PATTERNS) out = out.replace(re, REDACTED)
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
  out = out.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
  out = out.replace(/\s+/g, ' ').trim()
  return out.slice(0, ERROR_TEXT_MAX)
}

// ---- HTTP errors ------------------------------------------------------------------------------------

/** Provider texts that mean "this input is over the model's window" (Ollama, OpenAI, Gemini, Cloudflare). */
const TOO_LONG_RE =
  /input length exceeds|maximum context length|context length|context window|too many tokens|input is too long|exceeds the max(imum)? (input|token|sequence|context)|token limit/i

/** The provider text of a JSON error body: `error`, `error.message`, `message`, `errors[0].message`. */
export function errorBodyText(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined
  const b = body as Record<string, unknown>
  if (typeof b.error === 'string' && b.error) return b.error
  if (b.error && typeof b.error === 'object') {
    const m = (b.error as Record<string, unknown>).message
    if (typeof m === 'string' && m) return m
  }
  if (typeof b.message === 'string' && b.message) return b.message
  if (Array.isArray(b.errors)) {
    const first = b.errors[0] as Record<string, unknown> | undefined
    if (first && typeof first.message === 'string' && first.message) return first.message
  }
  return undefined
}

/** Gemini: `error.details[].reason`; Cloudflare: `errors[].code`. */
function hasGeminiReason(body: unknown, reason: string): boolean {
  const details = (body as { error?: { details?: unknown } } | null)?.error?.details
  return Array.isArray(details) && details.some((d) => (d as { reason?: unknown })?.reason === reason)
}

function cloudflareCodes(body: unknown): number[] {
  const errors = (body as { errors?: unknown } | null)?.errors
  if (!Array.isArray(errors)) return []
  return errors.map((e) => (e as { code?: unknown })?.code).filter((c): c is number => typeof c === 'number')
}

/** Cloudflare's "authentication error" code. */
const CF_AUTH_CODE = 10000

/** `Retry-After` as seconds or as an HTTP date, in ms from `now`; undefined when absent or unreadable. */
export function parseRetryAfter(
  value: string | null | undefined,
  now: number = Date.now(),
): number | undefined {
  if (!value) return undefined
  const v = value.trim()
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000)
  const at = Date.parse(v)
  if (Number.isNaN(at)) return undefined
  return Math.max(0, at - now)
}

export interface HttpFailure {
  status: number
  statusText?: string
  /** The parsed JSON body, or undefined when it was not JSON (its bytes are never used). */
  body?: unknown
  retryAfter?: string | null
}

/**
 * Turn a non-2xx answer into a `ProviderError`. The text is a short field of a JSON error body, or else the
 * status line; never other body bytes.
 */
export function classifyHttp(
  res: HttpFailure,
  ctx: SanitizeContext = {},
  now: number = Date.now(),
): ProviderError {
  const { status, body } = res
  const raw = errorBodyText(body) ?? `HTTP ${status}${res.statusText ? ` ${res.statusText}` : ''}`
  const text = sanitizeProviderText(raw, ctx)
  const opts = { status }
  if (status === 401 || status === 403) return new ProviderError('auth', text, opts)
  if (cloudflareCodes(body).includes(CF_AUTH_CODE)) return new ProviderError('auth', text, opts)
  if (status === 400 && hasGeminiReason(body, 'API_KEY_INVALID')) return new ProviderError('auth', text, opts)
  if (status === 404) return new ProviderError('not_found', text, opts)
  if (status === 429) {
    const retryAfterMs = parseRetryAfter(res.retryAfter, now)
    return new ProviderError(
      'rate_limited',
      text,
      retryAfterMs === undefined ? opts : { status, retryAfterMs },
    )
  }
  if (status === 408 || status === 504) return new ProviderError('timeout', text, opts)
  if (TOO_LONG_RE.test(raw)) return new ProviderError('too_long', text, opts)
  if (status >= 500) return new ProviderError('server', text, opts)
  return new ProviderError('bad_input', text, opts)
}

/**
 * Cloudflare answers some failures with HTTP 200 and `success: false` (section 4.3): code 10000 is `auth`, a
 * context-length message `too_long`, anything else `bad_input`. Undefined for a successful envelope.
 */
export function classifyCloudflareEnvelope(
  body: unknown,
  ctx: SanitizeContext = {},
): ProviderError | undefined {
  if (!body || typeof body !== 'object' || (body as { success?: unknown }).success !== false) return undefined
  const raw = errorBodyText(body) ?? 'success: false'
  const text = sanitizeProviderText(raw, ctx)
  if (cloudflareCodes(body).includes(CF_AUTH_CODE)) return new ProviderError('auth', text, { status: 200 })
  if (TOO_LONG_RE.test(raw)) return new ProviderError('too_long', text, { status: 200 })
  return new ProviderError('bad_input', text, { status: 200 })
}

// ---- network errors ---------------------------------------------------------------------------------

/** Fixed texts by `err.code` (section 3.6). `err.message` carries hosts, ports and IPs and is never used. */
const NETWORK_CODES: Record<string, { kind: ProviderErrorKind; text: string }> = {
  ECONNREFUSED: { kind: 'unreachable', text: 'connection refused' },
  ENOTFOUND: { kind: 'unreachable', text: 'host not found' },
  EAI_AGAIN: { kind: 'unreachable', text: 'host not found' },
  ECONNRESET: { kind: 'unreachable', text: 'connection reset' },
  EPIPE: { kind: 'unreachable', text: 'connection reset' },
  ETIMEDOUT: { kind: 'unreachable', text: 'connection timed out' },
  EHOSTUNREACH: { kind: 'unreachable', text: 'host unreachable' },
  ENETUNREACH: { kind: 'unreachable', text: 'network unreachable' },
  UND_ERR_CONNECT_TIMEOUT: { kind: 'unreachable', text: 'connection timed out' },
  UND_ERR_SOCKET: { kind: 'unreachable', text: 'connection reset' },
  UND_ERR_HEADERS_TIMEOUT: { kind: 'timeout', text: 'no response headers in time' },
  UND_ERR_BODY_TIMEOUT: { kind: 'timeout', text: 'response body stalled' },
  CERT_HAS_EXPIRED: { kind: 'unreachable', text: 'TLS certificate has expired' },
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: { kind: 'unreachable', text: 'TLS certificate cannot be verified' },
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: { kind: 'unreachable', text: 'TLS certificate cannot be verified' },
  SELF_SIGNED_CERT_IN_CHAIN: { kind: 'unreachable', text: 'self-signed TLS certificate in chain' },
  DEPTH_ZERO_SELF_SIGNED_CERT: { kind: 'unreachable', text: 'self-signed TLS certificate' },
  ERR_TLS_CERT_ALTNAME_INVALID: { kind: 'unreachable', text: 'TLS certificate does not match the host' },
}

function codeOf(err: unknown): string | undefined {
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null
  if (typeof e?.code === 'string') return e.code
  if (typeof e?.cause?.code === 'string') return e.cause.code
  return undefined
}

/**
 * Turn a thrown `fetch` error into a `ProviderError`, from `err.code` (or `err.cause.code`) only. A
 * `ProviderError` passes through. Our own per-request timeout (`AbortSignal.timeout`, a `TimeoutError`) is
 * `timeout`. The caller checks its job signal first: an abort from it is `Stop`, not a provider error, and
 * any other `AbortError` that reaches here is treated as a timeout.
 */
export function classifyNetwork(err: unknown, timeoutMs?: number): ProviderError {
  if (err instanceof ProviderError) return err
  const name = (err as { name?: unknown } | null)?.name
  if (name === 'TimeoutError' || name === 'AbortError') {
    const s = timeoutMs === undefined ? '' : ` within ${Math.round(timeoutMs / 1000)} s`
    return new ProviderError('timeout', `no answer${s}`)
  }
  const code = codeOf(err)
  const known = code ? NETWORK_CODES[code] : undefined
  return known ? new ProviderError(known.kind, known.text) : new ProviderError('unreachable', 'network error')
}
