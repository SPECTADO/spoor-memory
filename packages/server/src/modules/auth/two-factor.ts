/**
 * Two-factor login, passkeys and their management (docs/design/two-factor.md sections 3 to 5 and 7). No Hono here:
 * two-factor-routes.ts parses requests and handles the cookies. The building blocks are totp.ts, passkeys.ts,
 * factors.ts (rows and the count of wrong codes) and challenges.ts (the state between two requests).
 *
 * What holds everywhere:
 * - an attempt is counted in a transaction of its own before its code is looked at;
 * - a code or an answer is spent in the transaction that uses it, under the lock of the user row;
 * - a session is created only in that transaction, after the account and its password were checked again;
 * - rows are locked in one order: user, challenge, factor, count of wrong codes, session. Otherwise two requests of the
 *   same login deadlock, because a login holds the user row only in share mode.
 */
import {
  AUTH_CHALLENGE_ATTEMPTS,
  type FactorAddedResponse,
  type MfaRequiredResponse,
  PASSKEY_LIMIT,
  type PasskeyAddedResponse,
  type PasskeyAssertionJson,
  type PasskeyCreationOptionsJson,
  type PasskeyJson,
  type PasskeyRegistrationJson,
  type PasskeyRequestOptionsJson,
  policyCovers,
  policyLowers,
  REAUTH_TTL_S,
  type RecoveryCodesResponse,
  type reauthRequest,
  type SecondFactorMethod,
  TOTP_SETUP_TTL_S,
  type TotpSetupResponse,
  TWO_FACTOR_SETTINGS_KEY,
  type TwoFactorPolicy,
  type TwoFactorStatusJson,
  type UserJson,
} from '@spoor/shared'
import { and, eq, sql } from 'drizzle-orm'
import type { z } from 'zod'
import { sessions, userPasskeys, users, userTotp } from '../../db/schema.js'
import { type AuditActor, systemActor, webActor, writeAudit } from '../../lib/audit.js'
import type { AuthUser } from '../../lib/auth-context.js'
import { type Db, type DbOrTx, type Tx, withTx } from '../../lib/db.js'
import type { ServerDeps } from '../../lib/deps.js'
import { ApiError, type ErrorExtra } from '../../lib/errors.js'
import { type Secrets, SecretUnavailable } from '../../lib/secrets.js'
import {
  countLoginAttempt,
  deleteChallenge,
  deleteUserChallenges,
  finishLoginChallenge,
  type IssuedChallenge,
  issueLoginChallenge,
  issuePasskeyLoginChallenge,
  issueSessionChallenge,
  loginChallengeUser,
  setLoginWebauthnChallenge,
  takeLoginWebauthnChallenge,
  takePasskeyLogin,
  takeSessionChallenge,
} from './challenges.js'
import {
  clearSecondFactorLock,
  countRecoveryCodes,
  countSecondFactorAttempt,
  deleteRecoveryCodes,
  isTwoFactorOn,
  lockUser,
  openTotp,
  readPolicy,
  replaceRecoveryCodes,
  spendRecoveryCode,
  spendTotp,
  totpBinding,
} from './factors.js'
import type { UserContext } from './middleware.js'
import { type PasskeyRow, Passkeys } from './passkeys.js'
import type { PasswordHasher } from './passwords.js'
import { createSession, deleteSession, deleteUserSessions } from './sessions.js'
import { matchTotp, newTotpSecret, otpauthUri } from './totp.js'
import { authUser, userJson } from './user-json.js'

type UserRow = typeof users.$inferSelect

/** The state between the steps is gone: the route clears the challenge cookie. */
export class FlowEndedError extends ApiError {}

/** Undoes a login whose factor turned out to be used up or wrong. Never leaves this file. */
class NotSpent extends Error {}

/** What a login request brings along besides its answer. */
export interface LoginRequestContext {
  /** sha256 of the challenge cookie. */
  challenge: Buffer | undefined
  userAgent: string | undefined
  /** The session this browser already has; it ends when the login succeeds. */
  oldSession: Buffer | undefined
}

/** The logged-in user and their own session (a re-authentication belongs to one session). */
export interface SessionContext {
  ctx: UserContext
  sid: Buffer
}

export interface LoginDone {
  user: UserJson
  sid: string
}

export type ReauthInput = z.output<typeof reauthRequest>

export const invalidCredentials = (message = 'Wrong email or password.') =>
  new ApiError('invalid_credentials', { message })

const challengeExpired = () =>
  new FlowEndedError('challenge_expired', {
    message: 'This step has expired or was already used.',
    hint: 'Start again.',
  })
