import { describe, expect, it, vi } from 'vitest'
import type { embeddingModels } from '../../../db/schema.js'
import { ProviderError } from './errors.js'
import type { LookupFn } from './http.js'
import { catalogModelRow, type ModelRowInput } from './model-input.js'
import { OllamaProvider, ollamaKeepAlive } from './ollama.js'
import { envModelRow } from './registry.js'
import { type FetchFn, VOYAGE_BASE_URL, VoyageProvider } from './remote.js'

// Slice S3b of docs/design/embedding-providers.md (sections 4.2 and 4.3): Ollama and Voyage built from a model row.

const SECRET = 'sk-test-0123456789abcdefSECRET'

interface Call {
  url: string
  init: RequestInit
  body: Record<string, unknown> & { input: string[] }
}

function fakeOllama(dims: number, extra: Record<string, unknown> = {}) {
  const calls: Call[] = []
  const fn: FetchFn = async (url, init) => {
    const body = JSON.parse(String(init.body)) as Call['body']
    calls.push({ url, init, body })
    const embeddings = body.input.map((_, i) =>
      Array.from({ length: dims }, (_, d) => (d === i % dims ? 2 : 0)),
    )
    return new Response(JSON.stringify({ model: body.model, embeddings, ...extra }), { status: 200 })
  }
  return { fn, calls }
}

function fakeVoyage(dims: number) {
  const calls: Call[] = []
  const fn: FetchFn = async (url, init) => {
    const body = JSON.parse(String(init.body)) as Call['body']
    calls.push({ url, init, body })
    const data = body.input.map((_, index) => ({
      index,
      embedding: Array.from({ length: dims }, (_, d) => (d === index % dims ? 5 : 0)),
    }))
    return new Response(JSON.stringify({ data }), { status: 200 })
  }
  return { fn, calls }
}

/** A public address, so the destination check passes without DNS. */
const publicLookup: LookupFn = async () => [{ address: '203.0.113.7', family: 4 }]

function row(over: Partial<ModelRowInput> = {}): ModelRowInput {
  return {
    model: 'embeddinggemma',
    variant: '',
    dims: 4,
    maxInputTokens: 2048,
    queryPrefix: 'Q: ',
    passagePrefix: 'P: ',
    options: {},
    ...over,
  }
}

function headers(c: Call | undefined): Record<string, string> {
  return (c?.init.headers ?? {}) as Record<string, string>
}

describe('model rows', () => {
  it('a selected embedding_models row is a ModelRowInput', () => {
    const selected = {} as typeof embeddingModels.$inferSelect
    const input: ModelRowInput = selected
    expect(input).toBe(selected)
  })

  it('the 0.9.1 env row comes from the catalog; an unknown model gets no prompt and 512 tokens', () => {
    expect(catalogModelRow('ollama', 'embeddinggemma:300m', 768)).toMatchObject({
      model: 'embeddinggemma:300m',
      variant: '',
      dims: 768,
      maxInputTokens: 2048,
      queryPrefix: 'task: search result | query: ',
      passagePrefix: 'title: none | text: ',
      options: {},
    })
    expect(catalogModelRow('ollama', 'all-minilm', 384)).toEqual({
      model: 'all-minilm',
      variant: '',
      dims: 384,
      maxInputTokens: 512,
      queryPrefix: '',
      passagePrefix: '',
      options: {},
    })
  })

  it.each([
    ['ollama', 'mxbai-embed-large', 1024],
    ['ollama', 'bge-m3', 1024],
    ['ollama', 'qwen3-embedding:0.6b', 1024],
    ['ollama', 'embeddinggemma:300m', 768],
    ['ollama', 'hf.co/org/EmbeddingGemma:300m', 768],
    ['ollama', 'nomic-embed-text', 768],
    ['voyage', 'voyage-3.5', 1024],
    ['openai', 'text-embedding-3-small', 1536],
  ] as const)('the env-shape row of %s %s equals the seeded env row (0.9.1 parity)', (kind, model, dims) => {
    const seeded = envModelRow(kind, model, dims)
    expect(catalogModelRow(kind, model, dims)).toEqual({
      model,
      variant: '',
      dims,
      maxInputTokens: seeded.max_input_tokens,
      queryPrefix: seeded.query_prefix,
      passagePrefix: seeded.passage_prefix,
      options: seeded.options,
    })
  })

  it('mxbai-embed-large, bge-m3 and qwen3-embedding keep 0.9.1 behaviour: no prompt, 512 tokens', () => {
    for (const model of ['mxbai-embed-large', 'bge-m3', 'qwen3-embedding:0.6b']) {
      expect(catalogModelRow('ollama', model, 1024)).toMatchObject({
        maxInputTokens: 512,
        queryPrefix: '',
        passagePrefix: '',
      })
    }
  })
})

