// The instance policy and its guard, the admin's removal, the container command, reset invites and the abuse cases of
// every route (docs/design/two-factor.md sections 5 to 7).
import { eq, sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { testDb } from '../../../test/db.js'
import { testDatabaseUrl } from '../../../test/db-url.js'
import {
  addMember,
  createAdmin,
  createProject,
  createToken,
  createUser,
  DEFAULT_PASSWORD,
} from '../../../test/factories.js'
import { Client, json, loginAs, TEST_ORIGIN, testApp } from '../../../test/http.js'
import {
  forgetTotpStep,
  givePasskey,
  giveRecoveryCodes,
  giveTotp,
  loginWithTotp,
  passwordStep,
  SECRETS_KEY,
  totpCode,
} from '../../../test/two-factor.js'
import { auditLog, instanceSettings, sessions, tokens, users } from '../../db/schema.js'
import { issueLoginChallenge, issuePasskeyLoginChallenge, MAX_USER_CHALLENGES } from './challenges.js'
import { isTwoFactorOn, readPolicy } from './factors.js'
import { resetTwoFactorCommand } from './reset-command.js'

const db = () => testDb()
const API = '/api/v1'
const ANY_ID = '00000000-0000-4000-8000-000000000000'

const mfaApp = () => testApp({ env: { SPOOR_SECRETS_KEY: SECRETS_KEY } }).app
type App = ReturnType<typeof mfaApp>

async function expectError(res: Response, status: number, error: string) {
  const body = await json(res)
  expect({ status: res.status, error: body.error }, JSON.stringify(body)).toEqual({ status, error })
  return body
}

const storePolicy = (value: Record<string, unknown>) =>
  db()
    .insert(instanceSettings)
    .values({ key: 'two_factor', value })
    .onConflictDoUpdate({ target: instanceSettings.key, set: { value } })
const audits = async (action: string) => db().select().from(auditLog).where(eq(auditLog.action, action))
const grant = (userId: string) =>
  db().update(sessions).set({ reauthAt: sql`now()` }).where(eq(sessions.userId, userId))

async function admin2fa(app: App, email = 'boss@example.com') {
  const boss = await createAdmin(db(), { email })
  const secret = await giveTotp(db(), boss.id)
  return { boss, c: await loginWithTotp(app, email, secret) }
}

/** Every registered route below /api/v1, with something in place of each parameter. */
function apiRoutes(app: App): [string, string][] {
  const seen = new Set<string>()
  for (const r of app.routes) {
    if (r.method === 'ALL' || !r.path.startsWith(`${API}/`)) continue
    const path = r.path.replace(/:[A-Za-z_]+(\{[^}]*\})?\??/g, ANY_ID).replaceAll('*', 'x')
    seen.add(`${r.method} ${path}`)
  }
  return [...seen].sort().map((s) => s.split(' ') as [string, string])
}

