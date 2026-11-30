/**
 * The embedding config service against the real test database (embedding-providers.md sections 6.3, 6.4, 7.2,
 * 9.3, 9.4 and 10.2; ADR-0066, ADR-0067, ADR-0068): reserved ids, write-only encrypted secrets, the rebind rule,
 * env locks, the test embed with dims detection, `tag_has_data`, the widened "in use" references, the queue reset
 * after a request-relevant change, the default-model `dry_run`, the instance default, the rekey, and a disable
 * racing a project PATCH.
 */
import { randomBytes } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { pino } from 'pino'
import { describe, expect, it } from 'vitest'
import { testDb } from '../../../test/db.js'
import { createAdmin, createItem, createProject, DEFAULT_PASSWORD } from '../../../test/factories.js'
import { json, loginAs, testApp, testConfig } from '../../../test/http.js'
import { MemoryJobsPort, stubPorts } from '../../../test/ports.js'
import { publicLookup, vec } from '../../../test/provider-fakes.js'
import { createSecrets, kidOf, SEALED_RE } from '../../lib/secrets.js'
import type { UserContext } from '../auth/index.js'
import { EmbeddingConfigService } from './config-service.js'
import { LOCAL_TAG } from './providers/local.js'
import { OpenAICompatibleProvider } from './providers/openai-compatible.js'
import { DynamicEmbeddingRegistry, UnusableModel } from './providers/registry.js'
import { seedEmbeddingConfig } from './providers/seed.js'
import type { FetchFn } from './providers/util.js'

const db = () => testDb()
const silent = pino({ level: 'silent' })
const KEY = randomBytes(32).toString('base64')
const SECRET = 'sk-test-0123456789abcdef'

interface Call {
  url: string
  method: string
  headers: Record<string, string>
  body: Record<string, unknown> | null
}

/** An OpenAI-compatible server: `/embeddings` answers `widths[model]`-wide vectors, `/models` lists two ids. */
function stubServer(widths: Record<string, number> = {}, opts: { refuseEncodingFormat?: boolean } = {}) {
  const calls: Call[] = []
  const fetch: FetchFn = async (url, init) => {
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null
    calls.push({
      url,
      method: init.method ?? 'GET',
      headers: (init.headers ?? {}) as Record<string, string>,
      body,
    })
    const reply = (v: unknown, status = 200) =>
      new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } })
    if (url.endsWith('/models')) return reply({ data: [{ id: 'nomic-embed' }, { id: 'bge' }] })
    if (url.endsWith('/embeddings') && body) {
      if (opts.refuseEncodingFormat && 'encoding_format' in body)
        return reply({ error: { message: 'unknown field encoding_format' } }, 400)
      const dims = (body.dimensions as number | undefined) ?? widths[String(body.model)] ?? 8
      const input = body.input as string[]
      return reply({ data: input.map((_, i) => ({ index: i, embedding: vec(dims, i) })) })
    }
    return reply({ error: { message: 'no such route' } }, 404)
  }
  return { fetch, calls }
}

async function setup(
  opts: { env?: Record<string, string>; key?: string; previous?: string; fetch?: FetchFn } = {},
) {
  const env = opts.env ?? {}
  const config = testConfig(env)
  const secrets = createSecrets({ current: opts.key, previous: opts.previous })
  const server = stubServer({ 'nomic-embed': 768 })
  const fetch = opts.fetch ?? server.fetch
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
  const deps = { config, logger: silent, db: db(), ports }
  let invalidated = 0
  const svc = new EmbeddingConfigService(deps, {
    secrets,
    registry,
    fetch,
    lookup: publicLookup,
    health: { invalidate: () => invalidated++ },
  })
  const found = await db().execute<{ id: string; email: string; name: string }>(
    sql`SELECT id, email, name FROM users WHERE email = 'root@example.com'`,
  )
  const admin = found.rows[0] ?? (await createAdmin(db(), { email: 'root@example.com' }))
  const ctx: UserContext = {
    user: { id: admin.id, email: admin.email, name: admin.name, isAdmin: true, sharedEditor: false },
    project: null,
    role: null,
    via: 'cookie',
  }
  return { svc, registry, jobs, ports, ctx, calls: server.calls, invalidated: () => invalidated, admin }
}

