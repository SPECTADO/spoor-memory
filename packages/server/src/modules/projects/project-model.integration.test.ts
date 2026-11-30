/**
 * A project's embedding model choice (embedding-providers.md section 10.3, ADR-0068): "provider default" versus a
 * pinned model on `PATCH /projects/:slug` and `POST /projects`, the target it sets, the `FOR SHARE` check of a
 * disabled model, the validation-miss refresh, and `_shared` on an instance default that is not its provider's
 * default.
 */
import { sql } from 'drizzle-orm'
import { pino } from 'pino'
import { describe, expect, it } from 'vitest'
import { testDb } from '../../../test/db.js'
import { createAdmin, createItem, DEFAULT_PASSWORD } from '../../../test/factories.js'
import { json, loginAs, testApp, testConfig } from '../../../test/http.js'
import { MemoryJobsPort, stubPorts } from '../../../test/ports.js'
import { publicLookup, vec } from '../../../test/provider-fakes.js'
import { createSecrets } from '../../lib/secrets.js'
import { LOCAL_TAG } from '../search/providers/local.js'
import { DynamicEmbeddingRegistry } from '../search/providers/registry.js'
import { ensureSharedProject } from './service.js'

const db = () => testDb()
const silent = pino({ level: 'silent' })
const embeddingTagOf = (model: string) => `lm:${model}/8`

/** An OpenAI-compatible server answering 8-wide vectors. */
const fetch = async (_url: string, init: RequestInit) => {
  const body = JSON.parse(String(init.body)) as { input: string[] }
  return new Response(
    JSON.stringify({ data: body.input.map((_, i) => ({ index: i, embedding: vec(8, i) })) }),
    {
      status: 200,
      headers: { 'content-type': 'application/json' },
    },
  )
}

/** Provider `lm` with models `a` (its default) and `b`, both enabled, rows written as the config service would. */
async function seedLm() {
  await db().execute(sql`
    INSERT INTO embedding_providers (id, kind, label, config)
    VALUES ('lm', 'openai_compatible', 'LM Studio', '{"base_url":"http://lm:1234/v1"}'::jsonb)`)
  for (const m of ['a', 'b']) {
    await db().execute(sql`
      INSERT INTO embedding_models (provider_id, kind, tag, model, dims, max_input_tokens, origin)
      VALUES ('lm', 'openai_compatible', ${embeddingTagOf(m)}, ${m}, 8, 512, 'admin')`)
  }
  await db().execute(sql`
    UPDATE embedding_providers SET default_model_id = (SELECT id FROM embedding_models WHERE model = 'a')
    WHERE id = 'lm'`)
}

async function setup() {
  const config = testConfig()
  const registry = new DynamicEmbeddingRegistry({
    db: db(),
    config,
    secrets: createSecrets({}),
    logger: silent,
    rawEnv: {},
    fetch,
    lookup: publicLookup,
  })
  await db().execute(sql`
    INSERT INTO embedding_providers (id, kind, label) VALUES ('local', 'local', 'Built-in') ON CONFLICT DO NOTHING`)
  await seedLm()
  await registry.reload()
  const jobs = new MemoryJobsPort()
  const ports = stubPorts({ embeddings: registry, jobs })
  const { app } = testApp({ ports })
  const admin = await createAdmin(db(), { email: 'admin@example.com' })
  const ia = await loginAs(app, admin.email, DEFAULT_PASSWORD)
  return { registry, ia, jobs }
}

const A = embeddingTagOf('a')
const B = embeddingTagOf('b')

type Body = {
  id: string
  settings: { embedding: { provider: string; model?: string } }
  embedding: { model: string; target: string | null }
}

const storedSettings = async (slug: string) =>
  (await db().execute<{ settings: unknown }>(sql`SELECT settings FROM projects WHERE slug = ${slug}`)).rows[0]
    ?.settings

