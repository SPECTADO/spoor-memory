/** Fakes for the fake-fetch tests of the row-built providers (docs/design/embedding-providers.md section 15). */
import type { LookupFn } from '../src/modules/search/providers/http.js'
import type { ProviderModelRow } from '../src/modules/search/providers/row-provider.js'
import type { FetchFn } from '../src/modules/search/providers/util.js'

export interface Call {
  url: string
  init: RequestInit
  body: Record<string, unknown>
}

/** A fetch that records every call and answers with `answer(body)` as JSON (or a ready `Response`). */
export function recordingFetch(
  answer: (body: Record<string, unknown>, url: string) => unknown,
  status = 200,
) {
  const calls: Call[] = []
  const fn: FetchFn = async (url, init) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>
    calls.push({ url, init, body })
    const out = answer(body, url)
    if (out instanceof Response) return out
    return new Response(JSON.stringify(out), { status, headers: { 'content-type': 'application/json' } })
  }
  return { fn, calls }
}

/** A vector of `dims` with 3 at position `i % dims` (normalised: 1 there). */
export function vec(dims: number, i: number, scale = 3): number[] {
  return Array.from({ length: dims }, (_, d) => (d === i % dims ? scale : 0))
}

/** Every name resolves to a public address. */
export const publicLookup: LookupFn = async () => [{ address: '203.0.113.10', family: 4 }]

export function row(over: Partial<ProviderModelRow> = {}): ProviderModelRow {
  return {
    model: 'm',
    variant: '',
    dims: 4,
    maxInputTokens: 512,
    queryPrefix: '',
    passagePrefix: '',
    options: {},
    ...over,
  }
}

export function headersOf(call: Call | undefined): Record<string, string> {
  return (call?.init.headers ?? {}) as Record<string, string>
}
