import { describe, expect, it } from 'vitest'
import {
  JUDGE_SETTINGS_DEFAULTS,
  judgeProviderPutRequest,
  judgeSettingsSchema,
  judgeTestRequest,
  judgeVerdictSchema,
  resolveJudgeSettings,
} from './judge.js'

describe('judgeVerdictSchema', () => {
  it('accepts a related verdict with a kind and an unrelated one without', () => {
    expect(
      judgeVerdictSchema.safeParse({ verdict: 'related', kind: 'refines', reason: 'same topic' }).success,
    ).toBe(true)
    expect(judgeVerdictSchema.safeParse({ verdict: 'related', kind: null, reason: '' }).success).toBe(true)
    expect(judgeVerdictSchema.safeParse({ verdict: 'unrelated', kind: null, reason: 'no' }).success).toBe(
      true,
    )
  })

  it('drops anything else: extra keys, an unknown kind, conflicts_with, a long reason, an unrelated kind', () => {
    const ok = { verdict: 'related', kind: 'supports', reason: 'x' }
    expect(judgeVerdictSchema.safeParse({ ...ok, extra: 1 }).success).toBe(false)
    expect(judgeVerdictSchema.safeParse({ ...ok, kind: 'conflicts_with' }).success).toBe(false)
    expect(judgeVerdictSchema.safeParse({ ...ok, kind: 'other' }).success).toBe(false)
    expect(judgeVerdictSchema.safeParse({ ...ok, verdict: 'maybe' }).success).toBe(false)
    expect(judgeVerdictSchema.safeParse({ ...ok, reason: 'x'.repeat(201) }).success).toBe(false)
    expect(judgeVerdictSchema.safeParse({ ...ok, reason: 'x'.repeat(200) }).success).toBe(true)
    expect(judgeVerdictSchema.safeParse({ ...ok, verdict: 'unrelated' }).success).toBe(false)
    expect(judgeVerdictSchema.safeParse({ verdict: 'related', kind: 'refines' }).success).toBe(false)
  })
})

describe('judge settings', () => {
  it('has the agreed defaults and ranges', () => {
    expect(judgeSettingsSchema.parse({})).toEqual({
      max_calls_per_day: 200,
      max_input_chars: 1500,
      top_k_per_item: 3,
      min_cos: 0.7,
    })
    expect(judgeSettingsSchema.safeParse({ max_calls_per_day: -1 }).success).toBe(false)
    expect(judgeSettingsSchema.safeParse({ top_k_per_item: 0 }).success).toBe(false)
    expect(judgeSettingsSchema.safeParse({ nope: 1 }).success).toBe(false)
    expect(judgeSettingsSchema.parse({ max_calls_per_day: 0 }).max_calls_per_day).toBe(0)
  })

  it('reads a bad stored value field by field', () => {
    expect(resolveJudgeSettings(null)).toEqual(JUDGE_SETTINGS_DEFAULTS)
    expect(resolveJudgeSettings({ max_calls_per_day: 50, top_k_per_item: 99, min_cos: 0.8 })).toEqual({
      ...JUDGE_SETTINGS_DEFAULTS,
      max_calls_per_day: 50,
      min_cos: 0.8,
    })
  })
})

describe('judgeProviderPutRequest', () => {
  const base = { model: 'm', enabled: true }
  it('needs a URL for openai_compatible and ollama, refuses one for anthropic', () => {
    expect(judgeProviderPutRequest.safeParse({ ...base, kind: 'openai_compatible' }).success).toBe(false)
    expect(judgeProviderPutRequest.safeParse({ ...base, kind: 'ollama' }).success).toBe(false)
    expect(
      judgeProviderPutRequest.safeParse({ ...base, kind: 'ollama', base_url: 'http://gpu:11434' }).success,
    ).toBe(true)
    expect(judgeProviderPutRequest.safeParse({ ...base, kind: 'anthropic' }).success).toBe(true)
    expect(
      judgeProviderPutRequest.safeParse({ ...base, kind: 'anthropic', base_url: 'https://x.example' })
        .success,
    ).toBe(false)
  })

  it('takes the model as free text, refuses other schemes, and distinguishes absent from null secret', () => {
    expect(
      judgeProviderPutRequest.safeParse({ ...base, kind: 'anthropic', model: 'some-future-model' }).success,
    ).toBe(true)
    expect(judgeProviderPutRequest.safeParse({ ...base, kind: 'anthropic', model: '' }).success).toBe(false)
    expect(
      judgeProviderPutRequest.safeParse({ ...base, kind: 'ollama', base_url: 'ftp://x/y' }).success,
    ).toBe(false)
    const keep = judgeProviderPutRequest.parse({ ...base, kind: 'anthropic' })
    expect('secret' in keep).toBe(false)
    expect(judgeProviderPutRequest.parse({ ...base, kind: 'anthropic', secret: null }).secret).toBeNull()
    expect(judgeProviderPutRequest.safeParse({ ...base, kind: 'anthropic', secret: 'short' }).success).toBe(
      false,
    )
  })

  it('has a test request with every field optional', () => {
    expect(judgeTestRequest.parse({})).toEqual({})
    expect(judgeTestRequest.safeParse({ nope: 1 }).success).toBe(false)
  })
})
