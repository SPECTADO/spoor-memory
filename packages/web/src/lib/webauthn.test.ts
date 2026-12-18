import { describe, expect, it } from 'vitest'
import { ApiError } from '../api/client'
import { promptFailure } from './webauthn'

const named = (name: string) => Object.assign(new Error('x'), { name })

describe('promptFailure', () => {
  it('reads a closed, timed-out or replaced prompt as cancelled', () => {
    expect(promptFailure(named('NotAllowedError'))).toBe('cancelled')
    expect(promptFailure(named('AbortError'))).toBe('cancelled')
  })

  it('knows a passkey that is already registered', () => {
    expect(promptFailure(named('InvalidStateError'))).toBe('already_registered')
  })

  it('calls anything else a browser or device that cannot do it', () => {
    expect(promptFailure(named('NotSupportedError'))).toBe('unsupported')
    expect(promptFailure(named('SecurityError'))).toBe('unsupported')
    expect(promptFailure(new Error('WebAuthn is not supported in this browser'))).toBe('unsupported')
  })

  it('leaves server errors and non-errors to the caller', () => {
    expect(promptFailure(new ApiError(401, { error: 'invalid_passkey', request_id: 'r' }))).toBeNull()
    expect(promptFailure('nope')).toBeNull()
    expect(promptFailure(null)).toBeNull()
  })
})
