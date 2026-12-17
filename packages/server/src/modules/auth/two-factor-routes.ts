/**
 * Cookie routes of two-factor login, passkeys and their management, mounted at /api/v1 (docs/design/two-factor.md
 * section 6). Parsing, cookies and status codes only; the logic is in two-factor.ts. Every answer is `no-store`
 * (`accountNoStore`), and a route without a request body refuses one that says anything.
 */
import {
  type LoginCompleteResponse,
  type PasskeyCreationOptionsResponse,
  type PasskeyRequestOptionsResponse,
  passkeyAddRequest,
  passkeyAssertionRequest,
  type RecoveryLoginResponse,
  reauthRequest,
  recoveryCodeRequest,
  type TwoFactorChangeResponse,
  type TwoFactorPolicyJson,
  totpCodeRequest,
  twoFactorPolicyRequest,
} from '@spoor/shared'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { Config } from '../../config.js'
import type { ServerDeps } from '../../lib/deps.js'
import { ApiError, errorResponse } from '../../lib/errors.js'
import { readJson, uuidOr404 } from '../../lib/validate.js'
import type { AppEnv } from '../../types.js'
import {
  clearChallengeCookie,
  type IssuedChallenge,
  readChallengeCookie,
  setChallengeCookie,
} from './challenges.js'
import { requireInstanceAdmin, requireUser } from './middleware.js'
import type { UserService } from './service.js'
import { setSessionCookie } from './sessions.js'
import {
  FlowEndedError,
  type LoginDone,
  type LoginRequestContext,
  type SessionContext,
  type TwoFactorService,
} from './two-factor.js'

type Ctx = Context<AppEnv>

const noBody = z.strictObject({})
/** The two routes without any login take small bodies only. */
const PUBLIC_BODY_LIMIT = 64 * 1024

export function loginRequestContext(c: Ctx, config: Pick<Config, 'cookieSecure'>): LoginRequestContext {
  return {
    challenge: readChallengeCookie(c, config),
    userAgent: c.req.header('user-agent'),
    oldSession: c.get('sessionIdHash'),
  }
}

