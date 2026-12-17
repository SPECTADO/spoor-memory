import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  EMBEDDING_TAG_RE,
  MODEL_ORIGINS,
  PROVIDER_ID_RE,
  PROVIDER_KINDS,
  PULL_REASONS,
  PULL_STATUSES,
} from '@spoor/shared'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { LOCAL_TAG } from '../modules/search/providers/local.js'
import { DEFAULT_MIGRATIONS_DIR, runMigrations } from './migrate.js'
import {
  EMBEDDING_MODEL_ORIGINS,
  EMBEDDING_PROVIDER_KINDS,
  EMBEDDING_TAG_RE_SOURCE,
  OLLAMA_PULL_REASONS,
  OLLAMA_PULL_STATUSES,
} from './schema.js'

// Migration 0015 (embedding providers and models, ADR-0066 and ADR-0068) on a database migrated to 0014 with
// data: a scratch database of its own, migrated to 0014 from a copy of the migrations cut at that entry, then to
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
  it('kinds, origins, pull reasons and statuses, and the tag pattern', () => {
    expect([...EMBEDDING_PROVIDER_KINDS]).toEqual([...PROVIDER_KINDS])
    expect([...EMBEDDING_MODEL_ORIGINS]).toEqual([...MODEL_ORIGINS])
    expect([...OLLAMA_PULL_REASONS]).toEqual([...PULL_REASONS])
    expect([...OLLAMA_PULL_STATUSES]).toEqual([...PULL_STATUSES])
    expect(EMBEDDING_TAG_RE_SOURCE).toBe(EMBEDDING_TAG_RE.source)
  })
})

