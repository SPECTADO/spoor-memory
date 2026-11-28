import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { appApplicationName } from './client.js'

/** Extensions the schema needs (data-model.md section 1). */
export const REQUIRED_EXTENSIONS = ['vector', 'unaccent'] as const

/** `src/db/migrations` works from both src/ (tsx, vitest) and dist/ (tsc output sits next to src/). */
export const DEFAULT_MIGRATIONS_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../src/db/migrations',
)

export interface MigrateOptions {
  /** Runtime role (NOSUPERUSER). Runs the migrations so it owns every object. */
  databaseUrl: string
  /** Superuser, used only for CREATE EXTENSION. Unset: the extensions must already exist. */
  migrateUrl?: string
  migrationsDir?: string
  log?: (msg: string) => void
}

const quoteIdent = (s: string) => `"${s.replace(/"/g, '""')}"`

export class StartupError extends Error {}

/**
 * The database holds a migration this image does not know: a newer Spoor migrated it (an update that was
 * rolled back after its migration ran, or an older image started by hand). Nothing may be written then; the
 * server answers only /healthz and a help page (src/index.ts, operations.md section 7).
 */
export class SchemaNewerError extends StartupError {
  constructor(
    /** Migrations applied to the database, and how many this image ships. */
    readonly applied: number,
    readonly known: number,
  ) {
    super(
      `the database was migrated by a newer Spoor (${applied} migrations applied, this image knows ${known}). ` +
        'Start the newer image again, or restore the backup made before the update (operations guide, section 7).',
    )
    this.name = 'SchemaNewerError'
  }
}

/**
 * Throws `SchemaNewerError` when `drizzle.__drizzle_migrations` has a row newer than the newest migration of
 * `migrationsDir`. Read-only. drizzle's migrator compares the same two numbers (the newest applied `created_at`
 * against each journal `when`) and would silently apply nothing.
 */
export async function assertSchemaNotNewer(
  client: pg.Client,
  migrationsDir = DEFAULT_MIGRATIONS_DIR,
): Promise<void> {
  const exists = await client.query<{ ok: boolean }>(
    "SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS ok",
  )
  if (!exists.rows[0]?.ok) return
  const journal = JSON.parse(readFileSync(join(migrationsDir, 'meta', '_journal.json'), 'utf8')) as {
    entries: { when: number }[]
  }
  const newestKnown = journal.entries.reduce((max, e) => (e.when > max ? e.when : max), 0)
  const res = await client.query<{ n: number; newer: number }>(
    'SELECT count(*)::int AS n, count(*) FILTER (WHERE created_at > $1)::int AS newer FROM drizzle.__drizzle_migrations',
    [String(newestKnown)],
  )
  const row = res.rows[0]
  if (row && Number(row.newer) > 0) throw new SchemaNewerError(Number(row.n), journal.entries.length)
}

/** Connect with retries (deployment.md section 4 step 3: 30 attempts, 2 s apart). */
export async function connectWithRetry(
  url: string,
  attempts = 30,
  delayMs = 2000,
  log?: (m: string) => void,
) {
  for (let i = 1; ; i++) {
    const client = new pg.Client({ connectionString: url, application_name: appApplicationName() })
    try {
      await client.connect()
      return client
    } catch (err) {
      await client.end().catch(() => {})
      if (i >= attempts) throw err
      log?.(`database not reachable (attempt ${i}/${attempts}), retrying`)
      await new Promise((r) => setTimeout(r, delayMs))
    }
  }
}

async function installedExtensions(client: pg.Client): Promise<Set<string>> {
  const res = await client.query<{ extname: string }>('SELECT extname FROM pg_extension')
  return new Set(res.rows.map((r) => r.extname))
}

/** Step 4a: superuser creates the extensions, or the runtime connection verifies they exist. */
export async function ensureExtensions(opts: MigrateOptions, client?: pg.Client) {
  if (opts.migrateUrl) {
    const su = new pg.Client({ connectionString: opts.migrateUrl })
    await su.connect()
    try {
      for (const ext of REQUIRED_EXTENSIONS) await su.query(`CREATE EXTENSION IF NOT EXISTS ${ext}`)
      // drizzle's migrator runs `CREATE SCHEMA IF NOT EXISTS drizzle`, which Postgres ACL-checks (CREATE on the
      // database) before it looks for the schema. deploy/initdb/01-app-role.sh does not grant that, so grant it here.
      const runtimeRole = decodeURIComponent(new URL(opts.databaseUrl).username)
      if (runtimeRole) {
        await su.query(
          `GRANT CREATE ON DATABASE ${quoteIdent((await su.query('SELECT current_database() AS d')).rows[0].d)} TO ${quoteIdent(runtimeRole)}`,
        )
      }
    } finally {
      await su.end()
    }
    return
  }
  const own = client ?? new pg.Client({ connectionString: opts.databaseUrl })
  if (!client) await own.connect()
  try {
    const have = await installedExtensions(own)
    const missing = REQUIRED_EXTENSIONS.filter((e) => !have.has(e))
    if (missing.length > 0) {
      throw new StartupError(
        `missing Postgres extension(s): ${missing.join(', ')}. Run CREATE EXTENSION once as a superuser or set DATABASE_MIGRATE_URL.`,
      )
    }
  } finally {
    if (!client) await own.end()
  }
}

/** "already exists, skipping" from drizzle's own `CREATE … IF NOT EXISTS` on every start: not worth a log line. */
const SKIP_NOTICE_CODES = new Set(['42P06', '42P07'])

/**
 * Forwards a migration's `RAISE NOTICE` to the startup log (operations.md: migration 0004 reports its slug
 * backfill this way). pg drops notices that have no listener.
 */
export function migrationNoticeLogger(log: (msg: string) => void) {
  return (n: { message?: string; code?: string }) => {
    if (n.code && SKIP_NOTICE_CODES.has(n.code)) return
    log(`migration notice: ${n.message ?? ''}`)
  }
}

/**
 * Startup migration (deployment.md section 4 step 4): extensions via DATABASE_MIGRATE_URL, then drizzle
 * `migrate()` as the DATABASE_URL role on ONE dedicated client holding a session advisory lock (a lock taken
 * through a pool could be released on another connection and leak, blocking a second container).
 *
 * Before anything is written, the schema-newer guard: a database that a newer Spoor migrated throws
 * `SchemaNewerError` (no extension, no grant, no migration). A full restore's startup steps come through here
 * as well.
 */
export async function runMigrations(opts: MigrateOptions): Promise<void> {
  const log = opts.log ?? (() => {})
  const client = await connectWithRetry(opts.databaseUrl, 30, 2000, log)
  client.on('notice', migrationNoticeLogger(log))
  try {
    await assertSchemaNotNewer(client, opts.migrationsDir)
    await ensureExtensions(opts)
    log('extensions ok')
    await client.query("SELECT pg_advisory_lock(hashtext('spoor-migrate'))")
    try {
      const db = drizzle(client, { casing: 'snake_case' })
      await migrate(db, { migrationsFolder: opts.migrationsDir ?? DEFAULT_MIGRATIONS_DIR })
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtext('spoor-migrate'))").catch(() => {})
    }
  } finally {
    await client.end().catch(() => {})
  }
  log('migrations ok')
}