const lmProvider = { id: 'lm', kind: 'openai_compatible' as const, config: { base_url: 'http://lm:1234/v1' } }

async function errorOf(p: Promise<unknown>): Promise<{ code: string; details?: Record<string, unknown> }> {
  try {
    await p
  } catch (err) {
    return err as { code: string; details?: Record<string, unknown> }
  }
  throw new Error('expected an error')
}

const auditRows = async (action: string) =>
  (
    await db().execute<{ data: Record<string, unknown>; summary: string }>(
      sql`SELECT data, summary FROM audit_log WHERE action = ${action} ORDER BY id`,
    )
  ).rows

describe('providers', () => {
  it('reserved ids, already_exists, blocked and plain-http destinations', async () => {
    const { svc, ctx } = await setup()
    expect((await errorOf(svc.createProvider(ctx, { ...lmProvider, id: 'openai' }))).code).toBe('reserved_id')
    await svc.createProvider(ctx, lmProvider)
    expect((await errorOf(svc.createProvider(ctx, lmProvider))).code).toBe('already_exists')
    const blocked = { ...lmProvider, id: 'meta', config: { base_url: 'http://169.254.169.254/v1' } }
    expect((await errorOf(svc.createProvider(ctx, blocked))).code).toBe('blocked_destination')
    const plain = {
      ...lmProvider,
      id: 'pub',
      config: { base_url: 'http://api.example.com/v1' },
      secret: SECRET,
    }
    expect((await errorOf(createWithKey(plain))).code).toBe('plain_http_secret')

    async function createWithKey(req: Parameters<typeof svc.createProvider>[1]) {
      const keyed = await setupKeyed()
      return keyed.svc.createProvider(keyed.ctx, req)
    }
    async function setupKeyed() {
      // a second service over the same database, with a secrets key
      const config = testConfig()
      const secrets = createSecrets({ current: KEY })
      const registry = new DynamicEmbeddingRegistry({ db: db(), config, secrets, logger: silent, rawEnv: {} })
      const deps = { config, logger: silent, db: db(), ports: stubPorts({ embeddings: registry }) }
      return { svc: new EmbeddingConfigService(deps, { secrets, registry }), ctx }
    }
  })

  it('a secret needs SPOOR_SECRETS_KEY, is stored encrypted and bound, and never leaves the service', async () => {
    const none = await setup()
    const missing = await errorOf(none.svc.createProvider(none.ctx, { ...lmProvider, secret: SECRET }))
    expect(missing.code).toBe('secrets_key_missing')
    // clearing works without a key
    await none.svc.createProvider(none.ctx, lmProvider)
    expect((await none.svc.patchProvider(none.ctx, 'lm', { secret: null })).secret_set).toBe(false)
  })

  it('stores the key sealed; a URL change needs it again; the model then works with the new origin', async () => {
    const { svc, ctx, registry } = await setup({ key: KEY })
    const created = await svc.createProvider(ctx, { ...lmProvider, secret: SECRET })
    expect(created.secret_set).toBe(true)
    expect(JSON.stringify(created)).not.toContain(SECRET)
    const [row] = (
      await db().execute<{ secret_enc: string }>(
        sql`SELECT secret_enc FROM embedding_providers WHERE id = 'lm'`,
      )
    ).rows
    expect(row?.secret_enc).toMatch(SEALED_RE)
    expect(row?.secret_enc).not.toContain(SECRET)
    const audit = await auditRows('embedding.provider.create')
    expect(JSON.stringify(audit)).not.toContain(SECRET)
    expect(audit[0]?.data).toMatchObject({ provider: 'lm', host: 'lm:1234', secret: 'set' })

    await svc.createModel(ctx, { provider: 'lm', model: 'nomic-embed' })
    expect(registry.byTag('lm:nomic-embed/768')).toBeInstanceOf(OpenAICompatibleProvider)

    // another host: the stored key is bound to the old origin
    const moved = { config: { base_url: 'http://lm2:1234/v1' } }
    expect((await errorOf(svc.patchProvider(ctx, 'lm', moved))).code).toBe('secret_rebind_required')
    // a path change on the same origin keeps it
    await svc.patchProvider(ctx, 'lm', { config: { base_url: 'http://lm:1234/api/v1' } })
    expect(registry.stateOf('lm:nomic-embed/768')).toBeNull()
    await svc.patchProvider(ctx, 'lm', { ...moved, secret: SECRET })
    expect(registry.stateOf('lm:nomic-embed/768')).toBeNull()
    const update = (await auditRows('embedding.provider.update')).at(-1)
    expect(update?.data).toMatchObject({
      fields: ['base_url'],
      secret: 'set',
      old_host: 'lm:1234',
      new_host: 'lm2:1234',
    })
    expect(JSON.stringify(await auditRows('embedding.provider.update'))).not.toContain(SECRET)
  })

  it('env-set fields are locked; an env provider cannot be disabled or deleted; local is built in', async () => {
    const { svc, ctx } = await setup({ env: { SPOOR_OLLAMA_URL: 'http://ollama:11434' } })
    const url = await errorOf(
      svc.patchProvider(ctx, 'ollama', { config: { base_url: 'http://other:11434' } }),
    )
    expect(url).toMatchObject({ code: 'env_locked', details: { locked_by: 'SPOOR_OLLAMA_URL' } })
    // the same value is no change
    await svc.patchProvider(ctx, 'ollama', { config: { base_url: 'http://ollama:11434' }, label: 'GPU box' })
    expect((await errorOf(svc.patchProvider(ctx, 'ollama', { enabled: false }))).code).toBe('env_locked')
    expect((await errorOf(svc.deleteProvider(ctx, 'ollama'))).code).toBe('env_locked')
    expect((await errorOf(svc.patchProvider(ctx, 'local', { enabled: false }))).code).toBe('builtin')
    expect((await errorOf(svc.deleteProvider(ctx, 'local'))).code).toBe('builtin')
  })

  it('a request-relevant change resets parked and backing-off chunks, the backoff and config_changed_at; a label does not', async () => {
    const { svc, ctx, jobs, invalidated } = await setup()
    await svc.createProvider(ctx, lmProvider)
    await svc.createModel(ctx, { provider: 'lm', model: 'nomic-embed' })
    const tag = 'lm:nomic-embed/768'
    const p = await createProject(db(), { embeddingModel: tag })
    const item = await createItem(db(), { projectId: p.id })
    await db().execute(sql`
      INSERT INTO chunks (item_id, project_id, space, ordinal, item_revision, text, model, dims, embed_attempts, embed_next_at)
      VALUES (${item.id}, ${p.id}, 'memories', 0, 1, 'a', ${tag}, 768, 8, 'infinity'),
             (${item.id}, ${p.id}, 'memories', 1, 1, 'b', ${tag}, 768, 2, now() + interval '1 hour')`)
    await db().execute(sql`
      INSERT INTO embedding_model_health (tag, consecutive_failures, backoff_until)
      VALUES (${tag}, 3, now() + interval '10 minutes')`)
    const state = async () =>
      (
        await db().execute<{ attempts: number; parked: boolean; due: boolean }>(sql`
          SELECT embed_attempts AS attempts, embed_next_at = 'infinity' AS parked, embed_next_at <= now() AS due
          FROM chunks ORDER BY ordinal`)
      ).rows
    // `config_changed_at` (auto-pull's failure count, §8.2) moves only with a request-relevant change
    await db().execute(sql`UPDATE embedding_providers SET config_changed_at = '2026-01-01' WHERE id = 'lm'`)
    const changedAt = async () =>
      (
        await db().execute<{ t: string }>(
          sql`SELECT config_changed_at::text AS t FROM embedding_providers WHERE id = 'lm'`,
        )
      ).rows[0]?.t
    await svc.patchProvider(ctx, 'lm', { label: 'LM Studio' })
    expect((await state()).map((r) => r.attempts)).toEqual([8, 2])
    expect(await changedAt()).toMatch(/^2026-01-01/)
    await svc.patchProvider(ctx, 'lm', { config: { send_encoding_format: false } })
    expect(await changedAt()).not.toMatch(/^2026-01-01/)
    expect(await state()).toEqual([
      { attempts: 0, parked: false, due: true },
      { attempts: 0, parked: false, due: true },
    ])
    const [h] = (
      await db().execute<{ backoff: string | null }>(
        sql`SELECT backoff_until::text AS backoff FROM embedding_model_health WHERE tag = ${tag}`,
      )
    ).rows
    expect(h?.backoff).toBeNull()
    expect(invalidated()).toBe(1)
    expect(jobs.enqueued).toContainEqual({ name: 'embed-pending' })
  })

  it('a provider with a model in use cannot be disabled or deleted; an unused one goes with its models', async () => {
    const { svc, ctx } = await setup()
    await svc.createProvider(ctx, lmProvider)
    const { model } = await svc.createModel(ctx, { provider: 'lm', model: 'nomic-embed' })
    const p = await createProject(db(), { slug: 'acme', embeddingModel: LOCAL_TAG, settings: {} })
    await db().execute(sql`UPDATE projects SET embedding_target = ${model.tag} WHERE id = ${p.id}`)
    const off = await errorOf(svc.patchProvider(ctx, 'lm', { enabled: false }))
    expect(off).toMatchObject({
      code: 'model_in_use',
      details: { projects: [{ slug: 'acme', role: 'target', tag: model.tag }] },
    })
    expect((await errorOf(svc.deleteProvider(ctx, 'lm'))).code).toBe('model_in_use')
    await db().execute(sql`UPDATE projects SET embedding_target = NULL`)
    await svc.deleteProvider(ctx, 'lm')
    expect((await db().execute(sql`SELECT 1 FROM embedding_models WHERE provider_id = 'lm'`)).rows).toEqual(
      [],
    )
    expect(await svc.provider('lm')).toBeNull()
  })
})

