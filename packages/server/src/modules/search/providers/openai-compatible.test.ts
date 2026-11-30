import { describe, expect, it } from 'vitest'
import { headersOf, publicLookup, recordingFetch, row, vec } from '../../../../test/provider-fakes.js'
import { ProviderError } from './errors.js'
import { OpenAICompatibleProvider } from './openai-compatible.js'
import { ProviderConfigError } from './row-provider.js'

/** `{data: [{index, embedding}]}`, answered in reverse order to prove the re-ordering by `index`. */
function openaiAnswer(dims: number) {
  return (body: Record<string, unknown>) => ({
    data: (body.input as string[]).map((_, i) => ({ index: i, embedding: vec(dims, i) })).reverse(),
  })
}

const SECRET = 'sk-test-0123456789abcdef'

function openai(over: { send_dimensions?: boolean; secret?: string | null; dims?: number } = {}) {
  const f = recordingFetch(openaiAnswer(over.dims ?? 4))
  const p = new OpenAICompatibleProvider({
    kind: 'openai',
    providerId: 'openai',
    config: {},
    row: row({
      model: 'text-embedding-3-small',
      dims: over.dims ?? 4,
      maxInputTokens: 8191,
      options: { send_dimensions: over.send_dimensions ?? true },
    }),
    secret: over.secret === undefined ? SECRET : over.secret,
    fetch: f.fn,
    lookup: publicLookup,
  })
  return { p, ...f }
}

function compatible(
  over: {
    base_url?: string
    secret?: string | null
    send_encoding_format?: boolean
    allow_plain_http?: boolean
    queryPrefix?: string
    passagePrefix?: string
  } = {},
) {
  const f = recordingFetch(openaiAnswer(4))
  const p = new OpenAICompatibleProvider({
    kind: 'openai_compatible',
    providerId: 'lmstudio',
    config: {
      base_url: over.base_url ?? 'http://lmstudio:1234/v1/',
      ...(over.send_encoding_format === undefined ? {} : { send_encoding_format: over.send_encoding_format }),
      ...(over.allow_plain_http === undefined ? {} : { allow_plain_http: over.allow_plain_http }),
    },
    row: row({
      model: 'text-embedding-nomic-embed-text-v1.5',
      queryPrefix: over.queryPrefix ?? '',
      passagePrefix: over.passagePrefix ?? '',
    }),
    secret: over.secret ?? null,
    fetch: f.fn,
    lookup: publicLookup,
  })
  return { p, ...f }
}

describe('OpenAICompatibleProvider, kind openai', () => {
  it('posts to the fixed OpenAI URL with the bearer key, float encoding and dimensions', async () => {
    const { p, calls } = openai()
    const out = await p.embedPassages(['a', 'b', 'c'])
    expect(calls).toHaveLength(1)
    const [call] = calls
    expect(call?.url).toBe('https://api.openai.com/v1/embeddings')
    expect(call?.init.method).toBe('POST')
    expect(call?.init.redirect).toBe('error')
    expect(headersOf(call)).toEqual({
      'content-type': 'application/json',
      authorization: `Bearer ${SECRET}`,
    })
    expect(call?.body).toEqual({
      model: 'text-embedding-3-small',
      input: ['a', 'b', 'c'],
      encoding_format: 'float',
      dimensions: 4,
    })
    // order by `index`, L2-normalised
    expect(out.map((v) => Array.from(v))).toEqual([vec(4, 0, 1), vec(4, 1, 1), vec(4, 2, 1)])
  })

  it('has the vendor fields of section 3.5 and the tag of its provider id', () => {
    const { p } = openai()
    expect(p.kind).toBe('openai')
    expect(p.hostClass).toBe('vendor')
    expect(p.remote).toBe(true)
    expect(p.tag).toBe('openai:text-embedding-3-small/4')
    expect(p.batch).toEqual({ initial: 64, max: 128 })
    expect(p.timeoutMs(1)).toBe(30_250)
    expect(p.timeoutMs(1000)).toBe(90_000)
    expect(p.coldTimeoutMs).toBe(30_000)
    expect(p.testTimeoutMs).toBe(60_000)
  })

  it('omits dimensions without send_dimensions', async () => {
    const { p, calls } = openai({ send_dimensions: false })
    await p.embedQuery('q')
    expect(calls[0]?.body).not.toHaveProperty('dimensions')
  })

  it('ready() needs the key, without a network call', async () => {
    const { p, calls } = openai({ secret: null })
    await expect(p.ready()).rejects.toMatchObject({ kind: 'secret_unavailable' })
    expect(calls).toHaveLength(0)
    await expect(openai().p.ready()).resolves.toBeUndefined()
  })

  it('keeps the secret out of JSON.stringify and out of the error text', async () => {
    const f = recordingFetch(
      () =>
        new Response(JSON.stringify({ error: { message: `Incorrect API key provided: ${SECRET}` } }), {
          status: 401,
        }),
    )
    const p = new OpenAICompatibleProvider({
      kind: 'openai',
      providerId: 'openai',
      config: {},
      row: row({ model: 'text-embedding-3-small' }),
      secret: SECRET,
      fetch: f.fn,
      lookup: publicLookup,
    })
    expect(JSON.stringify(p)).not.toContain(SECRET)
    expect(JSON.stringify(p)).not.toContain('sk-test')
    const err = (await p.embedQuery('q').catch((e: unknown) => e)) as ProviderError
    expect(err).toBeInstanceOf(ProviderError)
    expect(err.kind).toBe('auth')
    expect(err.message).not.toContain(SECRET)
    expect(err.message).toContain('[redacted]')
  })
})

