/**
 * The dynamic registry's pure parts (embedding-providers.md sections 6.5 and 7, ADR-0066, ADR-0069): the raw-env
 * overlay and its locks, the env model rows (0.9.1 parity), snapshot building (object reuse, defaults, unusable
 * models, unsafe tags), and `forSettings`. The database parts are in registry.integration.test.ts.
 */
import { pino } from 'pino'
import { describe, expect, it } from 'vitest'
import { createSecrets } from '../../../lib/secrets.js'
import type { EmbeddingProvider } from '../../../ports.js'
import { embeddingEnv, envModelProfile } from './env.js'
import { LOCAL_TAG } from './local.js'
import { OllamaProvider } from './ollama.js'
import {
  type BuildProvider,
  buildProvider,
  buildSnapshot,
  type ConfigRows,
  createEmbeddingRegistry,
  DynamicEmbeddingRegistry,
  localModelRow,
  type ModelRow,
  modelForSettings,
  type ProviderRow,
  type RegistryConfig,
  type SnapshotContext,
  UnusableModel,
} from './registry.js'
import type { FetchFn } from './util.js'

const base: RegistryConfig = {
  SPOOR_MODEL_DIR: '/nonexistent',
  SPOOR_EMBED_THREADS: 2,
  SPOOR_EMBEDDING_DEFAULT: undefined,
  SPOOR_OPENAI_API_KEY: undefined,
  SPOOR_OPENAI_EMBED_MODEL: 'text-embedding-3-small',
  SPOOR_OPENAI_EMBED_DIMS: 1536,
  SPOOR_VOYAGE_API_KEY: undefined,
  SPOOR_VOYAGE_EMBED_MODEL: undefined,
  SPOOR_VOYAGE_EMBED_DIMS: undefined,
  SPOOR_OLLAMA_URL: undefined,
  SPOOR_OLLAMA_EMBED_MODEL: 'embeddinggemma',
  SPOOR_OLLAMA_EMBED_DIMS: 768,
}

const KEY = 'ab'.repeat(32)
const secrets = createSecrets({ current: KEY })
const noKey = createSecrets({})
const silent = pino({ level: 'silent' })

function ctx(config: RegistryConfig, raw: Record<string, string> = {}, over: Partial<SnapshotContext> = {}) {
  return {
    env: embeddingEnv(config, raw),
    secrets,
    build: buildProvider,
    local: { modelDir: config.SPOOR_MODEL_DIR, threads: config.SPOOR_EMBED_THREADS },
    ...over,
  } satisfies SnapshotContext
}

function providerRow(id: string, over: Partial<ProviderRow> = {}): ProviderRow {
  return {
    id,
    kind: id as ProviderRow['kind'],
    label: '',
    enabled: true,
    config: {},
    secret_enc: null,
    default_model_id: null,
    ...over,
  }
}

function modelRow(provider: string, model: string, dims: number, over: Partial<ModelRow> = {}): ModelRow {
  const tag = `${provider}:${model}/${dims}`
  return {
    id: `id-${tag}`,
    provider_id: provider,
    kind: provider as ModelRow['kind'],
    tag,
    model,
    variant: '',
    dims,
    family: null,
    catalog_key: null,
    label: '',
    max_input_tokens: 512,
    query_prefix: '',
    passage_prefix: '',
    options: {},
    ollama_digest: null,
    origin: 'admin',
    enabled: true,
    ...over,
  }
}

const localRows = (): Pick<ConfigRows, 'providers' | 'models'> => {
  const m = localModelRow()
  return { providers: [providerRow('local', { default_model_id: m.id })], models: [m] }
}

const rows = (over: Partial<ConfigRows> = {}): ConfigRows => ({
  generation: 'g1',
  ...localRows(),
  defaultModel: null,
  ...over,
})

const OLLAMA = { ...base, SPOOR_OLLAMA_URL: 'http://ollama:11434' }

