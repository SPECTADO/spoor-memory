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

const LINE_END = /[\n\r\u2028\u2029]/
const SPACE = /\s/

/**
 * The message of the first `ERROR:` line (also after a `psql:<file>:<line>:` prefix). Same result as
 * `/^(?:psql:[^\n]*?)?ERROR:\s+(.+)$/m.exec(stderr)?.[1]`, whose retries from each `\r`-separated line start
 * were quadratic.
 */
function psqlError(stderr: string): string | undefined {
  const s = stderr
  const texts = new Map<number, string | undefined>()
  const textAt = (q: number) => {
    if (!texts.has(q)) texts.set(q, errorText(s, q + 6))
    return texts.get(q)
  }
  // the first `ERROR:` with a text at or after the last asked index (asked indexes only grow); -1 for none
  let good: number | undefined
  const firstGood = (from: number) => {
    if (good !== undefined && (good < 0 || good >= from)) return good
    good = s.indexOf('ERROR:', from)
    while (good >= 0 && textAt(good) === undefined) good = s.indexOf('ERROR:', good + 1)
    return good
  }
  let nl = -1 // the first `\n` at or after the current line start
  for (let p = 0; p <= s.length; p++) {
    if (p > 0 && !LINE_END.test(s[p - 1] as string)) continue
    if (s.startsWith('ERROR:', p)) {
      const text = textAt(p)
      if (text !== undefined) return text
    } else if (s.startsWith('psql:', p)) {
      if (nl < p) {
        nl = s.indexOf('\n', p)
        if (nl < 0) nl = s.length
      }
      const q = firstGood(p + 5)
      if (q >= 0 && q < nl) return textAt(q)
    }
  }
  return undefined
}

/** What `\s+(.+)$` captures at `from`: the rest of the line after the blanks, or undefined. */
function errorText(s: string, from: number): string | undefined {
  let i = from
  while (i < s.length && SPACE.test(s[i] as string)) i++
  if (i === from) return undefined
  // blanks up to the end: `\s+` gives back characters until `.+` can start on one that is not a line end
  if (i === s.length) {
    i = s.length - 1
    while (i > from && LINE_END.test(s[i] as string)) i--
    if (i === from) return undefined
  }
  let end = i
  while (end < s.length && !LINE_END.test(s[end] as string)) end++
  return s.slice(i, end)
}

/** A short, safe message for a status (no stack, at most one line of a tool's stderr). */
export function shortError(err: unknown): string {
  // psql: the server's ERROR line, not the CONTEXT line that follows it
  if (err instanceof PgToolError) {
    const line = psqlError(err.stderr)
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
