/**
 * The `/api/v1/embedding/*` routes against the real test database (embedding-providers.md sections 9.3 to 9.5, 10
 * and 12; api.md section 14): permissions (instance admins; `GET /embedding/models/enabled` for everyone signed in;
 * no bearer, no cross-origin write), `no-store`, the JSON shapes, write-only secrets, the 409s that surface from the
 * config service, the shared limiter, failures and retry, rekey, the Ollama routes through a fake manager (501
 * without one), the `/status` embedding block and the reduced `/instance` list.
 */
import { randomBytes } from 'node:crypto'
import type {
  EmbeddingConfigResponse,
  EmbeddingFailuresResponse,
  EnabledModelsResponse,
  ModelJson,
  ProviderJson,
  PullJson,
} from '@spoor/shared'
import { sql } from 'drizzle-orm'
import { pino } from 'pino'
import { describe, expect, it } from 'vitest'
import { testDb } from '../../../test/db.js'
import {
  addMember,
  createAdmin,
  createItem,
  createProject,
  createUser,
  DEFAULT_PASSWORD,
} from '../../../test/factories.js'
import { Client, json, loginAs, testApp, testConfig } from '../../../test/http.js'
import { MemoryJobsPort, stubPorts } from '../../../test/ports.js'
import { publicLookup, vec } from '../../../test/provider-fakes.js'
import { giveTotp, loginWithTotp } from '../../../test/two-factor.js'
import { createSecrets } from '../../lib/secrets.js'
import type { UserContext } from '../auth/index.js'
import { type OllamaManagerPort, ProbeLimiter } from './embedding-routes.js'
import { LOCAL_TAG } from './providers/local.js'
import { DynamicEmbeddingRegistry } from './providers/registry.js'
import { seedEmbeddingConfig } from './providers/seed.js'
import type { FetchFn } from './providers/util.js'

const db = () => testDb()
const silent = pino({ level: 'silent' })
const KEY = randomBytes(32).toString('base64')
const SECRET = 'sk-test-0123456789abcdef'
const BASE = '/api/v1/embedding'

/** An OpenAI-compatible server: `/embeddings` answers `widths[model]`-wide vectors, `/models` lists two ids. */
function stubServer(widths: Record<string, number> = { 'nomic-embed': 768, bge: 384 }) {
  const fetch: FetchFn = async (url, init) => {
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null
    const reply = (v: unknown, status = 200) =>
      new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } })
    if (url.endsWith('/models')) return reply({ data: [{ id: 'nomic-embed' }, { id: 'bge' }] })
    if (url.endsWith('/embeddings') && body) {
      if (body.model === 'gone') return reply({ error: { message: 'model gone not found' } }, 404)
      const dims = (body.dimensions as number | undefined) ?? widths[String(body.model)] ?? 8
      const input = body.input as string[]
      return reply({ data: input.map((_, i) => ({ index: i, embedding: vec(dims, i) })) })
    }
    return reply({ error: 'model not found' }, 404)
  }
  return fetch
}

/** A fake Ollama manager: records calls, writes the status row a probe would, and queues pull rows. */
function fakeManager() {
  const calls: string[] = []
  const m: OllamaManagerPort = {
    async probe(providerId) {
      calls.push(`probe:${providerId}`)
      await db().execute(sql`
        INSERT INTO embedding_provider_status (provider_id, checked_at, reachable, version, models, loaded)
        VALUES (${providerId}, now(), true, '0.12.0',
                ${JSON.stringify([
                  { name: 'embeddinggemma:latest', size: 621875000 },
                  { name: 'llama3:8b', size: 4_700_000_000 },
                ])}::jsonb,
                ${JSON.stringify([{ name: 'embeddinggemma:latest', size_vram: 700000000, expires_at: null }])}::jsonb)
        ON CONFLICT (provider_id) DO UPDATE SET checked_at = now(), reachable = true, version = EXCLUDED.version,
          models = EXCLUDED.models, loaded = EXCLUDED.loaded`)
    },
    async requestPull(ctx, providerId, model) {
      calls.push(`pull:${providerId}:${model}`)
      const r = await db().execute<{ id: string }>(sql`
        INSERT INTO ollama_pulls (provider_id, model, reason, requested_by)
        VALUES (${providerId}, ${model}, 'manual', ${ctx.user.id}::uuid) RETURNING id::text AS id`)
      return { pull: { id: (r.rows[0] as { id: string }).id }, created: true }
    },
    async acceptDigest(_ctx, modelId) {
      calls.push(`accept:${modelId}`)
      return { tag: 'x', digest: 'sha256:0123456789ab' }
    },
    onModelNeedsPull(providerId, model) {
      calls.push(`needs:${providerId}:${model}`)
    },
    async onModelEnabled(providerId, model) {
      calls.push(`enabled:${providerId}:${model}`)
      return false
    },
    async autoPullStopped() {
      return []
    },
  }
  return { m, calls }
}

