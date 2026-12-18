/**
 * Two-factor login and passkeys: request and response shapes, limits and the two pure rules the server and the SPA
 * share (docs/design/two-factor.md). Objects are strict: unknown fields are rejected.
 *
 * The WebAuthn messages are the JSON forms of @simplewebauthn 14 (`RegistrationResponseJSON`,
 * `AuthenticationResponseJSON` and the two `…OptionsJSON`). They are declared here because this package depends on
 * neither half of that library; the types are structurally compatible in both directions. The schemas only bound
 * size and shape: whether a response is genuine is decided by the library on the server.
 */
import { z } from 'zod'
import { nameSchema, PASSWORD_MAX, type UserJson } from './auth.js'

// ---- limits ----------------------------------------------------------------------------------------------

export const TOTP_DIGITS = 6
export const TOTP_PERIOD_S = 30
/** A scanned but unconfirmed TOTP secret is usable this long. */
export const TOTP_SETUP_TTL_S = 600
export const PASSKEY_LIMIT = 20
export const RECOVERY_CODE_COUNT = 10
/** Characters of a recovery code without its dashes: 16 of a 32-letter alphabet are 80 random bits. */
export const RECOVERY_CODE_LENGTH = 16
/** Crockford base32: no I, L, O or U, so a code copied by hand is hard to misread. */
export const RECOVERY_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
/** The state between two steps (the challenge cookie and its row). */
export const AUTH_CHALLENGE_TTL_S = 300
/** Second-step attempts on one login; then the login starts again. */
export const AUTH_CHALLENGE_ATTEMPTS = 5
/** Consecutive wrong codes of one user, over all logins, before code entry is locked (and at each multiple). */
export const SECOND_FACTOR_LOCK_AFTER = 10
/** The first lock; each further one doubles, up to the maximum. */
export const SECOND_FACTOR_LOCK_BASE_S = 15 * 60
export const SECOND_FACTOR_LOCK_MAX_S = 24 * 3600
/** How long a re-authentication lets this session change 2FA (fixed, not extended by use). */
export const REAUTH_TTL_S = 600

// ---- codes -----------------------------------------------------------------------------------------------

/** Six digits; spaces are dropped, because authenticator apps show `123 456`. */
export const totpCodeSchema = z
  .string()
  .max(20)
  .transform((s) => s.replace(/\s/g, ''))
  .pipe(z.string().regex(/^[0-9]{6}$/, 'must be 6 digits'))

/** The form that is hashed: upper case, no spaces or dashes, O read as 0 and I or L as 1. */
export function normalizeRecoveryCode(s: string): string {
  return s.replace(/[\s-]/g, '').toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1')
}

/** `XXXX-XXXX-XXXX-XXXX`, the form that is shown. */
export function formatRecoveryCode(normalized: string): string {
  return (normalized.match(/.{1,4}/g) ?? []).join('-')
}

export const recoveryCodeSchema = z
  .string()
  .max(64)
  .transform(normalizeRecoveryCode)
  .pipe(z.string().regex(/^[0-9A-HJKMNP-TV-Z]{16}$/, 'must be 16 letters and digits'))

// ---- WebAuthn messages -------------------------------------------------------------------------------------

const b64url = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[A-Za-z0-9_-]+$/, 'must be base64url')

/** A credential id is at most 1023 bytes (WebAuthn level 3), 1364 characters as base64url. */
export const CREDENTIAL_ID_MAX = 1364
export const credentialIdSchema = b64url(CREDENTIAL_ID_MAX)

/** The transports Spoor stores and hands back to the browser; mirrored by the CHECK of `user_passkeys`. */
export const PASSKEY_TRANSPORTS = ['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb'] as const
export type PasskeyTransport = (typeof PASSKEY_TRANSPORTS)[number]

const knownTransports = (list: string[]): PasskeyTransport[] =>
  PASSKEY_TRANSPORTS.filter((t) => list.includes(t))

const credentialFields = {
  id: credentialIdSchema,
  rawId: credentialIdSchema,
  type: z.literal('public-key'),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
  // browser extension outputs: never read by Spoor, so any object is accepted and none of it is kept
  clientExtensionResults: z
    .custom<object>((v) => typeof v === 'object' && v !== null && !Array.isArray(v), 'must be an object')
    .transform(() => ({})),
}

/** What `startRegistration()` returns. */
export const passkeyRegistrationSchema = z.strictObject({
  ...credentialFields,
  response: z.strictObject({
    clientDataJSON: b64url(8192),
    attestationObject: b64url(65_536),
    authenticatorData: b64url(16_384).optional(),
    // only a hint for the browser: a value this list does not know is dropped, not an error
    transports: z.array(z.string().max(32)).max(16).transform(knownTransports).optional(),
    publicKeyAlgorithm: z.number().int().optional(),
    publicKey: b64url(8192).optional(),
  }),
})

