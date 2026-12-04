/**
 * The agent request log (api.md 10.3, ADR-0018): one row per MCP tool call and per CLI call on
 * `/p/:slug/api`, kept 14 days. Project admins and instance admins read it; members see only the last
 * read and the last write on the dashboard.
 */

/** A read tool / GET, or a write tool / POST. */
export const REQUEST_KINDS = ['read', 'write'] as const
export type RequestKind = (typeof REQUEST_KINDS)[number]

/** `mcp`: a `spoor_*` tool call; `cli`: the spoor CLI and its hooks on the bearer REST API. */
export const REQUEST_SURFACES = ['mcp', 'cli'] as const
export type RequestSurface = (typeof REQUEST_SURFACES)[number]

/** Rows older than this are deleted by the `purge-ephemeral` job. */
export const REQUEST_LOG_KEEP_DAYS = 14

/** Who made a request: the person (or `service:<name>`), the token and the agent. */
export interface RequestActorJson {
  user_id: string | null
  /** The user's email, or `service:<token name>`. */
  label: string
  token: { id: string | null; name: string | null; prefix: string | null }
  /** MCP `initialize` client (`claude-code/2.1.303`) or the CLI user agent. */
  client_name: string | null
}

/** A row of `GET /api/v1/projects/:slug/requests`. */
export interface RequestRowJson {
  id: number
  at: string
  kind: RequestKind
  surface: RequestSurface
  /** The tool name (`spoor_search`) or `METHOD /path` (`GET /context`). */
  operation: string
  actor: RequestActorJson
  /** The space the request targeted or wrote, when there was one. */
  space: string | null
  /** The memory type the request filtered on or wrote, when there was one. */
  memory_type: string | null
  /** Handles read or written, in order (at most 50). */
  handles: string[]
  /** The search or digest query, at most 200 characters. */
  query: string | null
  /** `ok`, or the error code. */
  outcome: string
  duration_ms: number
  /** Other arguments: digest files, tags, budget, HTTP status. */
  data: Record<string, unknown>
}

/** The newest read or write of a project, for the dashboard (any member). */
export interface LastRequestJson {
  at: string
  surface: RequestSurface
  operation: string
  actor: { label: string; client_name: string | null }
}

/** At most this many operations get their own series in the per-day breakdown; the rest are `other`. */
export const REQUEST_STATS_OPERATIONS_MAX = 8
/** The label of the series that holds every operation past the first {@link REQUEST_STATS_OPERATIONS_MAX}. */
export const REQUEST_STATS_OTHER = 'other'

/** The four groups of the day chart: the request log's operations by what an agent does with them. */
export const REQUEST_STATS_GROUPS = ['search', 'get', 'context', 'other'] as const
export type RequestStatsGroup = (typeof REQUEST_STATS_GROUPS)[number]

/**
 * The chart group of an operation: `spoor_search` is `search`, `spoor_get` is `get`, `spoor_context` and `GET /context`
 * (the digest) and `spoor_recall` and `GET /recall` are `context` ("context and recall"), everything else, the writes
 * included, is `other`.
 */
export function requestOperationGroup(op: string): RequestStatsGroup {
  const name = op.replace(/^spoor_/, '').replace(/^[A-Z]+ \//, '')
  if (name === 'search') return 'search'
  if (name === 'get') return 'get'
  if (name === 'context' || name === 'recall') return 'context'
  return 'other'
}

/**
 * `GET /api/v1/projects/:slug/requests/stats` (api.md 10.3): the project's request log aggregated over the
 * kept 14 UTC days. No session identity: the log does not hold one.
 */
export interface RequestStatsJson {
  window: { days: number; from: string; to: string }
  totals: { requests: number; reads: number; writes: number; errors: number }
  /** Per operation and surface, busiest first (at most 50). */
  by_operation: {
    operation: string
    surface: RequestSurface
    kind: RequestKind
    requests: number
    errors: number
  }[]
  /** Per outcome (`ok` or the error code), most frequent first (at most 30). */
  by_outcome: { outcome: string; requests: number }[]
  by_surface: { surface: RequestSurface; requests: number; errors: number }[]
  /** The series names of `per_day[].operations`: the busiest operations, then `other` when needed. */
  series: string[]
  /** Every one of the 14 days, zeros included; `operations` and `outcomes` hold the non-zero counts. */
  per_day: {
    day: string
    requests: number
    errors: number
    operations: Record<string, number>
    /** Every operation of the day by chart group (all four keys, zeros included), counted before the fold into `other`. */
    groups: Record<RequestStatsGroup, number>
    outcomes: Record<string, number>
  }[]
  /**
   * MCP searches (`spoor_search`: the only search operation the log holds, the hooks use `GET /context` and
   * `GET /recall`) that succeeded and, of those, the ones whose row holds at least one handle; `hit_rate` is null without searches. Rows written before handles were logged count as misses.
   */
  searches: { total: number; with_hits: number; hit_rate: number | null }
}
