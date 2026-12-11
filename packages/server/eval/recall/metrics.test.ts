import { describe, expect, it } from 'vitest'
import { CORPUS } from './corpus.js'
import {
  falsePositiveRate,
  hitAtK,
  ndcgAtK,
  type QueryRun,
  reciprocalRank,
  scoreByCategory,
  scoreRuns,
} from './metrics.js'
import { CATEGORIES, QUERIES } from './queries.js'

describe('hitAtK', () => {
  const rel = { b: 3 }
  it('is 1 only when a relevant item is within k', () => {
    expect(hitAtK(['a', 'b', 'c'], rel, 1)).toBe(0)
    expect(hitAtK(['a', 'b', 'c'], rel, 2)).toBe(1)
    expect(hitAtK(['a', 'c'], rel, 5)).toBe(0)
    expect(hitAtK([], rel, 5)).toBe(0)
  })
})

describe('reciprocalRank', () => {
  it('is 1 / rank of the first relevant item, 0 when absent', () => {
    expect(reciprocalRank(['b'], { b: 1 })).toBe(1)
    expect(reciprocalRank(['a', 'x', 'b'], { b: 1, c: 2 })).toBeCloseTo(1 / 3)
    expect(reciprocalRank(['a'], { b: 1 })).toBe(0)
  })
})

describe('ndcgAtK', () => {
  it('is 1 for the ideal order', () => {
    expect(ndcgAtK(['a', 'b'], { a: 3, b: 1 }, 10)).toBeCloseTo(1)
  })
  it('matches a hand computation for a swapped pair', () => {
    // dcg = 1 * 1 + 7 / log2(3); ideal = 7 + 1 / log2(3)
    const dcg = 1 + 7 / Math.log2(3)
    const ideal = 7 + 1 / Math.log2(3)
    expect(ndcgAtK(['b', 'a'], { a: 3, b: 1 }, 10)).toBeCloseTo(dcg / ideal)
  })
  it('counts only the first k results', () => {
    expect(ndcgAtK(['x', 'x2', 'a'], { a: 3 }, 2)).toBe(0)
  })
  it('does not reward unlabeled items and is 0 without labels', () => {
    expect(ndcgAtK(['x', 'y'], { a: 2 }, 10)).toBe(0)
    expect(ndcgAtK(['x'], {}, 10)).toBe(0)
  })
  it('penalises a missed second relevant item', () => {
    const v = ndcgAtK(['a'], { a: 3, b: 3 }, 10)
    expect(v).toBeCloseTo(1 / (1 + 1 / Math.log2(3)))
  })
})

describe('falsePositiveRate', () => {
  it('is the share of negative queries that returned something', () => {
    expect(falsePositiveRate([0, 2, 0, 1])).toBe(0.5)
    expect(falsePositiveRate([0, 0])).toBe(0)
    expect(falsePositiveRate([])).toBe(0)
  })
})

describe('scoreRuns and scoreByCategory', () => {
  const runs: QueryRun[] = [
    { id: 'q1', category: 'exact', ranked: ['a', 'x'], relevant: { a: 3 } },
    { id: 'q2', category: 'exact', ranked: ['x', 'y', 'b'], relevant: { b: 2 } },
    { id: 'q3', category: 'czech', ranked: ['x'], relevant: { c: 3 } },
    { id: 'n1', category: 'negative', ranked: ['x'], relevant: {} },
  ]
  it('averages over positive queries only', () => {
    const s = scoreRuns(runs)
    expect(s.n).toBe(3)
    expect(s.hit1).toBeCloseTo(1 / 3)
    expect(s.hit3).toBeCloseTo(2 / 3)
    expect(s.hit5).toBeCloseTo(2 / 3)
    expect(s.mrr).toBeCloseTo((1 + 1 / 3 + 0) / 3)
  })
  it('groups by category and leaves out the negative one', () => {
    const by = scoreByCategory(runs)
    expect(Object.keys(by)).toEqual(['exact', 'czech'])
    expect(by.exact?.mrr).toBeCloseTo((1 + 1 / 3) / 2)
    expect(by.czech?.hit5).toBe(0)
  })
})

describe('the frozen fixture', () => {
  const keys = new Map(CORPUS.map((i) => [i.key, i]))
  it('has the agreed size', () => {
    expect(CORPUS.length).toBeGreaterThanOrEqual(80)
    expect(CORPUS.length).toBeLessThanOrEqual(150)
    expect(QUERIES.length).toBeGreaterThanOrEqual(40)
    expect(QUERIES.length).toBeLessThanOrEqual(80)
  })
  it('has unique corpus keys and query ids', () => {
    expect(keys.size).toBe(CORPUS.length)
    expect(new Set(QUERIES.map((q) => q.id)).size).toBe(QUERIES.length)
  })
  it('labels only items that exist and are active', () => {
    for (const q of QUERIES) {
      for (const key of Object.keys(q.relevant)) {
        const item = keys.get(key)
        expect(item, `${q.id}: unknown key ${key}`).toBeDefined()
        expect(item?.state ?? 'active', `${q.id}: ${key} is inactive`).toBe('active')
      }
    }
  })
  it('supersedes only earlier items of the same space', () => {
    CORPUS.forEach((item, i) => {
      if (!item.supersedes) return
      const old = CORPUS.findIndex((o) => o.key === item.supersedes)
      expect(old, `${item.key} supersedes ${item.supersedes}`).toBeGreaterThanOrEqual(0)
      expect(old).toBeLessThan(i)
      expect(CORPUS[old]?.space).toBe(item.space)
      expect(CORPUS[old]?.state).toBe('superseded')
    })
  })
  it('has a successor for every superseded item', () => {
    for (const item of CORPUS.filter((i) => i.state === 'superseded')) {
      expect(
        CORPUS.some((o) => o.supersedes === item.key),
        item.key,
      ).toBe(true)
    }
  })
  it('covers every category, and negatives have no labels', () => {
    for (const c of CATEGORIES)
      expect(
        QUERIES.some((q) => q.category === c),
        c,
      ).toBe(true)
    for (const q of QUERIES) {
      expect(CATEGORIES).toContain(q.category)
      expect(Object.keys(q.relevant).length === 0, q.id).toBe(q.category === 'negative')
    }
  })
  it('has English and Czech items, decoys and inactive items', () => {
    expect(CORPUS.some((i) => i.lang === 'cs')).toBe(true)
    expect(CORPUS.some((i) => i.lang === 'en')).toBe(true)
    expect(CORPUS.some((i) => i.role === 'decoy-fts')).toBe(true)
    expect(CORPUS.some((i) => i.role === 'decoy-vec')).toBe(true)
    expect(CORPUS.filter((i) => i.state !== 'active' && i.state !== undefined).length).toBeGreaterThanOrEqual(
      5,
    )
  })
})