describe('the policy guard', () => {
  it('lets a covered user without 2FA reach the routes of section 7 and nothing else', async () => {
    const app = mfaApp()
    const u = await createAdmin(db(), { email: 'ann@example.com' })
    const c = await loginAs(app, u.email, DEFAULT_PASSWORD)
    await storePolicy({ policy: 'all' })
    const open: string[] = []
    const routes = apiRoutes(app)
    expect(routes.length).toBeGreaterThan(80)
    for (const [method, path] of routes) {
      if (path === `${API}/auth/logout`) continue // below: it would end the session
      const res = await c.request(method, path)
      const { error } = await json(
        res.headers.get('content-type')?.includes('json') ? res : new Response('{}'),
      )
      if (res.status === 403 && error === 'two_factor_setup_required') continue
      open.push(`${method} ${path.slice(API.length)}`)
    }
    expect(open).toEqual(
      [
        'DELETE /me/two-factor/totp',
        `DELETE /me/two-factor/passkeys/${ANY_ID}`,
        'GET /instance',
        'GET /me',
        'GET /me/two-factor',
        'POST /auth/login',
        'POST /auth/login/passkey',
        'POST /auth/login/passkey/options',
        'POST /auth/login/recovery',
        'POST /auth/login/totp',
        'POST /auth/passkey',
        'POST /auth/passkey/options',
        'POST /invites/accept',
        'POST /invites/preview',
        'POST /me/two-factor/passkeys',
        'POST /me/two-factor/passkeys/options',
        'POST /me/two-factor/reauth',
        'POST /me/two-factor/reauth/passkey/options',
        'POST /me/two-factor/recovery-codes',
        'POST /me/two-factor/totp/confirm',
        'POST /me/two-factor/totp/setup',
      ].sort(),
    )
    // what is not a route is refused as well, and near misses of the allowed paths do not slip through
    for (const path of ['/nothing', '/me/', '/me/two-factorx', '/auth/loginx', '/ME', '/me//two-factor']) {
      expect((await c.get(`${API}${path}`)).status, path).not.toBe(200)
    }
    await expectError(await c.get(`${API}/nothing`), 403, 'two_factor_setup_required')
    await expectError(await c.patch(`${API}/me`, { name: 'New' }), 403, 'two_factor_setup_required')
    expect((await c.post(`${API}/auth/logout`)).status).toBe(204)
  })

  it('counts at the next request: policy on and off, promotion, a factor added or removed', async () => {
    const app = mfaApp()
    const u = await createUser(db(), { email: 'ann@example.com' })
    const c = await loginAs(app, u.email, DEFAULT_PASSWORD)
    const state = async () => {
      const me = await json<{ two_factor: unknown }>(await c.get(`${API}/me`))
      return { ...(me.two_factor as object), projects: (await c.get(`${API}/projects`)).status }
    }
    expect(await state()).toEqual({ enabled: false, setup_required: false, projects: 200 })
    await storePolicy({ policy: 'admins' })
    expect(await state()).toEqual({ enabled: false, setup_required: false, projects: 200 })
    await db().update(users).set({ isAdmin: true }).where(eq(users.id, u.id))
    expect(await state()).toEqual({ enabled: false, setup_required: true, projects: 403 })
    await givePasskey(db(), u.id)
    expect(await state()).toEqual({ enabled: true, setup_required: false, projects: 200 })
    await db().execute(sql`DELETE FROM user_passkeys`)
    await storePolicy({ policy: 'off' })
    expect(await state()).toEqual({ enabled: false, setup_required: false, projects: 200 })
    // a TOTP that was never confirmed is no factor; a damaged policy asks everybody
    await db().execute(sql`INSERT INTO user_totp (user_id, pending_secret_enc, pending_expires_at)
      VALUES (${u.id}, ${`v1.${'a'.repeat(11)}.${'b'.repeat(16)}.cccc`}, now() + interval '5 minutes')`)
    await db().update(users).set({ isAdmin: false }).where(eq(users.id, u.id))
    await storePolicy({ policy: 'everyone' })
    expect(await state()).toEqual({ enabled: false, setup_required: true, projects: 403 })
  })

  it('a covered user sets 2FA up and is let in; bearer tokens never needed it', async () => {
    const app = mfaApp()
    const u = await createUser(db(), { email: 'ann@example.com' })
    const p = await createProject(db(), { slug: 'acme' })
    await addMember(db(), p.id, u.id, 'editor')
    const token = await createToken(db(), { projectId: p.id, userId: u.id })
    await storePolicy({ policy: 'all' })
    const bearer = await app.request(`${TEST_ORIGIN}/p/acme/api/context`, {
      headers: { authorization: `Bearer ${token.secret}` },
    })
    expect(bearer.status).toBe(200)
    const c = await loginAs(app, u.email, DEFAULT_PASSWORD)
    await expectError(await c.get(`${API}/projects`), 403, 'two_factor_setup_required')
    expect((await c.post(`${API}/me/two-factor/reauth`, { password: DEFAULT_PASSWORD })).status).toBe(200)
    const { secret } = await json<{ secret: string }>(await c.post(`${API}/me/two-factor/totp/setup`))
    expect((await c.post(`${API}/me/two-factor/totp/confirm`, { code: totpCode(secret) })).status).toBe(200)
    expect((await c.get(`${API}/projects`)).status).toBe(200)
  })
})

