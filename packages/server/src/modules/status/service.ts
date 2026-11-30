/**
 * The instance status page (`GET /api/v1/status`, IA; api.md section 10.4): what this deployment runs (version,
 * Node, embedding providers), how much it holds (records per table, chunk embeddings per model, database and
 * table sizes) and how the process is doing (uptime, memory, load, DB pool, open 2025-era MCP sessions). Read-only,
 * secret-free: no keys, no URLs with credentials, no item text.
 */
import os from 'node:os'
import { sql } from 'drizzle-orm'
import type { ServerDeps } from '../../lib/deps.js'
import { VERSION } from '../../version.js'
import {
  healthJson,
  isDynamicRegistry,
  listPulls,
  modelLabel,
  modelState,
  providerStatusRows,
  readModelHealth,
} from '../search/index.js'

export interface StatusSources {
  /**
   * Open MCP sessions (the mcp module's session table): 2025-era clients only. A 2026-07-28 client is
   * stateless and holds none, so this is not a count of connected agents.
   */
  mcpSessions: () => number
  /** The scheduler runs jobs on this instance (`SPOOR_JOBS=on`). */
  jobsEnabled: () => boolean
  /**
   * The backup module's line (0.8, ADR-0040): schedule on, available, newest good backup, overdue (on and the
   * newest good backup older than twice the cadence, which the page shows as a warning). Absent = null.
   */
  backups?: () => Promise<BackupStatusLine>
}

/** `StatusJson.backups` (the backup module's `BackupStatusSummary`). */
export interface BackupStatusLine {
  enabled: boolean
  available: boolean
  reason: string | null
  last_good_at: string | null
  next_due_at: string | null
  overdue: boolean
}

/** `pg.Pool` counters, when the drizzle handle exposes its pool. */
interface PoolLike {
  totalCount: number
  idleCount: number
  waitingCount: number
}

const n = (v: unknown) => Number(v ?? 0)
const startedAt = new Date(Date.now() - process.uptime() * 1000)

export class StatusService {
  constructor(
    private readonly deps: ServerDeps,
    private readonly sources: StatusSources,
  ) {}

