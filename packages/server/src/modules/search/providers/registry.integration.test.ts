/**
 * The dynamic registry against the real test database (embedding-providers.md sections 6.5, 7.3 and 14,
 * ADR-0066, ADR-0069): the zero-action upgrade from an env-only 0.9.1 instance, the seed (idempotent, concurrent,
 * never touching existing rows), two processes on one database (generation check, a restored older id), the
 * validation-miss refresh, and the startup rules for `SPOOR_EMBEDDING_DEFAULT`.
 */
import { sql } from 'drizzle-orm'
import { pino } from 'pino'
import { describe, expect, it } from 'vitest'
import { testDb } from '../../../../test/db.js'
import { createProject } from '../../../../test/factories.js'
import { testConfig } from '../../../../test/http.js'
import { StartupError } from '../../../db/migrate.js'
import { createSecrets } from '../../../lib/secrets.js'
import { createRuntime, shutdown, startup } from '../../../runtime.js'
import { newReadyState } from '../../../types.js'
import { LOCAL_TAG } from './local.js'
import {
  bumpEmbeddingGeneration,
  createEmbeddingRegistry,
  DynamicEmbeddingRegistry,
  readEmbeddingGeneration,
  UnusableModel,
} from './registry.js'
import { seedEmbeddingConfig } from './seed.js'
import type { FetchFn } from './util.js'

const db = () => testDb()
const silent = pino({ level: 'silent' })
const ADMIN_ENV = { SPOOR_ADMIN_EMAIL: 'root@example.com', SPOOR_ADMIN_PASSWORD: 'a long enough password' }

/** Never called by these tests: a provider request would be a bug. */
const noFetch: FetchFn = async () => {
  throw new Error('no provider request expected')
}

function registry(env: Record<string, string>, opts: { key?: string } = {}) {
  const config = testConfig(env)
  return new DynamicEmbeddingRegistry({
    db: db(),
    config,
    secrets: createSecrets({ current: opts.key }),
    logger: silent,
    rawEnv: env,
    fetch: noFetch,
  })
}

async function tableRows<T>(q: ReturnType<typeof sql>): Promise<T[]> {
  return (await db().execute(q)).rows as T[]
}

