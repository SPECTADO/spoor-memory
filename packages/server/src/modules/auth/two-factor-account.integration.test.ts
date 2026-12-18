// Re-authentication and the changes of the own 2FA (docs/design/two-factor.md section 5).
import type {
  FactorAddedResponse,
  PasskeyAddedResponse,
  PasskeyCreationOptionsJson,
  PasskeyRequestOptionsJson,
  TotpSetupResponse,
  TwoFactorStatusJson,
} from '@spoor/shared'
import { eq, sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { testDb } from '../../../test/db.js'
import { createAdmin, createUser, DEFAULT_PASSWORD } from '../../../test/factories.js'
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
import { type Overrides, SoftAuthenticator } from '../../../test/webauthn.js'
import {
  auditLog,
  instanceSettings,
  sessions,
  userPasskeys,
  userRecoveryCodes,
  userTotp,
} from '../../db/schema.js'

const db = () => testDb()
const BASE = '/api/v1/me/two-factor'
const COOKIE = 'spoor_challenge'

const mfaApp = (env: Record<string, string> = {}) =>
  testApp({ env: { SPOOR_SECRETS_KEY: SECRETS_KEY, ...env } }).app

async function expectError(res: Response, status: number, error: string) {
  const body = await json(res)
  expect({ status: res.status, error: body.error }, JSON.stringify(body)).toEqual({ status, error })
  return body
}

const status = async (c: Client) => json<TwoFactorStatusJson>(await c.get(BASE))
const grant = (userId: string) =>
  db().update(sessions).set({ reauthAt: sql`now()` }).where(eq(sessions.userId, userId))
const lastAudit = async (action: string) =>
  (await db().select().from(auditLog).where(eq(auditLog.action, action))).map((a) => a.data).at(-1)
const codesLeft = async (userId: string) =>
  (await db().select().from(userRecoveryCodes).where(eq(userRecoveryCodes.userId, userId))).filter(
    (r) => r.usedAt === null,
  ).length
const setPolicy = (policy: string) =>
  db().insert(instanceSettings).values({ key: 'two_factor', value: { policy } })

/** A logged-in user without 2FA whose session has just re-authenticated. */
async function ready(app = mfaApp(), email = 'ann@example.com') {
  const u = await createUser(db(), { email })
  const c = await loginAs(app, email, DEFAULT_PASSWORD)
  await grant(u.id)
  return { app, u, c }
}

async function enrolTotp(c: Client): Promise<{ secret: string; body: FactorAddedResponse }> {
  const setup = await json<TotpSetupResponse>(await c.post(`${BASE}/totp/setup`))
  const res = await c.post(`${BASE}/totp/confirm`, { code: totpCode(setup.secret) })
  expect(res.status, await res.clone().text()).toBe(200)
  return { secret: setup.secret, body: await json<FactorAddedResponse>(res) }
}

async function creation(c: Client): Promise<PasskeyCreationOptionsJson> {
  const res = await c.post(`${BASE}/passkeys/options`)
  expect(res.status, await res.clone().text()).toBe(200)
  return (await json<{ options: PasskeyCreationOptionsJson }>(res)).options
}

async function addPasskey(c: Client, key = new SoftAuthenticator(), o: Overrides = {}, name = 'Laptop') {
  return c.post(`${BASE}/passkeys`, { name, response: key.create(await creation(c), o) })
}

describe('re-authentication', () => {
  it('needs the password only while 2FA is off, lasts ten minutes and belongs to one session', async () => {
    const app = mfaApp()
    const u = await createUser(db(), { email: 'ann@example.com' })
    const c = await loginAs(app, u.email, DEFAULT_PASSWORD)
    const other = await loginAs(app, u.email, DEFAULT_PASSWORD)
    expect((await status(c)).reauth_until).toBeNull()
    await expectError(
      await c.post(`${BASE}/reauth`, { password: 'wrong password!' }),
      401,
      'invalid_credentials',
    )
    await expectError(await c.post(`${BASE}/totp/setup`), 403, 'reauth_required')
    const extra = await c.post(`${BASE}/reauth`, {
      password: DEFAULT_PASSWORD,
      second_factor: { method: 'totp', code: '123456' },
    })
    expect((await expectError(extra, 400, 'invalid_input')).details).toMatchObject({
      issues: [{ path: 'second_factor' }],
    })
    const res = await c.post(`${BASE}/reauth`, { password: DEFAULT_PASSWORD })
    expect(res.status).toBe(200)
    const { reauth_until } = await json<{ reauth_until: string }>(res)
    const left = Date.parse(reauth_until) - Date.now()
    expect(left).toBeGreaterThan(590_000)
    expect(left).toBeLessThan(610_000)
    expect((await status(c)).reauth_until).toBe(reauth_until)
    await expectError(await other.post(`${BASE}/totp/setup`), 403, 'reauth_required')
    expect((await c.post(`${BASE}/totp/setup`)).status).toBe(200)
    await db().update(sessions).set({ reauthAt: sql`now() - interval '601 seconds'` })
    await expectError(await c.post(`${BASE}/totp/setup`), 403, 'reauth_required')
    expect((await status(c)).reauth_until).toBeNull()
  })

  it('needs a second factor when 2FA is on; a wrong password spends neither code nor challenge', async () => {
    const app = mfaApp()
    const u = await createUser(db(), { email: 'ann@example.com' })
    const secret = await giveTotp(db(), u.id)
    const key = await givePasskey(db(), u.id)
    const [recovery = ''] = await giveRecoveryCodes(db(), u.id, 2)
    const c = await loginWithTotp(app, u.email, secret)
    await forgetTotpStep(db(), u.id)
    const reauth = (second_factor?: unknown, password = DEFAULT_PASSWORD) =>
      c.post(`${BASE}/reauth`, { password, second_factor })

    const missing = await expectError(await reauth(), 400, 'invalid_input')
    expect(missing.details).toMatchObject({ issues: [{ path: 'second_factor' }] })

    const code = totpCode(secret)
    await expectError(await reauth({ method: 'totp', code }, 'wrong password!'), 401, 'invalid_credentials')
    await expectError(
      await reauth({ method: 'totp', code: wrongTotpCode(secret) }),
      401,
      'invalid_second_factor',
    )
    expect((await reauth({ method: 'totp', code })).status).toBe(200)
    await expectError(await reauth({ method: 'totp', code }), 401, 'invalid_second_factor')

    await expectError(
      await reauth({ method: 'recovery_code', code: recovery }, 'wrong password!'),
      401,
      'invalid_credentials',
    )
    expect(await codesLeft(u.id)).toBe(2)
    expect((await reauth({ method: 'recovery_code', code: recovery })).status).toBe(200)
    expect(await lastAudit('user.recovery_code_used')).toEqual({ user_id: u.id, left: 1 })

    const optionsRes = await c.post(`${BASE}/reauth/passkey/options`)
    const { options } = await json<{ options: PasskeyRequestOptionsJson }>(optionsRes)
    const response = key.get(options)
    await expectError(
      await reauth({ method: 'passkey', response }, 'wrong password!'),
      401,
      'invalid_credentials',
    )
    expect((await reauth({ method: 'passkey', response })).status).toBe(200)
    expect(c.cookies.has(COOKIE)).toBe(false)
    await expectError(await reauth({ method: 'passkey', response }), 400, 'challenge_expired')
  })

  it('shares the count of wrong codes with the login', async () => {
    const app = mfaApp()
    const u = await createUser(db(), { email: 'ann@example.com' })
    const secret = await giveTotp(db(), u.id)
    const c = await loginWithTotp(app, u.email, secret)
    const wrong = {
      password: DEFAULT_PASSWORD,
      second_factor: { method: 'totp', code: wrongTotpCode(secret) },
    }
    for (let i = 0; i < 10; i++) {
      await expectError(await c.post(`${BASE}/reauth`, wrong), 401, 'invalid_second_factor')
    }
    const res = await c.post(`${BASE}/reauth`, wrong)
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0)
    await expectError(res, 429, 'second_factor_locked')
    expect(await lastAudit('user.second_factor_locked')).toMatchObject({ user_id: u.id, failures: 10 })
    const login = await passwordStep(app, u.email)
    await expectError(
      await login.post('/api/v1/auth/login/totp', { code: totpCode(secret, 1) }),
      429,
      'second_factor_locked',
    )
  })

  it('a password change, even to the same password, does not start the count again', async () => {
    const app = mfaApp()
    const u = await createUser(db(), { email: 'ann@example.com' })
    const secret = await giveTotp(db(), u.id)
    const c = await loginWithTotp(app, u.email, secret)
    const guess = () =>
      c.post(`${BASE}/reauth`, {
        password: DEFAULT_PASSWORD,
        second_factor: { method: 'totp', code: wrongTotpCode(secret) },
      })
    for (let i = 0; i < 9; i++) await expectError(await guess(), 401, 'invalid_second_factor')
    const same = { current_password: DEFAULT_PASSWORD, new_password: DEFAULT_PASSWORD }
    expect((await c.post('/api/v1/me/password', same)).status).toBe(204)
    await expectError(await guess(), 401, 'invalid_second_factor')
    await expectError(await guess(), 429, 'second_factor_locked')
    expect(await lastAudit('user.second_factor_locked')).toMatchObject({ user_id: u.id, failures: 10 })
  })

  it('refuses a TOTP code when the secret does not open', async () => {
    const u = await createUser(db(), { email: 'ann@example.com' })
    const secret = await giveTotp(db(), u.id)
    const [, recovery = ''] = await giveRecoveryCodes(db(), u.id, 2)
    const app = testApp().app
    const c = await passwordStep(app, u.email)
    expect((await c.post('/api/v1/auth/login/recovery', { code: recovery })).status).toBe(200)
    expect(await status(c)).toMatchObject({ enabled: true, totp: { available: false, state: 'unreadable' } })
    const body = { password: DEFAULT_PASSWORD, second_factor: { method: 'totp', code: totpCode(secret) } }
    await expectError(await c.post(`${BASE}/reauth`, body), 409, 'totp_unavailable')
  })
})

