/**
 * The Ollama manager against a fake Ollama HTTP server (node `http`) and the real test database
 * (embedding-providers.md section 8, ADR-0070): the probe, pulls with per-layer progress, stream errors and
 * stalls, auto-pull limits, stale-row requeue, digest changes and "Accept new weights", the periodic probe of an
 * Ollama that comes up late, pull retention in cleanup.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { sql } from 'drizzle-orm'
import { pino } from 'pino'
import { afterEach, describe, expect, it } from 'vitest'
import { testDb } from '../../../test/db.js'
import { createAdmin } from '../../../test/factories.js'
import { testConfig } from '../../../test/http.js'
import { MemoryJobsPort, stubPorts } from '../../../test/ports.js'
import { createSecrets } from '../../lib/secrets.js'
import type { UserContext } from '../auth/index.js'
import { runCleanup } from '../jobs/cleanup.js'
import type { JobContext } from '../jobs/types.js'
import { EmbeddingConfigService } from './config-service.js'
import { EmbeddingHealth } from './health.js'
import { OllamaManager, type PullJobContext } from './ollama-manager.js'
import { DynamicEmbeddingRegistry } from './providers/registry.js'
import { seedEmbeddingConfig } from './providers/seed.js'

const db = () => testDb()
const silent = pino({ level: 'silent' })
const MODEL = 'embeddinggemma'
const TAG = `ollama:${MODEL}/768`
const D1 = 'a1'.repeat(32)
const D2 = 'b2'.repeat(32)

type PullScript = (res: ServerResponse) => unknown

/** A fake Ollama: tags, ps, version, show, embed and a scripted pull stream. */
async function fakeOllama() {
  const state = {
    down: false,
    tags: [] as { name: string; digest: string; size: number }[],
    pull: null as PullScript | null,
    calls: [] as string[],
  }
  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    if (state.down) {
      req.socket.destroy()
      return
    }
    let raw = ''
    for await (const c of req) raw += c
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
    state.calls.push(`${req.method} ${req.url}`)
    switch (req.url) {
      case '/api/version':
        return send(res, 200, { version: '0.12.3' })
      case '/api/tags':
        return send(res, 200, {
          models: state.tags.map((t) => ({
            name: t.name,
            model: t.name,
            size: t.size,
            digest: t.digest,
            details: { family: 'gemma3', quantization_level: 'BF16' },
          })),
        })
      case '/api/ps':
        return send(res, 200, {
          models: [{ name: 'embeddinggemma:latest', size_vram: 1000, expires_at: '2026-11-30T12:00:00Z' }],
        })
      case '/api/show':
        return send(res, 200, {
          capabilities: ['embedding'],
          model_info: { 'general.architecture': 'gemma3', 'gemma3.embedding_length': 768 },
        })
      case '/api/embed': {
        const present = state.tags.some((t) => t.name === body.model || t.name === `${body.model}:latest`)
        if (!present)
          return send(res, 404, { error: `model "${body.model}" not found, try pulling it first` })
        const input = body.input as string[]
        return send(res, 200, {
          embeddings: input.map(() => Array.from({ length: 768 }, (_, i) => (i % 7) + 1)),
        })
      }
      case '/api/pull':
        res.writeHead(200, { 'content-type': 'application/x-ndjson' })
        await (state.pull ?? ((r: ServerResponse) => r.end('{"status":"success"}\n')))(res)
        return
      default:
        return send(res, 404, { error: 'no route' })
    }
  }
  const server: Server = createServer((req, res) => {
    handler(req, res).catch(() => res.destroy())
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  servers.push(server)
  return { state, url }
}

const servers: Server[] = []
afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections()
    await new Promise((r) => s.close(r))
  }
})

