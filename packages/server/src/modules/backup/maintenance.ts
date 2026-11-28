/**
 * The maintenance gate of a full restore (ADR-0039, api.md section 13) and of a one-click update (0.9): while
 * it is on, every route except `GET /healthz` (registered before this middleware, so it never gets here) and
 * `GET /api/v1/backups/restore-status` answers 503 `maintenance` with `Retry-After: 5`, JSON on API routes and
 * text elsewhere. Requests in flight are counted so the restore or the update can wait for them (`drain`).
 *
 * While the gate is on, restore-status is answered here, before the `/api/v1` guards: the session lookup would
 * read the database that is being replaced, and every session ends with the restore anyway. That answer is the
 * redacted one (no backup ids, no error text) for every caller.
 *
 * An update leaves the database alone, so while the gate is on for one, three things go on to their routes:
 * - `GET /api/v1/status/update/run`, which keeps the session and instance-admin guards: the admin who started
 *   the update sees the backup name and the error;
 * - the web app's own files (every GET outside `/api/` and `/p/`), and
 * - `GET /api/v1/me`, which the web app needs to start at all.
 * With these a page load in the middle of an update (a reload, another device) gets the app and its progress
 * dialog instead of the bare word "maintenance". Everything else stays 503; nothing that is let through writes
 * anything the pre-update backup would miss, beyond a session's last-seen time.
 */
import type { RestoreStatusJson } from '@spoor/shared'
import type { MiddlewareHandler } from 'hono'
import { errorResponse } from '../../lib/errors.js'
import type { AppEnv } from '../../types.js'

export const RESTORE_STATUS_PATH = '/api/v1/backups/restore-status'
export const UPDATE_RUN_PATH = '/api/v1/status/update/run'
export const ME_PATH = '/api/v1/me'
/** Paths the server answers itself; any other GET is a file of the web app (src/app.ts). */
const serverOwned = (p: string) => p.startsWith('/api/') || p === '/api' || p.startsWith('/p/')
export const MAINTENANCE_RETRY_AFTER_S = 5

/** What the gate is on for; it picks the 503 text. */
export type MaintenanceReason = 'restore' | 'update'

const MAINTENANCE_TEXT: Record<MaintenanceReason, { message: string; hint: string }> = {
  restore: {
    message: 'A full restore is running; Spoor is back in a few minutes.',
    hint: `Retry after ${MAINTENANCE_RETRY_AFTER_S} seconds. Everyone logs in again afterwards.`,
  },
  update: {
    message: 'An update is running; Spoor is back in a few minutes.',
    hint: `Retry after ${MAINTENANCE_RETRY_AFTER_S} seconds.`,
  },
}

/** What anyone may see of a running restore (no ids, no error text). */
export function redactRestoreStatus(s: RestoreStatusJson): RestoreStatusJson {
  return { ...s, backup_id: null, pre_restore_backup_id: null, error: null }
}

export class MaintenanceGate {
  #on = false
  #reason: MaintenanceReason = 'restore'
  #inFlight = 0
  #waiters: (() => void)[] = []

  get on(): boolean {
    return this.#on
  }

  /** What the gate is on for (meaningful while `on`). */
  get reason(): MaintenanceReason {
    return this.#reason
  }

  /** Requests being handled right now (the two status routes and /healthz are not counted). */
  get inFlight(): number {
    return this.#inFlight
  }

  enable(reason: MaintenanceReason = 'restore'): void {
    this.#reason = reason
    this.#on = true
  }

  disable(): void {
    this.#on = false
  }

  /**
   * Wait until no request is in flight, at most `timeoutMs`. Resolves true when drained, false on timeout (the
   * restore goes on: its `lock_timeout` then fails it cleanly if a straggler still holds a lock; an update
   * goes on too: a straggler's write may then be missing from the pre-update backup).
   */
  drain(timeoutMs: number): Promise<boolean> {
    if (this.#inFlight === 0) return Promise.resolve(true)
    return new Promise<boolean>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        resolve(true)
      }
      const timer = setTimeout(() => {
        this.#waiters = this.#waiters.filter((w) => w !== done)
        resolve(false)
      }, timeoutMs)
      timer.unref?.()
      this.#waiters.push(done)
    })
  }

  #leave(): void {
    this.#inFlight--
    if (this.#inFlight === 0) {
      const waiters = this.#waiters
      this.#waiters = []
      for (const w of waiters) w()
    }
  }

  /** The app-wide middleware; `status` gives the restore status for the redacted restore-status answer. */
  middleware(status: () => Promise<RestoreStatusJson>): MiddlewareHandler<AppEnv> {
    return async (c, next) => {
      const isGet = c.req.method === 'GET'
      const isStatus = c.req.path === RESTORE_STATUS_PATH && isGet
      const isUpdateRun = c.req.path === UPDATE_RUN_PATH && isGet
      const isWebApp = (isGet || c.req.method === 'HEAD') && !serverOwned(c.req.path)
      if (this.#on) {
        if (isStatus) {
          c.header('Cache-Control', 'no-store')
          return c.json(redactRestoreStatus(await status()))
        }
        // the database is untouched by an update: the route's own guards (session, instance admin) decide
        if (isUpdateRun && this.#reason === 'update') return next()
        // so is the web app that shows it: its files, and the one call it cannot start without
        if (this.#reason === 'update' && (isWebApp || (c.req.path === ME_PATH && isGet))) return next()
        c.header('Retry-After', String(MAINTENANCE_RETRY_AFTER_S))
        if (c.req.path.startsWith('/api/') || c.req.path.startsWith('/p/')) {
          return errorResponse(c, 'maintenance', MAINTENANCE_TEXT[this.#reason])
        }
        return c.text('maintenance', 503)
      }
      // the status routes are polled during the drain and must not hold it up
      if (isStatus || isUpdateRun) return next()
      this.#inFlight++
      try {
        await next()
      } finally {
        this.#leave()
      }
    }
  }
}