describe('embeddingEnv: raw env over database over defaults', () => {
  it('the zod defaults are the built-in layer and lock nothing', () => {
    const env = embeddingEnv(OLLAMA, { SPOOR_OLLAMA_URL: 'http://ollama:11434' })
    expect(env.providers).toHaveLength(1)
    const o = env.providers[0]
    expect(o?.model).toEqual({ model: 'embeddinggemma', dims: 768, tag: 'ollama:embeddinggemma/768' })
    expect(o?.modelLocked).toBe(false)
    expect(o?.locked).toEqual({ enabled: 'SPOOR_OLLAMA_URL', base_url: 'SPOOR_OLLAMA_URL' })
    expect(o?.config).toEqual({ base_url: 'http://ollama:11434' })
    expect(env.defaultProvider).toBeNull()
  })

  it('a model, dims or auto-pull variable set in the raw env (or its _FILE) locks its field', () => {
    const env = embeddingEnv(
      { ...OLLAMA, SPOOR_OLLAMA_EMBED_DIMS: 512, SPOOR_OLLAMA_AUTO_PULL: false },
      {
        SPOOR_OLLAMA_URL: 'http://ollama:11434/',
        SPOOR_OLLAMA_EMBED_DIMS: '512',
        SPOOR_OLLAMA_AUTO_PULL: 'false',
      },
    )
    const o = env.providers[0]
    expect(o?.modelLocked).toBe(true)
    expect(o?.locked).toMatchObject({
      default_model: 'SPOOR_OLLAMA_EMBED_DIMS',
      auto_pull: 'SPOOR_OLLAMA_AUTO_PULL',
    })
    expect(o?.config).toEqual({ base_url: 'http://ollama:11434', auto_pull: false })
    const openai = embeddingEnv(
      { ...base, SPOOR_OPENAI_API_KEY: 'sk-x' },
      { SPOOR_OPENAI_API_KEY_FILE: '/run/secrets/k', SPOOR_OPENAI_EMBED_MODEL_FILE: '/x' },
    ).providers[0]
    expect(openai?.locked).toEqual({
      enabled: 'SPOOR_OPENAI_API_KEY',
      secret: 'SPOOR_OPENAI_API_KEY',
      default_model: 'SPOOR_OPENAI_EMBED_MODEL',
    })
    // the key is a function: it never ends up in a serialised object
    expect(JSON.stringify(openai)).not.toContain('sk-x')
    expect(openai?.secret()).toBe('sk-x')
  })

  it('an empty value is unset; SPOOR_EMBEDDING_DEFAULT is read as given', () => {
    expect(embeddingEnv(OLLAMA, { SPOOR_OLLAMA_EMBED_MODEL: '' }).providers[0]?.modelLocked).toBe(false)
    expect(embeddingEnv({ ...base, SPOOR_EMBEDDING_DEFAULT: 'lmstudio' }).defaultProvider).toBe('lmstudio')
  })

  it('voyage needs key, model and dims; its model is always named by env', () => {
    const v = embeddingEnv({
      ...base,
      SPOOR_VOYAGE_API_KEY: 'v',
      SPOOR_VOYAGE_EMBED_MODEL: 'voyage-3.5',
      SPOOR_VOYAGE_EMBED_DIMS: 1024,
    }).providers[0]
    expect(v?.model.tag).toBe('voyage:voyage-3.5/1024')
    expect(v?.modelLocked).toBe(true)
  })
})