describe('OpenAICompatibleProvider, kind openai_compatible', () => {
  it('posts to {base_url}/embeddings without a key, with the row prefixes', async () => {
    const { p, calls } = compatible({ queryPrefix: 'search_query: ', passagePrefix: 'search_document: ' })
    await p.embedQuery('q')
    await p.embedPassages(['x'])
    expect(calls.map((c) => c.url)).toEqual([
      'http://lmstudio:1234/v1/embeddings',
      'http://lmstudio:1234/v1/embeddings',
    ])
    expect(headersOf(calls[0])).toEqual({ 'content-type': 'application/json' })
    expect(calls[0]?.body).toEqual({
      model: 'text-embedding-nomic-embed-text-v1.5',
      input: ['search_query: q'],
      encoding_format: 'float',
    })
    expect(calls[1]?.body.input).toEqual(['search_document: x'])
  })

  it('sends the key when one is set, and drops encoding_format when the provider turns it off', async () => {
    const { p, calls } = compatible({
      base_url: 'https://openrouter.ai/api/v1',
      secret: 'or-key-1234',
      send_encoding_format: false,
    })
    await p.embedQuery('q')
    expect(headersOf(calls[0]).authorization).toBe('Bearer or-key-1234')
    expect(calls[0]?.body).not.toHaveProperty('encoding_format')
    expect(p.hostClass).toBe('vendor')
  })

  it('has the self-hosted fields of section 3.5 for a private host', () => {
    const { p } = compatible()
    expect(p.hostClass).toBe('self_hosted')
    expect(p.tag).toBe('lmstudio:text-embedding-nomic-embed-text-v1.5/4')
    expect(p.batch).toEqual({ initial: 16, max: 64 })
    expect(p.timeoutMs(8)).toBe(23_000)
    expect(p.timeoutMs(500)).toBe(120_000)
    expect(p.coldTimeoutMs).toBe(120_000)
    expect(p.testTimeoutMs).toBe(120_000)
    expect(compatible({ base_url: 'http://192.168.1.20:8000/v1' }).p.hostClass).toBe('self_hosted')
  })

  it('refuses a key over plain http to a public host unless allow_plain_http', async () => {
    const refused = compatible({ base_url: 'http://embed.example.com/v1', secret: 'k-12345678' })
    await expect(refused.p.embedQuery('q')).rejects.toMatchObject({ reason: 'plain_http_with_key' })
    expect(refused.calls).toHaveLength(0)
    const allowed = compatible({
      base_url: 'http://embed.example.com/v1',
      secret: 'k-12345678',
      allow_plain_http: true,
    })
    await allowed.p.embedQuery('q')
    expect(allowed.calls).toHaveLength(1)
  })

  it('refuses a host that resolves to a metadata address before sending', async () => {
    const f = recordingFetch(openaiAnswer(4))
    const p = new OpenAICompatibleProvider({
      kind: 'openai_compatible',
      providerId: 'vllm',
      config: { base_url: 'https://vllm.example.com/v1' },
      row: row(),
      secret: null,
      fetch: f.fn,
      lookup: async () => [{ address: '169.254.169.254', family: 4 }],
    })
    await expect(p.embedQuery('q')).rejects.toMatchObject({ reason: 'blocked_destination' })
    expect(f.calls).toHaveLength(0)
  })

  it('needs base_url and a model name without @', () => {
    expect(
      () =>
        new OpenAICompatibleProvider({
          kind: 'openai_compatible',
          providerId: 'x',
          config: {},
          row: row(),
          secret: null,
        }),
    ).toThrow(ProviderConfigError)
    expect(
      () =>
        new OpenAICompatibleProvider({
          kind: 'openai_compatible',
          providerId: 'x',
          config: { base_url: 'http://x:1/v1' },
          row: row({ model: 'a@b' }),
          secret: null,
        }),
    ).toThrow(ProviderConfigError)
  })
})

