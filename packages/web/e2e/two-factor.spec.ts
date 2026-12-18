/**
 * Two-factor login and passkeys in a real browser against a real server, no mocks (docs/design/two-factor.md section 1
 * "done when"). Passkeys come from Chrome's virtual authenticator, codes are computed here from the secret the page shows.
 * The server is this file's own (support/env.ts says why), so the instance policy it switches on stops no other spec.
 *
 * Walk: Ann turns on an authenticator app → logs in with a code, which works once → a recovery code works once → she adds
 * a passkey and signs in without a password, and with it as the second step → the admin turns on 2FA and requires it from
 * everyone → Bob, who has none, reaches only the setup → a reset invite does not get around Bob's 2FA → the admin removes
 * Ann's 2FA.
 */
import { createHmac } from 'node:crypto'
import { type Browser, type BrowserContext, expect, type Page, test } from '@playwright/test'
import { ADMIN, BASE_URL, TWO_FACTOR_URL } from './support/env'

const ANN = { email: 'ann@example.com', name: 'Ann Lee', password: 'ann-password-e2e-1' }
const BOB = { email: 'bob@example.com', name: 'Bob Roe', password: 'bob-password-e2e-1' }
const BOB_NEW_PASSWORD = 'bob-password-e2e-2'

// serial stateful walk on a database created once per run: a retry would rerun from the first test on leftover state
test.describe.configure({ mode: 'serial', retries: 0 })
test.setTimeout(150_000) // a code of the next time step may take most of a minute

// ---- a TOTP app (RFC 6238, independent of the server's code) ---------------------------------------------------

function totp(secret: string, step: number): string {
  const bits = [...secret]
    .map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0'))
    .join('')
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => Number.parseInt(b, 2)))
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const mac = createHmac('sha1', key).update(counter).digest()
  const value = mac.readUInt32BE((mac.at(-1) ?? 0) & 15) & 0x7fffffff
  return String(value % 1_000_000).padStart(6, '0')
}

/** Each code is accepted once and only in a later step than the last one, so the app hands out every step once. */
class AuthenticatorApp {
  #last = 0
  constructor(readonly secret: string) {}
  async code(): Promise<string> {
    const now = () => Math.floor(Date.now() / 30_000)
    const step = Math.max(this.#last + 1, now())
    // the server takes one step ahead of its clock
    await expect.poll(now, { timeout: 60_000, intervals: [500] }).toBeGreaterThanOrEqual(step - 1)
    this.#last = step
    return totp(this.secret, step)
  }
}

/** A platform authenticator with the user's finger always on it; it lives as long as the page. */
async function virtualAuthenticator(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })
}

// ---- pages of the walk -------------------------------------------------------------------------------------------

const contexts: BrowserContext[] = []
const cspErrors: string[] = []
let admin: Page
let ann: Page
let bob: Page
let annApp: AuthenticatorApp
let bobApp: AuthenticatorApp
let annCodes: string[] = []

async function newUserPage(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ baseURL: TWO_FACTOR_URL })
  contexts.push(context)
  const page = await context.newPage()
  page.on('console', (m) => {
    if (/content security policy/i.test(m.text())) cspErrors.push(m.text())
  })
  return page
}

/** The cookie API with the page's session. */
async function call(page: Page, method: string, path: string, data?: unknown) {
  return page.request.fetch(`/api/v1${path}`, { method, data, headers: { origin: TWO_FACTOR_URL } })
}

async function createUser(user: typeof ANN): Promise<void> {
  const invited = await call(admin, 'POST', '/invites', { email: user.email })
  expect(invited.status()).toBe(201)
  const { token } = (await invited.json()) as { token: string }
  const page = user === ANN ? ann : bob
  const accepted = await call(page, 'POST', '/invites/accept', {
    token,
    name: user.name,
    password: user.password,
  })
  expect(accepted.status()).toBe(201)
}

async function enterPassword(page: Page, user: { email: string; password: string }): Promise<void> {
  await page.getByLabel('Email').fill(user.email)
  await page.getByLabel('Password').fill(user.password)
  await page.getByRole('button', { name: 'Log in', exact: true }).click()
}