describe('Test connection', () => {
  it('lists models and embeds; an unsaved URL never gets the stored key', async () => {
    const { svc, ctx, calls } = await setup({ key: KEY })
    await svc.createProvider(ctx, { ...lmProvider, secret: SECRET })
    const ok = await svc.testProvider(ctx, 'lm', { model: 'nomic-embed' })
    expect(ok).toMatchObject({ ok: true, dims: 768, models: ['nomic-embed', 'bge'], error: null })
    expect(calls.every((c) => c.headers.authorization === `Bearer ${SECRET}`)).toBe(true)
    const unsaved = { config: { base_url: 'http://evil:1234/v1' } }
    expect((await errorOf(svc.testProvider(ctx, 'lm', unsaved))).code).toBe('secret_rebind_required')
    const before = calls.length
    const keyless = await svc.testProvider(ctx, 'lm', { ...unsaved, secret: null, model: 'nomic-embed' })
    expect(keyless.ok).toBe(true)
    expect(calls.slice(before).every((c) => c.headers.authorization === undefined)).toBe(true)
    const audit = await auditRows('embedding.provider.test')
    expect(audit.map((a) => a.data)).toEqual([
      expect.objectContaining({ provider: 'lm', stored_secret: true, unsaved: false }),
      expect.objectContaining({ host: 'evil:1234', stored_secret: false, unsaved: true }),
    ])
    const status = await db().execute<{ reachable: boolean }>(
      sql`SELECT reachable FROM embedding_provider_status WHERE provider_id = 'lm'`,
    )
    expect(status.rows).toEqual([{ reachable: true }])
  })

  it('a server that refuses encoding_format: the retry without it succeeds and says to turn it off', async () => {
    const server = stubServer({ m: 8 }, { refuseEncodingFormat: true })
    const { svc, ctx } = await setup({ fetch: server.fetch })
    await svc.createProvider(ctx, lmProvider)
    const r = await svc.testProvider(ctx, 'lm', { model: 'm' })
    expect(r.ok).toBe(false)
    expect(r.error?.message).toContain('Send encoding_format')
    expect(
      server.calls
        .filter((c) => c.url.endsWith('/embeddings'))
        .map((c) => 'encoding_format' in (c.body ?? {})),
    ).toEqual([true, false])
  })
})

