import { describe, expect, it } from 'vitest'
import {
  classifyCloudflareEnvelope,
  classifyHttp,
  classifyNetwork,
  errorLevel,
  PROVIDER_ERROR_KINDS,
  ProviderError,
  parseRetryAfter,
  sanitizeProviderText,
} from './errors.js'

describe('ProviderError', () => {
  it('is `<kind>: <text>`, capped at 300, with its level', () => {
    const e = new ProviderError('not_found', 'model "bge-m3" not found', { status: 404 })
    expect(e.message).toBe('not_found: model "bge-m3" not found')
    expect(e.status).toBe(404)
    expect(e.level).toBe('model')
    expect(new ProviderError('server', 'x'.repeat(400)).message).toHaveLength(300)
  })

  it('maps every kind to the level of the design table', () => {
    const levels = Object.fromEntries(PROVIDER_ERROR_KINDS.map((k) => [k, errorLevel(k)]))
    expect(levels).toEqual({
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
    })
  })
})

describe('classifyHttp', () => {
  const kind = (status: number, body?: unknown, retryAfter?: string) =>
    classifyHttp({ status, body, retryAfter }).kind

  it('classifies by status', () => {
    expect(kind(401)).toBe('auth')
    expect(kind(403)).toBe('auth')
    expect(kind(404)).toBe('not_found')
    expect(kind(429)).toBe('rate_limited')
    expect(kind(408)).toBe('timeout')
    expect(kind(504)).toBe('timeout')
    expect(kind(400)).toBe('bad_input')
    expect(kind(413)).toBe('bad_input')
    expect(kind(422)).toBe('bad_input')
    expect(kind(500)).toBe('server')
    expect(kind(502)).toBe('server')
    expect(kind(503)).toBe('server')
  })

  it('takes the text from the JSON error fields only, else the status line', () => {
    expect(
      classifyHttp({ status: 404, body: { error: 'model "bge-m3" not found, try pulling it first' } })
        .message,
    ).toBe('not_found: model "bge-m3" not found, try pulling it first')
    expect(classifyHttp({ status: 400, body: { error: { message: 'bad thing', type: 'x' } } }).message).toBe(
      'bad_input: bad thing',
    )
    expect(classifyHttp({ status: 400, body: { message: 'plain message' } }).message).toBe(
      'bad_input: plain message',
    )
    expect(
      classifyHttp({ status: 400, body: { success: false, errors: [{ code: 5006, message: 'cf says no' }] } })
        .message,
    ).toBe('bad_input: cf says no')
    expect(classifyHttp({ status: 502, statusText: 'Bad Gateway', body: undefined }).message).toBe(
      'server: HTTP 502 Bad Gateway',
    )
    // unknown fields of the body are never used
    expect(classifyHttp({ status: 500, body: { detail: 'secret internals' } }).message).toBe(
      'server: HTTP 500',
    )
  })

  it('recognises context-window messages as too_long', () => {
    expect(kind(400, { error: 'the input length exceeds the context length' })).toBe('too_long')
    expect(kind(500, { error: 'input length exceeds the context length' })).toBe('too_long')
    expect(
      kind(400, {
        error: { message: "This model's maximum context length is 8192 tokens, however you requested 9000" },
      }),
    ).toBe('too_long')
  })

  it('Gemini API_KEY_INVALID is auth; RESOURCE_EXHAUSTED is rate_limited', () => {
    const gemini = {
      error: {
        code: 400,
        message: 'API key not valid. Please pass a valid API key.',
        status: 'INVALID_ARGUMENT',
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }],
      },
    }
    expect(kind(400, gemini)).toBe('auth')
    expect(kind(429, { error: { code: 429, message: 'quota', status: 'RESOURCE_EXHAUSTED' } })).toBe(
      'rate_limited',
    )
  })

  it('Cloudflare code 10000 is auth whatever the status', () => {
    expect(kind(400, { success: false, errors: [{ code: 10000, message: 'Authentication error' }] })).toBe(
      'auth',
    )
  })

  it('reads Retry-After in seconds and as an HTTP date', () => {
    const now = Date.parse('2026-11-30T12:00:00Z')
    expect(classifyHttp({ status: 429, retryAfter: '7' }, {}, now).retryAfterMs).toBe(7000)
    expect(
      classifyHttp({ status: 429, retryAfter: 'Mon, 30 Nov 2026 12:00:30 GMT' }, {}, now).retryAfterMs,
    ).toBe(30_000)
    expect(classifyHttp({ status: 429 }, {}, now).retryAfterMs).toBeUndefined()
    expect(parseRetryAfter('soon', now)).toBeUndefined()
    expect(parseRetryAfter('Mon, 30 Nov 2026 11:00:00 GMT', now)).toBe(0)
  })

  it('sanitises the provider text with the context', () => {
    const e = classifyHttp(
      {
        status: 401,
        body: { error: 'invalid key sk-live-abcdefgh1234 for http://ollama.internal:11434/api' },
      },
      { baseUrl: 'http://ollama.internal:11434', providerId: 'ollama' },
    )
    expect(e.message).toBe('auth: invalid key [redacted] for <ollama>/api')
  })
})

