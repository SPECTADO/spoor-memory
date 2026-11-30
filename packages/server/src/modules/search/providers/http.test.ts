import { describe, expect, it } from 'vitest'
import { ProviderError } from './errors.js'
import {
  assertOutboundUrl,
  buildPath,
  embeddingResponseCap,
  type LookupFn,
  OutboundUrlError,
  readCapped,
  readCappedJson,
} from './http.js'

const reason = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (err) {
    expect(err).toBeInstanceOf(OutboundUrlError)
    expect((err as OutboundUrlError).kind).toBe('unreachable')
    return (err as OutboundUrlError).reason
  }
  return 'ok'
}

describe('readCapped', () => {
  it('reads a body up to the limit', async () => {
    expect(await readCapped(new Response('hello'), 5)).toBe('hello')
    expect(await readCapped(new Response(null), 5)).toBe('')
    expect(await readCappedJson(new Response('{"a":1}'), 100)).toEqual({ a: 1 })
  })

  it('refuses a larger body (streamed, no content-length) as bad_response', async () => {
    let pulled = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++
        c.enqueue(new Uint8Array(1024))
        if (pulled > 1000) c.close()
      },
    })
    const err = await readCapped(new Response(stream), 4096).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ProviderError)
    expect((err as ProviderError).kind).toBe('bad_response')
    expect(pulled).toBeLessThan(20) // stopped reading early
  })

  it('refuses a declared content-length over the limit before reading', async () => {
    const res = new Response('x'.repeat(10), { headers: { 'content-length': '10' } })
    await expect(readCapped(res, 5)).rejects.toThrow(/bad_response/)
  })

  it('a body that is not JSON is bad_response', async () => {
    await expect(readCappedJson(new Response('<html>'), 100)).rejects.toThrow(
      /bad_response: the response is not JSON/,
    )
  })

  it('caps embedding responses by inputs and dims', () => {
    expect(embeddingResponseCap(8, 768)).toBe(8 * 768 * 24 + 65536)
  })
})

describe('assertOutboundUrl', () => {
  const lookupTo =
    (...addresses: string[]): LookupFn =>
    async () =>
      addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))

  it('allows RFC 1918, loopback, single-label and public hosts', async () => {
    for (const u of [
      'http://10.0.0.5:11434',
      'http://172.20.1.1',
      'http://192.168.1.10:1234/v1',
      'http://127.0.0.1:11434',
      'http://[::1]:11434',
      'http://localhost:11434',
      'http://ollama:11434',
      'https://api.openai.com/v1',
    ]) {
      expect(await reason(assertOutboundUrl(u)), u).toBe('ok')
    }
  })

  it('blocks link-local and metadata destinations by literal', async () => {
    for (const u of [
      'http://169.254.169.254/latest/meta-data',
      'http://169.254.0.1',
      'http://100.100.100.200',
      'http://[fe80::1]/',
      'http://[fd00:ec2::254]/',
      'http://[::ffff:169.254.169.254]/',
      'http://2852039166/', // 169.254.169.254 as one number
      'http://metadata.google.internal/computeMetadata/v1',
      'http://METADATA.google.internal./',
      'http://metadata/',
    ]) {
      expect(await reason(assertOutboundUrl(u)), u).toBe('blocked_destination')
    }
  })

  it('blocks a name that resolves to a link-local address (only when resolving)', async () => {
    const lookup = lookupTo('10.0.0.1', '169.254.169.254')
    expect(await reason(assertOutboundUrl('http://evil.example', { resolve: true, lookup }))).toBe(
      'blocked_destination',
    )
    expect(await reason(assertOutboundUrl('http://evil.example', { lookup }))).toBe('ok')
    expect(
      await reason(assertOutboundUrl('http://fine.example', { resolve: true, lookup: lookupTo('10.0.0.1') })),
    ).toBe('ok')
    expect(
      await reason(assertOutboundUrl('http://v6.example', { resolve: true, lookup: lookupTo('fe80::abcd') })),
    ).toBe('blocked_destination')
  })

  it('a failed lookup is unreachable with a fixed text', async () => {
    const lookup: LookupFn = async () => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND gone.example'), { code: 'ENOTFOUND' })
    }
    const err = await assertOutboundUrl('http://gone.example', { resolve: true, lookup }).catch(
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(ProviderError)
    expect((err as ProviderError).message).toBe('unreachable: host not found')
  })

  it('refuses plain http with a key to a public host unless allowed', async () => {
    expect(await reason(assertOutboundUrl('http://api.example.com/v1', { withSecret: true }))).toBe(
      'plain_http_with_key',
    )
    expect(
      await reason(
        assertOutboundUrl('http://api.example.com/v1', { withSecret: true, allowPlainHttp: true }),
      ),
    ).toBe('ok')
    expect(await reason(assertOutboundUrl('https://api.example.com/v1', { withSecret: true }))).toBe('ok')
    expect(await reason(assertOutboundUrl('http://api.example.com/v1'))).toBe('ok') // no key, no problem
    for (const u of [
      'http://10.1.1.1',
      'http://192.168.0.2',
      'http://127.0.0.1',
      'http://ollama',
      'http://localhost',
    ]) {
      expect(await reason(assertOutboundUrl(u, { withSecret: true })), u).toBe('ok')
    }
    expect(await reason(assertOutboundUrl('http://8.8.8.8', { withSecret: true }))).toBe(
      'plain_http_with_key',
    )
  })

  it('refuses other schemes, user info and garbage', async () => {
    expect(await reason(assertOutboundUrl('ftp://x.example'))).toBe('invalid_url')
    expect(await reason(assertOutboundUrl('file:///etc/passwd'))).toBe('invalid_url')
    expect(await reason(assertOutboundUrl('http://user:pw@x.example'))).toBe('invalid_url')
    expect(await reason(assertOutboundUrl('not a url'))).toBe('invalid_url')
  })
})

describe('buildPath', () => {
  const cf = 'https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/ai/run'

  it('joins the segments as they are', () => {
    expect(buildPath(cf, ['@cf/baai/bge-m3'])).toBe(`${cf}/@cf/baai/bge-m3`)
    expect(
      buildPath('https://generativelanguage.googleapis.com/v1beta/models/', [
        'gemini-embedding-001:batchEmbedContents',
      ]),
    ).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:batchEmbedContents')
  })

  it('refuses a model name that changes the path', () => {
    for (const seg of [
      '@cf/../../user/tokens/verify',
      'x/../../files',
      '%2e%2e/x',
      'a?b=1',
      'a#frag',
      'a/./b',
      '',
    ]) {
      expect(() => buildPath(cf, [seg]), seg).toThrow(OutboundUrlError)
    }
  })
})
