/**
 * Cookie routes of project links, mounted at /api/v1 (project-links.md, api.md section 4.5). The URL's project is
 * the consumer for `POST /links`, the provider for approve, reject, PATCH and the token routes, and either side
 * for DELETE. Parsing and status codes only; the rules are in the service.
 */
import { linkPatchBody, linkRequestBody } from '@spoor/shared'
import { Hono } from 'hono'
import type { ServerDeps } from '../../lib/deps.js'
import { readJson, uuidOr404 } from '../../lib/validate.js'
import type { AppEnv } from '../../types.js'
import { requireUser } from '../auth/index.js'
import { loadProjectAccess } from '../projects/index.js'
import type { LinkService } from './service.js'

export function linkRoutes(deps: ServerDeps, links: LinkService) {
  const access = (c: Parameters<typeof requireUser>[0]) =>
    loadProjectAccess(deps.db, requireUser(c), c.req.param('slug') ?? '')

  return new Hono<AppEnv>()
    .get('/projects/:slug/links', async (c) => c.json(await links.list(await access(c))))
    .get('/projects/:slug/linked', async (c) => c.json(await links.linked(await access(c))))
    .post('/projects/:slug/links', async (c) => {
      const a = await access(c)
      const body = await readJson(c, linkRequestBody)
      const out = await links.request(a, body)
      return c.json({ link: out.link }, out.status)
    })
    .post('/projects/:slug/links/:id/approve', async (c) =>
      c.json(await links.approve(await access(c), uuidOr404(c.req.param('id')))),
    )
    .post('/projects/:slug/links/:id/reject', async (c) =>
      c.json(await links.reject(await access(c), uuidOr404(c.req.param('id')))),
    )
    .patch('/projects/:slug/links/:id', async (c) => {
      const a = await access(c)
      const body = await readJson(c, linkPatchBody)
      return c.json(await links.setWriteMode(a, uuidOr404(c.req.param('id')), body.write_mode))
    })
    .delete('/projects/:slug/links/:id', async (c) => {
      await links.revoke(await access(c), uuidOr404(c.req.param('id')))
      return c.body(null, 204)
    })
    .get('/projects/:slug/links/:id/tokens', async (c) =>
      c.json(await links.tokens(await access(c), uuidOr404(c.req.param('id')))),
    )
    .put('/projects/:slug/links/:id/tokens/:tokenId', async (c) =>
      c.json(
        await links.approveToken(
          await access(c),
          uuidOr404(c.req.param('id')),
          uuidOr404(c.req.param('tokenId')),
        ),
      ),
    )
    .delete('/projects/:slug/links/:id/tokens/:tokenId', async (c) => {
      await links.removeToken(
        await access(c),
        uuidOr404(c.req.param('id')),
        uuidOr404(c.req.param('tokenId')),
      )
      return c.body(null, 204)
    })
}