const line = (res: ServerResponse, v: unknown) => res.write(`${JSON.stringify(v)}\n`)
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function setup(opts: { env?: Record<string, string>; holder?: string; url?: string } = {}) {
  const ollama = opts.url ? null : await fakeOllama()
  const url = opts.url ?? (ollama as { url: string }).url
  const env = { SPOOR_OLLAMA_URL: url, SPOOR_OLLAMA_EMBED_MODEL: MODEL, ...opts.env }
  const config = testConfig(env)
  const secrets = createSecrets({})
  const registry = new DynamicEmbeddingRegistry({ db: db(), config, secrets, logger: silent, rawEnv: env })
  await seedEmbeddingConfig(db(), registry.env, silent)
  await registry.reload()
  const jobs = new MemoryJobsPort()
  const health = new EmbeddingHealth(db())
  const manager = (holder = opts.holder ?? 'it:a') =>
    new OllamaManager({
      db: db(),
      logger: silent,
      registry,
      secrets,
      health,
      jobs,
      holder,
      timings: { pullIdleMs: 400, progressEveryMs: 0, probeMs: 2_000 },
    })
  return { fake: ollama?.state, url, registry, jobs, health, mgr: manager(), manager }
}

function jobCtx(): PullJobContext & { marked: () => number; abort: () => void } {
  const ac = new AbortController()
  let marked = 0
  return {
    signal: ac.signal,
    deadline: Number.POSITIVE_INFINITY,
    renewLease: async () => {},
    markWork: async () => {
      marked++
    },
    marked: () => marked,
    abort: () => ac.abort(new Error('shutdown')),
  }
}

const pulls = async () =>
  (
    await db().execute<{
      id: string
      model: string
      reason: string
      status: string
      status_text: string | null
      total: string | null
      completed: string | null
      error: string | null
      holder: string | null
    }>(sql`SELECT * FROM ollama_pulls ORDER BY created_at, id`)
  ).rows

const healthOf = async (tag: string) =>
  (
    await db().execute<{
      last_error_kind: string | null
      last_error: string | null
      backoff_until: Date | null
    }>(sql`SELECT last_error_kind, last_error, backoff_until FROM embedding_model_health WHERE tag = ${tag}`)
  ).rows[0]

const digestOf = async (tag: string) =>
  (
    await db().execute<{ d: string | null }>(
      sql`SELECT ollama_digest AS d FROM embedding_models WHERE tag = ${tag}`,
    )
  ).rows[0]?.d

describe('probe', () => {
  it('parses version, tags and ps into the status row; a first sighting stores the digest', async () => {
    const { fake, mgr, registry } = await setup()
    fake?.tags.push({ name: 'embeddinggemma:latest', digest: D1, size: 621_000_000 })
    const r = await mgr.probe('ollama')
    expect(r).toMatchObject({ reachable: true, version: '0.12.3', missing: [], changed: [] })
    const status = (
      await db().execute<{ reachable: boolean; version: string; models: unknown[]; loaded: unknown[] }>(
        sql`SELECT reachable, version, models, loaded FROM embedding_provider_status WHERE provider_id = 'ollama'`,
      )
    ).rows[0]
    expect(status).toMatchObject({ reachable: true, version: '0.12.3' })
    expect(status?.models).toEqual([
      {
        name: 'embeddinggemma:latest',
        size: 621_000_000,
        digest: D1,
        family: 'gemma3',
        quantization: 'BF16',
      },
    ])
    expect(status?.loaded).toEqual([
      {
        name: 'embeddinggemma:latest',
        size_vram: 1000,
        expires_at: '2026-11-30T12:00:00Z',
        context_length: null,
      },
    ])
    expect(await digestOf(TAG)).toBe(D1)
    expect(fake?.calls).toContain('POST /api/show')
    expect(registry.stateOf(TAG)).toBeNull()
  })

  it('an unreachable Ollama is recorded with the reason and keeps the last model list', async () => {
    const { fake, mgr } = await setup()
    fake?.tags.push({ name: 'embeddinggemma:latest', digest: D1, size: 1 })
    await mgr.probe('ollama')
    if (fake) fake.down = true
    const r = await mgr.probe('ollama')
    expect(r).toMatchObject({ reachable: false, reachabilityChanged: true })
    expect(r.error).toMatch(/^unreachable: /)
    const status = (
      await db().execute<{ reachable: boolean; error: string; models: unknown[] }>(
        sql`SELECT reachable, error, models FROM embedding_provider_status`,
      )
    ).rows[0]
    expect(status?.reachable).toBe(false)
    expect(status?.error).not.toContain('127.0.0.1')
    expect(status?.models).toHaveLength(1)
  })

  it('a /api/show width other than the model dims is a dims_mismatch health error', async () => {
    const { fake, mgr } = await setup({ env: { SPOOR_OLLAMA_EMBED_DIMS: '512' } })
    fake?.tags.push({ name: 'embeddinggemma:latest', digest: D1, size: 1 })
    await mgr.probe('ollama')
    expect(await healthOf('ollama:embeddinggemma/512')).toMatchObject({ last_error_kind: 'dims_mismatch' })
  })
})

