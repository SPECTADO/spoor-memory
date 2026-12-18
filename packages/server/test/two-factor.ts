/** Factors for integration tests, written straight to the database, and the codes that go with them. */
import { eq, sql } from 'drizzle-orm'
import { userPasskeys, userRecoveryCodes, userTotp } from '../src/db/schema.js'
import { sha256 } from '../src/lib/crypto.js'
import type { Db } from '../src/lib/db.js'
import { createSecrets } from '../src/lib/secrets.js'
import { totpBinding } from '../src/modules/auth/factors.js'
import { userHandleOf } from '../src/modules/auth/passkeys.js'
import { base32Decode, hotp, newTotpSecret, totpStep } from '../src/modules/auth/totp.js'
import { DEFAULT_PASSWORD } from './factories.js'
import { Client, json, type testApp } from './http.js'
import { type Algorithm, SoftAuthenticator } from './webauthn.js'

export const SECRETS_KEY = '11'.repeat(32)

/** A code of the secret, `offset` steps from now: -1, 0 and 1 are inside the window. */
export function totpCode(secret: string, offset = 0): string {
  return hotp(base32Decode(secret) as Buffer, totpStep(Date.now()) + offset)
}

/** A code no step of the window has. */
export function wrongTotpCode(secret: string): string {
  const good = [-2, -1, 0, 1, 2].map((d) => totpCode(secret, d))
  let n = 0
  while (good.includes(String(n).padStart(6, '0'))) n++
  return String(n).padStart(6, '0')
}

/** A confirmed TOTP whose last step is long ago. Returns the base32 secret. */
export async function giveTotp(db: Db, userId: string, key = SECRETS_KEY): Promise<string> {
  const secret = newTotpSecret()
  const secretEnc = createSecrets({ current: key }).seal(totpBinding(userId), secret)
  await db.insert(userTotp).values({ userId, secretEnc, confirmedAt: sql`now()`, lastStep: 1 })
  return secret
}

/** Codes of the last minute may be used again (a test needs more logins than the window has steps). */
export async function forgetTotpStep(db: Db, userId: string): Promise<void> {
  await db.update(userTotp).set({ lastStep: 1 }).where(eq(userTotp.userId, userId))
}

export async function givePasskey(
  db: Db,
  userId: string,
  opts: { algorithm?: Algorithm; rpId?: string; name?: string; counter?: number } = {},
): Promise<SoftAuthenticator & { rowId: string }> {
  const key = new SoftAuthenticator(opts.algorithm, { counter: opts.counter })
  key.userHandle = Buffer.from(userHandleOf(userId)).toString('base64url')
  const [row] = await db
    .insert(userPasskeys)
    .values({
      userId,
      credentialId: key.credentialId,
      rpId: opts.rpId ?? 'localhost',
      publicKey: Buffer.from(key.publicKey),
      counter: key.counter,
      transports: ['internal'],
      deviceType: 'singleDevice',
      backedUp: false,
      name: opts.name ?? 'Test key',
    })
    .returning({ id: userPasskeys.id })
  return Object.assign(key, { rowId: (row as { id: string }).id })
}

/** Unused recovery codes in their normalised form. */
export async function giveRecoveryCodes(db: Db, userId: string, n = 2): Promise<string[]> {
  const codes = Array.from({ length: n }, (_, i) => `${i}`.padStart(16, '0123456789ABCDEF'))
  await db.insert(userRecoveryCodes).values(codes.map((c) => ({ userId, codeHash: sha256(c) })))
  return codes
}

type App = ReturnType<typeof testApp>['app']

/** A browser after a right password of a user with 2FA: it has the challenge cookie and no session. */
export async function passwordStep(app: App, email: string, password = DEFAULT_PASSWORD): Promise<Client> {
  const c = new Client(app)
  const res = await c.post('/api/v1/auth/login', { email, password })
  const body = await json(res)
  if (res.status !== 200 || body.mfa_required !== true) {
    throw new Error(`expected a second step for ${email}: ${res.status} ${JSON.stringify(body)}`)
  }
  return c
}

export async function loginWithTotp(app: App, email: string, secret: string, offset = 0): Promise<Client> {
  const c = await passwordStep(app, email)
  const res = await c.post('/api/v1/auth/login/totp', { code: totpCode(secret, offset) })
  if (res.status !== 200) throw new Error(`TOTP login failed: ${res.status} ${await res.text()}`)
  return c
}