describe('the policy routes', () => {
  it('only an instance admin with own 2FA switches it on; every admin may switch it off', async () => {
    const app = mfaApp()
    const { boss, c } = await admin2fa(app)
    await createAdmin(db(), { email: 'bare@example.com' })
    const bare = await loginAs(app, 'bare@example.com', DEFAULT_PASSWORD)
    expect(await json(await bare.get(`${API}/two-factor/policy`))).toEqual({ policy: 'off' })
    const put = (who: Client, policy: unknown) =>
      who.request('PUT', `${API}/two-factor/policy`, { body: { policy } })
    await expectError(await put(bare, 'admins'), 409, 'two_factor_off')
    expect((await put(bare, 'off')).status).toBe(200)
    expect(await audits('instance.two_factor_policy')).toEqual([])
    const res = await put(c, 'all')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await json(res)).toEqual({ policy: 'all' })
    expect((await put(c, 'all')).status).toBe(200)
    const rows = await audits('instance.two_factor_policy')
    expect(rows.map((r) => r.data)).toEqual([{ old: 'off', new: 'all' }])
    expect(rows[0]?.actorUserId).toBe(boss.id)
    await expectError(await bare.get(`${API}/two-factor/policy`), 403, 'two_factor_setup_required')
    expect(await readPolicy(db())).toBe('all')
  })
})

describe('lowering the policy', () => {
  it('needs a fresh re-authentication (password and second factor); raising it does not', async () => {
    const app = mfaApp()
    const { boss, c } = await admin2fa(app)
    const put = (policy: string) => c.request('PUT', `${API}/two-factor/policy`, { body: { policy } })
    expect((await put('all')).status).toBe(200)
    for (const lower of ['admins', 'off']) {
      await expectError(await put(lower), 403, 'reauth_required')
      expect(await readPolicy(db())).toBe('all')
    }
    expect((await audits('instance.two_factor_policy')).map((r) => r.data)).toEqual([
      { old: 'off', new: 'all' },
    ])
    // a damaged stored value counts as `all`, so changing it to anything less needs the re-authentication too
    await storePolicy({ policy: 'everyone' })
    await expectError(await put('admins'), 403, 'reauth_required')
    await grant(boss.id)
    expect(await json(await put('admins'))).toEqual({ policy: 'admins' })
    expect(await json(await put('off'))).toEqual({ policy: 'off' })
    expect((await audits('instance.two_factor_policy')).map((r) => r.data)).toEqual([
      { old: 'off', new: 'all' },
      { old: 'all', new: 'admins' },
      { old: 'admins', new: 'off' },
    ])
  })
})

describe("removing another user's 2FA", () => {
  it('needs the own re-authentication; ends factors, sessions and open logins, keeps tokens', async () => {
    const app = mfaApp()
    const { boss, c } = await admin2fa(app)
    const u = await createUser(db(), { email: 'ann@example.com' })
    const p = await createProject(db(), { slug: 'acme' })
    await createToken(db(), { projectId: p.id, userId: u.id })
    const secret = await giveTotp(db(), u.id)
    await givePasskey(db(), u.id)
    await giveRecoveryCodes(db(), u.id)
    const hers = await loginWithTotp(app, u.email, secret)
    const open = await passwordStep(app, u.email)
    const list = await json<{ items: { email: string; two_factor: boolean }[] }>(await c.get(`${API}/users`))
    expect(Object.fromEntries(list.items.map((x) => [x.email, x.two_factor]))).toEqual({
      'boss@example.com': true,
      'ann@example.com': true,
    })
    const path = `${API}/users/${u.id}/two-factor`
    await expectError(await c.delete(path), 403, 'reauth_required')
    expect(await isTwoFactorOn(db(), u.id)).toBe(true)
    await grant(boss.id)
    const res = await c.delete(path)
    expect(res.status).toBe(200)
    expect(await json(res)).toMatchObject({ id: u.id, email: u.email, two_factor: false, memberships: [] })
    const rows = await audits('user.two_factor_reset')
    expect(rows.map((r) => [r.actorUserId, r.via, r.data])).toEqual([
      [boss.id, 'web', { user_id: u.id, totp: true, passkeys: 1 }],
    ])
    expect((await hers.get(`${API}/me`)).status).toBe(401)
    await forgetTotpStep(db(), u.id)
    await expectError(
      await open.post(`${API}/auth/login/totp`, { code: totpCode(secret) }),
      400,
      'challenge_expired',
    )
    expect((await db().select().from(tokens))[0]?.revokedAt).toBeNull()
    await loginAs(app, u.email, DEFAULT_PASSWORD)
    // already off: the same answer, no second audit row and the new session stays
    expect((await c.delete(path)).status).toBe(200)
    expect(await audits('user.two_factor_reset')).toHaveLength(1)
    expect(await db().select().from(sessions).where(eq(sessions.userId, u.id))).toHaveLength(1)
  })

  it('refuses the own account, an unknown user and anybody who is no instance admin', async () => {
    const app = mfaApp()
    const { boss, c } = await admin2fa(app)
    await grant(boss.id)
    await expectError(await c.delete(`${API}/users/${boss.id}/two-factor`), 403, 'forbidden')
    // the same id in another spelling is still the own account
    await expectError(await c.delete(`${API}/users/${boss.id.toUpperCase()}/two-factor`), 403, 'forbidden')
    await expectError(await c.delete(`${API}/users/${ANY_ID}/two-factor`), 404, 'not_found')
    await expectError(await c.delete(`${API}/users/nonsense/two-factor`), 404, 'not_found')
    const u = await createUser(db(), { email: 'ann@example.com' })
    const ann = await loginAs(app, u.email, DEFAULT_PASSWORD)
    await grant(u.id)
    await expectError(await ann.delete(`${API}/users/${boss.id}/two-factor`), 403, 'forbidden')
    expect(await isTwoFactorOn(db(), boss.id)).toBe(true)
  })
})

