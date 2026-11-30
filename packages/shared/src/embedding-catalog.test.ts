import { describe, expect, it } from 'vitest'
import {
  CLOUDFLARE_MODEL_RE,
  catalogByKey,
  catalogFor,
  EMBEDDING_CATALOG,
  EMBEDDING_TAG_MAX,
  EMBEDDING_TAG_RE,
  embeddingModelOptionsSchema,
  embeddingTag,
  embeddingTagSchema,
  GEMINI_MODEL_RE,
  MODEL_VARIANT_RE,
  modelNameIssue,
  ollamaModelFamily,
  PROVIDER_ID_RE,
  providerIdAllowed,
  providerOfTag,
  UNKNOWN_MODEL_PROFILE,
} from './embedding-catalog.js'
import { defaultsKey } from './settings.js'

/**
 * 0.9.1's `PROFILES` and `UNKNOWN` of packages/server/src/modules/search/providers/ollama.ts, frozen here: env
 * Ollama models are seeded from the catalog in 0.10.0, and must keep exactly these prompts and windows so the
 * upgrade changes neither the vectors nor recall (embedding-providers.md section 19.2 B1).
 */
const PROFILES_091: Record<string, { query: string; passage: string; maxInputTokens: number }> = {
  embeddinggemma: {
    query: 'task: search result | query: ',
    passage: 'title: none | text: ',
    maxInputTokens: 2048,
  },
  'nomic-embed-text': { query: 'search_query: ', passage: 'search_document: ', maxInputTokens: 2048 },
  'nomic-embed-text-v2-moe': { query: 'search_query: ', passage: 'search_document: ', maxInputTokens: 512 },
}

describe('model tags', () => {
  it('EMBEDDING_TAG_RE accepts every 0.9.1 tag shape and refuses SQL-breaking characters', () => {
    for (const ok of [
      'local:Xenova/multilingual-e5-small@q8/384',
      'ollama:embeddinggemma/768',
      'ollama:hf.co/org/EmbeddingGemma:300m/768',
      'openai:text-embedding-3-small/1536',
      'cloudflare:@cf/baai/bge-small-en-v1.5@cls/384',
    ])
      expect(embeddingTagSchema.safeParse(ok).success, ok).toBe(true)
    for (const bad of ["a'b", 'a b', 'a;b', 'a"b', 'a\\b', 'a$b', '', 'x'.repeat(EMBEDDING_TAG_MAX + 1)])
      expect(embeddingTagSchema.safeParse(bad).success, bad).toBe(false)
  })

  it('builds tags the 0.9.1 way and reads the provider prefix', () => {
    expect(embeddingTag('local', 'Xenova/multilingual-e5-small', 'q8', 384)).toBe(
      'local:Xenova/multilingual-e5-small@q8/384',
    )
    expect(embeddingTag('ollama', 'embeddinggemma', '', 768)).toBe('ollama:embeddinggemma/768')
    expect(providerOfTag('lmstudio:nomic/768')).toBe('lmstudio')
    expect(providerOfTag('nonsense')).toBeNull()
    expect(providerOfTag(':x/1')).toBeNull()
  })

  it('provider ids: pattern, and the four built-in ids only for their own kind', () => {
    expect(PROVIDER_ID_RE.test('corp-vllm-gpu')).toBe(true)
    expect(PROVIDER_ID_RE.test('Corp')).toBe(false)
    expect(PROVIDER_ID_RE.test('1abc')).toBe(false)
    expect(PROVIDER_ID_RE.test(`a${'b'.repeat(32)}`)).toBe(false)
    expect(providerIdAllowed('ollama', 'ollama')).toBe(true)
    expect(providerIdAllowed('ollama', 'openai_compatible')).toBe(false)
    expect(providerIdAllowed('openai', 'openai_compatible')).toBe(false)
    expect(providerIdAllowed('lmstudio', 'openai_compatible')).toBe(true)
    expect(providerIdAllowed('ollama-gpu', 'ollama')).toBe(true)
  })

  it('model names: tag characters, no @ but Cloudflare’s prefix, and the per-kind API patterns', () => {
    expect(modelNameIssue('ollama', 'hf.co/org/EmbeddingGemma:300m')).toBeNull()
    expect(modelNameIssue('openai_compatible', 'text-embedding-nomic@v1')).not.toBeNull()
    expect(modelNameIssue('ollama', 'a b')).not.toBeNull()
    expect(modelNameIssue('ollama', 'x'.repeat(161))).not.toBeNull()
    expect(modelNameIssue('cloudflare', '@cf/baai/bge-m3')).toBeNull()
    expect(modelNameIssue('cloudflare', '@cf/baai/../accounts')).not.toBeNull()
    expect(modelNameIssue('cloudflare', '@cf/baai/..')).not.toBeNull()
    expect(modelNameIssue('cloudflare', 'baai/bge-m3')).not.toBeNull()
    expect(modelNameIssue('gemini', 'gemini-embedding-001')).toBeNull()
    expect(modelNameIssue('gemini', 'models/gemini-embedding-001')).not.toBeNull()
    expect(modelNameIssue('gemini', 'gemini:batch')).not.toBeNull()
  })
})

