/**
 * The second factors of a user as rows (docs/design/two-factor.md sections 2 to 4): the one definition of "2FA is on",
 * the user lock, sealed TOTP secrets, recovery codes, the count of wrong codes, and the removal of everything. The flows
 * that use them are in two-factor.ts; WebAuthn is in passkeys.ts.
 *
 * Lock order: a transaction that changes factors, codes or the password of a user, or creates a session after a login,
 * first calls `lockUser` and only then reads the factors, in a statement of its own. (Reading them in the locking
 * statement would see the snapshot from before the wait.)
 */
import { randomInt } from 'node:crypto'
import {
  formatRecoveryCode,
  RECOVERY_CODE_ALPHABET,
  RECOVERY_CODE_COUNT,
  RECOVERY_CODE_LENGTH,
  resolveTwoFactorPolicy,
  SECOND_FACTOR_LOCK_AFTER,
  SECOND_FACTOR_LOCK_BASE_S,
  SECOND_FACTOR_LOCK_MAX_S,
  TWO_FACTOR_SETTINGS_KEY,
  type TwoFactorPolicy,
} from '@spoor/shared'
import { eq, inArray, sql } from 'drizzle-orm'
import { userRecoveryCodes, users, userTotp } from '../../db/schema.js'
import { sha256 } from '../../lib/crypto.js'
import type { DbOrTx, Tx } from '../../lib/db.js'
import {
  kidOf,
  rekeySecrets,
  type SecretBinding,
  type Secrets,
  SecretUnavailable,
} from '../../lib/secrets.js'

type UserRow = typeof users.$inferSelect

// ---- the user and the state ----------------------------------------------------------------------------------

/**
 * Whether 2FA is on, for a statement that reads from `users` under its own name: a confirmed TOTP (readable or not) or
 * any passkey (usable or not). The column is written out because drizzle drops the table name of a selected column,
 * and a bare `id` inside the second subquery would be the passkey's.
 */
export const TWO_FACTOR_ON = sql<boolean>`(
  EXISTS (SELECT 1 FROM user_totp AS f WHERE f.user_id = users.id AND f.confirmed_at IS NOT NULL)
  OR EXISTS (SELECT 1 FROM user_passkeys AS f WHERE f.user_id = users.id))`

/** Locks the user row: `update` to change factors, codes or the password, `share` to create a session. */
export async function lockUser(
  tx: Tx,
  userId: string,
  mode: 'share' | 'update',
): Promise<UserRow | undefined> {
  const [row] = await tx.select().from(users).where(eq(users.id, userId)).for(mode)
  return row
}

export async function isTwoFactorOn(db: DbOrTx, userId: string): Promise<boolean> {
  const [row] = await db.select({ on: TWO_FACTOR_ON }).from(users).where(eq(users.id, userId))
  return row?.on === true
}

/** Which of these users have 2FA on (the admin's user list). */
export async function usersWithTwoFactor(db: DbOrTx, userIds: string[]): Promise<Set<string>> {
  if (userIds.length === 0) return new Set()
  const rows = await db
    .select({ id: users.id, on: TWO_FACTOR_ON })
    .from(users)
    .where(inArray(users.id, userIds))
  return new Set(rows.filter((r) => r.on).map((r) => r.id))
}

// ---- the policy ------------------------------------------------------------------------------------------------

/** The stored policy wrapped in an object, so that no row (null) differs from a row that holds JSON null. */
export const STORED_POLICY = sql<{ value: unknown } | null>`(
  SELECT jsonb_build_object('value', s.value) FROM instance_settings AS s WHERE s.key = ${TWO_FACTOR_SETTINGS_KEY})`

/** No row is `off`; a row that cannot be read is `all` (`resolveTwoFactorPolicy`), JSON null included. */
export function policyOf(stored: { value: unknown } | null | undefined): TwoFactorPolicy {
  return stored ? resolveTwoFactorPolicy(stored.value ?? false) : 'off'
}

export async function readPolicy(db: DbOrTx): Promise<TwoFactorPolicy> {
  const res = await db.execute<{ stored: { value: unknown } | null }>(sql`SELECT ${STORED_POLICY} AS stored`)
  return policyOf(res.rows[0]?.stored)
}

