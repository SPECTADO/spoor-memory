import {
  AUTH_CHALLENGE_ATTEMPTS as sharedAttempts,
  PASSKEY_TRANSPORTS as sharedTransports,
  spaces,
} from '@spoor/shared'
import { describe, expect, it } from 'vitest'
import { AUTH_CHALLENGE_ATTEMPTS, PASSKEY_TRANSPORTS, SPACES } from './schema.js'

describe('space lists', () => {
  it('the server SPACES mirrors the shared spaces (drizzle-kit loads schema.ts without workspace packages)', () => {
    expect([...SPACES]).toEqual([...spaces])
  })
})

describe('two-factor mirrors', () => {
  it('the CHECKs use the transports and the attempt limit of @spoor/shared', () => {
    expect([...PASSKEY_TRANSPORTS]).toEqual([...sharedTransports])
    expect(AUTH_CHALLENGE_ATTEMPTS).toBe(sharedAttempts)
  })
})
