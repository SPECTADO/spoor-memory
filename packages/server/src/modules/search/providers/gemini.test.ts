import type { EmbeddingModelOptions } from '@spoor/shared'
import { describe, expect, it } from 'vitest'
import { headersOf, publicLookup, recordingFetch, row, vec } from '../../../../test/provider-fakes.js'
import { ProviderError } from './errors.js'
import { GeminiProvider } from './gemini.js'
import { OutboundUrlError } from './http.js'
import { ProviderConfigError } from './row-provider.js'

const KEY = 'AIzaSyTestKey0123456789abcdefghijklmno'
const URL_001 =
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:batchEmbedContents'

/** `{embeddings: [{values}]}` in request order. */
function geminiAnswer(dims: number) {
  return (body: Record<string, unknown>) => ({
    embeddings: (body.requests as unknown[]).map((_, i) => ({ values: vec(dims, i) })),
  })
}

function gemini(
  over: {
    model?: string
    dims?: number
    options?: EmbeddingModelOptions
    queryPrefix?: string
    passagePrefix?: string
    answer?: (body: Record<string, unknown>) => unknown
    status?: number
    secret?: string | null
  } = {},
) {
  const dims = over.dims ?? 4
  const f = recordingFetch(over.answer ?? geminiAnswer(dims), over.status)
  const p = new GeminiProvider({
    providerId: 'gemini',
    config: {},
    row: row({
      model: over.model ?? 'gemini-embedding-001',
      dims,
      maxInputTokens: 2048,
      queryPrefix: over.queryPrefix ?? '',
      passagePrefix: over.passagePrefix ?? '',
      options: over.options ?? {
        send_dimensions: true,
        task_type_query: 'RETRIEVAL_QUERY',
        task_type_passage: 'RETRIEVAL_DOCUMENT',
      },
    }),
    secret: over.secret === undefined ? KEY : over.secret,
    fetch: f.fn,
    lookup: publicLookup,
  })
  return { p, ...f }
}

describe('GeminiProvider requests', () => {
  it('gemini-embedding-001: batchEmbedContents with taskType and outputDimensionality, key in a header', async () => {
    const { p, calls } = gemini()
    await p.embedQuery('q')
    await p.embedPassages(['a', 'b'])
    expect(calls[0]?.url).toBe(URL_001)
    expect(calls[0]?.url).not.toContain(KEY)
    expect(calls[0]?.init.redirect).toBe('error')
    expect(headersOf(calls[0])).toEqual({ 'content-type': 'application/json', 'x-goog-api-key': KEY })
    expect(calls[0]?.body).toEqual({
      requests: [
        {
          model: 'models/gemini-embedding-001',
          content: { parts: [{ text: 'q' }] },
          embedContentConfig: { outputDimensionality: 4, taskType: 'RETRIEVAL_QUERY' },
        },
      ],
    })
    const reqs = calls[1]?.body.requests as { content: unknown; embedContentConfig: unknown }[]
    expect(reqs.map((r) => r.content)).toEqual([{ parts: [{ text: 'a' }] }, { parts: [{ text: 'b' }] }])
    expect(reqs[0]?.embedContentConfig).toEqual({ outputDimensionality: 4, taskType: 'RETRIEVAL_DOCUMENT' })
  })

  it('gemini-embedding-2: no taskType, the prompts go into the text, outputDimensionality always sent', async () => {
    const { p, calls } = gemini({
      model: 'gemini-embedding-2',
      options: { send_dimensions: true },
      queryPrefix: 'task: search result | query: ',
      passagePrefix: 'title: none | text: ',
    })
    await p.embedQuery('shoes')
    await p.embedPassages(['a'])
    expect(calls[0]?.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-2:batchEmbedContents',
    )
    expect(calls[0]?.body).toEqual({
      requests: [
        {
          model: 'models/gemini-embedding-2',
          content: { parts: [{ text: 'task: search result | query: shoes' }] },
          embedContentConfig: { outputDimensionality: 4 },
        },
      ],
    })
    const [req] = (calls[1]?.body.requests ?? []) as { content: unknown }[]
    expect(req?.content).toEqual({ parts: [{ text: 'title: none | text: a' }] })
  })

  it('sends outputDimensionality even without send_dimensions (the default width is above 2000)', async () => {
    const { p, calls } = gemini({ options: {} })
    await p.embedQuery('q')
    const [req] = (calls[0]?.body.requests ?? []) as { embedContentConfig: unknown }[]
    expect(req?.embedContentConfig).toEqual({ outputDimensionality: 4 })
  })

  it('normalises the vectors (001 below 3072 is not normalised by Google)', async () => {
    const { p } = gemini({
      answer: (b) => ({ embeddings: (b.requests as unknown[]).map(() => ({ values: [3, 4, 0, 0] })) }),
    })
    const v = await p.embedQuery('q')
    expect(Array.from(v)).toEqual([expect.closeTo(0.6, 6), expect.closeTo(0.8, 6), 0, 0])
  })

  it('has the fields of section 3.5', () => {
    const { p } = gemini()
    expect(p.kind).toBe('gemini')
    expect(p.hostClass).toBe('vendor')
    expect(p.tag).toBe('gemini:gemini-embedding-001/4')
    expect(p.batch).toEqual({ initial: 32, max: 100 })
    expect(p.timeoutMs(4)).toBe(31_000)
  })

  it('passes the signal on, one request up to 100, split above', async () => {
    const { p, calls } = gemini()
    const ctl = new AbortController()
    await p.embedPassages(
      Array.from({ length: 100 }, (_, i) => `t${i}`),
      { signal: ctl.signal },
    )
    expect(calls).toHaveLength(1)
    expect(calls[0]?.init.signal).toBe(ctl.signal)
    await p.embedPassages(Array.from({ length: 150 }, (_, i) => `t${i}`))
    expect(calls.slice(1).map((c) => (c.body.requests as unknown[]).length)).toEqual([100, 50])
  })
})

