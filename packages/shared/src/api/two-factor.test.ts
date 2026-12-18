import { describe, expect, it } from 'vitest'
import { ERROR_STATUS } from '../errors.js'
import {
  CREDENTIAL_ID_MAX,
  formatRecoveryCode,
  isMfaRequired,
  normalizeRecoveryCode,
  passkeyAddRequest,
  passkeyAssertionRequest,
  passkeyRpId,
  policyCovers,
  policyLowers,
  RECOVERY_CODE_ALPHABET,
  RECOVERY_CODE_LENGTH,
  reauthRequest,
  recoveryCodeRequest,
  resolveTwoFactorPolicy,
  totpCodeRequest,
  twoFactorPolicyRequest,
} from './two-factor.js'

const assertion = {
  id: 'Y3JlZA',
  rawId: 'Y3JlZA',
  type: 'public-key',
  authenticatorAttachment: 'platform',
  clientExtensionResults: {},
  response: { clientDataJSON: 'e30', authenticatorData: 'AAAA', signature: 'AAAA', userHandle: 'AAAA' },
}
const registration = {
  id: 'Y3JlZA',
  rawId: 'Y3JlZA',
  type: 'public-key',
  clientExtensionResults: { credProps: { rk: true } },
  response: { clientDataJSON: 'e30', attestationObject: 'AAAA', transports: ['usb', 'internal'] },
}

describe('codes', () => {
  it('takes a TOTP code as apps show it and nothing but six ASCII digits', () => {
    expect(totpCodeRequest.parse({ code: ' 012 345 ' }).code).toBe('012345')
    for (const code of ['12345', '1234567', '12345a', '-12345', '', '١٢٣٤٥٦', ' '.repeat(30)]) {
      expect(totpCodeRequest.safeParse({ code }).success, code).toBe(false)
    }
    expect(totpCodeRequest.safeParse({ code: 123456 }).success).toBe(false)
    expect(totpCodeRequest.safeParse({ code: '123456', user_id: 'x' }).success).toBe(false)
  })

  it('reads a recovery code in any case, with or without dashes, and with look-alike letters', () => {
    const want = '0123456789ABCDEF'
    expect(recoveryCodeRequest.parse({ code: '0123-4567-89AB-CDEF' }).code).toBe(want)
    expect(recoveryCodeRequest.parse({ code: ' o1234567 89abcdef ' }).code).toBe('0123456789ABCDEF')
    expect(recoveryCodeRequest.parse({ code: 'OI23-4567-89AB-CDEF' }).code).toBe(want)
    expect(recoveryCodeRequest.parse({ code: 'ol23-4567-89ab-cdef' }).code).toBe(want)
    for (const code of ['0123-4567-89AB-CDE', '0123-4567-89AB-CDEFG', 'U123-4567-89AB-CDEF', '']) {
      expect(recoveryCodeRequest.safeParse({ code }).success, code).toBe(false)
    }
  })

  it('accepts every letter of the alphabet and formats what it normalises', () => {
    expect(new Set(RECOVERY_CODE_ALPHABET).size).toBe(32)
    for (let i = 0; i < RECOVERY_CODE_ALPHABET.length; i += RECOVERY_CODE_LENGTH) {
      const code = RECOVERY_CODE_ALPHABET.slice(i, i + RECOVERY_CODE_LENGTH)
      const shown = formatRecoveryCode(code)
      expect(shown).toMatch(/^.{4}-.{4}-.{4}-.{4}$/)
      expect(normalizeRecoveryCode(shown)).toBe(code)
      expect(recoveryCodeRequest.parse({ code: shown }).code).toBe(code)
    }
  })
})

describe('passkey messages', () => {
  it('accepts what the browser library sends and keeps no extension output', () => {
    expect(passkeyAssertionRequest.parse({ response: assertion }).response.response.userHandle).toBe('AAAA')
    const added = passkeyAddRequest.parse({ name: ' Laptop\u202E ', response: registration })
    expect(added.name).toBe('Laptop')
    expect(added.response.clientExtensionResults).toEqual({})
  })

  it('drops unknown and repeated transports instead of refusing the passkey', () => {
    const response = {
      ...registration,
      response: { ...registration.response, transports: ['usb', 'telepathy', 'usb', 'hybrid'] },
    }
    expect(passkeyAddRequest.parse({ name: 'Key', response }).response.response.transports).toEqual([
      'hybrid',
      'usb',
    ])
  })

  it('refuses other encodings, other types, unknown fields, oversized values and a nameless passkey', () => {
    const bad = (over: object, inner: object = {}) =>
      passkeyAssertionRequest.safeParse({
        response: { ...assertion, ...over, response: { ...assertion.response, ...inner } },
      }).success
    expect(bad({})).toBe(true)
    expect(bad({ id: 'a+b/' })).toBe(false)
    expect(bad({ id: 'a'.repeat(CREDENTIAL_ID_MAX + 1) })).toBe(false)
    expect(bad({ type: 'password' })).toBe(false)
    expect(bad({ user_id: 'x' })).toBe(false)
    expect(bad({ clientExtensionResults: null })).toBe(false)
    expect(bad({ clientExtensionResults: [] })).toBe(false)
    expect(bad({ clientExtensionResults: undefined })).toBe(false)
    expect(bad({}, { signature: 'A'.repeat(8193) })).toBe(false)
    expect(bad({}, { signature: '' })).toBe(false)
    expect(bad({}, { userHandle: 'A'.repeat(129) })).toBe(false)
    expect(passkeyAddRequest.safeParse({ name: ' ', response: registration }).success).toBe(false)
    expect(passkeyAddRequest.safeParse({ response: registration }).success).toBe(false)
  })
})

