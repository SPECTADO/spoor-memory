/**
 * Pure geometry of the swimlane timeline (`ui/Timeline.tsx`): the time scale, the axis ticks, the packing of
 * overlapping bars into rows, the order of nested lanes, the spawn connector and the marker glyphs. No React, no
 * knowledge of live events: everything here is numbers in and numbers or path strings out.
 */

export interface TimeScale {
  t0: number
  t1: number
  /** Pixels of the plot, from `t0` (x = 0) to `t1` (x = width). */
  width: number
  x: (t: number) => number
  t: (x: number) => number
}

/** A linear scale from `[t0, t1]` ms to `[0, width]` px. An empty or reversed range gets one second. */
export function timeScale(t0: number, t1: number, width: number): TimeScale {
  const end = t1 > t0 ? t1 : t0 + 1000
  const span = end - t0
  return {
    t0,
    t1: end,
    width,
    x: (t) => ((t - t0) / span) * width,
    t: (x) => t0 + (x / width) * span,
  }
}

/** Tick steps in ms, from a second to a day: the first that gives at most `maxTicks` ticks is used. */
const STEPS_MS = [
  1000, 2000, 5000, 10_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000, 3_600_000,
  7_200_000, 10_800_000, 21_600_000, 43_200_000, 86_400_000,
]

/** The tick step (ms) for a visible span of `spanMs`. */
export function tickStep(spanMs: number, maxTicks = 8): number {
  for (const s of STEPS_MS) if (spanMs / s <= maxTicks) return s
  return STEPS_MS[STEPS_MS.length - 1] as number
}

/** Axis ticks (ms since the epoch, multiples of the step in UTC) inside `[t0, t1]`. */
export function timeTicks(t0: number, t1: number, maxTicks = 8): { step: number; ticks: number[] } {
  const step = tickStep(Math.max(1, t1 - t0), maxTicks)
  const ticks: number[] = []
  for (let t = Math.ceil(t0 / step) * step; t <= t1; t += step) ticks.push(t)
  return { step, ticks }
}

const two = (n: number) => String(n).padStart(2, '0')

/** `HH:mm:ss` of a tick (local time), without seconds when the step is a minute or more. */
export function formatTick(t: number, step: number): string {
  const d = new Date(t)
  const hm = `${two(d.getHours())}:${two(d.getMinutes())}`
  return step >= 60_000 ? hm : `${hm}:${two(d.getSeconds())}`
}

/**
 * The row of each span (sorted by start, row 0 first): the first row whose last span ended before this one
 * starts; with every one of `maxRows` busy the span shares the last row (it overlaps there, it is never dropped).
 */
export function packRows(spans: readonly { start: number; end: number }[], maxRows: number): number[] {
  const rows = Math.max(1, maxRows)
  const ends: number[] = []
  return spans.map((s) => {
    let row = ends.findIndex((e) => e <= s.start)
    if (row < 0) row = ends.length < rows ? ends.length : rows - 1
    ends[row] = Math.max(ends[row] ?? Number.NEGATIVE_INFINITY, s.end)
    return row
  })
}

export interface LaneNode {
  id: string
  /** The parent lane's id; null, or an id that is not in the list, puts the lane directly under the main lane. */
  parent: string | null
  start: number
}

/**
 * Lanes in drawing order below the main lane: a lane's children follow it, indented one level; siblings by
 * start (then id). `depth` is 1 for a direct child of the main agent. A cycle or an unknown parent never loses
 * a lane: what the walk did not reach is appended at depth 1.
 */
export function orderLanes(nodes: readonly LaneNode[]): { id: string; depth: number }[] {
  const ids = new Set(nodes.map((n) => n.id))
  const kids = new Map<string | null, LaneNode[]>()
  for (const n of nodes) {
    const key = n.parent !== null && n.parent !== n.id && ids.has(n.parent) ? n.parent : null
    kids.set(key, [...(kids.get(key) ?? []), n])
  }
  for (const list of kids.values()) list.sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : 1))
  const out: { id: string; depth: number }[] = []
  const seen = new Set<string>()
  const walk = (parent: string | null, depth: number) => {
    for (const n of kids.get(parent) ?? []) {
      if (seen.has(n.id)) continue
      seen.add(n.id)
      out.push({ id: n.id, depth })
      walk(n.id, depth + 1)
    }
  }
  walk(null, 1)
  for (const n of nodes) {
    if (!seen.has(n.id)) {
      seen.add(n.id)
      out.push({ id: n.id, depth: 1 })
    }
  }
  return out
}

/**
 * A spawn connector from `(x1, y1)` on the parent's lane to `(x2, y2)` at the child lane's start: a vertical
 * S-curve (the child is always below its parent), or a straight vertical line when both x are equal.
 */
export function connectorPath(x1: number, y1: number, x2: number, y2: number): string {
  const r = (n: number) => Math.round(n * 100) / 100
  if (x1 === x2) return `M${r(x1)} ${r(y1)}V${r(y2)}`
  const mid = (y1 + y2) / 2
  return `M${r(x1)} ${r(y1)}C${r(x1)} ${r(mid)} ${r(x2)} ${r(mid)} ${r(x2)} ${r(y2)}`
}

export type Glyph = 'circle' | 'square' | 'diamond' | 'triangle-up' | 'triangle-down'

/** The outline of a marker glyph centred on (0, 0) with half-size `s`. */
export function glyphPath(g: Glyph, s: number): string {
  switch (g) {
    case 'circle':
      return `M${-s} 0A${s} ${s} 0 1 0 ${s} 0A${s} ${s} 0 1 0 ${-s} 0Z`
    case 'square':
      return `M${-s} ${-s}H${s}V${s}H${-s}Z`
    case 'diamond':
      return `M0 ${-s}L${s} 0L0 ${s}L${-s} 0Z`
    case 'triangle-up':
      return `M0 ${-s}L${s} ${s}H${-s}Z`
    case 'triangle-down':
      return `M0 ${s}L${s} ${-s}H${-s}Z`
  }
}

/** Nearest-rank percentile (`p` in 0..1) of a list of numbers; null for an empty list. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))
  return sorted[i] as number
}
