/**
 * Reading the agent request log (api.md 10.3, ADR-0018): the filtered, cursor-paged list for project and
 * instance admins, the newest read and write for the dashboard, and the newest rows for admins there. Rows
 * are written by `RequestLog`.
 */
import {
  type DashboardRequestJson,
  type LastRequestJson,
  REQUEST_KINDS,
  REQUEST_LOG_KEEP_DAYS,
  REQUEST_STATS_OPERATIONS_MAX,
  REQUEST_STATS_OTHER,
  REQUEST_SURFACES,
  type RequestKind,
  type RequestRowJson,
  type RequestStatsJson,
  type RequestSurface,
  requestOperationGroup,
} from '@spoor/shared'
import { and, desc, eq, gte, ilike, lt, or, type SQL, sql } from 'drizzle-orm'
import { z } from 'zod'
import { requestLog } from '../../db/schema.js'
import { escapeLike } from '../../lib/db.js'
import type { ServerDeps } from '../../lib/deps.js'
import { decodeTypedCursor, page, paginationQuery } from '../../lib/pagination.js'
import type { ProjectAccess } from '../projects/index.js'

const filterText = z.string().min(1).max(200)

export const requestLogQuery = z.strictObject({
  kind: z.enum(REQUEST_KINDS).optional(),
  surface: z.enum(REQUEST_SURFACES).optional(),
  /** Exact tool name or `METHOD /path`. */
  operation: filterText.optional(),
  /** Actor label, token name or client name substring, case-insensitive. */
  actor: filterText.optional(),
  since: z.iso.datetime({ offset: true }).optional(),
  until: z.iso.datetime({ offset: true }).optional(),
  ...paginationQuery,
})

/** `GET …/requests/stats` takes no parameters; an unknown one is 400. */
export const requestStatsQuery = z.strictObject({})

const DAY_MS = 86_400_000
const BY_OPERATION_LIMIT = 50
const BY_OUTCOME_LIMIT = 30
const num = (v: unknown) => Number(v ?? 0)

type RequestLogQuery = z.output<typeof requestLogQuery>
type Row = typeof requestLog.$inferSelect

export function requestRowJson(r: Row): RequestRowJson {
  return {
    id: r.id,
    at: r.at.toISOString(),
    kind: r.kind,
    surface: r.surface,
    operation: r.operation,
    actor: {
      user_id: r.actorUserId,
      label: r.actorLabel,
      token: { id: r.tokenId, name: r.tokenName, prefix: r.tokenPrefix },
      client_name: r.clientName,
    },
    space: r.space,
    memory_type: r.memoryType,
    handles: r.handles,
    query: r.query,
    outcome: r.outcome,
    duration_ms: r.durationMs,
    data: r.data,
  }
}

export class RequestLogService {
  constructor(private readonly deps: ServerDeps) {}

  /** `GET /api/v1/projects/:slug/requests`: project admins and instance admins; newest first, cursor on id. */
  async list(access: ProjectAccess, q: RequestLogQuery) {
    access.assert('requests.read')
    const conds: (SQL | undefined)[] = [eq(requestLog.projectId, access.project.id)]
    if (q.kind !== undefined) conds.push(eq(requestLog.kind, q.kind))
    if (q.surface !== undefined) conds.push(eq(requestLog.surface, q.surface))
    if (q.operation !== undefined) conds.push(eq(requestLog.operation, q.operation))
    if (q.actor !== undefined) {
      const like = `%${escapeLike(q.actor)}%`
      conds.push(
        or(
          ilike(requestLog.actorLabel, like),
          ilike(requestLog.tokenName, like),
          ilike(requestLog.clientName, like),
        ),
      )
    }
    if (q.since !== undefined) conds.push(gte(requestLog.at, new Date(q.since)))
    if (q.until !== undefined) conds.push(lt(requestLog.at, new Date(q.until)))
    if (q.cursor !== undefined) {
      const [id] = decodeTypedCursor(q.cursor, ['int'] as const)
      conds.push(lt(requestLog.id, id))
    }
    const rows = await this.deps.db
      .select()
      .from(requestLog)
      .where(and(...conds))
      .orderBy(desc(requestLog.id))
      .limit(q.limit + 1)
    return page(rows, q.limit, (r) => [r.id], requestRowJson)
  }

