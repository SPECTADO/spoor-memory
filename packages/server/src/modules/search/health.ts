/**
 * The `embedding_model_health` store (docs/design/embedding-providers.md sections 3.3 and 3.5, ADR-0075): one row
 * per model tag with the last success, the last failure (kind, level, sanitised text), consecutive provider-level
 * failures, the model backoff, the tuner's batch size and the last latency.
 *
 * - The embed-pending job reads the table fresh at the start of a run (`read`) and writes every outcome at once.
 * - Inline callers (the write path, query embeddings) read the backoff from a per-process cache of the whole table,
 *   refreshed every 10 s (`inBackoff`). An inline success clears the backoff (a success proves the model works)
 *   and is written at most once per tag per 10 s; an inline failure updates `last_error` only, never the backoff
 *   or a chunk's attempts: only the job decides those.
 * - Times are compared in the database (`now()`), so another process's clock does not matter and tests can move
 *   time by writing `backoff_until` and `last_ok_at` directly.
 */
import { sql } from 'drizzle-orm'
import type { Db } from '../../lib/db.js'
import { ERROR_TEXT_MAX, type ProviderError } from './providers/errors.js'

/** `last_error_level` (the CHECK of migration 0014). */
export type HealthLevel = 'provider' | 'model' | 'systemic' | 'chunk'

/** What a run needs to know of a tag. */
export interface TagHealth {
  /** `backoff_until > now()`. */
  backingOff: boolean
  /** ms since `last_ok_at`, or null when the tag never succeeded. */
  lastOkAgeMs: number | null
}

/** How long a model backs off after provider-level failure number `f`: 2^(f-1) minutes, at most 30. */
export const BACKOFF_MAX_MS = 30 * 60_000
/** A `Retry-After` longer than this is not believed. */
export const RETRY_AFTER_MAX_MS = 24 * 60 * 60_000
/** The inline cache's age, and the least time between two inline success writes of a tag. */
export const INLINE_CACHE_MS = 10_000

export interface HealthOptions {
  /** Process clock for the inline cache (tests). */
  now?: () => number
}

export class EmbeddingHealth {
  readonly #db: Db
  readonly #now: () => number
  #cache = new Map<string, TagHealth>()
  #cacheAt = Number.NEGATIVE_INFINITY
  #loading: Promise<void> | undefined
  readonly #lastInlineWrite = new Map<string, number>()

  constructor(db: Db, opts: HealthOptions = {}) {
    this.#db = db
    this.#now = opts.now ?? Date.now
  }