describe('OllamaProvider from a model row', () => {
  it('builds the tag from the provider id, model, variant and dims; prompts come from the row', async () => {
    const f = fakeOllama(4)
    const p = new OllamaProvider({
      provider: { id: 'ollama-gpu', baseUrl: 'http://gpu-box:11434/' },
      model: row({ variant: 'v2' }),
      fetch: f.fn,
      lookup: publicLookup,
    })
    expect([p.name, p.kind, p.tag, p.maxInputTokens]).toEqual([
      'ollama-gpu',
      'ollama',
      'ollama-gpu:embeddinggemma@v2/4',
      2048,
    ])
    await p.embedQuery('q')
    await p.embedPassages(['a', 'b'])
    expect(f.calls[0]?.url).toBe('http://gpu-box:11434/api/embed')
    expect(f.calls[0]?.body).toEqual({ model: 'embeddinggemma', input: ['Q: q'], truncate: false })
    expect(f.calls[1]?.body.input).toEqual(['P: a', 'P: b'])
    expect(headers(f.calls[0]).authorization).toBeUndefined()
  })

  it('sends dimensions only with options.send_dimensions', async () => {
    const f = fakeOllama(4)
    const p = new OllamaProvider({
      provider: { id: 'ollama', baseUrl: 'http://ollama:11434' },
      model: row({ options: { send_dimensions: true } }),
      fetch: f.fn,
      lookup: publicLookup,
    })
    await p.embedPassages(['a'])
    expect(f.calls[0]?.body.dimensions).toBe(4)
  })

  it('sends keep_alive when configured: -1 and 0 as numbers, durations as strings', async () => {
    expect([ollamaKeepAlive('-1'), ollamaKeepAlive('0'), ollamaKeepAlive('30m')]).toEqual([-1, 0, '30m'])
    for (const [keepAlive, sent] of [
      ['-1', -1],
      ['30m', '30m'],
    ] as const) {
      const f = fakeOllama(4)
      const p = new OllamaProvider({
        provider: { id: 'ollama', baseUrl: 'http://ollama:11434', keepAlive },
        model: row(),
        fetch: f.fn,
        lookup: publicLookup,
      })
      await p.embedQuery('q')
      expect(f.calls[0]?.body.keep_alive).toBe(sent)
    }
  })

  it('sends the bearer key when one is configured, and never shows it', async () => {
    const f = fakeOllama(4)
    const p = new OllamaProvider({
      provider: { id: 'ollama', baseUrl: 'https://ollama.example.com' },
      model: row(),
      secret: SECRET,
      fetch: f.fn,
      lookup: publicLookup,
    })
    await p.embedQuery('q')
    expect(headers(f.calls[0]).authorization).toBe(`Bearer ${SECRET}`)
    expect(JSON.stringify(p)).not.toContain(SECRET)

    const echo = new OllamaProvider({
      provider: { id: 'ollama', baseUrl: 'https://ollama.example.com' },
      model: row(),
      secret: SECRET,
      fetch: async () => new Response(JSON.stringify({ error: `bad key ${SECRET}` }), { status: 401 }),
      lookup: publicLookup,
    })
    const err = (await echo.embedQuery('q').catch((e: unknown) => e)) as ProviderError
    expect(err).toBeInstanceOf(ProviderError)
    expect(err.kind).toBe('auth')
    expect(err.message).not.toContain(SECRET)
  })

  it('checks the destination before each request: metadata, a resolved link-local address, a key over http', async () => {
    const fetchFn = vi.fn<FetchFn>()
    const build = (baseUrl: string, opts: { secret?: string; allowPlainHttp?: boolean; lookup?: LookupFn }) =>
      new OllamaProvider({
        provider: { id: 'ollama', baseUrl, allowPlainHttp: opts.allowPlainHttp },
        model: row(),
        secret: opts.secret,
        fetch: fetchFn,
        lookup: opts.lookup ?? publicLookup,
      })
    await expect(build('http://169.254.169.254', {}).embedQuery('q')).rejects.toMatchObject({
      kind: 'unreachable',
      reason: 'blocked_destination',
    })
    const rebound: LookupFn = async () => [{ address: '169.254.169.254', family: 4 }]
    await expect(
      build('http://ollama.example.com', { lookup: rebound }).embedQuery('q'),
    ).rejects.toMatchObject({ reason: 'blocked_destination' })
    await expect(
      build('http://ollama.example.com', { secret: SECRET }).embedQuery('q'),
    ).rejects.toMatchObject({
      reason: 'plain_http_with_key',
    })
    expect(fetchFn).not.toHaveBeenCalled()

    // allowed: a key over http to a private host, or to a public one with allow_plain_http
    const ok = fakeOllama(4)
    for (const p of [
      new OllamaProvider({
        provider: { id: 'ollama', baseUrl: 'http://10.0.0.5:11434' },
        model: row(),
        secret: SECRET,
        fetch: ok.fn,
      }),
      new OllamaProvider({
        provider: { id: 'ollama', baseUrl: 'http://ollama.example.com', allowPlainHttp: true },
        model: row(),
        secret: SECRET,
        fetch: ok.fn,
        lookup: publicLookup,
      }),
    ]) {
      await p.embedQuery('q')
    }
    expect(ok.calls).toHaveLength(2)
  })

  it('an abort during the destination check is a timeout and sends nothing', async () => {
    const fetchFn = vi.fn<FetchFn>()
    const p = new OllamaProvider({
      provider: { id: 'ollama', baseUrl: 'http://ollama.example.com' },
      model: row(),
      fetch: fetchFn,
      lookup: () => new Promise(() => {}),
    })
    const ac = new AbortController()
    const pending = p.embedPassages(['a'], { signal: ac.signal })
    ac.abort(new DOMException('timed out', 'TimeoutError'))
    await expect(pending).rejects.toMatchObject({ kind: 'timeout' })
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('passes the caller signal to fetch', async () => {
    let seen: AbortSignal | undefined
    const f = fakeOllama(4)
    const p = new OllamaProvider({
      provider: { id: 'ollama', baseUrl: 'http://ollama:11434' },
      model: row(),
      fetch: (url, init) => {
        seen = init.signal ?? undefined
        return f.fn(url, init)
      },
      lookup: publicLookup,
    })
    const ac = new AbortController()
    await p.embedPassages(['a'], { signal: ac.signal })
    expect(seen).toBe(ac.signal)
  })

  it("records Ollama's load_duration (ns) in ms and logs a model load at debug level", async () => {
    const debug = vi.fn()
    const p = new OllamaProvider({
      provider: { id: 'ollama', baseUrl: 'http://ollama:11434' },
      model: row(),
      fetch: fakeOllama(4, { load_duration: 2_400_000_000 }).fn,
      lookup: publicLookup,
      logger: { debug },
    })
    expect(p.lastLoadMs).toBeNull()
    await p.embedQuery('q')
    expect(p.lastLoadMs).toBe(2400)
    expect(debug).toHaveBeenCalledWith(
      { tag: 'ollama:embeddinggemma/4', load_ms: 2400 },
      'ollama loaded the model',
    )
  })
})

describe('Ollama prompt parity with 0.9.1 (section 4.2)', () => {
  // 0.9.1's PROFILES table in ollama.ts, verbatim.
  const PROFILES_091: Record<string, { query: string; passage: string; maxInputTokens: number }> = {
    embeddinggemma: {
      query: 'task: search result | query: ',
      passage: 'title: none | text: ',
      maxInputTokens: 2048,
    },
    'nomic-embed-text': { query: 'search_query: ', passage: 'search_document: ', maxInputTokens: 2048 },
    'nomic-embed-text-v2-moe': { query: 'search_query: ', passage: 'search_document: ', maxInputTokens: 512 },
  }
  const spellings: [string, string][] = [
    ['embeddinggemma', 'embeddinggemma'],
    ['embeddinggemma:latest', 'embeddinggemma'],
    ['embeddinggemma:300m', 'embeddinggemma'],
    ['hf.co/org/EmbeddingGemma:300m', 'embeddinggemma'],
    ['nomic-embed-text', 'nomic-embed-text'],
    ['nomic-embed-text:v1.5', 'nomic-embed-text'],
    ['nomic-embed-text-v2-moe', 'nomic-embed-text-v2-moe'],
    ['nomic-embed-text-v2-moe:latest', 'nomic-embed-text-v2-moe'],
  ]

  it.each(spellings)('%s sends the 0.9.1 prompts and has the 0.9.1 window', async (model, family) => {
    const want = PROFILES_091[family] as (typeof PROFILES_091)[string]
    const f = fakeOllama(8)
    // the env path (createEmbeddingRegistry) and the row path with the seed's row give the same requests
    const env = new OllamaProvider({ baseUrl: 'http://ollama:11434', model, dims: 8, fetch: f.fn })
    const seeded = new OllamaProvider({
      provider: { id: 'ollama', baseUrl: 'http://ollama:11434' },
      model: catalogModelRow('ollama', model, 8),
      fetch: f.fn,
      lookup: publicLookup,
    })
    for (const p of [env, seeded]) {
      expect(p.tag).toBe(`ollama:${model}/8`)
      expect(p.maxInputTokens).toBe(want.maxInputTokens)
      await p.embedQuery('q')
      await p.embedPassages(['d'])
    }
    const sent = f.calls.map((c) => ({ input: c.body.input[0], dimensions: c.body.dimensions }))
    const one = [
      { input: `${want.query}q`, dimensions: undefined },
      { input: `${want.passage}d`, dimensions: undefined },
    ]
    expect(sent).toEqual([...one, ...one])
  })
})

describe('VoyageProvider from a model row', () => {
  const voyageRow = (over: Partial<ModelRowInput> = {}) =>
    row({
      model: 'voyage-3.5',
      dims: 3,
      maxInputTokens: 32000,
      queryPrefix: '',
      passagePrefix: '',
      options: { send_dimensions: true },
      ...over,
    })

  it('posts to the fixed Voyage URL with the key, input_type and output_dimension', async () => {
    const f = fakeVoyage(3)
    const p = new VoyageProvider({
      provider: { id: 'voyage' },
      model: voyageRow(),
      secret: SECRET,
      fetch: f.fn,
    })
    expect([p.name, p.kind, p.tag, p.maxInputTokens, p.hostClass]).toEqual([
      'voyage',
      'voyage',
      'voyage:voyage-3.5/3',
      32000,
      'vendor',
    ])
    const q = await p.embedQuery('q')
    await p.embedPassages(['d1', 'd2'])
    expect(f.calls[0]?.url).toBe(`${VOYAGE_BASE_URL}/embeddings`)
    expect(f.calls[0]?.body).toEqual({
      model: 'voyage-3.5',
      input: ['q'],
      input_type: 'query',
      output_dimension: 3,
    })
    expect(f.calls[1]?.body).toMatchObject({ input: ['d1', 'd2'], input_type: 'document' })
    expect(headers(f.calls[0]).authorization).toBe(`Bearer ${SECRET}`)
    expect(Math.hypot(...q)).toBeCloseTo(1)
  })

  it('applies the row prefixes and variant', async () => {
    const f = fakeVoyage(3)
    const p = new VoyageProvider({
      provider: { id: 'voyage' },
      model: voyageRow({ variant: 'v2', queryPrefix: 'q> ', passagePrefix: 'p> ' }),
      secret: SECRET,
      fetch: f.fn,
    })
    expect(p.tag).toBe('voyage:voyage-3.5@v2/3')
    await p.embedQuery('q')
    await p.embedPassages(['d'])
    expect(f.calls.map((c) => c.body.input[0])).toEqual(['q> q', 'p> d'])
  })

  it('keeps the key private and out of error text', async () => {
    const p = new VoyageProvider({
      provider: { id: 'voyage' },
      model: voyageRow(),
      secret: SECRET,
      fetch: async () =>
        new Response(JSON.stringify({ detail: `key ${SECRET} is invalid` }), { status: 401 }),
    })
    expect(JSON.stringify(p)).not.toContain(SECRET)
    expect(Object.values(p)).not.toContain(SECRET)
    const err = (await p.embedQuery('q').catch((e: unknown) => e)) as ProviderError
    expect(err.kind).toBe('auth')
    expect(err.message).not.toContain(SECRET)
  })

  it('without a key: ready() and every request are secret_unavailable, nothing is sent', async () => {
    const fetchFn = vi.fn<FetchFn>()
    const p = new VoyageProvider({
      provider: { id: 'voyage' },
      model: voyageRow(),
      secret: null,
      fetch: fetchFn,
    })
    await expect(p.ready()).rejects.toMatchObject({ kind: 'secret_unavailable' })
    await expect(p.embedPassages(['d'])).rejects.toMatchObject({ kind: 'secret_unavailable' })
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('the 0.9.1 env shape still gives the same tag, window and request', async () => {
    const f = fakeVoyage(3)
    const p = new VoyageProvider({ apiKey: SECRET, model: 'voyage-3-large', dims: 3, fetch: f.fn })
    expect([p.tag, p.maxInputTokens]).toEqual(['voyage:voyage-3-large/3', 32000])
    await p.embedQuery('q')
    expect(f.calls[0]?.body).toEqual({
      model: 'voyage-3-large',
      input: ['q'],
      input_type: 'query',
      output_dimension: 3,
    })
  })
})