describe('the container command', () => {
  const env = { DATABASE_URL: testDatabaseUrl(), SPOOR_PUBLIC_URL: TEST_ORIGIN, NODE_ENV: 'test' }
  async function run(args: string[], overrides: Record<string, string> = {}) {
    const lines: string[] = []
    const push = (line: string) => lines.push(line)
    const code = await resetTwoFactorCommand(args, { ...env, ...overrides }, { log: push, error: push })
    return { code, out: lines.join('\n') }
  }

  it('removes the 2FA of one user, with an audit row by the system; a second run changes nothing', async () => {
    const app = mfaApp()
    const { boss, c } = await admin2fa(app)
    await storePolicy({ policy: 'all' })
    expect((await run([' Boss@Example.com '])).code).toBe(0)
    expect(await isTwoFactorOn(db(), boss.id)).toBe(false)
    expect((await c.get(`${API}/me`)).status).toBe(401)
    const again = await run([boss.email])
    expect(again).toMatchObject({ code: 0, out: expect.stringContaining('already off') })
    const rows = await audits('user.two_factor_reset')
    expect(rows.map((r) => [r.actorUserId, r.via, r.data])).toEqual([
      [null, 'system', { user_id: boss.id, totp: true, passkeys: 0 }],
    ])
    const back = await loginAs(app, boss.email, DEFAULT_PASSWORD)
    expect(await json(await back.get(`${API}/me`))).toMatchObject({ two_factor: { setup_required: true } })
  })

  it('exits 2 on wrong usage, 1 without such a user or without a database, and prints no address of it', async () => {
    for (const args of [[], ['a@example.com', 'b@example.com'], ['not an email'], ['--help']]) {
      expect(await run(args)).toMatchObject({ code: 2, out: expect.stringContaining('Usage:') })
    }
    expect((await run(['nobody@example.com'])).code).toBe(1)
    const down = await run(['a@example.com'], { DATABASE_URL: 'postgres://u:hunter2@127.0.0.1:1/spoor' })
    expect(down.code).toBe(1)
    expect(down.out).not.toMatch(/hunter2|127\.0\.0\.1/)
    expect((await run(['a@example.com'], { DATABASE_URL: '' })).code).toBe(1)
  })
})

describe('invites', () => {
  const resetLink = async (app: App, userId: string) => {
    const { boss, c } = await admin2fa(app)
    expect(boss.isAdmin).toBe(true)
    const res = await c.post(`${API}/invites`, { reset_user_id: userId })
    expect(res.status).toBe(201)
    return (await json<{ token: string }>(res)).token
  }

  it('a reset link of a user with 2FA sets the password but opens no session', async () => {
    const app = mfaApp()
    const u = await createUser(db(), { email: 'ann@example.com' })
    const secret = await giveTotp(db(), u.id)
    const open = await passwordStep(app, u.email)
    await db().execute(
      sql`INSERT INTO second_factor_locks (user_id, failures, locked_until) VALUES (${u.id}, 10, now() + interval '1 hour')`,
    )
    const token = await resetLink(app, u.id)
    const c = new Client(app)
    const res = await c.post(`${API}/invites/accept`, { token, password: 'a completely new password' })
    expect(res.status, await res.clone().text()).toBe(201)
    expect(await json(res)).toMatchObject({ user: { id: u.id }, login_required: true })
    expect(c.cookies.size).toBe(0)
    expect(await db().select().from(sessions).where(eq(sessions.userId, u.id))).toEqual([])
    await expectError(
      await open.post(`${API}/auth/login/totp`, { code: totpCode(secret) }),
      400,
      'challenge_expired',
    )
    expect(await isTwoFactorOn(db(), u.id)).toBe(true)
    const next = await passwordStep(app, u.email, 'a completely new password')
    expect((await next.post(`${API}/auth/login/totp`, { code: totpCode(secret) })).status).toBe(200)
  })

  it('answers login_required: false with a session without 2FA, and true for a disabled user', async () => {
    const app = mfaApp()
    const plain = await createUser(db(), { email: 'plain@example.com' })
    const off = await createUser(db(), { email: 'off@example.com', disabled: true })
    const { c: boss } = await admin2fa(app)
    for (const [u, required] of [
      [plain, false],
      [off, true],
    ] as const) {
      const { token } = await json<{ token: string }>(
        await boss.post(`${API}/invites`, { reset_user_id: u.id }),
      )
      const c = new Client(app)
      const res = await c.post(`${API}/invites/accept`, { token, password: 'a completely new password' })
      expect(await json(res)).toMatchObject({ login_required: required })
      expect(c.cookies.has('spoor_sid')).toBe(!required)
    }
  })
})