  /**
   * `GET /api/v1/projects/:slug/requests/stats`: PA and IA. Four grouped queries over the project's rows of the
   * last 14 UTC days (`request_log_project_at_idx`); the day series is gap-free.
   */
  async stats(access: ProjectAccess, now = Date.now()): Promise<RequestStatsJson> {
    access.assert('requests.read')
    const { db } = this.deps
    const pid = access.project.id
    const today = Math.floor(now / DAY_MS) * DAY_MS
    const from = new Date(today - (REQUEST_LOG_KEEP_DAYS - 1) * DAY_MS).toISOString().slice(0, 10)
    const to = new Date(today).toISOString().slice(0, 10)
    const start = `${from}T00:00:00Z`
    const where = sql`project_id = ${pid} AND at >= ${start}::timestamptz`
    const [totals, ops, outcomes, surfaces, perDay, searches] = await Promise.all([
      db.execute<Record<string, string | number>>(sql`SELECT count(*) AS requests,
        count(*) FILTER (WHERE kind = 'read') AS reads, count(*) FILTER (WHERE kind = 'write') AS writes,
        count(*) FILTER (WHERE outcome <> 'ok') AS errors FROM request_log WHERE ${where}`),
      db.execute<Record<string, string | number>>(sql`SELECT operation, surface, kind, count(*) AS requests,
        count(*) FILTER (WHERE outcome <> 'ok') AS errors FROM request_log WHERE ${where}
        GROUP BY 1, 2, 3 ORDER BY count(*) DESC, 1, 2 LIMIT ${BY_OPERATION_LIMIT}`),
      db.execute<Record<string, string | number>>(sql`SELECT outcome, count(*) AS requests
        FROM request_log WHERE ${where} GROUP BY 1 ORDER BY count(*) DESC, 1 LIMIT ${BY_OUTCOME_LIMIT}`),
      db.execute<Record<string, string | number>>(sql`SELECT surface, count(*) AS requests,
        count(*) FILTER (WHERE outcome <> 'ok') AS errors FROM request_log WHERE ${where} GROUP BY 1 ORDER BY 1`),
      db.execute<
        Record<string, string | number>
      >(sql`SELECT to_char((at AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS day,
        operation, outcome, count(*) AS n FROM request_log WHERE ${where} GROUP BY 1, 2, 3`),
      db.execute<Record<string, string | number>>(sql`SELECT count(*) AS total,
        count(*) FILTER (WHERE cardinality(handles) > 0) AS with_hits FROM request_log
        WHERE ${where} AND operation = 'spoor_search' AND outcome = 'ok'`),
    ])
    // the series: the busiest operations of the window (summed over surfaces), the rest folded into `other`
    const byOp = new Map<string, number>()
    for (const r of perDay.rows)
      byOp.set(String(r.operation), (byOp.get(String(r.operation)) ?? 0) + num(r.n))
    const ranked = [...byOp].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([o]) => o)
    const named = new Set(ranked.slice(0, REQUEST_STATS_OPERATIONS_MAX))
    const series = [...named]
    if (ranked.length > named.size) series.push(REQUEST_STATS_OTHER)
    const days = new Map<string, RequestStatsJson['per_day'][number]>()
    for (let i = 0; i < REQUEST_LOG_KEEP_DAYS; i++) {
      const day = new Date(today - (REQUEST_LOG_KEEP_DAYS - 1 - i) * DAY_MS).toISOString().slice(0, 10)
      days.set(day, {
        day,
        requests: 0,
        errors: 0,
        operations: {},
        groups: { search: 0, get: 0, context: 0, other: 0 },
        outcomes: {},
      })
    }
    for (const r of perDay.rows) {
      const d = days.get(String(r.day))
      if (!d) continue
      const n = num(r.n)
      const op = named.has(String(r.operation)) ? String(r.operation) : REQUEST_STATS_OTHER
      d.requests += n
      if (r.outcome !== 'ok') d.errors += n
      d.operations[op] = (d.operations[op] ?? 0) + n
      // the chart groups come from every operation, not from the series above
      d.groups[requestOperationGroup(String(r.operation))] += n
      d.outcomes[String(r.outcome)] = (d.outcomes[String(r.outcome)] ?? 0) + n
    }
    const t = totals.rows[0] ?? {}
    const sr = searches.rows[0] ?? {}
    const total = num(sr.total)
    return {
      window: { days: REQUEST_LOG_KEEP_DAYS, from, to },
      totals: {
        requests: num(t.requests),
        reads: num(t.reads),
        writes: num(t.writes),
        errors: num(t.errors),
      },
      by_operation: ops.rows.map((r) => ({
        operation: String(r.operation),
        surface: r.surface as RequestSurface,
        kind: r.kind as RequestKind,
        requests: num(r.requests),
        errors: num(r.errors),
      })),
      by_outcome: outcomes.rows.map((r) => ({ outcome: String(r.outcome), requests: num(r.requests) })),
      by_surface: surfaces.rows.map((r) => ({
        surface: r.surface as RequestSurface,
        requests: num(r.requests),
        errors: num(r.errors),
      })),
      series,
      per_day: [...days.values()],
      searches: {
        total,
        with_hits: num(sr.with_hits),
        hit_rate: total === 0 ? null : num(sr.with_hits) / total,
      },
    }
  }

  /** The newest read and write of the project (dashboard; any member may see these two). */
  async last(projectId: string): Promise<Record<RequestKind, LastRequestJson | null>> {
    const newest = async (kind: RequestKind): Promise<LastRequestJson | null> => {
      const [r] = await this.deps.db
        .select({
          at: requestLog.at,
          surface: requestLog.surface,
          operation: requestLog.operation,
          label: requestLog.actorLabel,
          clientName: requestLog.clientName,
        })
        .from(requestLog)
        .where(and(eq(requestLog.projectId, projectId), eq(requestLog.kind, kind)))
        .orderBy(desc(requestLog.id))
        .limit(1)
      if (!r) return null
      return {
        at: r.at.toISOString(),
        surface: r.surface as RequestSurface,
        operation: r.operation,
        actor: { label: r.label, client_name: r.clientName },
      }
    }
    const [read, write] = await Promise.all([newest('read'), newest('write')])
    return { read, write }
  }

  /**
   * The newest `n` requests of the project for the dashboard's "Latest activity" (index
   * `request_log_project_idx`). No query, handles or token ids: the caller checks `requests.read`.
   */
  async latest(projectId: string, n: number): Promise<DashboardRequestJson[]> {
    const rows = await this.deps.db
      .select({
        id: requestLog.id,
        at: requestLog.at,
        kind: requestLog.kind,
        surface: requestLog.surface,
        operation: requestLog.operation,
        label: requestLog.actorLabel,
        clientName: requestLog.clientName,
        tokenName: requestLog.tokenName,
        outcome: requestLog.outcome,
      })
      .from(requestLog)
      .where(eq(requestLog.projectId, projectId))
      .orderBy(desc(requestLog.id))
      .limit(n)
    return rows.map((r) => ({
      id: r.id,
      at: r.at.toISOString(),
      kind: r.kind,
      surface: r.surface,
      operation: r.operation,
      actor: { label: r.label, client_name: r.clientName, token_name: r.tokenName },
      outcome: r.outcome,
    }))
  }
}
