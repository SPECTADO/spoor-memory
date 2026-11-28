import { describe, expect, it } from 'vitest'
import { RateWindow } from './limiter.js'

describe('RateWindow', () => {
  it('lets `limit` events through per key and window, then refuses until the window ends', () => {
    let t = 1000
    const w = new RateWindow({ limit: 3, windowMs: 60_000, now: () => t })
    expect([w.take('a'), w.take('a'), w.take('a'), w.take('a')]).toEqual([true, true, true, false])
    // another key has its own budget
    expect(w.take('b')).toBe(true)
    t += 59_999
    expect(w.take('a')).toBe(false)
    t += 1
    expect(w.take('a')).toBe(true)
  })

  it('tracks at most maxKeys keys: expired windows go first, then the oldest', () => {
    let t = 0
    const w = new RateWindow({ limit: 1, windowMs: 1000, maxKeys: 3, now: () => t })
    w.take('a')
    t = 600
    w.take('b')
    w.take('c')
    t = 1100 // a expired
    w.take('d')
    expect(w.size).toBe(3)
    expect(w.take('b')).toBe(false)
    w.take('e') // nothing expired: the oldest (b) is dropped
    expect(w.size).toBe(3)
    expect(w.take('b')).toBe(true)
  })
})
