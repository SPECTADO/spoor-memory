/**
 * Shared settings of the Playwright run: the port of the server under test, its databases and the
 * bootstrap admin. The port is chosen once, in the runner process that loads playwright.config.ts; the
 * workers inherit `SPOOR_E2E_PORT` from it, so every process agrees on the same URL.
 */

import { randomInt } from 'node:crypto'

const DEFAULT_TEST_DATABASE_URL = 'postgres://spoor:spoor@localhost:55432/spoor_test'

// a random high port per run; set SPOOR_E2E_PORT to pin it
process.env.SPOOR_E2E_PORT ??= String(randomInt(20_000, 50_000))

export const PORT = Number(process.env.SPOOR_E2E_PORT)
export const BASE_URL = `http://127.0.0.1:${PORT}`

/** The database server of `pnpm test:db:up` (or DATABASE_URL, as in CI); used to create the e2e database. */
export const TEST_DATABASE_URL = process.env.DATABASE_URL || DEFAULT_TEST_DATABASE_URL

/** `…/spoor_test` → `…/spoor_<suffix>_test`: a database of its own, dropped and created on every run. */
const ownDatabase = (suffix: string) => {
  const u = new URL(TEST_DATABASE_URL)
  const name = decodeURIComponent(u.pathname.slice(1)).replace(/_test$/, '')
  u.pathname = `/${name}_${suffix}_test`
  return u.toString()
}
export const E2E_DATABASE_URL = ownDatabase('web_e2e')

/**
 * two-factor.spec.ts has a server and a database of its own. Its policy locks every user without 2FA out, which would
 * stop the specs that run at the same time, and passkeys need `localhost`: they do not work on an IP address.
 */
export const TWO_FACTOR_PORT = PORT + 1
export const TWO_FACTOR_URL = `http://localhost:${TWO_FACTOR_PORT}`
export const TWO_FACTOR_DATABASE_URL = ownDatabase('web_e2e_2fa')
/** 32 fixed bytes: a test value that protects nothing. */
export const TEST_SECRETS_KEY = Buffer.alloc(32, 7).toString('base64')

export const ADMIN = { email: 'admin@example.com', password: 'admin-password-e2e', name: 'Admin' }