// ---- TOTP secrets ------------------------------------------------------------------------------------------------

/** Both secrets of a user are bound to the user and this table: copied to another row, they do not open. */
export const totpBinding = (userId: string): SecretBinding => ({
  table: 'user_totp',
  providerId: userId,
  kind: 'totp',
  origin: 'login',
})

export type OpenedTotp =
  | { state: 'off' }
  /** Confirmed, but the key that sealed it is gone: 2FA stays on and TOTP does not work. */
  | { state: 'unreadable'; confirmedAt: Date }
  | { state: 'on'; confirmedAt: Date; secretEnc: string; secret: string }

export async function openTotp(db: DbOrTx, secrets: Secrets, userId: string): Promise<OpenedTotp> {
  const [row] = await db
    .select({ secretEnc: userTotp.secretEnc, confirmedAt: userTotp.confirmedAt })
    .from(userTotp)
    .where(eq(userTotp.userId, userId))
  if (!row?.secretEnc || !row.confirmedAt) return { state: 'off' }
  const secret = secrets.open(totpBinding(userId), row.secretEnc)
  if (secret instanceof SecretUnavailable) return { state: 'unreadable', confirmedAt: row.confirmedAt }
  return { state: 'on', confirmedAt: row.confirmedAt, secretEnc: row.secretEnc, secret }
}

/** Accepts a step once: false when this or a later one was used, or the secret was replaced since it was opened. */
export async function spendTotp(tx: Tx, userId: string, secretEnc: string, step: number): Promise<boolean> {
  const res = await tx.execute(sql`
    UPDATE user_totp SET last_step = ${step}
    WHERE user_id = ${userId} AND secret_enc = ${secretEnc} AND last_step < ${step} RETURNING user_id`)
  return res.rows.length > 0
}

/** Every stored TOTP secret, confirmed and pending, as one list of `{user, column, sealed}`. */
async function sealedTotp(db: DbOrTx) {
  const rows = await db
    .select({ userId: userTotp.userId, secret: userTotp.secretEnc, pending: userTotp.pendingSecretEnc })
    .from(userTotp)
    .orderBy(userTotp.userId)
  return rows.flatMap((r) => [
    ...(r.secret ? [{ userId: r.userId, column: 'secret' as const, sealed: r.secret }] : []),
    ...(r.pending ? [{ userId: r.userId, column: 'pending' as const, sealed: r.pending }] : []),
  ])
}

/**
 * The TOTP secrets in the "re-encrypt" step of a key rotation (`POST /embedding/secrets/rekey`), by compare-and-swap in
 * the caller's transaction, like the provider keys. Returns the number of secrets changed.
 */
export async function rekeyTotpSecrets(tx: Tx, secrets: Secrets): Promise<number> {
  const { rekeyed } = await rekeySecrets(secrets, {
    list: async () =>
      (await sealedTotp(tx)).map((s) => ({
        id: `${s.column}:${s.userId}`,
        binding: totpBinding(s.userId),
        sealed: s.sealed,
      })),
    swap: async (id, prev, next) => {
      const [column = '', userId = ''] = id.split(':')
      const res = await tx.execute(
        column === 'secret'
          ? sql`UPDATE user_totp SET secret_enc = ${next} WHERE user_id = ${userId} AND secret_enc = ${prev} RETURNING user_id`
          : sql`UPDATE user_totp SET pending_secret_enc = ${next} WHERE user_id = ${userId} AND pending_secret_enc = ${prev} RETURNING user_id`,
      )
      return res.rows.length > 0
    },
  })
  return rekeyed
}

/** How many TOTP secrets are sealed under this key id (the "Re-encrypt" button shows when it is above 0). */
export async function countTotpOnKey(db: DbOrTx, kid: string): Promise<number> {
  return (await sealedTotp(db)).filter((s) => kidOf(s.sealed) === kid).length
}

// ---- recovery codes ------------------------------------------------------------------------------------------------

const newRecoveryCode = (): string =>
  Array.from({ length: RECOVERY_CODE_LENGTH }, () => RECOVERY_CODE_ALPHABET[randomInt(32)]).join('')

