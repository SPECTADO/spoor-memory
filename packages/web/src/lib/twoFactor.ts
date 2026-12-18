/** Small pure helpers of the two-factor screens (docs/design/two-factor.md section 9). */
import {
  recoveryCodeSchema,
  type SecondFactorMethod,
  type TwoFactorStatusJson,
  totpCodeSchema,
} from '@spoor/shared'
import type { ApiError } from '../api/client'
import { browserSupportsWebAuthn } from './webauthn'

export const isTotpCode = (v: string): boolean => totpCodeSchema.safeParse(v).success
export const isRecoveryCode = (v: string): boolean => recoveryCodeSchema.safeParse(v).success

export const METHOD_ORDER: readonly SecondFactorMethod[] = ['passkey', 'totp', 'recovery_code']

export const METHOD_LABEL: Record<SecondFactorMethod, string> = {
  passkey: 'a passkey',
  totp: 'an authenticator code',
  recovery_code: 'a recovery code',
}

/** The methods of the signed-in user that work now, in the order they are offered. */
export function usableMethods(s: TwoFactorStatusJson): SecondFactorMethod[] {
  const out: SecondFactorMethod[] = []
  if (s.passkeys.available && browserSupportsWebAuthn() && s.passkeys.items.some((p) => p.usable)) {
    out.push('passkey')
  }
  if (s.totp.state === 'on') out.push('totp')
  if (s.recovery_codes.left > 0) out.push('recovery_code')
  return out
}

/** Whether `reauth_until` is still in the future. */
export const isFresh = (reauthUntil: string | null | undefined, now = Date.now()): boolean =>
  reauthUntil != null && Date.parse(reauthUntil) > now

/** "about 15 minutes", "about 2 hours". */
export function waitText(seconds: number): string {
  if (seconds < 90) return 'a minute'
  const minutes = Math.ceil(seconds / 60)
  if (minutes < 90) return `about ${minutes} minutes`
  return `about ${Math.ceil(minutes / 60)} hours`
}

/** `second_factor_locked`: too many wrong codes. A passkey is not counted, so it is the way around. */
export function lockedText(e: ApiError): string {
  const s = e.details?.retry_after_s
  const wait = typeof s === 'number' ? ` Try again in ${waitText(s)}.` : ''
  return `Too many wrong codes, so entering codes is locked for now.${wait} A passkey still works.`
}

/** `invalid_second_factor` for a code. The server does not say whether it was wrong or used, so both are named. */
export const WRONG_TOTP_TEXT =
  'That code is wrong, or it was already used. Wait for the next code in your app and try again.'
export const WRONG_RECOVERY_CODE_TEXT = 'That recovery code is wrong or was already used.'

export const TOTP_UNAVAILABLE_TEXT =
  'Your authenticator app cannot be used on this server right now. Use another method.'