describe('bounds of the challenge rows', () => {
  const count = async (purpose: string) =>
    (await db().execute(sql`SELECT 1 FROM auth_challenges WHERE purpose = ${purpose}`)).rows.length

  it('the oldest of the same kind go, never a pending second step', async () => {
    const u = await createUser(db())
    const login = await issueLoginChallenge(db(), u.id, u.passwordHash, undefined)
    expect(login).not.toBeNull()
    for (let i = 0; i < 5; i++) await issuePasskeyLoginChallenge(db(), `c${i}`, undefined, 3)
    await Promise.all(Array.from({ length: 6 }, () => issuePasskeyLoginChallenge(db(), 'p', undefined, 3)))
    expect(await count('passkey_login')).toBe(3)
    expect(await count('login_second_factor')).toBe(1)
    for (let i = 0; i < MAX_USER_CHALLENGES + 3; i++) {
      await issueLoginChallenge(db(), u.id, u.passwordHash, undefined)
    }
    expect(await count('login_second_factor')).toBe(MAX_USER_CHALLENGES)
  })

  it('a password that is no longer the verified one, or a disabled user, gets no login row', async () => {
    const u = await createUser(db())
    expect(await issueLoginChallenge(db(), u.id, 'another hash', undefined)).toBeNull()
    await db().update(users).set({ disabledAt: sql`now()` })
    expect(await issueLoginChallenge(db(), u.id, u.passwordHash, undefined)).toBeNull()
    expect(await count('login_second_factor')).toBe(0)
  })
})

