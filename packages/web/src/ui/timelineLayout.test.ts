import { describe, expect, it } from 'vitest'
import {
  connectorPath,
  formatTick,
  glyphPath,
  orderLanes,
  packRows,
  percentile,
  tickStep,
  timeScale,
  timeTicks,
} from './timelineLayout'

describe('timeScale', () => {
  it('maps the range onto the width and back', () => {
    const s = timeScale(1000, 3000, 400)
    expect(s.x(1000)).toBe(0)
    expect(s.x(2000)).toBe(200)
    expect(s.x(3000)).toBe(400)
    expect(s.t(100)).toBe(1500)
  })
  it('gives an empty or reversed range one second', () => {
    expect(timeScale(5000, 5000, 100).t1).toBe(6000)
    expect(timeScale(5000, 1000, 100).x(5500)).toBe(50)
  })
})

describe('ticks', () => {
  it('takes the smallest step that gives at most the maximum', () => {
    expect(tickStep(60_000, 8)).toBe(10_000)
    expect(tickStep(10 * 86_400_000, 8)).toBe(86_400_000)
  })
  it('lists multiples of the step inside the range', () => {
    const { step, ticks } = timeTicks(1_500, 31_000, 8)
    expect(step).toBe(5000)
    expect(ticks).toEqual([5000, 10_000, 15_000, 20_000, 25_000, 30_000])
  })
  it('shows seconds only for steps under a minute', () => {
    const t = new Date(2026, 11, 4, 9, 5, 7).getTime()
    expect(formatTick(t, 5000)).toBe('09:05:07')
    expect(formatTick(t, 60_000)).toBe('09:05')
  })
})

describe('packRows', () => {
  it('puts overlapping spans in separate rows and reuses a free row', () => {
    expect(
      packRows(
        [
          { start: 0, end: 10 },
          { start: 5, end: 15 },
          { start: 10, end: 20 },
        ],
        3,
      ),
    ).toEqual([0, 1, 0])
  })
  it('shares the last row instead of dropping a span', () => {
    const spans = [0, 1, 2, 3].map((i) => ({ start: i, end: 100 }))
    expect(packRows(spans, 2)).toEqual([0, 1, 1, 1])
  })
})

describe('orderLanes', () => {
  it('nests children under their parent, siblings by start', () => {
    const out = orderLanes([
      { id: 'c', parent: 'a', start: 30 },
      { id: 'b', parent: null, start: 20 },
      { id: 'a', parent: null, start: 10 },
      { id: 'd', parent: 'c', start: 40 },
    ])
    expect(out).toEqual([
      { id: 'a', depth: 1 },
      { id: 'c', depth: 2 },
      { id: 'd', depth: 3 },
      { id: 'b', depth: 1 },
    ])
  })
  it('keeps a lane whose parent is unknown or part of a cycle', () => {
    const out = orderLanes([
      { id: 'x', parent: 'gone', start: 1 },
      { id: 'p', parent: 'q', start: 2 },
      { id: 'q', parent: 'p', start: 3 },
    ])
    expect(out.map((o) => o.id).sort()).toEqual(['p', 'q', 'x'])
    expect(out.find((o) => o.id === 'x')?.depth).toBe(1)
  })
})

describe('geometry', () => {
  it('draws a straight line for equal x and an S-curve otherwise', () => {
    expect(connectorPath(10, 5, 10, 60)).toBe('M10 5V60')
    expect(connectorPath(10, 0, 50, 40)).toBe('M10 0C10 20 50 20 50 40')
  })
  it('has a closed outline for every glyph', () => {
    for (const g of ['circle', 'square', 'diamond', 'triangle-up', 'triangle-down'] as const)
      expect(glyphPath(g, 5)).toMatch(/Z$/)
  })
})

describe('percentile', () => {
  it('uses the nearest rank and is null for no values', () => {
    expect(percentile([], 0.5)).toBeNull()
    expect(percentile([5, 1, 3], 0.5)).toBe(3)
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.95)).toBe(10)
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.5)).toBe(5)
  })
})
