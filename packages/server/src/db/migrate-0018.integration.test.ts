import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_MIGRATIONS_DIR, runMigrations } from './migrate.js'

// Migration 0018 (cross-project edges, 0.11) on a database migrated to 0017 with data: dst_project_id is
// backfilled from dst_id, and the rewritten scope trigger lets an edge into another regular project through only
// for refines, supports and depends_on and only while an active link exists. A scratch database of its own;
// skips cleanly without DATABASE_URL, and when the test user cannot create a database.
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

describe.skipIf(!url)('migration 0018 on a database with 0017 and data', () => {
  const SCRATCH = 'spoor_migrate_0018_scratch_test'
  const scratchUrl = () => {
    const u = new URL(url as string)
    u.pathname = `/${SCRATCH}`
    return u.toString()
  }
  const model = 'local:Xenova/multilingual-e5-small@q8/384'
  let canCreate = true
  let db: pg.Client
  let dir: string
  const ids: Record<string, string> = {}

  const item = async (project: string, n: number) => {
    const r = await db.query<{ id: string }>(
      `INSERT INTO items (project_id, space, number, slug, title, type, confidence, status, created_by_label, updated_by_label)
       VALUES ($1, 'memories', $2, $3, $3, 'fact', 'medium', 'active', 't', 't') RETURNING id`,
      [project, n, `item-${n}`],
    )
    return (r.rows[0] as { id: string }).id
  }

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url })
    await admin.connect()
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${SCRATCH}" WITH (FORCE)`)
      await admin.query(`CREATE DATABASE "${SCRATCH}"`)
    } catch {
      canCreate = false
      console.warn('[migrate-0018.integration] skipped: the test user cannot create a database')
      return
    } finally {
      await admin.end()
    }
    dir = migrationsUpTo('0017_project_links')
    await runMigrations({ databaseUrl: scratchUrl(), migrateUrl: scratchUrl(), migrationsDir: dir })
    db = new pg.Client({ connectionString: scratchUrl() })
    await db.connect()
    const project = async (kind: string, slug: string) =>
      (
        await db.query<{ id: string }>(
          'INSERT INTO projects (kind, slug, name, embedding_model) VALUES ($1, $2, $2, $3) RETURNING id',
          [kind, slug, model],
        )
      ).rows[0]?.id as string
    ids.shared = await project('shared', '_shared')
    ids.acme = await project('project', 'acme')
    ids.billing = await project('project', 'billing')
    ids.sh1 = await item(ids.shared as string, 1)
    ids.a1 = await item(ids.acme as string, 1)
    ids.a2 = await item(ids.acme as string, 2)
    ids.b1 = await item(ids.billing as string, 1)
    const edge = (src: string, kind: string, dstId: string | null, project: string) =>
      db.query('INSERT INTO edges (project_id, src_id, kind, dst_ref, dst_id) VALUES ($1, $2, $3, $4, $5)', [
        project,
        src,
        kind,
        dstId ?? 'gone',
        dstId,
      ])
    await edge(ids.a1 as string, 'refines', ids.a2 as string, ids.acme as string)
    await edge(ids.a1 as string, 'supports', ids.sh1 as string, ids.acme as string)
    await edge(ids.a2 as string, 'wikilink', null, ids.acme as string)
    await runMigrations({ databaseUrl: scratchUrl(), migrateUrl: scratchUrl() })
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

  it('backfills dst_project_id for own and shared targets and leaves a dangling edge empty', async () => {
    if (!canCreate) return
    const rows = await db.query<{ kind: string; dst_project_id: string | null }>(
      'SELECT kind, dst_project_id FROM edges ORDER BY kind',
    )
    expect(rows.rows).toEqual([
      { kind: 'refines', dst_project_id: ids.acme },
      { kind: 'supports', dst_project_id: ids.shared },
      { kind: 'wikilink', dst_project_id: null },
    ])
  })

  it('the partial index covers only cross-project edges, and the column is a set-null foreign key', async () => {
    if (!canCreate) return
    const idx = await db.query<{ d: string }>(
      "SELECT indexdef AS d FROM pg_indexes WHERE indexname = 'edges_dst_project_idx'",
    )
    expect(idx.rows[0]?.d).toContain('dst_project_id <> project_id')
    const fk = await db.query<{ d: string }>(
      "SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'edges_dst_project_id_projects_id_fk'",
    )
    expect(fk.rows[0]?.d).toMatch(/ON DELETE SET NULL/)
  })

  it('the rewritten trigger: refused without an active link, allowed for three kinds with one', async () => {
    if (!canCreate) return
    const insert = async (kind: string) => {
      await db.query('SAVEPOINT s')
      try {
        await db.query(
          'INSERT INTO edges (project_id, src_id, kind, dst_ref, dst_id) VALUES ($1, $2, $3, $4, $5)',
          [ids.acme, ids.a1, kind, ids.b1, ids.b1],
        )
        return 'ok'
      } catch (e) {
        return (e as { code?: string }).code
      } finally {
        await db.query('ROLLBACK TO SAVEPOINT s')
      }
    }
    await db.query('BEGIN')
    try {
      expect(await insert('refines')).toBe('P0002')
      await db.query(
        "INSERT INTO project_links (consumer_id, provider_id, status) VALUES ($1, $2, 'active')",
        [ids.acme, ids.billing],
      )
      expect(await insert('refines')).toBe('ok')
      expect(await insert('depends_on')).toBe('ok')
      expect(await insert('conflicts_with')).toBe('SPL05')
      expect(await insert('supersedes')).toBe('SPL05')
      await db.query("UPDATE project_links SET status = 'revoked'")
      expect(await insert('supports')).toBe('P0002')
    } finally {
      await db.query('ROLLBACK')
    }
  })
})
