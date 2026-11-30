import { describe, expect, it } from 'vitest'
import { LocalE5Provider } from './local.js'
import { OllamaProvider } from './ollama.js'
import { OpenAIProvider, VoyageProvider } from './remote.js'

// The queue fields of section 3.5 of docs/design/embedding-providers.md, per kind.
describe('provider queue fields', () => {
  it('local: built in, serial, 20 s per request, 60 s cold', () => {
    const p = new LocalE5Provider({ modelDir: '/nowhere', threads: 1 })
    expect([p.kind, p.remote, p.hostClass]).toEqual(['local', false, 'builtin'])
    expect(p.batch).toEqual({ initial: 16, max: 16 })
    expect([p.timeoutMs(1), p.timeoutMs(16), p.coldTimeoutMs, p.testTimeoutMs]).toEqual([
      20_000, 20_000, 60_000, 60_000,
    ])
  })

  it('ollama: self-hosted, 15 s + 1.5 s per input up to 180 s, 120 s cold', () => {
    const p = new OllamaProvider({ baseUrl: 'http://o', model: 'embeddinggemma', dims: 768 })
    expect([p.kind, p.remote, p.hostClass]).toEqual(['ollama', true, 'self_hosted'])
    expect(p.batch).toEqual({ initial: 8, max: 32 })
    expect([p.timeoutMs(1), p.timeoutMs(8), p.timeoutMs(32), p.timeoutMs(1000)]).toEqual([
      16_500, 27_000, 63_000, 180_000,
    ])
    expect([p.coldTimeoutMs, p.testTimeoutMs]).toEqual([120_000, 120_000])
  })

  it('openai and voyage: vendor, 30 s + 0.25 s per input up to 90 s, no cold extension', () => {
    for (const p of [
      new OpenAIProvider({ apiKey: 'k', model: 'text-embedding-3-small', dims: 1536 }),
      new VoyageProvider({ apiKey: 'k', model: 'voyage-3.5', dims: 1024 }),
    ]) {
      expect([p.kind, p.remote, p.hostClass]).toEqual([p.name, true, 'vendor'])
      expect(p.batch).toEqual({ initial: 64, max: 128 })
      expect([p.timeoutMs(1), p.timeoutMs(64), p.timeoutMs(128), p.timeoutMs(1000)]).toEqual([
        30_250, 46_000, 62_000, 90_000,
      ])
      // the cold rule is max(timeoutMs(n), coldTimeoutMs): never longer than timeoutMs for a vendor
      expect(p.coldTimeoutMs).toBeLessThanOrEqual(p.timeoutMs(1))
      expect(p.testTimeoutMs).toBe(60_000)
    }
  })
})