describe('models', () => {
  it('detects dims, refuses a second tag, a tag with data, a wrong width; ensures the HNSW index', async () => {
    const { svc, ctx, registry } = await setup()
    await svc.createProvider(ctx, lmProvider)
    const created = await svc.createModel(ctx, { provider: 'lm', model: 'nomic-embed', label: 'Nomic' })
    expect(created.model).toMatchObject({
      tag: 'lm:nomic-embed/768',
      dims: 768,
      origin: 'admin',
      family: null,
    })
    expect(created.test.latency_ms).toBeGreaterThanOrEqual(0)
    expect(registry.list().map((p) => p.tag)).toContain('lm:nomic-embed/768')
    const idx = await db().execute(
      sql`SELECT 1 FROM pg_class WHERE relname = 'chunks_hnsw_' || left(md5('lm:nomic-embed/768'), 12)`,
    )
    expect(idx.rows).toHaveLength(1)
    expect((await errorOf(svc.createModel(ctx, { provider: 'lm', model: 'nomic-embed' }))).code).toBe(
      'already_exists',
    )
    // given dims that the model does not return
    const wrong = await errorOf(
      svc.createModel(ctx, { provider: 'lm', model: 'nomic-embed', variant: 'v2', dims: 512 }),
    )
    expect(wrong).toMatchObject({ code: 'test_failed', details: { kind: 'dims_mismatch', dims: 768 } })
    // leftover chunks of a deleted model's tag
    const p = await createProject(db())
    const item = await createItem(db(), { projectId: p.id })
    await db().execute(sql`
      INSERT INTO chunks (item_id, project_id, space, ordinal, item_revision, text, model, dims)
      VALUES (${item.id}, ${p.id}, 'memories', 0, 1, 'a', 'lm:bge/8', 8)`)
    expect((await errorOf(svc.createModel(ctx, { provider: 'lm', model: 'bge' }))).code).toBe('tag_has_data')
    expect((await svc.createModel(ctx, { provider: 'lm', model: 'bge', variant: 'v2' })).model.tag).toBe(
      'lm:bge@v2/8',
    )
  })

  it('a catalog model with another width sends dimensions; a width over 2000 needs dims', async () => {
    const server = stubServer({ big: 3072 })
    const { svc, ctx } = await setup({ fetch: server.fetch })
    await svc.createProvider(ctx, lmProvider)
    const big = await errorOf(svc.createModel(ctx, { provider: 'lm', model: 'big' }))
    expect(big).toMatchObject({ code: 'test_failed', details: { kind: 'dims_mismatch', dims: 3072 } })
    const ok = await svc.createModel(ctx, {
      provider: 'lm',
      model: 'big',
      dims: 1024,
      options: { send_dimensions: true },
    })
    expect(ok.model).toMatchObject({ tag: 'lm:big/1024', options: { send_dimensions: true } })
    expect(server.calls.at(-1)?.body).toMatchObject({ dimensions: 1024 })
    expect((await errorOf(svc.createModel(ctx, { provider: 'lm', catalog_key: 'ollama/bge-m3' }))).code).toBe(
      'invalid_input',
    )
  })

  it('a model in use, a default, an env model and the built-in model cannot be disabled or deleted', async () => {
    const { svc, ctx } = await setup({
      env: { SPOOR_OLLAMA_URL: 'http://ollama:11434', SPOOR_OLLAMA_EMBED_MODEL: 'embeddinggemma' },
    })
    await svc.createProvider(ctx, lmProvider)
    const a = (await svc.createModel(ctx, { provider: 'lm', model: 'nomic-embed' })).model
    const b = (await svc.createModel(ctx, { provider: 'lm', model: 'bge' })).model
    await svc.setProviderDefault(ctx, 'lm', { model: a.tag })
    expect((await errorOf(svc.patchModel(ctx, a.id, { enabled: false }))).code).toBe('default_model')
    await createProject(db(), { slug: 'pinned', settings: { embedding: { provider: 'lm', model: b.tag } } })
    const inUse = await errorOf(svc.deleteModel(ctx, b.id))
    expect(inUse).toMatchObject({
      code: 'model_in_use',
      details: { projects: [{ slug: 'pinned', role: 'pinned' }] },
    })
    const envRow = (
      await db().execute<{ id: string }>(
        sql`SELECT id::text AS id FROM embedding_models WHERE provider_id = 'ollama'`,
      )
    ).rows[0] as { id: string }
    expect(await errorOf(svc.patchModel(ctx, envRow.id, { enabled: false }))).toMatchObject({
      code: 'env_locked',
      details: { locked_by: 'SPOOR_OLLAMA_EMBED_MODEL' },
    })
    const local = (
      await db().execute<{ id: string }>(
        sql`SELECT id::text AS id FROM embedding_models WHERE tag = ${LOCAL_TAG}`,
      )
    ).rows[0] as { id: string }
    expect((await errorOf(svc.patchModel(ctx, local.id, { enabled: false }))).code).toBe('builtin')
    // a label change is always fine
    expect((await svc.patchModel(ctx, b.id, { label: 'BGE' })).model.label).toBe('BGE')
  })

  it('a disable racing a project PATCH onto the model: exactly one succeeds', async () => {
    const { svc, ctx, ports } = await setup()
    await svc.createProvider(ctx, lmProvider)
    const m = (await svc.createModel(ctx, { provider: 'lm', model: 'nomic-embed' })).model
    await createProject(db(), { slug: 'acme', settings: {} })
    const { app } = testApp({ ports })
    const ia = await loginAs(app, 'root@example.com', DEFAULT_PASSWORD)
    const [disable, patch] = await Promise.allSettled([
      svc.patchModel(ctx, m.id, { enabled: false }),
      ia.patch('/api/v1/projects/acme', { settings: { embedding: { model: m.tag } } }),
    ])
    const patched = patch.status === 'fulfilled' && patch.value.status === 200
    const disabled = disable.status === 'fulfilled'
    expect([patched, disabled].filter(Boolean)).toHaveLength(1)
    const [row] = (
      await db().execute<{ enabled: boolean; target: string | null }>(sql`
        SELECT m.enabled, p.embedding_target AS target
        FROM embedding_models m, projects p WHERE m.tag = ${m.tag} AND p.slug = 'acme'`)
    ).rows
    expect(row).toEqual(patched ? { enabled: true, target: m.tag } : { enabled: false, target: null })
  })
})

