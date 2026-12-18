/**
 * Two-factor authentication over a full restore (docs/design/two-factor.md section 8): a restore does not rewind it, as
 * it does not rewind the other credentials (ADR-0042).
 *
 * The epilogue of the restore cannot write the 2FA tables: in a dump from before migration 0025 they do not exist until
 * the migrations ran, after the commit. Applying the live state only later, from memory, would let a crash in between
 * start a server on which 2FA is gone. So the live state travels in a helper table that the restore's own transaction
 * writes (`carriedTwoFactorSql`), and `applyCarriedTwoFactor` applies it right after the migrations, before the server
 * is ready: in the same process, or at the next start after a crash.
 */
import { CREDENTIAL_ID_MAX } from '@spoor/shared'
import { sql } from 'drizzle-orm'
import { type Db, type DbOrTx, withTx } from '../../lib/db.js'
import { SEALED_RE } from '../../lib/secrets.js'

/** Not in schema.ts: it exists only between the commit of a restore and the startup steps after it. */
export const CARRIED_TABLE = 'spoor_restore_two_factor'

/** The live 2FA state, read just before the transaction. Timestamps as `to_json` text, bytes as hex. */
export interface TwoFactorSnapshot {
  /** The live `_shared` project id: the policy is kept only when the restored database has it too. */
  shared_project_id: string | null
  /** The stored policy row, or null when there was none. */
  policy: { value: unknown } | null
  /** Every live user, also those without 2FA: for them the restored factors go away. */
  users: readonly string[]
  /** Confirmed TOTP only: the session a pending setup belongs to ends with the restore. */
  totp: readonly {
    user_id: string
    secret_enc: string
    confirmed_at: string
    last_step: number
    created_at: string
  }[]
  passkeys: readonly {
    id: string
    user_id: string
    credential_id: string
    rp_id: string
    public_key: string
    counter: number
    transports: string[]
    device_type: string
    backed_up: boolean
    name: string
    created_at: string
    last_used_at: string | null
  }[]
  recovery_codes: readonly {
    user_id: string
    code_hash: string
    created_at: string
    used_at: string | null
  }[]
}

/** The snapshot of the live database. */
export async function readTwoFactor(db: DbOrTx, sharedProjectId: string | null): Promise<TwoFactorSnapshot> {
  type Row<K extends 'totp' | 'passkeys' | 'recovery_codes'> = TwoFactorSnapshot[K][number] &
    Record<string, unknown>
  const policy = await db.execute<{ policy: { value: unknown } }>(
    sql`SELECT jsonb_build_object('value', value) AS policy FROM instance_settings WHERE key = 'two_factor'`,
  )
  const users = await db.execute<{ id: string }>(sql`SELECT id::text AS id FROM users`)
  const totp = await db.execute<Row<'totp'>>(sql`
    SELECT user_id::text AS user_id, secret_enc, to_json(confirmed_at)#>>'{}' AS confirmed_at,
           last_step::float8 AS last_step, to_json(created_at)#>>'{}' AS created_at
    FROM user_totp WHERE confirmed_at IS NOT NULL`)
  const passkeys = await db.execute<Row<'passkeys'>>(sql`
    SELECT id::text AS id, user_id::text AS user_id, credential_id, rp_id, encode(public_key, 'hex') AS public_key,
           counter::float8 AS counter, transports, device_type, backed_up, name,
           to_json(created_at)#>>'{}' AS created_at, to_json(last_used_at)#>>'{}' AS last_used_at
    FROM user_passkeys`)
  const codes = await db.execute<Row<'recovery_codes'>>(sql`
    SELECT user_id::text AS user_id, encode(code_hash, 'hex') AS code_hash,
           to_json(created_at)#>>'{}' AS created_at, to_json(used_at)#>>'{}' AS used_at
    FROM user_recovery_codes`)
  return {
    shared_project_id: sharedProjectId,
    policy: policy.rows[0]?.policy ?? null,
    users: users.rows.map((u) => u.id),
    totp: totp.rows,
    passkeys: passkeys.rows,
    recovery_codes: codes.rows,
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}(:\d{2})?|Z)$/
const CREDENTIAL_RE = /^[A-Za-z0-9_-]+$/

const isCount = (n: number) => Number.isSafeInteger(n) && n >= 0

/**
 * Validates the snapshot and returns the statements for the epilogue. Nothing here touches a table newer than 0001, so
 * the dump may be of any age. A left-over helper table can only come out of the dump itself.
 */
