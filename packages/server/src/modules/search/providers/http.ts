/**
 * Outbound request guards shared by the embedding providers (docs/design/embedding-providers.md section 9.5):
 * response size caps, the destination check (no link-local or cloud metadata addresses, no key over plain
 * http to a public host) and path building that a model name cannot escape.
 */
import { lookup as dnsLookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { trimEndChar } from '@spoor/shared'
import { classifyNetwork, ProviderError } from './errors.js'

// ---- response caps --------------------------------------------------------------------------------

/** Error and probe bodies. */
export const ERROR_BODY_CAP = 64 * 1024
/** `GET {base}/models` and Ollama `/api/tags`. */
export const LIST_BODY_CAP = 1024 * 1024
/** One NDJSON line of an Ollama pull. */
export const PULL_LINE_CAP = 8 * 1024

/** The cap of an embedding response: 24 bytes per number (JSON digits, sign, separator) plus 64 KiB. */
export function embeddingResponseCap(inputs: number, dims: number): number {
  return inputs * dims * 24 + ERROR_BODY_CAP
}

/**
 * Read a response body as text, refusing more than `limit` bytes (`bad_response`, the stream is cancelled).
 * A `Content-Length` over the limit is refused before reading.
 */
export async function readCapped(res: Response, limit: number): Promise<string> {
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) {
    await res.body?.cancel().catch(() => {})
    throw tooLarge(limit)
  }
  if (!res.body) return ''
  const reader = res.body.getReader()
  const parts: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel().catch(() => {})
      throw tooLarge(limit)
    }
    parts.push(value)
  }
  return Buffer.concat(parts).toString('utf8')
}

/** `readCapped` and `JSON.parse`; a body that is not JSON is `bad_response`. */
export async function readCappedJson(res: Response, limit: number): Promise<unknown> {
  const text = await readCapped(res, limit)
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new ProviderError('bad_response', 'the response is not JSON', { status: res.status })
  }
}

function tooLarge(limit: number): ProviderError {
  return new ProviderError('bad_response', `the response is larger than ${Math.round(limit / 1024)} KiB`)
}

// ---- destinations ---------------------------------------------------------------------------------

/** Link-local and cloud metadata addresses: no embedding provider runs there. */
const BLOCKED = new BlockList()
BLOCKED.addSubnet('169.254.0.0', 16, 'ipv4') // NOSONAR typescript:S1313: IPv4 link-local range of the SSRF block list
BLOCKED.addAddress('100.100.100.200', 'ipv4') // NOSONAR typescript:S1313: Alibaba Cloud metadata address of the SSRF block list
BLOCKED.addSubnet('fe80::', 10, 'ipv6') // NOSONAR typescript:S1313: IPv6 link-local range of the SSRF block list
BLOCKED.addAddress('fd00:ec2::254', 'ipv6') // NOSONAR typescript:S1313: AWS IPv6 metadata address of the SSRF block list

const BLOCKED_NAMES = new Set(['metadata.google.internal', 'metadata'])

/** Hosts a key may reach over plain http: loopback, RFC 1918 and single-label names (a compose service). */
const LOCAL = new BlockList()
LOCAL.addSubnet('127.0.0.0', 8, 'ipv4')
LOCAL.addSubnet('10.0.0.0', 8, 'ipv4') // NOSONAR typescript:S1313: RFC 1918 private range, not a deployment address
LOCAL.addSubnet('172.16.0.0', 12, 'ipv4') // NOSONAR typescript:S1313: RFC 1918 private range, not a deployment address
LOCAL.addSubnet('192.168.0.0', 16, 'ipv4') // NOSONAR typescript:S1313: RFC 1918 private range, not a deployment address
LOCAL.addAddress('::1', 'ipv6')

export type OutboundUrlReason = 'invalid_url' | 'blocked_destination' | 'plain_http_with_key'

/**
 * A destination Spoor refuses to send to. A `ProviderError` of kind `unreachable` (provider-wide: every model
 * of the provider backs off), with `reason` for the API to answer 400 on save.
 */
export class OutboundUrlError extends ProviderError {
  readonly reason: OutboundUrlReason
  constructor(reason: OutboundUrlReason, text: string) {
    super('unreachable', text)
    this.name = 'OutboundUrlError'
    this.reason = reason
  }
}

