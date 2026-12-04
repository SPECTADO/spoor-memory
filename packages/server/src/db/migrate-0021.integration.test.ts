import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_MIGRATIONS_DIR, runMigrations } from './migrate.js'

// Migration 0021 (link suggestions and scan cursors, 0.11) on a database migrated to 0020 with data: the existing
// rows are untouched, and the new tables enforce one row per UNORDERED item pair, two different projects, the
// state values and the decided-at rule, and cascade with items and projects. A scratch database of its own; skips
// cleanly without DATABASE_URL, and when the test user cannot create a database.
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

describe.skipIf(!url)('migration 0021 on a database with 0020 and data', () => {
  const SCRATCH = 'spoor_migrate_0021_scratch_test'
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
  const suggest = (src: string, dst: string, sp: string, dp: string, state = 'open', decided = false) =>
    db.query(
      `INSERT INTO link_suggestions (src_id, dst_id, src_project_id, dst_project_id, cos, model, state, decided_at)
       VALUES ($1, $2, $3, $4, 0.8, $5, $6, $7)`,
      [src, dst, sp, dp, model, state, decided ? new Date() : null],
    )
  /** The statement must fail with this constraint (autocommit: a failed statement leaves nothing behind). */
  const refused = async (p: () => Promise<unknown>, constraint: string) => {
    const err = await p().then(
      () => undefined,
      (e: unknown) => e,
    )
    expect(err, 'the statement should have failed').toBeDefined()
    expect((err as { constraint?: string }).constraint).toBe(constraint)
  }

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url })
    await admin.connect()
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${SCRATCH}" WITH (FORCE)`)
      await admin.query(`CREATE DATABASE "${SCRATCH}"`)
    } catch {
      canCreate = false
      console.warn('[migrate-0021.integration] skipped: the test user cannot create a database')
      return
    } finally {
      await admin.end()
    }
    dir = migrationsUpTo('0020_link_egress_provider')
    await runMigrations({ databaseUrl: scratchUrl(), migrateUrl: scratchUrl(), migrationsDir: dir })
    db = new pg.Client({ connectionString: scratchUrl() })
    await db.connect()
    const project = async (slug: string) =>
      (
        await db.query<{ id: string }>(
          "INSERT INTO projects (kind, slug, name, embedding_model) VALUES ('project', $1, $1, $2) RETURNING id",
          [slug, model],
        )
      ).rows[0]?.id as string
    ids.acme = await project('acme')
    ids.billing = await project('billing')
    ids.a1 = await item(ids.acme as string, 1)
    ids.a2 = await item(ids.acme as string, 2)
    ids.b1 = await item(ids.billing as string, 1)
    await db.query(
      "INSERT INTO project_links (consumer_id, provider_id, status, embedding_egress_ack) VALUES ($1, $2, 'active', true)",
      [ids.acme, ids.billing],
    )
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

  it('creates both tables empty and leaves the existing rows alone', async () => {
    if (!canCreate) return
    for (const t of ['link_suggestions', 'link_scan_cursors']) {
      const n = await db.query<{ n: string }>(`SELECT count(*) AS n FROM ${t}`)
      expect(n.rows[0]?.n).toBe('0')
    }
    const links = await db.query<{ status: string; embedding_egress_ack: boolean }>(
      'SELECT status, embedding_egress_ack FROM project_links',
    )
    expect(links.rows).toEqual([{ status: 'active', embedding_egress_ack: true }])
    expect((await db.query('SELECT 1 FROM items')).rowCount).toBe(3)
  })

  it('allows one row per unordered pair: the reverse pair and a repeat are refused', async () => {
    if (!canCreate) return
    await suggest(ids.a1 as string, ids.b1 as string, ids.acme as string, ids.billing as string)
    await refused(
      () => suggest(ids.a1 as string, ids.b1 as string, ids.acme as string, ids.billing as string),
      'link_suggestions_pair_uq',
    )
    await refused(
      () => suggest(ids.b1 as string, ids.a1 as string, ids.billing as string, ids.acme as string),
      'link_suggestions_pair_uq',
    )
  })

  it('refuses a pair inside one project, an unknown state and an open row with a decision time', async () => {
    if (!canCreate) return
    await refused(
      () => suggest(ids.a1 as string, ids.a2 as string, ids.acme as string, ids.acme as string),
      'link_suggestions_projects_check',
    )
    await refused(
      () =>
        suggest(ids.a2 as string, ids.b1 as string, ids.acme as string, ids.billing as string, 'maybe', true),
      'link_suggestions_state_check',
    )
    await refused(
      () =>
        suggest(ids.a2 as string, ids.b1 as string, ids.acme as string, ids.billing as string, 'open', true),
      'link_suggestions_decided_check',
    )
    await refused(
      () =>
        suggest(ids.a2 as string, ids.b1 as string, ids.acme as string, ids.billing as string, 'dismissed'),
      'link_suggestions_decided_check',
    )
  })

  it('deletes with its items; a cursor is one row per project pair and goes with its project', async () => {
    if (!canCreate) return
    await db.query(
      'INSERT INTO link_scan_cursors (project_id, peer_project_id, scanned_until) VALUES ($1, $2, now())',
      [ids.acme, ids.billing],
    )
    await refused(
      () =>
        db.query(
          'INSERT INTO link_scan_cursors (project_id, peer_project_id, scanned_until) VALUES ($1, $2, now())',
          [ids.acme, ids.billing],
        ),
      'link_scan_cursors_project_id_peer_project_id_pk',
    )
    await db.query('DELETE FROM items WHERE id = $1', [ids.a1])
    expect((await db.query('SELECT 1 FROM link_suggestions')).rowCount).toBe(0)
    await db.query('DELETE FROM projects WHERE id = $1', [ids.billing])
    expect((await db.query('SELECT 1 FROM link_scan_cursors')).rowCount).toBe(0)
  })
})