describe('pulls', () => {
  it('the startup probe queues a pull of a missing model; the model is pulling until it is there', async () => {
    const { mgr, registry, jobs } = await setup()
    await mgr.startupProbe()
    expect((await pulls()).map((p) => [p.model, p.reason, p.status])).toEqual([[MODEL, 'startup', 'queued']])
    expect(jobs.enqueued.map((j) => j.name)).toContain('ollama-pull')
    expect(registry.stateOf(TAG)).toMatchObject({ kind: 'pulling' })
    expect(registry.byTag(TAG)).toMatchObject({ state: 'pulling' })
    // a second request for the same model returns the open row
    const again = await mgr.queuePull('ollama', MODEL, 'manual')
    expect(again.created).toBe(false)
    expect(await pulls()).toHaveLength(1)
  })

  it('streams per-layer progress into summed totals; success clears the backoff and resumes', async () => {
    const { fake, mgr, registry, jobs } = await setup()
    await mgr.startupProbe()
    await db().execute(sql`
      INSERT INTO embedding_model_health (tag, last_error_at, last_error_kind, consecutive_failures, backoff_until)
      VALUES (${TAG}, now(), 'not_found', 3, now() + interval '1 hour')`)
    const seen: { total: string | null; completed: string | null }[] = []
    if (fake) {
      fake.pull = async (res) => {
        line(res, { status: 'pulling manifest' })
        line(res, { status: 'pulling aaa', digest: 'sha256:aaa', total: 1000, completed: 0 })
        line(res, { status: 'pulling bbb', digest: 'sha256:bbb', total: 500, completed: 0 })
        line(res, { status: 'pulling aaa', digest: 'sha256:aaa', total: 1000, completed: 600 })
        await wait(50)
        seen.push(...(await pulls()).map((p) => ({ total: p.total, completed: p.completed })))
        line(res, { status: 'pulling bbb', digest: 'sha256:bbb', total: 500, completed: 500 })
        line(res, { status: 'verifying sha256 digest' })
        fake.tags.push({ name: 'embeddinggemma:latest', digest: D1, size: 1500 })
        res.end('{"status":"success"}\n')
      }
    }
    const ctx = jobCtx()
    expect(await mgr.runPulls(ctx)).toMatchObject({ pulled: 1, failed: 0 })
    expect(ctx.marked()).toBe(1)
    expect(seen).toEqual([{ total: '1500', completed: '600' }])
    const [p] = await pulls()
    expect(p).toMatchObject({ status: 'done', total: '1500', completed: '1500', holder: 'it:a' })
    expect((await healthOf(TAG))?.backoff_until).toBeNull()
    expect(await digestOf(TAG)).toBe(D1)
    expect(registry.stateOf(TAG)).toBeNull()
    expect(registry.byTag(TAG)?.constructor.name).toBe('OllamaProvider')
    expect(jobs.enqueued.map((j) => j.name)).toContain('embed-pending')
    // the test embed of the model that waited for its pull ran
    expect(fake?.calls).toContain('POST /api/embed')
  })

  it('a stream error fails the pull with the sanitised message and a not_found health error', async () => {
    const { fake, mgr, registry } = await setup()
    await mgr.startupProbe()
    if (fake) fake.pull = (res) => res.end(`{"error":"pull model manifest: file does not exist at ${'x'}"}\n`)
    expect(await mgr.runPulls(jobCtx())).toMatchObject({ failed: 1 })
    const [p] = await pulls()
    expect(p).toMatchObject({ status: 'failed' })
    expect(p?.error).toContain('pull model manifest: file does not exist')
    expect(await healthOf(TAG)).toMatchObject({ last_error_kind: 'not_found' })
    expect((await healthOf(TAG))?.last_error).toMatch(/^not_found: pull failed: /)
    // no open pull: the model is no longer `pulling` (it fails with not_found and backs off instead)
    expect(registry.stateOf(TAG)).toBeNull()
  })

  it('a stalled stream fails after the idle timeout', async () => {
    const { fake, mgr } = await setup()
    await mgr.startupProbe()
    if (fake) fake.pull = (res) => void line(res, { status: 'pulling manifest' }) // and then nothing
    expect(await mgr.runPulls(jobCtx())).toMatchObject({ failed: 1 })
    expect((await pulls())[0]).toMatchObject({ status: 'failed', error: 'timeout: no progress for 0 s' })
  })

  it('a stream that ends without success fails', async () => {
    const { fake, mgr } = await setup()
    await mgr.startupProbe()
    if (fake) fake.pull = (res) => res.end('{"status":"pulling manifest"}\n')
    await mgr.runPulls(jobCtx())
    expect((await pulls())[0]?.error).toContain('ended without success')
  })

  it('a shutdown leaves the row running; a second process does not requeue a live pull, a stale one it does', async () => {
    const { fake, mgr, manager } = await setup()
    await mgr.startupProbe()
    const ctx = jobCtx()
    if (fake) {
      fake.pull = async (res) => {
        line(res, { status: 'pulling manifest' })
        await wait(30)
        ctx.abort()
      }
    }
    expect(await mgr.runPulls(ctx).catch((e: Error) => e.message)).toBe('shutdown')
    expect((await pulls())[0]).toMatchObject({ status: 'running', holder: 'it:a' })
    // another replica starting and running the job meanwhile: the heartbeat is fresh
    const other = manager('it:b')
    await other.startupProbe()
    expect(await other.runPulls(jobCtx())).toMatchObject({ requeued: 0, pulled: 0 })
    expect((await pulls())[0]).toMatchObject({ status: 'running', holder: 'it:a' })
    // two minutes without a heartbeat: queued again and pulled by whoever runs the job
    await db().execute(sql`UPDATE ollama_pulls SET progress_at = now() - interval '3 minutes'`)
    if (fake) fake.pull = (res) => res.end('{"status":"success"}\n')
    expect(await other.runPulls(jobCtx())).toMatchObject({ requeued: 1, pulled: 1 })
    expect((await pulls())[0]).toMatchObject({ status: 'done', holder: 'it:b' })
  })

  it('only a configured model can be pulled', async () => {
    const { mgr } = await setup()
    await expect(mgr.queuePull('ollama', 'llama3', 'manual')).rejects.toMatchObject({ code: 'invalid_input' })
    await expect(mgr.queuePull('local', MODEL, 'manual')).rejects.toMatchObject({ code: 'not_found' })
  })

  it('a manual pull is audited', async () => {
    const { mgr } = await setup()
    const admin = await createAdmin(db(), { email: 'root@example.com' })
    const ctx = {
      user: { id: admin.id, email: admin.email, name: admin.name, isAdmin: true, sharedEditor: false },
      project: null,
      role: null,
      via: 'cookie',
    } as UserContext
    const out = await mgr.requestPull(ctx, 'ollama', MODEL)
    expect(out.pull).toMatchObject({ reason: 'manual', status: 'queued' })
    const audit = await db().execute<{ data: unknown }>(
      sql`SELECT data FROM audit_log WHERE action = 'embedding.pull'`,
    )
    expect(audit.rows).toEqual([{ data: { provider: 'ollama', model: MODEL } }])
  })
})

