import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  HANDLE_PREFIX_SLUGS,
  LINK_STATUSES as SHARED_LINK_STATUSES,
  LINK_WRITE_MODES as SHARED_MODES,
} from '@spoor/shared'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { pgError } from '../lib/db.js'
import { DEFAULT_MIGRATIONS_DIR, runMigrations } from './migrate.js'
import { LINK_STATUSES, LINK_WRITE_MODES } from './schema.js'

// Migration 0017 (project links, 0.11) on a database migrated to 0015 with data: the reserved-slug clash check
// stops the migration with a message that names the projects; once they are renamed it passes. A scratch
// database of its own; skips cleanly without DATABASE_URL, and when the test user cannot create a database.
const url = process.env.DATABASE_URL

interface Journal {
  entries: { idx: number; tag: string }[]
}

function migrationsUpTo(lastTag: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'spoor-migrations-'))
  cpSync(DEFAULT_MIGRATIONS_DIR, dir, { recursive: true })
  const path = join(dir, 'meta', '_journal.json')
  const journal = JSON.parse(readFileSync(path, 'utf8')) as Journal
  const end = journal.entries.findIndex((e) => e.tag === lastTag)
  if (end === -1) throw new Error(`no journal entry ${lastTag}`)
  journal.entries = journal.entries.slice(0, end + 1)
  writeFileSync(path, JSON.stringify(journal))
  return dir
}

describe('schema.ts mirrors @spoor/shared (links)', () => {
  it('link statuses and write modes', () => {
    expect([...LINK_STATUSES]).toEqual([...SHARED_LINK_STATUSES])
    expect([...LINK_WRITE_MODES]).toEqual([...SHARED_MODES])
  })
})

describe.skipIf(!url)('migration 0017 on a database with 0015 and data', () => {
  const SCRATCH = 'spoor_migrate_0017_scratch_test'
  const scratchUrl = () => {
    const u = new URL(url as string)
    u.pathname = `/${SCRATCH}`
    return u.toString()
  }
  let canCreate = true
  let db: pg.Client
  let dir: string

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url })
    await admin.connect()
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${SCRATCH}" WITH (FORCE)`)
      await admin.query(`CREATE DATABASE "${SCRATCH}"`)
    } catch {
      canCreate = false
      console.warn('[migrate-0017.integration] skipped: the test user cannot create a database')
      return
    } finally {
      await admin.end()
    }
    dir = migrationsUpTo('0015_embedding_providers')
    await runMigrations({ databaseUrl: scratchUrl(), migrateUrl: scratchUrl(), migrationsDir: dir })
    db = new pg.Client({ connectionString: scratchUrl() })
    await db.connect()
  }, 120_000)

  afterAll(async () => {
    await db?.end().catch(() => {})
    if (dir) rmSync(dir, { recursive: true, force: true })
    if (!canCreate) return
    const admin = new pg.Client({ connectionString: url })
    await admin.connect()
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${SCRATCH}" WITH (FORCE)`)
    } finally {
      await admin.end()
    }
  })

  it('stops while a project holds a reserved slug, naming it, and passes once it is renamed', async () => {
    if (!canCreate) return
    const model = 'local:Xenova/multilingual-e5-small@q8/384'
    for (const slug of ['s', 'adr', 'keep']) {
      await db.query(
        "INSERT INTO projects (kind, slug, name, embedding_model) VALUES ('project', $1, $1, $2)",
        [slug, model],
      )
    }
    const failure = await runMigrations({ databaseUrl: scratchUrl(), migrateUrl: scratchUrl() }).then(
      () => undefined,
      (e: unknown) => e,
    )
    expect(failure).toBeDefined()
    expect(pgError(failure)?.message).toMatch(/slug\(s\) adr, s are reserved/)
    // the failed migration rolled back whole: no half-applied tables
    const none = await db.query("SELECT to_regclass('public.project_links') AS t")
    expect(none.rows[0]?.t).toBeNull()

    await db.query("UPDATE projects SET slug = slug || '-app' WHERE slug IN ('s', 'adr')")
    await runMigrations({ databaseUrl: scratchUrl(), migrateUrl: scratchUrl() })
    const slugs = await db.query<{ slug: string }>('SELECT slug FROM projects ORDER BY slug')
    expect(slugs.rows.map((r) => r.slug)).toEqual(['adr-app', 'keep', 's-app'])
  })

  it('the new CHECK pins the three handle-prefix slugs', async () => {
    if (!canCreate) return
    const def = await db.query<{ d: string }>(
      "SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'projects_slug_check'",
    )
    for (const slug of HANDLE_PREFIX_SLUGS) expect(def.rows[0]?.d).toContain(`'${slug}'`)
    await db.query('BEGIN')
    try {
      await expect(
        db.query(
          "INSERT INTO projects (kind, slug, name, embedding_model) VALUES ('project','shared','x','local:Xenova/multilingual-e5-small@q8/384')",
        ),
      ).rejects.toThrow(/projects_slug_check/)
    } finally {
      await db.query('ROLLBACK')
    }
  })
})
