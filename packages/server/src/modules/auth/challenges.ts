/**
 * The short-lived state between two requests of a login, a passkey registration or a re-authentication
 * (docs/design/two-factor.md section 2, "Challenge rows"). The browser holds 32 random bytes in an HttpOnly cookie, the
 * database only their sha256. Every read names the purpose, and the user and session where there are any, so a challenge
 * of one flow is unknown in another.
 */
import { AUTH_CHALLENGE_ATTEMPTS, AUTH_CHALLENGE_TTL_S } from '@spoor/shared'
import { type SQL, sql } from 'drizzle-orm'
import type { Context } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import type { Config } from '../../config.js'
import { randomSecret, sha256 } from '../../lib/crypto.js'
import { type Db, type DbOrTx, type Tx, withTxRetry } from '../../lib/db.js'
import { lockUser } from './factors.js'

const COOKIE_RE = /^[A-Za-z0-9_-]{43}$/

/** Rows of logins without a password on the whole instance: their options route is public. */
export const MAX_PASSKEY_LOGINS = 10_000
/** Rows per user and purpose. */
export const MAX_USER_CHALLENGES = 10

// ---- the cookie --------------------------------------------------------------------------------------------

/** `__Host-spoor_challenge` over https, `spoor_challenge` on plain http (the rule of the session cookie). */
export function challengeCookieName(config: Pick<Config, 'cookieSecure'>): string {
  return config.cookieSecure ? '__Host-spoor_challenge' : 'spoor_challenge'
}

export function setChallengeCookie(c: Context, config: Pick<Config, 'cookieSecure'>, value: string): void {
  setCookie(c, challengeCookieName(config), value, {
    httpOnly: true,
    sameSite: 'Strict',
    path: '/',
    secure: config.cookieSecure,
    maxAge: AUTH_CHALLENGE_TTL_S,
  })
}

export function clearChallengeCookie(c: Context, config: Pick<Config, 'cookieSecure'>): void {
  deleteCookie(c, challengeCookieName(config), {
    path: '/',
    secure: config.cookieSecure,
    httpOnly: true,
    sameSite: 'Strict',
  })
}

/** sha256 of the challenge cookie (the primary key of its row), or undefined without a well-formed one. */
export function readChallengeCookie(c: Context, config: Pick<Config, 'cookieSecure'>): Buffer | undefined {
  const v = getCookie(c, challengeCookieName(config))
  return v !== undefined && COOKIE_RE.test(v) ? sha256(v) : undefined
}

// ---- the rows ----------------------------------------------------------------------------------------------

/** Two-int advisory keys of their own: the inserts of one bounded kind are serialised, so the bound holds. */
const LOCK_CLASS = 8629

export interface IssuedChallenge {
  /** The cookie value; only its hash is stored. */
  cookie: string
  expiresAt: Date
}