describe('classifyCloudflareEnvelope', () => {
  it('is undefined for a successful envelope and classifies success:false', () => {
    expect(classifyCloudflareEnvelope({ success: true, result: {} })).toBeUndefined()
    expect(classifyCloudflareEnvelope({ result: {} })).toBeUndefined()
    expect(
      classifyCloudflareEnvelope({ success: false, errors: [{ code: 10000, message: 'auth' }] })?.kind,
    ).toBe('auth')
    expect(
      classifyCloudflareEnvelope({
        success: false,
        errors: [{ code: 3010, message: 'too many tokens in input' }],
      })?.kind,
    ).toBe('too_long')
    expect(classifyCloudflareEnvelope({ success: false, errors: [{ code: 5006, message: 'x' }] })?.kind).toBe(
      'bad_input',
    )
  })
})

describe('classifyNetwork', () => {
  const fetchFailed = (code: string, message: string) =>
    Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(message), { code }) })

  it('builds the text from err.code (or cause.code) only, never the messages', () => {
    const e = classifyNetwork(fetchFailed('ECONNREFUSED', 'connect ECONNREFUSED 10.1.2.3:11434'))
    expect(e.kind).toBe('unreachable')
    expect(e.message).toBe('unreachable: connection refused')
    expect(
      classifyNetwork(Object.assign(new Error('getaddrinfo ENOTFOUND h.example'), { code: 'ENOTFOUND' }))
        .message,
    ).toBe('unreachable: host not found')
    expect(
      classifyNetwork(fetchFailed('CERT_HAS_EXPIRED', 'certificate for x.example expired')).message,
    ).toBe('unreachable: TLS certificate has expired')
    expect(classifyNetwork(fetchFailed('DEPTH_ZERO_SELF_SIGNED_CERT', 'x')).message).toBe(
      'unreachable: self-signed TLS certificate',
    )
    expect(classifyNetwork(fetchFailed('EWHATEVER', 'host 10.0.0.1 port 1')).message).toBe(
      'unreachable: network error',
    )
    expect(classifyNetwork(new TypeError('fetch failed')).message).toBe('unreachable: network error')
  })

  it('our per-request timeout is timeout; a ProviderError passes through', () => {
    const t = classifyNetwork(
      new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
      27_000,
    )
    expect(t.kind).toBe('timeout')
    expect(t.message).toBe('timeout: no answer within 27 s')
    expect(classifyNetwork(fetchFailed('UND_ERR_HEADERS_TIMEOUT', 'x')).kind).toBe('timeout')
    const pe = new ProviderError('dims_mismatch', 'width 1024')
    expect(classifyNetwork(pe)).toBe(pe)
  })
})

