import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LIVE_MODEL_SOURCES, LIVE_OUTCOMES } from '@spoor/shared'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { LOCAL_TAG } from '../modules/search/providers/local.js'
import { DEFAULT_MIGRATIONS_DIR, runMigrations } from './migrate.js'
import {
  LIVE_EVENT_KINDS,
  LIVE_MODEL_SOURCES as SCHEMA_MODEL_SOURCES,
  LIVE_OUTCOMES as SCHEMA_OUTCOMES,
} from './schema.js'

// Migration 0016 (the live event history, 0.11) on a database migrated to 0015 with a live session: a scratch
// database of its own, migrated to 0015 from a copy of the migrations cut at that entry, then to
// the end. Skips cleanly without DATABASE_URL, and when the test user cannot create a database.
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

describe('schema.ts mirrors @spoor/shared', () => {
  it('model sources and outcomes of a live event', () => {
    expect([...SCHEMA_MODEL_SOURCES]).toEqual([...LIVE_MODEL_SOURCES])
    expect([...SCHEMA_OUTCOMES]).toEqual([...LIVE_OUTCOMES])
  })
})

describe.skipIf(!url)('migration 0016 on a database with 0015 and a live session', () => {
  const SCRATCH = 'spoor_migrate_0016_scratch_test'
  const scratchUrl = () => {
    const u = new URL(url as string)
    u.pathname = `/${SCRATCH}`
    return u.toString()
  }
  let canCreate = true
  let db: pg.Client
  let dir: string
  let projectId: string
  let sessionId: string

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url })
    await admin.connect()
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${SCRATCH}" WITH (FORCE)`)
      await admin.query(`CREATE DATABASE "${SCRATCH}"`)
    } catch {
      canCreate = false
      console.warn('[migrate-0016.integration] skipped: the test user cannot create a database')
      return
    } finally {
      await admin.end()
    }
    dir = migrationsUpTo('0015_embedding_providers')
    await runMigrations({ databaseUrl: scratchUrl(), migrateUrl: scratchUrl(), migrationsDir: dir })
    db = new pg.Client({ connectionString: scratchUrl() })
    await db.connect()

    // 0.10 data: a project with a live session that has subagents, as 0.10.1 stores them
    const p = await db.query<{ id: string }>(
      "INSERT INTO projects (kind, slug, name, embedding_model) VALUES ('project','acme','Acme',$1) RETURNING id",
      [LOCAL_TAG],
    )
    projectId = p.rows[0]?.id as string
    const s = await db.query<{ id: string }>(
      `INSERT INTO live_sessions (project_id, owner, session_key, agents)
       VALUES ($1, 'u:x', 's1', '{"a1":{"type":"Explore","at":5,"stopped":true}}') RETURNING id`,
      [projectId],
    )
    sessionId = s.rows[0]?.id as string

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

  /** Runs `fn` in a transaction that is always rolled back, so each check leaves the seeded state alone. */
  const rolledBack = async (fn: () => Promise<unknown>) => {
    await db.query('BEGIN')
    try {
      return await fn()
    } finally {
      await db.query('ROLLBACK')
    }
  }

  it('records 0016 in the migrations table', async () => {
    if (!canCreate) return
    const n = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations')
    const journal = JSON.parse(
      readFileSync(join(DEFAULT_MIGRATIONS_DIR, 'meta', '_journal.json'), 'utf8'),
    ) as Journal
    expect(journal.entries.map((e) => e.tag)).toContain('0016_live_events')
    expect(n.rows[0]?.n).toBe(journal.entries.length)
  })

  it('leaves the 0.10 session alone and gives it empty stats and no events', async () => {
    if (!canCreate) return
    const r = await db.query('SELECT agents, stats, events_n FROM live_sessions WHERE id = $1', [sessionId])
    expect(r.rows).toEqual([
      { agents: { a1: { type: 'Explore', at: 5, stopped: true } }, stats: {}, events_n: 0 },
    ])
    const n = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM live_events')
    expect(n.rows[0]?.n).toBe(0)
  })

  it('the table has the columns of the design, its constraints and its indexes', async () => {
    if (!canCreate) return
    const cols = await db.query<{ column_name: string; is_nullable: string }>(
      `SELECT column_name, is_nullable FROM information_schema.columns
        WHERE table_name = 'live_events' ORDER BY ordinal_position`,
    )
    expect(cols.rows.map((c) => c.column_name)).toEqual([
      'id',
      'session_id',
      'project_id',
      'ts',
      'kind',
      'agent_id',
      'parent_agent_id',
      'tool_use_id',
      'prompt_id',
      'name',
      'target',
      'model',
      'model_source',
      'duration_ms',
      'outcome',
      'data',
      'matched_request_id',
    ])
    const required = cols.rows.filter((c) => c.is_nullable === 'NO').map((c) => c.column_name)
    expect(required).toEqual(['id', 'session_id', 'project_id', 'ts', 'kind', 'data'])
    const cons = await db.query<{ conname: string; contype: string; confdeltype: string }>(
      `SELECT conname, contype, confdeltype FROM pg_constraint WHERE conrelid = 'live_events'::regclass ORDER BY 1`,
    )
    expect(cons.rows).toEqual([
      { conname: 'live_events_kind_check', contype: 'c', confdeltype: ' ' },
      { conname: 'live_events_model_source_check', contype: 'c', confdeltype: ' ' },
      { conname: 'live_events_outcome_check', contype: 'c', confdeltype: ' ' },
      { conname: 'live_events_pkey', contype: 'p', confdeltype: ' ' },
      { conname: 'live_events_session_id_live_sessions_id_fk', contype: 'f', confdeltype: 'c' },
    ])
    const idx = await db.query<{ indexname: string; indexdef: string }>(
      "SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'live_events' AND indexname <> 'live_events_pkey' ORDER BY 1",
    )
    expect(idx.rows.map((i) => i.indexname)).toEqual([
      'live_events_matched_idx',
      'live_events_project_idx',
      'live_events_session_idx',
    ])
    expect(idx.rows[0]?.indexdef).toMatch(/\(matched_request_id\) WHERE/)
    expect(idx.rows[1]?.indexdef).toMatch(/\(project_id\)/)
    expect(idx.rows[2]?.indexdef).toMatch(/\(session_id, id\)/)
  })

  it('the kind check names every kind of the schema, and refuses others', async () => {
    if (!canCreate) return
    const def = await db.query<{ d: string }>(
      "SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'live_events_kind_check'",
    )
    for (const k of LIVE_EVENT_KINDS) expect(def.rows[0]?.d).toContain(`'${k}'`)
    const insert = (kind: string, extra = '') =>
      db.query(
        `INSERT INTO live_events (session_id, project_id, ts, kind ${extra ? `, ${extra.split('=')[0]}` : ''})
         VALUES ($1, $2, now(), $3 ${extra ? `, '${extra.split('=')[1]}'` : ''})`,
        [sessionId, projectId, kind],
      )
    await rolledBack(async () => {
      await insert('prompt')
      await expect(insert('nope')).rejects.toThrow(/live_events_kind_check/)
      await db.query('ROLLBACK')
      await db.query('BEGIN')
      await expect(insert('tool', 'model_source=guess')).rejects.toThrow(/live_events_model_source_check/)
      await db.query('ROLLBACK')
      await db.query('BEGIN')
      await expect(insert('tool', 'outcome=boom')).rejects.toThrow(/live_events_outcome_check/)
    })
  })

  it('a session takes its events with it, and the id is an identity in arrival order', async () => {
    if (!canCreate) return
    await rolledBack(async () => {
      const a = await db.query<{ id: string }>(
        "INSERT INTO live_events (session_id, project_id, ts, kind) VALUES ($1, $2, now(), 'tool') RETURNING id",
        [sessionId, projectId],
      )
      const b = await db.query<{ id: string }>(
        "INSERT INTO live_events (session_id, project_id, ts, kind) VALUES ($1, $2, now() - interval '1 hour', 'tool') RETURNING id",
        [sessionId, projectId],
      )
      expect(Number(b.rows[0]?.id)).toBeGreaterThan(Number(a.rows[0]?.id))
      await db.query('DELETE FROM live_sessions WHERE id = $1', [sessionId])
      const n = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM live_events')
      expect(n.rows[0]?.n).toBe(0)
    })
  })
})