describe('auto-pull limits', () => {
  it('a not_found during embed queues a pull once per hour (read from the table)', async () => {
    const { mgr } = await setup()
    expect(await mgr.autoPull('ollama', MODEL, 'not_found')).toBe(true)
    await db().execute(sql`UPDATE ollama_pulls SET status = 'failed', finished_at = now()`)
    expect(await mgr.autoPull('ollama', MODEL, 'not_found')).toBe(false)
    // a manual pull is not limited
    expect((await mgr.queuePull('ollama', MODEL, 'manual')).created).toBe(true)
    await db().execute(sql`UPDATE ollama_pulls SET created_at = now() - interval '2 hours', status = 'done'`)
    expect(await mgr.autoPull('ollama', MODEL, 'not_found')).toBe(true)
  })

  it('3 failed auto pulls in a row stop auto-pull until a manual pull or a config change', async () => {
    const { mgr } = await setup()
    await db().execute(sql`UPDATE embedding_providers SET config_changed_at = now() - interval '1 day'`)
    await db().execute(sql`UPDATE embedding_models SET created_at = now() - interval '1 day'`)
    for (const h of [4, 3, 2]) {
      await db().execute(sql`
        INSERT INTO ollama_pulls (provider_id, model, reason, status, error, created_at, finished_at)
        VALUES ('ollama', ${MODEL}, 'probe', 'failed', ${`not_found: failure ${h}`},
                now() - make_interval(hours => ${h}), now() - make_interval(hours => ${h}))`)
    }
    expect(await mgr.autoPullLimits('ollama', MODEL)).toEqual({
      recent: false,
      stopped: true,
      lastError: 'not_found: failure 2',
    })
    expect(await mgr.autoPullStopped('ollama')).toEqual([MODEL])
    expect(await mgr.autoPull('ollama', MODEL, 'probe')).toBe(false)
    // a label or default edit (only `updated_at`) is not a request-relevant change: still stopped
    await db().execute(sql`UPDATE embedding_providers SET updated_at = now()`)
    await db().execute(sql`UPDATE embedding_models SET updated_at = now()`)
    expect((await mgr.autoPullLimits('ollama', MODEL)).stopped).toBe(true)
    // a request-relevant change (`config_changed_at`) resets the count
    await db().execute(sql`UPDATE embedding_providers SET config_changed_at = now()`)
    expect((await mgr.autoPullLimits('ollama', MODEL)).stopped).toBe(false)
    await db().execute(sql`UPDATE embedding_providers SET config_changed_at = now() - interval '1 day'`)
    expect((await mgr.autoPullLimits('ollama', MODEL)).stopped).toBe(true)
    // a manual "Pull again" (finished) resets the count
    await db().execute(sql`
      INSERT INTO ollama_pulls (provider_id, model, reason, status, created_at, finished_at)
      VALUES ('ollama', ${MODEL}, 'manual', 'failed', now() - interval '90 minutes', now() - interval '90 minutes')`)
    expect(await mgr.autoPullStopped('ollama')).toEqual([])
    expect(await mgr.autoPull('ollama', MODEL, 'probe')).toBe(true)
  })

  it('no auto pull when the provider has auto_pull off', async () => {
    const { mgr } = await setup({ env: { SPOOR_OLLAMA_AUTO_PULL: 'false' } })
    await mgr.startupProbe()
    expect(await pulls()).toEqual([])
    expect(await mgr.autoPull('ollama', MODEL, 'not_found')).toBe(false)
  })
})

