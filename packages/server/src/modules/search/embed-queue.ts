/**
 * The embedding queue's algorithm (docs/design/embedding-providers.md section 3.4, ADR-0075), free of SQL: the
 * embed-pending job (jobs.ts) runs it over the chunks table, the unit tests over a fake store.
 *
 * - Every due tag gets turns; the next request goes to the tag that used the least request time in this run, so a
 *   slow model does not hold back a fast one.
 * - One request per batch, with its own timeout (aborting the `fetch`), sized by the tuner and shrunk to fit the
 *   run's deadline. The lease is renewed before every request.
 * - Every successful request is written at once (partial successes are kept).
 * - A provider- or model-level failure backs the model off (a provider-wide one every model of the provider) and
 *   never counts against a chunk.
 * - A timeout is never bisected: it halves the batch size for later requests and ends the tag's turn.
 * - An input-level failure is bisected. A failing chunk is blamed only when the same tag had a successful request in
 *   this run ("blame needs proof"). When none did, one embed of `PROBE_TEXT` (written nowhere) decides: a success is
 *   the proof, so a lone poison chunk or one at the head of a size-1 batch is still blamed and moved back; a failure
 *   makes it systemic and the model backs off instead. Leaves that failed before a later proof are blamed even when
 *   the bisection then ends early (a timeout, a provider error, the deadline).
 * - A blamed chunk waits 2^attempts minutes (at most 6 h); the 8th blamed failure, or at once an input over the
 *   model's window, parks it (`embed_next_at = 'infinity'`).
 * - An abort from the job's own signal (shutdown, lost lease) is `Stop`: nothing is recorded for it.
 */
import { type EmbeddingProvider, type EmbeddingRegistry, LeaseLostError } from '../../ports.js'
import type { HealthLevel, TagHealth } from './health.js'
import { classifyNetwork, ProviderError } from './providers/errors.js'
import { raceSignal } from './providers/util.js'
import type { BatchTuner } from './tuner.js'

/** Blamed failures after which a chunk is parked. */
export const PARK_AT = 8
/** A tag whose last success is older than this (or that never succeeded) gets the provider's cold timeout. */
export const COLD_AFTER_MS = 10 * 60_000
/** Failed leaves of a tag in a row, with no success between, that stop a bisection as systemic. */
export const LEAF_FAILURES_SYSTEMIC = 3
/** The fixed text of the probe that proves a model works when no request of its tag succeeded in the run. */
export const PROBE_TEXT = 'Spoor embedding test.'

/** The end of a run: shutdown, the deadline, or a lost lease. Never recorded as a provider failure. */
export class Stop extends Error {
  constructor(
    readonly why: 'aborted' | 'deadline' | 'lease',
    readonly lost?: LeaseLostError,
  ) {
    super(why)
    this.name = 'Stop'
  }
}

/** Three failed leaves in a row with no success between: the failure is not the inputs' fault. */
class Systemic extends Error {}
/** A provider- or model-level failure (or a timeout) inside a bisection, already handled: the tag's turn ends. */
class EndTag extends Error {}

export interface QueueRow {
  id: string
  text: string
}

export type BlameResult = 'blamed' | 'parked' | 'gone'

/** The chunk rows the queue works on (jobs.ts: the `chunks` table). */
export interface QueueStore {
  /** Tags with at least one due row (`embedding IS NULL AND embed_next_at <= now()`), sorted. */
  dueTags(): Promise<string[]>
  /** Due rows of a tag in queue order (`embed_next_at, id`). */
  dueRows(tag: string, limit: number): Promise<QueueRow[]>
  /** Store vectors (only where `embedding IS NULL`), clearing `embed_error`; returns the rows written. */
  write(
    tag: string,
    dims: number,
    rows: readonly QueueRow[],
    vectors: readonly Float32Array[],
  ): Promise<number>
  /** Count a blamed failure against a chunk: backoff, or parked at `PARK_AT` or for `too_long`. */
  blame(row: QueueRow, err: ProviderError): Promise<BlameResult>
  /** Move a row behind the others without counting an attempt (a lone timeout with nothing proven). */
  defer(row: QueueRow, err: ProviderError): Promise<void>
  /** Due rows of these tags. */
  countDue(tags: readonly string[]): Promise<number>
}