const secondStep = (page: Page) => page.getByRole('heading', { name: 'Two-factor authentication' })

async function expectLoggedIn(page: Page): Promise<void> {
  await expect(page).toHaveURL('/projects')
  await expect(page.getByRole('heading', { level: 1, name: 'Projects' })).toBeVisible()
}

async function logOut(page: Page, user: { name: string }): Promise<void> {
  await page.getByRole('button', { name: user.name }).click()
  await page.getByRole('button', { name: 'Log out' }).click()
  // the guard may see the cleared session before the menu navigates, and then adds ?next=
  await expect(page).toHaveURL(/\/login(?:\?next=[^&]*)?$/)
}

const reauthDialog = (page: Page) => page.getByRole('dialog', { name: 'Confirm it is you' })

/** From the "set up" button to the confirmed first code; the password dialog comes in between. */
async function setUpApp(page: Page, password: string): Promise<AuthenticatorApp> {
  await page.getByRole('button', { name: 'Set up an authenticator app' }).click()
  await reauthDialog(page).getByLabel('Password').fill(password)
  await reauthDialog(page).getByRole('button', { name: 'Confirm' }).click()
  const dialog = page.getByRole('dialog', { name: 'Set up an authenticator app' })
  await expect(dialog.getByRole('img', { name: 'QR code for your authenticator app' })).toBeVisible()
  const app = new AuthenticatorApp(await dialog.getByLabel('Or type this key into your app').inputValue())
  await dialog.getByLabel('Code from the app').fill(await app.code())
  await dialog.getByRole('button', { name: 'Confirm' }).click()
  return app
}

/** The ten codes, shown once; the dialog closes only after "I saved these codes". */
async function saveRecoveryCodes(page: Page): Promise<string[]> {
  const dialog = page.getByRole('dialog', { name: 'Save your recovery codes' })
  const items = dialog.getByRole('list', { name: 'Recovery codes' }).getByRole('listitem')
  await expect(items).toHaveCount(10)
  const codes = await items.allTextContents()
  await expect(dialog.getByRole('button', { name: 'Done' })).toBeDisabled()
  await dialog.getByLabel('I saved these codes').check()
  await dialog.getByRole('button', { name: 'Done' }).click()
  await expect(dialog).toBeHidden()
  return codes
}

async function addPasskey(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: 'Add a passkey' }).click()
  const dialog = page.getByRole('dialog', { name: 'Add a passkey' })
  await dialog.getByLabel('Name').fill(name)
  await dialog.getByRole('button', { name: 'Continue' }).click()
}

test.beforeAll(async ({ browser }) => {
  admin = await newUserPage(browser)
  ann = await newUserPage(browser)
  bob = await newUserPage(browser)
  await admin.goto('/login')
  await enterPassword(admin, ADMIN)
  await expectLoggedIn(admin)
  await createUser(ANN)
  await createUser(BOB)
})

test.afterAll(async () => {
  for (const c of contexts) await c.close()
})

// ---- the walk ------------------------------------------------------------------------------------------------------

test('Ann turns on an authenticator app and logs in with a code, which works once', async () => {
  await ann.goto('/account')
  annApp = await setUpApp(ann, ANN.password)
  annCodes = await saveRecoveryCodes(ann)
  await expect(ann.getByText('10 of 10 left.')).toBeVisible()
  expect(cspErrors).toEqual([]) // the QR code is drawn under the real Content-Security-Policy

  await logOut(ann, ANN)
  await enterPassword(ann, ANN)
  await expect(secondStep(ann)).toBeVisible()
  // the password alone opened nothing
  expect((await call(ann, 'GET', '/me')).status()).toBe(401)
  const code = await annApp.code()
  await ann.getByLabel('Authenticator code').fill(code)
  await ann.getByRole('button', { name: 'Log in', exact: true }).click()
  await expectLoggedIn(ann)

  await logOut(ann, ANN)
  await enterPassword(ann, ANN)
  await ann.getByLabel('Authenticator code').fill(code)
  await ann.getByRole('button', { name: 'Log in', exact: true }).click()
  await expect(ann.getByText('That code is wrong, or it was already used.', { exact: false })).toBeVisible()
  expect((await call(ann, 'GET', '/me')).status()).toBe(401)
})

