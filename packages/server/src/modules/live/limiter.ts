/**
 * The event budget of the live endpoint: at most `limit` events per key (a token) in each `windowMs`. In memory,
 * per process; a restart forgets it, and with several instances each counts on its own. The only state of live
 * sessions that is not in the database.
 */
export interface RateWindowOptions {
  limit: number
  windowMs?: number
  /** Most keys tracked at once; expired windows are dropped first, then the oldest (memory bound). */
  maxKeys?: number
  now?: () => number
}

export class RateWindow {
  private readonly windows = new Map<string, { start: number; count: number }>()
  private readonly limit: number
  private readonly windowMs: number
  private readonly maxKeys: number
  private readonly now: () => number

  constructor(opts: RateWindowOptions) {
    this.limit = opts.limit
    this.windowMs = opts.windowMs ?? 60_000
    this.maxKeys = opts.maxKeys ?? 10_000
    this.now = opts.now ?? Date.now
  }

  /** Count one event; false when the key used up its window. */
  take(key: string): boolean {
    const now = this.now()
    let w = this.windows.get(key)
    if (!w || now - w.start >= this.windowMs) {
      if (!w && this.windows.size >= this.maxKeys) this.prune(now)
      w = { start: now, count: 0 }
      this.windows.set(key, w)
    }
    if (w.count >= this.limit) return false
    w.count++
    return true
  }

  /** Tracked keys (tests). */
  get size(): number {
    return this.windows.size
  }

  private prune(now: number): void {
    for (const [k, w] of this.windows) if (now - w.start >= this.windowMs) this.windows.delete(k)
    // still full: drop the oldest insertions (Map keeps insertion order)
    for (const k of this.windows.keys()) {
      if (this.windows.size < this.maxKeys) break
      this.windows.delete(k)
    }
  }
}
