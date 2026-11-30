/**
 * The runtime dedupe and recall defaults follow the project's model row (ADR-0072, embedding-providers.md section
 * 6.2): kind, family, width and prompts decide, as on the admin page's "calibrated" flag. Without a row (env-only
 * registries, a tag left over in data) the tag alone decides, as in 0.9.1.
 */
import { SETTINGS_DEFAULTS } from '@spoor/shared'
import { describe, expect, it } from 'vitest'
import { envModelRow, type ModelRow } from '../search/providers/registry.js'
import { RecallService } from '../search/recall.js'
import type { SearchService } from '../search/service.js'
import { resolveSettings } from './service.js'

const rows = (...list: ModelRow[]) => ({
  modelRow: (tag: string) => list.find((m) => m.tag === tag),
})

const gemma512 = envModelRow('ollama', 'embeddinggemma', 512)
const gemma768 = envModelRow('ollama', 'embeddinggemma', 768)
const gemmaNoPrompts: ModelRow = {
  ...envModelRow('ollama', 'embeddinggemma', 768),
  provider_id: 'ollama-2',
  tag: 'ollama-2:embeddinggemma/768',
  query_prefix: '',
  passage_prefix: '',
}

describe('dedupe defaults at runtime', () => {
  it('ollama:embeddinggemma/512 gets the general defaults: its width was never measured', () => {
    expect(gemma512.tag).toBe('ollama:embeddinggemma/512')
    const s = resolveSettings({}, gemma512.tag, rows(gemma512))
    expect(s.dedupe).toEqual(SETTINGS_DEFAULTS.dedupe)
  })

  it('an embeddinggemma row without the measured prompts gets the general defaults', () => {
    const s = resolveSettings({}, gemmaNoPrompts.tag, rows(gemmaNoPrompts))
    expect(s.dedupe).toEqual(SETTINGS_DEFAULTS.dedupe)
  })

  it('the measured configuration keeps its values (the 0.9.1 env model at 768)', () => {
    const s = resolveSettings({}, gemma768.tag, rows(gemma768))
    expect(s.dedupe).toEqual({ threshold: 0.75, related_min_cos: 0.5, refuse_threshold: 0.9 })
  })

  it('a 0.9.1 env embeddinggemma under its hf.co name keeps the measured values', () => {
    const hf = envModelRow('ollama', 'hf.co/org/EmbeddingGemma:300m', 768)
    expect(resolveSettings({}, hf.tag, rows(hf)).dedupe.refuse_threshold).toBe(0.9)
  })

  it('without a row the tag alone decides, as in 0.9.1', () => {
    expect(resolveSettings({}, gemma512.tag, rows()).dedupe.refuse_threshold).toBe(0.9)
    expect(resolveSettings({}, gemma512.tag).dedupe.refuse_threshold).toBe(0.9)
  })

  it('a value the admin set still wins', () => {
    const s = resolveSettings({ dedupe: { threshold: 0.8 } }, gemma768.tag, rows(gemma768))
    expect(s.dedupe).toEqual({ threshold: 0.8, related_min_cos: 0.5, refuse_threshold: 0.9 })
  })
})

describe('recall floor at runtime', () => {
  const floorFor = async (registry: ReturnType<typeof rows>, tag: string) => {
    let minCos: ((tag: string) => number | null) | undefined
    const search = {
      modelRow: registry.modelRow,
      search: async (q: { minCos?: (tag: string) => number | null }) => {
        minCos = q.minCos
        return { hits: [] }
      },
    } as unknown as SearchService
    await new RecallService(search).recall({ projectId: 'p', query: 'q' })
    return minCos?.(tag)
  }

  it('follows the model row: no floor for embeddinggemma at 512, 0.45 at the measured 768', async () => {
    expect(await floorFor(rows(gemma512), gemma512.tag)).toBeNull()
    expect(await floorFor(rows(gemma768), gemma768.tag)).toBe(0.45)
    expect(await floorFor(rows(), gemma512.tag)).toBe(0.45) // no row: 0.9.1's name rule
  })
})
