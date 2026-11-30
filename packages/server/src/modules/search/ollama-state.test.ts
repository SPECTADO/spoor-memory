import { describe, expect, it } from 'vitest'
import { digestsDiffer, normalizeDigest, ollamaModelStates, presentEntry, pullKey } from './ollama-state.js'

const D1 = 'a'.repeat(64)
const D2 = 'b'.repeat(64)

const model = (over: Record<string, unknown> = {}) => ({
  tag: 'ollama:embeddinggemma/768',
  kind: 'ollama' as const,
  provider_id: 'ollama',
  model: 'embeddinggemma',
  ollama_digest: D1 as string | null,
  enabled: true,
  ...over,
})

describe('presentEntry', () => {
  it('matches the name, or the name with :latest when the model has no tag', () => {
    const tags = [{ name: 'embeddinggemma:latest' }, { name: 'bge-m3:567m' }]
    expect(presentEntry(tags, 'embeddinggemma')?.name).toBe('embeddinggemma:latest')
    expect(presentEntry(tags, 'embeddinggemma:latest')?.name).toBe('embeddinggemma:latest')
    expect(presentEntry(tags, 'bge-m3:567m')?.name).toBe('bge-m3:567m')
    expect(presentEntry(tags, 'bge-m3')).toBeUndefined()
    expect(presentEntry(tags, 'embeddinggemma:300m')).toBeUndefined()
  })
})

describe('digests', () => {
  it('normalises to the stored form and refuses anything else', () => {
    expect(normalizeDigest(` ${D1.toUpperCase()} `)).toBe(D1)
    expect(normalizeDigest(`sha256:${D1}`)).toBe(`sha256:${D1}`)
    expect(normalizeDigest('abc')).toBeNull()
    expect(normalizeDigest('../etc')).toBeNull()
    expect(normalizeDigest(42)).toBeNull()
  })

  it('a short form matches its full form; sha256: is ignored', () => {
    expect(digestsDiffer(D1, `sha256:${D1}`)).toBe(false)
    expect(digestsDiffer(D1.slice(0, 12), D1)).toBe(false)
    expect(digestsDiffer(D1, D2)).toBe(true)
  })
})

describe('ollamaModelStates', () => {
  const reachable = (models: { name: string; digest?: string }[]) =>
    new Map([['ollama', { reachable: true, models }]])

  it('model_changed when the listed digest differs from the stored one', () => {
    const s = ollamaModelStates([model()], {
      status: reachable([{ name: 'embeddinggemma:latest', digest: D2 }]),
      openPulls: new Set(),
    })
    expect(s.get('ollama:embeddinggemma/768')).toMatchObject({ kind: 'model_changed' })
    expect(s.get('ollama:embeddinggemma/768')?.message).toContain('accept the new weights')
  })

  it('no state for the same digest, a row without a digest, or an entry without one', () => {
    const input = {
      status: reachable([{ name: 'embeddinggemma:latest', digest: D1 }]),
      openPulls: new Set<string>(),
    }
    expect(ollamaModelStates([model()], input).size).toBe(0)
    expect(ollamaModelStates([model({ ollama_digest: null })], input).size).toBe(0)
    const noDigest = { status: reachable([{ name: 'embeddinggemma:latest' }]), openPulls: new Set<string>() }
    expect(ollamaModelStates([model()], noDigest).size).toBe(0)
  })

  it('pulling only when the model is missing and a pull of it is open', () => {
    const open = new Set([pullKey('ollama', 'embeddinggemma')])
    expect(
      ollamaModelStates([model()], { status: reachable([]), openPulls: open }).get(model().tag),
    ).toMatchObject({
      kind: 'pulling',
    })
    expect(ollamaModelStates([model()], { status: reachable([]), openPulls: new Set() }).size).toBe(0)
    // a manual "Pull again" of a present model does not stop it
    const present = reachable([{ name: 'embeddinggemma:latest', digest: D1 }])
    expect(ollamaModelStates([model()], { status: present, openPulls: open }).size).toBe(0)
  })

  it('nothing is known without a reachable probe, for other kinds or disabled rows', () => {
    const open = new Set([pullKey('ollama', 'embeddinggemma')])
    const down = new Map([['ollama', { reachable: false, models: [] }]])
    expect(ollamaModelStates([model()], { status: down, openPulls: open }).size).toBe(0)
    expect(ollamaModelStates([model()], { status: new Map(), openPulls: open }).size).toBe(0)
    const input = { status: reachable([]), openPulls: open }
    expect(ollamaModelStates([model({ enabled: false })], input).size).toBe(0)
    expect(ollamaModelStates([model({ kind: 'openai' })], input).size).toBe(0)
  })

  it('model_changed holds while the provider is unreachable (the last listed digest); pulling does not', () => {
    const open = new Set([pullKey('ollama', 'embeddinggemma')])
    const down = (models: { name: string; digest?: string }[]) =>
      new Map([['ollama', { reachable: false, models }]])
    expect(
      ollamaModelStates([model()], {
        status: down([{ name: 'embeddinggemma:latest', digest: D2 }]),
        openPulls: new Set(),
      }).get(model().tag),
    ).toMatchObject({ kind: 'model_changed' })
    expect(ollamaModelStates([model()], { status: down([]), openPulls: open }).size).toBe(0)
  })
})