  async get() {
    const { db, config, ports } = this.deps
    const backupsLine = this.sources.backups
      ? this.sources.backups().catch(() => null)
      : Promise.resolve(null)
    const [counts, items, chunks, models, pg, exts, tables, backups, embedding] = await Promise.all([
      db.execute<Record<string, string | number>>(sql`SELECT
        (SELECT count(*) FROM projects WHERE kind = 'project') AS projects,
        (SELECT count(*) FROM users) AS users,
        (SELECT count(*) FROM users WHERE disabled_at IS NULL) AS users_active,
        (SELECT count(*) FROM memberships) AS memberships,
        (SELECT count(*) FROM tokens WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())) AS tokens_active,
        (SELECT count(*) FROM sessions WHERE expires_at > now()) AS web_sessions,
        (SELECT count(*) FROM item_revisions) AS revisions,
        (SELECT count(*) FROM edges) AS edges,
        (SELECT count(*) FROM audit_log) AS audit_rows,
        (SELECT count(*) FROM request_log) AS request_log_rows,
        (SELECT count(*) FROM job_runs) AS job_runs`),
      db.execute<{ space: string; lifecycle: string; n: number }>(
        sql`SELECT space, lifecycle, count(*)::int AS n FROM items GROUP BY 1, 2 ORDER BY 1, 2`,
      ),
      db.execute<{ model: string; dims: number; chunks: number; pending: number; parked: number }>(
        sql`SELECT model, dims, count(*)::int AS chunks, count(*) FILTER (WHERE embedding IS NULL)::int AS pending,
          count(*) FILTER (WHERE embedding IS NULL AND embed_next_at = 'infinity')::int AS parked
          FROM chunks GROUP BY 1, 2 ORDER BY 3 DESC`,
      ),
      db.execute<{ model: string; projects: number; reembedding: number }>(
        sql`SELECT embedding_model AS model, count(*)::int AS projects,
          count(*) FILTER (WHERE embedding_target IS NOT NULL)::int AS reembedding
          FROM projects GROUP BY 1 ORDER BY 2 DESC`,
      ),
      db.execute<{ version: string; database: string; size: string; connections: number }>(
        sql`SELECT current_setting('server_version') AS version, current_database() AS database,
          pg_database_size(current_database()) AS size,
          (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database()) AS connections`,
      ),
      db.execute<{ name: string; version: string }>(
        sql`SELECT extname AS name, extversion AS version FROM pg_extension ORDER BY 1`,
      ),
      db.execute<{ name: string; bytes: string; rows: string }>(
        sql`SELECT c.relname AS name, pg_total_relation_size(c.oid) AS bytes, greatest(c.reltuples, 0)::bigint AS rows
          FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
          WHERE c.relkind IN ('r', 'p') AND ns.nspname = current_schema()
          ORDER BY 2 DESC`,
      ),
      backupsLine,
      this.embedding(),
    ])

    const c = counts.rows[0] ?? {}
    const itemTotals: Record<string, Record<string, number>> = {}
    for (const r of items.rows) {
      itemTotals[r.space] = { ...itemTotals[r.space], [r.lifecycle]: r.n }
    }
    const pgRow = pg.rows[0]
    const pool = (db as unknown as { $client?: Partial<PoolLike> }).$client
    const mem = process.memoryUsage()
    const def = ports.embeddings.defaultProvider

    return {
      instance: {
        version: VERSION,
        public_url: config.publicOrigin,
        started_at: startedAt.toISOString(),
        uptime_s: Math.round(process.uptime()),
        node: process.version,
        platform: `${process.platform}/${process.arch}`,
        hostname: os.hostname(),
        jobs_enabled: this.sources.jobsEnabled(),
      },
      embedding: {
        default: {
          name: def.name,
          model: def.model,
          variant: def.variant,
          dims: def.dims,
          tag: def.tag,
          max_input_tokens: def.maxInputTokens,
        },
        ...embedding,
        local_threads: config.SPOOR_EMBED_THREADS,
        chunks: chunks.rows,
        projects_by_model: models.rows,
      },
      records: {
        projects: n(c.projects),
        users: n(c.users),
        users_active: n(c.users_active),
        memberships: n(c.memberships),
        tokens_active: n(c.tokens_active),
        web_sessions: n(c.web_sessions),
        items: itemTotals,
        items_total: items.rows.reduce((a, r) => a + r.n, 0),
        revisions: n(c.revisions),
        edges: n(c.edges),
        chunks: chunks.rows.reduce((a, r) => a + r.chunks, 0),
        chunks_pending: chunks.rows.reduce((a, r) => a + r.pending, 0),
        audit_rows: n(c.audit_rows),
        request_log_rows: n(c.request_log_rows),
        job_runs: n(c.job_runs),
      },
      database: {
        version: pgRow?.version ?? null,
        name: pgRow?.database ?? null,
        size_bytes: n(pgRow?.size),
        connections: pgRow?.connections ?? null,
        extensions: exts.rows,
        tables: tables.rows.map((t) => ({ name: t.name, bytes: n(t.bytes), rows_estimate: n(t.rows) })),
        pool: {
          max: config.SPOOR_DB_POOL_MAX,
          total: pool?.totalCount ?? null,
          idle: pool?.idleCount ?? null,
          waiting: pool?.waitingCount ?? null,
        },
      },
      // the newest release, from the update check's cache (null while off or unknown); never waits on the network
      update: ports.updates.current(),
      // scheduled backups: `overdue` is the page's warning (null when the backup module is not wired)
      backups,
      runtime: {
        rss_bytes: mem.rss,
        heap_used_bytes: mem.heapUsed,
        heap_total_bytes: mem.heapTotal,
        external_bytes: mem.external,
        load_avg: os.loadavg(),
        cpus: os.availableParallelism(),
        system_memory_bytes: os.totalmem(),
        system_free_bytes: os.freemem(),
        mcp_sessions: this.sources.mcpSessions(),
      },
    }
  }

