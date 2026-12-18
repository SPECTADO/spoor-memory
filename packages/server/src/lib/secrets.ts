/**
 * Provider and TOTP secrets at rest (docs/design/embedding-providers.md section 9, two-factor.md section 4, ADR-0067).
 *
 * AES-256-GCM under a key derived by HKDF-SHA256 from `SPOOR_SECRETS_KEY`. Every ciphertext names its key by a
 * key id (kid) and is bound by its AAD to the provider row and the origin the secret is sent to, so a ciphertext
 * copied to another row or used with another URL does not decrypt. `node:crypto` only.
 *
 * Stored format: `v1.<kid>.<base64url(iv)>.<base64url(ciphertext || tag)>`.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto'
import { trimEndChar } from '@spoor/shared'

const VERSION = 'v1'
const SALT = 'spoor-secrets'
const IV_BYTES = 12
const TAG_BYTES = 16
/** The shortest key accepted: HKDF does not stretch passwords, so the key must be random bytes. */
export const MIN_KEY_BYTES = 32
/** Same pattern as the `embedding_providers.secret_enc` CHECK (migration 0015). */
export const SEALED_RE = /^v1\.[A-Za-z0-9_-]{11}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/

/**
 * Decode a secrets key given as hex, base64 or base64url (padded or not). Returns null when the text is none of
 * these or decodes to fewer than 32 bytes. A text that is all hex digits is read as hex, so one key text always
 * gives the same bytes (and the same kid). Surrounding whitespace is ignored.
 */
export function decodeSecretsKey(text: string): Buffer | null {
  const s = text.trim()
  let bytes: Buffer
  if (/^(?:[0-9a-fA-F]{2})+$/.test(s)) {
    bytes = Buffer.from(s, 'hex')
  } else {
    if (!/^(?:[A-Za-z0-9+/]+|[A-Za-z0-9_-]+)={0,2}$/.test(s)) return null
    const body = trimEndChar(s, '=')
    if (body.length % 4 === 1) return null
    if (s.length !== body.length && s.length % 4 !== 0) return null
    bytes = Buffer.from(body.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
    // a strict round trip: trailing bits that do not fit a byte must be zero
    if (trimEndChar(bytes.toString('base64'), '=') !== body.replace(/-/g, '+').replace(/_/g, '/')) {
      return null
    }
  }
  return bytes.length >= MIN_KEY_BYTES ? bytes : null
}

function hkdf(ikm: Buffer, info: string, length: number): Buffer {
  return Buffer.from(hkdfSync('sha256', ikm, SALT, info, length))
}

interface DerivedKey {
  kid: string
  key: Buffer
}

function derive(ikm: Buffer): DerivedKey {
  return {
    kid: hkdf(ikm, 'v1 kid', 8).toString('base64url'),
    key: hkdf(ikm, 'v1 aes-256-gcm', 32),
  }
}

/**
 * What a ciphertext is bound to: the provider row and where its secret is sent. A TOTP secret is sent nowhere: it is
 * bound to its user (`providerId`), with the fixed kind `totp` and origin `login` (modules/auth/factors.ts).
 */
export interface SecretBinding {
  providerId: string
  kind: string
  /** `scheme://host:port` of the effective base URL ({@link secretOrigin}), or the fixed API origin of the kind. */
  origin: string
  /**
   * The table of the row, in the AAD. Default `embedding_providers`; the AI judge binds `judge_providers`, TOTP
   * `user_totp`. The text for the existing tables must never change: stored secrets would no longer open.
   */
  table?: 'embedding_providers' | 'judge_providers' | 'user_totp'
}

/**
 * The normalised origin a secret is bound to: lower-case scheme and host, and always an explicit port (443 and 80
 * filled in), so `https://API.x` and `https://api.x:443/v1` bind alike.
 */
export function secretOrigin(url: string): string {
  const u = new URL(url)
  const port = u.port || (u.protocol === 'https:' ? '443' : u.protocol === 'http:' ? '80' : '')
  return `${u.protocol}//${u.hostname.toLowerCase()}:${port}`
}

function aad(kid: string, b: SecretBinding): Buffer {
  return Buffer.from(
    `${VERSION}.${kid}|spoor:${b.table ?? 'embedding_providers'}:${b.providerId}:${b.kind}:${b.origin}:secret`,
    'utf8',
  )
}

export type SecretUnavailableReason = 'malformed' | 'unknown_kid' | 'decrypt_failed'

/** `open` could not give the plaintext: the provider is `secret_unavailable` (section 9.3). Never holds secret text. */
export class SecretUnavailable {
  readonly kind = 'secret_unavailable' as const
  constructor(
    readonly reason: SecretUnavailableReason,
    /** The kid named in the ciphertext, when it was well formed. Not secret. */
    readonly kid: string | null,
  ) {}
}

/** Storing a secret needs `SPOOR_SECRETS_KEY` (409 `secrets_key_missing` at the API). */
export class SecretsKeyMissingError extends Error {
  readonly code = 'secrets_key_missing'
  constructor() {
    super('SPOOR_SECRETS_KEY is not set')
    this.name = 'SecretsKeyMissingError'
  }
}

/** The kid of a sealed value, or null when it is not in the stored format. */
export function kidOf(sealed: string): string | null {
  return SEALED_RE.test(sealed) ? (sealed.split('.')[1] ?? null) : null
}

export interface Secrets {
  /** Whether a current key is set (without one nothing can be sealed; clearing a secret still works). */
  readonly keySet: boolean
  /** Kid of `SPOOR_SECRETS_KEY`, or null. */
  keyId(): string | null
  /** Kid of `SPOOR_SECRETS_KEY_PREVIOUS`, or null. */
  previousKeyId(): string | null
  /** Encrypt under the current key. Throws {@link SecretsKeyMissingError} without one. */
  seal(binding: SecretBinding, plaintext: string): string
  /** Decrypt with the key the kid names (current, then previous). Never throws. */
  open(binding: SecretBinding, sealed: string): string | SecretUnavailable
  /** The fields of the startup log line (section 9.1): never the key itself. */
  describe(): { secrets_key_set: boolean; key_id: string | null; previous_key_set: boolean }
}

/**
 * Build the secrets box from the key texts in config (`SPOOR_SECRETS_KEY`, `SPOOR_SECRETS_KEY_PREVIOUS`).
 * config.ts has already refused keys that do not decode; an undecodable text here is a programming error.
 */
export function createSecrets(keys: { current?: string; previous?: string }): Secrets {
  const load = (text: string | undefined, name: string): DerivedKey | null => {
    if (text === undefined || text === '') return null
    const ikm = decodeSecretsKey(text)
    if (!ikm) throw new Error(`${name} is not a valid secrets key`)
    return derive(ikm)
  }
  const current = load(keys.current, 'SPOOR_SECRETS_KEY')
  const previous = load(keys.previous, 'SPOOR_SECRETS_KEY_PREVIOUS')
  if (previous && !current) throw new Error('SPOOR_SECRETS_KEY_PREVIOUS is set without SPOOR_SECRETS_KEY')

  return {
    keySet: current !== null,
    keyId: () => current?.kid ?? null,
    previousKeyId: () => previous?.kid ?? null,

    seal(binding, plaintext) {
      if (!current) throw new SecretsKeyMissingError()
      const iv = randomBytes(IV_BYTES)
      const cipher = createCipheriv('aes-256-gcm', current.key, iv, { authTagLength: TAG_BYTES })
      cipher.setAAD(aad(current.kid, binding))
      const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()])
      return `${VERSION}.${current.kid}.${iv.toString('base64url')}.${body.toString('base64url')}`
    },

    open(binding, sealed) {
      // the header is checked before any decryption is tried
      if (!SEALED_RE.test(sealed)) return new SecretUnavailable('malformed', null)
      const [, kid = '', ivText = '', bodyText = ''] = sealed.split('.')
      const iv = Buffer.from(ivText, 'base64url')
      const body = Buffer.from(bodyText, 'base64url')
      if (iv.length !== IV_BYTES || body.length < TAG_BYTES) return new SecretUnavailable('malformed', kid)
      const key = [current, previous].find((k) => k !== null && sameKid(k.kid, kid))
      if (!key) return new SecretUnavailable('unknown_kid', kid)
      try {
        const decipher = createDecipheriv('aes-256-gcm', key.key, iv, { authTagLength: TAG_BYTES })
        decipher.setAAD(aad(kid, binding))
        decipher.setAuthTag(body.subarray(body.length - TAG_BYTES))
        return Buffer.concat([
          decipher.update(body.subarray(0, body.length - TAG_BYTES)),
          decipher.final(),
        ]).toString('utf8')
      } catch {
        return new SecretUnavailable('decrypt_failed', kid)
      }
    },

    describe: () => ({
      secrets_key_set: current !== null,
      key_id: current?.kid ?? null,
      previous_key_set: previous !== null,
    }),
  }
}