describe('sanitizeProviderText', () => {
  it('redacts the secret in raw, trimmed and URL-encoded form, before anything else', () => {
    const secret = 'abc+def/ghi=jkl\n'
    const text = `bad key abc+def/ghi=jkl\n and abc%2Bdef%2Fghi%3Djkl and again abc+def/ghi=jkl`
    expect(sanitizeProviderText(text, { secrets: [secret] })).toBe(
      'bad key [redacted] and [redacted] and again [redacted]',
    )
    // the submitted secret of a Test connection too
    expect(sanitizeProviderText('got cfkeyshort1', { secrets: [null, 'cfkeyshort1'] })).toBe('got [redacted]')
    // a secret shorter than 4 characters would eat the text: ignored
    expect(sanitizeProviderText('a b c', { secrets: ['a'] })).toBe('a b c')
  })

  it('redacts key-like patterns', () => {
    expect(sanitizeProviderText('Authorization: Bearer abc.def')).toBe('Authorization: [redacted]')
    expect(sanitizeProviderText('key sk-proj-12345678 bad')).toBe('key [redacted] bad')
    expect(sanitizeProviderText('AIzaSyA1234567890abcdefghijk is wrong')).toBe('[redacted] is wrong')
    expect(sanitizeProviderText('GET /x?key=abc&y=1 token=zzz')).toBe('GET /x?[redacted]&y=1 [redacted]')
    const opaque = 'A'.repeat(20) + 'b_c-'.repeat(4)
    expect(sanitizeProviderText(`token ${opaque} rejected`)).toBe('token [redacted] rejected')
    const shortish = 'a'.repeat(31)
    expect(sanitizeProviderText(`id ${shortish}`)).toBe(`id ${shortish}`)
  })

  it('keeps a sha256 digest', () => {
    const digest = `sha256:${'0123456789abcdef'.repeat(4)}`
    expect(sanitizeProviderText(`model changed to ${digest}`)).toBe(`model changed to ${digest}`)
  })

  it('replaces the base URL and its host by the provider id', () => {
    const ctx = { baseUrl: 'https://llm.corp.example:8443/v1/', providerId: 'lmstudio' }
    expect(sanitizeProviderText('POST https://llm.corp.example:8443/v1/embeddings failed', ctx)).toBe(
      'POST <lmstudio>/embeddings failed',
    )
    expect(sanitizeProviderText('cannot reach llm.corp.example:8443', ctx)).toBe('cannot reach <lmstudio>')
    expect(sanitizeProviderText('cannot reach llm.corp.example', ctx)).toBe('cannot reach <lmstudio>')
  })

  it('replaces a short host only as a whole host token, never inside a word', () => {
    const text = "model 'nomic-embed-text' not found, try pulling it first; embedding failed on gpu1"
    expect(sanitizeProviderText(text, { baseUrl: 'http://o:11434', providerId: 'ollama' })).toBe(text)
    expect(sanitizeProviderText(text, { baseUrl: 'http://embed:8080', providerId: 'ollama' })).toBe(text)
    const ctx = { baseUrl: 'http://embed:8080', providerId: 'ollama' }
    expect(sanitizeProviderText('dial tcp embed:8080: connection refused', ctx)).toBe(
      'dial tcp <ollama>: connection refused',
    )
    expect(sanitizeProviderText('lookup embed failed; host embed.', ctx)).toBe(
      'lookup <ollama> failed; host <ollama>.',
    )
    expect(sanitizeProviderText('GET http://embed:8080/api/tags', ctx)).toBe('GET <ollama>/api/tags')
    // another host that only shares a label is not this one
    expect(sanitizeProviderText('see embed.example.com', ctx)).toBe('see embed.example.com')
    // a single-letter host
    const o = { baseUrl: 'http://o:11434', providerId: 'ollama' }
    expect(sanitizeProviderText('cannot reach o:11434 (o)', o)).toBe('cannot reach <ollama> (<ollama>)')
  })

  it('strips control characters, collapses whitespace and caps at 300', () => {
    expect(sanitizeProviderText('a\u0000b\u001b[31m  c\r\n\td\u007f')).toBe('a b [31m c d')
    expect(sanitizeProviderText('word '.repeat(100))).toHaveLength(300)
  })
})