describe('OpenAICompatibleProvider, responses', () => {
  it('passes the caller signal to fetch', async () => {
    const { p, calls } = compatible()
    const ctl = new AbortController()
    await p.embedPassages(['a'], { signal: ctl.signal })
    expect(calls[0]?.init.signal).toBe(ctl.signal)
  })

  it('sends one request up to batch.max and splits above it, under the one signal', async () => {
    const { p, calls } = compatible()
    const texts = Array.from({ length: 64 }, (_, i) => `t${i}`)
    await p.embedPassages(texts)
    expect(calls).toHaveLength(1)
    calls.length = 0
    const out = await p.embedPassages([...texts, 'extra'])
    expect(calls.map((c) => (c.body.input as string[]).length)).toEqual([64, 1])
    expect(out).toHaveLength(65)
    expect(calls[0]?.init.signal).toBe(calls[1]?.init.signal)
  })

  it('a catalog batchMax lowers batch.max', () => {
    const p = new OpenAICompatibleProvider({
      kind: 'openai',
      providerId: 'openai',
      config: {},
      row: row({ batchMax: 20 }),
      secret: SECRET,
    })
    expect(p.batch).toEqual({ initial: 20, max: 20 })
  })

  it('checks width and count', async () => {
    const wide = recordingFetch((b) => ({
      data: (b.input as string[]).map((_, i) => ({ index: i, embedding: vec(8, i) })),
    }))
    const p = new OpenAICompatibleProvider({
      kind: 'openai_compatible',
      providerId: 'x',
      config: { base_url: 'http://x:1/v1' },
      row: row(),
      secret: null,
      fetch: wide.fn,
      lookup: publicLookup,
    })
    await expect(p.embedQuery('q')).rejects.toMatchObject({ kind: 'dims_mismatch' })

    const short = recordingFetch(() => ({ data: [{ index: 0, embedding: vec(4, 0) }] }))
    const q = new OpenAICompatibleProvider({
      kind: 'openai_compatible',
      providerId: 'x',
      config: { base_url: 'http://x:1/v1' },
      row: row(),
      secret: null,
      fetch: short.fn,
      lookup: publicLookup,
    })
    await expect(q.embedPassages(['a', 'b'])).rejects.toMatchObject({ kind: 'bad_response' })
  })

  it('refuses a repeated index', async () => {
    const f = recordingFetch(() => ({
      data: [
        { index: 0, embedding: vec(4, 0) },
        { index: 0, embedding: vec(4, 1) },
      ],
    }))
    const p = new OpenAICompatibleProvider({
      kind: 'openai_compatible',
      providerId: 'x',
      config: { base_url: 'http://x:1/v1' },
      row: row(),
      secret: null,
      fetch: f.fn,
      lookup: publicLookup,
    })
    await expect(p.embedPassages(['a', 'b'])).rejects.toMatchObject({ kind: 'bad_response' })
  })

  it('refuses a response over the size cap', async () => {
    const huge = 'x'.repeat(4 * 24 + 64 * 1024 + 10)
    const f = recordingFetch(() => new Response(huge, { status: 200 }))
    const p = new OpenAICompatibleProvider({
      kind: 'openai_compatible',
      providerId: 'x',
      config: { base_url: 'http://x:1/v1' },
      row: row(),
      secret: null,
      fetch: f.fn,
      lookup: publicLookup,
    })
    await expect(p.embedQuery('q')).rejects.toMatchObject({ kind: 'bad_response' })
  })

  it('counts tokens as chars / 3 for large windows and conservatively for small ones', () => {
    const big = openai().p
    expect(big.countTokens('abcdef')).toBe(2)
    const small = compatible().p
    expect(small.countTokens('abcdef')).toBeGreaterThanOrEqual(6)
  })
})