describe('TOTP', () => {
  it('setup and confirm: 2FA on, ten recovery codes once, other sessions end, the code is spent', async () => {
    const { app, u, c } = await ready()
    const other = await loginAs(app, u.email, DEFAULT_PASSWORD)
    const setupRes = await c.post(`${BASE}/totp/setup`)
    expect(setupRes.headers.get('cache-control')).toBe('no-store')
    const setup = await json<TotpSetupResponse>(setupRes)
    expect(setup.secret).toMatch(/^[A-Z2-7]{32}$/)
    expect(setup.otpauth_uri).toContain(`secret=${setup.secret}`)
    // nothing is on yet, and the secret is nowhere in the clear
    expect(await status(c)).toMatchObject({ enabled: false, totp: { state: 'off', confirmed_at: null } })
    const [pending] = await db().select().from(userTotp)
    expect(pending?.pendingSecretEnc).toMatch(/^v1\./)
    expect(JSON.stringify(pending)).not.toContain(setup.secret)
    await expectError(
      await c.post(`${BASE}/totp/confirm`, { code: wrongTotpCode(setup.secret) }),
      401,
      'invalid_second_factor',
    )
    const code = totpCode(setup.secret)
    const res = await c.post(`${BASE}/totp/confirm`, { code })
    const body = await json<FactorAddedResponse>(res)
    expect(body.two_factor).toMatchObject({
      enabled: true,
      required: false,
      totp: { available: true, state: 'on', confirmed_at: expect.any(String) },
      recovery_codes: { left: 10, total: 10 },
    })
    expect(new Set(body.recovery_codes).size).toBe(10)
    for (const r of body.recovery_codes ?? [])
      expect(r).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){3}[0-9A-HJKMNP-TV-Z]{4}$/)
    expect(await lastAudit('user.totp_enable')).toEqual({
      user_id: u.id,
      replaced: false,
      first_factor: true,
    })
    expect(JSON.stringify(await db().select().from(auditLog))).not.toContain(setup.secret)
    expect((await other.get('/api/v1/me')).status).toBe(401)
    expect((await c.get('/api/v1/me')).status).toBe(200)
    // the confirming code does not open a login as well; a recovery code as it was shown does
    const login = await passwordStep(app, u.email)
    await expectError(await login.post('/api/v1/auth/login/totp', { code }), 401, 'invalid_second_factor')
    const recovery = body.recovery_codes?.[0]
    expect((await login.post('/api/v1/auth/login/recovery', { code: recovery })).status).toBe(200)
  })

  it('a replacement changes nothing until it is confirmed, and gives no new recovery codes', async () => {
    const { app, u, c } = await ready()
    const { secret } = await enrolTotp(c)
    const next = await json<TotpSetupResponse>(await c.post(`${BASE}/totp/setup`))
    await forgetTotpStep(db(), u.id)
    await loginWithTotp(app, u.email, secret)
    const res = await c.post(`${BASE}/totp/confirm`, { code: totpCode(next.secret) })
    expect((await json<FactorAddedResponse>(res)).recovery_codes).toBeNull()
    expect(await lastAudit('user.totp_enable')).toEqual({
      user_id: u.id,
      replaced: true,
      first_factor: false,
    })
    await forgetTotpStep(db(), u.id)
    const login = await passwordStep(app, u.email)
    await expectError(
      await login.post('/api/v1/auth/login/totp', { code: totpCode(secret) }),
      401,
      'invalid_second_factor',
    )
    expect((await login.post('/api/v1/auth/login/totp', { code: totpCode(next.secret) })).status).toBe(200)
  })

  it('there is nothing to confirm without a setup, after ten minutes or after a second setup', async () => {
    const { c } = await ready()
    await expectError(await c.post(`${BASE}/totp/confirm`, { code: '123456' }), 400, 'challenge_expired')
    const first = await json<TotpSetupResponse>(await c.post(`${BASE}/totp/setup`))
    const second = await json<TotpSetupResponse>(await c.post(`${BASE}/totp/setup`))
    expect(second.secret).not.toBe(first.secret)
    await expectError(
      await c.post(`${BASE}/totp/confirm`, { code: totpCode(first.secret) }),
      401,
      'invalid_second_factor',
    )
    await db().update(userTotp).set({ pendingExpiresAt: sql`now() - interval '1 second'` })
    await expectError(
      await c.post(`${BASE}/totp/confirm`, { code: totpCode(second.secret) }),
      400,
      'challenge_expired',
    )
  })

  it('needs SPOOR_SECRETS_KEY', async () => {
    const { c } = await ready(testApp().app)
    await expectError(await c.post(`${BASE}/totp/setup`), 409, 'secrets_key_missing')
    expect(await status(c)).toMatchObject({ totp: { available: false, state: 'off' } })
    expect(await db().select().from(userTotp)).toEqual([])
  })

  it('removal: not found without one; the last factor takes the recovery codes along', async () => {
    const { app, u, c } = await ready()
    await expectError(await c.delete(`${BASE}/totp`), 404, 'not_found')
    await enrolTotp(c)
    const res = await c.delete(`${BASE}/totp`)
    expect((await json<FactorAddedResponse>(res)).two_factor).toMatchObject({
      enabled: false,
      recovery_codes: { left: 0, total: 0 },
    })
    expect(await lastAudit('user.totp_disable')).toEqual({ user_id: u.id, two_factor: false })
    await loginAs(app, u.email, DEFAULT_PASSWORD)
  })
})