/** The `embedding_model_health` writes the queue makes (health.ts). */
export interface QueueHealth {
  read(): Promise<Map<string, TagHealth>>
  success(tag: string, info: { latencyMs: number; batchSize?: number }): Promise<void>
  failure(tags: readonly string[], err: ProviderError, level: Exclude<HealthLevel, 'chunk'>): Promise<void>
  note(tag: string, err: ProviderError, level: HealthLevel): Promise<void>
}

export interface QueueClock {
  now(): number
  /** A signal that aborts after `ms` (`AbortSignal.timeout`). */
  timeout(ms: number): AbortSignal
}

export const systemClock: QueueClock = { now: () => Date.now(), timeout: (ms) => AbortSignal.timeout(ms) }

export interface QueueLogger {
  warn(obj: object, msg: string): void
  debug(obj: object, msg: string): void
}

export interface QueueDeps {
  registry: EmbeddingRegistry
  store: QueueStore
  health: QueueHealth
  tuner: BatchTuner
  logger: QueueLogger
  clock?: QueueClock
  /** A model answered `not_found` (Ollama: the model is not pulled). The Ollama manager queues a pull (S5). */
  onNotFound?: (provider: EmbeddingProvider, tag: string) => void
}

export interface QueueContext {
  signal?: AbortSignal
  /** ms since epoch; no request starts that cannot finish before it. */
  deadline: number
  renewLease?: () => Promise<void>
}

export type TagStats = {
  embedded: number
  failed: number
  requests: number
  ms: number
}

/** `job_runs.stats` of embed-pending (section 3.7). */
export type EmbedStats = {
  embedded: number
  requests: number
  /** Blamed chunk failures. */
  failed: number
  parked: number
  timeouts: number
  systemic: number
  /** Due rows left of tags that can be served (a provider, usable, not backing off). */
  remaining: number
  by_tag: Record<string, TagStats>
  /** The sanitised message of each tag's provider-level or systemic failure in this run. */
  provider_errors: Record<string, string>
  /** Tags without a usable provider here (none, or a delaying state such as `pulling`). */
  skipped_tags: string[]
  /** Tags whose model is backing off. */
  backoff_tags: string[]
}

export function emptyEmbedStats(): EmbedStats {
  return {
    embedded: 0,
    requests: 0,
    failed: 0,
    parked: 0,
    timeouts: 0,
    systemic: 0,
    remaining: 0,
    by_tag: {},
    provider_errors: {},
    skipped_tags: [],
    backoff_tags: [],
  }
}

/**
 * A provider's state when the registry carries one (the dynamic registry: `pulling`, `model_changed`, ...);
 * providers without a state are usable.
 */
export function providerState(p: EmbeddingProvider): string {
  const s = (p as { state?: unknown }).state
  return typeof s === 'string' ? s : 'ok'
}

/** Any error from a provider call as a `ProviderError` (unknown failures are provider-level: never blamed). */
export function toProviderError(err: unknown, timeoutMs?: number): ProviderError {
  if (err instanceof ProviderError) return err
  const e = err as { name?: unknown; code?: unknown; cause?: { code?: unknown } } | null
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError' || e?.name === 'EmbeddingTimeoutError') {
    return classifyNetwork({ name: 'TimeoutError' }, timeoutMs)
  }
  if (typeof e?.code === 'string' || typeof e?.cause?.code === 'string') return classifyNetwork(err)
  return new ProviderError('unreachable', 'the provider failed with an unexpected error')
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

/**
 * One run over every due tag. `stats` is filled as the run goes, so a caller that catches `Stop` (abort, lost
 * lease) still has what was done. The deadline ends the run normally.
 */