describe('defaults', () => {
  it('provider default: dry_run lists followers; the change retargets them and nobody else', async () => {
    const { svc, ctx, jobs } = await setup()
    await svc.createProvider(ctx, lmProvider)
    const a = (await svc.createModel(ctx, { provider: 'lm', model: 'nomic-embed' })).model
    const b = (await svc.createModel(ctx, { provider: 'lm', model: 'bge' })).model
    await svc.setProviderDefault(ctx, 'lm', { model: a.tag })
    await createProject(db(), {
      slug: 'follower',
      embeddingModel: a.tag,
      settings: { embedding: { provider: 'lm' } },
    })
    await createProject(db(), {
      slug: 'pinned',
      embeddingModel: a.tag,
      settings: { embedding: { provider: 'lm', model: a.tag } },
    })
    await createProject(db(), { slug: 'on-local', settings: {} })
    const dry = await svc.setProviderDefault(ctx, 'lm', { model: b.tag, dry_run: true })
    expect(dry.retargeted.map((p) => p.slug)).toEqual(['follower'])
    expect((await svc.provider('lm'))?.default_model_id).toBe(a.id)
    const done = await svc.setProviderDefault(ctx, 'lm', { model: b.tag })
    expect(done.retargeted.map((p) => p.slug)).toEqual(['follower'])
    expect(jobs.enqueued).toContainEqual({ name: 'reembed' })
    const targets = await db().execute<{ slug: string; t: string | null }>(
      sql`SELECT slug, embedding_target AS t FROM projects ORDER BY slug COLLATE "C"`,
    )
    expect(targets.rows).toEqual([
      { slug: 'follower', t: b.tag },
      { slug: 'on-local', t: null },
      { slug: 'pinned', t: null },
    ])
    // back to the old default: the follower's target is dropped again
    await svc.setProviderDefault(ctx, 'lm', { model: a.tag })
    const back = await db().execute<{ t: string | null }>(
      sql`SELECT embedding_target AS t FROM projects WHERE slug = 'follower'`,
    )
    expect(back.rows).toEqual([{ t: null }])
    expect((await errorOf(svc.setProviderDefault(ctx, 'lm', { model: LOCAL_TAG }))).code).toBe(
      'invalid_input',
    )
  })

  it('instance default: new projects get it (pinned when it is not its provider default); env locks it', async () => {
    const { svc, ctx, ports } = await setup()
    await svc.createProvider(ctx, lmProvider)
    const a = (await svc.createModel(ctx, { provider: 'lm', model: 'nomic-embed' })).model
    const b = (await svc.createModel(ctx, { provider: 'lm', model: 'bge' })).model
    await svc.setProviderDefault(ctx, 'lm', { model: a.tag })
    await svc.setInstanceDefault(ctx, { model: b.tag })
    expect(ports.embeddings.defaultProvider.tag).toBe(b.tag)
    expect((await errorOf(svc.patchModel(ctx, b.id, { enabled: false }))).code).toBe('default_model')
    const { app } = testApp({ ports })
    const ia = await loginAs(app, 'root@example.com', DEFAULT_PASSWORD)
    const res = await ia.post('/api/v1/projects', { slug: 'fresh', name: 'Fresh' })
    expect(res.status).toBe(201)
    expect((await json<{ embedding: { model: string } }>(res)).embedding.model).toBe(b.tag)
    const [stored] = (
      await db().execute<{ settings: unknown }>(sql`SELECT settings FROM projects WHERE slug = 'fresh'`)
    ).rows
    expect(stored?.settings).toEqual({ embedding: { provider: 'lm', model: b.tag } })
    await svc.setInstanceDefault(ctx, { model: a.tag })
    await ia.post('/api/v1/projects', { slug: 'fresh2', name: 'Fresh 2' })
    const [unpinned] = (
      await db().execute<{ settings: unknown }>(sql`SELECT settings FROM projects WHERE slug = 'fresh2'`)
    ).rows
    expect(unpinned?.settings).toEqual({ embedding: { provider: 'lm' } })
    expect((await auditRows('embedding.default')).map((r) => r.data)).toEqual([
      { old: null, new: b.tag },
      { old: b.tag, new: a.tag },
    ])
    expect((await errorOf(svc.setInstanceDefault(ctx, { model: 'lm:gone/8' }))).code).toBe('invalid_input')

    const locked = await setup({ env: { SPOOR_EMBEDDING_DEFAULT: 'local' } })
    expect((await errorOf(locked.svc.setInstanceDefault(locked.ctx, { model: LOCAL_TAG }))).code).toBe(
      'env_locked',
    )
  })
})