describe('GeminiProvider errors', () => {
  it('400 API_KEY_INVALID is auth, and the key never shows', async () => {
    const { p } = gemini({
      status: 400,
      answer: () => ({
        error: {
          code: 400,
          message: `API key not valid. Please pass a valid API key. (${KEY})`,
          status: 'INVALID_ARGUMENT',
          details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }],
        },
      }),
    })
    const err = (await p.embedQuery('q').catch((e: unknown) => e)) as ProviderError
    expect(err).toBeInstanceOf(ProviderError)
    expect(err.kind).toBe('auth')
    expect(err.message).not.toContain(KEY)
    expect(err.message).toContain('API key not valid')
  })

  it('429 RESOURCE_EXHAUSTED is rate_limited', async () => {
    const { p } = gemini({
      status: 429,
      answer: () => ({
        error: { code: 429, message: 'Resource has been exhausted', status: 'RESOURCE_EXHAUSTED' },
      }),
    })
    await expect(p.embedQuery('q')).rejects.toMatchObject({ kind: 'rate_limited' })
  })

  it('checks count and width, and refuses a body without embeddings', async () => {
    const wide = gemini({ answer: geminiAnswer(8) })
    await expect(wide.p.embedQuery('q')).rejects.toMatchObject({ kind: 'dims_mismatch' })
    const short = gemini({ answer: () => ({ embeddings: [{ values: vec(4, 0) }] }) })
    await expect(short.p.embedPassages(['a', 'b'])).rejects.toMatchObject({ kind: 'bad_response' })
    const none = gemini({ answer: () => ({}) })
    await expect(none.p.embedQuery('q')).rejects.toMatchObject({ kind: 'bad_response' })
  })

  it('refuses a response over the size cap', async () => {
    const { p } = gemini({ answer: () => new Response('x'.repeat(70 * 1024), { status: 200 }) })
    await expect(p.embedQuery('q')).rejects.toMatchObject({ kind: 'bad_response' })
  })

  it('keeps the key out of JSON.stringify; ready() needs it', async () => {
    expect(JSON.stringify(gemini().p)).not.toContain(KEY)
    await expect(gemini({ secret: null }).p.ready()).rejects.toMatchObject({ kind: 'secret_unavailable' })
  })
})

describe('GeminiProvider model checks', () => {
  function build(model: string) {
    return () => new GeminiProvider({ providerId: 'gemini', config: {}, row: row({ model }), secret: KEY })
  }

  it('refuses names outside the Gemini pattern', () => {
    expect(build('x/../../files')).toThrow(ProviderConfigError)
    expect(build('Gemini-Embedding')).toThrow(ProviderConfigError)
    expect(build('gemini-embedding-001:other')).toThrow(ProviderConfigError)
  })

  it('buildPath refuses x/../../files past the name check', async () => {
    const { buildPath } = await import('./http.js')
    expect(() =>
      buildPath('https://generativelanguage.googleapis.com/v1beta/models', [
        'x/../../files:batchEmbedContents',
      ]),
    ).toThrow(OutboundUrlError)
  })
})