describe('env model rows keep 0.9.1 prompts, windows and request options', () => {
  // 0.9.1's PROFILES table in ollama.ts, verbatim: these three families had prompts, every other name none
  const GEMMA = { q: 'task: search result | query: ', p: 'title: none | text: ', t: 2048 }
  const NOMIC = { q: 'search_query: ', p: 'search_document: ', t: 2048 }
  const NOMIC2 = { q: 'search_query: ', p: 'search_document: ', t: 512 }
  const NONE = { q: '', p: '', t: 512 }
  const cases: [string, { q: string; p: string; t: number }][] = [
    ['embeddinggemma', GEMMA],
    ['embeddinggemma:300m', GEMMA],
    ['embeddinggemma:latest', GEMMA],
    ['hf.co/org/EmbeddingGemma:300m', GEMMA],
    ['nomic-embed-text', NOMIC],
    ['nomic-embed-text:v1.5', NOMIC],
    ['nomic-embed-text-v2-moe', NOMIC2],
    ['bge-m3', NONE],
    ['mxbai-embed-large', NONE],
    ['qwen3-embedding:0.6b', NONE],
    ['all-minilm', NONE],
  ]
  it.each(cases)('ollama %s', (model, want) => {
    const p = envModelProfile('ollama', model, 768)
    expect({ q: p.query_prefix, p: p.passage_prefix, t: p.max_input_tokens }).toEqual(want)
    expect(p.options).toEqual({})
  })

  it('the registry builds env Ollama models that send exactly these prompts', async () => {
    const lookup = async () => [{ address: '10.0.0.5', family: 4 }]
    for (const [model, want] of cases) {
      const sent: string[] = []
      const fetch: FetchFn = async (_url, init) => {
        const body = JSON.parse(String(init.body)) as { input: string[] }
        sent.push(...body.input)
        return Response.json({ embeddings: body.input.map(() => [1, 0, 0]) })
      }
      const config = { ...OLLAMA, SPOOR_OLLAMA_EMBED_MODEL: model, SPOOR_OLLAMA_EMBED_DIMS: 3 }
      const p = createEmbeddingRegistry(config, { fetch, lookup }).byName('ollama') as EmbeddingProvider
      expect(p).toBeInstanceOf(OllamaProvider)
      await p.embedQuery('Q')
      await p.embedPassages(['P'])
      expect(sent).toEqual([`${want.q}Q`, `${want.p}P`])
      expect(p.maxInputTokens).toBe(want.t)
    }
  })

  it('openai sends dimensions for text-embedding-3 only, voyage always; windows as 0.9.1', () => {
    expect(envModelProfile('openai', 'text-embedding-3-small', 1536)).toMatchObject({
      options: { send_dimensions: true },
      max_input_tokens: 8191,
      family: 'text-embedding-3-small',
      catalog_key: 'openai/text-embedding-3-small',
    })
    expect(envModelProfile('openai', 'text-embedding-ada-002', 1536)).toMatchObject({
      options: {},
      max_input_tokens: 8191,
      family: null,
      catalog_key: null,
    })
    expect(envModelProfile('voyage', 'voyage-code-3', 1024)).toMatchObject({
      options: { send_dimensions: true },
      max_input_tokens: 32000,
    })
  })
})

