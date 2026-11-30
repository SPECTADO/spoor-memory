/**
 * The embedding queue's algorithm (embed-queue.ts, embedding-providers.md sections 3.3 and 3.4) with a scripted
 * provider, an in-memory store and a recording health store: bisection, blame with proof, parking, systemic
 * failures, timeouts, `Stop`, the deadline and the lease, fairness between tags.
 */
import { describe, expect, it } from 'vitest'
import type { EmbeddingProvider, EmbeddingRegistry } from '../../ports.js'
import { LeaseLostError } from '../../ports.js'
import {
  type BlameResult,
  type EmbedStats,
  emptyEmbedStats,
  PARK_AT,
  PROBE_TEXT,
  type QueueContext,
  type QueueHealth,
  type QueueRow,
  type QueueStore,
  runEmbedQueue,
  Stop,
} from './embed-queue.js'
import type { HealthLevel, TagHealth } from './health.js'
import { ProviderError } from './providers/errors.js'
import { BatchTuner } from './tuner.js'

// ---- fakes ------------------------------------------------------------------------------------------------

type Script = (texts: string[], signal: AbortSignal | undefined) => Promise<Float32Array[]>

const vec = () => Float32Array.from([1, 0])
const ok: Script = async (texts) => texts.map(vec)

/** A provider whose answers come from a script; it records the texts of every request. */
class ScriptedProvider implements EmbeddingProvider {
  readonly kind = 'ollama' as const
  readonly remote = true
  readonly hostClass = 'self_hosted' as const
  readonly variant = ''
  readonly dims = 2
  readonly maxInputTokens = 512
  readonly batch: { initial: number; max: number }
  readonly coldTimeoutMs: number
  readonly testTimeoutMs = 1000
  readonly calls: string[][] = []
  readonly #timeoutMs: number
  script: Script

  constructor(
    readonly name: 'ollama' | 'openai',
    readonly model: string,
    opts: { script?: Script; batch?: { initial: number; max: number }; timeoutMs?: number } = {},
  ) {
    this.script = opts.script ?? ok
    this.batch = opts.batch ?? { initial: 8, max: 8 }
    this.#timeoutMs = opts.timeoutMs ?? 2000
    this.coldTimeoutMs = this.#timeoutMs
  }

  get tag() {
    return `${this.name}:${this.model}/2`
  }
  timeoutMs() {
    return this.#timeoutMs
  }
  async ready() {}
  countTokens(t: string) {
    return t.length
  }
  async embedQuery(_t: string) {
    return vec()
  }
  embedPassages(texts: string[], opts: { signal?: AbortSignal } = {}) {
    this.calls.push(texts)
    return this.script(texts, opts.signal)
  }
}

class Registry implements EmbeddingRegistry {
  readonly generation = 'test'
  constructor(public providers: EmbeddingProvider[]) {}
  forSettings() {
    return undefined
  }
  get defaultProvider() {
    return this.providers[0] as EmbeddingProvider
  }
  byName(name: string) {
    return this.providers.find((p) => p.name === name)
  }
  byTag(tag: string) {
    return this.providers.find((p) => p.tag === tag)
  }
  list() {
    return [...this.providers]
  }
}

interface MemRow extends QueueRow {
  tag: string
  attempts: number
  nextAt: number
  error: string | null
  embedded: boolean
}

class MemStore implements QueueStore {
  rows: MemRow[] = []
  #id = 0
  constructor(private readonly now: () => number = Date.now) {}