describe('abuse of every new route', () => {
  const assertion = {
    id: 'AA',
    rawId: 'AA',
    type: 'public-key',
    clientExtensionResults: {},
    response: { clientDataJSON: 'AA', authenticatorData: 'AA', signature: 'AA' },
  }
  const registration = { ...assertion, response: { clientDataJSON: 'AA', attestationObject: 'AA' } }
  const code = { code: '123456' }
  const recovery = { code: '0123456789ABCDEF' }
  type Route = {
    method: string
    path: string
    body?: Record<string, unknown>
    access: 'public' | 'user' | 'admin'
  }
  const ROUTES: Route[] = [
    { method: 'POST', path: '/auth/login/totp', body: code, access: 'public' },
    { method: 'POST', path: '/auth/login/recovery', body: recovery, access: 'public' },
    { method: 'POST', path: '/auth/login/passkey/options', access: 'public' },
    { method: 'POST', path: '/auth/login/passkey', body: { response: assertion }, access: 'public' },
    { method: 'POST', path: '/auth/passkey/options', access: 'public' },
    { method: 'POST', path: '/auth/passkey', body: { response: assertion }, access: 'public' },
    { method: 'GET', path: '/me/two-factor', access: 'user' },
    { method: 'POST', path: '/me/two-factor/reauth/passkey/options', access: 'user' },
    { method: 'POST', path: '/me/two-factor/reauth', body: { password: 'x' }, access: 'user' },
    { method: 'POST', path: '/me/two-factor/totp/setup', access: 'user' },
    { method: 'POST', path: '/me/two-factor/totp/confirm', body: code, access: 'user' },
    { method: 'DELETE', path: '/me/two-factor/totp', access: 'user' },
    { method: 'POST', path: '/me/two-factor/passkeys/options', access: 'user' },
    {
      method: 'POST',
      path: '/me/two-factor/passkeys',
      body: { name: 'x', response: registration },
      access: 'user',
    },
    { method: 'DELETE', path: `/me/two-factor/passkeys/${ANY_ID}`, access: 'user' },
    { method: 'POST', path: '/me/two-factor/recovery-codes', access: 'user' },
    { method: 'DELETE', path: `/users/${ANY_ID}/two-factor`, access: 'admin' },
    { method: 'GET', path: '/two-factor/policy', access: 'admin' },
    { method: 'PUT', path: '/two-factor/policy', body: { policy: 'off' }, access: 'admin' },
  ]
  const writes = ROUTES.filter((r) => r.method === 'POST' || r.method === 'PUT')

  it('covers every route that is registered', () => {
    const registered = apiRoutes(mfaApp())
      .map(([m, p]) => `${m} ${p.slice(API.length)}`)
      .filter((r) => /two-factor|\/auth\/(login\/|passkey)/.test(r))
    expect(registered).toEqual(ROUTES.map((r) => `${r.method} ${r.path}`).sort())
  })

  it('no session: 401; no admin: 403; a foreign origin or an Authorization header: refused; never stored', async () => {
    const app = mfaApp()
    await createUser(db(), { email: 'ann@example.com' })
    const ann = await loginAs(app, 'ann@example.com', DEFAULT_PASSWORD)
    for (const { method, path, body, access } of ROUTES) {
      const what = `${method} ${path}`
      const anon = await new Client(app).request(method, `${API}${path}`, { body })
      expect(anon.headers.get('cache-control'), what).toBe('no-store')
      if (access !== 'public') await expectError(anon, 401, 'unauthenticated')
      if (access === 'admin') {
        await expectError(await ann.request(method, `${API}${path}`, { body }), 403, 'forbidden')
      }
      const bearer = await ann.request(method, `${API}${path}`, {
        body,
        headers: { authorization: 'Bearer spr_x' },
      })
      expect(bearer.status, what).toBe(400)
      if (method !== 'GET') {
        const cross = await ann.request(method, `${API}${path}`, { body, origin: 'https://evil.example' })
        await expectError(cross, 403, 'forbidden_origin')
      }
    }
  })

  it('unknown fields, wrong types and oversized values are invalid input and change nothing', async () => {
    const app = mfaApp()
    const { boss, c } = await admin2fa(app)
    await grant(boss.id)
    const before = await db().execute(sql`SELECT count(*)::int AS n FROM audit_log`)
    for (const { method, path, body } of writes) {
      const bad: unknown[] = [{ ...body, is_admin: true }, [], 'text', 7]
      for (const key of Object.keys(body ?? {})) {
        for (const value of [null, 7, true, [], {}, { $gt: '' }, 'a'.repeat(5000), undefined]) {
          bad.push({ ...body, [key]: value })
        }
      }
      for (const b of bad) {
        const res = await c.request(method, `${API}${path}`, { body: b })
        const answer = await json(res)
        const what = `${method} ${path} ${JSON.stringify(b)?.slice(0, 80)}`
        expect([res.status, answer.error], what).toEqual([400, 'invalid_input'])
        expect(JSON.stringify(answer).length, what).toBeLessThan(2000)
      }
      const raw = await c.request(method, `${API}${path}`, {
        raw: '{"code":',
        headers: { 'content-type': 'application/json' },
      })
      expect(raw.status, `${method} ${path} broken JSON`).toBe(400)
    }
    const after = await db().execute(sql`SELECT count(*)::int AS n FROM audit_log`)
    expect(after.rows).toEqual(before.rows)
    expect((await db().execute(sql`SELECT 1 FROM second_factor_locks`)).rows).toEqual([])
  })

  it('refuses a WebAuthn answer with unknown fields or an oversized part inside', async () => {
    const c = new Client(mfaApp())
    for (const response of [
      { ...assertion, extra: 1 },
      { ...assertion, type: 'password' },
      { ...assertion, id: 'not base64url!' },
      { ...assertion, id: 'A'.repeat(1365) },
      { ...assertion, response: { ...assertion.response, extra: 1 } },
      { ...assertion, response: { ...assertion.response, signature: 'A'.repeat(8193) } },
      { ...assertion, response: { ...assertion.response, userHandle: 'A'.repeat(129) } },
    ]) {
      await expectError(await c.post(`${API}/auth/passkey`, { response }), 400, 'invalid_input')
    }
  })
})
