import { describe, expect, it } from 'vitest'
import {
  baseUrlSchema,
  embeddingRetryRequest,
  modelCreateRequest,
  modelPatchRequest,
  providerCreateRequest,
  providerPatchRequest,
  providerSecretSchema,
  unknownConfigFields,
} from './embedding.js'

describe('embedding API schemas', () => {
  it('secrets: trimmed printable ASCII without spaces, at most 4 KiB', () => {
    expect(providerSecretSchema.parse('  sk-abc  ')).toBe('sk-abc')
    for (const bad of ['', '   ', 'sk abc', 'sk\nabc', 'ключ', 'x'.repeat(4097)])
      expect(providerSecretSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
  })

  it('base_url: http(s) only, no credentials, query or fragment; trailing slashes stripped', () => {
    expect(baseUrlSchema.parse('http://ollama:11434/')).toBe('http://ollama:11434')
    expect(baseUrlSchema.parse('https://openrouter.ai/api/v1//')).toBe('https://openrouter.ai/api/v1')
    for (const bad of [
      'ftp://x',
      'http://u:p@host',
      'http://host/?a=1',
      'http://host/#x',
      'not a url',
      `http://h/${'a'.repeat(300)}`,
    ])
      expect(baseUrlSchema.safeParse(bad).success, bad).toBe(false)
  })

  it('provider create: per-kind fields, required fields, reserved ids, no local', () => {
    expect(
      providerCreateRequest.safeParse({
        id: 'lmstudio',
        kind: 'openai_compatible',
        config: { base_url: 'http://lm:1234/v1' },
      }).success,
    ).toBe(true)
    expect(providerCreateRequest.safeParse({ id: 'openai', kind: 'openai', secret: 'sk-x' }).success).toBe(
      true,
    )
    // reserved id for another kind
    expect(
      providerCreateRequest.safeParse({
        id: 'ollama',
        kind: 'openai_compatible',
        config: { base_url: 'http://x' },
      }).success,
    ).toBe(false)
    expect(providerCreateRequest.safeParse({ id: 'local', kind: 'local' }).success).toBe(false)
    // missing required field, field of another kind
    expect(providerCreateRequest.safeParse({ id: 'ollama', kind: 'ollama' }).success).toBe(false)
    expect(
      providerCreateRequest.safeParse({
        id: 'cf',
        kind: 'cloudflare',
        config: { account_id: 'a'.repeat(32), base_url: 'https://x' },
      }).success,
    ).toBe(false)
    expect(
      providerCreateRequest.safeParse({ id: 'cf', kind: 'cloudflare', config: { account_id: 'nothex' } })
        .success,
    ).toBe(false)
    expect(unknownConfigFields('ollama', { account_id: 'a'.repeat(32), base_url: 'http://x' })).toEqual([
      'config.account_id',
    ])
  })

  it('provider patch: a secret is set with a string, cleared with null, kept when absent', () => {
    expect(providerPatchRequest.parse({ secret: null })).toEqual({ secret: null })
    expect(providerPatchRequest.parse({ label: 'GPU box' })).toEqual({ label: 'GPU box' })
    expect(providerPatchRequest.safeParse({ kind: 'openai' }).success).toBe(false)
  })

  it('model create: catalog key or model name, never both or neither', () => {
    expect(modelCreateRequest.safeParse({ provider: 'ollama', catalog_key: 'ollama/bge-m3' }).success).toBe(
      true,
    )
    expect(
      modelCreateRequest.safeParse({ provider: 'lmstudio', model: 'nomic-embed', variant: 'v2' }).success,
    ).toBe(true)
    expect(modelCreateRequest.safeParse({ provider: 'ollama' }).success).toBe(false)
    expect(
      modelCreateRequest.safeParse({ provider: 'ollama', catalog_key: 'ollama/bge-m3', model: 'bge-m3' })
        .success,
    ).toBe(false)
    expect(modelCreateRequest.safeParse({ provider: 'x', model: 'm', dims: 2001 }).success).toBe(false)
    expect(modelCreateRequest.safeParse({ provider: 'x', model: 'm', variant: 'V2' }).success).toBe(false)
    expect(modelCreateRequest.safeParse({ provider: 'x', model: 'm', options: { nope: 1 } }).success).toBe(
      false,
    )
  })

  it('model patch: only label and enabled; the identity is immutable', () => {
    expect(modelPatchRequest.safeParse({ enabled: false }).success).toBe(true)
    expect(modelPatchRequest.safeParse({}).success).toBe(false)
    expect(modelPatchRequest.safeParse({ dims: 512 }).success).toBe(false)
  })

  it('retry needs at least one filter', () => {
    expect(embeddingRetryRequest.safeParse({}).success).toBe(false)
    expect(embeddingRetryRequest.safeParse({ model: 'ollama:embeddinggemma/768' }).success).toBe(true)
  })
})