/** At the bound the oldest rows of the same kind go, never those of another kind. */
async function makeRoom(tx: Tx, kind: SQL, lockKey: string, max: number): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${LOCK_CLASS}::int, hashtext(${lockKey}))`)
  await tx.execute(sql`DELETE FROM auth_challenges WHERE id_hash IN (
    SELECT id_hash FROM auth_challenges WHERE ${kind} ORDER BY created_at DESC, id_hash OFFSET ${max - 1})`)
}

async function insertChallenge(
  db: Db,
  oldCookie: Buffer | undefined,
  kind: { where: SQL; lockKey: string; max: number; userId?: string },
  insert: (idHash: Buffer, expiresAt: SQL) => SQL,
): Promise<IssuedChallenge | null> {
  const cookie = randomSecret()
  return withTxRetry(db, async (tx) => {
    // the user row first, as in every transaction about a user (the foreign key would take it later anyway)
    if (kind.userId !== undefined) await lockUser(tx, kind.userId, 'share')
    await makeRoom(tx, kind.where, kind.lockKey, kind.max)
    if (oldCookie) await tx.execute(sql`DELETE FROM auth_challenges WHERE id_hash = ${oldCookie}`)
    const res = await tx.execute<{ expires_at: string }>(
      insert(sha256(cookie), sql`now() + make_interval(secs => ${AUTH_CHALLENGE_TTL_S}::int)`),
    )
    const row = res.rows[0]
    return row ? { cookie, expiresAt: new Date(row.expires_at) } : null
  })
}

const userKind = (userId: string, purpose: string) => ({
  where: sql`user_id = ${userId} AND purpose = ${purpose}`,
  lockKey: `${purpose}:${userId}`,
  max: MAX_USER_CHALLENGES,
  userId,
})

/**
 * The state after a right password of a user with 2FA. One statement checks that the account is still the one whose
 * password was verified and copies `password_changed_at` in SQL: a `Date` in between would cut it to milliseconds, and
 * the comparison of step two would fail. Null when the account changed in the meantime.
 */
export function issueLoginChallenge(
  db: Db,
  userId: string,
  verifiedHash: string,
  oldCookie: Buffer | undefined,
): Promise<IssuedChallenge | null> {
  return insertChallenge(
    db,
    oldCookie,
    userKind(userId, 'login_second_factor'),
    (id, expires) => sql`
      INSERT INTO auth_challenges (id_hash, purpose, user_id, password_changed_at, expires_at)
      SELECT ${id}, 'login_second_factor', u.id, u.password_changed_at, ${expires}
      FROM users u WHERE u.id = ${userId} AND u.password_hash = ${verifiedHash} AND u.disabled_at IS NULL
      RETURNING expires_at`,
  )
}

/** A login without a password: it belongs to nobody until the passkey says who it is. */
export async function issuePasskeyLoginChallenge(
  db: Db,
  webauthnChallenge: string,
  oldCookie: Buffer | undefined,
  max = MAX_PASSKEY_LOGINS,
): Promise<IssuedChallenge> {
  const issued = await insertChallenge(
    db,
    oldCookie,
    { where: sql`purpose = 'passkey_login'`, lockKey: 'passkey_login', max },
    (id, expires) => sql`
      INSERT INTO auth_challenges (id_hash, purpose, webauthn_challenge, expires_at)
      VALUES (${id}, 'passkey_login', ${webauthnChallenge}, ${expires}) RETURNING expires_at`,
  )
  return issued as IssuedChallenge
}

/** A passkey registration or a re-authentication, bound to the user and to this session. */
export async function issueSessionChallenge(
  db: Db,
  purpose: 'passkey_register' | 'reauth',
  who: { userId: string; sessionIdHash: Buffer },
  webauthnChallenge: string,
  oldCookie: Buffer | undefined,
): Promise<IssuedChallenge> {
  const issued = await insertChallenge(
    db,
    oldCookie,
    userKind(who.userId, purpose),
    (id, expires) => sql`
      INSERT INTO auth_challenges (id_hash, purpose, user_id, session_id_hash, webauthn_challenge, expires_at)
      VALUES (${id}, ${purpose}, ${who.userId}, ${who.sessionIdHash}, ${webauthnChallenge}, ${expires})
      RETURNING expires_at`,
  )
  return issued as IssuedChallenge
}

/** Takes a login without a password out of the table: whatever the answer is worth, it is the only one. */
export async function takePasskeyLogin(db: DbOrTx, idHash: Buffer | undefined): Promise<string | null> {
  if (!idHash) return null
  const res = await db.execute<{ webauthn_challenge: string }>(sql`
    DELETE FROM auth_challenges WHERE id_hash = ${idHash} AND purpose = 'passkey_login' AND expires_at > now()
    RETURNING webauthn_challenge`)
  return res.rows[0]?.webauthn_challenge ?? null
}

/** The same for a registration or a re-authentication; only for the user and session it was made for. */
export async function takeSessionChallenge(
  db: DbOrTx,
  idHash: Buffer | undefined,
  purpose: 'passkey_register' | 'reauth',
  who: { userId: string; sessionIdHash: Buffer },
): Promise<string | null> {
  if (!idHash) return null
  const res = await db.execute<{ webauthn_challenge: string }>(sql`
    DELETE FROM auth_challenges WHERE id_hash = ${idHash} AND purpose = ${purpose} AND user_id = ${who.userId}
      AND session_id_hash = ${who.sessionIdHash} AND expires_at > now()
    RETURNING webauthn_challenge`)
  return res.rows[0]?.webauthn_challenge ?? null
}

export async function deleteChallenge(db: DbOrTx, idHash: Buffer): Promise<void> {
  await db.execute(sql`DELETE FROM auth_challenges WHERE id_hash = ${idHash}`)
}

/** Every open flow of a user ends: their factors, password or account changed. */
export async function deleteUserChallenges(tx: Tx, userId: string): Promise<void> {
  await tx.execute(sql`DELETE FROM auth_challenges WHERE user_id = ${userId}`)
}

// ---- the second step of a login ------------------------------------------------------------------------------

/** A live login whose account is still enabled and has the password that was checked in step one. */
const LIVE_LOGIN = sql`c.purpose = 'login_second_factor' AND c.expires_at > now() AND u.id = c.user_id
  AND u.disabled_at IS NULL AND u.password_changed_at = c.password_changed_at`

/** Whose login this is, or null when it is over. The caller locks that user before it counts or finishes. */
export async function loginChallengeUser(db: DbOrTx, idHash: Buffer | undefined): Promise<string | null> {
  if (!idHash) return null
  const res = await db.execute<{ user_id: string }>(sql`
    SELECT c.user_id FROM auth_challenges AS c, users AS u
    WHERE c.id_hash = ${idHash} AND c.attempts < ${AUTH_CHALLENGE_ATTEMPTS} AND ${LIVE_LOGIN}`)
  return res.rows[0]?.user_id ?? null
}

/** Counts an attempt and returns how many there were; null when the login is over. */
export async function countLoginAttempt(tx: Tx, idHash: Buffer): Promise<number | null> {
  const res = await tx.execute<{ attempts: number }>(sql`
    UPDATE auth_challenges AS c SET attempts = c.attempts + 1 FROM users AS u
    WHERE c.id_hash = ${idHash} AND c.attempts < ${AUTH_CHALLENGE_ATTEMPTS} AND ${LIVE_LOGIN} RETURNING c.attempts`)
  return res.rows[0]?.attempts ?? null
}

/** Stores the WebAuthn challenge of the options just asked for; an earlier one is no longer good. */
export async function setLoginWebauthnChallenge(
  db: DbOrTx,
  idHash: Buffer,
  webauthnChallenge: string,
): Promise<boolean> {
  const res = await db.execute(sql`
    UPDATE auth_challenges AS c SET webauthn_challenge = ${webauthnChallenge} FROM users AS u
    WHERE c.id_hash = ${idHash} AND c.attempts < ${AUTH_CHALLENGE_ATTEMPTS} AND ${LIVE_LOGIN} RETURNING c.attempts`)
  return res.rows.length > 0
}

/** Counts an attempt and takes the WebAuthn challenge out, so each is good for one answer. */
export async function takeLoginWebauthnChallenge(
  tx: Tx,
  idHash: Buffer,
): Promise<{ challenge: string; attempts: number } | null> {
  const res = await tx.execute<{ webauthn_challenge: string | null }>(sql`
    SELECT c.webauthn_challenge FROM auth_challenges AS c, users AS u
    WHERE c.id_hash = ${idHash} AND c.attempts < ${AUTH_CHALLENGE_ATTEMPTS} AND ${LIVE_LOGIN} FOR UPDATE OF c`)
  const challenge = res.rows[0]?.webauthn_challenge
  if (!challenge) return null
  const attempts = await countLoginAttempt(tx, idHash)
  if (attempts === null) return null
  await tx.execute(sql`UPDATE auth_challenges SET webauthn_challenge = NULL WHERE id_hash = ${idHash}`)
  return { challenge, attempts }
}

/** Ends a login that succeeded; false when it is over or another request finished it first. */
export async function finishLoginChallenge(tx: Tx, idHash: Buffer): Promise<boolean> {
  const res = await tx.execute(sql`
    DELETE FROM auth_challenges AS c USING users AS u WHERE c.id_hash = ${idHash} AND ${LIVE_LOGIN} RETURNING c.id_hash`)
  return res.rows.length > 0
}