describe('digests (section 8.3)', () => {
  it('a digest change found by the probe sets model_changed and stops embedding; accept resumes', async () => {
    const { fake, mgr, registry } = await setup()
    fake?.tags.push({ name: 'embeddinggemma:latest', digest: D1, size: 1 })
    await mgr.probe('ollama')
    expect(await digestOf(TAG)).toBe(D1)
    // the Ollama container was recreated and fetched new weights under the same name
    if (fake) fake.tags[0] = { name: 'embeddinggemma:latest', digest: D2, size: 1 }
    const r = await mgr.probe('ollama')
    expect(r.changed).toEqual([TAG])
    expect(registry.stateOf(TAG)).toMatchObject({ kind: 'model_changed' })
    expect(await healthOf(TAG)).toMatchObject({ last_error_kind: 'model_changed' })
    const before = fake?.calls.filter((c) => c === 'POST /api/embed').length
    await expect(registry.byTag(TAG)?.embedPassages(['x'])).rejects.toMatchObject({ kind: 'model_changed' })
    expect(fake?.calls.filter((c) => c === 'POST /api/embed').length).toBe(before) // no request was sent

    // another process sees the state after its generation check
    const other = new DynamicEmbeddingRegistry({
      db: db(),
      config: testConfig({ SPOOR_OLLAMA_URL: 'http://x', SPOOR_OLLAMA_EMBED_MODEL: MODEL }),
      secrets: createSecrets({}),
      logger: silent,
      rawEnv: { SPOOR_OLLAMA_URL: 'http://x', SPOOR_OLLAMA_EMBED_MODEL: MODEL },
    })
    await other.reload()
    expect(other.stateOf(TAG)).toMatchObject({ kind: 'model_changed' })

    const { id: modelId } = (
      await db().execute<{ id: string }>(sql`SELECT id::text AS id FROM embedding_models WHERE tag = ${TAG}`)
    ).rows[0] as { id: string }
    expect(await mgr.acceptDigest(null, modelId)).toEqual({ tag: TAG, digest: D2 })
    expect(await digestOf(TAG)).toBe(D2)
    expect(registry.stateOf(TAG)).toBeNull()
    await registry.byTag(TAG)?.embedPassages(['x'])
    const audit = await db().execute<{ data: Record<string, unknown> }>(
      sql`SELECT data FROM audit_log WHERE action = 'embedding.model.accept_digest'`,
    )
    expect(audit.rows[0]?.data).toMatchObject({ tag: TAG, old_digest: D1, new_digest: D2 })
    // nothing left to accept
    await expect(mgr.acceptDigest(null, modelId)).rejects.toMatchObject({ code: 'invalid_input' })
  })
})

