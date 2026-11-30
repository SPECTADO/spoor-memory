/**
 * Live-session routes (api.md sections 4.1 and 7.4). Bearer surface (mounted at /p/:slug/api): `POST /live`,
 * one event of the CLI reporter, any role, answered 204. Cookie surface (mounted at /api/v1):
 * `GET /projects/:slug/live` for every member of the project, and `GET /live` (`?all=1`): the same for every project
 * the caller may read live sessions in.
 */
import { LIVE_BODY_MAX, liveEventSchema } from '@spoor/shared'
import { Hono } from 'hono'
import type { ServerDeps } from '../../lib/deps.js'
import { ApiError, invalidInput } from '../../lib/errors.js'
import type { AppEnv } from '../../types.js'
import { requireBearer, requireUser } from '../auth/index.js'
import { loadProjectAccess } from '../projects/index.js'
import type { LiveService } from './service.js'

const tooLarge = () =>
  new ApiError('payload_too_large', { message: `A live event is at most ${LIVE_BODY_MAX} bytes.` })

/** Mounted under `/p/:slug/api` after the bearer guards. Not written to the request log (it is not a memory access). */
export function liveBearerRoutes(live: LiveService) {
  return new Hono<AppEnv>().post('/live', async (c) => {
    const auth = requireBearer(c)
    if (Number(c.req.header('content-length') ?? 0) > LIVE_BODY_MAX) throw tooLarge()
    const text = await c.req.text()
    if (Buffer.byteLength(text) > LIVE_BODY_MAX) throw tooLarge()
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      throw new ApiError('invalid_input', { message: 'The request body is not valid JSON.' })
    }
    const parsed = liveEventSchema.safeParse(raw)
    if (!parsed.success) throw invalidInput(parsed.error)
    await live.report(auth, parsed.data)
    return c.body(null, 204)
  })
}

export function liveRoutes(deps: ServerDeps, live: LiveService) {
  return new Hono<AppEnv>()
    .get('/projects/:slug/live', async (c) => {
      const a = await loadProjectAccess(deps.db, requireUser(c), c.req.param('slug') ?? '')
      a.assert('live.read')
      c.header('Cache-Control', 'no-store')
      return c.json(await live.read(a.project))
    })
    .get('/live', async (c) => {
      const ctx = requireUser(c)
      c.header('Cache-Control', 'no-store')
      return c.json(await live.readAll(ctx, c.req.query('all') === '1'))
    })
}
