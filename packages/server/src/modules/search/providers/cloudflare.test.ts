import type { EmbeddingModelOptions } from '@spoor/shared'
import { describe, expect, it } from 'vitest'
import { headersOf, publicLookup, recordingFetch, row, vec } from '../../../../test/provider-fakes.js'
import { CloudflareProvider } from './cloudflare.js'
import { ProviderError } from './errors.js'
import { OutboundUrlError } from './http.js'
import { ProviderConfigError } from './row-provider.js'

const ACCOUNT = '0123456789abcdef0123456789abcdef'
const TOKEN = 'cf-token-AbCdEfGhIjKlMnOpQrStUvWxYz012345'

/** `{success, errors, messages, result: {shape, data: number[][]}}` (the BGE answer). */
function shapeAnswer(dims: number) {
  return (body: Record<string, unknown>) => {
    const texts = (body.text ?? body.input ?? body.contexts) as unknown[]
    return {
      success: true,
      errors: [],
      messages: [],
      result: { shape: [texts.length, dims], data: texts.map((_, i) => vec(dims, i)), pooling: 'cls' },
    }
  }
}

function cloudflare(
  over: {
    model?: string
    variant?: string
    dims?: number
    options?: EmbeddingModelOptions
    queryPrefix?: string
    passagePrefix?: string
    answer?: (body: Record<string, unknown>) => unknown
    status?: number
  } = {},
) {
  const dims = over.dims ?? 4
  const f = recordingFetch(over.answer ?? shapeAnswer(dims), over.status)
  const p = new CloudflareProvider({
    providerId: 'cf',
    config: { account_id: ACCOUNT },
    row: row({
      model: over.model ?? '@cf/baai/bge-base-en-v1.5',
      variant: over.variant ?? 'cls',
      dims,
      queryPrefix: over.queryPrefix ?? '',
      passagePrefix: over.passagePrefix ?? '',
      options: over.options ?? { request_format: 'text', pooling: 'cls' },
    }),
    secret: TOKEN,
    fetch: f.fn,
    lookup: publicLookup,
  })
  return { p, ...f }
}