test('a recovery code logs in once', async () => {
  const [first = '', second = ''] = annCodes
  const enterRecoveryCode = async (code: string) => {
    await ann.getByLabel('Recovery code').fill(code)
    await ann.getByRole('button', { name: 'Log in', exact: true }).click()
  }
  // still at the second step of the refused login; typed by hand: no dashes, lower case
  await ann.getByRole('button', { name: 'Use a recovery code instead' }).click()
  await enterRecoveryCode(first.replaceAll('-', '').toLowerCase())
  await expectLoggedIn(ann)
  await expect(ann.getByText('Recovery code used. 9 codes left.')).toBeVisible()

  await logOut(ann, ANN)
  await enterPassword(ann, ANN)
  await ann.getByRole('button', { name: 'Use a recovery code instead' }).click()
  await enterRecoveryCode(first)
  await expect(ann.getByText('That recovery code is wrong or was already used.')).toBeVisible()
  await enterRecoveryCode(second)
  await expectLoggedIn(ann)
})

test('a passkey signs in without a password, and as the second step', async () => {
  await virtualAuthenticator(ann)
  await ann.goto('/account')
  await addPasskey(ann, 'Work laptop')
  // a login is not a re-authentication: the change asks for the password and a second factor first
  await reauthDialog(ann).getByLabel('Password').fill(ANN.password)
  await reauthDialog(ann).getByRole('button', { name: 'Use a recovery code instead' }).click()
  await reauthDialog(ann)
    .getByLabel('Recovery code')
    .fill(annCodes[2] ?? '')
  await reauthDialog(ann).getByRole('button', { name: 'Confirm' }).click()
  const passkeys = ann.getByRole('list', { name: 'Your passkeys' })
  await expect(passkeys.getByText('Work laptop')).toBeVisible()
  await expect(passkeys.getByText('never used')).toBeVisible()

  await logOut(ann, ANN)
  await ann.getByRole('button', { name: 'Sign in with a passkey' }).click()
  await expectLoggedIn(ann)
  await ann.goto('/account')
  await expect(passkeys.getByText('last used', { exact: false })).toBeVisible()

  await logOut(ann, ANN)
  await enterPassword(ann, ANN)
  await expect(secondStep(ann)).toBeVisible()
  await ann.getByRole('button', { name: 'Use a passkey' }).click()
  await expectLoggedIn(ann)
})

test('the admin can require 2FA only with 2FA of their own', async () => {
  await admin.goto('/admin/users')
  await expect(admin.getByLabel('Required for everyone')).toBeDisabled()
  await admin.getByRole('link', { name: 'Set it up on your account page' }).click()

  await virtualAuthenticator(admin)
  await addPasskey(admin, 'Admin key')
  await reauthDialog(admin).getByLabel('Password').fill(ADMIN.password)
  await reauthDialog(admin).getByRole('button', { name: 'Confirm' }).click()
  await saveRecoveryCodes(admin)

  await admin.goto('/admin/users')
  await admin.getByLabel('Required for everyone').check()
  await admin.getByRole('button', { name: 'Save policy' }).click()
  await expect(admin.getByText('Two-factor policy saved.')).toBeVisible()
})

test('under the policy a user without 2FA reaches only its setup', async () => {
  // Bob's session is older than the policy: it counts at the next request
  await bob.goto('/projects')
  await expect(bob).toHaveURL('/two-factor?next=%2Fprojects')
  await expect(bob.getByRole('heading', { name: 'Set up two-factor authentication' })).toBeVisible()
  const refused = await call(bob, 'GET', '/projects')
  expect(refused.status()).toBe(403)
  expect(await refused.json()).toMatchObject({ error: 'two_factor_setup_required' })

  bobApp = await setUpApp(bob, BOB.password)
  await saveRecoveryCodes(bob)
  await expectLoggedIn(bob)
  expect((await call(bob, 'GET', '/projects')).status()).toBe(200)

  // the last factor stays while the policy covers the user: no button, and the server refuses as well
  await bob.goto('/account')
  await expect(bob.getByText('It cannot be removed: your instance requires', { exact: false })).toBeVisible()
  await expect(bob.getByRole('button', { name: 'Remove the app' })).toHaveCount(0)
  const last = await call(bob, 'DELETE', '/me/two-factor/totp')
  expect(last.status()).toBe(409)
  expect(await last.json()).toMatchObject({ error: 'last_factor' })
})