/** What `startAuthentication()` returns. */
export const passkeyAssertionSchema = z.strictObject({
  ...credentialFields,
  response: z.strictObject({
    clientDataJSON: b64url(8192),
    authenticatorData: b64url(16_384),
    signature: b64url(8192),
    userHandle: b64url(128).optional(),
  }),
})

export type PasskeyRegistrationJson = z.output<typeof passkeyRegistrationSchema>
export type PasskeyAssertionJson = z.output<typeof passkeyAssertionSchema>

type Requirement = 'discouraged' | 'preferred' | 'required'

export interface PasskeyDescriptorJson {
  id: string
  /** Always `public-key`. */
  type: string
  transports?: string[]
}

/** For `startRegistration({ optionsJSON })`. Spoor always sends `required` for both requirements and `none`. */
export interface PasskeyCreationOptionsJson {
  rp: { id?: string; name: string }
  /** `id` is base64url of the 16 raw bytes of the user's uuid. */
  user: { id: string; name: string; displayName: string }
  challenge: string
  pubKeyCredParams: { alg: number; type: 'public-key' }[]
  timeout?: number
  excludeCredentials?: PasskeyDescriptorJson[]
  authenticatorSelection?: {
    authenticatorAttachment?: 'platform' | 'cross-platform'
    residentKey?: Requirement
    requireResidentKey?: boolean
    userVerification?: Requirement
  }
  attestation?: 'none' | 'direct' | 'enterprise' | 'indirect'
  hints?: ('hybrid' | 'security-key' | 'client-device')[]
  extensions?: { credProps?: boolean }
}

/**
 * For `startAuthentication({ optionsJSON })`. Spoor always sends `userVerification: 'required'`; there is no
 * `allowCredentials` for a login without a password.
 */
export interface PasskeyRequestOptionsJson {
  challenge: string
  rpId?: string
  timeout?: number
  allowCredentials?: PasskeyDescriptorJson[]
  userVerification?: Requirement
}

export interface PasskeyCreationOptionsResponse {
  options: PasskeyCreationOptionsJson
}
export interface PasskeyRequestOptionsResponse {
  options: PasskeyRequestOptionsJson
}

// ---- login ---------------------------------------------------------------------------------------------------

export const SECOND_FACTOR_METHODS = ['totp', 'passkey', 'recovery_code'] as const
export type SecondFactorMethod = (typeof SECOND_FACTOR_METHODS)[number]

/** 200 of `POST /auth/login` for a user with 2FA: no session yet, the challenge cookie is set. */
export interface MfaRequiredResponse {
  mfa_required: true
  /** What this user can use right now. Empty = nothing works (a lost secrets key or a changed host): ask an admin. */
  methods: SecondFactorMethod[]
  expires_at: string
}
export interface LoginCompleteResponse {
  user: UserJson
}
/** 200 of `POST /auth/login`. Tell the two apart with {@link isMfaRequired}. */
export type LoginResponse = LoginCompleteResponse | MfaRequiredResponse

export function isMfaRequired(r: LoginResponse): r is MfaRequiredResponse {
  return 'mfa_required' in r
}

/** `POST /auth/login/totp`. */
export const totpCodeRequest = z.strictObject({ code: totpCodeSchema })
/** `POST /auth/login/recovery`. */
export const recoveryCodeRequest = z.strictObject({ code: recoveryCodeSchema })
/** `POST /auth/login/passkey` (second step) and `POST /auth/passkey` (no password). */
export const passkeyAssertionRequest = z.strictObject({ response: passkeyAssertionSchema })

/** 200 of `POST /auth/login/recovery`. */
export interface RecoveryLoginResponse extends LoginCompleteResponse {
  recovery_codes_left: number
}

// ---- the account's own 2FA (`/me/two-factor`) ------------------------------------------------------------------

/** `GET /me` `two_factor`. `setup_required`: the policy covers the user, so only the setup routes answer. */
export interface MeTwoFactorJson {
  enabled: boolean
  setup_required: boolean
}

export interface PasskeyJson {
  id: string
  name: string
  created_at: string
  last_used_at: string | null
  /** Synced by a password manager or cloud keychain (the authenticator's backup flag). */
  backed_up: boolean
  /** False when it was registered under another host of `SPOOR_PUBLIC_URL`: the browser will not offer it. */
  usable: boolean
}

/** `on` = confirmed and readable. `unreadable` = confirmed, but the secrets key that sealed it is gone. */
export const TOTP_STATES = ['off', 'on', 'unreadable'] as const
export type TotpState = (typeof TOTP_STATES)[number]

/** `GET /me/two-factor`. */
export interface TwoFactorStatusJson {
  /** A confirmed TOTP (readable or not) or at least one passkey (usable or not). */
  enabled: boolean
  /** The instance policy covers this user, so the last factor cannot be removed. */
  required: boolean
  /** Until when this session may change 2FA without re-authenticating; null = not now. */
  reauth_until: string | null
  /** `available`: the server has `SPOOR_SECRETS_KEY`, so TOTP can be set up. */
  totp: { available: boolean; state: TotpState; confirmed_at: string | null }
  /** `available`: passkeys work under this `SPOOR_PUBLIC_URL`. */
  passkeys: { available: boolean; items: PasskeyJson[] }
  recovery_codes: { left: number; total: number }
}