describe('passkeys', () => {
  it.each(['ES256', 'EdDSA', 'RS256'] as const)(
    'registers a genuine %s key and signs in with it',
    async (alg) => {
      const { app, u, c } = await ready()
      const key = new SoftAuthenticator(alg)
      const o = await creation(c)
      expect(o).toMatchObject({
        rp: { id: 'localhost', name: 'Spoor' },
        attestation: 'none',
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      })
      expect(o.pubKeyCredParams.map((p) => p.alg)).toEqual([-8, -7, -257])
      expect(Buffer.from(o.user.id, 'base64url').toString('hex')).toBe(u.id.replaceAll('-', ''))
      const res = await c.post(`${BASE}/passkeys`, { name: 'Laptop', response: key.create(o) })
      expect(res.status, await res.clone().text()).toBe(201)
      const body = await json<PasskeyAddedResponse>(res)
      expect(body.passkey).toMatchObject({
        name: 'Laptop',
        last_used_at: null,
        backed_up: false,
        usable: true,
      })
      expect(body.recovery_codes).toHaveLength(10)
      expect(body.two_factor.passkeys.items).toEqual([body.passkey])
      expect(await lastAudit('user.passkey_add')).toEqual({
        user_id: u.id,
        passkey_id: body.passkey.id,
        name: 'Laptop',
        first_factor: true,
      })
      const login = await passwordStep(app, u.email)
      const { options } = await json<{ options: PasskeyRequestOptionsJson }>(
        await login.post('/api/v1/auth/login/passkey/options'),
      )
      const answer = await login.post('/api/v1/auth/login/passkey', { response: key.get(options) })
      expect(answer.status, await answer.clone().text()).toBe(200)
    },
  )

  it('refuses an answer that is not genuine and uses its challenge up', async () => {
    const { c } = await ready()
    const cases: Record<string, Overrides> = {
      'no user verification': { userVerified: false },
      'no user presence': { userPresent: false },
      'wrong origin': { origin: 'https://evil.example' },
      'wrong rpID': { rpId: 'evil.example' },
      'another challenge': { challenge: Buffer.alloc(32, 7).toString('base64url') },
      'another ceremony': { type: 'webauthn.get' },
      'another credential id': { id: 'dW5rbm93bg' },
    }
    for (const [name, o] of Object.entries(cases)) {
      const res = await addPasskey(c, new SoftAuthenticator(), o)
      const body = await json(res)
      expect([res.status, body.error], name).toEqual([400, 'invalid_input'])
      expect(body.details, name).toMatchObject({ issues: [{ path: 'response' }] })
      expect(c.cookies.has(COOKIE), name).toBe(false)
    }
    expect(await db().select().from(userPasskeys)).toEqual([])
  })

  it('a challenge registers one passkey, in the session it was made for', async () => {
    const { app, u, c } = await ready()
    const other = await loginAs(app, u.email, DEFAULT_PASSWORD)
    await grant(u.id)
    const o = await creation(c)
    const cookie = c.cookies.get(COOKIE) as string
    other.cookies.set(COOKIE, cookie)
    const body = () => ({ name: 'Key', response: new SoftAuthenticator().create(o) })
    await expectError(await other.post(`${BASE}/passkeys`, body()), 400, 'challenge_expired')
    expect((await c.post(`${BASE}/passkeys`, body())).status).toBe(201)
    c.cookies.set(COOKIE, cookie)
    await expectError(await c.post(`${BASE}/passkeys`, body()), 400, 'challenge_expired')
  })

  it('a missing re-authentication does not use the challenge up', async () => {
    const { u, c } = await ready()
    const response = new SoftAuthenticator().create(await creation(c))
    await db().update(sessions).set({ reauthAt: null })
    await expectError(await c.post(`${BASE}/passkeys`, { name: 'Key', response }), 403, 'reauth_required')
    await grant(u.id)
    expect((await c.post(`${BASE}/passkeys`, { name: 'Key', response })).status).toBe(201)
  })

  it('the same credential cannot be registered twice, by anybody', async () => {
    const { app, c } = await ready()
    const key = new SoftAuthenticator()
    expect((await addPasskey(c, key)).status).toBe(201)
    expect((await creation(c)).excludeCredentials?.map((x) => x.id)).toEqual([key.credentialId])
    await expectError(await addPasskey(c, key), 409, 'already_exists')
    const bob = await ready(app, 'bob@example.com')
    await expectError(await addPasskey(bob.c, key), 409, 'already_exists')
    expect(await db().select().from(userPasskeys)).toHaveLength(1)
    expect(await codesLeft(bob.u.id)).toBe(0)
  })

  it('at most 20, also when the last place is asked for twice at once', async () => {
    const { u, c } = await ready()
    for (let i = 0; i < 19; i++) await givePasskey(db(), u.id)
    const answers = []
    for (let i = 0; i < 2; i++) {
      const response = new SoftAuthenticator().create(await creation(c))
      answers.push({ response, cookie: c.cookies.get(COOKIE) as string })
      c.cookies.delete(COOKIE)
    }
    const results = await Promise.all(
      answers.map(({ response, cookie }) =>
        c.post(
          `${BASE}/passkeys`,
          { name: 'Last', response },
          {
            headers: { cookie: `spoor_sid=${c.cookies.get('spoor_sid')}; ${COOKIE}=${cookie}` },
          },
        ),
      ),
    )
    const codes = await Promise.all(results.map(async (r) => (await json(r)).error ?? 'added'))
    expect(codes).toContain('added')
    // the loser finds the limit, or its challenge gone with the change of the winner
    expect(['passkey_limit', 'challenge_expired']).toContain(codes.find((x) => x !== 'added'))
    expect(await db().select().from(userPasskeys)).toHaveLength(20)
    await expectError(await c.post(`${BASE}/passkeys/options`), 409, 'passkey_limit')
  })

  it('removal: only the own ones; recovery codes stay while another factor is left', async () => {
    const { app, u, c } = await ready()
    const { secret } = await enrolTotp(c)
    const mine = await givePasskey(db(), u.id, { name: 'Phone' })
    const bob = await createUser(db(), { email: 'bob@example.com' })
    const his = await givePasskey(db(), bob.id)
    await expectError(await c.delete(`${BASE}/passkeys/${his.rowId}`), 404, 'not_found')
    await expectError(await c.delete(`${BASE}/passkeys/nonsense`), 404, 'not_found')
    const res = await c.delete(`${BASE}/passkeys/${mine.rowId}`)
    expect((await json<FactorAddedResponse>(res)).two_factor).toMatchObject({
      enabled: true,
      recovery_codes: { left: 10 },
    })
    expect(await lastAudit('user.passkey_remove')).toEqual({
      user_id: u.id,
      passkey_id: mine.rowId,
      name: 'Phone',
      two_factor: true,
    })
    expect(await db().select().from(userPasskeys)).toHaveLength(1)
    await forgetTotpStep(db(), u.id)
    await loginWithTotp(app, u.email, secret)
  })

  it('cannot be added where they cannot work', async () => {
    const origin = 'http://192.168.1.5:3000'
    const app = mfaApp({ SPOOR_PUBLIC_URL: origin })
    const u = await createUser(db(), { email: 'ann@example.com' })
    const key = await givePasskey(db(), u.id)
    const [code = ''] = await giveRecoveryCodes(db(), u.id)
    const c = new Client(app, origin)
    const login = await json(
      await c.post('/api/v1/auth/login', { email: u.email, password: DEFAULT_PASSWORD }),
    )
    expect(login.methods).toEqual(['recovery_code'])
    expect((await c.post('/api/v1/auth/login/recovery', { code })).status).toBe(200)
    await grant(u.id)
    await expectError(await c.post(`${BASE}/passkeys/options`), 409, 'passkeys_unavailable')
    await expectError(await c.post(`${BASE}/reauth/passkey/options`), 409, 'passkeys_unavailable')
    expect(await status(c)).toMatchObject({
      enabled: true,
      passkeys: { available: false, items: [{ id: key.rowId, usable: false }] },
    })
  })
})

