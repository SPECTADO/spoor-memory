import { describe, expect, it } from 'vitest'
import { ApiError } from '../api/client'
import { twoFactorFixture } from '../test/utils'
import { isFresh, isRecoveryCode, isTotpCode, lockedText, usableMethods, waitText } from './twoFactor'

describe('codes', () => {
  it('accepts what an authenticator app shows, with or without the space', () => {
    expect(isTotpCode('123456')).toBe(true)
    expect(isTotpCode('123 456')).toBe(true)
    expect(isTotpCode('12345')).toBe(false)
    expect(isTotpCode('12345a')).toBe(false)
  })

  it('accepts a recovery code in the form it is shown or typed by hand', () => {
    expect(isRecoveryCode('ABCD-EFGH-JKMN-PQRS')).toBe(true)
    expect(isRecoveryCode('abcd efgh jkmn pqrs')).toBe(true)
    expect(isRecoveryCode('ABCD-EFGH')).toBe(false)
  })
})

describe('isFresh', () => {
  const now = Date.parse('2026-12-17T12:00:00Z')
  it('is true only for a time still ahead', () => {
    expect(isFresh('2026-12-17T12:05:00Z', now)).toBe(true)
    expect(isFresh('2026-12-17T11:59:59Z', now)).toBe(false)
    expect(isFresh(null, now)).toBe(false)
    expect(isFresh(undefined, now)).toBe(false)
  })
})

describe('lock text', () => {
  it('rounds a wait to words', () => {
    expect(waitText(30)).toBe('a minute')
    expect(waitText(900)).toBe('about 15 minutes')
    expect(waitText(24 * 3600)).toBe('about 24 hours')
  })

  it('names the wait and the way around', () => {
    const e = new ApiError(429, {
      error: 'second_factor_locked',
      request_id: 'r',
      details: { retry_after_s: 900 },
    })
    expect(lockedText(e)).toBe(
      'Too many wrong codes, so entering codes is locked for now. Try again in about 15 minutes. A passkey still works.',
    )
    expect(lockedText(new ApiError(429, { error: 'second_factor_locked', request_id: 'r' }))).not.toContain(
      'Try again in',
    )
  })
})

describe('usableMethods', () => {
  it('lists what works now, passkey first', () => {
    const s = twoFactorFixture({
      enabled: true,
      totp: { available: true, state: 'on', confirmed_at: '2026-12-01T00:00:00Z' },
      passkeys: {
        available: true,
        items: [
          {
            id: 'p1',
            name: 'Laptop',
            created_at: '2026-12-01T00:00:00Z',
            last_used_at: null,
            backed_up: false,
            usable: true,
          },
        ],
      },
      recovery_codes: { left: 4, total: 10 },
    })
    // jsdom has no WebAuthn, so the passkey is not offered here
    expect(usableMethods(s)).toEqual(['totp', 'recovery_code'])
  })

  it('leaves out an unreadable authenticator app and spent recovery codes', () => {
    const s = twoFactorFixture({
      enabled: true,
      totp: { available: false, state: 'unreadable', confirmed_at: '2026-12-01T00:00:00Z' },
      recovery_codes: { left: 0, total: 10 },
    })
    expect(usableMethods(s)).toEqual([])
  })
})