describe('buildSnapshot', () => {
  it('from env alone gives the 0.9.1 tags, windows and default', () => {
    const config: RegistryConfig = {
      ...OLLAMA,
      SPOOR_EMBEDDING_DEFAULT: 'ollama',
      SPOOR_OPENAI_API_KEY: 'k',
      SPOOR_VOYAGE_API_KEY: 'v',
      SPOOR_VOYAGE_EMBED_MODEL: 'voyage-3.5',
      SPOOR_VOYAGE_EMBED_DIMS: 1024,
    }
    const snap = buildSnapshot({ generation: '', providers: [], models: [], defaultModel: null }, ctx(config))
    const got = [...snap.byTag.values()].map((p) => [p.name, p.tag, p.maxInputTokens])
    expect(got).toEqual([
      ['local', LOCAL_TAG, 512],
      ['openai', 'openai:text-embedding-3-small/1536', 8191],
      ['voyage', 'voyage:voyage-3.5/1024', 32000],
      ['ollama', 'ollama:embeddinggemma/768', 2048],
    ])
    expect(snap.defaultModel.tag).toBe('ollama:embeddinggemma/768')
    for (const p of snap.byTag.values()) expect(snap.defaultByProvider.get(p.name)).toBe(p)
    expect(snap.warnings).toEqual([])
    expect(
      createEmbeddingRegistry(config)
        .list()
        .map((p) => p.tag),
    ).toEqual([...snap.byTag.keys()])
  })

  it('reuses an object whose inputs did not change; a new secret_enc gives a new one', () => {
    const c = ctx(base)
    const binding = { providerId: 'openai', kind: 'openai', origin: 'https://api.openai.com:443' }
    const enc1 = secrets.seal(binding, 'sk-1')
    const m = modelRow('openai', 'text-embedding-3-small', 1536)
    const r1 = rows({
      providers: [
        ...localRows().providers,
        providerRow('openai', { secret_enc: enc1, default_model_id: m.id }),
      ],
      models: [...localRows().models, m],
    })
    const s1 = buildSnapshot(r1, c)
    const s2 = buildSnapshot({ ...r1, generation: 'g2' }, c, s1)
    expect(s2.byTag.get(m.tag)).toBe(s1.byTag.get(m.tag))
    expect(s2.byTag.get(LOCAL_TAG)).toBe(s1.byTag.get(LOCAL_TAG))
    // a label change is not an input
    const s3 = buildSnapshot({ ...r1, models: [...localRows().models, { ...m, label: 'renamed' }] }, c, s2)
    expect(s3.byTag.get(m.tag)).toBe(s1.byTag.get(m.tag))
    const enc2 = secrets.seal(binding, 'sk-2')
    const s4 = buildSnapshot(
      {
        ...r1,
        providers: [
          ...localRows().providers,
          providerRow('openai', { secret_enc: enc2, default_model_id: m.id }),
        ],
      },
      c,
      s3,
    )
    expect(s4.byTag.get(m.tag)).not.toBe(s1.byTag.get(m.tag))
    expect(s4.byTag.get(LOCAL_TAG)).toBe(s1.byTag.get(LOCAL_TAG))
  })

  it('a stored key that cannot be opened makes its models unusable but assignable, and it stays the default', () => {
    const binding = { providerId: 'openai', kind: 'openai', origin: 'https://api.openai.com:443' }
    const enc = secrets.seal(binding, 'sk-1')
    const m = modelRow('openai', 'text-embedding-3-small', 1536)
    const r = rows({
      providers: [
        ...localRows().providers,
        providerRow('openai', { secret_enc: enc, default_model_id: m.id }),
      ],
      models: [...localRows().models, m],
      defaultModel: m.tag,
    })
    const snap = buildSnapshot(r, ctx(base, {}, { secrets: noKey }))
    const d = snap.defaultModel
    expect(d.tag).toBe(m.tag)
    expect(d).toBeInstanceOf(UnusableModel)
    expect((d as UnusableModel).state).toBe('secret_unavailable')
    expect(snap.unusable.get(m.tag)?.kind).toBe('secret_unavailable')
    expect(snap.warnings.map((w) => w.code)).toContain('default_unusable')
    // a key sealed for another provider id does not open here (the AAD binds id, kind and origin)
    const other = secrets.seal({ ...binding, providerId: 'openai-2' }, 'sk-1')
    const s2 = buildSnapshot(
      {
        ...r,
        providers: [
          ...localRows().providers,
          providerRow('openai', { secret_enc: other, default_model_id: m.id }),
        ],
      },
      ctx(base),
    )
    expect(s2.unusable.get(m.tag)?.kind).toBe('secret_unavailable')
    // and with the right key the real class is built
    const s3 = buildSnapshot(r, ctx(base))
    expect(s3.byTag.get(m.tag)).not.toBeInstanceOf(UnusableModel)
    expect(s3.unusable.size).toBe(0)
  })

  it('an unusable stub embeds nothing and never blocks readiness', async () => {
    const stub = new UnusableModel(modelRow('openai', 'x', 8), 'secret_unavailable', 'no API key is set')
    await expect(stub.ready()).resolves.toBeUndefined()
    await expect(stub.embedQuery('q')).rejects.toMatchObject({ kind: 'secret_unavailable' })
    expect(stub.countTokens('abc')).toBeGreaterThanOrEqual(3)
  })

  it('skips a row with an unsafe tag and lists it as invalid_tag', () => {
    const bad = modelRow('ollama', "x'; DROP TABLE chunks; --", 8)
    const snap = buildSnapshot(
      rows({
        providers: [...localRows().providers, providerRow('ollama', { config: { base_url: 'http://o:1' } })],
        models: [...localRows().models, bad],
      }),
      ctx(base),
    )
    expect(snap.byTag.has(bad.tag)).toBe(false)
    expect(snap.unusable.get(bad.tag)?.kind).toBe('invalid_tag')
    expect(snap.warnings.map((w) => w.code)).toContain('invalid_tag')
  })

  it('models of a disabled provider are not served; env enables its provider whatever the row says', () => {
    const m = modelRow('ollama', 'bge-m3', 1024)
    const r = rows({
      providers: [
        ...localRows().providers,
        providerRow('ollama', { enabled: false, config: { base_url: 'http://o:1' }, default_model_id: m.id }),
      ],
      models: [...localRows().models, m],
    })
    const off = buildSnapshot(r, ctx(base))
    expect(off.byTag.has(m.tag)).toBe(false)
    expect(off.unusable.get(m.tag)?.kind).toBe('disabled_provider')
    expect(off.defaultByProvider.has('ollama')).toBe(false)
    const on = buildSnapshot(r, ctx(OLLAMA, { SPOOR_OLLAMA_URL: 'http://ollama:11434' }))
    expect(on.byTag.has(m.tag)).toBe(true)
    // the env URL wins over the stored one
    expect(on.providers.get('ollama')?.config.base_url).toBe('http://ollama:11434')
  })

  it("a provider's default: env names it > the stored default > the env model", () => {
    const env = modelRow('ollama', 'embeddinggemma', 768, { origin: 'env' })
    const other = modelRow('ollama', 'bge-m3', 1024)
    const providers = (def: string | null) => [
      ...localRows().providers,
      providerRow('ollama', { config: { base_url: 'http://o:1' }, default_model_id: def }),
    ]
    const models = [...localRows().models, env, other]
    const raw = { SPOOR_OLLAMA_URL: 'http://ollama:11434' }
    // no stored default: the env model (the built-in layer)
    expect(
      buildSnapshot(rows({ providers: providers(null), models }), ctx(OLLAMA, raw)).defaultByProvider.get(
        'ollama',
      )?.tag,
    ).toBe(env.tag)
    // the admin chose another default and env does not name a model: the admin's choice
    expect(
      buildSnapshot(rows({ providers: providers(other.id), models }), ctx(OLLAMA, raw)).defaultByProvider.get(
        'ollama',
      )?.tag,
    ).toBe(other.tag)
    // env names the model: env wins, the stored choice is kept for when the variable goes
    expect(
      buildSnapshot(
        rows({ providers: providers(other.id), models }),
        ctx(OLLAMA, { ...raw, SPOOR_OLLAMA_EMBED_MODEL: 'embeddinggemma' }),
      ).defaultByProvider.get('ollama')?.tag,
    ).toBe(env.tag)
  })

  it('an env model without a stored row is served from env; a tag owned by another provider is env_conflict', () => {
    const raw = { SPOOR_OLLAMA_URL: 'http://ollama:11434' }
    const s1 = buildSnapshot(rows(), ctx(OLLAMA, raw))
    expect(s1.byTag.get('ollama:embeddinggemma/768')).toBeInstanceOf(OllamaProvider)
    expect(s1.models.get('ollama:embeddinggemma/768')?.origin).toBe('env')

    const foreign = modelRow('lmstudio', 'embeddinggemma', 768, {
      kind: 'openai_compatible',
      tag: 'ollama:embeddinggemma/768',
    })
    const s2 = buildSnapshot(
      rows({
        providers: [
          ...localRows().providers,
          providerRow('lmstudio', { kind: 'openai_compatible', config: { base_url: 'http://lm:1234' } }),
        ],
        models: [...localRows().models, foreign],
      }),
      ctx(OLLAMA, raw),
    )
    expect(s2.providers.get('ollama')?.unusable?.kind).toBe('env_conflict')
    expect(s2.defaultByProvider.has('ollama')).toBe(false)
    expect(s2.warnings.map((w) => w.code)).toContain('env_conflict')
  })

  it('a kind this version cannot build, or a row its class cannot represent, is an unusable error model', () => {
    const cf = modelRow('cf', '@cf/baai/bge-m3', 1024, { kind: 'cloudflare' })
    // a row whose tag is not what its fields give (manual SQL): never served under the wrong tag
    const variant = modelRow('ollama', 'bge-m3', 1024, { tag: 'ollama:bge-m3@v2/1024' })
    const snap = buildSnapshot(
      rows({
        providers: [
          ...localRows().providers,
          providerRow('cf', { kind: 'cloudflare', config: { account_id: 'a'.repeat(32) }, secret_enc: null }),
          providerRow('ollama', { config: { base_url: 'http://o:1' } }),
        ],
        models: [...localRows().models, cf, variant],
      }),
      ctx(base),
    )
    // no key for cloudflare: secret_unavailable first
    expect(snap.unusable.get(cf.tag)?.kind).toBe('secret_unavailable')
    expect(snap.unusable.get(variant.tag)).toEqual({
      kind: 'error',
      message: 'the model row does not match its provider class',
    })
    expect((snap.byTag.get(variant.tag) as UnusableModel).state).toBe('error')
  })

  it('the instance default: SPOOR_EMBEDDING_DEFAULT > instance_settings > local; a missing one falls back with a warning', () => {
    const m = modelRow('ollama', 'bge-m3', 1024)
    const r = rows({
      providers: [
        ...localRows().providers,
        providerRow('ollama', { config: { base_url: 'http://o:1' }, default_model_id: m.id }),
      ],
      models: [...localRows().models, m],
    })
    expect(buildSnapshot(r, ctx(base)).defaultModel.tag).toBe(LOCAL_TAG)
    expect(buildSnapshot({ ...r, defaultModel: m.tag }, ctx(base)).defaultModel.tag).toBe(m.tag)
    const gone = buildSnapshot({ ...r, defaultModel: 'ollama:gone/8' }, ctx(base))
    expect(gone.defaultModel.tag).toBe(LOCAL_TAG)
    expect(gone.warnings.map((w) => w.code)).toEqual(['default_unusable'])
    const envDefault = buildSnapshot(
      { ...r, defaultModel: LOCAL_TAG },
      ctx({ ...OLLAMA, SPOOR_EMBEDDING_DEFAULT: 'ollama' }, { SPOOR_OLLAMA_URL: 'http://o:1' }),
    )
    // env names the provider; its default is the stored default model (env does not name a model)
    expect(envDefault.defaultModel.tag).toBe(m.tag)
    expect(buildSnapshot(r, ctx({ ...base, SPOOR_EMBEDDING_DEFAULT: 'local' })).defaultModel.tag).toBe(
      LOCAL_TAG,
    )
  })

  it('the build function is injectable and its failure is contained', () => {
    const boom: BuildProvider = () => {
      throw new Error('boom')
    }
    const snap = buildSnapshot(rows(), ctx(base, {}, { build: boom }), undefined, silent)
    expect(snap.defaultModel).toBeInstanceOf(UnusableModel)
    expect(snap.defaultModel.tag).toBe(LOCAL_TAG)
  })
})