export function twoFactorRoutes(
  { config }: Pick<ServerDeps, 'config'>,
  s: { twoFactor: TwoFactorService; users: UserService },
) {
  const { twoFactor } = s

  const own = (c: Ctx): SessionContext => {
    const ctx = requireUser(c)
    const sid = c.get('sessionIdHash')
    if (!sid) throw new ApiError('unauthenticated', { message: 'Log in first.' })
    return { ctx, sid }
  }

  /** Runs a step that uses the challenge cookie and clears the cookie when the flow is over, well or not. */
  const lastStep = async <T>(c: Ctx, step: () => Promise<T>): Promise<T> => {
    try {
      const result = await step()
      if (readChallengeCookie(c, config)) clearChallengeCookie(c, config)
      return result
    } catch (err) {
      if (err instanceof FlowEndedError) clearChallengeCookie(c, config)
      throw err
    }
  }

  const login = async <T extends LoginDone>(c: Ctx, step: (req: LoginRequestContext) => Promise<T>) => {
    const done = await lastStep(c, () => step(loginRequestContext(c, config)))
    setSessionCookie(c, config, done.sid)
    return done
  }

  const withOptions = <T>(c: Ctx, r: { options: T; issued: IssuedChallenge }): { options: T } => {
    setChallengeCookie(c, config, r.issued.cookie)
    return { options: r.options }
  }

  const publicBodyLimit = bodyLimit({
    maxSize: PUBLIC_BODY_LIMIT,
    onError: (c) =>
      errorResponse(c as Ctx, 'payload_too_large', { message: 'The request body is too large.' }),
  })

  return (
    new Hono<AppEnv>()
      // ---- the second step of a login ----
      .post('/auth/login/totp', async (c) => {
        const { code } = await readJson(c, totpCodeRequest)
        const { user } = await login(c, (req) => twoFactor.loginTotp(req, code))
        return c.json({ user } satisfies LoginCompleteResponse)
      })
      .post('/auth/login/recovery', async (c) => {
        const { code } = await readJson(c, recoveryCodeRequest)
        const { user, left } = await login(c, (req) => twoFactor.loginRecovery(req, code))
        return c.json({ user, recovery_codes_left: left } satisfies RecoveryLoginResponse)
      })
      .post('/auth/login/passkey/options', async (c) => {
        await readJson(c, noBody)
        try {
          const options = await twoFactor.loginPasskeyOptions(readChallengeCookie(c, config))
          return c.json({ options } satisfies PasskeyRequestOptionsResponse)
        } catch (err) {
          if (err instanceof FlowEndedError) clearChallengeCookie(c, config)
          throw err
        }
      })
      .post('/auth/login/passkey', async (c) => {
        const { response } = await readJson(c, passkeyAssertionRequest)
        const { user } = await login(c, (req) => twoFactor.loginPasskey(req, response))
        return c.json({ user } satisfies LoginCompleteResponse)
      })

      // ---- login without a password ----
      .post('/auth/passkey/options', publicBodyLimit, async (c) => {
        await readJson(c, noBody)
        const r = await twoFactor.passkeyLoginOptions(readChallengeCookie(c, config))
        return c.json(withOptions(c, r) satisfies PasskeyRequestOptionsResponse)
      })
      .post('/auth/passkey', publicBodyLimit, async (c) => {
        const { response } = await readJson(c, passkeyAssertionRequest)
        const { user } = await login(c, (req) => twoFactor.passkeyLogin(req, response))
        return c.json({ user } satisfies LoginCompleteResponse)
      })

      // ---- the own account ----
      .get('/me/two-factor', async (c) => c.json(await twoFactor.status(own(c))))
      .post('/me/two-factor/reauth/passkey/options', async (c) => {
        const who = own(c)
        await readJson(c, noBody)
        const r = await twoFactor.reauthPasskeyOptions(who, readChallengeCookie(c, config))
        return c.json(withOptions(c, r) satisfies PasskeyRequestOptionsResponse)
      })
      .post('/me/two-factor/reauth', async (c) => {
        const who = own(c)
        const body = await readJson(c, reauthRequest)
        return c.json(await lastStep(c, () => twoFactor.reauth(who, body, readChallengeCookie(c, config))))
      })
      .post('/me/two-factor/totp/setup', async (c) => {
        const who = own(c)
        await readJson(c, noBody)
        return c.json(await twoFactor.setupTotp(who))
      })
      .post('/me/two-factor/totp/confirm', async (c) => {
        const who = own(c)
        const { code } = await readJson(c, totpCodeRequest)
        return c.json(await twoFactor.confirmTotp(who, code))
      })
      .delete('/me/two-factor/totp', async (c) => {
        const two_factor = await twoFactor.removeTotp(own(c))
        return c.json({ two_factor } satisfies TwoFactorChangeResponse)
      })
      .post('/me/two-factor/passkeys/options', async (c) => {
        const who = own(c)
        await readJson(c, noBody)
        const r = await twoFactor.passkeyOptions(who, readChallengeCookie(c, config))
        return c.json(withOptions(c, r) satisfies PasskeyCreationOptionsResponse)
      })
      .post('/me/two-factor/passkeys', async (c) => {
        const who = own(c)
        const body = await readJson(c, passkeyAddRequest)
        const added = await lastStep(c, () => twoFactor.addPasskey(who, body, readChallengeCookie(c, config)))
        return c.json(added, 201)
      })
      .delete('/me/two-factor/passkeys/:id', async (c) => {
        const who = own(c)
        const two_factor = await twoFactor.removePasskey(who, uuidOr404(c.req.param('id')))
        return c.json({ two_factor } satisfies TwoFactorChangeResponse)
      })
      .post('/me/two-factor/recovery-codes', async (c) => {
        const who = own(c)
        await readJson(c, noBody)
        return c.json(await twoFactor.newRecoveryCodes(who))
      })

      // ---- instance admins ----
      .delete('/users/:id/two-factor', async (c) => {
        requireInstanceAdmin(c)
        const id = uuidOr404(c.req.param('id'))
        await twoFactor.removeForUser(own(c), id)
        return c.json(await s.users.get(id))
      })
      .get('/two-factor/policy', async (c) => {
        requireInstanceAdmin(c)
        return c.json({ policy: await twoFactor.policy() } satisfies TwoFactorPolicyJson)
      })
      .put('/two-factor/policy', async (c) => {
        const ctx = requireInstanceAdmin(c)
        const { policy } = await readJson(c, twoFactorPolicyRequest)
        return c.json({ policy: await twoFactor.setPolicy(ctx, policy) } satisfies TwoFactorPolicyJson)
      })
  )
}
