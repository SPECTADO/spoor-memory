/**
 * The embed-pending batch tuner (docs/design/embedding-providers.md section 3.5, ADR-0075): per process and per
 * model tag, in memory. A restart learns the size again within a few batches.
 *
 * - `size` starts at the provider's `batch.initial` and never exceeds `batch.max`;
 * - a timeout or a rate limit halves it (to at least 1);
 * - three fast successes in a row (under 40 % of the request's timeout) double it;
 * - a size-1 timeout without a success in the run ("slow, not broken") doubles the tag's timeout factor, and three
 *   successes in a row halve it again, to at least 1.
 */

export interface BatchLimits {
  readonly initial: number
  readonly max: number
}

/** A success faster than this share of its timeout counts towards growing the batch. */
export const FAST_SHARE = 0.4
/** Successes in a row that double the size, and that halve a boosted timeout factor. */
export const STREAK = 3
/** The timeout factor never goes past this; the provider's cap applies on top (embed-queue.ts). */
export const MAX_TIMEOUT_FACTOR = 16

interface TagState {
  size: number
  /** Fast successes in a row. */
  fast: number
  /** Successes in a row (any speed), for the timeout factor's decay. */
  ok: number
  factor: number
}

export class BatchTuner {
  readonly #tags = new Map<string, TagState>()

  #state(tag: string, limits: BatchLimits): TagState {
    let s = this.#tags.get(tag)
    if (!s) {
      s = { size: clamp(limits.initial, limits.max), fast: 0, ok: 0, factor: 1 }
      this.#tags.set(tag, s)
    }
    // a reloaded provider may have a lower max than the size learned so far
    s.size = clamp(s.size, limits.max)
    return s
  }

  /** The next request's batch size. */
  size(tag: string, limits: BatchLimits): number {
    return this.#state(tag, limits).size
  }

  /** The multiplier on the provider's `timeoutMs(n)` (1 unless boosted). */
  factor(tag: string): number {
    return this.#tags.get(tag)?.factor ?? 1
  }

  /** A request timed out, or was rate limited: half the size for the next requests. */
  timeout(tag: string, limits: BatchLimits): void {
    const s = this.#state(tag, limits)
    s.size = Math.max(1, Math.floor(s.size / 2))
    s.fast = 0
    s.ok = 0
  }

  /** A single input timed out with nothing proven in the run: the provider is slow, give it longer. */
  boostTimeout(tag: string, limits: BatchLimits): void {
    const s = this.#state(tag, limits)
    s.factor = Math.min(MAX_TIMEOUT_FACTOR, s.factor * 2)
    s.ok = 0
  }

  /** A request of the tag succeeded in `ms`, with `timeoutMs` as its budget. */
  success(tag: string, limits: BatchLimits, ms: number, timeoutMs: number): void {
    const s = this.#state(tag, limits)
    s.ok++
    if (s.ok >= STREAK) {
      s.factor = Math.max(1, s.factor / 2)
      s.ok = 0
    }
    if (ms < FAST_SHARE * timeoutMs) s.fast++
    else s.fast = 0
    if (s.fast >= STREAK) {
      s.size = Math.min(limits.max, s.size * 2)
      s.fast = 0
    }
  }
}

function clamp(size: number, max: number): number {
  return Math.max(1, Math.min(Math.floor(size), Math.max(1, Math.floor(max))))
}