describe('model_changed while unreachable', () => {
  it('an unreachable probe does not lift model_changed; only accept does', async () => {
    const { fake, mgr, registry } = await setup()
    fake?.tags.push({ name: 'embeddinggemma:latest', digest: D1, size: 1 })
    await mgr.probe('ollama')
    if (fake) fake.tags[0] = { name: 'embeddinggemma:latest', digest: D2, size: 1 }
    await mgr.probe('ollama')
    expect(registry.stateOf(TAG)).toMatchObject({ kind: 'model_changed' })
    // the Ollama container restarts: the next probe gets no answer
    if (fake) fake.down = true
    expect(await mgr.probe('ollama')).toMatchObject({ reachable: false })
    expect(registry.stateOf(TAG)).toMatchObject({ kind: 'model_changed' })
    await expect(registry.byTag(TAG)?.embedPassages(['x'])).rejects.toMatchObject({ kind: 'model_changed' })
    // "Test connection" that times out writes reachable = false too
    await db().execute(
      sql`UPDATE embedding_provider_status SET reachable = false WHERE provider_id = 'ollama'`,
    )
    expect(await mgr.syncStates()).toBe(false)
    expect(registry.stateOf(TAG)).toMatchObject({ kind: 'model_changed' })
    if (fake) fake.down = false
    await mgr.probe('ollama')
    expect(registry.stateOf(TAG)).toMatchObject({ kind: 'model_changed' })
  })
})

