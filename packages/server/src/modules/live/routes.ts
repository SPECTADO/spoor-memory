/**
 * Live-session routes (api.md sections 4.1 and 7.4). Bearer surface (mounted at /p/:slug/api): `POST /live`,
 * one event of the CLI reporter, any role, answered 204. Cookie surface (mounted at /api/v1):
 * `GET /projects/:slug/live` for every member of the project, `GET /projects/:slug/live/:sessionId/events` (0.11, the
 * timeline of one session), and `GET /live` (`?all=1`): the same for every project
 * the caller may read live sessions in.
 */
import { LIVE_BODY_MAX, LIVE_SESSION_HEADER, liveEventSchema } from '@spoor/shared'
import type { MiddlewareHandler } from 'hono'
import { Hono } from 'hono'
import { z } from 'zod'
import type { ServerDeps } from '../../lib/deps.js'
import { ApiError, invalidInput } from '../../lib/errors.js'
import type { AppEnv } from '../../types.js'
import { requireBearer, requireUser } from '../auth/index.js'
import { loadProjectAccess } from '../projects/index.js'
import type { LiveService } from './service.js'

const eventsQuery = z.object({
  /** An event id (Postgres bigint, kept below 2^53); absent = from the oldest stored event. */
  after: z
    .string()
    .regex(/^\d{1,15}$/, 'after is an event id')
    .transform(Number)
    .optional(),
})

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

/**
 * Mounted on `/p/:slug/api` after the bearer guards and the request log: once `GET /context` or `GET /recall` has
 * answered 200 with a `Spoor-Session` header, tell the live service what was injected (items and `chars / 4`
 * tokens). The header is read here only; it is not part of the request-log row. Never fails the request.
 */
export function liveAttribution(live: LiveService): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    await next()
    const header = c.req.header(LIVE_SESSION_HEADER)
    if (header === undefined || c.req.method !== 'GET' || c.res.status !== 200) return
    const path = c.req.path
    const via = path.endsWith('/context') ? 'digest' : path.endsWith('/recall') ? 'recall' : null
    if (via === null) return
    try {
      const text = await c.res.clone().text()
      const items = c.get('requestNote')?.handles?.length ?? 0
      await live.inject(requireBearer(c), header, via, items, Math.ceil(text.length / 4))
    } catch {
      // attribution is best effort
    }
  }
}

export function liveRoutes(deps: ServerDeps, live: LiveService) {
  return new Hono<AppEnv>()
    .get('/projects/:slug/live', async (c) => {
      const a = await loadProjectAccess(deps.db, requireUser(c), c.req.param('slug') ?? '')
      a.assert('live.read')
      c.header('Cache-Control', 'no-store')
      return c.json(await live.read(a.project))
    })
    .get('/projects/:slug/live/:sessionId/events', async (c) => {
      const a = await loadProjectAccess(deps.db, requireUser(c), c.req.param('slug') ?? '')
      a.assert('live.read')
      const q = eventsQuery.safeParse({ after: c.req.query('after') })
      if (!q.success) throw invalidInput(q.error)
      c.header('Cache-Control', 'no-store')
      return c.json(await live.readEvents(a.project, c.req.param('sessionId') ?? '', q.data.after ?? null))
    })
    .get('/live', async (c) => {
      const ctx = requireUser(c)
      c.header('Cache-Control', 'no-store')
      return c.json(await live.readAll(ctx, c.req.query('all') === '1'))
    })
}