describe('EMBEDDING_CATALOG', () => {
  it('has unique keys, valid tags, widths within the vector columns and windows within the DB CHECK', () => {
    const keys = EMBEDDING_CATALOG.map((e) => e.key)
    expect(new Set(keys).size).toBe(keys.length)
    for (const e of EMBEDDING_CATALOG) {
      expect(e.key.startsWith(`${e.kind}/`), e.key).toBe(true)
      const tag = embeddingTag(e.kind, e.model, e.variant ?? '', e.dims)
      expect(EMBEDDING_TAG_RE.test(tag) && tag.length <= EMBEDDING_TAG_MAX, tag).toBe(true)
      expect(modelNameIssue(e.kind, e.model), e.key).toBeNull()
      expect(MODEL_VARIANT_RE.test(e.variant ?? ''), e.key).toBe(true)
      expect(e.dims >= 1 && e.dims <= 2000, e.key).toBe(true)
      for (const d of e.dims_options ?? []) expect(d >= 1 && d <= 2000, e.key).toBe(true)
      if (e.dims_options) expect(e.dims_options[0], e.key).toBe(e.dims)
      expect(e.max_input_tokens >= 64 && e.max_input_tokens <= 131_072, e.key).toBe(true)
      expect(e.query_prefix.length <= 200 && e.passage_prefix.length <= 200, e.key).toBe(true)
      expect(embeddingModelOptionsSchema.safeParse(e.options ?? {}).success, e.key).toBe(true)
      expect(e.family).toMatch(/^[a-z0-9.-]+$/)
      if (e.kind === 'ollama') expect(e.download_mb, e.key).toBeGreaterThan(0)
      if (e.kind === 'cloudflare') expect(CLOUDFLARE_MODEL_RE.test(e.model), e.key).toBe(true)
      if (e.kind === 'gemini') expect(GEMINI_MODEL_RE.test(e.model), e.key).toBe(true)
    }
    expect(EMBEDDING_CATALOG.some((e) => e.kind === 'openai_compatible')).toBe(false)
    expect(EMBEDDING_CATALOG.some((e) => e.model === '@cf/google/embeddinggemma-300m')).toBe(false)
  })

  it('carries the families of the design table (section 6.1)', () => {
    const fam = Object.fromEntries(EMBEDDING_CATALOG.map((e) => [e.key, e.family]))
    expect(fam).toMatchObject({
      'local/multilingual-e5-small': 'multilingual-e5-small',
      'ollama/embeddinggemma': 'embeddinggemma',
      'ollama/qwen3-embedding-0.6b': 'qwen3-embedding-0.6b',
      'cloudflare/bge-small-en-v1.5': 'bge-small-en-v1.5-cls',
      'cloudflare/embeddinggemma-2': 'embeddinggemma-2',
      'gemini/gemini-embedding-001': 'gemini-embedding-001',
    })
  })

  it('the built-in entry gives the local tag and the measured configuration', () => {
    const e = catalogByKey('local/multilingual-e5-small')
    expect(e && embeddingTag('local', e.model, e.variant ?? '', e.dims)).toBe(
      'local:Xenova/multilingual-e5-small@q8/384',
    )
    expect(e && defaultsKey(null, { ...e })).toBe('local:multilingual-e5-small@384')
  })

  it('the embeddinggemma entry has the prompts its measured defaults were measured with', () => {
    const e = catalogByKey('ollama/embeddinggemma')
    expect(e && defaultsKey(null, { ...e })).toBe('ollama:embeddinggemma@768')
    // another width, or the same family on another kind, is uncalibrated
    expect(e && defaultsKey(null, { ...e, dims: 512 })).toBeNull()
    const cf = catalogByKey('cloudflare/embeddinggemma-2')
    expect(cf && defaultsKey(null, { ...cf })).toBeNull()
  })
})