describe('enabling a model (section 6.4)', () => {
  it('a model the last probe does not list gets an enable pull (pulling); a listed one gets /api/show', async () => {
    const env = { SPOOR_OLLAMA_AUTO_PULL: 'false' }
    const { fake, url, mgr, registry, jobs } = await setup({ env })
    const admin = await createAdmin(db(), { email: 'enable@example.com' })
    const ctx: UserContext = {
      user: { id: admin.id, email: admin.email, name: admin.name, isAdmin: true, sharedEditor: false },
      project: null,
      role: null,
      via: 'cookie',
    }
    const config = testConfig({ SPOOR_OLLAMA_URL: url, SPOOR_OLLAMA_EMBED_MODEL: MODEL, ...env })
    const svc = new EmbeddingConfigService(
      { config, logger: silent, db: db(), ports: stubPorts({ embeddings: registry, jobs }) },
      {
        secrets: createSecrets({}),
        registry,
        onModelEnabled: (p, m, t) => mgr.onModelEnabled(p, m, t),
      },
    )
    const { id } = (
      await db().execute<{ id: string }>(sql`SELECT id::text AS id FROM embedding_models WHERE tag = ${TAG}`)
    ).rows[0] as { id: string }
    const disable = async () => {
      await db().execute(sql`UPDATE embedding_models SET enabled = false WHERE id = ${id}::uuid`)
      await registry.reload()
    }

    // the Ollama volume was recreated: the probe does not list the model, and auto_pull is off
    await mgr.probe('ollama')
    expect(await pulls()).toEqual([])
    await disable()
    const r = await svc.patchModel(ctx, id, { enabled: true })
    expect(r.pulling).toBe(true)
    expect((await pulls()).map((p) => [p.model, p.reason, p.status])).toEqual([[MODEL, 'enable', 'queued']])
    expect(jobs.enqueued.map((j) => j.name)).toContain('ollama-pull')
    expect(registry.stateOf(TAG)).toMatchObject({ kind: 'pulling' })

    // listed: no pull, the /api/show check runs
    await db().execute(sql`UPDATE ollama_pulls SET status = 'done', finished_at = now()`)
    fake?.tags.push({ name: 'embeddinggemma:latest', digest: D1, size: 1 })
    await mgr.probe('ollama')
    await disable()
    if (fake) fake.calls.length = 0
    expect((await svc.patchModel(ctx, id, { enabled: true })).pulling).toBe(false)
    expect(fake?.calls).toContain('POST /api/show')
    expect(await pulls()).toHaveLength(1)
    expect(registry.stateOf(TAG)).toBeNull()
  })
})

describe('the embedding-probe job', () => {
  it('queues a pull when Ollama comes up late, and records work only then', async () => {
    const { fake, mgr, jobs } = await setup()
    if (fake) fake.down = true
    const down = jobCtx()
    expect(await mgr.probeJob(down)).toMatchObject({ providers: 1, unreachable: 1, pulls_queued: 0 })
    expect(down.marked()).toBe(1) // first probe: reachability is new
    const still = jobCtx()
    await mgr.probeJob(still)
    expect(still.marked()).toBe(0)
    expect(await pulls()).toEqual([])
    if (fake) fake.down = false
    const up = jobCtx()
    expect(await mgr.probeJob(up)).toMatchObject({ unreachable: 0, pulls_queued: 1 })
    expect(up.marked()).toBe(1)
    expect((await pulls()).map((p) => p.reason)).toEqual(['probe'])
    expect(jobs.enqueued.map((j) => j.name)).toContain('ollama-pull')
  })
})

describe('cleanup', () => {
  it('deletes finished pulls older than 30 days', async () => {
    await setup()
    await db().execute(sql`
      INSERT INTO ollama_pulls (provider_id, model, reason, status, created_at, finished_at) VALUES
        ('ollama', 'old', 'manual', 'done', now() - interval '40 days', now() - interval '40 days'),
        ('ollama', 'recent', 'manual', 'failed', now() - interval '2 days', now() - interval '2 days'),
        ('ollama', 'open', 'manual', 'queued', now() - interval '40 days', NULL)`)
    const ctx = {
      db: db(),
      log: silent,
      signal: new AbortController().signal,
      renewLease: async () => {},
      recordProjectRun: async () => {},
    } as unknown as JobContext
    const stats = await runCleanup(ctx, { chunkSweep: async () => ({ rechunked: 0 }) })
    expect(stats).toMatchObject({ pulls_deleted: 1 })
    expect((await pulls()).map((p) => p.model).sort()).toEqual(['open', 'recent'])
  })
})