describe('recovery codes', () => {
  it('new codes replace all old ones; without 2FA there are none', async () => {
    const { u, c } = await ready()
    await expectError(await c.post(`${BASE}/recovery-codes`), 409, 'two_factor_off')
    const { body } = await enrolTotp(c)
    const res = await json<FactorAddedResponse>(await c.post(`${BASE}/recovery-codes`))
    expect(res.recovery_codes).toHaveLength(10)
    expect(res.recovery_codes).not.toContain(body.recovery_codes?.[0])
    expect(await codesLeft(u.id)).toBe(10)
    expect(await lastAudit('user.recovery_codes')).toEqual({ user_id: u.id })
  })
})

describe('every change', () => {
  it('ends open logins; so does a password change, which leaves the lock of the codes alone', async () => {
    const { app, u, c } = await ready()
    const { secret } = await enrolTotp(c)
    await forgetTotpStep(db(), u.id)
    const open = await passwordStep(app, u.email)
    expect((await c.post(`${BASE}/recovery-codes`)).status).toBe(200)
    await expectError(
      await open.post('/api/v1/auth/login/totp', { code: totpCode(secret) }),
      400,
      'challenge_expired',
    )
    const again = await passwordStep(app, u.email)
    await db().execute(
      sql`INSERT INTO second_factor_locks (user_id, failures, locked_until) VALUES (${u.id}, 10, now() + interval '1 hour')`,
    )
    const change = await c.post('/api/v1/me/password', {
      current_password: DEFAULT_PASSWORD,
      new_password: 'a completely new password',
    })
    expect(change.status).toBe(204)
    await expectError(
      await again.post('/api/v1/auth/login/totp', { code: totpCode(secret) }),
      400,
      'challenge_expired',
    )
    const locks = await db().execute(
      sql`SELECT failures, locked_until > now() AS locked FROM second_factor_locks`,
    )
    expect(locks.rows).toEqual([{ failures: 10, locked: true }])
  })

  it('needs the re-authentication, on every route', async () => {
    const app = mfaApp()
    const u = await createUser(db(), { email: 'ann@example.com' })
    const secret = await giveTotp(db(), u.id)
    const key = await givePasskey(db(), u.id)
    const c = await loginWithTotp(app, u.email, secret)
    const response = new SoftAuthenticator().create({
      rp: { id: 'localhost', name: 'x' },
      user: { id: 'AA', name: 'x', displayName: 'x' },
      challenge: 'AA',
      pubKeyCredParams: [],
    })
    for (const [method, path, body] of [
      ['POST', '/totp/setup', undefined],
      ['POST', '/totp/confirm', { code: '123456' }],
      ['DELETE', '/totp', undefined],
      ['POST', '/passkeys/options', undefined],
      ['POST', '/passkeys', { name: 'x', response }],
      ['DELETE', `/passkeys/${key.rowId}`, undefined],
      ['POST', '/recovery-codes', undefined],
    ] as const) {
      const res = await c.request(method, `${BASE}${path}`, { body })
      const answer = await json(res)
      expect([res.status, answer.error], `${method} ${path}`).toEqual([403, 'reauth_required'])
    }
    expect(await status(c)).toMatchObject({ enabled: true, totp: { state: 'on' } })
  })

  it('the last factor cannot be removed while the policy covers the user', async () => {
    const { u, c } = await ready()
    await enrolTotp(c)
    await setPolicy('all')
    expect((await status(c)).required).toBe(true)
    await expectError(await c.delete(`${BASE}/totp`), 409, 'last_factor')
    expect(await codesLeft(u.id)).toBe(10)
    const key = await givePasskey(db(), u.id)
    expect((await c.delete(`${BASE}/totp`)).status).toBe(200)
    await expectError(await c.delete(`${BASE}/passkeys/${key.rowId}`), 409, 'last_factor')
    // `admins` covers admins only
    await db()
      .update(instanceSettings)
      .set({ value: { policy: 'admins' } })
    expect((await c.delete(`${BASE}/passkeys/${key.rowId}`)).status).toBe(200)
    const boss = await createAdmin(db(), { email: 'boss@example.com' })
    const secret = await giveTotp(db(), boss.id)
    const b = await loginWithTotp(mfaApp(), boss.email, secret)
    await grant(boss.id)
    await expectError(await b.delete(`${BASE}/totp`), 409, 'last_factor')
  })

  it('two removals at once cannot get around the rule of the last factor', async () => {
    const { u, c } = await ready()
    await enrolTotp(c)
    const key = await givePasskey(db(), u.id)
    await setPolicy('all')
    const results = await Promise.all([c.delete(`${BASE}/totp`), c.delete(`${BASE}/passkeys/${key.rowId}`)])
    expect(results.map((r) => r.status).sort()).toEqual([200, 409])
    expect((await status(c)).enabled).toBe(true)
  })
})
