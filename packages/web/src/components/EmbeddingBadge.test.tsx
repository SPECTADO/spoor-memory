import { describe, expect, it } from 'vitest'
import { GEMMA_TAG, LOCAL_TAG, projectListEmbeddingFixture } from '../test/embeddingFixtures'
import {
  embeddingErrorText,
  embeddingListState,
  embeddingSummary,
  modelStateText,
  providerText,
} from './EmbeddingBadge'

describe('embeddingListState (embedding-providers.md section 11.4)', () => {
  it('picks one state: re-embedding, failing, parked, pending, else none', () => {
    const e = projectListEmbeddingFixture
    expect(embeddingListState(e({ target: GEMMA_TAG, target_pending: 9, error: true, parked: 1 }))).toEqual({
      kind: 'reembedding',
      left: 9,
    })
    expect(embeddingListState(e({ error: true, parked: 1, pending: 2 }))).toEqual({ kind: 'failing' })
    expect(embeddingListState(e({ parked: 1, pending: 2 }))).toEqual({ kind: 'parked', n: 1 })
    expect(embeddingListState(e({ pending: 2 }))).toEqual({ kind: 'pending', n: 2 })
    expect(embeddingListState(e())).toBeNull()
  })
})

describe('embeddingSummary', () => {
  it('joins label, provider and the dims of the tag; the tooltip shows the target too', () => {
    expect(embeddingSummary(projectListEmbeddingFixture())).toEqual({
      text: 'multilingual-e5-small · Built-in · 384',
      title: LOCAL_TAG,
    })
    expect(embeddingSummary(projectListEmbeddingFixture({ target: GEMMA_TAG })).title).toBe(
      `${LOCAL_TAG} → ${GEMMA_TAG}`,
    )
  })
})

describe('fixed texts', () => {
  it('has a text for every error kind and a fallback', () => {
    expect(embeddingErrorText('auth')).toBe('The embedding provider refused the API key.')
    expect(embeddingErrorText('something-new')).toBe('Embedding failed.')
  })

  it('says nothing for an ok model', () => {
    expect(modelStateText('ok')).toBeNull()
    expect(modelStateText(undefined)).toBeNull()
    expect(modelStateText('provider_disabled')).toBe('The embedding provider is disabled.')
  })
})

describe('providerText', () => {
  it('drops control characters and caps the length', () => {
    expect(providerText('a\u0000b\u001bc\n')).toBe('a b c')
    expect(providerText('x'.repeat(10), 5)).toBe('xxxx…')
    expect(providerText(null)).toBe('')
  })
})