describe('catalogFor', () => {
  it('prompt parity: Ollama names get exactly 0.9.1’s prompts and window, in every spelling', () => {
    for (const [family, p] of Object.entries(PROFILES_091)) {
      for (const name of [
        family,
        `${family}:latest`,
        `${family}:300m`,
        `hf.co/org/${family}:q8`,
        `registry.example.com/library/${family.toUpperCase()}`,
      ]) {
        expect(ollamaModelFamily(name), name).toBe(family)
        const e = catalogFor('ollama', name)
        expect(e?.family, name).toBe(family)
        expect(
          { query: e?.query_prefix, passage: e?.passage_prefix, maxInputTokens: e?.max_input_tokens },
          name,
        ).toEqual(p)
      }
    }
    expect(catalogFor('ollama', 'hf.co/org/EmbeddingGemma:300m')?.key).toBe('ollama/embeddinggemma')
  })

  it('other catalog Ollama families keep 0.9.1’s passage text (no passage prompt), so stored vectors stay valid', () => {
    for (const e of EMBEDDING_CATALOG.filter((x) => x.kind === 'ollama')) {
      if (PROFILES_091[e.family]) continue
      expect(e.passage_prefix, e.key).toBe(UNKNOWN_MODEL_PROFILE.passage_prefix)
    }
  })

  it('an unknown Ollama model has no entry (no prompt, 512 tokens, as 0.9.1)', () => {
    expect(catalogFor('ollama', 'all-minilm')).toBeUndefined()
    expect(UNKNOWN_MODEL_PROFILE).toEqual({ max_input_tokens: 512, query_prefix: '', passage_prefix: '' })
  })

  it('an exact Ollama name wins over the family', () => {
    expect(catalogFor('ollama', 'qwen3-embedding:0.6b')?.key).toBe('ollama/qwen3-embedding-0.6b')
    expect(catalogFor('ollama', 'nomic-embed-text-v2-moe')?.key).toBe('ollama/nomic-embed-text-v2-moe')
    expect(catalogFor('ollama', 'nomic-embed-text:latest')?.key).toBe('ollama/nomic-embed-text')
  })

  it('other kinds need the exact model name, and never match another kind’s entry', () => {
    expect(catalogFor('openai', 'text-embedding-3-small')?.key).toBe('openai/text-embedding-3-small')
    expect(catalogFor('openai', 'TEXT-EMBEDDING-3-SMALL')).toBeUndefined()
    expect(catalogFor('cloudflare', '@cf/baai/bge-m3')?.key).toBe('cloudflare/bge-m3')
    expect(catalogFor('cloudflare', 'bge-m3')).toBeUndefined()
    expect(catalogFor('openai_compatible', 'text-embedding-3-small')).toBeUndefined()
    expect(catalogFor('gemini', 'gemini-embedding-2')?.key).toBe('gemini/gemini-embedding-2')
  })
})
