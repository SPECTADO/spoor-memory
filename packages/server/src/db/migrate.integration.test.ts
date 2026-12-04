import { readFileSync } from 'node:fs'
import { getTableName } from 'drizzle-orm'
import pg from 'pg'
import { pino } from 'pino'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FakeEmbeddingProvider, StaticEmbeddingRegistry } from '../../test/ports.js'
import { createApp, createAppModules } from '../app.js'
import { loadConfig } from '../config.js'
import { createRuntime, startup } from '../runtime.js'
import { newReadyState } from '../types.js'
import { createDb } from './client.js'
import { migrationNoticeLogger, runMigrations, SchemaNewerError, StartupError } from './migrate.js'
import { TABLES } from './schema.js'

// Needs a real Postgres with pgvector (pgvector/pgvector:0.8.7-pg17). Skips cleanly without DATABASE_URL.
// DATABASE_MIGRATE_URL (superuser) is optional here; the test database is assumed to allow CREATE EXTENSION.
const url = process.env.DATABASE_URL

describe.skipIf(!url)('migrations against a real Postgres', () => {
  let client: pg.Client

  beforeAll(async () => {
    await runMigrations({ databaseUrl: url as string, migrateUrl: process.env.DATABASE_MIGRATE_URL ?? url })
    client = new pg.Client({ connectionString: url })
    await client.connect()
  })
  afterAll(async () => {
    await client?.end()
  })

  it('is idempotent (a second run is a no-op, and logs no "already exists" notices)', async () => {
    const logged: string[] = []
    await runMigrations({
      databaseUrl: url as string,
      migrateUrl: process.env.DATABASE_MIGRATE_URL ?? url,
      log: (m) => logged.push(m),
    })
    expect(logged).toContain('migrations ok')
    expect(logged.filter((m) => m.startsWith('migration notice:'))).toEqual([])
  })

  it('forwards a RAISE NOTICE shaped like the 0004 backfill count to the log (the backfill itself is tested below)', async () => {
    const logged: string[] = []
    const onNotice = migrationNoticeLogger((m) => logged.push(m))
    client.on('notice', onNotice)
    try {
      await client.query('CREATE SCHEMA IF NOT EXISTS public')
      await client.query("DO $$ BEGIN RAISE NOTICE 'library_guards: 0 item slug(s) renamed'; END $$")
    } finally {
      client.off('notice', onNotice)
    }
    expect(logged).toEqual(['migration notice: library_guards: 0 item slug(s) renamed'])
  })

  it('creates the extensions', async () => {
    const res = await client.query<{ extname: string }>('SELECT extname FROM pg_extension')
    const names = res.rows.map((r) => r.extname)
    expect(names).toContain('vector')
    expect(names).toContain('unaccent')
  })

  it('creates every table of the schema', async () => {
    const res = await client.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
    )
    const have = new Set(res.rows.map((r) => r.table_name))
    const expected = Object.values(TABLES).map((t) => getTableName(t))
    expect(expected).toHaveLength(28)
    for (const t of expected) expect(have, t).toContain(t)
  })

  it('creates the hand-written objects', async () => {
    const trig = await client.query<{ tgname: string }>(
      "SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgname IN ('item_revisions_append_only','audit_log_append_only','edges_scope','item_revisions_library_guard')",
    )
    expect(trig.rows).toHaveLength(4)
    const idx = await client.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE tablename = 'chunks' AND indexname LIKE 'chunks_hnsw_%'",
    )
    expect(idx.rows).toHaveLength(1)
    expect(idx.rows[0]?.indexdef).toMatch(
      /USING hnsw .*vector_cosine_ops.*WHERE \(model = 'local:Xenova\/multilingual-e5-small@q8\/384'/s,
    )
    const edgesIdx = await client.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE tablename = 'edges' AND indexname = 'edges_project_idx'",
    )
    expect(edgesIdx.rows).toHaveLength(1)
    expect(edgesIdx.rows[0]?.indexdef).toMatch(/ON public\.edges USING btree \(project_id\)/)
    const journal = JSON.parse(
      readFileSync(new URL('./migrations/meta/_journal.json', import.meta.url), 'utf8'),
    ) as { entries: { tag: string }[] }
    expect(journal.entries.map((e) => e.tag)).toContain('0007_edges_one_superseder')
    expect(journal.entries.map((e) => e.tag)).toContain('0008_duplicate_pairs')
    expect(journal.entries.map((e) => e.tag)).toContain('0009_usage_and_resource_samples')
    expect(journal.entries.map((e) => e.tag)).toContain('0010_backups')
    expect(journal.entries.map((e) => e.tag)).toContain('0011_skills_space')
    expect(journal.entries.map((e) => e.tag)).toContain('0012_skills_guards')
    expect(journal.entries.map((e) => e.tag)).toContain('0013_live_sessions')
    expect(journal.entries.map((e) => e.tag)).toContain('0014_embedding_queue')
    expect(journal.entries.map((e) => e.tag)).toContain('0015_embedding_providers')
    expect(journal.entries.map((e) => e.tag)).toContain('0016_live_events')
    // 0013 (0.9 live sessions): one row per project, owner and session; rows go with their project
    const live = await client.query<{ conname: string; contype: string; confdeltype: string }>(
      `SELECT conname, contype, confdeltype FROM pg_constraint
        WHERE conrelid = 'live_sessions'::regclass AND contype IN ('u', 'f', 'c') ORDER BY 1`,
    )
    expect(live.rows).toEqual([
      { conname: 'live_sessions_owner_key', contype: 'u', confdeltype: ' ' },
      { conname: 'live_sessions_project_id_projects_id_fk', contype: 'f', confdeltype: 'c' },
      { conname: 'live_sessions_state_check', contype: 'c', confdeltype: ' ' },
      { conname: 'live_sessions_user_id_users_id_fk', contype: 'f', confdeltype: 'n' },
    ])
    // 0010 (0.8 backups): the restored-copy marker and the two new tables' checks
    const restoredFrom = await client.query<{ data_type: string; is_nullable: string }>(
      `SELECT data_type, is_nullable FROM information_schema.columns
        WHERE table_name = 'projects' AND column_name = 'restored_from'`,
    )
    expect(restoredFrom.rows).toEqual([{ data_type: 'jsonb', is_nullable: 'YES' }])
    const checks = await client.query<{ conname: string }>(
      `SELECT conname FROM pg_constraint WHERE conname LIKE 'export_tasks_%_check' ORDER BY 1`,
    )
    expect(checks.rows.map((r) => r.conname)).toEqual([
      'export_tasks_format_check',
      'export_tasks_status_check',
    ])
    const usageIdx = await client.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE indexname IN ('item_revisions_created_idx', 'items_created_idx', 'resource_samples_at_idx') ORDER BY 1`,
    )
    expect(usageIdx.rows.map((r) => r.indexname)).toEqual([
      'item_revisions_created_idx',
      'items_created_idx',
      'resource_samples_at_idx',
    ])
    const superseder = await client.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE tablename = 'edges' AND indexname = 'edges_one_superseder_uq'",
    )
    expect(superseder.rows[0]?.indexdef).toMatch(
      /CREATE UNIQUE INDEX .* ON public\.edges USING btree \(dst_id\) WHERE \(kind = 'supersedes'::text\)/,
    )
    const un = await client.query<{ s: string }>("SELECT spoor_unaccent('Příliš žluťoučký kůň') AS s")
    expect(un.rows[0]?.s).toBe('Prilis zlutoucky kun')
  })

  it('keeps audit_log append-only, with the purge bypass for DELETE only', async () => {
    await client.query(
      "INSERT INTO audit_log (actor_label, via, action, summary) VALUES ('test','system','test.append_only','x')",
    )
    await expect(
      client.query("UPDATE audit_log SET summary = 'y' WHERE action = 'test.append_only'"),
    ).rejects.toThrow(/append-only/)
    await expect(client.query("DELETE FROM audit_log WHERE action = 'test.append_only'")).rejects.toThrow(
      /append-only/,
    )
    await client.query('BEGIN')
    await client.query("SET LOCAL spoor.allow_purge = 'on'")
    await client.query("DELETE FROM audit_log WHERE action = 'test.append_only'")
    await client.query('COMMIT')
  })

  it('accepts an untyped vector with a matching dims check and rejects a mismatch', async () => {
    await client.query('BEGIN')
    try {
      const p = await client.query<{ id: string }>(
        "INSERT INTO projects (kind, slug, name, embedding_model) VALUES ('project','it-test','T','m') RETURNING id",
      )
      const i = await client.query<{ id: string }>(
        `INSERT INTO items (project_id, space, number, slug, title, type, status, confidence, created_by_label, updated_by_label)
         VALUES ($1,'memories',1,'a','A','fact','active','medium','t','t') RETURNING id`,
        [p.rows[0]?.id],
      )
      const itemId = i.rows[0]?.id
      await client.query(
        `INSERT INTO chunks (item_id, project_id, space, ordinal, item_revision, text, model, dims, embedding)
         VALUES ($1,$2,'memories',0,1,'Příliš žluťoučký','other-model',3,'[1,2,3]')`,
        [itemId, p.rows[0]?.id],
      )
      const tsv = await client.query<{ hit: boolean }>(
        "SELECT tsv @@ to_tsquery('simple','prilis') AS hit FROM chunks WHERE item_id = $1",
        [itemId],
      )
      expect(tsv.rows[0]?.hit).toBe(true)
      await client.query('SAVEPOINT s')
      await expect(
        client.query(
          `INSERT INTO chunks (item_id, project_id, space, ordinal, item_revision, text, model, dims, embedding)
           VALUES ($1,$2,'memories',1,1,'x','other-model',4,'[1,2,3]')`,
          [itemId, p.rows[0]?.id],
        ),
      ).rejects.toThrow(/chunks_embedding_dims_check/)
    } finally {
      await client.query('ROLLBACK')
    }
  })

  // ---- library space (0003 generated, 0004 hand-written; ADR-0014) ----------------------------------

  describe('library space', () => {
    type Space = 'memories' | 'decisions' | 'docs' | 'library' | 'skills'
    let seq = 0

    /** Run `fn` in a transaction that is always rolled back. */
    async function inTx(fn: () => Promise<void>): Promise<void> {
      await client.query('BEGIN')
      try {
        await fn()
      } finally {
        await client.query('ROLLBACK')
      }
    }

    /** The statement fails with SQLSTATE `code` (and names `constraint` when given); the transaction goes on. */
    async function fails(text: string, params: unknown[], code: string, constraint?: string): Promise<void> {
      await client.query('SAVEPOINT expect_fail')
      let err: { code?: string; constraint?: string } | undefined
      try {
        await client.query(text, params)
      } catch (e) {
        err = e as { code?: string; constraint?: string }
      } finally {
        await client.query('ROLLBACK TO SAVEPOINT expect_fail')
      }
      expect(err, `expected ${code}: ${text}`).toBeDefined()
      expect(err?.code).toBe(code)
      if (constraint) expect(err?.constraint).toBe(constraint)
    }

    async function project(): Promise<string> {
      const r = await client.query<{ id: string }>(
        "INSERT INTO projects (kind, slug, name, embedding_model) VALUES ('project',$1,'T','m') RETURNING id",
        [`lib-it-${++seq}`],
      )
      return r.rows[0]?.id as string
    }

    interface ItemCols {
      slug?: string
      body?: string
      pinned?: boolean
      sourcePath?: string | null
      provenance?: 'human' | 'agent'
      lifecycle?: 'active' | 'stale' | 'archived'
      status?: string
      /** `items.frontmatter`; a skill defaults to a valid `name` and `description`. */
      frontmatter?: Record<string, unknown>
    }

    function itemInsert(projectId: string, space: string, o: ItemCols = {}): [string, unknown[]] {
      const n = ++seq
      const lifecycle = o.lifecycle ?? 'active'
      return [
        `INSERT INTO items (project_id, space, number, adr_number, slug, title, type, status, confidence, body,
           pinned, source_path, provenance, lifecycle, stale_since, archived_at, archive_reason,
           created_by_label, updated_by_label, frontmatter)
         VALUES ($1,$2,$3,$4,$5,'T',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'t','t',$17) RETURNING id`,
        [
          projectId,
          space,
          n,
          space === 'decisions' ? n : null,
          o.slug ?? `item-${n}`,
          space === 'memories' ? 'fact' : null,
          o.status ?? (space === 'decisions' ? 'proposed' : 'active'),
          space === 'memories' ? 'medium' : null,
          o.body ?? '',
          o.pinned ?? false,
          o.sourcePath ?? null,
          o.provenance ?? 'human',
          lifecycle,
          lifecycle === 'stale' ? new Date() : null,
          lifecycle === 'archived' ? new Date() : null,
          lifecycle === 'archived' ? 'manual' : null,
          JSON.stringify(
            o.frontmatter ?? (space === 'skills' ? { name: `skill-${n}`, description: 'd' } : {}),
          ),
        ],
      ]
    }

    async function item(projectId: string, space: Space, o: ItemCols = {}): Promise<string> {
      const [text, params] = itemInsert(projectId, space, o)
      const r = await client.query<{ id: string }>(text, params)
      return r.rows[0]?.id as string
    }

    const edgeSql = 'INSERT INTO edges (project_id, src_id, kind, dst_ref, dst_id) VALUES ($1,$2,$3,$4,$5)'
    const edge = (p: string, src: string, kind: string, dst: string | null, ref = dst ?? 'x') =>
      client.query(edgeSql, [p, src, kind, ref, dst])

    const revisionSql = `INSERT INTO item_revisions (item_id, revision, title, body, status, frontmatter, change, actor_label, via)
       VALUES ($1,2,'T','','active','{}','update','t',$2)`

    it('the space check accepts library and rejects anything else', async () => {
      await inTx(async () => {
        const p = await project()
        await item(p, 'library')
        const [text, params] = itemInsert(p, 'wiki')
        await fails(text, params, '23514', 'items_space_check')
      })
    })

    it('memberships.library_editor defaults to false', async () => {
      await inTx(async () => {
        const p = await project()
        const u = await client.query<{ id: string }>(
          "INSERT INTO users (email, name, password_hash) VALUES ($1,'U','x') RETURNING id",
          [`lib-it-${++seq}@example.com`],
        )
        await client.query("INSERT INTO memberships (project_id, user_id, role) VALUES ($1,$2,'viewer')", [
          p,
          u.rows[0]?.id,
        ])
        const r = await client.query<{ library_editor: boolean }>(
          'SELECT library_editor FROM memberships WHERE project_id = $1',
          [p],
        )
        expect(r.rows).toEqual([{ library_editor: false }])
      })
    })

    it('the shape check keeps library rows human, unmirrored, unpinned, never stale and active', async () => {
      await inTx(async () => {
        const p = await project()
        await item(p, 'library')
        await item(p, 'library', { lifecycle: 'archived' })
        for (const bad of [
          { pinned: true },
          { sourcePath: 'docs/guide.md' },
          { provenance: 'agent' as const },
          { lifecycle: 'stale' as const },
          { status: 'superseded' },
        ]) {
          const [text, params] = itemInsert(p, 'library', bad)
          await fails(text, params, '23514', 'items_library_shape_check')
        }
        // the same values stay legal outside the library
        await item(p, 'docs', { pinned: true, sourcePath: 'docs/guide.md', provenance: 'agent' })
      })
    })

    it('SPL01: conflicts_with between library and non-library, supersedes/drafted_from into library', async () => {
      await inTx(async () => {
        const p = await project()
        const lib = await item(p, 'library')
        const lib2 = await item(p, 'library')
        const doc = await item(p, 'docs')
        const mem = await item(p, 'memories')
        const dec = await item(p, 'decisions')
        await fails(edgeSql, [p, lib, 'conflicts_with', doc, doc], 'SPL01')
        await fails(edgeSql, [p, doc, 'conflicts_with', lib, lib], 'SPL01')
        await fails(edgeSql, [p, doc, 'supersedes', lib, lib], 'SPL01')
        await fails(edgeSql, [p, dec, 'drafted_from', lib, lib], 'SPL01')
        // allowed: outgoing library links of the other kinds go anywhere (owner amendment), inbound links too
        for (const kind of ['wikilink', 'refines', 'supports', 'depends_on']) {
          await edge(p, lib, kind, doc)
          await edge(p, mem, kind, lib)
        }
        await edge(p, lib, 'conflicts_with', lib2)
        await edge(p, lib, 'supersedes', lib2)
        // the human save path re-resolves a dangling library link by updating dst_id: allowed
        await edge(p, lib, 'wikilink', null, 'later-doc')
        await client.query("UPDATE edges SET dst_id = $1 WHERE src_id = $2 AND dst_ref = 'later-doc'", [
          mem,
          lib,
        ])
        // an UPDATE onto a refused target is refused too
        await edge(p, doc, 'conflicts_with', null, 'dangling')
        await fails(
          "UPDATE edges SET dst_id = $1 WHERE src_id = $2 AND dst_ref = 'dangling'",
          [lib, doc],
          'SPL01',
        )
      })
    })

    it('SPL02: a library revision through mcp or cli is refused', async () => {
      await inTx(async () => {
        const p = await project()
        const lib = await item(p, 'library')
        const mem = await item(p, 'memories')
        await fails(revisionSql, [lib, 'mcp'], 'SPL02')
        await fails(revisionSql, [lib, 'cli'], 'SPL02')
        await client.query(revisionSql, [lib, 'web'])
        await client.query(revisionSql, [mem, 'mcp'])
      })
    })

    // ---- skills space (0011 generated, 0012 hand-written; ADR-0044) ------------------------------------

    it('the space check accepts skills; the shape check keeps them like library rows, with a name and description', async () => {
      await inTx(async () => {
        const p = await project()
        await item(p, 'skills')
        await item(p, 'skills', { lifecycle: 'archived' })
        for (const bad of [
          { pinned: true },
          { sourcePath: 'docs/skill.md' },
          { provenance: 'agent' as const },
          { lifecycle: 'stale' as const },
          { status: 'superseded' },
          { frontmatter: {} },
          { frontmatter: { name: 'a' } },
          { frontmatter: { name: 'Not A Name', description: 'd' } },
          { frontmatter: { name: 'a', description: 'd', required: 1 } },
        ]) {
          const [text, params] = itemInsert(p, 'skills', bad)
          await fails(text, params, '23514', 'items_skills_shape_check')
        }
        await item(p, 'skills', { frontmatter: { name: 'a', description: 'd', required: true } })
      })
    })

    it('one live skill per name in a project; an archived one frees the name', async () => {
      await inTx(async () => {
        const p = await project()
        const fm = { frontmatter: { name: 'deploy', description: 'd' } }
        const first = await item(p, 'skills', fm)
        const [text, params] = itemInsert(p, 'skills', fm)
        await fails(text, params, '23505', 'items_skill_name_uq')
        await item(await project(), 'skills', fm)
        await client.query(
          "UPDATE items SET lifecycle = 'archived', archived_at = now(), archive_reason = 'manual' WHERE id = $1",
          [first],
        )
        await item(p, 'skills', fm)
        await fails(
          "UPDATE items SET lifecycle = 'active', archived_at = NULL, archive_reason = NULL WHERE id = $1",
          [first],
          '23505',
          'items_skill_name_uq',
        )
      })
    })

    it('SPL01 and SPL02 after 0012: skills are on the library side of the edge rule and take no mcp/cli revision', async () => {
      await inTx(async () => {
        const p = await project()
        const sk = await item(p, 'skills')
        const lib = await item(p, 'library')
        const doc = await item(p, 'docs')
        const dec = await item(p, 'decisions')
        await fails(edgeSql, [p, sk, 'conflicts_with', doc, doc], 'SPL01')
        await fails(edgeSql, [p, doc, 'conflicts_with', sk, sk], 'SPL01')
        await fails(edgeSql, [p, doc, 'supersedes', sk, sk], 'SPL01')
        await fails(edgeSql, [p, dec, 'drafted_from', sk, sk], 'SPL01')
        // inside the human-only spaces, and the other kinds in either direction, are a human's choice
        await edge(p, sk, 'conflicts_with', lib)
        await edge(p, sk, 'refines', doc)
        await edge(p, doc, 'supports', sk)
        await edge(p, doc, 'wikilink', sk, 'k1')
        await fails(revisionSql, [sk, 'mcp'], 'SPL02')
        await fails(revisionSql, [sk, 'cli'], 'SPL02')
        await client.query(revisionSql, [sk, 'web'])
      })
    })

    it('the 0012 backfill renames k<n> slugs to x-k<n> and rewrites the refs that point at them', async () => {
      const file = readFileSync(new URL('./migrations/0012_skills_guards.sql', import.meta.url), 'utf8')
      const backfill = file.split('--> statement-breakpoint').find((s) => s.includes('DO $$'))
      expect(backfill).toBeDefined()
      const notices: string[] = []
      const onNotice = (n: { message?: string }) => notices.push(n.message ?? '')
      client.on('notice', onNotice)
      try {
        await inTx(async () => {
          const p = await project()
          const k7 = await item(p, 'docs', { slug: 'k7' })
          const k8 = await item(p, 'docs', { slug: 'k8' })
          await item(p, 'docs', { slug: 'x-k8' }) // takes the new name: k8 stays
          await item(p, 'memories', { slug: 'k9' })
          const src = await item(p, 'memories', { body: 'see [[k7]] and [[K8|eight]]' })
          await edge(p, src, 'wikilink', k7, 'k7')
          await edge(p, src, 'wikilink', k8, 'k8')
          await edge(p, src, 'refines', k7, k7)
          await client.query(backfill as string)
          const slugs = await client.query<{ slug: string }>(
            'SELECT slug FROM items WHERE project_id = $1 ORDER BY slug',
            [p],
          )
          expect(slugs.rows.map((r) => r.slug).filter((s) => s.startsWith('x-') || /^k\d/.test(s))).toEqual([
            'k8',
            'x-k7',
            'x-k8',
            'x-k9',
          ])
          const refs = await client.query<{ kind: string; dst_ref: string; dst_id: string }>(
            'SELECT kind, dst_ref, dst_id FROM edges WHERE src_id = $1 ORDER BY kind, dst_ref',
            [src],
          )
          expect(refs.rows).toEqual([
            { kind: 'refines', dst_ref: k7, dst_id: k7 },
            { kind: 'wikilink', dst_ref: 'k8', dst_id: k8 },
            { kind: 'wikilink', dst_ref: 'x-k7', dst_id: k7 },
          ])
        })
      } finally {
        client.off('notice', onNotice)
      }
      expect(notices.join('\n')).toMatch(/2 item slug\(s\) k<n> renamed.*; 1 not renamed.*; 1 item body/)
    })

    it('the 0004 backfill renames l<n> slugs to x-l<n> and rewrites the refs that point at them', async () => {
      const file = readFileSync(new URL('./migrations/0004_library_guards.sql', import.meta.url), 'utf8')
      const backfill = file.split('--> statement-breakpoint').find((s) => s.includes('DO $$'))
      expect(backfill).toBeDefined()
      const notices: string[] = []
      const onNotice = (n: { message?: string }) => notices.push(n.message ?? '')
      client.on('notice', onNotice)
      try {
        await inTx(async () => {
          // the test database is empty apart from these rows (test/setup.ts truncates before each test)
          const p = await project()
          const l7 = await item(p, 'docs', { slug: 'l7' })
          const l8 = await item(p, 'docs', { slug: 'l8' })
          await item(p, 'docs', { slug: 'x-l8' }) // takes the new name: l8 stays
          await item(p, 'memories', { slug: 'l9' }) // other space, no conflict there
          const src = await item(p, 'memories', { body: 'see [[l7]] and [[L8|eight]]' })
          await edge(p, src, 'wikilink', l7, 'l7')
          await edge(p, src, 'wikilink', l8, 'l8')
          await edge(p, src, 'refines', l7, l7)
          await client.query(backfill as string)
          const slugs = await client.query<{ slug: string }>(
            'SELECT slug FROM items WHERE project_id = $1 ORDER BY slug',
            [p],
          )
          expect(slugs.rows.map((r) => r.slug).filter((s) => s.startsWith('x-') || /^l\d/.test(s))).toEqual([
            'l8',
            'x-l7',
            'x-l8',
            'x-l9',
          ])
          const refs = await client.query<{ kind: string; dst_ref: string; dst_id: string }>(
            'SELECT kind, dst_ref, dst_id FROM edges WHERE src_id = $1 ORDER BY kind, dst_ref',
            [src],
          )
          expect(refs.rows).toEqual([
            { kind: 'refines', dst_ref: l7, dst_id: l7 },
            { kind: 'wikilink', dst_ref: 'l8', dst_id: l8 },
            { kind: 'wikilink', dst_ref: 'x-l7', dst_id: l7 },
          ])
        })
      } finally {
        client.off('notice', onNotice)
      }
      expect(notices.join('\n')).toMatch(/2 item slug\(s\) l<n> renamed.*; 1 not renamed.*; 1 item body/)
    })

    // not a library test, but it needs the same row helpers
    it('the 0007 repair keeps the earliest superseder and turns later ones into refines (or drops them)', async () => {
      const file = readFileSync(
        new URL('./migrations/0007_edges_one_superseder.sql', import.meta.url),
        'utf8',
      )
      const repair = file.split('--> statement-breakpoint').find((s) => s.includes('DO $$'))
      expect(repair).toBeDefined()
      const notices: string[] = []
      const onNotice = (n: { message?: string }) => notices.push(n.message ?? '')
      client.on('notice', onNotice)
      try {
        await inTx(async () => {
          // the state before 0.7: no index, so a target may have several superseders
          await client.query('DROP INDEX edges_one_superseder_uq')
          const p = await project()
          const old = await item(p, 'memories', { status: 'superseded' })
          const first = await item(p, 'memories')
          const second = await item(p, 'memories')
          const third = await item(p, 'memories')
          const single = await item(p, 'memories', { status: 'superseded' })
          const only = await item(p, 'memories')
          const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s))
          const sup =
            'INSERT INTO edges (project_id, src_id, kind, dst_ref, dst_id, created_at) VALUES ($1,$2,$3,$4,$5,$6)'
          await client.query(sup, [p, second, 'supersedes', old, old, at(2)])
          await client.query(sup, [p, first, 'supersedes', old, old, at(1)])
          await client.query(sup, [p, third, 'supersedes', old, old, at(3)])
          await client.query(sup, [p, third, 'refines', old, old, at(0)]) // already refines: the extra goes
          await client.query(sup, [p, only, 'supersedes', single, single, at(1)])
          await client.query(repair as string)
          const rows = await client.query<{ src_id: string; kind: string; dst_id: string }>(
            'SELECT src_id, kind, dst_id FROM edges WHERE project_id = $1 ORDER BY kind, created_at',
            [p],
          )
          expect(rows.rows).toEqual([
            { src_id: third, kind: 'refines', dst_id: old },
            { src_id: second, kind: 'refines', dst_id: old },
            { src_id: first, kind: 'supersedes', dst_id: old },
            { src_id: only, kind: 'supersedes', dst_id: single },
          ])
          // the index now builds
          await client.query(file.split('--> statement-breakpoint').at(-1) as string)
        })
      } finally {
        client.off('notice', onNotice)
      }
      expect(notices).toContain(
        'edges_one_superseder: 1 extra supersedes edge(s) turned into refines, 1 deleted',
      )
    })
  })
})

// The schema-newer guard (operations.md section 7), on a scratch database of its own: a row planted in the
// shared test database's migration table would stop every later test run.
describe.skipIf(!url)('a database migrated by a newer Spoor', () => {
  const SCRATCH = 'spoor_schema_newer_scratch_test'
  const admin = () => new pg.Client({ connectionString: url })
  const scratchUrl = () => {
    const u = new URL(url as string)
    u.pathname = `/${SCRATCH}`
    return u.toString()
  }
  let canCreate = true
  let scratch: pg.Client
  /** Every row count that a startup would change. */
  const footprint = async () =>
    (
      await scratch.query(
        `SELECT (SELECT count(*)::int FROM drizzle.__drizzle_migrations) AS migrations,
                (SELECT count(*)::int FROM projects) AS projects,
                (SELECT count(*)::int FROM users) AS users,
                (SELECT count(*)::int FROM job_locks) AS job_locks,
                (SELECT count(*)::int FROM audit_log) AS audit`,
      )
    ).rows[0]

  beforeAll(async () => {
    const c = admin()
    await c.connect()
    try {
      await c.query(`DROP DATABASE IF EXISTS "${SCRATCH}" WITH (FORCE)`)
      await c.query(`CREATE DATABASE "${SCRATCH}"`)
    } catch {
      canCreate = false
      console.warn('[migrate.integration] schema-newer tests skipped: the test user cannot create a database')
      return
    } finally {
      await c.end()
    }
    await runMigrations({ databaseUrl: scratchUrl(), migrateUrl: scratchUrl() })
    scratch = new pg.Client({ connectionString: scratchUrl() })
    await scratch.connect()
    // what a newer release leaves behind: one more applied migration, newer than any this image knows
    await scratch.query(
      "INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('newer-release', 4102444800000)",
    )
    await scratch.query('CREATE TABLE made_by_a_newer_release (id int)')
  }, 120_000)

  afterAll(async () => {
    await scratch?.end().catch(() => {})
    if (!canCreate) return
    const c = admin()
    await c.connect()
    try {
      await c.query(`DROP DATABASE IF EXISTS "${SCRATCH}" WITH (FORCE)`)
    } finally {
      await c.end()
    }
  })

  it('runMigrations refuses before it writes anything', async () => {
    if (!canCreate) return
    const before = await footprint()
    const logged: string[] = []
    const run = runMigrations({
      databaseUrl: scratchUrl(),
      migrateUrl: scratchUrl(),
      log: (m) => logged.push(m),
    })
    await expect(run).rejects.toBeInstanceOf(SchemaNewerError)
    const err = (await run.catch((e: unknown) => e)) as SchemaNewerError
    expect(err).toBeInstanceOf(StartupError) // src/index.ts does not retry it
    expect(err.applied).toBe(before.migrations)
    expect(err.known).toBe(before.migrations - 1)
    expect(err.message).toContain('migrated by a newer Spoor')
    expect(logged).toEqual([]) // not even "extensions ok": the guard comes first
    expect(await footprint()).toEqual(before)
  })

  it('startup stops there: no seeding, no scheduler, and the app answers /healthz and the help page only', async () => {
    if (!canCreate) return
    const before = await footprint()
    const config = loadConfig({
      DATABASE_URL: scratchUrl(),
      NODE_ENV: 'test',
      SPOOR_UPDATE_CHECK: 'off',
      SPOOR_ADMIN_EMAIL: 'root@example.com',
      SPOOR_ADMIN_PASSWORD: 'a long enough password',
    })
    const logger = pino({ level: 'silent' })
    const { pool, db } = createDb(config.DATABASE_URL, 2)
    try {
      const provider = new FakeEmbeddingProvider()
      const rt = createRuntime({ config, logger, db }, { embeddings: new StaticEmbeddingRegistry(provider) })
      const state = newReadyState()
      const modules = createAppModules(rt.deps, { scheduler: rt.scheduler, search: rt.search })
      const app = createApp({ config, logger, state, ports: rt.ports, modules, pingDb: async () => true })
      const migrate = () =>
        runMigrations({ databaseUrl: config.DATABASE_URL, migrateUrl: config.DATABASE_URL })
      await expect(startup(rt, state, { migrate })).rejects.toBeInstanceOf(SchemaNewerError)
      expect(state).toEqual({
        db: 'ok',
        migrations: 'failed',
        embedding: 'loading',
        ready: false,
        schemaNewer: true,
      })
      expect(rt.scheduler.active).toBe(false)
      expect(provider.calls).toEqual([])

      const health = await app.request('/healthz')
      expect(health.status).toBe(503)
      expect(await health.json()).toMatchObject({ status: 'unhealthy', checks: { schema: 'newer' } })
      const api = await app.request('/api/v1/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: config.publicOrigin },
        body: JSON.stringify({ email: 'root@example.com', password: 'a long enough password' }),
      })
      expect(api.status).toBe(503)
      expect(((await api.json()) as { error: string }).error).toBe('schema_newer')
      const page = await app.request('/')
      expect(page.status).toBe(503)
      expect(await page.text()).toContain('The database is newer than this server')
      expect(await footprint()).toEqual(before)
    } finally {
      await pool.end()
    }
  })

  it('a database on this image’s own migrations passes (the guard is not in the way of a normal start)', async () => {
    if (!canCreate) return
    await scratch.query("DELETE FROM drizzle.__drizzle_migrations WHERE hash = 'newer-release'")
    try {
      const logged: string[] = []
      await runMigrations({ databaseUrl: scratchUrl(), migrateUrl: scratchUrl(), log: (m) => logged.push(m) })
      expect(logged).toEqual(['extensions ok', 'migrations ok'])
    } finally {
      await scratch.query(
        "INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('newer-release', 4102444800000)",
      )
    }
  })
})
