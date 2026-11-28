/**
 * What a full restore (restore.ts) and a one-click update (modules/update) share: the app's background work to
 * stop and start again, the `other_instances` check, a short safe error text and the atomic state-file write.
 */
import { randomBytes } from 'node:crypto'
import { rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { sql } from 'drizzle-orm'
import { appApplicationName } from '../../db/client.js'
import type { DbOrTx } from '../../lib/db.js'
import { ApiError } from '../../lib/errors.js'
import { FILE_MODE } from './catalog.js'
import { PgToolError } from './pgtools.js'

/** The background work of this process (wired in src/app.ts). */
export interface BackgroundHost {
  /** Stop the scheduler and the export task runner (each waits for its running work). */
  stopBackground(): Promise<void>
  /** Close every MCP session. */
  closeSessions(): void
  /** Start the scheduler (when it ran before) and the export task runner again. */
  startBackground(): Promise<void>
}

/**
 * 409 `other_instances` when another Spoor process is connected to this database. `forWhat` names the
 * operation in the hint ("the restore needs the database to itself").
 */
export async function assertNoOtherInstances(db: DbOrTx, forWhat = 'the restore'): Promise<void> {
  const res = await db.execute<{ n: number }>(
    sql`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid()
          AND application_name LIKE 'spoor:%' AND application_name <> ${appApplicationName()}`,
  )
  const n = Number(res.rows[0]?.n ?? 0)
  if (n > 0) {
    throw new ApiError('other_instances', {
      message: `Other Spoor instances are connected to the database (${n} connection(s)).`,
      hint: `Stop every other Spoor container first; ${forWhat} needs the database to itself.`,
      details: { count: n },
    })
  }
}

/** A short, safe message for a status (no stack, at most one line of a tool's stderr). */
export function shortError(err: unknown): string {
  // psql: the server's ERROR line, not the CONTEXT line that follows it
  if (err instanceof PgToolError) {
    const line = /^(?:psql:[^\n]*?)?ERROR:\s+(.+)$/m.exec(err.stderr)?.[1]
    if (line) return `${err.tool}: ${line}`.slice(0, 300)
  }
  const msg =
    err instanceof ApiError
      ? (err.publicMessage ?? err.message)
      : err instanceof Error
        ? err.message
        : String(err)
  return (msg.split('\n')[0] ?? '').slice(0, 300)
}

/** Atomic write of `<root>/<name>` as JSON: a sibling temp file (0600), then rename. */
export async function writeJsonFileAtomic(root: string, name: string, value: unknown): Promise<void> {
  const tmp = join(root, `.${name}.${randomBytes(6).toString('hex')}`)
  try {
    await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: FILE_MODE, flag: 'wx' })
    await rename(tmp, join(root, name))
  } catch (err) {
    await rm(tmp, { force: true })
    throw err
  }
}