async function setup(
  opts: {
    env?: Record<string, string>
    key?: string
    previous?: string
    limiter?: ProbeLimiter
    ollama?: OllamaManagerPort
  } = {},
) {
  const env = opts.env ?? {}
  const config = testConfig(env)
  const secrets = createSecrets({ current: opts.key, previous: opts.previous })
  const fetch = stubServer()
  const registry = new DynamicEmbeddingRegistry({
    db: db(),
    config,
    secrets,
    logger: silent,
    rawEnv: env,
    fetch,
    lookup: publicLookup,
  })
  await seedEmbeddingConfig(db(), registry.env, silent)
  await registry.reload()
  const jobs = new MemoryJobsPort()
  const ports = stubPorts({ embeddings: registry, jobs })
  const { app, modules } = testApp({
    ports,
    env,
    embedding: { secrets, fetch, lookup: publicLookup, limiter: opts.limiter, ollama: opts.ollama },
  })
  const found = await db().execute<{ id: string; email: string; name: string }>(
    sql`SELECT id, email, name FROM users WHERE email = 'root@example.com'`,
  )
  const admin = found.rows[0] ?? (await createAdmin(db(), { email: 'root@example.com' }))
  const ia = await loginAs(app, admin.email, DEFAULT_PASSWORD)
  const ctx: UserContext = {
    user: { id: admin.id, email: admin.email, name: admin.name, isAdmin: true, sharedEditor: false },
    project: null,
    role: null,
    via: 'cookie',
  }
  return { app, ia, registry, jobs, ports, modules, ctx, admin }
}

const lm = { id: 'lm', kind: 'openai_compatible', config: { base_url: 'http://lm:1234/v1' } }

async function addLm(ia: Client, extra: Record<string, unknown> = {}) {
  const res = await ia.post(`${BASE}/providers`, { ...lm, ...extra })
  expect(res.status).toBe(201)
  return json<ProviderJson>(res)
}

async function addModel(ia: Client, model = 'nomic-embed') {
  const res = await ia.post(`${BASE}/models`, { provider: 'lm', model })
  expect(res.status).toBe(201)
  return json<ModelJson>(res)
}

const auditRows = async (prefix: string) =>
  (
    await db().execute<{ action: string; data: Record<string, unknown>; summary: string }>(
      sql`SELECT action, data, summary FROM audit_log WHERE action LIKE ${`${prefix}%`} ORDER BY id`,
    )
  ).rows