const WRONG_FACTOR: ErrorExtra = { message: 'This code or passkey was not accepted.' }
const invalidSecondFactor = () => new ApiError('invalid_second_factor', WRONG_FACTOR)
const invalidPasskey = () =>
  new FlowEndedError('invalid_passkey', { message: 'Signing in with this passkey failed.' })
const passkeysUnavailable = (message: string) => new ApiError('passkeys_unavailable', { message })
const PASSKEYS_NEED_HTTPS = 'Passkeys need https with a domain name, or localhost, in SPOOR_PUBLIC_URL.'
const totpUnavailable = () =>
  new ApiError('totp_unavailable', {
    message: 'The authenticator app cannot be checked: the key that protects its secret is not set.',
    hint: 'Use a passkey or a recovery code, or ask an instance admin.',
  })
const unauthenticated = () => new ApiError('unauthenticated', { message: 'Log in first.' })
const lockedError = (retryAfterS: number) =>
  new ApiError('second_factor_locked', {
    message: 'Too many wrong codes. Entering codes is locked for now.',
    hint: 'Use a passkey, or try again later.',
    details: { retry_after_s: retryAfterS },
  })
const inputIssue = (path: string, message: string) =>
  new ApiError('invalid_input', { message: 'Invalid input.', details: { issues: [{ path, message }] } })

type Counted = { failures: number; lockedUntil: string | null }

/**
 * Removes everything of a user's 2FA, with their open flows and sessions; tokens stay. The caller holds the user lock.
 * Null when 2FA was off: then nothing is changed.
 */
async function removeAllFactors(tx: Tx, userId: string): Promise<{ totp: boolean; passkeys: number } | null> {
  if (!(await isTwoFactorOn(tx, userId))) return null
  const totp = await tx
    .delete(userTotp)
    .where(eq(userTotp.userId, userId))
    .returning({ at: userTotp.confirmedAt })
  const passkeys = await tx
    .delete(userPasskeys)
    .where(eq(userPasskeys.userId, userId))
    .returning({ id: userPasskeys.id })
  await deleteRecoveryCodes(tx, userId)
  await deleteUserChallenges(tx, userId)
  await clearSecondFactorLock(tx, userId)
  await deleteUserSessions(tx, userId)
  return { totp: totp.some((t) => t.at !== null), passkeys: passkeys.length }
}

async function auditReset(tx: Tx, actor: AuditActor, by: string, user: UserRow, gone: object): Promise<void> {
  await writeAudit(tx, actor, {
    action: 'user.two_factor_reset',
    summary: `${by} removed the two-factor authentication of ${user.email}`,
    data: { user_id: user.id, ...gone },
  })
}

/** The container command (src/reset-two-factor.ts). `off`: there was nothing to remove. */
export function resetTwoFactorByEmail(db: Db, email: string): Promise<'done' | 'off' | 'no_user'> {
  return withTx(db, async (tx) => {
    const [found] = await tx.select({ id: users.id }).from(users).where(eq(users.email, email))
    const user = found && (await lockUser(tx, found.id, 'update'))
    if (!user) return 'no_user'
    const gone = await removeAllFactors(tx, user.id)
    if (!gone) return 'off'
    await auditReset(tx, systemActor, 'the reset command', user, gone)
    return 'done'
  })
}

export class TwoFactorService {
  readonly passkeys: Passkeys
  readonly #db: Db

  constructor(
    private readonly deps: ServerDeps,
    private readonly hasher: PasswordHasher,
    private readonly secrets: Secrets,
  ) {
    this.#db = deps.db
    this.passkeys = new Passkeys(deps.config, deps.logger)
  }

  // ---- login, step one (called after a right password) -------------------------------------------------------

  /** Null when the account changed while its password was checked. */
  async startLogin(
    userId: string,
    verifiedHash: string,
    oldChallenge: Buffer | undefined,
  ): Promise<{ cookie: string; body: MfaRequiredResponse } | null> {
    const issued = await issueLoginChallenge(this.#db, userId, verifiedHash, oldChallenge)
    if (!issued) return null
    const methods = await this.#methods(userId)
    return {
      cookie: issued.cookie,
      body: { mfa_required: true, methods, expires_at: issued.expiresAt.toISOString() },
    }
  }

  /** What works right now; it can be empty (a lost secrets key, another host, no code left). */
  async #methods(userId: string): Promise<SecondFactorMethod[]> {
    const db = this.#db
    const methods: SecondFactorMethod[] = []
    if ((await openTotp(db, this.secrets, userId)).state === 'on') methods.push('totp')
    if ((await this.passkeys.usable(db, userId)).length > 0) methods.push('passkey')
    if ((await countRecoveryCodes(db, userId)).left > 0) methods.push('recovery_code')
    return methods
  }