describe('CloudflareProvider requests', () => {
  it('text format: posts {text, pooling} to /accounts/{id}/ai/run/{model} with the bearer token', async () => {
    const { p, calls } = cloudflare({ queryPrefix: 'Represent this sentence: ' })
    await p.embedQuery('q')
    await p.embedPassages(['a', 'b'])
    expect(calls[0]?.url).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/ai/run/@cf/baai/bge-base-en-v1.5`,
    )
    expect(calls[0]?.init.redirect).toBe('error')
    expect(headersOf(calls[0])).toEqual({
      'content-type': 'application/json',
      authorization: `Bearer ${TOKEN}`,
    })
    expect(calls[0]?.body).toEqual({ text: ['Represent this sentence: q'], pooling: 'cls' })
    expect(calls[1]?.body).toEqual({ text: ['a', 'b'], pooling: 'cls' })
    expect(calls[0]?.body).not.toHaveProperty('truncate_inputs')
  })

  it('text format without pooling (bge-m3) sends text only', async () => {
    const { p, calls } = cloudflare({
      model: '@cf/baai/bge-m3',
      variant: '',
      options: { request_format: 'text' },
    })
    await p.embedQuery('q')
    expect(calls[0]?.body).toEqual({ text: ['q'] })
    expect(p.tag).toBe('cf:@cf/baai/bge-m3/4')
  })

  it('input format (embeddinggemma-2): {input, dimensions} with the prompts in the text', async () => {
    const { p, calls } = cloudflare({
      model: '@cf/google/embeddinggemma-2',
      variant: '',
      options: { request_format: 'input', send_dimensions: true },
      queryPrefix: 'task: search result | query: ',
      passagePrefix: 'title: none | text: ',
      answer: (b) => ({
        success: true,
        errors: [],
        messages: [],
        result: {
          object: 'list',
          data: (b.input as string[])
            .map((_, i) => ({ object: 'embedding', index: i, embedding: vec(4, i) }))
            .reverse(),
          usage: { prompt_tokens: 3, total_tokens: 3 },
        },
      }),
    })
    const q = await p.embedQuery('shoes')
    const out = await p.embedPassages(['a', 'b'])
    expect(calls[0]?.body).toEqual({ input: ['task: search result | query: shoes'], dimensions: 4 })
    expect(calls[1]?.body).toEqual({
      input: ['title: none | text: a', 'title: none | text: b'],
      dimensions: 4,
    })
    // the OpenAI-like shape, re-ordered by index and normalised
    expect(Array.from(q)).toEqual(vec(4, 0, 1))
    expect(out.map((v) => Array.from(v))).toEqual([vec(4, 0, 1), vec(4, 1, 1)])
  })

  it('input format without send_dimensions sends no dimensions', async () => {
    const { p, calls } = cloudflare({
      model: '@cf/google/embeddinggemma-2',
      variant: '',
      options: { request_format: 'input' },
    })
    await p.embedQuery('q')
    expect(calls[0]?.body).toEqual({ input: ['q'] })
  })

  it('contexts format sends {contexts: [{text}]}', async () => {
    const { p, calls } = cloudflare({
      model: '@cf/baai/bge-m3',
      variant: '',
      options: { request_format: 'contexts' },
    })
    await p.embedPassages(['a', 'b'])
    expect(calls[0]?.body).toEqual({ contexts: [{ text: 'a' }, { text: 'b' }] })
  })

  it('has the fields of section 3.5', () => {
    const { p } = cloudflare()
    expect(p.kind).toBe('cloudflare')
    expect(p.hostClass).toBe('vendor')
    expect(p.tag).toBe('cf:@cf/baai/bge-base-en-v1.5@cls/4')
    expect(p.batch).toEqual({ initial: 32, max: 100 })
    expect(p.timeoutMs(100)).toBe(55_000)
    expect(p.testTimeoutMs).toBe(60_000)
  })

  it('passes the signal on and splits above batch.max', async () => {
    const { p, calls } = cloudflare()
    const ctl = new AbortController()
    const out = await p.embedPassages(
      Array.from({ length: 101 }, (_, i) => `t${i}`),
      { signal: ctl.signal },
    )
    expect(out).toHaveLength(101)
    expect(calls.map((c) => (c.body.text as string[]).length)).toEqual([100, 1])
    expect(calls.every((c) => c.init.signal === ctl.signal)).toBe(true)
  })
})

describe('CloudflareProvider responses and errors', () => {
  it('success: false with HTTP 200 is an error: code 10000 is auth', async () => {
    const { p } = cloudflare({
      answer: () => ({
        success: false,
        errors: [{ code: 10000, message: 'Authentication error' }],
        result: null,
      }),
    })
    const err = (await p.embedQuery('q').catch((e: unknown) => e)) as ProviderError
    expect(err).toBeInstanceOf(ProviderError)
    expect(err.kind).toBe('auth')
    expect(err.message).toBe('auth: Authentication error')
  })

  it('success: false with a context-length message is too_long, anything else bad_input', async () => {
    const long = cloudflare({
      answer: () => ({
        success: false,
        errors: [{ code: 3010, message: 'input exceeds the maximum context length' }],
      }),
    })
    await expect(long.p.embedQuery('q')).rejects.toMatchObject({ kind: 'too_long' })
    const other = cloudflare({
      answer: () => ({ success: false, errors: [{ code: 5006, message: 'Invalid input' }] }),
    })
    await expect(other.p.embedQuery('q')).rejects.toMatchObject({ kind: 'bad_input' })
  })

  it('an HTTP error keeps neither the token nor the account id in its text', async () => {
    const { p } = cloudflare({
      status: 400,
      answer: () => ({
        success: false,
        errors: [
          {
            code: 7003,
            message: `Could not route to /client/v4/accounts/${ACCOUNT}/ai/run with token ${TOKEN}`,
          },
        ],
      }),
    })
    const err = (await p.embedQuery('q').catch((e: unknown) => e)) as ProviderError
    expect(err.kind).toBe('bad_input')
    expect(err.message).not.toContain(ACCOUNT)
    expect(err.message).not.toContain(TOKEN)
  })

  it('checks count and width, and refuses a missing result', async () => {
    const wide = cloudflare({ answer: shapeAnswer(8) })
    await expect(wide.p.embedQuery('q')).rejects.toMatchObject({ kind: 'dims_mismatch' })
    const short = cloudflare({
      answer: () => ({ success: true, errors: [], result: { shape: [1, 4], data: [vec(4, 0)] } }),
    })
    await expect(short.p.embedPassages(['a', 'b'])).rejects.toMatchObject({ kind: 'bad_response' })
    const none = cloudflare({ answer: () => ({ success: true, errors: [], result: {} }) })
    await expect(none.p.embedQuery('q')).rejects.toMatchObject({ kind: 'bad_response' })
  })

  it('refuses a response over the size cap', async () => {
    const { p } = cloudflare({ answer: () => new Response('x'.repeat(70 * 1024), { status: 200 }) })
    await expect(p.embedQuery('q')).rejects.toMatchObject({ kind: 'bad_response' })
  })

  it('keeps the token out of JSON.stringify', () => {
    const { p } = cloudflare()
    expect(JSON.stringify(p)).not.toContain(TOKEN)
  })
})

describe('CloudflareProvider model and account checks', () => {
  function build(model: string, account = ACCOUNT) {
    return () =>
      new CloudflareProvider({
        providerId: 'cf',
        config: { account_id: account },
        row: row({ model }),
        secret: TOKEN,
      })
  }

  it('refuses a model name that leaves the /ai/run path', () => {
    expect(build('@cf/../../user/tokens/verify')).toThrow(ProviderConfigError)
    expect(build('@cf/baai/..')).toThrow(ProviderConfigError)
    expect(build('baai/bge-m3')).toThrow(ProviderConfigError)
    expect(build('@cf/baai/bge-m3?x=1')).toThrow(ProviderConfigError)
  })

  it('buildPath itself refuses a traversal even past the name check', async () => {
    const { buildPath } = await import('./http.js')
    expect(() =>
      buildPath(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/ai/run`, [
        '@cf/../../user/tokens/verify',
      ]),
    ).toThrow(OutboundUrlError)
  })

  it('needs a 32-hex account id', () => {
    expect(build('@cf/baai/bge-m3', 'not-an-account')).toThrow(ProviderConfigError)
    expect(build('@cf/baai/bge-m3', `${ACCOUNT}/../x`)).toThrow(ProviderConfigError)
  })

  it('ready() needs the token', async () => {
    const p = new CloudflareProvider({
      providerId: 'cf',
      config: { account_id: ACCOUNT },
      row: row({ model: '@cf/baai/bge-m3' }),
      secret: null,
    })
    await expect(p.ready()).rejects.toMatchObject({ kind: 'secret_unavailable' })
  })
})