describe('permissions and transport', () => {
  it('instance admins only; the enabled list for every signed-in user; no-store; no bearer, no cross-origin', async () => {
    const { app, ia } = await setup()
    const ann = await createUser(db())
    const p = await createProject(db(), { slug: 'acme' })
    await addMember(db(), p.id, ann.id, 'admin')
    const pa = await loginAs(app, ann.email, DEFAULT_PASSWORD)

    const cfg = await ia.get(`${BASE}/config`)
    expect(cfg.status).toBe(200)
    expect(cfg.headers.get('cache-control')).toBe('no-store')
    for (const [method, path, body] of [
      ['GET', '/config', undefined],
      ['POST', '/providers', lm],
      ['GET', '/failures', undefined],
      ['POST', '/retry', { model: LOCAL_TAG }],
      ['POST', '/secrets/rekey', {}],
      ['PUT', '/default', { model: LOCAL_TAG }],
    ] as const) {
      const res = await pa.request(method, `${BASE}${path}`, { body })
      expect(res.status, `${method} ${path}`).toBe(403)
      expect((await new Client(app).request(method, `${BASE}${path}`, { body })).status).toBe(401)
    }
    const enabled = await pa.get(`${BASE}/models/enabled`)
    expect(enabled.status).toBe(200)
    expect(enabled.headers.get('cache-control')).toBe('no-store')
    expect((await new Client(app).get(`${BASE}/models/enabled`)).status).toBe(401)
    // the cookie surface refuses an Authorization header, and a cross-origin write
    expect((await ia.get(`${BASE}/config`, { headers: { authorization: 'Bearer spr_x' } })).status).toBe(400)
    const cross = await ia.post(`${BASE}/providers`, lm, { origin: 'https://evil.example' })
    expect(cross.status).toBe(403)
    expect((await db().execute(sql`SELECT 1 FROM embedding_providers WHERE id = 'lm'`)).rows).toHaveLength(0)
  })

  it('without the database registry the admin routes are 501; the enabled list still answers', async () => {
    const { app } = testApp()
    await createAdmin(db(), { email: 'static@example.com' })
    const ia = await loginAs(app, 'static@example.com', DEFAULT_PASSWORD)
    const res = await ia.get(`${BASE}/config`)
    expect(res.status).toBe(501)
    expect((await json(res)).error).toBe('not_implemented')
    const list = await json<EnabledModelsResponse>(await ia.get(`${BASE}/models/enabled`))
    expect(list.models).toHaveLength(1)
    expect(list.models[0]).toMatchObject({ provider: 'local', is_provider_default: true, state: 'ok' })
    expect(list.default).toBe(list.models[0]?.tag)
  })
})

