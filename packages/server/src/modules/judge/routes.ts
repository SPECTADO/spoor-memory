/**
 * `/api/v1/judge/*` (docs/design/api.md section 4.7): the AI judge's provider, budget, test and usage.
 *
 * - Every route but `GET /judge/status` needs `judge.manage` (instance admins). Cookie only: the `/api/v1` guards
 *   refuse an Authorization header, and the global `originCheck` refuses a cross-origin write. No MCP tool.
 * - `GET /judge/status` is for any signed-in user (a project admin's switch needs it): whether a provider is usable and
 *   where item text would go (kind and host).
 * - Responses are `Cache-Control: no-store`. The key is write-only: no response carries it or its ciphertext.
 * - "Test" shares the embedding admin limiter's rules: one at a time and 10 a minute per admin.
 */
import { judgeProviderPutRequest, judgeSettingsPutRequest, judgeTestRequest } from '@spoor/shared'
import { type Context, Hono } from 'hono'
import type { ServerDeps } from '../../lib/deps.js'
import { readJson } from '../../lib/validate.js'
import type { AppEnv } from '../../types.js'
import {
  assertCan,
  requireInstanceAdmin,
  requireUser,
  type UserContext,
  webPrincipal,
} from '../auth/index.js'
import { ProbeLimiter } from '../search/embedding-routes.js'
import type { JudgeService } from './service.js'

function admin(c: Context<AppEnv>): UserContext {
  const ctx = requireInstanceAdmin(c)
  assertCan(webPrincipal(ctx.user, null), 'judge.manage')
  c.header('Cache-Control', 'no-store')
  return ctx
}

export function judgeRoutes(
  _deps: ServerDeps,
  service: JudgeService,
  limiter: ProbeLimiter = new ProbeLimiter(),
) {
  return new Hono<AppEnv>()
    .get('/judge/status', async (c) => {
      requireUser(c)
      c.header('Cache-Control', 'no-store')
      return c.json(await service.status())
    })
    .get('/judge', async (c) => {
      admin(c)
      return c.json(await service.getConfig())
    })
    .put('/judge/provider', async (c) => {
      const ctx = admin(c)
      const body = await readJson(c, judgeProviderPutRequest)
      return c.json({ provider: await service.putProvider(ctx, body) })
    })
    .put('/judge/settings', async (c) => {
      const ctx = admin(c)
      const body = await readJson(c, judgeSettingsPutRequest)
      return c.json({ settings: await service.putSettings(ctx, body) })
    })
    .post('/judge/test', async (c) => {
      const ctx = admin(c)
      const body = await readJson(c, judgeTestRequest)
      const release = limiter.acquire(ctx.user.id)
      try {
        return c.json(await service.test(body))
      } finally {
        release()
      }
    })
}
