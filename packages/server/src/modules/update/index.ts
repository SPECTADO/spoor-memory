/**
 * Update module (0.9, operations.md section 7): the one-click update of the instance itself. The Docker work is
 * done by the optional `updater` compose service (src/updater, which never imports this module); here are the
 * server's client of it, the run with its backup and maintenance gate, and the routes (instance admins, cookie
 * only; api.md section 10.4):
 *
 *   GET  /status/update         the newest release (the update check), whether the updater can install it, the last run
 *   POST /status/update/start   {version}: 202 and the run in the background (service.ts lists the refusals)
 *   GET  /status/update/run     the run; answers while the update's maintenance gate is on
 *
 *   client.ts    `createUpdaterClient`: the UpdaterPort over HTTP (bound as `ports.updater` in src/runtime.ts)
 *   service.ts   UpdateService: start, the background run, update-state.json, what a later start resolves
 *
 * Wiring (src/app.ts): `createUpdateModule(deps, { backup, gate, host })` with the backup service, the restore's
 * maintenance gate and its background host; `api.route('/', update.routes)`; src/index.ts calls
 * `update.service.resolveAtBoot()` after startup and `update.service.close()` on shutdown.
 */
import { updateStartRequest } from '@spoor/shared'
import { type Context, Hono } from 'hono'
import type { ServerDeps } from '../../lib/deps.js'
import { readJson } from '../../lib/validate.js'
import type { AppEnv } from '../../types.js'
import { requireInstanceAdmin, type UserContext } from '../auth/index.js'
import { type UpdateLinks, UpdateService, type UpdateServiceOptions } from './service.js'

export {
  createUpdaterClient,
  UPDATER_PROTOCOL,
  UPDATER_START_TIMEOUT_MS,
  UPDATER_TIMEOUT_MS,
  type UpdaterClientOptions,
} from './client.js'
export {
  readUpdateState,
  UPDATE_STATE_FILE,
  type UpdateLinks,
  UpdateService,
  type UpdateServiceOptions,
  type UpdateStateFile,
  updateErrorText,
  writeUpdateState,
} from './service.js'

function admin(c: Context<AppEnv>): UserContext {
  const ctx = requireInstanceAdmin(c)
  c.header('Cache-Control', 'no-store')
  return ctx
}

export function createUpdateModule(deps: ServerDeps, links: UpdateLinks, opts: UpdateServiceOptions = {}) {
  const service = new UpdateService(deps, links, opts)
  const routes = new Hono<AppEnv>()
    // the web shell's update notice: the cached update check, the updater's answer (cached 60 s), the last run
    .get('/status/update', async (c) => {
      admin(c)
      return c.json(await service.view())
    })
    .get('/status/update/run', async (c) => {
      admin(c)
      return c.json({ run: await service.run() })
    })
    .post('/status/update/start', async (c) => {
      const ctx = admin(c)
      const body = await readJson(c, updateStartRequest)
      return c.json(await service.start(ctx, body.version), 202)
    })
  return { name: 'update', service, routes }
}

export type UpdateModule = ReturnType<typeof createUpdateModule>
