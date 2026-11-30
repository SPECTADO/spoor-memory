import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_MIGRATIONS_DIR, runMigrations } from './migrate.js'

// Migration 0014 (the embedding queue, ADR-0075) on a database that has 0.9.1's schema (0013) and data: a
// scratch database of its own, migrated to 0013 from a copy of the migrations cut at that entry, then to the
// end. Skips cleanly without DATABASE_URL, and when the test user cannot create a database.
const url = process.env.DATABASE_URL

interface Journal {
  entries: { idx: number; tag: string }[]
}

/** A copy of the migrations folder whose journal ends at `lastTag` (the SQL of later entries is never read). */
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

describe.skipIf(!url)('migration 0014 on a 0.9.1 database with data', () => {
  const SCRATCH = 'spoor_migrate_0014_scratch_test'
  const scratchUrl = () => {
    const u = new URL(url as string)
    u.pathname = `/${SCRATCH}`
    return u.toString()
  }
  let canCreate = true
  let db: pg.Client
  let dir: string
  const ids: Record<string, string> = {}

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url })
    await admin.connect()
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${SCRATCH}" WITH (FORCE)`)
      await admin.query(`CREATE DATABASE "${SCRATCH}"`)
    } catch {
      canCreate = false
      console.warn('[migrate-0014.integration] skipped: the test user cannot create a database')
      return
    } finally {
      await admin.end()
    }
    dir = migrationsUpTo('0013_live_sessions')
    await runMigrations({ databaseUrl: scratchUrl(), migrateUrl: scratchUrl(), migrationsDir: dir })
    db = new pg.Client({ connectionString: scratchUrl() })
    await db.connect()

    // 0.9.1 data: an embedded local chunk, pending Ollama chunks stored with the `dims = 1` fallback, a
    // pending chunk whose dims already agree, and a pending chunk of a tag without a dims suffix
    const p = await db.query<{ id: string }>(
      "INSERT INTO projects (kind, slug, name, embedding_model) VALUES ('project','acme','Acme','m') RETURNING id",
    )
    const projectId = p.rows[0]?.id as string
    const i = await db.query<{ id: string }>(
      `INSERT INTO items (project_id, space, number, slug, title, type, status, confidence, created_by_label, updated_by_label)
       VALUES ($1,'memories',1,'a','A','fact','active','medium','t','t') RETURNING id`,
      [projectId],
    )
    const itemId = i.rows[0]?.id as string
    const chunk = async (
      key: string,
      ordinal: number,
      model: string,
      dims: number,
      embedding: string | null,
    ) => {
      const r = await db.query<{ id: string }>(
        `INSERT INTO chunks (item_id, project_id, space, ordinal, item_revision, text, model, dims, embedding)
         VALUES ($1,$2,'memories',$3,1,'text',$4,$5,$6) RETURNING id`,
        [itemId, projectId, ordinal, model, dims, embedding],
      )
      ids[key] = r.rows[0]?.id as string
    }
    await chunk('embedded', 0, 'local:fake@q8/3', 3, '[1,0,0]')
    await chunk('fallback', 0, 'ollama:embeddinggemma/768', 1, null)
    await chunk('fallback2', 1, 'ollama:embeddinggemma/768', 1, null)
    await chunk('agrees', 0, 'openai:text-embedding-3-small/1536', 1536, null)
    await chunk('nosuffix', 0, 'weird-tag', 1, null)
    await chunk('toowide', 0, 'odd:model/4096', 1, null)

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

  const dimsOf = async (key: string) =>
    (await db.query<{ dims: number }>('SELECT dims FROM chunks WHERE id = $1', [ids[key]])).rows[0]?.dims

  it('records 0014 in the migrations table', async () => {
    if (!canCreate) return
    const n = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations')
    const journal = JSON.parse(
      readFileSync(join(DEFAULT_MIGRATIONS_DIR, 'meta', '_journal.json'), 'utf8'),
    ) as Journal
    expect(journal.entries.map((e) => e.tag)).toContain('0014_embedding_queue')
    expect(n.rows[0]?.n).toBe(journal.entries.length)
  })

  it('gives existing chunks a clean queue state: no attempts, due at once, no error', async () => {
    if (!canCreate) return
    const rows = await db.query<{ a: number; due: boolean; neg_inf: boolean; e: string | null }>(
      `SELECT embed_attempts AS a, embed_next_at <= now() AS due, embed_next_at = '-infinity' AS neg_inf,
              embed_error AS e FROM chunks`,
    )
    expect(rows.rows).toHaveLength(6)
    for (const r of rows.rows) expect(r).toEqual({ a: 0, due: true, neg_inf: true, e: null })
  })

  it('repairs the dims of pending rows from the tag, and leaves the rest alone', async () => {
    if (!canCreate) return
    expect(await dimsOf('fallback')).toBe(768)
    expect(await dimsOf('fallback2')).toBe(768)
    expect(await dimsOf('agrees')).toBe(1536)
    expect(await dimsOf('embedded')).toBe(3)
    expect(await dimsOf('nosuffix')).toBe(1) // no `/<dims>`: nothing to repair from
    expect(await dimsOf('toowide')).toBe(1) // out of the vector range: left for an admin
  })

  it('builds the pending indexes on the read order and the per-project counts', async () => {
    if (!canCreate) return
    const idx = await db.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes
        WHERE tablename = 'chunks' AND indexname IN ('chunks_pending_idx','chunks_pending_project_idx')
        ORDER BY 1`,
    )
    expect(idx.rows.map((r) => r.indexname)).toEqual(['chunks_pending_idx', 'chunks_pending_project_idx'])
    expect(idx.rows[0]?.indexdef).toMatch(/\(model, embed_next_at, id\) WHERE \(embedding IS NULL\)/)
    expect(idx.rows[1]?.indexdef).toMatch(/\(project_id, model\) WHERE \(embedding IS NULL\)/)
  })

  it('keeps parked rows out of the due query', async () => {
    if (!canCreate) return
    await db.query("UPDATE chunks SET embed_next_at = 'infinity', embed_attempts = 8 WHERE id = $1", [
      ids.fallback,
    ])
    const due = await db.query<{ id: string }>(
      `SELECT id FROM chunks WHERE embedding IS NULL AND model = 'ollama:embeddinggemma/768'
         AND embed_next_at <= now() ORDER BY embed_next_at, id`,
    )
    expect(due.rows.map((r) => r.id)).toEqual([ids.fallback2])
  })

  it('creates embedding_model_health with its checks', async () => {
    if (!canCreate) return
    await db.query("INSERT INTO embedding_model_health (tag) VALUES ('ollama:embeddinggemma/768')")
    const row = await db.query<{ consecutive_failures: number; updated: boolean }>(
      'SELECT consecutive_failures, updated_at IS NOT NULL AS updated FROM embedding_model_health',
    )
    expect(row.rows).toEqual([{ consecutive_failures: 0, updated: true }])
    await expect(
      db.query("INSERT INTO embedding_model_health (tag, last_error_level) VALUES ('t2','bogus')"),
    ).rejects.toThrow(/embedding_model_health_last_error_level_check/)
    await expect(
      db.query("INSERT INTO embedding_model_health (tag, last_error) VALUES ('t3', repeat('x', 301))"),
    ).rejects.toThrow(/embedding_model_health_last_error_check/)
    await db.query(
      "INSERT INTO embedding_model_health (tag, last_error_level, last_error) VALUES ('t4','systemic', repeat('x', 300))",
    )
  })
})
