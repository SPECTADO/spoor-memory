// The server's client of the updater: what it sends, what it accepts, and how each failure is named.
import { describe, expect, it } from 'vitest'
import { NO_UPDATER, UpdaterError } from '../../ports.js'
import { createUpdaterClient } from './client.js'

const SECRET = 'updater-secret-of-at-least-32-characters'
const ID = '0b1f6f0c-2f0e-4d6a-9d53-1c9a4c2b7e11'
const RUN = {
  update_id: ID,
  from: '0.9.1',
  to: '0.9.2',
  phase: 'pulling',
  started_at: '2026-11-28T10:00:00Z',
}

interface Seen {
  url: string
  method: string
  headers: Headers
  body: unknown
  redirect: string | undefined
}

function client(answer: (seen: Seen) => Response | Promise<Response>, opts: { timeoutMs?: number } = {}) {
  const seen: Seen[] = []
  const port = createUpdaterClient({
    url: 'http://updater:8765/',
    secret: SECRET,
    timeoutMs: opts.timeoutMs,
    startTimeoutMs: opts.timeoutMs,
    fetch: (async (input, init) => {
      const s: Seen = {
        url: String(input),
        method: init?.method ?? 'GET',
        headers: new Headers(init?.headers),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        redirect: init?.redirect,
      }
      seen.push(s)
      // like the real fetch: an aborted request rejects
      return await Promise.race([
        Promise.resolve(answer(s)),
        new Promise<never>((_, reject) =>
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
        ),
      ])
    }) as typeof fetch,
  })
  return { port, seen }
}

const jsonRes = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })

async function failure(p: Promise<unknown>): Promise<UpdaterError> {
  try {
    await p
  } catch (err) {
    expect(err).toBeInstanceOf(UpdaterError)
    return err as UpdaterError
  }
  throw new Error('expected an UpdaterError')
}

describe('createUpdaterClient', () => {
  it('sends the bearer secret, the version and the run id, and nothing else', async () => {
    const { port, seen } = client((s) => {
      if (s.url.endsWith('/v1/status'))
        return jsonRes(200, { protocol: 1, updater_version: '0.9.1', run: null })
      if (s.url.endsWith('/v1/preflight')) return jsonRes(200, { ok: true })
      return jsonRes(202, { run: RUN })
    })
    expect(port.enabled).toBe(true)
    expect(await port.status()).toEqual({ updater_version: '0.9.1', run: null })
    expect(await port.preflight('0.9.2')).toEqual({ ok: true })
    expect(await port.pull('0.9.2', ID)).toEqual(RUN)
    expect(await port.apply(ID)).toEqual(RUN)
    expect(seen.map((s) => [s.method, s.url, s.body])).toEqual([
      ['GET', 'http://updater:8765/v1/status', undefined],
      ['POST', 'http://updater:8765/v1/preflight', { version: '0.9.2' }],
      ['POST', 'http://updater:8765/v1/pull', { version: '0.9.2', update_id: ID }],
      ['POST', 'http://updater:8765/v1/apply', { update_id: ID }],
    ])
    for (const s of seen) {
      expect(s.headers.get('authorization')).toBe(`Bearer ${SECRET}`)
      expect(s.redirect).toBe('error')
    }
    expect(seen[0]?.headers.get('content-type')).toBeNull()
    expect(seen[1]?.headers.get('content-type')).toBe('application/json')
  })

  it('keeps the run’s fixed fields and drops the updater’s own text and anything unknown', async () => {
    const { port } = client(() =>
      jsonRes(200, {
        protocol: 1,
        updater_version: '0.9.1',
        run: {
          ...RUN,
          phase: 'rolled_back',
          error_code: 'health_timeout',
          message: 'free text of the updater',
          warnings: ['tag_not_restored'],
          deadline_at: '2026-11-28T10:10:00Z',
          finished_at: '2026-11-28T10:11:00Z',
          container_id: 'abc',
        },
      }),
    )
    expect((await port.status()).run).toEqual({
      ...RUN,
      phase: 'rolled_back',
      error_code: 'health_timeout',
      warnings: ['tag_not_restored'],
      deadline_at: '2026-11-28T10:10:00Z',
      finished_at: '2026-11-28T10:11:00Z',
    })
  })

  it('another protocol is `outdated`', async () => {
    const { port } = client(() => jsonRes(200, { protocol: 2, updater_version: '1.0.0', run: null }))
    expect((await failure(port.status())).kind).toBe('outdated')
  })

  it('no answer, a network error and a redirect are `unreachable`, without the cause', async () => {
    const slow = client(() => new Promise<Response>(() => {}), { timeoutMs: 20 })
    const err = await failure(slow.port.status())
    expect(err.kind).toBe('unreachable')
    expect(err.message).toBe('updater unreachable')
    expect(await failure(slow.port.apply(ID))).toMatchObject({ kind: 'unreachable' })
    const down = client(() => {
      throw new TypeError('fetch failed: connect ECONNREFUSED http://updater:8765')
    })
    const refused = await failure(down.port.preflight('0.9.2'))
    expect(refused.kind).toBe('unreachable')
    expect(refused.message).not.toContain('ECONNREFUSED')
  })

  it('a refusal carries the updater’s reason; other errors keep its code', async () => {
    const refused = client(() => jsonRes(409, { error: 'refused', reason: 'tag_not_latest' }))
    expect(await failure(refused.port.pull('0.9.2', ID))).toMatchObject({
      kind: 'refused',
      reason: 'tag_not_latest',
    })
    const busy = client(() => jsonRes(409, { error: 'busy' }))
    expect(await failure(busy.port.pull('0.9.2', ID))).toMatchObject({ kind: 'failed', reason: 'busy' })
    const secret = client(() => jsonRes(401, { error: 'unauthorized' }))
    expect(await failure(secret.port.status())).toMatchObject({ kind: 'failed', reason: 'unauthorized' })
    const worker = client(() => jsonRes(500, { error: 'worker_failed' }))
    expect(await failure(worker.port.apply(ID))).toMatchObject({ kind: 'failed', reason: 'worker_failed' })
  })

  it('an answer that is not the protocol is `failed`, never passed on', async () => {
    const html = client(() => new Response('<html>proxy error</html>', { status: 502 }))
    expect(await failure(html.port.status())).toMatchObject({ kind: 'failed', reason: 'http_502' })
    const text = client(() => jsonRes(409, { error: 'Refused: docker said "permission denied"' }))
    expect(await failure(text.port.pull('0.9.2', ID))).toMatchObject({ kind: 'failed', reason: 'http_409' })
    const shape = client(() =>
      jsonRes(200, { protocol: 1, updater_version: '0.9.1', run: { phase: 'DROP TABLE' } }),
    )
    expect(await failure(shape.port.status())).toMatchObject({ kind: 'failed', reason: 'bad_answer' })
    const reason = client(() => jsonRes(200, { ok: false, reason: 'see /var/run/docker.sock: denied' }))
    expect(await failure(reason.port.preflight('0.9.2'))).toMatchObject({
      kind: 'failed',
      reason: 'bad_answer',
    })
    const big = client(() => jsonRes(200, { protocol: 1, updater_version: 'x'.repeat(20_000), run: null }))
    expect(await failure(big.port.status())).toMatchObject({ kind: 'failed', reason: 'response_too_large' })
  })

  it('NO_UPDATER is off and never answers', async () => {
    expect(NO_UPDATER.enabled).toBe(false)
    expect((await failure(NO_UPDATER.status())).kind).toBe('unreachable')
    expect((await failure(NO_UPDATER.preflight('0.9.2'))).kind).toBe('unreachable')
  })
})