  /**
   * The 0.10 part of the embedding block (embedding-providers.md sections 10.2 and 11.2): every enabled model with
   * its state and health, the providers with their state and last probe, whether the instance default can embed,
   * the projects whose settings name a model this instance does not enable, and each Ollama provider's models,
   * loaded models and open pulls. `pull_active` tells the page to poll `GET /embedding/pulls`.
   */
  async embedding() {
    const { db, ports } = this.deps
    const registry = ports.embeddings
    const [health, status, pulls, projectRows] = await Promise.all([
      readModelHealth(db),
      providerStatusRows(db),
      listPulls(db, { open: true }),
      db.execute<{ slug: string; name: string; embedding_model: string; settings: unknown }>(
        sql`SELECT slug, name, embedding_model, settings FROM projects ORDER BY slug COLLATE "C"`,
      ),
    ])
    const models = registry.list().map((p) => ({
      tag: p.tag,
      label: modelLabel(registry, p.tag),
      provider: p.name,
      kind: p.kind,
      model: p.model,
      dims: p.dims,
      remote: p.remote,
      state: modelState(registry, p.tag),
      health: healthJson(health, p.tag),
    }))
    const def = registry.defaultProvider
    const dyn = isDynamicRegistry(registry) ? registry : null
    const providers = dyn
      ? [...dyn.snapshot.providers.values()].map((p) => {
          const st = status.get(p.id)
          return {
            id: p.id,
            kind: p.kind,
            enabled: p.enabled,
            state: !p.enabled
              ? 'disabled'
              : p.unusable?.kind === 'env_conflict'
                ? 'env_conflict'
                : [...dyn.snapshot.models.values()].some(
                      (m) => m.provider_id === p.id && dyn.stateOf(m.tag)?.kind === 'secret_unavailable',
                    )
                  ? 'secret_unavailable'
                  : 'ok',
            status: st
              ? { checked_at: st.checked_at, reachable: st.reachable, version: st.version, error: st.error }
              : null,
          }
        })
      : [...new Map(registry.list().map((p) => [p.name, p])).values()].map((p) => ({
          id: p.name,
          kind: p.kind,
          enabled: true,
          state: 'ok',
          status: null,
        }))
    const ollama: StatusOllamaJson[] = dyn
      ? [...dyn.snapshot.providers.values()]
          .filter((p) => p.kind === 'ollama')
          .map((p) => {
            const st = status.get(p.id)
            const present = new Set((st?.models ?? []).map((m) => ollamaName(m.name)))
            const configured = [...dyn.snapshot.models.values()].filter((m) => m.provider_id === p.id)
            const names = new Set(configured.map((m) => ollamaName(m.model)))
            return {
              provider: p.id,
              reachable: st ? st.reachable : null,
              version: st?.version ?? null,
              checked_at: st?.checked_at ?? null,
              error: st?.error ?? null,
              models: [
                ...configured.map((m) => ({
                  name: m.model,
                  enabled: m.enabled,
                  present: present.has(ollamaName(m.model)),
                })),
                // what the server has besides (shown in grey)
                ...(st?.models ?? [])
                  .filter((m) => !names.has(ollamaName(m.name)))
                  .map((m) => ({ name: m.name, enabled: false, present: true })),
              ],
              loaded: (st?.loaded ?? []).map((l) => ({
                name: l.name,
                size_vram: Number(l.size_vram ?? 0),
                expires_at: l.expires_at ?? null,
              })),
              pulls: pulls.filter((x) => x.provider === p.id),
            }
          })
      : []
    return {
      models,
      providers,
      default_unusable: modelState(registry, def.tag) !== 'ok',
      projects_on_disabled_model: projectRows.rows
        .filter((r) => (registry.forSettings ? registry.forSettings(r.settings) : def) === undefined)
        .map((r) => ({ slug: r.slug, name: r.name, model: r.embedding_model })),
      ollama,
      pull_active: pulls.length > 0,
    }
  }
}

export type StatusJson = Awaited<ReturnType<StatusService['get']>>

/** `StatusJson.embedding.ollama[]`: one Ollama provider's last probe and its open pulls. */
export interface StatusOllamaJson {
  provider: string
  reachable: boolean | null
  version: string | null
  checked_at: string | null
  error: string | null
  models: { name: string; enabled: boolean; present: boolean }[]
  loaded: { name: string; size_vram: number; expires_at: string | null }[]
  pulls: Awaited<ReturnType<typeof listPulls>>
}

/** `name` and `name:latest` are the same Ollama model. */
const ollamaName = (n: string) => (n.endsWith(':latest') ? n.slice(0, -':latest'.length) : n)
