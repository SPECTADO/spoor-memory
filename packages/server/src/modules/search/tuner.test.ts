import { describe, expect, it } from 'vitest'
import { BatchTuner, MAX_TIMEOUT_FACTOR } from './tuner.js'

const limits = { initial: 8, max: 32 }

describe('BatchTuner (embedding-providers.md section 3.5)', () => {
  it('starts at batch.initial, never above max, per tag', () => {
    const t = new BatchTuner()
    expect(t.size('a', limits)).toBe(8)
    expect(t.size('b', { initial: 64, max: 16 })).toBe(16)
    expect(t.factor('a')).toBe(1)
  })

  it('halves on a timeout (or rate limit) down to 1', () => {
    const t = new BatchTuner()
    const sizes: number[] = []
    for (let i = 0; i < 5; i++) {
      t.timeout('a', limits)
      sizes.push(t.size('a', limits))
    }
    expect(sizes).toEqual([4, 2, 1, 1, 1])
  })

  it('doubles after 3 fast successes in a row, never above max; a slow one resets the streak', () => {
    const t = new BatchTuner()
    t.success('a', limits, 10, 100)
    t.success('a', limits, 10, 100)
    t.success('a', limits, 50, 100) // not under 40 % of the timeout
    expect(t.size('a', limits)).toBe(8)
    for (let i = 0; i < 3; i++) t.success('a', limits, 10, 100)
    expect(t.size('a', limits)).toBe(16)
    for (let i = 0; i < 9; i++) t.success('a', limits, 10, 100)
    expect(t.size('a', limits)).toBe(32)
  })

  it('a timeout resets the fast streak', () => {
    const t = new BatchTuner()
    t.success('a', limits, 10, 100)
    t.success('a', limits, 10, 100)
    t.timeout('a', limits)
    t.success('a', limits, 10, 100)
    expect(t.size('a', limits)).toBe(4)
  })

  it('boostTimeout doubles the factor up to its cap; 3 successes halve it again, to at least 1', () => {
    const t = new BatchTuner()
    t.boostTimeout('a', limits)
    t.boostTimeout('a', limits)
    expect(t.factor('a')).toBe(4)
    for (let i = 0; i < 10; i++) t.boostTimeout('a', limits)
    expect(t.factor('a')).toBe(MAX_TIMEOUT_FACTOR)
    for (let i = 0; i < 3; i++) t.success('a', limits, 90, 100)
    expect(t.factor('a')).toBe(MAX_TIMEOUT_FACTOR / 2)
    for (let i = 0; i < 30; i++) t.success('a', limits, 90, 100)
    expect(t.factor('a')).toBe(1)
  })

  it('a lower max after a reload caps a size learned before', () => {
    const t = new BatchTuner()
    for (let i = 0; i < 6; i++) t.success('a', limits, 1, 100)
    expect(t.size('a', limits)).toBe(32)
    expect(t.size('a', { initial: 8, max: 10 })).toBe(10)
  })
})