describe('config, providers and models', () => {
  it('GET /embedding/config: the built-in provider, the default, the catalog and the secrets block', async () => {
    const { ia } = await setup({ key: KEY })
    const cfg = await json<EmbeddingConfigResponse>(await ia.get(`${BASE}/config`))
    expect(cfg.secrets).toEqual({
      key_set: true,
      key_id: createSecrets({ current: KEY }).keyId(),
      previous_key_set: false,
      on_previous_key: 0,
      unreadable: 0,
    })
    expect(cfg.default).toEqual({ model: LOCAL_TAG, locked_by: null })
    expect(typeof cfg.jobs_enabled).toBe('boolean')
    expect(cfg.providers.map((p) => [p.id, p.kind, p.host_class, p.state, p.secret])).toEqual([
      ['local', 'local', 'builtin', 'ok', null],
    ])
    const local = cfg.models.find((m) => m.tag === LOCAL_TAG)
    expect(local).toMatchObject({ provider: 'local', origin: 'builtin', calibrated: true, state: 'ok' })
    expect(cfg.catalog.length).toBeGreaterThan(5)
  })

  it('env providers are locked fields; SPOOR_EMBEDDING_DEFAULT locks the default', async () => {
    const env = { SPOOR_OLLAMA_URL: 'http://ollama:11434', SPOOR_EMBEDDING_DEFAULT: 'ollama' }
    const { ia } = await setup({ env })
    const cfg = await json<EmbeddingConfigResponse>(await ia.get(`${BASE}/config`))
    const ollama = cfg.providers.find((p) => p.id === 'ollama') as ProviderJson
    expect(ollama.enabled_locked_by).toBe('SPOOR_OLLAMA_URL')
    expect(ollama.config.base_url).toEqual({ value: 'http://ollama:11434', locked_by: 'SPOOR_OLLAMA_URL' })
    expect(ollama.secret).toMatchObject({ required: false, set: false, locked_by: null })
    expect(ollama.ollama).toEqual({ models: [], loaded: [], auto_pull_stopped: [], pulls: [] })
    expect(cfg.default.locked_by).toBe('SPOOR_EMBEDDING_DEFAULT')
    const envModel = cfg.models.find((m) => m.provider === 'ollama') as ModelJson
    expect(envModel.locked_by).toBe('SPOOR_OLLAMA_URL')
    const patch = await ia.patch(`${BASE}/providers/ollama`, { config: { base_url: 'http://other:11434' } })
    expect(patch.status).toBe(409)
    expect((await json(patch)).error).toBe('env_locked')
    expect((await ia.request('PUT', `${BASE}/default`, { body: { model: LOCAL_TAG } })).status).toBe(409)
  })

  it('a provider round trip with a write-only secret; reserved id; rebind; audit without the secret', async () => {
    const { ia } = await setup({ key: KEY })
    const reserved = await ia.post(`${BASE}/providers`, { ...lm, id: 'openai' })
    expect(reserved.status).toBe(409)
    expect((await json(reserved)).error).toBe('reserved_id')
    const created = await ia.post(`${BASE}/providers`, { ...lm, label: 'LM Studio', secret: SECRET })
    expect(created.status).toBe(201)
    const text = await created.text()
    expect(text).not.toContain(SECRET)
    const p = JSON.parse(text) as ProviderJson
    expect(p).toMatchObject({
      id: 'lm',
      kind: 'openai_compatible',
      label: 'LM Studio',
      remote: true,
      host_class: 'self_hosted',
      state: 'ok',
      default_model: null,
      status: null,
    })
    expect(p.secret).toMatchObject({ required: false, set: true, readable: true, overridden_by_env: false })
    expect(p.config.base_url).toEqual({ value: 'http://lm:1234/v1', locked_by: null })
    expect((await json(await ia.post(`${BASE}/providers`, lm))).error).toBe('already_exists')

    const moved = await ia.patch(`${BASE}/providers/lm`, { config: { base_url: 'http://gpu:8000/v1' } })
    expect(moved.status).toBe(409)
    expect((await json(moved)).error).toBe('secret_rebind_required')
    const rebound = await ia.patch(`${BASE}/providers/lm`, {
      config: { base_url: 'http://gpu:8000/v1' },
      secret: null,
    })
    expect(rebound.status).toBe(200)
    expect((await json<ProviderJson>(rebound)).secret).toMatchObject({ set: false })

    const cfgText = await (await ia.get(`${BASE}/config`)).text()
    expect(cfgText).not.toContain(SECRET)
    const audit = await auditRows('embedding.provider')
    expect(audit.map((a) => a.action)).toEqual(['embedding.provider.create', 'embedding.provider.update'])
    expect(JSON.stringify(audit)).not.toContain(SECRET)
    expect(audit[1]?.data).toMatchObject({ secret: 'cleared', old_host: 'lm:1234', new_host: 'gpu:8000' })

    expect((await ia.delete(`${BASE}/providers/lm`)).status).toBe(204)
    expect((await ia.delete(`${BASE}/providers/local`)).status).toBe(409)
    expect((await ia.delete(`${BASE}/providers/NOPE`)).status).toBe(404)
  })

  it('without SPOOR_SECRETS_KEY a secret is 409 secrets_key_missing; secret: null works', async () => {
    const { ia } = await setup()
    const res = await ia.post(`${BASE}/providers`, { ...lm, secret: SECRET })
    expect(res.status).toBe(409)
    expect((await json(res)).error).toBe('secrets_key_missing')
    await addLm(ia)
    expect((await ia.patch(`${BASE}/providers/lm`, { secret: null })).status).toBe(200)
  })

  it('test connection, model create with dims detected, in use, default model with dry_run', async () => {
    const { ia, jobs } = await setup()
    await addLm(ia)
    const test = await ia.post(`${BASE}/providers/lm/test`, {})
    expect(test.status).toBe(200)
    expect(await json(test)).toMatchObject({ ok: true, models: ['nomic-embed', 'bge'], error: null })

    const m = await addModel(ia)
    expect(m).toMatchObject({
      provider: 'lm',
      tag: 'lm:nomic-embed/768',
      dims: 768,
      origin: 'admin',
      enabled: true,
      state: 'ok',
      calibrated: false,
      locked_by: null,
      projects: { active: 0, target: 0, pinned: 0, shared: false },
    })
    const b = await addModel(ia, 'bge')
    const failed = await ia.post(`${BASE}/models`, { provider: 'lm', model: 'gone' })
    expect(failed.status).toBe(422)
    expect((await json<{ details: { kind: string } }>(failed)).details.kind).toBe('not_found')
    expect((await json(await ia.post(`${BASE}/models`, { provider: 'lm', model: 'bge' }))).error).toBe(
      'already_exists',
    )

    const def = await ia.request('PUT', `${BASE}/providers/lm/default-model`, { body: { model: m.tag } })
    expect(def.status).toBe(200)
    expect((await json<{ provider: ProviderJson }>(def)).provider.default_model).toBe(m.tag)
    await createProject(db(), {
      slug: 'follower',
      embeddingModel: m.tag,
      settings: { embedding: { provider: 'lm' } },
    })
    const dry = await ia.request('PUT', `${BASE}/providers/lm/default-model`, {
      body: { model: b.tag, dry_run: true },
    })
    expect(await json(dry)).toMatchObject({
      provider: { default_model: m.tag },
      retargeted: [{ slug: 'follower', name: expect.any(String) }],
    })
    expect(jobs.enqueued).toEqual([])

    // in use: neither disabled nor deleted; the model row counts the project
    const inUse = await ia.patch(`${BASE}/models/${m.id}`, { enabled: false })
    expect(inUse.status).toBe(409)
    const cfg = await json<EmbeddingConfigResponse>(await ia.get(`${BASE}/config`))
    expect(cfg.models.find((x) => x.tag === m.tag)?.projects).toEqual({
      active: 1,
      target: 0,
      pinned: 0,
      shared: false,
    })
    // a model without a label is named by its model name on the project lines too (as in ModelJson), not its tag
    const listed = await json<{ items: { slug: string; embedding: { label: string } }[] }>(
      await ia.get('/api/v1/projects'),
    )
    expect(listed.items.find((x) => x.slug === 'follower')?.embedding.label).toBe('nomic-embed')
    // `_shared` is not counted (the admin projects list the counts link to leaves it out), only flagged; it still
    // blocks disabling the model
    await createProject(db(), { kind: 'shared', embeddingModel: b.tag })
    const withShared = await json<EmbeddingConfigResponse>(await ia.get(`${BASE}/config`))
    expect(withShared.models.find((x) => x.tag === b.tag)?.projects).toEqual({
      active: 0,
      target: 0,
      pinned: 0,
      shared: true,
    })
    const sharedInUse = await ia.patch(`${BASE}/models/${b.id}`, { enabled: false })
    expect(sharedInUse.status).toBe(409)
    expect((await json(sharedInUse)).error).toBe('model_in_use')
    await db().execute(sql`DELETE FROM projects WHERE kind = 'shared'`)
    expect((await ia.delete(`${BASE}/models/${b.id}`)).status).toBe(204)
    expect((await ia.patch(`${BASE}/models/not-a-uuid`, { label: 'x' })).status).toBe(404)

    // the picker's list: every enabled model of an enabled provider, with labels and the provider default
    const list = await json<EnabledModelsResponse>(await ia.get(`${BASE}/models/enabled`))
    expect(list.default).toBe(LOCAL_TAG)
    expect(list.models.map((x) => [x.tag, x.provider_label, x.host_class, x.is_provider_default])).toEqual([
      [LOCAL_TAG, 'Built-in', 'builtin', true],
      [m.tag, 'lm', 'self_hosted', true],
    ])
    expect(JSON.stringify(list)).not.toContain('http://')
  })

  it('the shared limiter answers 429 rate_limited with Retry-After', async () => {
    const { ia } = await setup({ limiter: new ProbeLimiter({ perUserPerMinute: 1 }) })
    await addLm(ia)
    expect((await ia.post(`${BASE}/providers/lm/test`, {})).status).toBe(200)
    const again = await ia.post(`${BASE}/providers/lm/test`, {})
    expect(again.status).toBe(429)
    expect((await json(again)).error).toBe('rate_limited')
    expect(Number(again.headers.get('retry-after'))).toBeGreaterThan(0)
  })
})