export async function runEmbedQueue(deps: QueueDeps, ctx: QueueContext, stats: EmbedStats): Promise<void> {
  const clock = deps.clock ?? systemClock
  const { registry, store, health, tuner, logger } = deps
  const now = () => clock.now()

  const known = await health.read()
  const lastOk = new Map<string, number>()
  const readAt = now()
  for (const [tag, h] of known) if (h.lastOkAgeMs !== null) lastOk.set(tag, readAt - h.lastOkAgeMs)
  const backedOff = new Set<string>()
  const proven = new Set<string>()
  const leafFails = new Map<string, number>()
  const used = new Map<string, number>()
  const parkedByTag = new Map<string, number>()
  let active: string[] = []

  const tagStats = (tag: string): TagStats => {
    let s = stats.by_tag[tag]
    if (!s) {
      s = { embedded: 0, failed: 0, requests: 0, ms: 0 }
      stats.by_tag[tag] = s
    }
    return s
  }
  const drop = (tags: Iterable<string>) => {
    const gone = new Set(tags)
    active = active.filter((t) => !gone.has(t))
  }

  const guard = () => {
    if (ctx.signal?.aborted) throw stopFrom(ctx.signal)
    if (now() > ctx.deadline) throw new Stop('deadline')
  }
  const renew = async () => {
    try {
      await ctx.renewLease?.()
    } catch (err) {
      if (err instanceof LeaseLostError) throw new Stop('lease', err)
      throw err
    }
  }

  /** The request timeout for `n` inputs: boosted by the tuner, capped per kind, cold after an idle period. */
  const timeoutFor = (p: EmbeddingProvider, tag: string, n: number): number => {
    const cap = Math.max(p.timeoutMs(Number.MAX_SAFE_INTEGER), p.coldTimeoutMs, p.timeoutMs(n))
    let t = Math.min(p.timeoutMs(n) * tuner.factor(tag), cap)
    const ok = lastOk.get(tag)
    if (ok === undefined || now() - ok > COLD_AFTER_MS) t = Math.max(t, p.coldTimeoutMs)
    return Math.ceil(t)
  }

  // ---- one request ----------------------------------------------------------------------------------

  /** One request; a `probe` embeds `rows` (the probe text) without writing them or teaching the tuner. */
  const request = async (
    p: EmbeddingProvider,
    tag: string,
    rows: readonly QueueRow[],
    probe = false,
  ): Promise<void> => {
    guard()
    const t = timeoutFor(p, tag, rows.length)
    if (now() + t > ctx.deadline) throw new Stop('deadline') // rows not reached stay due
    await renew()
    const timeout = clock.timeout(t)
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout
    const ts = tagStats(tag)
    stats.requests++
    ts.requests++
    const started = now()
    let vectors: Float32Array[]
    try {
      await raceSignal(p.ready(), signal).catch((err: unknown) => {
        if (err instanceof ProviderError || signal.aborted) throw err
        throw new ProviderError('unreachable', 'the provider is not ready')
      })
      vectors = await raceSignal(
        p.embedPassages(
          rows.map((r) => r.text),
          { signal },
        ),
        signal,
      )
    } catch (err) {
      const ms = now() - started
      ts.ms += ms
      used.set(tag, (used.get(tag) ?? 0) + ms)
      if (ctx.signal?.aborted) throw stopFrom(ctx.signal)
      if (timeout.aborted) {
        throw new ProviderError(
          'timeout',
          `no answer within ${Math.round(t / 1000)} s for ${plural(rows.length, 'input')}`,
        )
      }
      throw toProviderError(err, t)
    }
    const ms = now() - started
    ts.ms += ms
    used.set(tag, (used.get(tag) ?? 0) + ms)
    if (!Array.isArray(vectors) || vectors.length !== rows.length) {
      throw new ProviderError(
        'bad_response',
        `the response has no vectors for ${plural(rows.length, 'input')}`,
      )
    }
    if (!probe) {
      const written = await store.write(tag, p.dims, rows, vectors)
      stats.embedded += written
      ts.embedded += written
    }
    proven.add(tag)
    leafFails.set(tag, 0)
    lastOk.set(tag, now())
    if (!probe) tuner.success(tag, p.batch, ms, t)
    await health.success(tag, { latencyMs: ms, batchSize: tuner.size(tag, p.batch) })
  }

  // ---- failures -------------------------------------------------------------------------------------

  const blameRow = async (tag: string, row: QueueRow, err: ProviderError) => {
    const r = await store.blame(row, err)
    if (r === 'gone') return // replaced by an item edit meanwhile
    stats.failed++
    tagStats(tag).failed++
    if (r === 'parked') {
      stats.parked++
      parkedByTag.set(tag, (parkedByTag.get(tag) ?? 0) + 1)
    }
    logger.debug({ tag, chunk: row.id, kind: err.kind, parked: r === 'parked' }, 'embed-pending chunk failed')
    await health.note(tag, err, 'chunk')
  }

  const backOff = async (tags: string[], err: ProviderError, level: 'provider' | 'model' | 'systemic') => {
    await health.failure(tags, err, level)
    for (const t of tags) backedOff.add(t)
    drop(tags)
    logger.warn(
      { tag: tags[0], tags: tags.length > 1 ? tags : undefined, kind: err.kind, level, message: err.message },
      'embed-pending provider failure',
    )
  }

  /** A failure that is not the inputs' fault, or a timeout: handled here; the tag's turn ends. */
  const handleNonInput = async (
    p: EmbeddingProvider,
    tag: string,
    rows: readonly QueueRow[],
    err: ProviderError,
  ): Promise<void> => {
    if (err.level === 'provider') {
      const tags = [
        tag,
        ...registry
          .list()
          .filter((x) => x.name === p.name && x.tag !== tag)
          .map((x) => x.tag),
      ]
      stats.provider_errors[tag] = err.message
      await backOff(tags, err, 'provider')
      return
    }
    if (err.level === 'model') {
      stats.provider_errors[tag] = err.message
      if (err.kind === 'rate_limited') tuner.timeout(tag, p.batch)
      await backOff([tag], err, 'model')
      if (err.kind === 'not_found') deps.onNotFound?.(p, tag)
      return
    }
    // adaptive: a timeout. Never bisected; later requests are smaller; no more work for this tag in this run.
    stats.timeouts++
    tuner.timeout(tag, p.batch)
    const [only] = rows
    if (rows.length === 1 && only && proven.has(tag)) {
      await blameRow(tag, only, err)
      return
    }
    if (rows.length === 1 && only) {
      // slow, not broken (or one slow input at the head): a longer timeout next time, and the row goes behind
      // the others so the next run tries them first. No attempt is counted: nothing is proven.
      tuner.boostTimeout(tag, p.batch)
      await store.defer(only, err)
      stats.provider_errors[tag] = err.message
    }
    await health.note(tag, err, 'model')
  }

  const bisect = async (
    p: EmbeddingProvider,
    tag: string,
    rows: readonly QueueRow[],
    err: ProviderError,
    unproven: [QueueRow, ProviderError][],
  ): Promise<void> => {
    const [only] = rows
    if (rows.length === 1 && only) {
      if (proven.has(tag)) await blameRow(tag, only, err)
      else unproven.push([only, err])
      const fails = (leafFails.get(tag) ?? 0) + 1
      leafFails.set(tag, fails)
      if (fails >= LEAF_FAILURES_SYSTEMIC) throw new Systemic()
      return
    }
    const mid = Math.ceil(rows.length / 2)
    for (const half of [rows.slice(0, mid), rows.slice(mid)]) {
      try {
        await request(p, tag, half)
      } catch (e) {
        if (e instanceof Stop || !(e instanceof ProviderError)) throw e
        if (e.level === 'input') await bisect(p, tag, half, e, unproven)
        else {
          await handleNonInput(p, tag, half, e)
          throw new EndTag()
        }
      }
    }
  }

  /** No request of the tag succeeded in this run: one embed of `PROBE_TEXT`; the error when it fails. */
  const probe = async (p: EmbeddingProvider, tag: string): Promise<ProviderError | null> => {
    try {
      await request(p, tag, [{ id: '', text: PROBE_TEXT }], true)
      return null
    } catch (e) {
      if (e instanceof Stop || !(e instanceof ProviderError)) throw e
      return e
    }
  }

  const blameAll = async (tag: string, unproven: readonly [QueueRow, ProviderError][]) => {
    for (const [row, err] of unproven) await blameRow(tag, row, err)
  }

  const systemic = async (tag: string, err: ProviderError) => {
    stats.systemic++
    stats.provider_errors[tag] = err.message
    await backOff([tag], err, 'systemic')
  }

  /** One batch of a tag: true when the tag may continue in this run. */
  const embedBatch = async (
    p: EmbeddingProvider,
    tag: string,
    rows: readonly QueueRow[],
  ): Promise<boolean> => {
    try {
      await request(p, tag, rows)
      return true
    } catch (e) {
      if (e instanceof Stop || !(e instanceof ProviderError)) throw e
      if (e.level !== 'input') {
        await handleNonInput(p, tag, rows, e)
        return false
      }
      const unproven: [QueueRow, ProviderError][] = []
      let stopped = false
      try {
        await bisect(p, tag, rows, e, unproven)
      } catch (x) {
        if (x instanceof EndTag || (x instanceof Stop && x.why === 'deadline')) {
          // the bisection ended early; leaves that failed before a later success of the tag are still blamed
          if (proven.has(tag)) await blameAll(tag, unproven)
          if (x instanceof EndTag) return false
          throw x
        }
        if (!(x instanceof Systemic)) throw x
        if (proven.has(tag)) {
          // three leaves in a row failed after a success: stop splitting and back off; leaves blamed after a
          // success stay blamed, the unproven ones get no attempt
          await systemic(tag, e)
          return false
        }
        stopped = true // three leaves failed with nothing proven: the probe below decides
      }
      if (!proven.has(tag)) {
        // every request of the tag failed (also a lone row, or a size-1 batch at the head): is the request wrong,
        // or only these inputs?
        const pe = await probe(p, tag)
        if (pe && pe.level !== 'input') {
          await handleNonInput(p, tag, [], pe)
          return false
        }
        if (pe) {
          await systemic(tag, e) // the probe text fails too: the request, not the inputs, is wrong
          return false
        }
      }
      await blameAll(tag, unproven)
      return !stopped // after three failed leaves the tag's turn ends even when the probe worked
    }
  }

  // ---- the run --------------------------------------------------------------------------------------

  for (const tag of await store.dueTags()) {
    const p = registry.byTag(tag)
    if (!p || providerState(p) !== 'ok') {
      stats.skipped_tags.push(tag) // no provider here (FTS-only until cut-over), or pulling, model_changed, ...
      continue
    }
    if (known.get(tag)?.backingOff) {
      stats.backoff_tags.push(tag)
      backedOff.add(tag)
      continue
    }
    active.push(tag)
    used.set(tag, 0)
  }

  try {
    while (active.length > 0) {
      let tag = active[0] as string
      for (const t of active) if ((used.get(t) ?? 0) < (used.get(tag) ?? 0)) tag = t
      const p = registry.byTag(tag) // looked up again: the config may have been reloaded
      if (!p || providerState(p) !== 'ok') {
        drop([tag])
        continue
      }
      let n = Math.min(tuner.size(tag, p.batch), p.batch.max)
      while (n > 1 && now() + timeoutFor(p, tag, n) > ctx.deadline) n = Math.floor(n / 2)
      if (now() + timeoutFor(p, tag, n) > ctx.deadline) {
        drop([tag]) // does not fit in the budget; its rows stay due
        continue
      }
      guard()
      const rows = await store.dueRows(tag, n)
      if (rows.length === 0) {
        drop([tag])
        continue
      }
      if (!(await embedBatch(p, tag, rows))) drop([tag])
    }
  } catch (err) {
    if (!(err instanceof Stop) || err.why !== 'deadline') throw err
  }

  for (const [tag, count] of parkedByTag) logger.warn({ tag, count }, 'embed-pending chunks parked')
  const servable = new Set<string>()
  for (const tag of await store.dueTags()) {
    const p = registry.byTag(tag)
    if (p && providerState(p) === 'ok' && !backedOff.has(tag)) servable.add(tag)
  }
  stats.remaining = servable.size === 0 ? 0 : await store.countDue([...servable])
}

function stopFrom(signal: AbortSignal): Stop {
  const reason: unknown = signal.reason
  return reason instanceof LeaseLostError ? new Stop('lease', reason) : new Stop('aborted')
}
