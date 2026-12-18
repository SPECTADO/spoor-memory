import { randomBytes } from 'node:crypto'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createSecrets } from '../lib/secrets.js'
import { DEFAULT_MIGRATIONS_DIR, runMigrations } from './migrate.js'

// Migration 0025 (two-factor login and passkeys) on a database migrated to 0024 with a user and a session: both stay as
// they are, the CHECKs refuse the states the login code must never see (a confirmed TOTP without a secret, a challenge
// without its owner or session), everything goes with the user, and `sessions` can still be truncated alone, as the
// epilogue of a full restore does. A scratch database of its own; skips cleanly without DATABASE_URL, and when the test
// user cannot create a database.
const url = process.env.DATABASE_URL

interface Journal {
  entries: { idx: number; tag: string }[]
}

function migrationsUpTo(lastTag: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'spoor-migrations-'))
  cpSync(DEFAULT_MIGRATIONS_DIR, dir, { recursive: true })
  const path = join(dir, 'meta', '_journal.json')
  const journal = JSON.parse(readFileSync(path, 'utf8')) as Journal
  const end = journal.entries.findIndex((e) => e.tag === lastTag)
  if (end === -1) throw new Error(`no journal entry ${lastTag}`)
  journal.entries = journal.entries.slice(0, end + 1)
  writeFileSync(path, JSON.stringify(journal))
  return dir
}