  // ---- login, step two ---------------------------------------------------------------------------------------

  async loginTotp(req: LoginRequestContext, code: string): Promise<LoginDone> {
    const { challenge, userId } = await this.#loginOf(req)
    const totp = await openTotp(this.#db, this.secrets, userId)
    // before anything is counted: the user did nothing wrong, and trying again does not help
    if (totp.state === 'unreadable') throw totpUnavailable()
    const { attempts, counted } = await this.#countLoginCode(challenge, userId)
    const step = totp.state === 'on' ? matchTotp(totp.secret, code, Date.now()) : null
    const done =
      totp.state === 'on' && step !== null
        ? await this.#finishLogin(req, challenge, userId, counted, async (tx) => {
            if (!(await spendTotp(tx, userId, totp.secretEnc, step))) return false
            await clearSecondFactorLock(tx, userId)
            return true
          })
        : null
    return done ?? this.#wrongLogin(challenge, userId, attempts, counted)
  }

  async loginRecovery(req: LoginRequestContext, code: string): Promise<LoginDone & { left: number }> {
    const { challenge, userId } = await this.#loginOf(req)
    const { attempts, counted } = await this.#countLoginCode(challenge, userId)
    let left = 0
    const done = await this.#finishLogin(req, challenge, userId, counted, async (tx, user) => {
      if (!(await spendRecoveryCode(tx, userId, code))) return false
      await clearSecondFactorLock(tx, userId)
      left = await this.#auditRecoveryCode(tx, authUser(user))
      return true
    })
    if (!done) return this.#wrongLogin(challenge, userId, attempts, counted)
    return { ...done, left }
  }

  async loginPasskeyOptions(challenge: Buffer | undefined): Promise<PasskeyRequestOptionsJson> {
    const userId = await loginChallengeUser(this.#db, challenge)
    if (!challenge || !userId) throw challengeExpired()
    const options = await this.#ownPasskeyOptions(userId)
    if (!(await setLoginWebauthnChallenge(this.#db, challenge, options.challenge))) throw challengeExpired()
    return options
  }

  /** Counts against this login, not against the lock over all logins: a passkey answer cannot be guessed. */
  async loginPasskey(req: LoginRequestContext, response: PasskeyAssertionJson): Promise<LoginDone> {
    const { challenge, userId } = await this.#loginOf(req)
    const taken = await withTx(this.#db, async (tx) => {
      await lockUser(tx, userId, 'share')
      return takeLoginWebauthnChallenge(tx, challenge)
    })
    if (!taken) throw challengeExpired()
    const used = await this.passkeys.verifyAssertion(this.#db, response, {
      challenge: taken.challenge,
      purpose: 'login_second_factor',
      ownerId: userId,
    })
    const done =
      used &&
      (await this.#finishLogin(req, challenge, userId, null, (tx) => this.passkeys.recordUse(tx, used)))
    return done ?? this.#wrongLogin(challenge, userId, taken.attempts, null)
  }

  async #loginOf(req: LoginRequestContext): Promise<{ challenge: Buffer; userId: string }> {
    const userId = await loginChallengeUser(this.#db, req.challenge)
    if (!req.challenge || !userId) throw challengeExpired()
    return { challenge: req.challenge, userId }
  }

  /** Counts an attempt at a code on the login and on the user; both or neither. */
  #countLoginCode(challenge: Buffer, userId: string): Promise<{ attempts: number; counted: Counted }> {
    return withTx(this.#db, async (tx) => {
      await lockUser(tx, userId, 'share')
      const attempts = await countLoginAttempt(tx, challenge)
      if (attempts === null) throw challengeExpired()
      const counted = await countSecondFactorAttempt(tx, userId)
      // the error rolls the attempt back: while codes are locked, the login does not run out of tries
      if (counted.locked) throw lockedError(counted.retryAfterS)
      return { attempts, counted }
    })
  }

  /**
   * The one place where a second step becomes a session. `spend` uses the factor up and returns false when it was
   * already used; then nothing has changed and the result is null. `counted`: the attempt this code was counted as. When
   * the login ended in the meantime the count stays, so a lock it caused is audited here.
   */
  async #finishLogin(
    req: LoginRequestContext,
    challenge: Buffer,
    userId: string,
    counted: Counted | null,
    spend: (tx: Tx, user: UserRow) => Promise<boolean>,
  ): Promise<LoginDone | null> {
    try {
      return await withTx(this.#db, async (tx) => {
        const user = await lockUser(tx, userId, 'share')
        // checks again: enabled, the same password, and nobody else finished this login. Before `spend`, because
        // `#countLoginCode` also locks the challenge before the count of wrong codes.
        if (!user || !(await finishLoginChallenge(tx, challenge))) throw challengeExpired()
        // the throw brings the challenge back: a wrong code leaves the login open
        if (!(await spend(tx, user))) throw new NotSpent()
        return this.#openSession(tx, user, req)
      })
    } catch (err) {
      if (err instanceof NotSpent) return null
      if (counted) await this.#auditLock({ ctx: null, via: 'web' }, userId, counted)
      throw err
    }
  }

  async #openSession(tx: Tx, user: UserRow, req: LoginRequestContext): Promise<LoginDone> {
    if (req.oldSession) await deleteSession(tx, req.oldSession)
    return { user: userJson(user), sid: await createSession(tx, user.id, req.userAgent) }
  }

  async #wrongLogin(
    challenge: Buffer,
    userId: string,
    attempts: number,
    counted: Counted | null,
  ): Promise<never> {
    const last = attempts >= AUTH_CHALLENGE_ATTEMPTS
    if (last) await deleteChallenge(this.#db, challenge)
    if (counted) await this.#auditLock({ ctx: null, via: 'web' }, userId, counted)
    if (last) throw new FlowEndedError('invalid_second_factor', WRONG_FACTOR)
    throw invalidSecondFactor()
  }

  /** A lock means that somebody who knows the password guesses codes: that belongs into the audit log. */
  async #auditLock(actor: AuditActor, userId: string, counted: Counted): Promise<void> {
    if (counted.lockedUntil === null) return
    const [user] = await this.#db.select({ email: users.email }).from(users).where(eq(users.id, userId))
    if (!user) return
    await writeAudit(this.#db, actor, {
      action: 'user.second_factor_locked',
      summary: `Second-factor codes of ${user.email} are locked after ${counted.failures} wrong ones in a row`,
      data: { user_id: userId, failures: counted.failures, locked_until: counted.lockedUntil },
    })
  }

  async #auditRecoveryCode(tx: Tx, user: AuthUser): Promise<number> {
    const { left } = await countRecoveryCodes(tx, user.id)
    const ctx = { user, project: null, role: null, via: 'cookie' as const, clientName: 'web' }
    await writeAudit(tx, webActor(ctx), {
      action: 'user.recovery_code_used',
      summary: `${user.email} used a recovery code (${left} left)`,
      data: { user_id: user.id, left },
    })
    return left
  }

  // ---- login without a password ------------------------------------------------------------------------------

  /** Public, and the same for everybody: no account is named, so nothing can be learned about one. */
  async passkeyLoginOptions(
    oldChallenge: Buffer | undefined,
  ): Promise<{ options: PasskeyRequestOptionsJson; issued: IssuedChallenge }> {
    const { rpId } = this.passkeys
    if (rpId === null) throw passkeysUnavailable(PASSKEYS_NEED_HTTPS)
    const options = await this.passkeys.requestOptions(rpId)
    return { options, issued: await issuePasskeyLoginChallenge(this.#db, options.challenge, oldChallenge) }
  }

  async passkeyLogin(req: LoginRequestContext, response: PasskeyAssertionJson): Promise<LoginDone> {
    const challenge = await takePasskeyLogin(this.#db, req.challenge)
    if (challenge === null) throw challengeExpired()
    const used = await this.passkeys.verifyAssertion(this.#db, response, {
      challenge,
      purpose: 'passkey_login',
    })
    if (!used) throw invalidPasskey()
    return withTx(this.#db, async (tx) => {
      const user = await lockUser(tx, used.passkey.userId, 'share')
      if (!user || user.disabledAt !== null) throw invalidPasskey()
      if (!(await this.passkeys.recordUse(tx, used))) throw invalidPasskey()
      return this.#openSession(tx, user, req)
    })
  }

  // ---- re-authentication ---------------------------------------------------------------------------------------

  async reauthPasskeyOptions(
    who: SessionContext,
    oldChallenge: Buffer | undefined,
  ): Promise<{ options: PasskeyRequestOptionsJson; issued: IssuedChallenge }> {
    const options = await this.#ownPasskeyOptions(who.ctx.user.id)
    const issued = await issueSessionChallenge(
      this.#db,
      'reauth',
      { userId: who.ctx.user.id, sessionIdHash: who.sid },
      options.challenge,
      oldChallenge,
    )
    return { options, issued }
  }

  async #ownPasskeyOptions(userId: string): Promise<PasskeyRequestOptionsJson> {
    const { rpId } = this.passkeys
    if (rpId === null) throw passkeysUnavailable(PASSKEYS_NEED_HTTPS)
    const own = await this.passkeys.usable(this.#db, userId)
    if (own.length === 0) throw passkeysUnavailable('You have no passkey for this address.')
    return this.passkeys.requestOptions(rpId, own)
  }

  /**
   * The password and, with 2FA on, a second factor: for `REAUTH_TTL_S` this session may then change 2FA. The password
   * comes first; a wrong one spends neither a code nor the passkey challenge.
   */
  async reauth(
    who: SessionContext,
    input: ReauthInput,
    challengeCookie: Buffer | undefined,
  ): Promise<{ reauth_until: string }> {
    const db = this.#db
    const userId = who.ctx.user.id
    const [user] = await db.select().from(users).where(eq(users.id, userId))
    if (!user) throw unauthenticated()
    if (!(await this.hasher.verify(input.password, user.passwordHash))) {
      throw invalidCredentials('Wrong password.')
    }
    const factor = input.second_factor
    const grant = (spend: (tx: Tx) => Promise<boolean>) =>
      this.#grantReauth(who, user.passwordHash, factor !== undefined, spend)
    const mustMatchState = (on: boolean) => {
      if (on && !factor) throw inputIssue('second_factor', 'required while two-factor authentication is on')
      if (!on && factor)
        throw inputIssue('second_factor', 'not allowed while two-factor authentication is off')
    }
    mustMatchState(await isTwoFactorOn(db, userId))

    if (!factor) {
      const until = await grant(async () => true)
      if (until === null) throw invalidSecondFactor()
      return { reauth_until: until }
    }

    if (factor.method === 'passkey') {
      const challenge = await takeSessionChallenge(db, challengeCookie, 'reauth', {
        userId,
        sessionIdHash: who.sid,
      })
      if (challenge === null) throw challengeExpired()
      const used = await this.passkeys.verifyAssertion(db, factor.response, {
        challenge,
        purpose: 'reauth',
        ownerId: userId,
      })
      const until = used && (await grant((tx) => this.passkeys.recordUse(tx, used)))
      if (!until) throw new FlowEndedError('invalid_second_factor', WRONG_FACTOR)
      return { reauth_until: until }
    }

    const totp = factor.method === 'totp' ? await openTotp(db, this.secrets, userId) : null
    if (totp?.state === 'unreadable') throw totpUnavailable()
    const counted = await withTx(db, async (tx) => {
      await lockUser(tx, userId, 'share')
      const c = await countSecondFactorAttempt(tx, userId)
      if (c.locked) throw lockedError(c.retryAfterS)
      return c
    })
    const until = await grant(async (tx) => {
      if (factor.method === 'recovery_code') {
        if (!(await spendRecoveryCode(tx, userId, factor.code))) return false
        await this.#auditRecoveryCode(tx, who.ctx.user)
      } else {
        const step = totp?.state === 'on' ? matchTotp(totp.secret, factor.code, Date.now()) : null
        if (totp?.state !== 'on' || step === null) return false
        if (!(await spendTotp(tx, userId, totp.secretEnc, step))) return false
      }
      await clearSecondFactorLock(tx, userId)
      return true
    })
    if (until === null) {
      await this.#auditLock(webActor(who.ctx), userId, counted)
      throw invalidSecondFactor()
    }
    return { reauth_until: until }
  }

  /** Null when `spend` found its factor used up. */
  #grantReauth(
    who: SessionContext,
    verifiedHash: string,
    withFactor: boolean,
    spend: (tx: Tx) => Promise<boolean>,
  ): Promise<string | null> {
    return withTx(this.#db, async (tx) => {
      const user = await lockUser(tx, who.ctx.user.id, 'share')
      if (!user || user.disabledAt !== null) throw unauthenticated()
      if (user.passwordHash !== verifiedHash) throw invalidCredentials('Wrong password.')
      // 2FA was switched since it was looked at: this answer is not enough, or no longer fits
      if ((await isTwoFactorOn(tx, user.id)) !== withFactor) {
        throw inputIssue('second_factor', 'two-factor authentication has changed; try again')
      }
      if (!(await spend(tx))) return null
      const [row] = await tx
        .update(sessions)
        .set({ reauthAt: sql`now()` })
        .where(and(eq(sessions.idHash, who.sid), eq(sessions.userId, user.id)))
        .returning({ at: sessions.reauthAt })
      if (!row?.at) throw unauthenticated()
      return new Date(row.at.getTime() + REAUTH_TTL_S * 1000).toISOString()
    })
  }

  async #requireReauth(db: DbOrTx, who: SessionContext): Promise<void> {
    const res = await db.execute<{ ok: boolean | null }>(sql`
      SELECT reauth_at > now() - make_interval(secs => ${REAUTH_TTL_S}::int) AS ok FROM sessions
      WHERE id_hash = ${who.sid} AND user_id = ${who.ctx.user.id}`)
    const row = res.rows[0]
    if (!row) throw unauthenticated()
    if (row.ok !== true) {
      throw new ApiError('reauth_required', {
        message: 'Confirm your password first.',
        hint: 'POST /api/v1/me/two-factor/reauth, then try again.',
      })
    }
  }

  // ---- the own account -------------------------------------------------------------------------------------------

  async status(who: SessionContext): Promise<TwoFactorStatusJson> {
    const db = this.#db
    const userId = who.ctx.user.id
    const totp = await openTotp(db, this.secrets, userId)
    const own = await this.passkeys.list(db, userId)
    const [session] = await db
      .select({ at: sessions.reauthAt })
      .from(sessions)
      .where(eq(sessions.idHash, who.sid))
    const until = session?.at ? session.at.getTime() + REAUTH_TTL_S * 1000 : 0
    return {
      enabled: totp.state !== 'off' || own.length > 0,
      required: policyCovers(await readPolicy(db), { is_admin: who.ctx.user.isAdmin }),
      reauth_until: until > Date.now() ? new Date(until).toISOString() : null,
      totp: {
        available: this.secrets.keySet,
        state: totp.state,
        confirmed_at: totp.state === 'off' ? null : totp.confirmedAt.toISOString(),
      },
      passkeys: { available: this.passkeys.rpId !== null, items: own.map((p) => this.#passkeyJson(p)) },
      recovery_codes: await countRecoveryCodes(db, userId),
    }
  }

  #passkeyJson(p: PasskeyRow): PasskeyJson {
    return {
      id: p.id,
      name: p.name,
      created_at: p.createdAt.toISOString(),
      last_used_at: p.lastUsedAt?.toISOString() ?? null,
      backed_up: p.backedUp,
      usable: p.rpId === this.passkeys.rpId,
    }
  }

  /**
   * Every change of the own 2FA: the user row locked, a recent re-authentication of this session, the change, then the
   * user's other sessions and all open flows end. One transaction.
   */
  #change<T>(who: SessionContext, change: (tx: Tx, user: UserRow) => Promise<T>): Promise<T> {
    return withTx(this.#db, async (tx) => {
      const user = await lockUser(tx, who.ctx.user.id, 'update')
      if (!user) throw unauthenticated()
      await this.#requireReauth(tx, who)
      const result = await change(tx, user)
      await deleteUserSessions(tx, user.id, who.sid)
      await deleteUserChallenges(tx, user.id)
      return result
    })
  }

  /** After a removal: without a factor left the recovery codes go, and the policy may forbid it altogether. */
  async #afterRemoval(tx: Tx, user: UserRow): Promise<boolean> {
    if (await isTwoFactorOn(tx, user.id)) return true
    if (policyCovers(await readPolicy(tx), { is_admin: user.isAdmin })) {
      throw new ApiError('last_factor', {
        message: 'This instance requires two-factor authentication, so the last factor cannot be removed.',
        hint: 'Add another factor first.',
      })
    }
    await deleteRecoveryCodes(tx, user.id)
    return false
  }

  /** Writes only the pending secret: a TOTP that is in force stays so until a code of the new one is right. */
  async setupTotp(who: SessionContext): Promise<TotpSetupResponse> {
    return withTx(this.#db, async (tx) => {
      const user = await lockUser(tx, who.ctx.user.id, 'update')
      if (!user) throw unauthenticated()
      await this.#requireReauth(tx, who)
      if (!this.secrets.keySet) {
        throw new ApiError('secrets_key_missing', {
          message: 'Authenticator apps need SPOOR_SECRETS_KEY, which is not set on this server.',
          hint: 'Use a passkey, or ask the operator to set the key.',
        })
      }
      const secret = newTotpSecret()
      const pending = {
        pendingSecretEnc: this.secrets.seal(totpBinding(user.id), secret),
        pendingExpiresAt: sql`now() + make_interval(secs => ${TOTP_SETUP_TTL_S}::int)`,
      }
      const [row] = await tx
        .insert(userTotp)
        .values({ userId: user.id, ...pending })
        .onConflictDoUpdate({ target: userTotp.userId, set: pending })
        .returning({ expiresAt: userTotp.pendingExpiresAt })
      if (!row?.expiresAt) throw new Error('the pending TOTP was not written')
      return {
        secret,
        otpauth_uri: otpauthUri({ secret, email: user.email, publicOrigin: this.deps.config.publicOrigin }),
        expires_at: row.expiresAt.toISOString(),
      }
    })
  }

  async confirmTotp(who: SessionContext, code: string): Promise<FactorAddedResponse> {
    const recovery_codes = await this.#change(who, async (tx, user) => {
      const [row] = await tx
        .select({
          sealed: userTotp.pendingSecretEnc,
          replaced: sql<boolean>`${userTotp.confirmedAt} IS NOT NULL`,
        })
        .from(userTotp)
        .where(and(eq(userTotp.userId, user.id), sql`${userTotp.pendingExpiresAt} > now()`))
      const secret = row?.sealed ? this.secrets.open(totpBinding(user.id), row.sealed) : null
      if (!row || secret === null || secret instanceof SecretUnavailable) {
        throw new ApiError('challenge_expired', {
          message: 'There is no setup to confirm, or it is older than 10 minutes.',
          hint: 'Start the setup again.',
        })
      }
      const step = matchTotp(secret, code, Date.now())
      if (step === null) throw invalidSecondFactor()
      const first = !(await isTwoFactorOn(tx, user.id))
      // the step of this code is spent: it does not open a login as well
      await tx
        .update(userTotp)
        .set({
          secretEnc: row.sealed,
          confirmedAt: sql`now()`,
          lastStep: step,
          pendingSecretEnc: null,
          pendingExpiresAt: null,
        })
        .where(eq(userTotp.userId, user.id))
      await writeAudit(tx, webActor(who.ctx), {
        action: 'user.totp_enable',
        summary: `${user.email} ${row.replaced ? 'replaced their' : 'set up an'} authenticator app`,
        data: { user_id: user.id, replaced: row.replaced, first_factor: first },
      })
      return first ? replaceRecoveryCodes(tx, user.id) : null
    })
    return { two_factor: await this.status(who), recovery_codes }
  }

  async removeTotp(who: SessionContext): Promise<TwoFactorStatusJson> {
    await this.#change(who, async (tx, user) => {
      const [gone] = await tx
        .delete(userTotp)
        .where(and(eq(userTotp.userId, user.id), sql`${userTotp.confirmedAt} IS NOT NULL`))
        .returning({ userId: userTotp.userId })
      if (!gone) throw new ApiError('not_found', { message: 'No authenticator app is set up.' })
      const on = await this.#afterRemoval(tx, user)
      await writeAudit(tx, webActor(who.ctx), {
        action: 'user.totp_disable',
        summary: `${user.email} removed their authenticator app`,
        data: { user_id: user.id, two_factor: on },
      })
    })
    return this.status(who)
  }

  async passkeyOptions(
    who: SessionContext,
    oldChallenge: Buffer | undefined,
  ): Promise<{ options: PasskeyCreationOptionsJson; issued: IssuedChallenge }> {
    const { user } = who.ctx
    await this.#requireReauth(this.#db, who)
    const { rpId } = this.passkeys
    if (rpId === null) throw passkeysUnavailable(PASSKEYS_NEED_HTTPS)
    const own = await this.passkeys.list(this.#db, user.id)
    if (own.length >= PASSKEY_LIMIT) throw passkeyLimit()
    const options = await this.passkeys.creationOptions(
      rpId,
      user,
      own.filter((p) => p.rpId === rpId),
    )
    const issued = await issueSessionChallenge(
      this.#db,
      'passkey_register',
      { userId: user.id, sessionIdHash: who.sid },
      options.challenge,
      oldChallenge,
    )
    return { options, issued }
  }

  async addPasskey(
    who: SessionContext,
    input: { name: string; response: PasskeyRegistrationJson },
    challengeCookie: Buffer | undefined,
  ): Promise<PasskeyAddedResponse> {
    // looked at first, so that a missing re-authentication does not use up the challenge
    await this.#requireReauth(this.#db, who)
    const challenge = await takeSessionChallenge(this.#db, challengeCookie, 'passkey_register', {
      userId: who.ctx.user.id,
      sessionIdHash: who.sid,
    })
    const { rpId } = this.passkeys
    if (challenge === null || rpId === null) throw challengeExpired()
    const credential = await this.passkeys.verifyRegistration(rpId, input.response, challenge)
    if (!credential) {
      throw new FlowEndedError('invalid_input', {
        message: 'The passkey could not be verified.',
        details: { issues: [{ path: 'response', message: 'not verified' }] },
      })
    }
    const { row, recovery_codes } = await this.#change(who, async (tx, user) => {
      if ((await this.passkeys.list(tx, user.id)).length >= PASSKEY_LIMIT) throw passkeyLimit()
      const first = !(await isTwoFactorOn(tx, user.id))
      const [added] = await tx
        .insert(userPasskeys)
        .values({ ...credential, userId: user.id, name: input.name })
        .onConflictDoNothing({ target: userPasskeys.credentialId })
        .returning()
      if (!added) {
        throw new FlowEndedError('already_exists', { message: 'This passkey is already registered.' })
      }
      await writeAudit(tx, webActor(who.ctx), {
        action: 'user.passkey_add',
        summary: `${user.email} added the passkey ${added.name}`,
        data: { user_id: user.id, passkey_id: added.id, name: added.name, first_factor: first },
      })
      return { row: added, recovery_codes: first ? await replaceRecoveryCodes(tx, user.id) : null }
    })
    return { two_factor: await this.status(who), recovery_codes, passkey: this.#passkeyJson(row) }
  }

  async removePasskey(who: SessionContext, id: string): Promise<TwoFactorStatusJson> {
    await this.#change(who, async (tx, user) => {
      const [gone] = await tx
        .delete(userPasskeys)
        .where(and(eq(userPasskeys.id, id), eq(userPasskeys.userId, user.id)))
        .returning({ name: userPasskeys.name })
      if (!gone) throw new ApiError('not_found', { message: 'No such passkey.' })
      const on = await this.#afterRemoval(tx, user)
      await writeAudit(tx, webActor(who.ctx), {
        action: 'user.passkey_remove',
        summary: `${user.email} removed the passkey ${gone.name}`,
        data: { user_id: user.id, passkey_id: id, name: gone.name, two_factor: on },
      })
    })
    return this.status(who)
  }

  async newRecoveryCodes(who: SessionContext): Promise<RecoveryCodesResponse> {
    const recovery_codes = await this.#change(who, async (tx, user) => {
      if (!(await isTwoFactorOn(tx, user.id))) throw twoFactorOff('There is no second factor to recover.')
      await writeAudit(tx, webActor(who.ctx), {
        action: 'user.recovery_codes',
        summary: `${user.email} made new recovery codes`,
        data: { user_id: user.id },
      })
      return replaceRecoveryCodes(tx, user.id)
    })
    return { two_factor: await this.status(who), recovery_codes }
  }

  // ---- instance admins ---------------------------------------------------------------------------------------------

  /**
   * Removes another user's 2FA. The admin's own session must have re-authenticated; the own account is refused,
   * because that would go around the rule of the last factor.
   */
  async removeForUser(who: SessionContext, userId: string): Promise<void> {
    if (userId === who.ctx.user.id) {
      throw new ApiError('forbidden', {
        message: 'Change your own two-factor authentication on your account page.',
      })
    }
    await this.#requireReauth(this.#db, who)
    await withTx(this.#db, async (tx) => {
      const user = await lockUser(tx, userId, 'update')
      if (!user) throw new ApiError('not_found')
      const gone = await removeAllFactors(tx, userId)
      if (gone) await auditReset(tx, webActor(who.ctx), who.ctx.user.email, user, gone)
    })
  }

  policy(): Promise<TwoFactorPolicy> {
    return readPolicy(this.#db)
  }

  /**
   * Raising the policy needs 2FA on the admin's own account. Lowering it needs a fresh re-authentication of this session
   * (password and, with 2FA on, a second factor), so a stolen admin session alone cannot switch the requirement off.
   */
  async setPolicy(who: SessionContext, policy: TwoFactorPolicy): Promise<TwoFactorPolicy> {
    const { ctx } = who
    return withTx(this.#db, async (tx) => {
      // the lock keeps the admin's own factors as they are until the commit
      await lockUser(tx, ctx.user.id, 'share')
      if (policy !== 'off' && !(await isTwoFactorOn(tx, ctx.user.id))) {
        throw twoFactorOff('Turn on two-factor authentication on your own account first.')
      }
      // two changes at once: the audit rows must name the value that was really replaced
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('spoor-two-factor-policy'))`)
      const old = await readPolicy(tx)
      if (policyLowers(old, policy)) await this.#requireReauth(tx, who)
      await tx.execute(sql`
        INSERT INTO instance_settings (key, value, updated_by)
        VALUES (${TWO_FACTOR_SETTINGS_KEY}, ${JSON.stringify({ policy })}::jsonb, ${ctx.user.id})
        ON CONFLICT (key) DO UPDATE
          SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`)
      if (old !== policy) {
        await writeAudit(tx, webActor(ctx), {
          action: 'instance.two_factor_policy',
          summary: `${ctx.user.email} set the two-factor requirement to ${policy}`,
          data: { old, new: policy },
        })
      }
      return policy
    })
  }
}

const twoFactorOff = (message: string) => new ApiError('two_factor_off', { message })
const passkeyLimit = () =>
  new FlowEndedError('passkey_limit', {
    message: `An account can have at most ${PASSKEY_LIMIT} passkeys.`,
    hint: 'Remove one first.',
  })