test('a password reset invite does not get around 2FA', async () => {
  await admin.goto('/admin/users')
  const row = admin.getByRole('row', { name: new RegExp(BOB.email) })
  await row.getByRole('button', { name: 'Create reset invite' }).click()
  await admin.getByRole('button', { name: 'Create invite' }).click()
  const link = await admin.getByLabel('Invite link').inputValue()
  await admin.getByRole('button', { name: 'Done' }).click()

  await bob.goto(link)
  await bob.getByLabel('New password').fill(BOB_NEW_PASSWORD)
  await bob.getByLabel('Repeat the password').fill(BOB_NEW_PASSWORD)
  await bob.getByRole('button', { name: 'Set password' }).click()
  await expect(bob).toHaveURL('/login')
  await expect(bob.getByText('Password set. Log in to continue.')).toBeVisible()
  expect((await call(bob, 'GET', '/me')).status()).toBe(401)

  await enterPassword(bob, { ...BOB, password: BOB_NEW_PASSWORD })
  await bob.getByLabel('Authenticator code').fill(await bobApp.code())
  await bob.getByRole('button', { name: 'Log in', exact: true }).click()
  await expectLoggedIn(bob)
})

test("the admin removes a user's 2FA: the sessions end and the password is enough again", async () => {
  // start from a session that has not confirmed itself, so that the removal has to ask
  await logOut(admin, ADMIN)
  await admin.getByRole('button', { name: 'Sign in with a passkey' }).click()
  await expectLoggedIn(admin)
  await admin.goto('/admin/users')
  const row = admin.getByRole('row', { name: new RegExp(ANN.email) })
  await expect(row.getByText('on', { exact: true })).toBeVisible()
  await row.getByRole('button', { name: `Remove 2FA of ${ANN.email}` }).click()
  await admin
    .getByRole('dialog', { name: /Remove two-factor authentication/ })
    .getByRole('button', { name: 'Remove 2FA' })
    .click()
  await reauthDialog(admin).getByLabel('Password').fill(ADMIN.password)
  await reauthDialog(admin).getByRole('button', { name: 'Confirm with passkey' }).click()
  await expect(row.getByText('off', { exact: true })).toBeVisible()
  await expect(admin.getByRole('button', { name: `Remove 2FA of ${ADMIN.email}` })).toHaveCount(0)
  expect((await call(ann, 'GET', '/me')).status()).toBe(401)

  // the policy still covers Ann: the password lets her in, but only to a new setup
  await ann.goto('/login')
  await enterPassword(ann, ANN)
  await expect(ann).toHaveURL(/\/two-factor/)

  // and with the policy off, nothing is in the way any more
  await admin.getByLabel('Optional', { exact: true }).check()
  await admin.getByRole('button', { name: 'Save policy' }).click()
  await expect(admin.getByText('Two-factor policy saved.')).toBeVisible()
  await ann.goto('/projects')
  await expectLoggedIn(ann)

  // the removed passkey no longer signs in, although the device still has it
  await logOut(ann, ANN)
  await ann.getByRole('button', { name: 'Sign in with a passkey' }).click()
  await expect(ann.getByText('That passkey was not recognised.', { exact: false })).toBeVisible()
})

test('on an address where passkeys cannot work the login page does not offer them', async ({ browser }) => {
  const context = await browser.newContext({ baseURL: BASE_URL }) // the other server: an IP address
  contexts.push(context)
  const page = await context.newPage()
  const instance = page.waitForResponse('**/api/v1/instance')
  await page.goto('/login')
  expect(await (await instance).json()).toMatchObject({ passkeys: false })
  await expect(page.getByRole('button', { name: 'Log in', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Sign in with a passkey' })).toHaveCount(0)
})