describe('zero-action upgrade from an env-only 0.9.1 instance', () => {
  // 0.9.1's PROFILES values for the embeddinggemma family (ollama.ts before 0.10.0)
  const GEMMA = { query_prefix: 'task: search result | query: ', passage_prefix: 'title: none | text: ' }

  it.each(['embeddinggemma', 'embeddinggemma:300m'])(
    'Ollama %s: same tags and prompts, no target, the same default',
    async (model) => {
      const env = {
        ...ADMIN_ENV,
        SPOOR_OLLAMA_URL: 'http://ollama:11434',
        SPOOR_OLLAMA_EMBED_MODEL: model,
        SPOOR_EMBEDDING_DEFAULT: 'ollama',
      }
      const tag = `ollama:${model}/768`
      // what 0.9.1 computed from the same env
      expect(createEmbeddingRegistry(testConfig(env)).defaultProvider.tag).toBe(tag)
      // the projects a 0.9.1 instance left behind
      const onOllama = await createProject(db(), {
        slug: 'on-ollama',
        embeddingModel: tag,
        settings: { embedding: { provider: 'ollama' } },
      })
      const onLocal = await createProject(db(), { slug: 'on-local', embeddingModel: LOCAL_TAG, settings: {} })
      await createProject(db(), {
        kind: 'shared',
        embeddingModel: tag,
        settings: { embedding: { provider: 'ollama' } },
      })

      const reg = registry(env)
      const rt = createRuntime(
        { config: testConfig(env), logger: silent, db: db() },
        { embeddings: reg, scheduler: { instanceId: 'it:upgrade' } },
      )
      const state = newReadyState()
      await startup(rt, state, { migrate: async () => {} })
      expect(state.ready).toBe(true)

      const models = await tableRows<Record<string, unknown>>(sql`
        SELECT provider_id, tag, model, variant, dims, query_prefix, passage_prefix, max_input_tokens, origin, family
        FROM embedding_models ORDER BY tag`)
      expect(models).toEqual([
        expect.objectContaining({ provider_id: 'local', tag: LOCAL_TAG, origin: 'builtin' }),
        {
          provider_id: 'ollama',
          tag,
          model,
          variant: '',
          dims: 768,
          ...GEMMA,
          max_input_tokens: 2048,
          origin: 'env',
          family: 'embeddinggemma',
        },
      ])
      const providers = await tableRows<{ id: string; default_model_id: string | null }>(
        sql`SELECT id, default_model_id::text AS default_model_id FROM embedding_providers ORDER BY id`,
      )
      // the seed never writes an env provider's default: the overlay makes the env model the default
      expect(providers.map((p) => [p.id, p.default_model_id !== null])).toEqual([
        ['local', true],
        ['ollama', false],
      ])
      const targets = await tableRows<{
        slug: string
        embedding_model: string
        embedding_target: string | null
      }>(sql`SELECT slug, embedding_model, embedding_target FROM projects ORDER BY slug COLLATE "C"`)
      expect(targets).toEqual([
        { slug: '_shared', embedding_model: tag, embedding_target: null },
        { slug: onLocal.slug, embedding_model: LOCAL_TAG, embedding_target: null },
        { slug: onOllama.slug, embedding_model: tag, embedding_target: null },
      ])
      expect(reg.defaultProvider.tag).toBe(tag)
      expect(reg.forSettings({ embedding: { provider: 'ollama' } })?.tag).toBe(tag)
      expect(reg.generation).not.toBe('')
      await shutdown(rt)

      // a restart inserts nothing and keeps the generation id (no reload storm across replicas)
      const generation = await readEmbeddingGeneration(db())
      const again = await seedEmbeddingConfig(db(), reg.env, silent)
      expect(again).toEqual({ inserted: [], conflicts: [] })
      expect(await readEmbeddingGeneration(db())).toBe(generation)
    },
  )

  it('openai and voyage keep their tags; an unset SPOOR_EMBEDDING_DEFAULT is local, as before', async () => {
    const env = {
      SPOOR_OPENAI_API_KEY: 'sk-test',
      SPOOR_VOYAGE_API_KEY: 'pa-test',
      SPOOR_VOYAGE_EMBED_MODEL: 'voyage-code-3',
      SPOOR_VOYAGE_EMBED_DIMS: '1024',
    }
    const reg = registry(env)
    await seedEmbeddingConfig(db(), reg.env, silent)
    await reg.reload()
    expect(
      reg
        .list()
        .map((p) => p.tag)
        .sort(),
    ).toEqual(
      createEmbeddingRegistry(testConfig(env))
        .list()
        .map((p) => p.tag)
        .sort(),
    )
    expect(reg.defaultProvider.tag).toBe(LOCAL_TAG)
    const rows = await tableRows<{ tag: string; options: unknown; max_input_tokens: number }>(
      sql`SELECT tag, options, max_input_tokens FROM embedding_models WHERE origin = 'env' ORDER BY tag`,
    )
    expect(rows).toEqual([
      {
        tag: 'openai:text-embedding-3-small/1536',
        options: { send_dimensions: true },
        max_input_tokens: 8191,
      },
      { tag: 'voyage:voyage-code-3/1024', options: { send_dimensions: true }, max_input_tokens: 32000 },
    ])
    // the env key is never written to the database
    const secrets = await tableRows<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM embedding_providers WHERE secret_enc IS NOT NULL`,
    )
    expect(secrets).toEqual([{ n: 0 }])
  })
})

describe('seedEmbeddingConfig', () => {
  const env = { SPOOR_OLLAMA_URL: 'http://ollama:11434' }

  it('two processes seeding at once: no duplicate rows, no error', async () => {
    const a = registry(env)
    const b = registry(env)
    const [ra, rb] = await Promise.all([
      seedEmbeddingConfig(db(), a.env, silent),
      seedEmbeddingConfig(db(), b.env, silent),
    ])
    expect([ra.conflicts, rb.conflicts]).toEqual([[], []])
    // exactly one of them inserted the rows
    expect([ra.inserted.length > 0, rb.inserted.length > 0].sort()).toEqual([false, true])
    const counts = await tableRows<{ tag: string; n: number }>(
      sql`SELECT tag, count(*)::int AS n FROM embedding_models GROUP BY tag ORDER BY tag`,
    )
    expect(counts).toEqual([
      { tag: LOCAL_TAG, n: 1 },
      { tag: 'ollama:embeddinggemma/768', n: 1 },
    ])
  })

  it('never changes or demotes an existing row', async () => {
    const reg = registry(env)
    await seedEmbeddingConfig(db(), reg.env, silent)
    await db().execute(
      sql`UPDATE embedding_providers SET enabled = false, label = 'GPU box' WHERE id = 'ollama'`,
    )
    await db().execute(
      sql`UPDATE embedding_models SET label = 'mine', enabled = false WHERE provider_id = 'ollama'`,
    )
    const before = await readEmbeddingGeneration(db())
    expect(await seedEmbeddingConfig(db(), reg.env, silent)).toEqual({ inserted: [], conflicts: [] })
    expect(await readEmbeddingGeneration(db())).toBe(before)
    const p = await tableRows<{ enabled: boolean; label: string }>(
      sql`SELECT enabled, label FROM embedding_providers WHERE id = 'ollama'`,
    )
    expect(p).toEqual([{ enabled: false, label: 'GPU box' }])
    // env enables the provider and its env model in memory, whatever the rows say
    await reg.reload()
    expect(reg.byName('ollama')?.tag).toBe('ollama:embeddinggemma/768')
  })

  it('an env model tag owned by another provider is a warning and env_conflict, never a startup failure', async () => {
    await db().execute(sql`INSERT INTO embedding_providers (id, kind, config)
      VALUES ('lmstudio', 'openai_compatible', '{"base_url": "http://lm:1234/v1"}')`)
    await db().execute(sql`INSERT INTO embedding_models (provider_id, kind, tag, model, dims, max_input_tokens)
      VALUES ('lmstudio', 'openai_compatible', 'ollama:embeddinggemma/768', 'embeddinggemma', 768, 512)`)
    const reg = registry(env)
    const r = await seedEmbeddingConfig(db(), reg.env, silent)
    expect(r.conflicts).toEqual([
      'env model ollama:embeddinggemma/768 of provider ollama: the tag belongs to provider lmstudio',
    ])
    await reg.reload()
    expect(reg.snapshot.providers.get('ollama')?.unusable?.kind).toBe('env_conflict')
    expect(reg.byName('ollama')).toBeUndefined()
    expect(reg.defaultProvider.tag).toBe(LOCAL_TAG)
  })

  it('puts the built-in rows back when they are missing', async () => {
    // test/setup.ts truncated every table, as a manual delete would
    const reg = registry({})
    const r = await seedEmbeddingConfig(db(), reg.env, silent)
    expect(r.inserted).toEqual(['provider:local', `model:${LOCAL_TAG}`, 'default:local', 'generation'])
    await reg.reload()
    expect(reg.defaultProvider.tag).toBe(LOCAL_TAG)
    expect(reg.defaultProvider).not.toBeInstanceOf(UnusableModel)
  })
})

describe('two processes on one database', () => {
  const env = { SPOOR_OLLAMA_URL: 'http://ollama:11434' }

  async function addModel(model: string, dims: number) {
    await db().transaction(async (tx) => {
      await tx.execute(sql`INSERT INTO embedding_models (provider_id, kind, tag, model, dims, max_input_tokens)
        VALUES ('ollama', 'ollama', ${`ollama:${model}/${dims}`}, ${model}, ${dims}, 512)`)
      await bumpEmbeddingGeneration(tx)
    })
  }

  it('a change in one is picked up by the other at its next generation check', async () => {
    const a = registry(env)
    const b = registry(env)
    await seedEmbeddingConfig(db(), a.env, silent)
    await Promise.all([a.reload(), b.reload()])
    expect(a.generation).toBe(b.generation)
    const kept = b.byTag(LOCAL_TAG)

    await addModel('bge-m3', 1024)
    await a.reload()
    expect(a.byTag('ollama:bge-m3/1024')).toBeDefined()
    expect(b.byTag('ollama:bge-m3/1024')).toBeUndefined()
    expect(await b.refreshIfStale()).toBe(true)
    expect(b.byTag('ollama:bge-m3/1024')?.tag).toBe('ollama:bge-m3/1024')
    expect(b.generation).toBe(a.generation)
    // nothing changed for the built-in model: the same object (the ONNX model and tuner state stay)
    expect(b.byTag(LOCAL_TAG)).toBe(kept)
    expect(await b.refreshIfStale()).toBe(false)
  })

  it('after a restore puts back an older generation id, the other process still reloads', async () => {
    const b = registry(env)
    await seedEmbeddingConfig(db(), b.env, silent)
    const old = await readEmbeddingGeneration(db())
    await addModel('bge-m3', 1024)
    await b.reload()
    expect(b.byTag('ollama:bge-m3/1024')).toBeDefined()
    // the restore: the tables as they were, and the generation value of that time
    await db().execute(sql`DELETE FROM embedding_models WHERE tag = 'ollama:bge-m3/1024'`)
    await db().execute(
      sql`UPDATE instance_settings SET value = jsonb_build_object('id', ${old}::text) WHERE key = 'embedding_generation'`,
    )
    expect(await b.refreshIfStale()).toBe(true)
    expect(b.byTag('ollama:bge-m3/1024')).toBeUndefined()
    expect(b.generation).toBe(old)
  })

  it('a validation miss reloads before answering', async () => {
    const b = registry(env)
    await seedEmbeddingConfig(db(), b.env, silent)
    await b.reload()
    await addModel('bge-m3', 1024)
    const stored = { embedding: { provider: 'ollama', model: 'ollama:bge-m3/1024' } }
    expect(b.forSettings(stored)).toBeUndefined()
    expect((await b.forSettingsFresh(stored))?.tag).toBe('ollama:bge-m3/1024')
    expect(await b.byTagFresh('ollama:nope/8')).toBeUndefined()
  })

  it('reloads asked for while one runs are coalesced into one more', async () => {
    const b = registry(env)
    await seedEmbeddingConfig(db(), b.env, silent)
    const first = b.reload()
    const second = b.reload()
    const third = b.reload()
    expect(second).toBe(third)
    await Promise.all([first, second, third])
    expect(b.generation).toBe(await readEmbeddingGeneration(db()))
  })
})

describe('startup and SPOOR_EMBEDDING_DEFAULT', () => {
  function build(env: Record<string, string>, opts: { key?: string } = {}) {
    const reg = registry({ ...ADMIN_ENV, ...env }, opts)
    const rt = createRuntime(
      { config: testConfig({ ...ADMIN_ENV, ...env }), logger: silent, db: db() },
      { embeddings: reg, scheduler: { instanceId: 'it:default' } },
    )
    return { rt, reg, state: newReadyState() }
  }

  it('naming a provider nobody configured stops startup with a StartupError', async () => {
    const { rt, state } = build({ SPOOR_EMBEDDING_DEFAULT: 'lmstudio' })
    const err = await startup(rt, state, { migrate: async () => {} }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(StartupError)
    expect((err as Error).message).toMatch(/SPOOR_EMBEDDING_DEFAULT names embedding provider "lmstudio"/)
    expect(state.ready).toBe(false)
    await shutdown(rt)
  })

  it('a configured provider whose default cannot embed is not an error: it stays the default, chunks wait', async () => {
    // a provider the admin added, whose stored key this server cannot open (no SPOOR_SECRETS_KEY)
    const sealer = createSecrets({ current: 'cd'.repeat(32) })
    const sealed = sealer.seal(
      { providerId: 'openai', kind: 'openai', origin: 'https://api.openai.com:443' },
      'sk-stored',
    )
    await seedEmbeddingConfig(db(), registry({}).env, silent)
    await db().transaction(async (tx) => {
      await tx.execute(
        sql`INSERT INTO embedding_providers (id, kind, secret_enc) VALUES ('openai', 'openai', ${sealed})`,
      )
      await tx.execute(sql`INSERT INTO embedding_models (provider_id, kind, tag, model, dims, max_input_tokens, options)
        VALUES ('openai', 'openai', 'openai:text-embedding-3-small/1536', 'text-embedding-3-small', 1536, 8191,
                '{"send_dimensions": true}')`)
      await tx.execute(sql`UPDATE embedding_providers SET default_model_id =
        (SELECT id FROM embedding_models WHERE tag = 'openai:text-embedding-3-small/1536') WHERE id = 'openai'`)
      await tx.execute(sql`INSERT INTO instance_settings (key, value)
        VALUES ('embedding', '{"default_model": "openai:text-embedding-3-small/1536"}')`)
      await bumpEmbeddingGeneration(tx)
    })
    const { rt, reg, state } = build({})
    await startup(rt, state, { migrate: async () => {} })
    expect(state.ready).toBe(true)
    expect(reg.defaultProvider.tag).toBe('openai:text-embedding-3-small/1536')
    expect(reg.stateOf('openai:text-embedding-3-small/1536')?.kind).toBe('secret_unavailable')
    const shared = await tableRows<{ embedding_model: string }>(
      sql`SELECT embedding_model FROM projects WHERE kind = 'shared'`,
    )
    expect(shared).toEqual([{ embedding_model: 'openai:text-embedding-3-small/1536' }])
    await shutdown(rt)

    // with the key the same rows give a usable model
    const withKey = registry({}, { key: 'cd'.repeat(32) })
    await withKey.reload()
    expect(withKey.stateOf('openai:text-embedding-3-small/1536')).toBeNull()
    expect(withKey.defaultProvider).not.toBeInstanceOf(UnusableModel)
  })
})