export type LookupFn = (hostname: string) => Promise<{ address: string; family: number }[]>

const defaultLookup: LookupFn = (hostname) => dnsLookup(hostname, { all: true, verbatim: true })

export interface OutboundUrlOptions {
  /** A secret is sent with the request (then plain http needs a local host or `allowPlainHttp`). */
  withSecret?: boolean
  /** The provider's `allow_plain_http`, set by an instance admin after a confirm dialog. */
  allowPlainHttp?: boolean
  /** Also check the addresses the name resolves to (before each request); off for the check on save. */
  resolve?: boolean
  /** For tests. */
  lookup?: LookupFn
}

/** A URL's hostname without IPv6 brackets or a trailing dot, lower case. */
export function bareHost(hostname: string): string {
  const h = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
  return h.replace(/\.$/, '').toLowerCase()
}

function isBlockedAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 0) return false
  return BLOCKED.check(address, family === 4 ? 'ipv4' : 'ipv6')
}

/** Loopback, RFC 1918 or a single-label name (a compose service): a host the operator runs. */
export function isLocalHost(host: string): boolean {
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  const family = isIP(host)
  if (family === 0) return !host.includes('.')
  return LOCAL.check(host, family === 4 ? 'ipv4' : 'ipv6')
}

/**
 * Check a provider URL (section 9.5): `http:` or `https:` only, no user info, no link-local or metadata
 * destination (by literal, and with `resolve` by every address the name resolves to), and no secret over plain
 * http to a host that is not loopback, RFC 1918 or single-label unless `allowPlainHttp`. Returns the parsed URL.
 * DNS rebinding between this check and the connection remains possible; only instance admins set URLs.
 */
export async function assertOutboundUrl(raw: string, opts: OutboundUrlOptions = {}): Promise<URL> {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new OutboundUrlError('invalid_url', 'the provider URL is not a valid URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new OutboundUrlError('invalid_url', 'the provider URL must use http or https')
  }
  if (url.username || url.password) {
    throw new OutboundUrlError('invalid_url', 'the provider URL must not contain a user name or password')
  }
  const host = bareHost(url.hostname)
  if (BLOCKED_NAMES.has(host) || isBlockedAddress(host)) {
    throw new OutboundUrlError('blocked_destination', 'link-local and metadata addresses are not allowed')
  }
  if (opts.withSecret && url.protocol === 'http:' && !opts.allowPlainHttp && !isLocalHost(host)) {
    throw new OutboundUrlError(
      'plain_http_with_key',
      'a key is not sent over plain http to a public host (use https, or allow plain http for this provider)',
    )
  }
  if (opts.resolve && isIP(host) === 0) {
    let addresses: { address: string }[]
    try {
      addresses = await (opts.lookup ?? defaultLookup)(host)
    } catch (err) {
      throw classifyNetwork(err)
    }
    if (addresses.some((a) => isBlockedAddress(a.address))) {
      throw new OutboundUrlError(
        'blocked_destination',
        'the host resolves to a link-local or metadata address',
      )
    }
  }
  return url
}

// ---- paths ----------------------------------------------------------------------------------------

/**
 * `prefix` + `/` + the segments as they are (a Cloudflare model id keeps its `@` and slashes), refused unless
 * the parsed `URL.pathname` is exactly that string: a `..`, `%2e%2e`, `?` or `#` in a model name changes the
 * pathname, so a name can never send the key to another endpoint of the same host.
 */
export function buildPath(prefix: string, segments: readonly string[]): string {
  const base = trimEndChar(prefix, '/')
  let baseUrl: URL
  try {
    baseUrl = new URL(base)
  } catch {
    throw new OutboundUrlError('invalid_url', 'the provider URL is not a valid URL')
  }
  if (segments.some((s) => s.length === 0)) throw new OutboundUrlError('invalid_url', 'empty path segment')
  const tail = segments.join('/')
  const expected = `${trimEndChar(baseUrl.pathname, '/')}/${tail}`
  const full = `${base}/${tail}`
  let url: URL
  try {
    url = new URL(full)
  } catch {
    throw new OutboundUrlError('invalid_url', 'the request path is not valid')
  }
  if (url.pathname !== expected || url.search || url.hash || url.origin !== baseUrl.origin) {
    throw new OutboundUrlError('invalid_url', 'the model name changes the request path')
  }
  return url.toString()
}
