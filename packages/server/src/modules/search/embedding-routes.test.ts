// The shared limiter of "Test connection", test embeds, probes and pulls (embedding-providers.md section 9.5).
import { describe, expect, it } from 'vitest'
import { ApiError } from '../../lib/errors.js'
import { ProbeLimiter } from './embedding-routes.js'

function refused(fn: () => unknown): { code: string; retryAfterS: number } {
  try {
    fn()
  } catch (err) {
    expect(err).toBeInstanceOf(ApiError)
    return err as { code: string; retryAfterS: number }
  }
  throw new Error('expected a refusal')
}

describe('ProbeLimiter', () => {
  it('one at a time per admin; released, the next one may start', () => {
    const l = new ProbeLimiter({ now: () => 0 })
    const release = l.acquire('a')
    expect(refused(() => l.acquire('a')).code).toBe('rate_limited')
    // another admin is not held up
    l.acquire('b')()
    release()
    release() // twice is harmless
    expect(() => l.acquire('a')).not.toThrow()
  })

  it('10 a minute per admin and 30 for the instance, with the seconds until a slot frees', () => {
    let now = 1_000_000
    const l = new ProbeLimiter({ now: () => now })
    for (let i = 0; i < 10; i++) {
      l.acquire('a')()
      now += 1000
    }
    const r = refused(() => l.acquire('a'))
    expect(r.code).toBe('rate_limited')
    expect(r.retryAfterS).toBe(50)
    now += 50_000
    expect(() => l.acquire('a')()).not.toThrow()

    const inst = new ProbeLimiter({ now: () => 0, perUserPerMinute: 100, instancePerMinute: 3 })
    inst.acquire('a')()
    inst.acquire('b')()
    inst.acquire('c')()
    expect(refused(() => inst.acquire('d')).retryAfterS).toBe(60)
  })
})
