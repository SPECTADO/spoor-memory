// The AI judge's admin API and guarded call (0.11, project-links.md section 11): permissions and transport, the
// provider round trip with a write-only key (never returned, never logged, bound to its URL), the budget, the test
// call, the per-project switch and the usage table.
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { testDb } from '../../../test/db.js'
import {
  addMember,
  createAdmin,
  createProject,
  createUser,
  DEFAULT_PASSWORD,
} from '../../../test/factories.js'
import { Client, json, loginAs, testApp } from '../../../test/http.js'
import { createSecrets } from '../../lib/secrets.js'
import type { JudgeClientInput } from './clients.js'
import type { JudgePair } from './prompt.js'

const db = () => testDb()
const KEY_TEXT = Buffer.alloc(32, 7).toString('base64')
const API_KEY = 'sk-ant-api-key-0123456789'
const VERDICT = { verdict: 'related', kind: 'supports', reason: 'B backs A.' }
const PAIR: JudgePair = {
  a: { type: 'fact', title: 'A', text: 'text a' },
  b: { type: 'fact', title: 'B', text: 'text b' },
}
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }]

let server: Server
let base: string
let seenBodies: string[] = []
let seenHeaders: Record<string, unknown>[] = []
const okReply = () => ({
  body: { message: { content: JSON.stringify(VERDICT) }, prompt_eval_count: 11, eval_count: 5 },
})
let reply: () => { status?: number; body: unknown } = okReply
beforeAll(async () => {
  server = createServer((req, res) => {
    let data = ''
    req.on('data', (c) => {
      data += c
    })
    req.on('end', () => {
      seenBodies.push(data)
      seenHeaders.push(req.headers)
      const r = reply()
      res.writeHead(r.status ?? 200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(r.body))
    })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((ok) => server.close(() => ok())))

async function setup(opts: { key?: string; now?: () => Date } = {}) {
  seenBodies = []
  seenHeaders = []
  reply = okReply
  const secrets = createSecrets({ current: opts.key ?? KEY_TEXT })
  const { app, modules } = testApp({
    judge: {
      secrets,
      lookup: publicLookup,
      fetch: (url, init) => fetch(url.replace('https://api.anthropic.com', base), init),
      ...(opts.now ? { now: opts.now } : {}),
    },
  })
  const admin = await createAdmin(db(), { email: 'root@example.com' })
  const ia = await loginAs(app, admin.email, DEFAULT_PASSWORD)
  return { app, ia, modules, service: modules.judge.service, admin, secrets }
}

const OLLAMA = { kind: 'ollama', base_url: '', model: 'llama-local', enabled: true }
const put = (c: Client, body: unknown) => c.request('PUT', '/api/v1/judge/provider', { body })
const rows = async <T extends Record<string, unknown>>(q: ReturnType<typeof sql>) =>
  (await db().execute<T>(q)).rows

describe('permissions and transport', () => {
  it('instance admins only (status for any signed-in user); no-store; no bearer, no cross-origin', async () => {
    const { app, ia } = await setup()
    const ann = await createUser(db())
    const p = await createProject(db(), { slug: 'acme' })
    await addMember(db(), p.id, ann.id, 'admin')
    const pa = await loginAs(app, ann.email, DEFAULT_PASSWORD)

    const cfg = await ia.get('/api/v1/judge')
    expect(cfg.status).toBe(200)
    expect(cfg.headers.get('cache-control')).toBe('no-store')
    for (const [method, path, body] of [
      ['GET', '/judge', undefined],
      ['PUT', '/judge/provider', { kind: 'anthropic', model: 'm', enabled: false }],
      ['PUT', '/judge/settings', {}],
      ['POST', '/judge/test', {}],
    ] as const) {
      expect((await pa.request(method, `/api/v1${path}`, { body })).status, `${method} ${path}`).toBe(403)
      expect((await new Client(app).request(method, `/api/v1${path}`, { body })).status).toBe(401)
    }
    const status = await pa.get('/api/v1/judge/status')
    expect(status.status).toBe(200)
    expect(await json(status)).toEqual({ available: false, destination: null })
    expect((await new Client(app).get('/api/v1/judge/status')).status).toBe(401)
    expect((await ia.get('/api/v1/judge', { headers: { authorization: 'Bearer spr_x' } })).status).toBe(400)
    const cross = await ia.request('PUT', '/api/v1/judge/provider', {
      body: { kind: 'anthropic', model: 'm', enabled: false },
      origin: 'https://evil.example',
    })
    expect(cross.status).toBe(403)
    expect(await rows(sql`SELECT 1 FROM judge_providers`)).toHaveLength(0)
  })
})

describe('the provider: write-only key, bound to its URL', () => {
  it('stores the key sealed, never returns it, never audits it; replaces, keeps and removes it', async () => {
    const { ia } = await setup()
    const res = await put(ia, { kind: 'anthropic', model: 'any-model-id', secret: API_KEY, enabled: true })
    expect(res.status).toBe(200)
    const text = await res.clone().text()
    expect(text).not.toContain(API_KEY)
    const out = (await json<{ provider: Record<string, unknown> }>(res)).provider
    expect(out).toMatchObject({
      kind: 'anthropic',
      base_url: null,
      model: 'any-model-id',
      enabled: true,
      secret_set: true,
      secret_readable: true,
      destination: { kind: 'anthropic', host: 'api.anthropic.com', local: false },
    })
    expect(out).not.toHaveProperty('secret')
    expect(out).not.toHaveProperty('secret_enc')

    const [row] = await rows<{ secret_enc: string }>(sql`SELECT secret_enc FROM judge_providers`)
    expect(row?.secret_enc).toMatch(/^v1\.[A-Za-z0-9_-]{11}\./)
    expect(row?.secret_enc).not.toContain(API_KEY)
    for (const path of ['/api/v1/judge', '/api/v1/judge/status']) {
      expect(await (await ia.get(path)).text()).not.toContain(API_KEY)
    }
    const audits = await rows<{ action: string; data: unknown; summary: string }>(
      sql`SELECT action, data, summary FROM audit_log WHERE action LIKE 'judge.%'`,
    )
    expect(audits).toHaveLength(1)
    expect(JSON.stringify(audits)).not.toContain(API_KEY)
    expect(audits[0]?.data).toMatchObject({ kind: 'anthropic', secret: 'set', enabled: true })

    // absent keeps; a new one replaces; null removes (and then enabling needs one again)
    const kept = await put(ia, { kind: 'anthropic', model: 'other-model', enabled: true })
    expect((await json<{ provider: { secret_set: boolean } }>(kept)).provider.secret_set).toBe(true)
    const [after] = await rows<{ secret_enc: string }>(sql`SELECT secret_enc FROM judge_providers`)
    expect(after?.secret_enc).toBe(row?.secret_enc)
    const removed = await put(ia, { kind: 'anthropic', model: 'm', secret: null, enabled: false })
    expect((await json<{ provider: { secret_set: boolean } }>(removed)).provider.secret_set).toBe(false)
    const needs = await put(ia, { kind: 'anthropic', model: 'm', enabled: true })
    expect(needs.status).toBe(400)
  })

  it('without SPOOR_SECRETS_KEY a key is refused (409) and nothing is stored', async () => {
    const { ia } = await setup({ key: '' })
    const res = await put(ia, { kind: 'anthropic', model: 'm', secret: API_KEY, enabled: false })
    expect(res.status).toBe(409)
    expect((await json(res)).error).toBe('secrets_key_missing')
    expect(await rows(sql`SELECT 1 FROM judge_providers`)).toHaveLength(0)
    // a provider that needs no key still saves
    expect((await put(ia, { ...OLLAMA, base_url: base })).status).toBe(200)
  })

  it('a changed URL needs the key again (409); the key does not open for another table or origin', async () => {
    const { ia, secrets } = await setup()
    await put(ia, {
      kind: 'openai_compatible',
      base_url: 'https://llm.example.com/v1',
      model: 'm',
      secret: API_KEY,
      enabled: true,
    })
    const moved = await put(ia, {
      kind: 'openai_compatible',
      base_url: 'https://evil.example.com/v1',
      model: 'm',
      enabled: true,
    })
    expect(moved.status).toBe(409)
    expect((await json(moved)).error).toBe('secret_rebind_required')
    // the stored ciphertext is bound to judge_providers/default/origin
    const [row] = await rows<{ secret_enc: string }>(sql`SELECT secret_enc FROM judge_providers`)
    const origin = 'https://llm.example.com:443'
    const binding = {
      providerId: 'default',
      kind: 'openai_compatible',
      origin,
      table: 'judge_providers',
    } as const
    expect(secrets.open(binding, row?.secret_enc as string)).toBe(API_KEY)
    expect(secrets.open({ ...binding, table: 'embedding_providers' }, row?.secret_enc as string)).not.toBe(
      API_KEY,
    )
    expect(
      secrets.open({ ...binding, origin: 'https://evil.example.com:443' }, row?.secret_enc as string),
    ).not.toBe(API_KEY)
    // entering the key with the new URL works
    expect(
      (
        await put(ia, {
          kind: 'openai_compatible',
          base_url: 'https://evil.example.com/v1',
          model: 'm',
          secret: API_KEY,
          enabled: true,
        })
      ).status,
    ).toBe(200)
  })

  it('refuses metadata addresses, plain http with a key to a public host, and a URL for Anthropic', async () => {
    const { ia } = await setup()
    const meta = await put(ia, {
      kind: 'ollama',
      base_url: 'http://169.254.169.254/',
      model: 'm',
      enabled: false,
    })
    expect(meta.status).toBe(400)
    expect((await json(meta)).error).toBe('blocked_destination')
    const plain = await put(ia, {
      kind: 'openai_compatible',
      base_url: 'http://llm.example.com/v1',
      model: 'm',
      secret: API_KEY,
      enabled: false,
    })
    expect(plain.status).toBe(400)
    expect((await json(plain)).error).toBe('plain_http_secret')
    expect(
      (await put(ia, { kind: 'anthropic', base_url: 'https://x.example', model: 'm', enabled: false }))
        .status,
    ).toBe(400)
    // a local address over plain http is fine, and is reported as local
    const local = await put(ia, {
      kind: 'ollama',
      base_url: 'http://gpu-box:11434',
      model: 'm',
      enabled: true,
    })
    expect(local.status).toBe(200)
    expect((await json<{ provider: { destination: unknown } }>(local)).provider.destination).toEqual({
      kind: 'ollama',
      host: 'gpu-box:11434',
      local: true,
    })
    expect(await rows(sql`SELECT 1 FROM judge_providers`)).toHaveLength(1)
  })

  it('a stored key that no longer decrypts is reported unreadable and the judge is unavailable', async () => {
    const { ia, app } = await setup()
    await put(ia, { kind: 'anthropic', model: 'm', secret: API_KEY, enabled: true })
    const other = testApp({
      judge: { secrets: createSecrets({ current: Buffer.alloc(32, 9).toString('base64') }) },
    })
    const admin = await loginAs(other.app, 'root@example.com', DEFAULT_PASSWORD)
    const cfg = await json<{ provider: { secret_set: boolean; secret_readable: boolean } }>(
      await admin.get('/api/v1/judge'),
    )
    expect(cfg.provider).toMatchObject({ secret_set: true, secret_readable: false })
    expect(await json(await admin.get('/api/v1/judge/status'))).toMatchObject({ available: false })
    void app
  })

  it('the secrets rekey step re-encrypts the judge key too', async () => {
    const { ia } = await setup()
    await put(ia, { kind: 'anthropic', model: 'm', secret: API_KEY, enabled: true })
    const oldKey = Buffer.alloc(32, 7).toString('base64')
    const newKey = Buffer.alloc(32, 8).toString('base64')
    const rotated = createSecrets({ current: newKey, previous: oldKey })
    const { app } = testApp({ judge: { secrets: rotated }, embedding: { secrets: rotated } })
    const admin = await loginAs(app, 'root@example.com', DEFAULT_PASSWORD)
    const res = await admin.post('/api/v1/embedding/secrets/rekey', {})
    // without the database registry the embedding route is 501; call the service step directly then
    if (res.status === 200) expect((await json<{ rekeyed: number }>(res)).rekeyed).toBeGreaterThanOrEqual(1)
    else {
      const { rekeyJudgeSecret } = await import('./service.js')
      expect(await rekeyJudgeSecret(db(), rotated)).toBe(1)
    }
    const [row] = await rows<{ secret_enc: string }>(sql`SELECT secret_enc FROM judge_providers`)
    const kid = rotated.keyId()
    expect(row?.secret_enc.split('.')[1]).toBe(kid)
    const cfg = await json<{ provider: { secret_readable: boolean } }>(await admin.get('/api/v1/judge'))
    expect(cfg.provider.secret_readable).toBe(true)
  })
})

describe('settings and the test call', () => {
  it('settings default, validate, persist and are audited', async () => {
    const { ia } = await setup()
    const cfg = await json<{ settings: unknown; usage: { remaining_today: number } }>(
      await ia.get('/api/v1/judge'),
    )
    expect(cfg.settings).toEqual({
      max_calls_per_day: 200,
      max_input_chars: 1500,
      top_k_per_item: 3,
      min_cos: 0.7,
    })
    expect(cfg.usage.remaining_today).toBe(200)
    expect(
      (await ia.request('PUT', '/api/v1/judge/settings', { body: { max_calls_per_day: -5 } })).status,
    ).toBe(400)
    expect((await ia.request('PUT', '/api/v1/judge/settings', { body: { nope: 1 } })).status).toBe(400)
    const ok = await ia.request('PUT', '/api/v1/judge/settings', {
      body: { max_calls_per_day: 5, top_k_per_item: 2 },
    })
    expect(ok.status).toBe(200)
    const again = await json<{ settings: { max_calls_per_day: number; max_input_chars: number } }>(
      await ia.get('/api/v1/judge'),
    )
    expect(again.settings).toMatchObject({ max_calls_per_day: 5, max_input_chars: 1500 })
    expect(await rows(sql`SELECT 1 FROM audit_log WHERE action = 'judge.settings'`)).toHaveLength(1)
  })

  it('POST /judge/test sends the fixed sample pair and returns the verdict; it does not use the budget', async () => {
    const { ia } = await setup()
    await put(ia, { ...OLLAMA, base_url: base })
    const res = await ia.post('/api/v1/judge/test', {})
    expect(res.status).toBe(200)
    const out = await json<{ ok: boolean; verdict: unknown }>(res)
    expect(out).toMatchObject({ ok: true, verdict: VERDICT })
    expect(seenBodies).toHaveLength(1)
    expect(seenBodies[0]).toContain('PostgreSQL')
    expect(await rows(sql`SELECT 1 FROM judge_usage`)).toHaveLength(0)
  })

  it('a failing test is a result with the sanitised excerpt, not a server error', async () => {
    const { ia } = await setup()
    await put(ia, {
      kind: 'openai_compatible',
      base_url: `${base}/v1`,
      model: 'm',
      secret: API_KEY,
      enabled: true,
    })
    reply = () => ({ status: 401, body: { error: { message: `bad key ${API_KEY} for ${base}/v1` } } })
    try {
      const res = await ia.post('/api/v1/judge/test', {})
      expect(res.status).toBe(200)
      const out = await json<{ ok: boolean; error: { kind: string; message: string } }>(res)
      expect(out.ok).toBe(false)
      expect(out.error.kind).toBe('auth')
      expect(JSON.stringify(out)).not.toContain(API_KEY)
      expect(JSON.stringify(out)).not.toContain('127.0.0.1')
    } finally {
      reply = okReply
    }
  })

  it('test with unsaved values; the stored key is never sent to an unsaved URL', async () => {
    const { ia } = await setup()
    await put(ia, {
      kind: 'openai_compatible',
      base_url: `${base}/v1`,
      model: 'm',
      secret: API_KEY,
      enabled: true,
    })
    const moved = await ia.post('/api/v1/judge/test', { base_url: 'http://127.0.0.1:1/v1' })
    expect(moved.status).toBe(409)
    expect((await json(moved)).error).toBe('secret_rebind_required')
    reply = () => ({ body: { choices: [{ message: { content: JSON.stringify(VERDICT) } }] } })
    const same = await ia.post('/api/v1/judge/test', { model: 'other-model' })
    expect((await json<{ ok: boolean }>(same)).ok).toBe(true)
    expect(JSON.parse(seenBodies.at(-1) ?? '{}').model).toBe('other-model')
    expect(seenHeaders.at(-1)?.authorization).toBe(`Bearer ${API_KEY}`)
    reply = okReply
    expect((await ia.post('/api/v1/judge/test', {})).status).toBe(200)
  })

  it('a test needs a saved provider or the values', async () => {
    const { ia } = await setup()
    expect((await ia.post('/api/v1/judge/test', {})).status).toBe(400)
  })

  it('tests are limited per admin', async () => {
    const { ia } = await setup()
    await put(ia, { ...OLLAMA, base_url: base })
    const codes: number[] = []
    for (let i = 0; i < 12; i++) codes.push((await ia.post('/api/v1/judge/test', {})).status)
    expect(codes.slice(0, 10).every((s) => s === 200)).toBe(true)
    expect(codes.slice(10)).toEqual([429, 429])
  })
})

describe('the guarded call (what the link-judge job uses)', () => {
  async function two(settings: { a?: boolean; b?: boolean } = { a: true, b: true }) {
    const a = await createProject(db(), { slug: 'alpha' })
    const b = await createProject(db(), { slug: 'beta' })
    const on = (v?: boolean) => (v ? { links: { scan: { judge: true } } } : {})
    await db().execute(
      sql`UPDATE projects SET settings = ${JSON.stringify(on(settings.a))}::jsonb WHERE id = ${a.id}`,
    )
    await db().execute(
      sql`UPDATE projects SET settings = ${JSON.stringify(on(settings.b))}::jsonb WHERE id = ${b.id}`,
    )
    return { a, b }
  }

  it('is refused while no provider is enabled', async () => {
    const { service } = await setup()
    const { a, b } = await two()
    expect(await service.judge({ srcProjectId: a.id, dstProjectId: b.id, pair: PAIR })).toEqual({
      ok: false,
      reason: 'disabled',
    })
  })

  it('needs the judge switch on in BOTH projects', async () => {
    const { ia, service } = await setup()
    await put(ia, { ...OLLAMA, base_url: base })
    for (const [flags, expected] of [
      [{ a: true, b: false }, 'project_off'],
      [{ a: false, b: true }, 'project_off'],
      [{ a: true, b: true }, undefined],
    ] as const) {
      await db().execute(sql`TRUNCATE projects CASCADE`)
      const { a, b } = await two(flags)
      const r = await service.judge({ srcProjectId: a.id, dstProjectId: b.id, pair: PAIR })
      if (expected) expect(r).toMatchObject({ ok: false, reason: expected })
      else expect(r).toMatchObject({ ok: true, verdict: VERDICT })
    }
  })

  it('a new destination switches every project judge off (audited): consent given for a local judge does not follow it out', async () => {
    const { ia, service } = await setup()
    await put(ia, { ...OLLAMA, base_url: base })
    const { a, b } = await two()
    // the model or the on switch changes: same destination, consent stays
    await put(ia, { ...OLLAMA, base_url: base, model: 'other-local' })
    expect((await service.judge({ srcProjectId: a.id, dstProjectId: b.id, pair: PAIR })).ok).toBe(true)
    // another kind and host: nothing is sent until both admins switch it on again
    await put(ia, { kind: 'anthropic', model: 'm', secret: API_KEY, enabled: true })
    const before = seenBodies.length
    expect(await service.judge({ srcProjectId: a.id, dstProjectId: b.id, pair: PAIR })).toMatchObject({
      ok: false,
      reason: 'project_off',
    })
    expect(seenBodies).toHaveLength(before)
    const flags = await rows<{ judge: string | null }>(
      sql`SELECT settings #>> '{links,scan,judge}' AS judge FROM projects WHERE id IN (${a.id}, ${b.id})`,
    )
    expect(flags.map((f) => f.judge)).toEqual(['false', 'false'])
    const audits = await rows<{ project_id: string; data: { reason: string } }>(
      sql`SELECT project_id, data FROM audit_log WHERE action = 'project.settings' ORDER BY project_id`,
    )
    expect(audits.map((r) => r.project_id).sort()).toEqual([a.id, b.id].sort())
    expect(audits.every((r) => r.data.reason === 'judge_destination')).toBe(true)
  })

  it('counts calls and tokens per day, provider and (source) project; the usage table reads them', async () => {
    const { ia, service } = await setup()
    await put(ia, { ...OLLAMA, base_url: base })
    const { a, b } = await two()
    for (let i = 0; i < 3; i++) await service.judge({ srcProjectId: a.id, dstProjectId: b.id, pair: PAIR })
    const [u] = await rows<{
      calls: number
      input_tokens: string
      output_tokens: string
      project_id: string
    }>(sql`SELECT * FROM judge_usage`)
    expect(u).toMatchObject({ calls: 3, input_tokens: '33', output_tokens: '15', project_id: a.id })
    const cfg = await json<{
      usage: {
        today: { calls: number }
        remaining_today: number
        projects_today: { slug: string; calls: number }[]
        days: unknown[]
      }
    }>(await ia.get('/api/v1/judge'))
    expect(cfg.usage.today).toMatchObject({ calls: 3, input_tokens: 33, output_tokens: 15 })
    expect(cfg.usage.remaining_today).toBe(197)
    expect(cfg.usage.projects_today).toEqual([
      { slug: 'alpha', calls: 3, input_tokens: 33, output_tokens: 15 },
    ])
    expect(cfg.usage.days).toHaveLength(1)
  })

  it('stops at the daily cap, exactly, even for concurrent calls; a new UTC day starts again', async () => {
    let now = new Date('2026-12-04T10:00:00Z')
    const { ia, service } = await setup({ now: () => now })
    await put(ia, { ...OLLAMA, base_url: base })
    await ia.request('PUT', '/api/v1/judge/settings', { body: { max_calls_per_day: 4 } })
    const { a, b } = await two()
    const results = await Promise.all(
      Array.from({ length: 8 }, () => service.judge({ srcProjectId: a.id, dstProjectId: b.id, pair: PAIR })),
    )
    expect(results.filter((r) => r.ok)).toHaveLength(4)
    expect(results.filter((r) => !r.ok && r.reason === 'budget')).toHaveLength(4)
    expect(seenBodies).toHaveLength(4)
    now = new Date('2026-12-05T00:00:01Z')
    expect((await service.judge({ srcProjectId: a.id, dstProjectId: b.id, pair: PAIR })).ok).toBe(true)
    // a cap of 0 stops the judge
    await ia.request('PUT', '/api/v1/judge/settings', { body: { max_calls_per_day: 0 } })
    expect(await service.judge({ srcProjectId: a.id, dstProjectId: b.id, pair: PAIR })).toMatchObject({
      reason: 'budget',
    })
  })

  it('an OpenAI-compatible JSON-mode retry is a second counted call and obeys the cap; an invalid reply is still a counted call', async () => {
    const { ia, service } = await setup()
    await put(ia, { kind: 'openai_compatible', base_url: `${base}/v1`, model: 'm', enabled: true })
    await ia.request('PUT', '/api/v1/judge/settings', { body: { max_calls_per_day: 3 } })
    const { a, b } = await two()
    const good = { choices: [{ message: { content: JSON.stringify(VERDICT) } }] }
    let n = 0
    reply = () => {
      n++
      return n % 2 === 1
        ? { status: 400, body: { error: { message: 'response_format json_schema unsupported' } } }
        : { body: good }
    }
    expect((await service.judge({ srcProjectId: a.id, dstProjectId: b.id, pair: PAIR })).ok).toBe(true)
    expect(seenBodies).toHaveLength(2)
    const calls = async () =>
      Number(
        (await rows<{ n: string }>(sql`SELECT coalesce(sum(calls),0)::text AS n FROM judge_usage`))[0]?.n,
      )
    expect(await calls()).toBe(2)
    // one call left: the first request takes it, the retry is refused by the cap
    const r = await service.judge({ srcProjectId: a.id, dstProjectId: b.id, pair: PAIR })
    expect(r.ok).toBe(false)
    expect(seenBodies).toHaveLength(3)
    expect(await calls()).toBe(3)
    // a reply that is not a verdict is invalid and still counted
    await ia.request('PUT', '/api/v1/judge/settings', { body: { max_calls_per_day: 10 } })
    reply = () => ({ body: { choices: [{ message: { content: 'nope' }, finish_reason: 'stop' }] } })
    expect(await service.judge({ srcProjectId: a.id, dstProjectId: b.id, pair: PAIR })).toMatchObject({
      reason: 'invalid',
    })
    expect(await calls()).toBe(4)
  })

  it('cuts the item text to max_input_chars before sending', async () => {
    const { ia, service } = await setup()
    await put(ia, { ...OLLAMA, base_url: base })
    await ia.request('PUT', '/api/v1/judge/settings', { body: { max_input_chars: 300 } })
    const { a, b } = await two()
    const long = { type: 'fact', title: 'T', text: 'z'.repeat(5000) }
    await service.judge({ srcProjectId: a.id, dstProjectId: b.id, pair: { a: long, b: long } })
    expect((seenBodies[0] ?? '').includes('z'.repeat(400))).toBe(false)
  })

  it('a schema-invalid reply is dropped as invalid; a provider failure is an error with the excerpt stored', async () => {
    const { ia, service } = await setup()
    await put(ia, { ...OLLAMA, base_url: base })
    const { a, b } = await two()
    reply = () => ({
      body: { message: { content: '{"verdict":"related","kind":"conflicts_with","reason":"x"}' } },
    })
    expect(await service.judge({ srcProjectId: a.id, dstProjectId: b.id, pair: PAIR })).toMatchObject({
      ok: false,
      reason: 'invalid',
    })
    reply = () => ({ status: 500, body: { error: `boom at ${base}` } })
    const err = await service.judge({ srcProjectId: a.id, dstProjectId: b.id, pair: PAIR })
    expect(err).toMatchObject({ ok: false, reason: 'error' })
    reply = okReply
    const cfg = await json<{
      provider: { last_error: string; last_error_at: string; last_ok_at: string | null }
    }>(await ia.get('/api/v1/judge'))
    expect(cfg.provider.last_error).toMatch(/^server:/)
    expect(cfg.provider.last_error).not.toContain('127.0.0.1')
    expect(cfg.provider.last_error_at).toBeTruthy()
    // both failed calls were counted
    const [u] = await rows<{ calls: number }>(sql`SELECT calls FROM judge_usage`)
    expect(u?.calls).toBe(2)
    // a call that works records last_ok_at; saving the provider clears the last error
    await service.judge({ srcProjectId: a.id, dstProjectId: b.id, pair: PAIR })
    expect(
      (await json<{ provider: { last_ok_at: string } }>(await ia.get('/api/v1/judge'))).provider.last_ok_at,
    ).toBeTruthy()
    await put(ia, { ...OLLAMA, base_url: base })
    expect(
      (await json<{ provider: { last_error: string | null } }>(await ia.get('/api/v1/judge'))).provider
        .last_error,
    ).toBeNull()
  })

  it('status says available only for an enabled provider with a readable key where one is needed', async () => {
    const { ia, app } = await setup()
    const member = await createUser(db())
    const c = await loginAs(app, member.email, DEFAULT_PASSWORD)
    await put(ia, { ...OLLAMA, base_url: base, enabled: false })
    expect(await json(await c.get('/api/v1/judge/status'))).toEqual({
      available: false,
      destination: { kind: 'ollama', host: base.replace('http://', ''), local: true },
    })
    await put(ia, { ...OLLAMA, base_url: base, enabled: true })
    expect(await json(await c.get('/api/v1/judge/status'))).toMatchObject({ available: true })
  })

  it('an injected client factory replaces the real clients', async () => {
    let seen: JudgeClientInput | undefined
    const { app } = testApp({
      judge: {
        secrets: createSecrets({ current: KEY_TEXT }),
        clientFactory: (input) => {
          seen = input
          return {
            kind: input.kind,
            judge: async () => ({ verdict: VERDICT as never, usage: { inputTokens: 1, outputTokens: 1 } }),
          }
        },
      },
    })
    await createAdmin(db(), { email: 'root@example.com' })
    const ia = await loginAs(app, 'root@example.com', DEFAULT_PASSWORD)
    await put(ia, { kind: 'anthropic', model: 'm', secret: API_KEY, enabled: true })
    expect((await json<{ ok: boolean }>(await ia.post('/api/v1/judge/test', {}))).ok).toBe(true)
    expect(seen).toMatchObject({ kind: 'anthropic', model: 'm', secret: API_KEY })
  })
})

describe('migration 0022 constraints', () => {
  it('one provider row, known kinds, a sealed-looking secret only, no negative counters; usage follows the project', async () => {
    const bad = async (q: ReturnType<typeof sql>, re: RegExp) => {
      const err = await db()
        .execute(q)
        .then(
          () => undefined,
          (e: unknown) => e,
        )
      expect(err).toBeDefined()
      const pg = (err as { cause?: { message?: string; constraint?: string } }).cause
      expect(`${pg?.message ?? ''} ${pg?.constraint ?? ''}`).toMatch(re)
    }
    await bad(sql`INSERT INTO judge_providers (id, kind, model) VALUES ('second', 'ollama', 'm')`, /id_check/)
    await bad(
      sql`INSERT INTO judge_providers (id, kind, model) VALUES ('default', 'gemini', 'm')`,
      /kind_check/,
    )
    await bad(
      sql`INSERT INTO judge_providers (id, kind, model, secret_enc) VALUES ('default', 'ollama', 'm', 'plain-text-key')`,
      /secret_enc_check/,
    )
    await db().execute(sql`INSERT INTO judge_providers (id, kind, model) VALUES ('default', 'ollama', 'm')`)
    const p = await createProject(db(), { slug: 'gone' })
    await bad(
      sql`INSERT INTO judge_usage (day, provider_id, project_id, calls) VALUES (current_date, 'default', ${p.id}, -1)`,
      /counts_check/,
    )
    await db().execute(
      sql`INSERT INTO judge_usage (day, provider_id, project_id, calls) VALUES (current_date, 'default', ${p.id}, 1)`,
    )
    await db().execute(sql`DELETE FROM projects WHERE id = ${p.id}`)
    expect(await rows(sql`SELECT 1 FROM judge_usage`)).toHaveLength(0)
  })
})