describe.skipIf(!url)('migration 0025 on a database with 0024 and data', () => {
  const SCRATCH = 'spoor_migrate_0025_scratch_test'
  const scratchUrl = () => {
    const u = new URL(url as string)
    u.pathname = `/${SCRATCH}`
    return u.toString()
  }
  const sealed = createSecrets({ current: '11'.repeat(32) }).seal(
    { providerId: 'x', kind: 'totp', origin: 'login' },
    'a test secret',
  )
  let canCreate = true
  let db: pg.Client
  let dir: string
  let ann: string
  const sid = Buffer.alloc(32, 1)

  const addUser = async (email: string) => {
    const r = await db.query<{ id: string }>(
      "INSERT INTO users (email, name, password_hash) VALUES ($1, 'T', 'x') RETURNING id",
      [email],
    )
    return (r.rows[0] as { id: string }).id
  }
  /** The statement must fail with this constraint (autocommit: a failed statement leaves nothing behind). */
  const refused = async (p: Promise<unknown>, constraint: string) => {
    const err = await p.then(
      () => undefined,
      (e: unknown) => e,
    )
    expect(err, 'the statement should have failed').toBeDefined()
    expect((err as { constraint?: string }).constraint).toBe(constraint)
  }
  const insert = (table: string, row: Record<string, unknown>) => {
    const cols = Object.keys(row)
    return db.query(
      `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
      Object.values(row),
    )
  }
  const now = new Date()
  const passkey = (over: Record<string, unknown> = {}) => ({
    user_id: ann,
    credential_id: 'Y3JlZA',
    rp_id: 'localhost',
    public_key: Buffer.from([1]),
    counter: 0,
    device_type: 'multiDevice',
    backed_up: true,
    name: 'Laptop',
    ...over,
  })
  const challenge = (purpose: string, over: Record<string, unknown> = {}) => ({
    id_hash: Buffer.from(`${purpose}${JSON.stringify(over)}`),
    purpose,
    expires_at: now,
    ...over,
  })

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url })
    await admin.connect()
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${SCRATCH}" WITH (FORCE)`)
      await admin.query(`CREATE DATABASE "${SCRATCH}"`)
    } catch {
      canCreate = false
      console.warn('[migrate-0025.integration] skipped: the test user cannot create a database')
      return
    } finally {
      await admin.end()
    }
    dir = migrationsUpTo('0024_edge_scope_on_cascade')
    await runMigrations({ databaseUrl: scratchUrl(), migrateUrl: scratchUrl(), migrationsDir: dir })
    db = new pg.Client({ connectionString: scratchUrl() })
    await db.connect()
    ann = await addUser('ann@example.com')
    await db.query(
      "INSERT INTO sessions (id_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '1 day')",
      [sid, ann],
    )
    await runMigrations({ databaseUrl: scratchUrl(), migrateUrl: scratchUrl() })
  }, 120_000)

  afterAll(async () => {
    await db?.end().catch(() => {})
    if (dir) rmSync(dir, { recursive: true, force: true })
    if (!canCreate) return
    const admin = new pg.Client({ connectionString: url })
    await admin.connect()
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${SCRATCH}" WITH (FORCE)`)
    } finally {
      await admin.end()
    }
  })

  it('keeps the session, without a re-authentication, and turns 2FA on for nobody', async () => {
    if (!canCreate) return
    const s = await db.query('SELECT user_id, reauth_at FROM sessions')
    expect(s.rows).toEqual([{ user_id: ann, reauth_at: null }])
    for (const t of ['user_totp', 'user_passkeys', 'user_recovery_codes', 'auth_challenges']) {
      expect((await db.query(`SELECT 1 FROM ${t}`)).rowCount, t).toBe(0)
    }
    expect((await db.query('SELECT 1 FROM instance_settings')).rowCount).toBe(0)
  })

  it('takes a TOTP that is pending, confirmed, or confirmed while a new one is pending, and no half state', async () => {
    if (!canCreate) return
    const pending = { pending_secret_enc: sealed, pending_expires_at: now }
    const confirmed = { secret_enc: sealed, confirmed_at: now, last_step: 59_000_000 }
    for (const ok of [pending, confirmed, { ...confirmed, ...pending }]) {
      await insert('user_totp', { user_id: ann, ...ok })
      await db.query('DELETE FROM user_totp')
    }
    const bad = (row: Record<string, unknown>, constraint: string) =>
      refused(insert('user_totp', { user_id: ann, ...row }), constraint)
    await bad({}, 'user_totp_not_empty_check')
    await bad({ ...confirmed, confirmed_at: null }, 'user_totp_confirmed_check')
    await bad({ ...confirmed, last_step: null }, 'user_totp_confirmed_check')
    await bad({ ...pending, confirmed_at: now }, 'user_totp_confirmed_check')
    await bad({ ...pending, pending_expires_at: null }, 'user_totp_pending_check')
    // never in plain text
    await bad({ ...confirmed, secret_enc: 'JBSWY3DPEHPK3PXP' }, 'user_totp_secret_enc_check')
    await bad({ ...pending, pending_secret_enc: 'JBSWY3DPEHPK3PXP' }, 'user_totp_pending_secret_enc_check')
  })

  it('keeps a credential id unique over all users and bounds what an authenticator reports', async () => {
    if (!canCreate) return
    const ben = await addUser('ben@example.com')
    await insert('user_passkeys', passkey({ transports: ['usb', 'hybrid'] }))
    await refused(insert('user_passkeys', passkey({ user_id: ben })), 'user_passkeys_credential_id_key')
    const bad = (row: Record<string, unknown>, constraint: string) =>
      refused(insert('user_passkeys', passkey({ credential_id: 'b3RoZXI', ...row })), constraint)
    await bad({ credential_id: 'a+b/' }, 'user_passkeys_credential_id_check')
    await bad({ counter: 2 ** 32 }, 'user_passkeys_counter_check')
    await bad({ transports: ['telepathy'] }, 'user_passkeys_transports_check')
    await bad({ device_type: 'other' }, 'user_passkeys_device_type_check')
    await bad({ name: '' }, 'user_passkeys_name_check')
    // the longest id WebAuthn allows (1023 bytes) fits the unique index, even when it does not compress
    await insert('user_passkeys', passkey({ credential_id: randomBytes(1023).toString('base64url') }))
  })

  it('ties every challenge to the user, session and password state its purpose needs', async () => {
    if (!canCreate) return
    const login = { user_id: ann, password_changed_at: now }
    const bound = { user_id: ann, session_id_hash: sid, webauthn_challenge: 'YWJj' }
    await insert('auth_challenges', challenge('login_second_factor', login))
    await insert('auth_challenges', challenge('passkey_login', { webauthn_challenge: 'YWJj' }))
    await insert('auth_challenges', challenge('passkey_register', bound))
    await insert('auth_challenges', challenge('reauth', bound))
    const bad = (purpose: string, row: Record<string, unknown>, constraint: string) =>
      refused(insert('auth_challenges', challenge(purpose, row)), constraint)
    await bad('something', bound, 'auth_challenges_purpose_check')
    await bad('login_second_factor', { password_changed_at: now }, 'auth_challenges_user_check')
    await bad('login_second_factor', { user_id: ann }, 'auth_challenges_password_check')
    await bad('login_second_factor', { ...login, attempts: 6 }, 'auth_challenges_attempts_check')
    await bad('passkey_login', { user_id: ann, webauthn_challenge: 'YWJj' }, 'auth_challenges_user_check')
    await bad('passkey_login', {}, 'auth_challenges_webauthn_check')
    await bad('reauth', { ...bound, session_id_hash: null }, 'auth_challenges_session_check')
    await bad('passkey_register', { ...bound, webauthn_challenge: null }, 'auth_challenges_webauthn_check')
  })

  it('lets a full restore truncate sessions alone, and drops everything of a deleted user', async () => {
    if (!canCreate) return
    await insert('user_totp', { user_id: ann, secret_enc: sealed, confirmed_at: now, last_step: 1 })
    await insert('user_recovery_codes', { user_id: ann, code_hash: Buffer.alloc(32, 2) })
    await refused(
      insert('user_recovery_codes', { user_id: ann, code_hash: Buffer.alloc(8) }),
      'user_recovery_codes_code_hash_check',
    )
    await insert('second_factor_locks', { user_id: ann, failures: 1 })
    // the statement of the restore epilogue, word for word
    await db.query('TRUNCATE public.sessions, public.device_codes')
    await db.query('DELETE FROM users WHERE id = $1', [ann])
    for (const t of ['user_totp', 'user_passkeys', 'user_recovery_codes', 'second_factor_locks']) {
      expect((await db.query(`SELECT 1 FROM ${t}`)).rowCount, t).toBe(0)
    }
    // only the login without a password belongs to nobody
    const left = await db.query('SELECT purpose FROM auth_challenges')
    expect(left.rows).toEqual([{ purpose: 'passkey_login' }])
  })
})
