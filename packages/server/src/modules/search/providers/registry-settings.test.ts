import { EMBEDDING_TAG_RE } from '@spoor/shared'
import { describe, expect, it } from 'vitest'
import { FakeEmbeddingProvider, StaticEmbeddingRegistry } from '../../../../test/ports.js'
import { createEmbeddingRegistry, modelForSettings, providerForSettings } from './registry.js'
import { TAG_RE } from './util.js'

// The S0b interface change (embedding-providers.md sections 4.1 and 10.3): `generation` and `forSettings`.
const config = {
  SPOOR_MODEL_DIR: '/nonexistent',
  SPOOR_EMBED_THREADS: 2,
  SPOOR_EMBEDDING_DEFAULT: 'local' as const,
  SPOOR_OPENAI_API_KEY: 'k',
  SPOOR_OPENAI_EMBED_MODEL: 'text-embedding-3-small',
  SPOOR_OPENAI_EMBED_DIMS: 1536,
  SPOOR_VOYAGE_API_KEY: undefined,
  SPOOR_VOYAGE_EMBED_MODEL: undefined,
  SPOOR_VOYAGE_EMBED_DIMS: undefined,
  SPOOR_OLLAMA_URL: 'http://ollama:11434',
  SPOOR_OLLAMA_EMBED_MODEL: 'embeddinggemma',
  SPOOR_OLLAMA_EMBED_DIMS: 768,
}

describe('EmbeddingRegistry.forSettings', () => {
  const r = createEmbeddingRegistry(config)

  it('without a model: the provider default, as 0.9.1', () => {
    expect(r.forSettings({ embedding: { provider: 'ollama' } })?.tag).toBe('ollama:embeddinggemma/768')
    expect(r.forSettings({})?.name).toBe('local')
    expect(r.forSettings({ embedding: { provider: 'voyage' } })).toBeUndefined() // not enabled
  })

  it('a pinned model must be a model of the provider the settings name', () => {
    expect(
      r.forSettings({ embedding: { provider: 'ollama', model: 'ollama:embeddinggemma/768' } })?.tag,
    ).toBe('ollama:embeddinggemma/768')
    expect(
      r.forSettings({ embedding: { provider: 'openai', model: 'ollama:embeddinggemma/768' } }),
    ).toBeUndefined()
    expect(r.forSettings({ embedding: { provider: 'ollama', model: 'ollama:bge-m3/1024' } })).toBeUndefined()
  })

  it('providerForSettings falls back to the instance default', () => {
    expect(
      providerForSettings(r, { embedding: { provider: 'ollama', model: 'ollama:bge-m3/1024' } }).name,
    ).toBe('local')
    expect(providerForSettings(r, { embedding: { provider: 'openai' } }).name).toBe('openai')
  })

  it('the static test registry resolves the same way', () => {
    const a = new FakeEmbeddingProvider({ model: 'a' })
    const b = new FakeEmbeddingProvider({ model: 'b' })
    const s = new StaticEmbeddingRegistry(a, [b])
    expect(s.forSettings({ embedding: { provider: 'local', model: b.tag } })).toBe(b)
    expect(s.forSettings({ embedding: { provider: 'local' } })).toBe(a)
    expect(modelForSettings(s, { embedding: { provider: 'ollama', model: b.tag } })).toBeUndefined()
  })
})

describe('EmbeddingRegistry.generation', () => {
  it('is fixed for an env-built registry and differs between registries', () => {
    const a = createEmbeddingRegistry(config)
    const b = createEmbeddingRegistry(config)
    expect(a.generation).toBe(a.generation)
    expect(a.generation).not.toBe(b.generation)
    expect(typeof a.generation).toBe('string')
  })
})

describe('one tag pattern', () => {
  it('the server’s assertSafeTag pattern equals EMBEDDING_TAG_RE of @spoor/shared', () => {
    expect(TAG_RE.source).toBe(EMBEDDING_TAG_RE.source)
    expect(TAG_RE.flags).toBe(EMBEDDING_TAG_RE.flags)
  })
})