describe('settings.embedding.model', () => {
  it('POST without embedding stores the provider only; with a model it pins and fills the provider', async () => {
    const { ia } = await setup()
    expect((await ia.post('/api/v1/projects', { slug: 'plain', name: 'Plain' })).status).toBe(201)
    expect(await storedSettings('plain')).toEqual({ embedding: { provider: 'local' } })
    const res = await ia.post('/api/v1/projects', {
      slug: 'pinned',
      name: 'Pinned',
      settings: { embedding: { model: B } },
    })
    expect(res.status).toBe(201)
    expect((await json<Body>(res)).embedding.model).toBe(B)
    expect(await storedSettings('pinned')).toEqual({ embedding: { provider: 'lm', model: B } })
    const follow = await ia.post('/api/v1/projects', {
      slug: 'follow',
      name: 'Follow',
      settings: { embedding: { provider: 'lm' } },
    })
    expect((await json<Body>(follow)).embedding.model).toBe(A)
  })

  it('PATCH with a model pins and sets the target; model: null unpins to the provider default', async () => {
    const { ia, jobs } = await setup()
    const p = await json<Body>(await ia.post('/api/v1/projects', { slug: 'acme', name: 'Acme' }))
    await createItem(db(), { projectId: p.id })
    const pin = await json<Body>(
      await ia.patch('/api/v1/projects/acme', { settings: { embedding: { model: B } } }),
    )
    expect(pin.settings.embedding).toEqual({ provider: 'lm', model: B })
    expect(pin.embedding).toMatchObject({ model: LOCAL_TAG, target: B })
    expect(jobs.enqueued).toEqual([{ name: 'reembed', projectId: p.id }])
    const unpin = await json<Body>(
      await ia.patch('/api/v1/projects/acme', { settings: { embedding: { model: null } } }),
    )
    expect(unpin.settings.embedding).toEqual({ provider: 'lm' })
    expect(unpin.embedding.target).toBe(A)
    expect(await storedSettings('acme')).toEqual({ embedding: { provider: 'lm' } })
    // another provider without a model drops the pin; back on the active model clears the target
    await ia.patch('/api/v1/projects/acme', { settings: { embedding: { model: B } } })
    const back = await json<Body>(
      await ia.patch('/api/v1/projects/acme', { settings: { embedding: { provider: 'local' } } }),
    )
    expect(back.settings.embedding).toEqual({ provider: 'local' })
    expect(back.embedding.target).toBeNull()
  })

  it('a model of another provider, an unknown model and a disabled model are 400 at settings.embedding.model', async () => {
    const { ia } = await setup()
    await ia.post('/api/v1/projects', { slug: 'acme', name: 'Acme' })
    const issue = async (body: unknown) => {
      const r = await ia.patch('/api/v1/projects/acme', { settings: { embedding: body } })
      expect(r.status).toBe(400)
      return (await json<{ details: { issues: { path: string }[] } }>(r)).details.issues[0]?.path
    }
    expect(await issue({ provider: 'local', model: B })).toBe('settings.embedding.model')
    expect(await issue({ model: 'lm:gone/8' })).toBe('settings.embedding.model')
    // disabled behind the snapshot's back (another process): the FOR SHARE check in the database refuses it
    await db().execute(sql`UPDATE embedding_models SET enabled = false WHERE tag = ${B}`)
    expect(await issue({ model: B })).toBe('settings.embedding.model')
  })

  it('a model another process just added: the validation miss reloads before it answers', async () => {
    const { ia } = await setup()
    await ia.post('/api/v1/projects', { slug: 'acme', name: 'Acme' })
    await db().execute(sql`
      INSERT INTO embedding_models (provider_id, kind, tag, model, dims, max_input_tokens, origin)
      VALUES ('lm', 'openai_compatible', ${embeddingTagOf('c')}, 'c', 8, 512, 'admin')`)
    const r = await ia.patch('/api/v1/projects/acme', {
      settings: { embedding: { model: embeddingTagOf('c') } },
    })
    expect(r.status).toBe(200)
    expect((await json<Body>(r)).embedding.target).toBe(embeddingTagOf('c'))
  })
})

describe('ensureSharedProject', () => {
  it('pins the instance default when it is not its provider default', async () => {
    const { registry } = await setup()
    await db().execute(sql`
      INSERT INTO instance_settings (key, value) VALUES ('embedding', jsonb_build_object('default_model', ${B}::text))`)
    await registry.reload()
    expect(registry.defaultProvider.tag).toBe(B)
    await ensureSharedProject(db(), registry.defaultProvider, registry)
    expect(await storedSettings('_shared')).toEqual({ embedding: { provider: 'lm', model: B } })
  })
})