describe('reauthRequest', () => {
  it('takes the password alone or with exactly one second factor', () => {
    expect(reauthRequest.parse({ password: 'x' })).toEqual({ password: 'x' })
    expect(
      reauthRequest.parse({ password: 'x', second_factor: { method: 'totp', code: '123 456' } })
        .second_factor,
    ).toEqual({ method: 'totp', code: '123456' })
    expect(
      reauthRequest.safeParse({ password: 'x', second_factor: { method: 'passkey', response: assertion } })
        .success,
    ).toBe(true)
  })

  it('refuses a factor without a password, a mixed one and a code of the wrong kind', () => {
    const totp = { method: 'totp', code: '123456' }
    expect(reauthRequest.safeParse({ second_factor: totp }).success).toBe(false)
    expect(reauthRequest.safeParse({ password: '', second_factor: totp }).success).toBe(false)
    expect(
      reauthRequest.safeParse({ password: 'x', second_factor: { ...totp, response: assertion } }).success,
    ).toBe(false)
    expect(
      reauthRequest.safeParse({ password: 'x', second_factor: { ...totp, method: 'recovery_code' } }).success,
    ).toBe(false)
    expect(
      reauthRequest.safeParse({ password: 'x', second_factor: { method: 'sms', code: '1' } }).success,
    ).toBe(false)
  })
})

describe('login response', () => {
  it('tells a finished login from one that needs a second step', () => {
    const user = { id: 'u', email: 'a@b.c', name: 'A', is_admin: false, shared_editor: false }
    expect(isMfaRequired({ user })).toBe(false)
    expect(isMfaRequired({ mfa_required: true, methods: [], expires_at: 'x' })).toBe(true)
  })
})

describe('instance policy', () => {
  it('is off without a row and all when the stored value cannot be read', () => {
    expect(resolveTwoFactorPolicy(null)).toBe('off')
    expect(resolveTwoFactorPolicy(undefined)).toBe('off')
    expect(resolveTwoFactorPolicy({ policy: 'admins' })).toBe('admins')
    expect(resolveTwoFactorPolicy({ policy: 'off' })).toBe('off')
    for (const damaged of [{}, { policy: 'none' }, { policy: null }, 'off', []]) {
      expect(resolveTwoFactorPolicy(damaged), JSON.stringify(damaged)).toBe('all')
    }
    expect(twoFactorPolicyRequest.safeParse({ policy: 'some' }).success).toBe(false)
  })

  it('covers admins only or everyone', () => {
    const [admin, user] = [{ is_admin: true }, { is_admin: false }]
    expect([policyCovers('off', admin), policyCovers('off', user)]).toEqual([false, false])
    expect([
      policyLowers('all', 'admins'),
      policyLowers('admins', 'off'),
      policyLowers('all', 'off'),
    ]).toEqual([true, true, true])
    expect([policyLowers('off', 'all'), policyLowers('admins', 'all'), policyLowers('all', 'all')]).toEqual([
      false,
      false,
      false,
    ])
    expect([policyCovers('admins', admin), policyCovers('admins', user)]).toEqual([true, false])
    expect([policyCovers('all', admin), policyCovers('all', user)]).toEqual([true, true])
  })
})

describe('passkeyRpId', () => {
  it('is the host without the port on https, and localhost on either scheme', () => {
    expect(passkeyRpId('https://spoor.example.com')).toBe('spoor.example.com')
    expect(passkeyRpId('https://Spoor.Example.com:8443')).toBe('spoor.example.com')
    expect(passkeyRpId('http://localhost:3000')).toBe('localhost')
    expect(passkeyRpId('https://localhost')).toBe('localhost')
    expect(passkeyRpId('https://1.example.com')).toBe('1.example.com')
  })

  it('is null on plain http and for every form of an IP address', () => {
    for (const origin of [
      'http://spoor.example.com',
      'http://localhost.example.com',
      'http://127.0.0.1:3000',
      'https://192.168.1.10',
      'https://0x7f.1',
      'https://2130706433',
      'https://[::1]:3000',
    ]) {
      expect(passkeyRpId(origin), origin).toBeNull()
    }
  })
})

describe('error codes', () => {
  it('has its own code and status for every refusal of the feature', () => {
    expect(ERROR_STATUS).toMatchObject({
      challenge_expired: 400,
      invalid_second_factor: 401,
      invalid_passkey: 401,
      two_factor_setup_required: 403,
      reauth_required: 403,
      last_factor: 409,
      two_factor_off: 409,
      totp_unavailable: 409,
      passkeys_unavailable: 409,
      passkey_limit: 409,
      second_factor_locked: 429,
    })
  })
})