describe('rekey', () => {
  it('re-encrypts the rows on the previous key by compare-and-swap; without a key it is 409', async () => {
    const old = await setup({ key: KEY })
    await old.svc.createProvider(old.ctx, { ...lmProvider, secret: SECRET })
    const before = (
      await db().execute<{ s: string }>(sql`SELECT secret_enc AS s FROM embedding_providers WHERE id = 'lm'`)
    ).rows[0]?.s as string
    const NEW = randomBytes(32).toString('base64')
    const rotated = await setup({ key: NEW, previous: KEY })
    const r = await rotated.svc.rekey(rotated.ctx)
    expect(r).toEqual({ rekeyed: 1 })
    const after = (
      await db().execute<{ s: string }>(sql`SELECT secret_enc AS s FROM embedding_providers WHERE id = 'lm'`)
    ).rows[0]?.s as string
    expect(kidOf(after)).toBe(createSecrets({ current: NEW }).keyId())
    expect(kidOf(after)).not.toBe(kidOf(before))
    expect(await rotated.svc.rekey(rotated.ctx)).toEqual({ rekeyed: 0 })
    expect((await auditRows('embedding.secrets_rekeyed')).map((a) => a.data)).toEqual([
      { count: 1 },
      { count: 0 },
    ])
    // the new key alone opens it
    const fresh = await setup({ key: NEW })
    await fresh.svc.createModel(fresh.ctx, { provider: 'lm', model: 'nomic-embed' })
    expect(fresh.registry.byTag('lm:nomic-embed/768')).not.toBeInstanceOf(UnusableModel)
    const none = await setup()
    expect((await errorOf(none.svc.rekey(none.ctx))).code).toBe('secrets_key_missing')
  })
})