export function carriedTwoFactorSql(s: TwoFactorSnapshot, quote: (s: string) => string): string {
  const bad = (what: string): never => {
    throw new Error(`bad ${what} in the two-factor snapshot`)
  }
  if (s.shared_project_id !== null && !UUID_RE.test(s.shared_project_id)) bad('shared project id')
  if (!s.users.every((id) => UUID_RE.test(id))) bad('user')
  for (const t of s.totp) {
    const ok =
      UUID_RE.test(t.user_id) &&
      SEALED_RE.test(t.secret_enc) &&
      TIMESTAMP_RE.test(t.confirmed_at) &&
      TIMESTAMP_RE.test(t.created_at) &&
      isCount(t.last_step)
    if (!ok) bad('TOTP')
  }
  for (const p of s.passkeys) {
    const ok =
      UUID_RE.test(p.id) &&
      UUID_RE.test(p.user_id) &&
      p.credential_id.length <= CREDENTIAL_ID_MAX &&
      CREDENTIAL_RE.test(p.credential_id) &&
      /^([0-9a-f]{2})+$/.test(p.public_key) &&
      isCount(p.counter) &&
      TIMESTAMP_RE.test(p.created_at) &&
      (p.last_used_at === null || TIMESTAMP_RE.test(p.last_used_at))
    if (!ok) bad('passkey')
  }
  for (const c of s.recovery_codes) {
    const ok =
      UUID_RE.test(c.user_id) &&
      /^[0-9a-f]{64}$/.test(c.code_hash) &&
      TIMESTAMP_RE.test(c.created_at) &&
      (c.used_at === null || TIMESTAMP_RE.test(c.used_at))
    if (!ok) bad('recovery code')
  }
  return `DROP TABLE IF EXISTS public.${CARRIED_TABLE};
CREATE TABLE public.${CARRIED_TABLE} (data jsonb NOT NULL);
INSERT INTO public.${CARRIED_TABLE} (data) VALUES (${quote(JSON.stringify(s))}::jsonb);
`
}

/**
 * Applies what a restore carried over and drops the helper table; does nothing without one. Every live user found in
 * the restored database gets exactly the live factors, "none" included. Runs right after the migrations, in one
 * transaction; an error must stop the startup (the next one tries again). Returns whether there was anything.
 */
export function applyCarriedTwoFactor(db: Db): Promise<boolean> {
  return withTx(db, async (tx) => {
    // two processes starting together: the second one finds the table gone
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('spoor-restore-two-factor'))`)
    const found = await tx.execute<{ ok: boolean }>(
      sql`SELECT to_regclass(${`public.${CARRIED_TABLE}`}) IS NOT NULL AS ok`,
    )
    if (!found.rows[0]?.ok) return false
    const carried = sql.raw(`public.${CARRIED_TABLE} AS r`)

    for (const table of ['user_totp', 'user_passkeys', 'user_recovery_codes']) {
      await tx.execute(sql`
        DELETE FROM ${sql.raw(table)} WHERE user_id IN (
          SELECT u.id::uuid FROM ${carried}, jsonb_array_elements_text(r.data->'users') AS u(id))`)
    }
    const passkeys = sql`${carried}, jsonb_to_recordset(r.data->'passkeys') AS x(
      id uuid, user_id uuid, credential_id text, rp_id text, public_key text, counter bigint, transports jsonb,
      device_type text, backed_up boolean, name text, created_at timestamptz, last_used_at timestamptz)
      JOIN users AS u ON u.id = x.user_id`
    // a credential id that a restored row of another user has as well: the live one wins, or the insert would fail
    await tx.execute(sql`
      DELETE FROM user_passkeys WHERE credential_id IN (SELECT x.credential_id FROM ${passkeys})`)
    await tx.execute(sql`
      INSERT INTO user_passkeys (id, user_id, credential_id, rp_id, public_key, counter, transports, device_type,
                                 backed_up, name, created_at, last_used_at)
      SELECT x.id, x.user_id, x.credential_id, x.rp_id, decode(x.public_key, 'hex'), x.counter,
             ARRAY(SELECT jsonb_array_elements_text(x.transports)), x.device_type, x.backed_up, x.name, x.created_at,
             x.last_used_at
      FROM ${passkeys}`)
    await tx.execute(sql`
      INSERT INTO user_totp (user_id, secret_enc, confirmed_at, last_step, created_at)
      SELECT x.user_id, x.secret_enc, x.confirmed_at, x.last_step, x.created_at
      FROM ${carried}, jsonb_to_recordset(r.data->'totp') AS x(
        user_id uuid, secret_enc text, confirmed_at timestamptz, last_step bigint, created_at timestamptz)
      JOIN users AS u ON u.id = x.user_id`)
    await tx.execute(sql`
      INSERT INTO user_recovery_codes (user_id, code_hash, created_at, used_at)
      SELECT x.user_id, decode(x.code_hash, 'hex'), x.created_at, x.used_at
      FROM ${carried}, jsonb_to_recordset(r.data->'recovery_codes') AS x(
        user_id uuid, code_hash text, created_at timestamptz, used_at timestamptz)
      JOIN users AS u ON u.id = x.user_id`)

    // the policy of this instance is not rewound either; a backup of another instance brings its own
    const same = await tx.execute<{ ok: boolean }>(sql`
      SELECT EXISTS (SELECT 1 FROM projects AS p WHERE p.id = (r.data->>'shared_project_id')::uuid) AS ok
      FROM ${carried}`)
    if (same.rows[0]?.ok) {
      await tx.execute(sql`DELETE FROM instance_settings WHERE key = 'two_factor'`)
      await tx.execute(sql`
        INSERT INTO instance_settings (key, value) SELECT 'two_factor', r.data->'policy'->'value'
        FROM ${carried} WHERE jsonb_typeof(r.data->'policy') = 'object'`)
    }
    await tx.execute(sql`DELETE FROM auth_challenges`)
    await tx.execute(sql`DELETE FROM second_factor_locks`)
    await tx.execute(sql`DROP TABLE ${sql.raw(`public.${CARRIED_TABLE}`)}`)
    return true
  })
}