  /** Every tag's health, read now (and the inline cache refreshed with it). */
  async read(): Promise<Map<string, TagHealth>> {
    const res = await this.#db.execute<{ tag: string; backing_off: boolean; ok_age_ms: number | null }>(sql`
      SELECT tag, coalesce(backoff_until > now(), false) AS backing_off,
             (extract(epoch FROM now() - last_ok_at) * 1000)::float8 AS ok_age_ms
      FROM embedding_model_health`)
    const map = new Map<string, TagHealth>()
    for (const r of res.rows) {
      map.set(r.tag, {
        backingOff: r.backing_off,
        lastOkAgeMs: r.ok_age_ms === null ? null : Math.max(0, Number(r.ok_age_ms)),
      })
    }
    this.#cache = new Map(map)
    this.#cacheAt = this.#now()
    return map
  }

  /** Drop the inline cache (the next `inBackoff` reads the table). */
  invalidate(): void {
    this.#cacheAt = Number.NEGATIVE_INFINITY
  }

  /** For the inline path: the tag is backing off (cached for 10 s). A failed read counts as no backoff. */
  async inBackoff(tag: string): Promise<boolean> {
    if (this.#now() - this.#cacheAt >= INLINE_CACHE_MS) {
      this.#loading ??= this.read()
        .then(() => undefined)
        .catch(() => {
          this.#cacheAt = this.#now() // do not retry on every write while the database struggles
        })
        .finally(() => {
          this.#loading = undefined
        })
      await this.#loading
    }
    return this.#cache.get(tag)?.backingOff ?? false
  }

  /** A successful request of the job: clears the backoff and the failure count. */
  async success(tag: string, info: { latencyMs: number; batchSize?: number }): Promise<void> {
    this.#setCache(tag, { backingOff: false, lastOkAgeMs: 0 })
    this.#lastInlineWrite.set(tag, this.#now())
    await this.#writeSuccess(tag, info.latencyMs, info.batchSize ?? null)
  }

  /**
   * A provider-level, model-level or systemic failure: the tags back off for
   * `max(min(2^(f-1) minutes, 30 minutes), Retry-After)`, `f` being the tag's consecutive failures.
   */
  async failure(tags: readonly string[], err: ProviderError, level: Exclude<HealthLevel, 'chunk'>) {
    const retryMs = Math.min(Math.max(0, err.retryAfterMs ?? 0), RETRY_AFTER_MAX_MS)
    const message = err.message.slice(0, ERROR_TEXT_MAX)
    for (const tag of tags) {
      this.#setCache(tag, { backingOff: true, lastOkAgeMs: this.#cache.get(tag)?.lastOkAgeMs ?? null })
      await this.#db.execute(sql`
        INSERT INTO embedding_model_health AS h
          (tag, last_error_at, last_error_kind, last_error_level, last_error, consecutive_failures, backoff_until,
           updated_at)
        VALUES (${tag}, now(), ${err.kind}, ${level}, ${message}, 1,
                now() + greatest(interval '1 minute', ${retryMs}::bigint * interval '1 millisecond'), now())
        ON CONFLICT (tag) DO UPDATE SET
          last_error_at = now(), last_error_kind = EXCLUDED.last_error_kind,
          last_error_level = EXCLUDED.last_error_level, last_error = EXCLUDED.last_error,
          consecutive_failures = h.consecutive_failures + 1,
          backoff_until = now() + greatest(
            least(power(2, least(h.consecutive_failures, 5)) * interval '1 minute', interval '30 minutes'),
            ${retryMs}::bigint * interval '1 millisecond'),
          updated_at = now()`)
    }
  }

  /** The last error of a tag without a backoff: a blamed chunk, a timeout, an inline failure. */
  async note(tag: string, err: ProviderError, level: HealthLevel): Promise<void> {
    await this.#db.execute(sql`
      INSERT INTO embedding_model_health AS h (tag, last_error_at, last_error_kind, last_error_level, last_error,
                                               updated_at)
      VALUES (${tag}, now(), ${err.kind}, ${level}, ${err.message.slice(0, ERROR_TEXT_MAX)}, now())
      ON CONFLICT (tag) DO UPDATE SET
        last_error_at = now(), last_error_kind = EXCLUDED.last_error_kind,
        last_error_level = EXCLUDED.last_error_level, last_error = EXCLUDED.last_error, updated_at = now()`)
  }

  /**
   * An inline request succeeded: the backoff is cleared at once in this process, and in the table when the tag
   * was not written in the last 10 s (later successes in that window are not written; they prove nothing new).
   */
  async inlineSuccess(tag: string, latencyMs: number): Promise<void> {
    const was = this.#cache.get(tag)
    this.#setCache(tag, { backingOff: false, lastOkAgeMs: 0 })
    const last = this.#lastInlineWrite.get(tag)
    if (was?.backingOff !== true && last !== undefined && this.#now() - last < INLINE_CACHE_MS) return
    this.#lastInlineWrite.set(tag, this.#now())
    await this.#writeSuccess(tag, latencyMs, null)
  }

  /** An inline request failed: `last_error` only, at once. */
  async inlineFailure(tag: string, err: ProviderError): Promise<void> {
    await this.note(tag, err, inlineLevel(err))
  }

  #setCache(tag: string, h: TagHealth): void {
    this.#cache.set(tag, h)
  }

  async #writeSuccess(tag: string, latencyMs: number, batchSize: number | null): Promise<void> {
    const ms = Math.max(0, Math.min(Math.round(latencyMs), 2_147_483_647))
    const size = batchSize === null ? null : Math.max(1, Math.min(Math.round(batchSize), 32_767))
    await this.#db.execute(sql`
      INSERT INTO embedding_model_health AS h (tag, last_ok_at, consecutive_failures, backoff_until, batch_size,
                                               last_latency_ms, updated_at)
      VALUES (${tag}, now(), 0, NULL, ${size}::smallint, ${ms}, now())
      ON CONFLICT (tag) DO UPDATE SET
        last_ok_at = now(), consecutive_failures = 0, backoff_until = NULL,
        batch_size = coalesce(EXCLUDED.batch_size, h.batch_size), last_latency_ms = EXCLUDED.last_latency_ms,
        updated_at = now()`)
  }
}

/** The level an inline failure is recorded with: what its kind says, `chunk` for an input-level kind. */
function inlineLevel(err: ProviderError): HealthLevel {
  switch (err.level) {
    case 'provider':
      return 'provider'
    case 'input':
      return 'chunk'
    default:
      return 'model'
  }
}