describe('failures, retry and rekey', () => {
  it('lists failed and parked chunks, most attempts first, by cursor; retry resets them and the backoff', async () => {
    const { ia, jobs } = await setup()
    const p = await createProject(db(), { slug: 'acme', name: 'Acme' })
    const item = await createItem(db(), { projectId: p.id, title: 'Long one' })
    for (const [ordinal, attempts, next] of [
      [0, 8, 'infinity'],
      [1, 3, 'now()'],
      [2, 1, 'now()'],
      [3, 0, '-infinity'],
    ] as const) {
      await db().execute(sql`
        INSERT INTO chunks (item_id, project_id, space, ordinal, item_revision, text, model, dims, embed_attempts,
                            embed_next_at, embed_error)
        VALUES (${item.id}, ${p.id}, 'memories', ${ordinal}, 1, 'abcdef', ${LOCAL_TAG}, 384, ${attempts},
                ${next === 'now()' ? sql`now() + interval '5 minutes'` : sql`${next}::timestamptz`},
                ${attempts > 0 ? 'too_long: input too long' : null})`)
    }
    await db().execute(sql`
      INSERT INTO embedding_model_health (tag, last_error_at, last_error_kind, last_error_level, last_error,
                                          consecutive_failures, backoff_until)
      VALUES (${LOCAL_TAG}, now(), 'timeout', 'provider', 'timeout', 3, now() + interval '10 minutes')`)

    const page1 = await json<EmbeddingFailuresResponse>(await ia.get(`${BASE}/failures?limit=2`))
    expect(page1.items.map((f) => [f.attempts, f.parked])).toEqual([
      [8, true],
      [3, false],
    ])
    expect(page1.items[0]).toMatchObject({
      project: { slug: 'acme', name: 'Acme' },
      item: { title: 'Long one' },
      ordinal: 0,
      next_at: 'infinity',
      error: 'too_long: input too long',
      chars: 6,
    })
    expect(page1.items[0]?.item.handle).toMatch(/^m\d+$/)
    expect(page1.next_cursor).not.toBeNull()
    const page2 = await json<EmbeddingFailuresResponse>(
      await ia.get(`${BASE}/failures?limit=2&cursor=${page1.next_cursor}`),
    )
    expect(page2.items.map((f) => f.attempts)).toEqual([1])
    expect(page2.next_cursor).toBeNull()
    const parked = await json<EmbeddingFailuresResponse>(await ia.get(`${BASE}/failures?parked=true`))
    expect(parked.items).toHaveLength(1)
    expect((await ia.get(`${BASE}/failures?cursor=bogus`)).status).toBe(400)

    // the model's health shows the counts
    const cfg = await json<EmbeddingConfigResponse>(await ia.get(`${BASE}/config`))
    expect(cfg.models.find((m) => m.tag === LOCAL_TAG)?.health).toMatchObject({
      consecutive_failures: 3,
      last_error_kind: 'timeout',
      pending: 3,
      due: 1,
      parked: 1,
      embedded_last_hour_by_job: 0,
    })

    expect((await ia.post(`${BASE}/retry`, {})).status).toBe(400)
    expect((await ia.post(`${BASE}/retry`, { project: 'nope' })).status).toBe(404)
    const retry = await ia.post(`${BASE}/retry`, { model: LOCAL_TAG })
    expect(await json(retry)).toEqual({ reset: 3 })
    expect(jobs.enqueued).toContainEqual({ name: 'embed-pending' })
    const after = await db().execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM chunks
      WHERE embed_attempts = 0 AND embed_next_at = '-infinity' AND embed_error IS NULL`)
    expect(after.rows[0]?.n).toBe(4)
    const health = await db().execute<{ backoff_until: unknown; consecutive_failures: number }>(
      sql`SELECT backoff_until, consecutive_failures FROM embedding_model_health WHERE tag = ${LOCAL_TAG}`,
    )
    expect(health.rows[0]).toEqual({ backoff_until: null, consecutive_failures: 0 })
    expect((await auditRows('embedding.retry')).map((a) => a.data)).toEqual([{ model: LOCAL_TAG, reset: 3 }])
    // by chunk id
    const ids = await db().execute<{ id: string }>(sql`SELECT id::text AS id FROM chunks ORDER BY id LIMIT 1`)
    await db().execute(sql`UPDATE chunks SET embed_attempts = 2`)
    const one = await ia.post(`${BASE}/retry`, { chunk_ids: [ids.rows[0]?.id] })
    expect(await json(one)).toEqual({ reset: 1 })
  })

  it('rekey through the route; the config counts keys on the previous key and unreadable ones', async () => {
    const old = await setup({ key: KEY })
    await addLm(old.ia, { secret: SECRET })
    // the AI judge's key is sealed with the same key and is re-encrypted by the same step
    const judge = await old.ia.request('PUT', '/api/v1/judge/provider', {
      body: { kind: 'anthropic', model: 'm', secret: SECRET, enabled: true },
    })
    expect(judge.status).toBe(200)
    const NEW = randomBytes(32).toString('base64')
    const rotated = await setup({ key: NEW, previous: KEY })
    const before = await json<EmbeddingConfigResponse>(await rotated.ia.get(`${BASE}/config`))
    expect(before.secrets).toMatchObject({ previous_key_set: true, on_previous_key: 1, unreadable: 0 })
    expect(await json(await rotated.ia.post(`${BASE}/secrets/rekey`, {}))).toEqual({ rekeyed: 2 })
    const judged = await json<{ provider: { secret_readable: boolean } }>(
      await rotated.ia.get('/api/v1/judge'),
    )
    expect(judged.provider.secret_readable).toBe(true)
    const [stored] = (await db().execute<{ secret_enc: string }>(sql`SELECT secret_enc FROM judge_providers`))
      .rows
    expect(stored?.secret_enc.split('.')[1]).toBe(createSecrets({ current: NEW }).keyId())
    const after = await json<EmbeddingConfigResponse>(await rotated.ia.get(`${BASE}/config`))
    expect(after.secrets.on_previous_key).toBe(0)
    // another key altogether: the stored key is unreadable and the provider says so
    const other = await setup({ key: randomBytes(32).toString('base64') })
    const cfg = await json<EmbeddingConfigResponse>(await other.ia.get(`${BASE}/config`))
    expect(cfg.secrets.unreadable).toBe(1)
    const p = cfg.providers.find((x) => x.id === 'lm') as ProviderJson
    expect(p.state).toBe('secret_unavailable')
    expect(p.secret).toMatchObject({ set: true, readable: false })
    const none = await setup()
    expect((await json(await none.ia.post(`${BASE}/secrets/rekey`, {}))).error).toBe('secrets_key_missing')
  })
})

describe('rotating the key of TOTP secrets', () => {
  it('counts them for the button, re-encrypts confirmed and pending ones, and the same app still logs in', async () => {
    const NEW = randomBytes(32).toString('base64')
    const u = await createUser(db(), { email: 'totp@example.com' })
    const secret = await giveTotp(db(), u.id, KEY)
    await db().execute(
      sql`UPDATE user_totp SET pending_secret_enc = secret_enc, pending_expires_at = now() + interval '5 minutes'`,
    )
    const rotated = await setup({ key: NEW, previous: KEY })
    const config = async () => json<EmbeddingConfigResponse>(await rotated.ia.get(`${BASE}/config`))
    expect((await config()).secrets.on_previous_key).toBe(2)
    expect(await json(await rotated.ia.post(`${BASE}/secrets/rekey`, {}))).toEqual({ rekeyed: 2 })
    expect((await config()).secrets.on_previous_key).toBe(0)
    const audit = await db().execute<{ data: unknown }>(
      sql`SELECT data FROM audit_log WHERE action = 'embedding.secrets_rekeyed'`,
    )
    expect(audit.rows).toEqual([{ data: { count: 0, totp: 2 } }])
    // the previous key can go now
    await loginWithTotp(testApp({ env: { SPOOR_SECRETS_KEY: NEW } }).app, u.email, secret)
  })
})

describe('Ollama routes', () => {
  it('501 without the manager; probe, pull, pulls list and the ollama block with a fake one', async () => {
    const bare = await setup()
    const gpu = { id: 'gpu', kind: 'ollama', config: { base_url: 'http://ollama-gpu:11434' } }
    expect((await bare.ia.post(`${BASE}/providers`, gpu)).status).toBe(201)
    expect((await bare.ia.post(`${BASE}/providers/gpu/probe`, {})).status).toBe(501)
    expect((await bare.ia.post(`${BASE}/providers/gpu/pulls`, { model: 'embeddinggemma' })).status).toBe(501)

    const { m, calls } = fakeManager()
    const { ia } = await setup({ ollama: m })
    // stored before it is pulled: the test embed answers 404, the width is known from the catalog
    const created = await ia.post(`${BASE}/models`, { provider: 'gpu', catalog_key: 'ollama/embeddinggemma' })
    expect(created.status).toBe(201)
    const model = await json<ModelJson>(created)
    expect(model.state).toBe('pulling')
    expect(calls).toContain(`needs:gpu:${model.model}`)
    expect((await ia.post(`${BASE}/providers/lm/probe`, {})).status).toBe(404)
    expect((await ia.post(`${BASE}/providers/local/probe`, {})).status).toBe(400)

    const probed = await json<ProviderJson>(await ia.post(`${BASE}/providers/gpu/probe`, {}))
    expect(probed.status).toMatchObject({ reachable: true, version: '0.12.0' })
    expect(probed.ollama?.models).toEqual([
      { name: 'embeddinggemma:latest', size: 621875000, present_for: [model.tag] },
      { name: 'llama3:8b', size: 4_700_000_000, present_for: [] },
    ])
    expect(probed.ollama?.loaded).toEqual([
      { name: 'embeddinggemma:latest', size_vram: 700000000, expires_at: null },
    ])

    const pull = await ia.post(`${BASE}/providers/gpu/pulls`, { model: model.model })
    expect(pull.status).toBe(202)
    const pj = await json<PullJson>(pull)
    expect(pj).toMatchObject({
      provider: 'gpu',
      model: model.model,
      reason: 'manual',
      status: 'queued',
      total: null,
    })
    const open = await json<{ items: PullJson[] }>(await ia.get(`${BASE}/pulls?open=true&provider=gpu`))
    // each row names its provider (two Ollama providers may pull the same model)
    expect(open.items.map((x) => [x.id, x.provider])).toEqual([[pj.id, 'gpu']])
    expect((await json<{ items: PullJson[] }>(await ia.get(`${BASE}/pulls?status=done`))).items).toEqual([])

    const accepted = await ia.post(`${BASE}/models/${model.id}/accept-digest`, {})
    expect(accepted.status).toBe(200)
    expect(calls).toContain(`accept:${model.id}`)

    // /status: the Ollama card and the poll flag
    const status = await json<{ embedding: Record<string, unknown> }>(await ia.get('/api/v1/status'))
    expect(status.embedding.pull_active).toBe(true)
    expect(status.embedding.ollama).toEqual([
      {
        provider: 'gpu',
        reachable: true,
        version: '0.12.0',
        checked_at: expect.any(String),
        error: null,
        models: [
          { name: model.model, enabled: true, present: true },
          { name: 'llama3:8b', enabled: false, present: true },
        ],
        loaded: [{ name: 'embeddinggemma:latest', size_vram: 700000000, expires_at: null }],
        pulls: [expect.objectContaining({ id: pj.id, provider: 'gpu' })],
      },
    ])
  })
})

describe('/status and /instance', () => {
  it('/status: models with state and health, providers, default_unusable, projects on a model not enabled', async () => {
    const { ia } = await setup()
    await addLm(ia)
    const m = await addModel(ia)
    await createProject(db(), {
      slug: 'orphan',
      name: 'Orphan',
      embeddingModel: 'gone:model/8',
      settings: { embedding: { provider: 'gone' } },
    })
    const status = await json<{
      embedding: {
        models: { tag: string; state: string; provider: string; label: string }[]
        providers: { id: string; kind: string; enabled: boolean; state: string }[]
        default_unusable: boolean
        projects_on_disabled_model: { slug: string }[]
        chunks: { parked: number }[]
      }
    }>(await ia.get('/api/v1/status'))
    expect(status.embedding.models.map((x) => [x.tag, x.provider, x.state])).toEqual([
      [LOCAL_TAG, 'local', 'ok'],
      [m.tag, 'lm', 'ok'],
    ])
    expect(status.embedding.providers.map((p) => [p.id, p.kind, p.enabled, p.state])).toEqual([
      ['lm', 'openai_compatible', true, 'ok'],
      ['local', 'local', true, 'ok'],
    ])
    expect(status.embedding.default_unusable).toBe(false)
    expect(status.embedding.projects_on_disabled_model.map((p) => p.slug)).toEqual(['orphan'])
  })

  it('/instance lists the built-in and env providers only, never an admin-added one', async () => {
    const { app, ia } = await setup({ env: { SPOOR_OLLAMA_URL: 'http://ollama:11434' } })
    await addLm(ia)
    await addModel(ia)
    const inst = await json<{ providers: { name: string }[] }>(await new Client(app).get('/api/v1/instance'))
    expect(inst.providers.map((p) => p.name).sort()).toEqual(['local', 'ollama'])
  })
})