describe.skipIf(!url)('migration 0015 on a database with 0014 and data', () => {
  const SCRATCH = 'spoor_migrate_0015_scratch_test'
  const scratchUrl = () => {
    const u = new URL(url as string)
    u.pathname = `/${SCRATCH}`
    return u.toString()
  }
  let canCreate = true
  let db: pg.Client
  let dir: string
  let projectId: string

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url })
    await admin.connect()
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${SCRATCH}" WITH (FORCE)`)
      await admin.query(`CREATE DATABASE "${SCRATCH}"`)
    } catch {
      canCreate = false
      console.warn('[migrate-0015.integration] skipped: the test user cannot create a database')
      return
    } finally {
      await admin.end()
    }
    dir = migrationsUpTo('0014_embedding_queue')
    await runMigrations({ databaseUrl: scratchUrl(), migrateUrl: scratchUrl(), migrationsDir: dir })
    db = new pg.Client({ connectionString: scratchUrl() })
    await db.connect()

    // 0.9.1 data on an Ollama tag: the migration must leave projects and chunks alone (no FK to the new tables)
    const p = await db.query<{ id: string }>(
      "INSERT INTO projects (kind, slug, name, embedding_model, settings) VALUES ('project','acme','Acme','ollama:embeddinggemma/768', '{\"embedding\":{\"provider\":\"ollama\"}}') RETURNING id",
    )
    projectId = p.rows[0]?.id as string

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

  /** Runs `sql` in a transaction that is always rolled back, so each check leaves the seeded state alone. */
  const rolledBack = async (fn: () => Promise<unknown>) => {
    await db.query('BEGIN')
    try {
      return await fn()
    } finally {
      await db.query('ROLLBACK')
    }
  }

  it('records 0015 in the migrations table', async () => {
    if (!canCreate) return
    const n = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations')
    const journal = JSON.parse(
      readFileSync(join(DEFAULT_MIGRATIONS_DIR, 'meta', '_journal.json'), 'utf8'),
    ) as Journal
    expect(journal.entries.map((e) => e.tag)).toContain('0015_embedding_providers')
    expect(n.rows[0]?.n).toBe(journal.entries.length)
  })

  it('seeds the built-in provider and model; the tag is LOCAL_TAG and it is the provider default', async () => {
    if (!canCreate) return
    const prov = await db.query(
      'SELECT id, kind, label, enabled, config, secret_enc FROM embedding_providers ORDER BY id',
    )
    expect(prov.rows).toEqual([
      { id: 'local', kind: 'local', label: 'Built-in', enabled: true, config: {}, secret_enc: null },
    ])
    const m = await db.query(
      `SELECT m.tag, m.model, m.variant, m.dims, m.family, m.catalog_key, m.max_input_tokens, m.query_prefix,
              m.passage_prefix, m.origin, m.enabled, m.options, p.default_model_id = m.id AS is_default
         FROM embedding_models m JOIN embedding_providers p ON p.id = m.provider_id`,
    )
    expect(m.rows).toEqual([
      {
        tag: LOCAL_TAG,
        model: 'Xenova/multilingual-e5-small',
        variant: 'q8',
        dims: 384,
        family: 'multilingual-e5-small',
        catalog_key: 'local/multilingual-e5-small',
        max_input_tokens: 512,
        query_prefix: 'query: ',
        passage_prefix: 'passage: ',
        origin: 'builtin',
        enabled: true,
        options: {},
        is_default: true,
      },
    ])
  })

  it('leaves 0.9.1 projects alone', async () => {
    if (!canCreate) return
    const r = await db.query('SELECT embedding_model, settings FROM projects WHERE id = $1', [projectId])
    expect(r.rows).toEqual([
      { embedding_model: 'ollama:embeddinggemma/768', settings: { embedding: { provider: 'ollama' } } },
    ])
  })

  it('the tag CHECK is the text of EMBEDDING_TAG_RE, and refuses what it refuses', async () => {
    if (!canCreate) return
    const def = await db.query<{ d: string }>(
      "SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'embedding_models_tag_check'",
    )
    expect(def.rows[0]?.d).toContain(EMBEDDING_TAG_RE.source)
    await rolledBack(async () => {
      await db.query("INSERT INTO embedding_providers (id, kind) VALUES ('lmstudio', 'openai_compatible')")
      await expect(
        db.query(
          `INSERT INTO embedding_models (provider_id, kind, tag, model, dims, max_input_tokens)
           VALUES ('lmstudio', 'openai_compatible', 'lmstudio:x''y/3', 'x', 3, 512)`,
        ),
      ).rejects.toThrow(/embedding_models_tag_check/)
    })
  })

  it('provider ids follow the shared pattern; the four built-in ids are reserved for their own kind', async () => {
    if (!canCreate) return
    const def = await db.query<{ d: string }>(
      "SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'embedding_providers_id_check'",
    )
    expect(def.rows[0]?.d).toContain(PROVIDER_ID_RE.source)
    for (const [id, kind, constraint] of [
      ['ollama', 'openai_compatible', 'embedding_providers_reserved_ids'],
      ['openai', 'gemini', 'embedding_providers_reserved_ids'],
      ['Bad', 'ollama', 'embedding_providers_id_check'],
      ['x', 'nope', 'embedding_providers_kind_check'],
    ] as const) {
      await rolledBack(() =>
        expect(
          db.query('INSERT INTO embedding_providers (id, kind) VALUES ($1, $2)', [id, kind]),
        ).rejects.toThrow(constraint),
      )
    }
    await rolledBack(async () => {
      await db.query(
        "INSERT INTO embedding_providers (id, kind) VALUES ('ollama', 'ollama'), ('ollama-gpu', 'ollama')",
      )
    })
  })

  it('secret_enc takes only the sealed format', async () => {
    if (!canCreate) return
    await rolledBack(() =>
      expect(
        db.query(
          "INSERT INTO embedding_providers (id, kind, secret_enc) VALUES ('openai', 'openai', 'sk-plain')",
        ),
      ).rejects.toThrow(/embedding_providers_secret_enc_check/),
    )
    await rolledBack(() =>
      db.query(
        "INSERT INTO embedding_providers (id, kind, secret_enc) VALUES ('openai', 'openai', 'v1.AAAAAAAAAAA.BBBBBBBBBBBBBBBB.cipher_text-1')",
      ),
    )
  })

  it('model names: no @ except Cloudflare’s prefix; per-kind patterns; a model row must match its provider’s kind', async () => {
    if (!canCreate) return
    const add = (provider: string, kind: string, model: string, tag: string) =>
      db.query(
        'INSERT INTO embedding_models (provider_id, kind, tag, model, dims, max_input_tokens) VALUES ($1,$2,$3,$4,768,512)',
        [provider, kind, tag, model],
      )
    await rolledBack(async () => {
      await db.query(
        "INSERT INTO embedding_providers (id, kind) VALUES ('cf', 'cloudflare'), ('gem', 'gemini'), ('lm', 'openai_compatible')",
      )
      await add('cf', 'cloudflare', '@cf/baai/bge-base-en-v1.5', 'cf:@cf/baai/bge-base-en-v1.5@cls/768')
      await add('gem', 'gemini', 'gemini-embedding-001', 'gem:gemini-embedding-001/768')
      await add('lm', 'openai_compatible', 'nomic/embed', 'lm:nomic/embed/768')
    })
    for (const [provider, kind, model, constraint] of [
      ['lm', 'openai_compatible', 'a@b', 'embedding_models_model_check'],
      ['cf', 'cloudflare', '@cf/baai/../x', 'embedding_models_cloudflare_model'],
      ['cf', 'cloudflare', 'baai/bge-m3', 'embedding_models_cloudflare_model'],
      ['gem', 'gemini', 'models/x', 'embedding_models_gemini_model'],
      ['lm', 'cloudflare', '@cf/baai/bge-m3', 'embedding_models_provider_fk'],
    ] as const) {
      await rolledBack(async () => {
        await db.query(
          "INSERT INTO embedding_providers (id, kind) VALUES ('cf', 'cloudflare'), ('gem', 'gemini'), ('lm', 'openai_compatible')",
        )
        await expect(add(provider, kind, model, `${provider}:t/768`)).rejects.toThrow(constraint)
      })
    }
  })

  it('a provider with models cannot be deleted; a deleted default model clears the provider default', async () => {
    if (!canCreate) return
    await rolledBack(() =>
      expect(db.query("DELETE FROM embedding_providers WHERE id = 'local'")).rejects.toThrow(
        /embedding_models_provider_fk/,
      ),
    )
    await rolledBack(async () => {
      await db.query("DELETE FROM embedding_models WHERE provider_id = 'local'")
      const r = await db.query("SELECT default_model_id FROM embedding_providers WHERE id = 'local'")
      expect(r.rows).toEqual([{ default_model_id: null }])
    })
  })

  it('the default-model FK is deferred: a provider and its default model are written in one transaction', async () => {
    if (!canCreate) return
    await rolledBack(async () => {
      const id = '00000000-0000-4000-8000-000000000001'
      await db.query(
        "INSERT INTO embedding_providers (id, kind, config, default_model_id) VALUES ('ollama', 'ollama', '{\"base_url\":\"http://ollama:11434\"}', $1)",
        [id],
      )
      await db.query(
        `INSERT INTO embedding_models (id, provider_id, kind, tag, model, dims, max_input_tokens, origin)
         VALUES ($1, 'ollama', 'ollama', 'ollama:embeddinggemma/768', 'embeddinggemma', 768, 2048, 'env')`,
        [id],
      )
      await db.query('SET CONSTRAINTS ALL IMMEDIATE') // checks the deferred FK now, inside the transaction
      const r = await db.query("SELECT default_model_id FROM embedding_providers WHERE id = 'ollama'")
      expect(r.rows).toEqual([{ default_model_id: id }])
    })
  })

  it('ollama_pulls: one open pull per provider and model; rows go with their provider', async () => {
    if (!canCreate) return
    await rolledBack(async () => {
      await db.query("INSERT INTO embedding_providers (id, kind, config) VALUES ('ollama', 'ollama', '{}')")
      await db.query(
        "INSERT INTO ollama_pulls (provider_id, model, reason) VALUES ('ollama', 'bge-m3', 'enable')",
      )
      await db.query('SAVEPOINT s')
      await expect(
        db.query(
          "INSERT INTO ollama_pulls (provider_id, model, reason) VALUES ('ollama', 'bge-m3', 'manual')",
        ),
      ).rejects.toThrow(/ollama_pulls_open_idx/)
      await db.query('ROLLBACK TO SAVEPOINT s')
      await db.query("UPDATE ollama_pulls SET status = 'done'")
      await db.query(
        "INSERT INTO ollama_pulls (provider_id, model, reason) VALUES ('ollama', 'bge-m3', 'manual')",
      )
      await db.query('SAVEPOINT s2')
      await expect(
        db.query("INSERT INTO ollama_pulls (provider_id, model, reason) VALUES ('ollama', 'x', 'bogus')"),
      ).rejects.toThrow(/ollama_pulls_reason_check/)
      await db.query('ROLLBACK TO SAVEPOINT s2')
      await db.query(
        "INSERT INTO embedding_provider_status (provider_id, checked_at, reachable) VALUES ('ollama', now(), true)",
      )
      await db.query("DELETE FROM embedding_providers WHERE id = 'ollama'")
      const left = await db.query(
        'SELECT (SELECT count(*)::int FROM ollama_pulls) AS pulls, (SELECT count(*)::int FROM embedding_provider_status) AS status',
      )
      expect(left.rows).toEqual([{ pulls: 0, status: 0 }])
    })
  })
})
