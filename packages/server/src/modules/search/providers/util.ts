/** Small helpers shared by the embedding providers. */
import { classifyHttp, classifyNetwork, ProviderError, type SanitizeContext } from './errors.js'
import { ERROR_BODY_CAP, readCapped, readCappedJson } from './http.js'

export type FetchFn = (input: string, init: RequestInit) => Promise<Response>

/** L2-normalise in place (a zero vector stays zero). */
export function l2normalize(v: Float32Array): Float32Array {
  let sum = 0
  for (const x of v) sum += x * x
  const n = Math.sqrt(sum)
  if (n > 0) for (let i = 0; i < v.length; i++) v[i] = (v[i] as number) / n
  return v
}

export function batches<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

/**
 * Batches of `size` with texts of similar length together (shortest first), each entry carrying its index in
 * `texts`. A batch is padded to its longest member, so a long text among short ones makes every one of them
 * cost as much as it does; grouped by token count, a mixed run of the local model is about 10 to 20 % faster.
 * `length` is the provider's token count: UTF-16 length is a poor stand-in (it left most of the padding in
 * place for short memories). One batch or less is returned as it came, without measuring anything.
 */
export function batchesByLength(
  texts: readonly string[],
  size: number,
  length: (text: string) => number,
): { index: number; text: string }[][] {
  const entries = texts.map((text, index) => ({ index, text }))
  if (entries.length <= size) return entries.length > 0 ? [entries] : []
  const measured = entries.map((e) => ({ e, n: length(e.text) }))
  measured.sort((a, b) => a.n - b.n || a.e.index - b.e.index)
  return batches(
    measured.map((m) => m.e),
    size,
  )
}

/** Runs tasks one at a time, in order (one inference at a time keeps the HTTP server responsive). */
export class SerialQueue {
  #tail: Promise<unknown> = Promise.resolve()

  run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(task, task)
    this.#tail = next.catch(() => undefined)
    return next
  }
}

export class EmbeddingTimeoutError extends Error {
  constructor(ms: number) {
    super(`embedding timed out after ${ms} ms`)
    this.name = 'EmbeddingTimeoutError'
  }
}

/** Reject after `ms` (the underlying work is not cancelled; its result is ignored). */
export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new EmbeddingTimeoutError(ms)), ms)
  })
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer))
}

/** `${name}:${model}${variant ? '@' + variant : ''}/${dims}` */
export function providerTag(name: string, model: string, variant: string, dims: number): string {
  return `${name}:${model}${variant ? `@${variant}` : ''}/${dims}`
}

/** Model tags and dims are inlined into vector SQL; both must pass these checks (auth-and-security.md 10). */
export const TAG_RE = /^[A-Za-z0-9:/@._-]+$/

export function assertSafeTag(tag: string): string {
  if (!TAG_RE.test(tag) || tag.length > 200) throw new Error(`unsafe model tag ${JSON.stringify(tag)}`)
  return tag
}

export function assertSafeDims(dims: number): number {
  if (!Number.isInteger(dims) || dims < 1 || dims > 2000) throw new Error(`unsafe dims ${dims}`)
  return dims
}

/** The dims encoded at the end of a tag (`…/384`), or null. */
export function dimsOfTag(tag: string): number | null {
  const m = /\/(\d{1,4})$/.exec(tag)
  return m ? Number.parseInt(m[1] as string, 10) : null
}

/**
 * A conservative counter for when no tokenizer is available (provider not loaded, or a tag no provider in
 * this image serves): one token per BMP code point, two above, plus special tokens and the prefix. No real
 * subword tokenizer produces more, so chunks cut with it always fit the model later.
 */
export function fallbackCount(text: string): number {
  let n = 8
  for (const ch of text) n += (ch.codePointAt(0) as number) > 0xffff ? 2 : 1
  return n
}

// ---- requests (docs/design/embedding-providers.md sections 3.3, 3.6 and 4.3) ---------------------------

/**
 * Settle with `p`, or reject with the signal's reason as soon as it aborts: a provider that ignores the signal
 * (or keeps computing after it) no longer holds its caller. The work itself is not cancelled.
 */
export function raceSignal<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return p
  if (signal.aborted) {
    p.catch(() => {})
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(e)
      },
    )
  })
}

export interface JsonRequest {
  url: string
  headers: Record<string, string>
  body: unknown
  /** The caller's signal (the job's signal joined with the per-request timeout). */
  signal: AbortSignal
  /** The success body's cap (`embeddingResponseCap`). */
  cap: number
  /** What the error text is cleaned of (section 3.6). */
  sanitize: SanitizeContext
}

/**
 * `POST` JSON and parse the JSON answer. Every failure is a `ProviderError`: a thrown `fetch` error by its
 * `err.code` only, a non-2xx answer by its status and a short field of its JSON body (read with a 64 KiB cap), a
 * body over `cap` or not JSON as `bad_response`. Redirects are refused.
 */
export async function postJson(fetchFn: FetchFn, req: JsonRequest): Promise<unknown> {
  let res: Response
  try {
    res = await fetchFn(req.url, {
      method: 'POST',
      headers: req.headers,
      body: JSON.stringify(req.body),
      signal: req.signal,
      redirect: 'error',
    })
  } catch (err) {
    throw classifyNetwork(err)
  }
  try {
    if (!res.ok) throw await httpError(res, req.sanitize)
    return await readCappedJson(res, req.cap)
  } catch (err) {
    throw classifyNetwork(err)
  }
}

/** A non-2xx answer as a `ProviderError`; the body is used only as JSON, read with the 64 KiB cap. */
export async function httpError(res: Response, sanitize: SanitizeContext): Promise<ProviderError> {
  let body: unknown
  try {
    const text = await readCapped(res, ERROR_BODY_CAP)
    body = JSON.parse(text) as unknown
  } catch {
    body = undefined // not JSON, too large or cut off: the status line speaks instead
  }
  return classifyHttp(
    { status: res.status, statusText: res.statusText, body, retryAfter: res.headers.get('retry-after') },
    sanitize,
  )
}

/**
 * Check a provider's vectors (count and width) and L2-normalise them. Every vector of the same wrong width is
 * `dims_mismatch` (a model setting, section 3.3); anything else that is not `n` vectors of `dims` numbers is
 * `bad_response`.
 */
export function checkVectors(rows: unknown, n: number, dims: number): Float32Array[] {
  if (!Array.isArray(rows)) {
    throw new ProviderError('bad_response', `the response has no vectors for ${n} input${n === 1 ? '' : 's'}`)
  }
  if (rows.length !== n) {
    throw new ProviderError('bad_response', `the response has ${rows.length} vectors for ${n} inputs`)
  }
  const widths = new Set(rows.map((v) => (Array.isArray(v) ? v.length : -1)))
  if (widths.has(-1))
    throw new ProviderError('bad_response', 'the response has an entry that is not a vector')
  const [only] = [...widths]
  if (widths.size === 1 && only !== undefined && only !== dims && n > 0) {
    throw new ProviderError('dims_mismatch', `the model returned width ${only}, the model is set to ${dims}`)
  }
  if (widths.size > 1) throw new ProviderError('bad_response', 'the response has vectors of different widths')
  return rows.map((v) => {
    const out = Float32Array.from(v as number[])
    if (out.some((x) => !Number.isFinite(x))) {
      throw new ProviderError('bad_response', 'the response has a vector with a value that is not a number')
    }
    return l2normalize(out)
  })
}