const currentPassword = z
  .string()
  .min(1)
  .max(4 * PASSWORD_MAX)

/** `POST /me/two-factor/reauth`: the password and, when 2FA is on, a second factor. */
export const reauthRequest = z.strictObject({
  password: currentPassword,
  second_factor: z
    .discriminatedUnion('method', [
      z.strictObject({ method: z.literal('totp'), code: totpCodeSchema }),
      z.strictObject({ method: z.literal('recovery_code'), code: recoveryCodeSchema }),
      z.strictObject({ method: z.literal('passkey'), response: passkeyAssertionSchema }),
    ])
    .optional(),
})
export interface ReauthResponse {
  reauth_until: string
}

/** 200 of `POST /me/two-factor/totp/setup`. The secret appears only here. */
export interface TotpSetupResponse {
  /** Base32 without padding, for typing it in by hand. */
  secret: string
  /** The text of the QR code. */
  otpauth_uri: string
  expires_at: string
}

/** Every change of the own 2FA answers with the new state. */
export interface TwoFactorChangeResponse {
  two_factor: TwoFactorStatusJson
}
/** Adding a factor. `recovery_codes`: the new codes when it was the first factor (shown only here), else null. */
export interface FactorAddedResponse extends TwoFactorChangeResponse {
  recovery_codes: string[] | null
}
/** 201 of `POST /me/two-factor/passkeys`. */
export interface PasskeyAddedResponse extends FactorAddedResponse {
  passkey: PasskeyJson
}
/** 200 of `POST /me/two-factor/recovery-codes`. The codes appear only here. */
export interface RecoveryCodesResponse extends TwoFactorChangeResponse {
  recovery_codes: string[]
}

/** `POST /me/two-factor/passkeys`. */
export const passkeyAddRequest = z.strictObject({ name: nameSchema, response: passkeyRegistrationSchema })

// ---- the instance policy -----------------------------------------------------------------------------------------

export const TWO_FACTOR_POLICIES = ['off', 'admins', 'all'] as const
export type TwoFactorPolicy = (typeof TWO_FACTOR_POLICIES)[number]
/** The `instance_settings` key; its value is `{policy}`. */
export const TWO_FACTOR_SETTINGS_KEY = 'two_factor'

/** `PUT /two-factor/policy`; also the stored value and the answer of `GET` and `PUT`. */
export const twoFactorPolicyRequest = z.strictObject({ policy: z.enum(TWO_FACTOR_POLICIES) })
export type TwoFactorPolicyJson = z.output<typeof twoFactorPolicyRequest>

/**
 * The stored value as a policy. No row is `off` (the default). A value that cannot be read is `all`: a damaged row must
 * not switch a requirement off, and `all` still lets everyone in to set up 2FA.
 */
export function resolveTwoFactorPolicy(stored: unknown): TwoFactorPolicy {
  if (stored === null || stored === undefined) return 'off'
  const parsed = twoFactorPolicyRequest.safeParse(stored)
  return parsed.success ? parsed.data.policy : 'all'
}

export function policyCovers(policy: TwoFactorPolicy, user: { is_admin: boolean }): boolean {
  return policy === 'all' || (policy === 'admins' && user.is_admin)
}

/** Whether a change of the policy covers fewer users: it then needs the admin's fresh re-authentication. */
export function policyLowers(from: TwoFactorPolicy, to: TwoFactorPolicy): boolean {
  return TWO_FACTOR_POLICIES.indexOf(to) < TWO_FACTOR_POLICIES.indexOf(from)
}

// ---- where passkeys work -------------------------------------------------------------------------------------------

/**
 * The relying party id for an origin, or null when passkeys cannot work there: browsers allow them only on https with a
 * domain name, or on `localhost` (with http too). `URL` writes every form of an IPv4 address as four numbers and IPv6
 * in brackets, so those two patterns catch all addresses.
 */
export function passkeyRpId(publicOrigin: string): string | null {
  const { protocol, hostname } = new URL(publicOrigin)
  if (hostname === 'localhost') return hostname
  if (protocol !== 'https:') return null
  if (hostname.startsWith('[') || /^\d+\.\d+\.\d+\.\d+$/.test(hostname)) return null
  return hostname
}

export type TotpCodeRequest = z.input<typeof totpCodeRequest>
export type RecoveryCodeRequest = z.input<typeof recoveryCodeRequest>
export type PasskeyAssertionRequest = z.input<typeof passkeyAssertionRequest>
export type ReauthRequest = z.input<typeof reauthRequest>
export type PasskeyAddRequest = z.input<typeof passkeyAddRequest>
