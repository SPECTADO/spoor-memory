/**
 * `buildProvider` for every kind (embedding-providers.md sections 4.2 and 6.5): the row-built classes of
 * Cloudflare, Gemini and OpenAI-compatible providers, a row the class refuses listed as an unusable `error` with
 * the class's own text, and `secretBinding` (section 9.2).
 */
import { describe, expect, it } from 'vitest'
import { createSecrets } from '../../../lib/secrets.js'
import { CloudflareProvider } from './cloudflare.js'
import { embeddingEnv } from './env.js'
import { GeminiProvider } from './gemini.js'
import { OpenAICompatibleProvider } from './openai-compatible.js'
import {
  buildProvider,
  buildSnapshot,
  type ConfigRows,
  type ModelRow,
  type ProviderRow,
  type RegistryConfig,
  secretBinding,
  UnusableModel,
} from './registry.js'

const config: RegistryConfig = {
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
  SPOOR_MODEL_DIR: '/tmp/models',
  SPOOR_EMBED_THREADS: 1,
}

const KEY = 'cd'.repeat(32)
const secrets = createSecrets({ current: KEY })

function provider(
  id: string,
  kind: ProviderRow['kind'],
  cfg: ProviderRow['config'],
  secret?: string,
): ProviderRow {
  const binding = secretBinding({ id, kind, config: cfg })
  return {
    id,
    kind,
    label: '',
    enabled: true,
    config: cfg,
    secret_enc: secret && binding ? secrets.seal(binding, secret) : null,
    default_model_id: null,
  }
}

function model(
  p: string,
  kind: ModelRow['kind'],
  name: string,
  dims: number,
  over: Partial<ModelRow> = {},
): ModelRow {
  const variant = over.variant ?? ''
  return {
    id: `${p}-${name}`,
    provider_id: p,
    kind,
    tag: `${p}:${name}${variant ? `@${variant}` : ''}/${dims}`,
    model: name,
    variant,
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

const ACCOUNT = 'a'.repeat(32)

function snapshot(providers: ProviderRow[], models: ModelRow[]) {
  const rows: ConfigRows = { generation: 'g', providers, models, defaultModel: null }
  return buildSnapshot(rows, {
    env: embeddingEnv(config, {}),
    secrets,
    build: buildProvider,
    local: { modelDir: '/tmp/models', threads: 1 },
  })
}

describe('buildProvider for every kind', () => {
  it('builds Cloudflare, Gemini and OpenAI-compatible models from their rows and stored keys', () => {
    const rows: ConfigRows = {
      generation: 'g',
      providers: [
        provider('cf', 'cloudflare', { account_id: ACCOUNT }, 'cf-token-123456'),
        provider('gem', 'gemini', {}, 'AIza-test-key-123'),
        provider('lm', 'openai_compatible', { base_url: 'http://lm:1234/v1' }),
      ],
      models: [
        model('cf', 'cloudflare', '@cf/baai/bge-m3', 1024),
        model('gem', 'gemini', 'gemini-embedding-001', 768),
        model('lm', 'openai_compatible', 'nomic', 768),
      ],
      defaultModel: null,
    }
    const snap = buildSnapshot(rows, {
      env: embeddingEnv(config, {}),
      secrets,
      build: buildProvider,
      local: { modelDir: '/tmp/models', threads: 1 },
    })
    expect(snap.byTag.get('cf:@cf/baai/bge-m3/1024')).toBeInstanceOf(CloudflareProvider)
    expect(snap.byTag.get('gem:gemini-embedding-001/768')).toBeInstanceOf(GeminiProvider)
    const lm = snap.byTag.get('lm:nomic/768')
    expect(lm).toBeInstanceOf(OpenAICompatibleProvider)
    expect(lm?.kind).toBe('openai_compatible')
    expect(lm?.hostClass).toBe('self_hosted')
    expect(snap.unusable.size).toBe(0)
    // the secret never ends up in a serialised object
    expect(JSON.stringify([...snap.byTag.values()])).not.toContain('cf-token-123456')
  })

  it('a row its class refuses is an unusable error with the class text', () => {
    const snap = buildSnapshot(
      {
        generation: 'g',
        providers: [provider('cf', 'cloudflare', { account_id: 'not-hex' }, 'cf-token-123456')],
        models: [model('cf', 'cloudflare', '@cf/baai/bge-m3', 1024)],
        defaultModel: null,
      },
      {
        env: embeddingEnv(config, {}),
        secrets,
        build: buildProvider,
        local: { modelDir: '/tmp', threads: 1 },
      },
    )
    const tag = 'cf:@cf/baai/bge-m3/1024'
    expect(snap.byTag.get(tag)).toBeInstanceOf(UnusableModel)
    expect(snap.unusable.get(tag)?.kind).toBe('error')
    expect(snap.unusable.get(tag)?.message).toMatch(/account/i)
  })

  it('a stored key opens only under its own id, kind and origin', () => {
    const p = provider('lm', 'openai_compatible', { base_url: 'http://lm:1234/v1' }, 'k-123456')
    expect(secretBinding(p)).toEqual({
      providerId: 'lm',
      kind: 'openai_compatible',
      origin: 'http://lm:1234',
    })
    expect(secretBinding({ id: 'gem', kind: 'gemini', config: {} })?.origin).toBe(
      'https://generativelanguage.googleapis.com:443',
    )
    expect(secretBinding({ id: 'x', kind: 'openai_compatible', config: {} })).toBeNull()
    // another host: the same ciphertext is unreadable, the model is secret_unavailable
    const moved = { ...p, config: { base_url: 'http://other:1234/v1' } }
    const snap = snapshot([moved], [model('lm', 'openai_compatible', 'nomic', 8)])
    expect(snap.unusable.get('lm:nomic/8')?.kind).toBe('secret_unavailable')
  })
})
