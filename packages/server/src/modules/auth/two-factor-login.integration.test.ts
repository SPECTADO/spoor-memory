// The second step of a login and the login without a password (docs/design/two-factor.md sections 2 to 4).
import type { PasskeyRequestOptionsJson } from '@spoor/shared'
import { eq, sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { testDb } from '../../../test/db.js'
import { createUser, DEFAULT_PASSWORD } from '../../../test/factories.js'
import { Client, json, loginAs, testApp } from '../../../test/http.js'
import {
  forgetTotpStep,
  givePasskey,
  giveRecoveryCodes,
  giveTotp,
  loginWithTotp,
  passwordStep,
  SECRETS_KEY,
  totpCode,
  wrongTotpCode,
} from '../../../test/two-factor.js'
import type { Overrides } from '../../../test/webauthn.js'
import { auditLog, sessions, userPasskeys, users, userTotp } from '../../db/schema.js'
import { hashPassword } from './passwords.js'

const db = () => testDb()
const SID = 'spoor_sid'
const COOKIE = 'spoor_challenge'
const LOGIN = '/api/v1/auth/login'
const PASSKEY = '/api/v1/auth/passkey'

const mfaApp = (env: Record<string, string> = {}) =>
  testApp({ env: { SPOOR_SECRETS_KEY: SECRETS_KEY, ...env } }).app

const sessionCount = async () => (await db().select().from(sessions)).length
const challenges = async () =>
  (
    await db().execute<{ purpose: string; attempts: number }>(
      sql`SELECT purpose, attempts FROM auth_challenges ORDER BY created_at`,
    )
  ).rows
const failures = async (userId: string) =>
  (
    await db().execute<{ failures: number; locked: boolean }>(
      sql`SELECT failures, coalesce(locked_until > now(), false) AS locked FROM second_factor_locks WHERE user_id = ${userId}`,
    )
  ).rows[0]
const audits = async (action: string) =>
  (await db().select().from(auditLog).where(eq(auditLog.action, action))).map((a) => a.data)

async function expectError(res: Response, status: number, error: string) {
  const body = await json(res)
  expect({ status: res.status, error: body.error }, JSON.stringify(body)).toEqual({ status, error })
  return body
}

async function options(c: Client, path: string): Promise<PasskeyRequestOptionsJson> {
  const res = await c.post(`${path}/options`)
  expect(res.status, await res.clone().text()).toBe(200)
  return (await json<{ options: PasskeyRequestOptionsJson }>(res)).options
}

describe('step one', () => {
  it('a user with 2FA gets a challenge cookie and no session, whatever the factor', async () => {
    const app = mfaApp()
    const totp = await createUser(db(), { email: 'totp@example.com' })
    await giveTotp(db(), totp.id)
    const key = await createUser(db(), { email: 'key@example.com' })
    await givePasskey(db(), key.id)
    await giveRecoveryCodes(db(), key.id)
    const lost = await createUser(db(), { email: 'lost@example.com' })
    await givePasskey(db(), lost.id, { rpId: 'old.example.com' })
    for (const [email, methods] of [
      ['totp@example.com', ['totp']],
      ['key@example.com', ['passkey', 'recovery_code']],
      ['lost@example.com', []],
    ] as const) {
      const c = new Client(app)
      const res = await c.post(LOGIN, { email, password: DEFAULT_PASSWORD })
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(await json(res)).toEqual({ mfa_required: true, methods, expires_at: expect.any(String) })
      const cookies = res.headers.getSetCookie()
      expect(cookies).toHaveLength(1)
      expect(cookies[0]).toMatch(
        /^spoor_challenge=[A-Za-z0-9_-]{43}; Max-Age=300; Path=\/; HttpOnly; SameSite=Strict$/,
      )
      expect(c.cookies.has(SID)).toBe(false)
      expect((await c.get('/api/v1/me')).status).toBe(401)
    }
    expect(await sessionCount()).toBe(0)
  })

  it('a wrong password says nothing about 2FA, counts nothing and leaves no challenge', async () => {
    const app = mfaApp()
    const u = await createUser(db(), { email: 'ann@example.com' })
    await giveTotp(db(), u.id)
    await createUser(db(), { email: 'bob@example.com' })
    const answers = []
    for (const email of ['ann@example.com', 'bob@example.com', 'nobody@example.com']) {
      const res = await new Client(app).post(LOGIN, { email, password: 'not the password' })
      const { error, message } = await json(res)
      answers.push(JSON.stringify([res.status, error, message, res.headers.getSetCookie()]))
    }
    expect(new Set(answers).size).toBe(1)
    expect(await challenges()).toEqual([])
    expect(await failures(u.id)).toBeUndefined()
  })

  it('uses a __Host- cookie with Secure over https', async () => {
    const origin = 'https://spoor.example.com'
    const app = mfaApp({ SPOOR_PUBLIC_URL: origin })
    const u = await createUser(db(), { email: 'ann@example.com' })
    const secret = await giveTotp(db(), u.id)
    const c = new Client(app, origin)
    const res = await c.post(LOGIN, { email: u.email, password: DEFAULT_PASSWORD })
    expect(res.headers.getSetCookie()[0]).toMatch(/^__Host-spoor_challenge=.*; Secure/)
    expect((await c.post(`${LOGIN}/totp`, { code: totpCode(secret) })).status).toBe(200)
    expect([...c.cookies.keys()]).toEqual(['__Host-spoor_sid'])
  })

  it('keeps the session this browser has until the second step succeeds', async () => {
    const app = mfaApp()
    const first = await createUser(db(), { email: 'first@example.com' })
    const u = await createUser(db(), { email: 'ann@example.com' })
    const secret = await giveTotp(db(), u.id)
    const c = await loginAs(app, first.email, DEFAULT_PASSWORD)
    await c.post(LOGIN, { email: u.email, password: DEFAULT_PASSWORD })
    expect((await json<{ user: { id: string } }>(await c.get('/api/v1/me'))).user.id).toBe(first.id)
    expect((await c.post(`${LOGIN}/totp`, { code: totpCode(secret) })).status).toBe(200)
    expect((await json<{ user: { id: string } }>(await c.get('/api/v1/me'))).user.id).toBe(u.id)
    expect((await db().select().from(sessions)).map((s) => s.userId)).toEqual([u.id])
  })

  it('an outdated password hash is renewed and the second step still works', async () => {
    const app = mfaApp()
    const old = await hashPassword(DEFAULT_PASSWORD, { logN: 14, r: 8, p: 1 })
    const u = await createUser(db(), { email: 'ann@example.com', passwordHash: old })
    const secret = await giveTotp(db(), u.id)
    await loginWithTotp(app, u.email, secret)
    const [row] = await db().select().from(users).where(eq(users.id, u.id))
    expect(row?.passwordHash).not.toBe(old)
    expect(await sessionCount()).toBe(1)
  })
})

describe('step two with a code', () => {
  it('TOTP: a session, the challenge cookie and row gone, the count cleared', async () => {
    const app = mfaApp()
    const u = await createUser(db(), { email: 'ann@example.com' })
    const secret = await giveTotp(db(), u.id)
    const c = await passwordStep(app, u.email)
    await expectError(
      await c.post(`${LOGIN}/totp`, { code: wrongTotpCode(secret) }),
      401,
      'invalid_second_factor',
    )
    expect(await failures(u.id)).toEqual({ failures: 1, locked: false })
    expect(await sessionCount()).toBe(0)
    const code = totpCode(secret)
    const res = await c.post(`${LOGIN}/totp`, { code: `${code.slice(0, 3)} ${code.slice(3)}` })
    expect(res.status).toBe(200)
    expect(await json(res)).toEqual({
      user: { id: u.id, email: u.email, name: u.name, is_admin: false, shared_editor: false },
    })
    expect([...c.cookies.keys()]).toEqual([SID])
    expect(await challenges()).toEqual([])
    expect(await failures(u.id)).toBeUndefined()
    expect(await json(await c.get('/api/v1/me'))).toMatchObject({
      two_factor: { enabled: true, setup_required: false },
    })
    // a fresh login is no re-authentication: a session stolen right after it must not change anything
    await expectError(await c.post('/api/v1/me/two-factor/totp/setup'), 403, 'reauth_required')
  })

  it('a code opens one login only, also when two logins send it at the same moment', async () => {
    const app = mfaApp()
    const u = await createUser(db(), { email: 'ann@example.com' })
    const secret = await giveTotp(db(), u.id)
    const code = totpCode(secret)
    const clients = await Promise.all([passwordStep(app, u.email), passwordStep(app, u.email)])
    const results = await Promise.all(clients.map((c) => c.post(`${LOGIN}/totp`, { code })))
    expect(results.map((r) => r.status).sort()).toEqual([200, 401])
    expect(await sessionCount()).toBe(1)
    const late = await passwordStep(app, u.email)
    await expectError(await late.post(`${LOGIN}/totp`, { code }), 401, 'invalid_second_factor')
    // an earlier step is refused as well, a later one is fine
    await expectError(
      await late.post(`${LOGIN}/totp`, { code: totpCode(secret, -1) }),
      401,
      'invalid_second_factor',
    )
    expect((await late.post(`${LOGIN}/totp`, { code: totpCode(secret, 1) })).status).toBe(200)
  })

  it('the same right code sent many times at once on one login opens it once and never fails inside', async () => {
    const app = mfaApp()
    const u = await createUser(db(), { email: 'ann@example.com' })
    const secret = await giveTotp(db(), u.id)
    const recovery = await giveRecoveryCodes(db(), u.id, 4)
    for (const [path, code] of [
      ...recovery.map((r) => ['recovery', r] as const),
      ...[1, 2, 3, 4].map(() => ['totp', null] as const),
    ]) {
      await forgetTotpStep(db(), u.id)
      const c = await passwordStep(app, u.email)
      const body = { code: code ?? totpCode(secret) }
      const results = await Promise.all(
        Array.from({ length: 5 }, () => {
          const one = new Client(app)
          one.cookies.set(COOKIE, c.cookies.get(COOKIE) as string)
          return one.post(`${LOGIN}/${path}`, body)
        }),
      )
      const statuses = results.map((r) => r.status)
      expect(
        statuses.filter((s) => s === 200),
        `${path}: ${statuses}`,
      ).toHaveLength(1)
      expect(
        statuses.filter((s) => s >= 500),
        `${path}: ${statuses}`,
      ).toEqual([])
      expect(await failures(u.id)).toBeUndefined()
    }
    expect(await sessionCount()).toBe(8)
  })

  it('recovery codes work once each, in any spelling, and say how many are left', async () => {
    const app = mfaApp()
    const u = await createUser(db(), { email: 'ann@example.com' })
    await giveTotp(db(), u.id)
    const [a = '', b = ''] = await giveRecoveryCodes(db(), u.id, 2)
    const shown = a
      .toLowerCase()
      .replace(/(.{4})(?=.)/g, '$1-')
      .replace('0', 'o')
    const c = await passwordStep(app, u.email)
    const res = await c.post(`${LOGIN}/recovery`, { code: shown })
    expect(res.status).toBe(200)
    expect(await json(res)).toMatchObject({ user: { id: u.id }, recovery_codes_left: 1 })
    expect(await audits('user.recovery_code_used')).toEqual([{ user_id: u.id, left: 1 }])
    const again = await passwordStep(app, u.email)
    await expectError(await again.post(`${LOGIN}/recovery`, { code: a }), 401, 'invalid_second_factor')
    const both = await Promise.all(
      [again, await passwordStep(app, u.email)].map((x) => x.post(`${LOGIN}/recovery`, { code: b })),
    )
    expect(both.map((r) => r.status).sort()).toEqual([200, 401])
    expect(await sessionCount()).toBe(2)
  })

  it("another user's recovery code is refused and stays usable", async () => {
    const app = mfaApp()
    const ann = await createUser(db(), { email: 'ann@example.com' })
    const bob = await createUser(db(), { email: 'bob@example.com' })
    await giveTotp(db(), ann.id)
    await giveTotp(db(), bob.id)
    const [code = ''] = await giveRecoveryCodes(db(), bob.id, 1)
    const a = await passwordStep(app, ann.email)
    await expectError(await a.post(`${LOGIN}/recovery`, { code }), 401, 'invalid_second_factor')
    const b = await passwordStep(app, bob.email)
    expect((await b.post(`${LOGIN}/recovery`, { code })).status).toBe(200)
  })

  it('a login takes five wrong codes, also when twenty arrive at once; then it starts again', async () => {
    const app = mfaApp()
    const u = await createUser(db(), { email: 'ann@example.com' })
    const secret = await giveTotp(db(), u.id)
    const c = await passwordStep(app, u.email)
    const wrong = wrongTotpCode(secret)
    const results = await Promise.all(
      Array.from({ length: 20 }, () => {
        const one = new Client(app)
        one.cookies.set(COOKIE, c.cookies.get(COOKIE) as string)
        return one.post(`${LOGIN}/totp`, { code: wrong })
      }),
    )
    const errors = await Promise.all(results.map(async (r) => (await json(r)).error))
    expect(errors.filter((e) => e === 'invalid_second_factor')).toHaveLength(5)
    expect(errors.filter((e) => e === 'challenge_expired')).toHaveLength(15)
    expect(await failures(u.id)).toEqual({ failures: 5, locked: false })
    expect(await challenges()).toEqual([])
    // the right code does not help this login any more, and the browser forgets it
    await expectError(await c.post(`${LOGIN}/totp`, { code: totpCode(secret) }), 400, 'challenge_expired')
    expect(c.cookies.has(COOKIE)).toBe(false)
    await loginWithTotp(app, u.email, secret)
  })

  it('ten wrong codes in a row lock all codes of the user, over several logins', async () => {
    const app = mfaApp()
    const u = await createUser(db(), { email: 'ann@example.com' })
    const secret = await giveTotp(db(), u.id)
    const key = await givePasskey(db(), u.id)
    const [recovery = ''] = await giveRecoveryCodes(db(), u.id, 1)
    const wrong = wrongTotpCode(secret)
    for (let login = 0; login < 2; login++) {
      const c = await passwordStep(app, u.email)
      for (let i = 0; i < 5; i++) {
        await expectError(await c.post(`${LOGIN}/totp`, { code: wrong }), 401, 'invalid_second_factor')
      }
    }
    expect(await failures(u.id)).toEqual({ failures: 10, locked: true })
    expect(await audits('user.second_factor_locked')).toEqual([
      { user_id: u.id, failures: 10, locked_until: expect.any(String) },
    ])
    const c = await passwordStep(app, u.email)
    for (const [path, code] of [
      ['totp', totpCode(secret)],
      ['recovery', recovery],
    ]) {
      const res = await c.post(`${LOGIN}/${path}`, { code })
      const wait = Number(res.headers.get('retry-after'))
      expect(wait).toBeGreaterThan(800)
      expect(wait).toBeLessThanOrEqual(900)
      const body = await expectError(res, 429, 'second_factor_locked')
      expect(body.details).toEqual({ retry_after_s: wait })
    }
    // nothing was counted, and a passkey still opens the door (and does not lift the lock)
    expect((await challenges()).map((x) => x.attempts)).toEqual([0])
    const response = key.get(await options(c, `${LOGIN}/passkey`))
    expect((await c.post(`${LOGIN}/passkey`, { response })).status).toBe(200)
    expect(await failures(u.id)).toEqual({ failures: 10, locked: true })

    // the next ten lock for twice as long
    await db().execute(
      sql`UPDATE second_factor_locks SET failures = 19, locked_until = now() - interval '1 second'`,
    )
    const next = await passwordStep(app, u.email)
    await next.post(`${LOGIN}/totp`, { code: wrong })
    const locked = await next.post(`${LOGIN}/totp`, { code: wrong })
    expect(Number(locked.headers.get('retry-after'))).toBeGreaterThan(1700)
    // a right code after the lock resets the count
    await db().execute(sql`UPDATE second_factor_locks SET locked_until = now() - interval '1 second'`)
    expect((await next.post(`${LOGIN}/totp`, { code: totpCode(secret) })).status).toBe(200)
    expect(await failures(u.id)).toBeUndefined()
  })

  it('a lock is audited also when the login ends between the count and the check of the code', async () => {
    const app = mfaApp()
    const u = await createUser(db(), { email: 'ann@example.com' })
    await giveTotp(db(), u.id)
    await db().execute(sql`INSERT INTO second_factor_locks (user_id, failures) VALUES (${u.id}, 9)`)
    const c = await passwordStep(app, u.email)
    // stands in for a parallel request that ends this login right after the tenth attempt was counted
    await db().execute(sql`
      CREATE FUNCTION test_end_login() RETURNS trigger LANGUAGE plpgsql AS
      'BEGIN DELETE FROM auth_challenges WHERE user_id = NEW.user_id; RETURN NULL; END'`)
    try {
      await db().execute(sql`
        CREATE TRIGGER test_end_login AFTER INSERT OR UPDATE ON second_factor_locks
        FOR EACH ROW EXECUTE FUNCTION test_end_login()`)
      const res = await c.post(`${LOGIN}/recovery`, { code: 'ZZZZ-ZZZZ-ZZZZ-ZZZZ' })
      await expectError(res, 400, 'challenge_expired')
    } finally {
      await db().execute(sql`DROP FUNCTION test_end_login() CASCADE`)
    }
    expect(await failures(u.id)).toEqual({ failures: 10, locked: true })
    expect(await audits('user.second_factor_locked')).toEqual([
      { user_id: u.id, failures: 10, locked_until: expect.any(String) },
    ])
    expect(await sessionCount()).toBe(0)
  })

  it('the longest lock is a day, however many codes were wrong', async () => {
    const app = mfaApp()
    const u = await createUser(db(), { email: 'ann@example.com' })
    const secret = await giveTotp(db(), u.id)
    await db().execute(sql`INSERT INTO second_factor_locks (user_id, failures) VALUES (${u.id}, 99999)`)
    const c = await passwordStep(app, u.email)
    await expectError(
      await c.post(`${LOGIN}/totp`, { code: wrongTotpCode(secret) }),
      401,
      'invalid_second_factor',
    )
    const wait = Number(
      (await c.post(`${LOGIN}/totp`, { code: totpCode(secret) })).headers.get('retry-after'),
    )
    expect(wait).toBeGreaterThan(86_000)
    expect(wait).toBeLessThanOrEqual(86_400)
  })

  it('a secret that does not open fails closed and is not counted', async () => {
    const u = await createUser(db(), { email: 'ann@example.com' })
    const secret = await giveTotp(db(), u.id)
    const [recovery = ''] = await giveRecoveryCodes(db(), u.id, 1)
    for (const app of [testApp().app, mfaApp({ SPOOR_SECRETS_KEY: '22'.repeat(32) })]) {
      const c = new Client(app)
      const res = await c.post(LOGIN, { email: u.email, password: DEFAULT_PASSWORD })
      expect(await json(res)).toMatchObject({ mfa_required: true, methods: ['recovery_code'] })
      await expectError(await c.post(`${LOGIN}/totp`, { code: totpCode(secret) }), 409, 'totp_unavailable')
      expect(await failures(u.id)).toBeUndefined()
      expect(await sessionCount()).toBe(0)
    }
    const c = await passwordStep(testApp().app, u.email)
    expect((await c.post(`${LOGIN}/recovery`, { code: recovery })).status).toBe(200)
  })

  it("a sealed secret copied from another user's row does not open", async () => {
    const app = mfaApp()
    const ann = await createUser(db(), { email: 'ann@example.com' })
    const eve = await createUser(db(), { email: 'eve@example.com' })
    await giveTotp(db(), ann.id)
    const own = await giveTotp(db(), eve.id)
    const [row] = await db().select().from(userTotp).where(eq(userTotp.userId, eve.id))
    await db().update(userTotp).set({ secretEnc: row?.secretEnc }).where(eq(userTotp.userId, ann.id))
    const c = await passwordStep(app, ann.email)
    await expectError(await c.post(`${LOGIN}/totp`, { code: totpCode(own) }), 409, 'totp_unavailable')
  })

  it('the login is over when the account changed after the password: disabled, new password, expired', async () => {
    const app = mfaApp()
    const changes: [string, (id: string) => Promise<unknown>][] = [
      ['disabled', (id) => db().update(users).set({ disabledAt: sql`now()` }).where(eq(users.id, id))],
      ['password', (id) => db().update(users).set({ passwordChangedAt: sql`now()` }).where(eq(users.id, id))],
      [
        'expired',
        () =>
          db().execute(
            sql`UPDATE auth_challenges SET created_at = created_at - interval '301 seconds', expires_at = expires_at - interval '301 seconds'`,
          ),
      ],
    ]
    for (const [what, change] of changes) {
      const u = await createUser(db(), { email: `${what}@example.com` })
      const secret = await giveTotp(db(), u.id)
      await givePasskey(db(), u.id)
      const c = await passwordStep(app, u.email)
      const cookie = c.cookies.get(COOKIE) as string
      await change(u.id)
      for (const [path, body] of [
        ['/totp', { code: totpCode(secret) }],
        ['/recovery', { code: '0123456789ABCDE0' }],
        ['/passkey/options', undefined],
      ] as const) {
        c.cookies.set(COOKIE, cookie)
        await expectError(await c.post(`${LOGIN}${path}`, body), 400, 'challenge_expired')
        expect(c.cookies.has(COOKIE), what).toBe(false)
      }
      expect(await failures(u.id)).toBeUndefined()
    }
    expect(await sessionCount()).toBe(0)
  })

  it('without a login, or with a made-up cookie, there is no second step', async () => {
    const app = mfaApp()
    for (const value of [undefined, 'x', 'A'.repeat(43)]) {
      const c = new Client(app)
      if (value) c.cookies.set(COOKIE, value)
      for (const [path, code] of [
        ['totp', '123456'],
        ['recovery', '0123456789ABCDEF'],
      ]) {
        await expectError(await c.post(`${LOGIN}/${path}`, { code }), 400, 'challenge_expired')
      }
    }
  })
})

describe('step two with a passkey', () => {
  async function setup() {
    const app = mfaApp()
    const u = await createUser(db(), { email: 'ann@example.com' })
    const key = await givePasskey(db(), u.id)
    return { app, u, key, c: await passwordStep(app, u.email) }
  }

  it('asks for the own passkeys with user verification; an answer opens the session', async () => {
    const { u, key, c } = await setup()
    await givePasskey(db(), u.id, { rpId: 'old.example.com' })
    const o = await options(c, `${LOGIN}/passkey`)
    expect(o).toMatchObject({
      rpId: 'localhost',
      userVerification: 'required',
      allowCredentials: [{ id: key.credentialId, type: 'public-key' }],
    })
    // an authenticator may leave the user handle out when it was told which credential to use
    const res = await c.post(`${LOGIN}/passkey`, { response: key.get(o, { userHandle: null }) })
    expect(res.status, await res.clone().text()).toBe(200)
    expect([...c.cookies.keys()]).toEqual([SID])
    const [row] = await db().select().from(userPasskeys).where(eq(userPasskeys.id, key.rowId))
    expect(row).toMatchObject({ counter: key.counter, lastUsedAt: expect.any(Date) })
    expect(await challenges()).toEqual([])
  })

  it('each set of options is good for one answer, and five failed answers end the login', async () => {
    const { key, c, u } = await setup()
    const o = await options(c, `${LOGIN}/passkey`)
    const bad = () => key.get(o, { userVerified: false })
    await expectError(await c.post(`${LOGIN}/passkey`, { response: bad() }), 401, 'invalid_second_factor')
    // the challenge is used up, so even a good answer needs new options; the login itself goes on
    const cookie = c.cookies.get(COOKIE) as string
    await expectError(await c.post(`${LOGIN}/passkey`, { response: key.get(o) }), 400, 'challenge_expired')
    c.cookies.set(COOKIE, cookie)
    for (let i = 2; i <= 5; i++) {
      const next = await options(c, `${LOGIN}/passkey`)
      const res = await c.post(`${LOGIN}/passkey`, { response: key.get(next, { wrongKey: true }) })
      await expectError(res, 401, 'invalid_second_factor')
    }
    await expectError(await c.post(`${LOGIN}/passkey/options`), 400, 'challenge_expired')
    expect(await failures(u.id)).toBeUndefined()
    expect(await sessionCount()).toBe(0)
  })

  it("refuses a passkey of another user, even with that user's own challenge", async () => {
    const { app, c } = await setup()
    const eve = await createUser(db(), { email: 'eve@example.com' })
    const hers = await givePasskey(db(), eve.id)
    const response = hers.get(await options(c, `${LOGIN}/passkey`), { userHandle: null })
    await expectError(await c.post(`${LOGIN}/passkey`, { response }), 401, 'invalid_second_factor')
    expect((await passwordStep(app, eve.email)).cookies.has(COOKIE)).toBe(true)
  })

  it('says when there is no usable passkey', async () => {
    const app = mfaApp()
    const u = await createUser(db(), { email: 'ann@example.com' })
    await giveTotp(db(), u.id)
    await givePasskey(db(), u.id, { rpId: 'old.example.com' })
    const c = await passwordStep(app, u.email)
    await expectError(await c.post(`${LOGIN}/passkey/options`), 409, 'passkeys_unavailable')
    expect(c.cookies.has(COOKIE)).toBe(true)
  })
})

describe('login without a password', () => {
  it.each(['ES256', 'EdDSA', 'RS256'] as const)('signs in with a genuine %s passkey', async (algorithm) => {
    const app = mfaApp()
    const u = await createUser(db(), { email: 'ann@example.com' })
    const key = await givePasskey(db(), u.id, { algorithm })
    const c = new Client(app)
    const o = await options(c, PASSKEY)
    expect(o.allowCredentials ?? []).toEqual([])
    const res = await c.post(PASSKEY, { response: key.get(o) })
    expect(res.status, await res.clone().text()).toBe(200)
    expect(await json(res)).toMatchObject({ user: { id: u.id } })
    expect([...c.cookies.keys()]).toEqual([SID])
  })

  it('refuses every answer that is not genuine with the same error, and forgets the challenge', async () => {
    const app = mfaApp()
    const u = await createUser(db(), { email: 'ann@example.com' })
    const other = await createUser(db(), { email: 'bob@example.com' })
    const key = await givePasskey(db(), u.id, { counter: 50 })
    const theirs = await givePasskey(db(), other.id)
    const cases: Record<string, Overrides> = {
      'no user verification': { userVerified: false },
      'no user presence': { userPresent: false },
      'wrong origin': { origin: 'https://evil.example' },
      'wrong port': { origin: 'http://localhost:3001' },
      'wrong rpID': { rpId: 'evil.example' },
      'another challenge': { challenge: Buffer.alloc(32, 7).toString('base64url') },
      'another ceremony': { type: 'webauthn.create' },
      'another key': { wrongKey: true },
      'the same counter': { counter: 50 },
      'a lower counter': { counter: 3 },
      'no user handle': { userHandle: null },
      "another user's handle": { userHandle: theirs.userHandle },
      'a foreign credential id': { id: theirs.credentialId },
      'an unknown credential id': { id: 'dW5rbm93bg' },
    }
    const bodies = new Set<string>()
    for (const [name, overrides] of Object.entries(cases)) {
      const c = new Client(app)
      const response = key.get(await options(c, PASSKEY), overrides)
      const res = await c.post(PASSKEY, { response })
      expect(res.status, name).toBe(401)
      const { error, message, hint } = await json(res)
      bodies.add(JSON.stringify({ error, message, hint }))
      expect(error, name).toBe('invalid_passkey')
      expect(c.cookies.size, name).toBe(0)
    }
    expect(bodies.size).toBe(1)
    expect(await challenges()).toEqual([])
    expect(await sessionCount()).toBe(0)
    const c = new Client(app)
    expect((await c.post(PASSKEY, { response: key.get(await options(c, PASSKEY)) })).status).toBe(200)
  })

  it('an answer works once, also when it is sent twice at the same moment', async () => {
    const app = mfaApp()
    const u = await createUser(db(), { email: 'ann@example.com' })
    const key = await givePasskey(db(), u.id)
    const c = new Client(app)
    const response = key.get(await options(c, PASSKEY))
    const twin = new Client(app)
    twin.cookies.set(COOKIE, c.cookies.get(COOKIE) as string)
    const results = await Promise.all([c, twin].map((x) => x.post(PASSKEY, { response })))
    expect(results.map((r) => r.status).sort()).toEqual([200, 400])
    expect(await sessionCount()).toBe(1)
  })

  it('a synced passkey that never counts works again and again', async () => {
    const app = mfaApp()
    const u = await createUser(db(), { email: 'ann@example.com' })
    const key = await givePasskey(db(), u.id, { counter: 0 })
    for (let i = 0; i < 2; i++) {
      const c = new Client(app)
      expect((await c.post(PASSKEY, { response: key.get(await options(c, PASSKEY)) })).status).toBe(200)
    }
  })

  it('a disabled user is refused like an unknown passkey', async () => {
    const app = mfaApp()
    const u = await createUser(db(), { email: 'ann@example.com', disabled: true })
    const key = await givePasskey(db(), u.id)
    const c = new Client(app)
    const response = key.get(await options(c, PASSKEY))
    await expectError(await c.post(PASSKEY, { response }), 401, 'invalid_passkey')
    expect(await sessionCount()).toBe(0)
  })

  it('is refused where passkeys cannot work, and /instance says so', async () => {
    for (const [origin, works] of [
      ['http://localhost:3000', true],
      ['https://spoor.example.com', true],
      ['http://192.168.1.5:3000', false],
      ['http://spoor.lan', false],
    ] as const) {
      const c = new Client(mfaApp({ SPOOR_PUBLIC_URL: origin }), origin)
      expect(await json(await c.get('/api/v1/instance')), origin).toMatchObject({ passkeys: works })
      const res = await c.post(`${PASSKEY}/options`)
      if (works) expect(res.status).toBe(200)
      else await expectError(res, 409, 'passkeys_unavailable')
    }
  })

  it('caps the body at 64 KB', async () => {
    const app = mfaApp()
    for (const path of [PASSKEY, `${PASSKEY}/options`]) {
      const res = await new Client(app).post(path, { x: 'a'.repeat(70_000) })
      await expectError(res, 413, 'payload_too_large')
      expect(res.headers.get('cache-control')).toBe('no-store')
    }
  })
})

describe('a challenge belongs to its flow', () => {
  it('is unknown to the other flows and to another session', async () => {
    const app = mfaApp()
    const u = await createUser(db(), { email: 'ann@example.com' })
    const secret = await giveTotp(db(), u.id)
    const key = await givePasskey(db(), u.id)

    // a login without a password cannot finish a second step, nor the other way round
    const anon = new Client(app)
    const o = await options(anon, PASSKEY)
    const cookie = anon.cookies.get(COOKIE) as string
    await expectError(await anon.post(`${LOGIN}/totp`, { code: totpCode(secret) }), 400, 'challenge_expired')
    anon.cookies.set(COOKIE, cookie)
    await expectError(await anon.post(`${LOGIN}/passkey`, { response: key.get(o) }), 400, 'challenge_expired')
    const half = await passwordStep(app, u.email)
    const second = await options(half, `${LOGIN}/passkey`)
    await expectError(await half.post(PASSKEY, { response: key.get(second) }), 400, 'challenge_expired')

    // one made for a re-authentication works neither for a login nor in another session of the same user
    const a = await loginWithTotp(app, u.email, secret)
    await forgetTotpStep(db(), u.id)
    const b = await loginWithTotp(app, u.email, secret)
    const REAUTH = '/api/v1/me/two-factor/reauth'
    const r = await options(a, `${REAUTH}/passkey`)
    const reauthCookie = a.cookies.get(COOKIE) as string
    const thief = new Client(app)
    thief.cookies.set(COOKIE, reauthCookie)
    await expectError(await thief.post(PASSKEY, { response: key.get(r) }), 400, 'challenge_expired')
    const body = () => ({
      password: DEFAULT_PASSWORD,
      second_factor: { method: 'passkey', response: key.get(r) },
    })
    b.cookies.set(COOKIE, reauthCookie)
    await expectError(await b.post(REAUTH, body()), 400, 'challenge_expired')
    expect((await a.post(REAUTH, body())).status).toBe(200)
    expect(await sessionCount()).toBe(2)
  })
})