  add(tag: string, texts: string[], nextAt = Number.NEGATIVE_INFINITY): MemRow[] {
    const added = texts.map((text) => ({
      id: String(++this.#id),
      text,
      tag,
      attempts: 0,
      nextAt,
      error: null,
      embedded: false,
    }))
    this.rows.push(...added)
    return added
  }
  byText(text: string): MemRow {
    return this.rows.find((r) => r.text === text) as MemRow
  }
  #due(tag?: string) {
    return this.rows.filter(
      (r) => !r.embedded && r.nextAt <= this.now() && (tag === undefined || r.tag === tag),
    )
  }
  async dueTags() {
    return [...new Set(this.#due().map((r) => r.tag))].sort()
  }
  async dueRows(tag: string, limit: number) {
    return this.#due(tag)
      .sort((a, b) => a.nextAt - b.nextAt || Number(a.id) - Number(b.id))
      .slice(0, limit)
      .map((r) => ({ id: r.id, text: r.text }))
  }
  async write(_tag: string, _dims: number, rows: readonly QueueRow[]) {
    let n = 0
    for (const q of rows) {
      const r = this.rows.find((x) => x.id === q.id)
      if (r && !r.embedded) {
        r.embedded = true
        r.error = null
        n++
      }
    }
    return n
  }
  async blame(row: QueueRow, err: ProviderError): Promise<BlameResult> {
    const r = this.rows.find((x) => x.id === row.id)
    if (!r || r.embedded) return 'gone'
    r.attempts++
    r.error = err.message
    const park = err.kind === 'too_long' || r.attempts >= PARK_AT
    r.nextAt = park
      ? Number.POSITIVE_INFINITY
      : this.now() + Math.min(2 ** r.attempts * 60_000, 6 * 3_600_000)
    return park ? 'parked' : 'blamed'
  }
  async defer(row: QueueRow, err: ProviderError) {
    const r = this.rows.find((x) => x.id === row.id) as MemRow
    r.nextAt = Math.max(r.nextAt, this.now())
    r.error = err.message
  }
  async countDue(tags: readonly string[]) {
    return this.#due().filter((r) => tags.includes(r.tag)).length
  }
}

class RecordingHealth implements QueueHealth {
  state = new Map<string, TagHealth>()
  readonly successes: string[] = []
  readonly failures: { tags: string[]; kind: string; level: string }[] = []
  readonly notes: { tag: string; kind: string; level: HealthLevel }[] = []
  async read() {
    return new Map(this.state)
  }
  async success(tag: string) {
    this.successes.push(tag)
  }
  async failure(tags: readonly string[], err: ProviderError, level: string) {
    this.failures.push({ tags: [...tags], kind: err.kind, level })
  }
  async note(tag: string, err: ProviderError, level: HealthLevel) {
    this.notes.push({ tag, kind: err.kind, level })
  }
}

const silent = { warn: () => {}, debug: () => {} }

function setup(providers: ScriptedProvider[]) {
  const store = new MemStore()
  const health = new RecordingHealth()
  const tuner = new BatchTuner()
  const registry = new Registry(providers)
  const run = async (ctx: Partial<QueueContext> = {}): Promise<EmbedStats> => {
    const stats = emptyEmbedStats()
    await runEmbedQueue(
      { registry, store, health, tuner, logger: silent },
      { deadline: Date.now() + 60_000, ...ctx },
      stats,
    )
    return stats
  }
  return { store, health, tuner, registry, run }
}

const bad = (text = 'bad input') => new ProviderError('bad_input', text, { status: 400 })

/** Fails a request (400) when any of its texts is in `poison`. */
const failsOn =
  (poison: string[], err: () => ProviderError = () => bad()): Script =>
  async (texts) => {
    if (texts.some((t) => poison.includes(t))) throw err()
    return texts.map(vec)
  }

/** Never answers; settles only when aborted (and even then keeps "computing": the queue must not wait). */
const hangs: Script = () => new Promise(() => {})

const texts = (n: number, prefix = 't') => Array.from({ length: n }, (_, i) => `${prefix}${i}`)

// ---- tests ------------------------------------------------------------------------------------------------

describe('embedBatch: bisection and blame', () => {
  it('a poison chunk among 63 good ones is isolated: the 63 are written, the poison gets attempt 1', async () => {
    const p = new ScriptedProvider('ollama', 'm', {
      script: failsOn(['t40']),
      batch: { initial: 64, max: 64 },
    })
    const { store, run } = setup([p])
    store.add(p.tag, texts(64))
    const stats = await run()
    expect(stats.embedded).toBe(63)
    expect(stats.failed).toBe(1)
    expect(stats.systemic).toBe(0)
    expect(store.byText('t40')).toMatchObject({ embedded: false, attempts: 1, error: 'bad_input: bad input' })
    expect(store.rows.filter((r) => r.embedded)).toHaveLength(63)
    expect(p.calls.length).toBeLessThanOrEqual(2 * 64 - 1)
  })

  it('a poison chunk at the head is blamed once a later chunk proves the model works', async () => {
    const p = new ScriptedProvider('ollama', 'm', { script: failsOn(['t0']), batch: { initial: 8, max: 8 } })
    const { store, run } = setup([p])
    store.add(p.tag, texts(20))
    const stats = await run()
    expect(stats.embedded).toBe(19)
    expect(store.byText('t0').attempts).toBe(1)
    expect(stats.remaining).toBe(0) // the blamed row waits 2 minutes; nothing else is due
  })

  it('a 400 for every input parks nothing and records one systemic failure (blame needs proof)', async () => {
    const p = new ScriptedProvider('ollama', 'm', {
      script: async () => {
        throw bad('unknown field encoding_format')
      },
      batch: { initial: 64, max: 64 },
    })
    const { store, health, run } = setup([p])
    store.add(p.tag, texts(64))
    const stats = await run()
    expect(stats).toMatchObject({ embedded: 0, failed: 0, parked: 0, systemic: 1 })
    expect(stats.provider_errors).toEqual({ [p.tag]: 'bad_input: unknown field encoding_format' })
    expect(store.rows.every((r) => r.attempts === 0 && r.nextAt === Number.NEGATIVE_INFINITY)).toBe(true)
    expect(health.failures).toEqual([{ tags: [p.tag], kind: 'bad_input', level: 'systemic' }])
    // 3 failed leaves in a row with no success stop the bisection: far fewer than 2n - 1 requests
    expect(p.calls.length).toBeLessThan(15)
    expect(stats.remaining).toBe(0) // the model backs off: its rows are not counted as servable
  })

  it('a lone poison chunk (the only due row on every retry) is proven by the probe, blamed and parked', async () => {
    const p = new ScriptedProvider('ollama', 'm', {
      script: failsOn(['poison'], () => new ProviderError('server', 'boom', { status: 500 })),
    })
    const { store, health, run } = setup([p])
    const [poison] = store.add(p.tag, ['poison'])
    for (let i = 1; i <= PARK_AT; i++) {
      ;(poison as MemRow).nextAt = Number.NEGATIVE_INFINITY // time passes; nothing else is pending
      const before = p.calls.length
      const stats = await run()
      expect(stats).toMatchObject({ embedded: 0, failed: 1, systemic: 0, parked: i === PARK_AT ? 1 : 0 })
      expect(stats.provider_errors).toEqual({})
      expect(p.calls.slice(before)).toEqual([['poison'], [PROBE_TEXT]])
    }
    expect(poison).toMatchObject({ attempts: PARK_AT, nextAt: Number.POSITIVE_INFINITY })
    expect(health.failures).toEqual([]) // the model never backs off for one bad chunk
    expect(store.rows).toHaveLength(1) // the probe writes nothing
  })

  it('head-of-line at batch size 1: a poison head row is blamed and the rows behind it are embedded', async () => {
    const p = new ScriptedProvider('ollama', 'm', { script: failsOn(['t0']), batch: { initial: 1, max: 1 } })
    const { store, health, tuner, run } = setup([p])
    store.add(p.tag, texts(5))
    const stats = await run()
    expect(stats).toMatchObject({ embedded: 4, failed: 1, systemic: 0 })
    expect(store.byText('t0')).toMatchObject({ embedded: false, attempts: 1 })
    expect(p.calls.slice(0, 3)).toEqual([['t0'], [PROBE_TEXT], ['t1']])
    expect(health.failures).toEqual([])
    expect(tuner.size(p.tag, p.batch)).toBe(1) // the probe does not teach the tuner
  })

  it('when the probe fails too, the failure is systemic and no chunk gets an attempt', async () => {
    const p = new ScriptedProvider('ollama', 'm', {
      script: async () => {
        throw new ProviderError('server', 'boom', { status: 500 })
      },
    })
    const { store, health, run } = setup([p])
    store.add(p.tag, ['only'])
    const stats = await run()
    expect(stats).toMatchObject({ failed: 0, systemic: 1 })
    expect(p.calls).toEqual([['only'], [PROBE_TEXT]])
    expect(store.byText('only').attempts).toBe(0)
    expect(health.failures).toEqual([{ tags: [p.tag], kind: 'server', level: 'systemic' }])
  })

  it('a leaf that failed before a later proof is blamed even when the bisection then ends on a timeout', async () => {
    const p = new ScriptedProvider('ollama', 'm', {
      script: async (t, signal) => {
        if (t.includes('P')) throw bad()
        if (t.includes('C')) return hangs(t, signal)
        return t.map(vec)
      },
      batch: { initial: 4, max: 4 },
      timeoutMs: 30,
    })
    const { store, run } = setup([p])
    store.add(p.tag, ['P', 'B', 'C', 'D'])
    const stats = await run()
    // [P B C D] fails, [P B] fails, [P] fails (unproven), [B] proves the tag, [C D] times out
    expect(p.calls).toEqual([['P', 'B', 'C', 'D'], ['P', 'B'], ['P'], ['B'], ['C', 'D']])
    expect(stats).toMatchObject({ embedded: 1, failed: 1, timeouts: 1, systemic: 0 })
    expect(store.byText('P').attempts).toBe(1)
  })

  it('too_long at size 1 after a success parks the chunk at once', async () => {
    const p = new ScriptedProvider('ollama', 'm', {
      script: failsOn(
        ['long'],
        () => new ProviderError('too_long', 'input length exceeds the context length'),
      ),
    })
    const { store, run } = setup([p])
    store.add(p.tag, ['good', 'long'])
    const stats = await run()
    expect(stats).toMatchObject({ embedded: 1, failed: 1, parked: 1 })
    expect(store.byText('long')).toMatchObject({ attempts: 1, nextAt: Number.POSITIVE_INFINITY })
  })

  it(`a chunk is parked at its ${PARK_AT}th blamed failure`, async () => {
    const p = new ScriptedProvider('ollama', 'm', { script: failsOn(['poison']) })
    const { store, run } = setup([p])
    const [poison] = store.add(p.tag, ['poison'])
    for (let i = 1; i <= PARK_AT; i++) {
      store.add(p.tag, [`good${i}`])
      ;(poison as MemRow).nextAt = Number.NEGATIVE_INFINITY // time passes
      const stats = await run()
      expect(stats.failed).toBe(1)
      expect(stats.parked).toBe(i === PARK_AT ? 1 : 0)
    }
    expect(poison).toMatchObject({ attempts: PARK_AT, nextAt: Number.POSITIVE_INFINITY })
    store.add(p.tag, ['fresh'])
    await run()
    expect(p.calls.at(-1)).toEqual(['fresh']) // a parked row is never read again
  })

  it('a provider-level failure backs off every model of the provider and counts against no chunk', async () => {
    const down: Script = async () => {
      throw new ProviderError('unreachable', 'connection refused')
    }
    const a = new ScriptedProvider('ollama', 'a', { script: down })
    const b = new ScriptedProvider('ollama', 'b')
    const other = new ScriptedProvider('openai', 'c')
    const { store, health, run } = setup([a, b, other])
    store.add(a.tag, texts(3, 'a'))
    store.add(b.tag, texts(3, 'b'))
    store.add(other.tag, texts(3, 'c'))
    const stats = await run()
    expect(health.failures).toEqual([{ tags: [a.tag, b.tag], kind: 'unreachable', level: 'provider' }])
    expect(b.calls).toEqual([]) // backed off with its provider before its turn
    expect(stats.by_tag[other.tag]?.embedded).toBe(3)
    expect(stats.provider_errors).toEqual({ [a.tag]: 'unreachable: connection refused' })
    expect(store.rows.every((r) => r.attempts === 0)).toBe(true)
  })

  it('not_found backs off the model and calls the not-found hook', async () => {
    const p = new ScriptedProvider('ollama', 'm', {
      script: async () => {
        throw new ProviderError('not_found', 'model "m" not found, try pulling it first', { status: 404 })
      },
    })
    const store = new MemStore()
    store.add(p.tag, ['a'])
    const health = new RecordingHealth()
    const hooked: string[] = []
    await runEmbedQueue(
      {
        registry: new Registry([p]),
        store,
        health,
        tuner: new BatchTuner(),
        logger: silent,
        onNotFound: (_p, tag) => hooked.push(tag),
      },
      { deadline: Date.now() + 60_000 },
      emptyEmbedStats(),
    )
    expect(hooked).toEqual([p.tag])
    expect(health.failures[0]).toMatchObject({ kind: 'not_found', level: 'model' })
  })

  it('a tag in backoff or without a usable provider is skipped', async () => {
    const p = new ScriptedProvider('ollama', 'm')
    const pulling = Object.assign(new ScriptedProvider('ollama', 'pulling'), { state: 'pulling' })
    const { store, health, run } = setup([p, pulling])
    store.add(p.tag, ['a'])
    store.add(pulling.tag, ['b'])
    store.add('voyage:gone/2', ['c'])
    health.state.set(p.tag, { backingOff: true, lastOkAgeMs: 5 })
    const stats = await run()
    expect(stats.backoff_tags).toEqual([p.tag])
    expect(stats.skipped_tags.sort()).toEqual([pulling.tag, 'voyage:gone/2'].sort())
    expect(p.calls).toEqual([])
    expect(stats.remaining).toBe(0)
  })
})

describe('timeouts', () => {
  it('a timeout is never bisected: it halves the size, ends the tag, and a busy provider gets nothing more', async () => {
    const p = new ScriptedProvider('ollama', 'm', { script: hangs, timeoutMs: 30 })
    const { store, tuner, run } = setup([p])
    store.add(p.tag, texts(20))
    const stats = await run()
    expect(p.calls).toHaveLength(1)
    expect(stats).toMatchObject({ timeouts: 1, embedded: 0, failed: 0, systemic: 0 })
    expect(tuner.size(p.tag, p.batch)).toBe(4)
    expect(store.rows.every((r) => r.attempts === 0)).toBe(true)
    expect(stats.remaining).toBe(20) // not backing off: the next run tries again, smaller
  })

  it('a size-1 timeout with no success in the run counts no attempt, boosts the timeout and moves the row back', async () => {
    const p = new ScriptedProvider('ollama', 'm', {
      script: hangs,
      timeoutMs: 20,
      batch: { initial: 1, max: 8 },
    })
    const { store, tuner, run } = setup([p])
    const [head] = store.add(p.tag, ['slow', 'next'])
    const stats = await run()
    expect(p.calls).toEqual([['slow']])
    expect(head?.attempts).toBe(0)
    expect((head as MemRow).nextAt).toBeGreaterThan(Number.NEGATIVE_INFINITY) // behind 'next' now
    expect(tuner.factor(p.tag)).toBe(2)
    expect(stats.provider_errors[p.tag]).toMatch(/^timeout: no answer within/)
    // the next run starts with the other row
    p.script = ok
    await run()
    expect(p.calls[1]).toEqual(['next'])
  })

  it('a size-1 timeout after a success in the run is blamed on the chunk', async () => {
    const p = new ScriptedProvider('ollama', 'm', {
      script: async (t, signal) => (t.includes('slow') ? hangs(t, signal) : t.map(vec)),
      timeoutMs: 30,
      batch: { initial: 1, max: 1 },
    })
    const { store, run } = setup([p])
    store.add(p.tag, ['good', 'slow', 'after'])
    const stats = await run()
    expect(stats).toMatchObject({ embedded: 1, failed: 1, timeouts: 1 })
    expect(store.byText('slow').attempts).toBe(1)
  })
})

describe('the run', () => {
  it('an abort from the job signal is Stop: no attempt, no tuner change, nothing recorded', async () => {
    const ac = new AbortController()
    const p = new ScriptedProvider('ollama', 'm', {
      script: (t, signal) => {
        setTimeout(() => ac.abort(new Error('shutting down')), 5)
        return hangs(t, signal)
      },
    })
    const { store, health, tuner, run } = setup([p])
    store.add(p.tag, texts(5))
    const err = await run({ signal: ac.signal }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Stop)
    expect((err as Stop).why).toBe('aborted')
    expect(store.rows.every((r) => r.attempts === 0 && r.error === null)).toBe(true)
    expect([health.failures, health.notes]).toEqual([[], []])
    expect(tuner.size(p.tag, p.batch)).toBe(8)
  })

  it('a lost lease is Stop("lease")', async () => {
    const p = new ScriptedProvider('ollama', 'm')
    const { store, run } = setup([p])
    store.add(p.tag, ['a'])
    const err = await run({
      renewLease: async () => {
        throw new LeaseLostError('embed-pending')
      },
    }).catch((e: unknown) => e)
    expect(err).toMatchObject({ why: 'lease' })
    expect(p.calls).toEqual([])
  })

  it('no request starts that cannot finish before the deadline; the batch shrinks to fit first', async () => {
    const p = new ScriptedProvider('ollama', 'm', { timeoutMs: 5_000 })
    const { store, run } = setup([p])
    store.add(p.tag, texts(3))
    const stats = await run({ deadline: Date.now() + 1_000 })
    expect(p.calls).toEqual([])
    expect(stats.remaining).toBe(3)
  })

  it('the lease is renewed before every request, also during a bisection', async () => {
    const p = new ScriptedProvider('ollama', 'm', { script: failsOn(['t3']) })
    const { store, run } = setup([p])
    store.add(p.tag, texts(8))
    let renewed = 0
    const stats = await run({
      renewLease: async () => {
        renewed++
      },
    })
    expect(renewed).toBe(stats.requests)
    expect(stats.requests).toBeGreaterThan(1)
  })

  it('time fairness: a slow tag and a fast tag both progress, and the fast one gets most requests', async () => {
    const slow = new ScriptedProvider('ollama', 'slow', {
      script: async (t) => {
        await new Promise((r) => setTimeout(r, 40))
        return t.map(vec)
      },
      batch: { initial: 1, max: 1 },
      timeoutMs: 500,
    })
    const fast = new ScriptedProvider('openai', 'fast', { batch: { initial: 1, max: 1 }, timeoutMs: 500 })
    const { store, run } = setup([slow, fast])
    store.add(slow.tag, texts(50, 's'))
    store.add(fast.tag, texts(50, 'f'))
    // the deadline ends the run with work left on the slow tag
    const stats = await run({ deadline: Date.now() + 900 })
    expect(slow.calls.length).toBeGreaterThan(0)
    expect(fast.calls.length).toBe(50)
    expect(fast.calls.length).toBeGreaterThan(slow.calls.length)
    expect(stats.by_tag[fast.tag]?.embedded).toBe(50)
  })

  it('a registry reload during the run is used from the next batch', async () => {
    const before = new ScriptedProvider('ollama', 'm', { batch: { initial: 2, max: 2 } })
    const after = new ScriptedProvider('ollama', 'm', { batch: { initial: 2, max: 2 } })
    const { store, registry, run } = setup([before])
    before.script = async (t) => {
      registry.providers = [after] // the config was reloaded while this request ran
      return t.map(vec)
    }
    store.add(before.tag, texts(4))
    const stats = await run()
    expect(stats.embedded).toBe(4)
    expect(before.calls).toHaveLength(1)
    expect(after.calls).toHaveLength(1)
  })

  it('head-of-line: a batch that always fails at the head does not stop the chunks behind it', async () => {
    // the 0.9.1 bug: the lowest-id batch failed every run and no later chunk of the tag was ever tried
    const p = new ScriptedProvider('ollama', 'm', {
      script: failsOn(['t0', 't1']),
      batch: { initial: 8, max: 8 },
    })
    const { store, run } = setup([p])
    store.add(p.tag, texts(40))
    const stats = await run()
    expect(stats.embedded).toBe(38)
    expect(store.rows.filter((r) => !r.embedded).map((r) => [r.text, r.attempts])).toEqual([
      ['t0', 1],
      ['t1', 1],
    ])
  })
})