describe('DynamicEmbeddingRegistry before its first reload', () => {
  const reg = new DynamicEmbeddingRegistry({
    db: {} as never,
    config: { ...OLLAMA, SPOOR_OPENAI_API_KEY: 'k' },
    secrets,
    logger: silent,
    rawEnv: { SPOOR_OLLAMA_URL: 'http://ollama:11434' },
  })

  it('serves the env-only snapshot, with forSettings as section 10.3', () => {
    expect(reg.generation).toBe('')
    expect(reg.defaultProvider.tag).toBe(LOCAL_TAG)
    expect(reg.forSettings({ embedding: { provider: 'ollama' } })?.tag).toBe('ollama:embeddinggemma/768')
    expect(
      reg.forSettings({ embedding: { provider: 'ollama', model: 'ollama:embeddinggemma/768' } })?.tag,
    ).toBe('ollama:embeddinggemma/768')
    expect(
      reg.forSettings({ embedding: { provider: 'openai', model: 'ollama:embeddinggemma/768' } }),
    ).toBeUndefined()
    expect(reg.forSettings({ embedding: { provider: 'voyage' } })).toBeUndefined()
    expect(modelForSettings(reg, {})?.tag).toBe(LOCAL_TAG)
    expect(
      reg
        .list()
        .map((p) => p.name)
        .sort(),
    ).toEqual(['local', 'ollama', 'openai'])
    expect(reg.stateOf(LOCAL_TAG)).toBeNull()
  })

  it('names SPOOR_EMBEDDING_DEFAULT when it points at a provider nobody configured', () => {
    expect(reg.missingEnvDefault()).toBeNull()
    const r = new DynamicEmbeddingRegistry({
      db: {} as never,
      config: { ...base, SPOOR_EMBEDDING_DEFAULT: 'lmstudio' },
      secrets,
      logger: silent,
      rawEnv: {},
    })
    expect(r.missingEnvDefault()).toMatch(/SPOOR_EMBEDDING_DEFAULT names embedding provider "lmstudio"/)
    expect(r.defaultProvider.tag).toBe(LOCAL_TAG)
  })
})
