/**
 * Passkeys (docs/design/two-factor.md section 4): the one place that talks to @simplewebauthn/server, and the rows of
 * `user_passkeys`. Every value that decides whether an answer is genuine (relying party, origin, user verification,
 * algorithms) is set here for the options and again for the verification.
 */

import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server'
import {
  CREDENTIAL_ID_MAX,
  type PasskeyAssertionJson,
  type PasskeyCreationOptionsJson,
  type PasskeyRegistrationJson,
  type PasskeyRequestOptionsJson,
  passkeyRpId,
} from '@spoor/shared'
import { and, asc, eq, sql } from 'drizzle-orm'
import type { Logger } from 'pino'
import type { Config } from '../../config.js'
import { userPasskeys } from '../../db/schema.js'
import type { DbOrTx, Tx } from '../../lib/db.js'

export type PasskeyRow = typeof userPasskeys.$inferSelect

const TIMEOUT_MS = 300_000
/**
 * EdDSA, ES256, RS256. Named in both calls: the library's default depends on what the runtime supports, and a passkey
 * made on one Node version must work on the next.
 */
const ALGORITHMS = [-8, -7, -257]
/** The bound of the `user_passkeys_public_key_check` constraint. */
const PUBLIC_KEY_MAX = 4096

/** The WebAuthn user handle: the 16 raw bytes of the user's uuid. It tells nothing about the person. */
export const userHandleOf = (userId: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(Buffer.from(userId.replace(/-/g, ''), 'hex'))

export class Passkeys {
  /** Null = passkeys cannot work under this `SPOOR_PUBLIC_URL` (no https, or an IP address). */
  readonly rpId: string | null
  readonly #origin: string

  constructor(
    config: Pick<Config, 'publicOrigin'>,
    private readonly logger: Logger,
  ) {
    this.#origin = config.publicOrigin
    this.rpId = passkeyRpId(config.publicOrigin)
  }

  // ---- rows ------------------------------------------------------------------------------------------------

  list(db: DbOrTx, userId: string): Promise<PasskeyRow[]> {
    return db
      .select()
      .from(userPasskeys)
      .where(eq(userPasskeys.userId, userId))
      .orderBy(asc(userPasskeys.createdAt), asc(userPasskeys.id))
  }

  /** The user's passkeys that work under the current host; none when passkeys are not available at all. */
  async usable(db: DbOrTx, userId: string): Promise<PasskeyRow[]> {
    if (this.rpId === null) return []
    return (await this.list(db, userId)).filter((p) => p.rpId === this.rpId)
  }

  async #find(db: DbOrTx, credentialId: string, rpId: string): Promise<PasskeyRow | undefined> {
    const [row] = await db
      .select()
      .from(userPasskeys)
      .where(and(eq(userPasskeys.credentialId, credentialId), eq(userPasskeys.rpId, rpId)))
    return row
  }

  /**
   * Records a use and refuses a counter that did not grow, unless both are 0 (synced passkeys never count). The
   * library checked the same against the row it was given; this is what catches two answers at once.
   */
  async recordUse(tx: Tx, used: VerifiedAssertion): Promise<boolean> {
    const res = await tx.execute(sql`
      UPDATE user_passkeys SET counter = ${used.counter}, last_used_at = now(), backed_up = ${used.backedUp}
      WHERE id = ${used.passkey.id} AND (counter < ${used.counter} OR (counter = 0 AND ${used.counter}::bigint = 0))
      RETURNING id`)
    return res.rows.length > 0
  }

  // ---- registration ----------------------------------------------------------------------------------------

  creationOptions(
    rpId: string,
    user: { id: string; email: string; name: string },
    existing: PasskeyRow[],
  ): Promise<PasskeyCreationOptionsJson> {
    return generateRegistrationOptions({
      rpName: 'Spoor',
      rpID: rpId,
      userID: userHandleOf(user.id),
      userName: user.email,
      userDisplayName: user.name,
      timeout: TIMEOUT_MS,
      attestationType: 'none',
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      supportedAlgorithmIDs: ALGORITHMS,
      excludeCredentials: existing.map((p) => ({ id: p.credentialId, transports: p.transports })),
    })
  }

  /** The new credential as it goes into the table, or null when the answer is not a genuine one. */
  async verifyRegistration(rpId: string, response: PasskeyRegistrationJson, expectedChallenge: string) {
    try {
      const r = await verifyRegistrationResponse({
        response,
        expectedChallenge,
        expectedOrigin: this.#origin,
        expectedRPID: rpId,
        requireUserVerification: true,
        supportedAlgorithmIDs: ALGORITHMS,
      })
      if (!r.verified) return this.#refused('passkey_register', 'not_verified')
      const { credential, credentialDeviceType, credentialBackedUp } = r.registrationInfo
      // the id the authenticator signed is the one that counts; a message that names another one is not genuine
      if (credential.id !== response.id) return this.#refused('passkey_register', 'credential_id')
      if (credential.id.length > CREDENTIAL_ID_MAX || credential.publicKey.length > PUBLIC_KEY_MAX) {
        return this.#refused('passkey_register', 'too_large')
      }
      return {
        credentialId: credential.id,
        rpId,
        publicKey: Buffer.from(credential.publicKey),
        counter: credential.counter,
        transports: response.response.transports ?? [],
        deviceType: credentialDeviceType,
        backedUp: credentialBackedUp,
      }
    } catch (err) {
      return this.#refused('passkey_register', errorName(err))
    }
  }

  // ---- authentication --------------------------------------------------------------------------------------

  /** `allowed` undefined = a login without a password: the authenticator offers what it has for this host. */
  requestOptions(rpId: string, allowed?: PasskeyRow[]): Promise<PasskeyRequestOptionsJson> {
    return generateAuthenticationOptions({
      rpID: rpId,
      timeout: TIMEOUT_MS,
      userVerification: 'required',
      allowCredentials: allowed?.map((p) => ({ id: p.credentialId, transports: p.transports })),
    })
  }

  /**
   * Which passkey answered, or null when the answer is not good. `ownerId`: the user who proved the password; without
   * it the passkey alone says who it is, and then the user handle must be there. Writes nothing (`recordUse` does).
   */
  async verifyAssertion(
    db: DbOrTx,
    response: PasskeyAssertionJson,
    expected: { challenge: string; purpose: string; ownerId?: string },
  ): Promise<VerifiedAssertion | null> {
    const { purpose, ownerId } = expected
    if (this.rpId === null) return this.#refused(purpose, 'unavailable')
    const passkey = await this.#find(db, response.id, this.rpId)
    if (!passkey) return this.#refused(purpose, 'unknown_credential')
    if (ownerId !== undefined && passkey.userId !== ownerId)
      return this.#refused(purpose, 'foreign_credential')
    const handle = response.response.userHandle
    if (handle === undefined ? ownerId === undefined : !isHandleOf(handle, passkey.userId)) {
      return this.#refused(purpose, 'user_handle')
    }
    try {
      const r = await verifyAuthenticationResponse({
        response,
        expectedChallenge: expected.challenge,
        expectedOrigin: this.#origin,
        expectedRPID: this.rpId,
        requireUserVerification: true,
        credential: {
          id: passkey.credentialId,
          publicKey: Uint8Array.from(passkey.publicKey),
          counter: passkey.counter,
        },
      })
      if (!r.verified) return this.#refused(purpose, 'signature')
      return {
        passkey,
        counter: r.authenticationInfo.newCounter,
        backedUp: r.authenticationInfo.credentialBackedUp,
      }
    } catch (err) {
      return this.#refused(purpose, errorName(err))
    }
  }

  /** The reason goes to the log only, never the payload: messages of the library quote the challenge. */
  #refused(purpose: string, reason: string): null {
    this.logger.info({ purpose, reason }, 'passkey answer refused')
    return null
  }
}

export interface VerifiedAssertion {
  passkey: PasskeyRow
  counter: number
  backedUp: boolean
}

const errorName = (err: unknown): string => (err instanceof Error ? err.name : 'error')

const isHandleOf = (handle: string, userId: string): boolean =>
  Buffer.from(handle, 'base64url').equals(userHandleOf(userId))