function sameKid(a: string, b: string): boolean {
  return a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))
}

/** One stored secret as the rekey step sees it. */
export interface SealedRow {
  id: string
  binding: SecretBinding
  sealed: string
}

/**
 * Storage for {@link rekeySecrets}. The caller runs both calls in one transaction under the bootstrap advisory
 * lock and replaces the registry generation in that transaction (section 9.3); the route and the audit row
 * (`embedding.secrets_rekeyed`) come with the config service and the HTTP API.
 */
export interface RekeyStore {
  /** Every row with a stored secret. */
  list(): Promise<SealedRow[]>
  /** Compare-and-swap: `UPDATE … SET secret_enc = next WHERE id = $id AND secret_enc = prev`; true when a row changed. */
  swap(id: string, prev: string, next: string): Promise<boolean>
}

/**
 * Re-encrypt every secret sealed with the previous key under the current key (the explicit "Re-encrypt" step of a
 * key rotation; never a startup side effect). Rows on the current key, rows on an unknown kid and rows that no
 * longer decrypt are left as they are. Returns the number of rows changed.
 */
export async function rekeySecrets(secrets: Secrets, store: RekeyStore): Promise<{ rekeyed: number }> {
  const currentKid = secrets.keyId()
  if (currentKid === null) throw new SecretsKeyMissingError()
  const previousKid = secrets.previousKeyId()
  if (previousKid === null) return { rekeyed: 0 }
  let rekeyed = 0
  for (const row of await store.list()) {
    if (kidOf(row.sealed) !== previousKid) continue
    const plain = secrets.open(row.binding, row.sealed)
    if (plain instanceof SecretUnavailable) continue
    if (await store.swap(row.id, row.sealed, secrets.seal(row.binding, plain))) rekeyed++
  }
  return { rekeyed }
}