/** Replaces all codes of the user. Returns them as shown to the user; only their hashes are stored. */
export async function replaceRecoveryCodes(tx: Tx, userId: string): Promise<string[]> {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, newRecoveryCode)
  await deleteRecoveryCodes(tx, userId)
  await tx.insert(userRecoveryCodes).values(codes.map((c) => ({ userId, codeHash: sha256(c) })))
  return codes.map(formatRecoveryCode)
}

export async function deleteRecoveryCodes(tx: Tx, userId: string): Promise<void> {
  await tx.delete(userRecoveryCodes).where(eq(userRecoveryCodes.userId, userId))
}

/** Uses up a (normalised) code; false when it is unknown or was used. */
export async function spendRecoveryCode(tx: Tx, userId: string, code: string): Promise<boolean> {
  const res = await tx.execute(sql`
    UPDATE user_recovery_codes SET used_at = now()
    WHERE user_id = ${userId} AND code_hash = ${sha256(code)} AND used_at IS NULL RETURNING user_id`)
  return res.rows.length > 0
}

export async function countRecoveryCodes(
  db: DbOrTx,
  userId: string,
): Promise<{ left: number; total: number }> {
  const res = await db.execute<{ left: number; total: number }>(sql`
    SELECT count(*) FILTER (WHERE used_at IS NULL)::int AS left, count(*)::int AS total
    FROM user_recovery_codes WHERE user_id = ${userId}`)
  return { left: res.rows[0]?.left ?? 0, total: res.rows[0]?.total ?? 0 }
}

// ---- wrong codes in a row -------------------------------------------------------------------------------------------

/** The doublings from the first lock to the longest one; the exponent stops there, so it cannot overflow. */
const MAX_DOUBLINGS = Math.ceil(Math.log2(SECOND_FACTOR_LOCK_MAX_S / SECOND_FACTOR_LOCK_BASE_S))

export type CountedAttempt =
  /** `lockedUntil`: this attempt is the one that locks, unless its code turns out right. */
  | { locked: false; failures: number; lockedUntil: string | null }
  /** Code entry is locked: nothing was counted. */
  | { locked: true; retryAfterS: number }

/**
 * Counts an attempt as wrong before its code is looked at, so that parallel requests cannot outrun the count; a right
 * code deletes the row again (`clearSecondFactorLock`). Only for requests that already proved the password: a stranger
 * must not be able to lock anyone out.
 */
export async function countSecondFactorAttempt(tx: Tx, userId: string): Promise<CountedAttempt> {
  const every = sql`${SECOND_FACTOR_LOCK_AFTER}::int`
  const res = await tx.execute<{ failures: number; locked_until: string | null }>(sql`
    INSERT INTO second_factor_locks AS l (user_id, failures) VALUES (${userId}, 1)
    ON CONFLICT (user_id) DO UPDATE SET failures = l.failures + 1, updated_at = now(),
      locked_until = CASE WHEN (l.failures + 1) % ${every} = 0 THEN now() + make_interval(secs => least(
        ${SECOND_FACTOR_LOCK_MAX_S}::float8,
        ${SECOND_FACTOR_LOCK_BASE_S}::float8 * 2 ^ least(${MAX_DOUBLINGS}::int, (l.failures + 1) / ${every} - 1))) END
    WHERE l.locked_until IS NULL OR l.locked_until <= now()
    RETURNING failures, to_json(locked_until)#>>'{}' AS locked_until`)
  const row = res.rows[0]
  if (row) return { locked: false, failures: row.failures, lockedUntil: row.locked_until }
  const left = await tx.execute<{ s: number }>(sql`
    SELECT greatest(1, ceil(extract(epoch FROM locked_until - now())))::int AS s
    FROM second_factor_locks WHERE user_id = ${userId}`)
  return { locked: true, retryAfterS: left.rows[0]?.s ?? 1 }
}

export async function clearSecondFactorLock(tx: Tx, userId: string): Promise<void> {
  await tx.execute(sql`DELETE FROM second_factor_locks WHERE user_id = ${userId}`)
}
