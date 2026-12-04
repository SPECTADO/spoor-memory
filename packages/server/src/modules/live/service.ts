/**
 * Live agent sessions (api.md sections 4.1 and 7.4, data-model.md section 4).
 *
 * Writing: every event of the CLI reporter is one statement on `live_sessions`, so counters are atomic and a
 * restart loses nothing. The statement itself checks `live.enabled` under a share lock on the project row, so an
 * event in flight while an admin switches live sessions off (which deletes the rows under the row's update lock)
 * either lands before the delete or is refused: no row is left behind. State, tool and prompt follow the event
 * clock (`ts`, capped at the server's): an event older than what the row already shows changes counters only. An
 * ended row is reopened only by a later session start or prompt. Events inside a subagent touch only that
 * subagent's entry and the counters; the entry follows the event clock too, and a stopped subagent leaves a
 * marker so its late events do not bring it back.
 *
 * Reading: every live row of the project plus the newest finished ones (`liveFinishedKept`), and one derived
 * card per MCP client that has no hooks: its calls of the last half hour in the request log, grouped by token
 * and client name. Those cards are never stored. Live sessions come in an order that does not change while they
 * run (newest start first), so the cards of a polling page stay in place.
 *
 * 0.11 event history: in the same transaction as the session statement (so under the same share lock on the
 * project row) every event is also appended to `live_events`, a ring of `LIVE_EVENTS_MAX` rows per session counted
 * by `live_sessions.events_n` (no COUNT per event). Past the cap the oldest `tool` and `tool_end` rows go and
 * `stats.dropped` counts them; agent, Spoor, turn and session rows are never dropped (a protected event that still
 * does not fit is refused and counted apart, in `stats.refused`). A `prompt` row is a turn marker without text. A subagent is linked to the
 * `Agent` call that spawned it only when that is certain (`reconcileSpawns`). Nothing is written to `request_log`.
 */
import {
  cleanLine,
  isLiveStatus,
  isSpoorSkill,
  isSpoorTool,
  LIVE_AGENTS_MAX,
  LIVE_EVENTS_MAX,
  LIVE_EVENTS_PAGE,
  LIVE_KEEP,
  LIVE_LIMITS,
  LIVE_OWNER_MAX,
  LIVE_QUIET_S,
  LIVE_RATE_PER_MINUTE,
  LIVE_SESSION_ID_RE,
  LIVE_SKILL_NAMES_MAX,
  LIVE_SKILL_REPEAT_MS,
  LIVE_TIMEOUT_S,
  type LiveAgentDetailJson,
  type LiveAgentJson,
  type LiveAllResponse,
  type LiveEvent,
  type LiveEventJson,
  type LiveEventsResponse,
  type LiveLaneJson,
  type LiveModelSource,
  type LiveResponse,
  type LiveSessionDetailJson,
  type LiveSessionJson,
  type LiveSpoorLineJson,
  type LiveStatsJson,
  type LiveStatus,
  liveAgentFresh,
  liveFinishedKept,
  liveStatus,
  type ProjectRole,
  resolveProjectSettings,
} from '@spoor/shared'
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, type SQL, sql } from 'drizzle-orm'
import {
  type LiveAgentEntry,
  type LiveEventKind,
  type LiveStats,
  liveEvents,
  liveSessions,
  memberships,
  projects,
  users,
} from '../../db/schema.js'
import type { AuthContext } from '../../lib/auth-context.js'
import type { ServerDeps } from '../../lib/deps.js'
import { ApiError, loggableError } from '../../lib/errors.js'
import type { UserContext } from '../auth/index.js'
import { accessFor } from '../projects/index.js'
import { RateWindow } from './limiter.js'
import { livePruneStatement } from './prune.js'

/** The request-log operation of a skill file read through the MCP skills extension (mcp/skills.ts). */
const SKILL_READ_OPERATION = 'resources/read'

export interface LiveServiceOptions {
  now?: () => number
  /** Events per token and minute (tests lower it). */
  ratePerMinute?: number
}

/** What a `SubagentStart` reports as `agent_type` when the `Agent` call named no `subagent_type`. */
const DEFAULT_SUBAGENT_TYPE = 'general-purpose'
/** Spoor tools that only read; every other operation is counted as a write. */
const SPOOR_READ_OPS = new Set(['context', 'get', 'search'])
/** Event kinds the ring may drop, oldest first; every other kind is protected. */
const RING_KINDS = ['tool', 'tool_end'] as const
/** A request-log row matches a reported Spoor call within this many ms of its time. */
const MATCH_WINDOW_MS = 5000
/** Events a read-only match is attempted for in one go, and how old (ms) an unmatched event may be to be retried. */
const MATCH_BATCH = 10
const MATCH_RETRY_MS = 30_000
/** Handles copied from the request-log row into the event. */
const MATCH_HANDLES_MAX = 10
/** 0.11: an inject whose session row does not exist yet is kept this long (ms), for this many sessions, and this many injects each. */
const PENDING_INJECT_TTL_MS = 60_000
const PENDING_INJECT_KEYS = 500
const PENDING_INJECT_PER_KEY = 4
/** Better model source wins: what the transcript says beats the tool result, the call, the session's own model. */
const SOURCE_RANK: Record<string, number> = {
  transcript: 4,
  resolved: 3,
  meta: 3,
  requested: 2,
  inherited: 1,
}

type Tx = Pick<ServerDeps['db'], 'execute'>

/** An inject (`GET /context`, `GET /recall`) that arrived before its live session row existed. */
interface PendingInject {
  at: number
  via: 'digest' | 'recall'
  items: number
  tokens: number
}

/** One row of `live_events` as the service builds it. */
interface EventRow {
  kind: LiveEventKind
  ts: number
  agentId: string | null
  toolUseId: string | null
  promptId: string | null
  name: string | null
  target: string | null
  model: string | null
  modelSource: LiveModelSource | null
  durationMs: number | null
  outcome: string | null
  data: Record<string, unknown>
}

type BearerAuth = AuthContext & { project: NonNullable<AuthContext['project']> }
type LiveRow = typeof liveSessions.$inferSelect
/** The fields of a `projects` row that reading its live sessions needs. */
export type LiveProject = { id: string; settings: unknown; embeddingModel?: string | null }

/** Half of a surrogate pair on its own: JSON writes it as an escape that Postgres refuses in `jsonb`. */
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

/**
 * One stored line: no control characters, well-formed Unicode (a lone surrogate becomes U+FFFD), at most `max`
 * characters; `null` for nothing.
 */
export function clip(s: string | undefined, max: number): string | null {
  if (s === undefined) return null
  const line = [...cleanLine(s.replace(LONE_SURROGATE_RE, '\uFFFD'))].slice(0, max).join('').trim()
  return line === '' ? null : line
}

/** `u:<user id>`, or `t:<token id>` for a service token: whose session a row is. */
export function liveOwner(auth: Pick<AuthContext, 'user' | 'tokenId'>): string {
  return auth.user ? `u:${auth.user.id}` : `t:${auth.tokenId ?? ''}`
}

const iso = (d: Date) => d.toISOString()

/** A text[] literal from a list (drizzle writes a JS array in `sql` as a parenthesised list, not an array). */
const textArray = (list: readonly (string | null)[]): SQL => {
  const items = list.filter((x): x is string => x !== null)
  return items.length === 0
    ? sql`'{}'::text[]`
    : sql`ARRAY[${sql.join(
        items.map((x) => sql`${x}::text`),
        sql`, `,
      )}]::text[]`
}

/** The entry with a model, unless it already has one from a better source. */
function withModel(
  entry: LiveAgentEntry,
  model: string | null,
  source: LiveModelSource | null,
): LiveAgentEntry {
  if (model === null) return entry
  const have = entry.model ? (SOURCE_RANK[entry.model_source ?? ''] ?? 0) : -1
  if ((SOURCE_RANK[source ?? ''] ?? 0) < have) return entry
  return { ...entry, model, model_source: source }
}

export class LiveService {
  private readonly now: () => number
  private readonly rate: RateWindow

  constructor(
    private readonly deps: ServerDeps,
    opts: LiveServiceOptions = {},
  ) {
    this.now = opts.now ?? Date.now
    this.rate = new RateWindow({ limit: opts.ratePerMinute ?? LIVE_RATE_PER_MINUTE, now: this.now })
  }

  /** `live.enabled` of a project row (default on). */
  enabled(project: { settings: unknown; embeddingModel?: string | null }): boolean {
    return resolveProjectSettings(project.settings, project.embeddingModel).live.enabled
  }

  /**
   * `POST /p/:slug/api/live`: apply one event. 429 `rate_limited` over the token's budget, 403 `live_disabled`
   * when the project switched live sessions off (nothing is written). A new session of an owner who already has
   * `LIVE_OWNER_MAX` live ones is ignored without an error.
   */
  async report(auth: BearerAuth, ev: LiveEvent): Promise<void> {
    if (!this.rate.take(auth.tokenId ?? liveOwner(auth))) {
      throw new ApiError('rate_limited', { message: 'Too many live events from this token.' })
    }
    const L = LIVE_LIMITS
    const p = auth.project.id
    const owner = liveOwner(auth)
    const key = ev.session_id
    const ts = Math.min(ev.ts, this.now())
    const event = ev.event
    const agentId = clip(ev.agent?.id, L.agent)
    const main = agentId === null
    const toolName = clip(ev.tool?.name, L.tool_name)
    const toolTarget = clip(ev.tool?.target, L.target)
    const prompt = main && event === 'prompt' ? clip(ev.prompt, L.prompt) : null
    const model = main ? clip(ev.model, L.model) : null
    const effort = main ? clip(ev.effort, L.effort) : null
    const title = main ? clip(ev.title, L.title) : null
    const client = clip(ev.client, 40)
    // the main session's state: a prompt or a tool call means working; the end of a turn, and a session that
    // waits for the user (a permission dialog, the idle prompt), means idle
    const waits = main && (event === 'turn_end' || event === 'waiting')
    const state = main && (event === 'prompt' || event === 'tool') ? 'working' : waits ? 'idle' : null
    const isTool = main && event === 'tool'
    const clearsTool = (main && event === 'prompt') || waits
    const canReopen = main && (event === 'session_start' || event === 'prompt')
    const turns = main && event === 'turn_end' && ev.continued !== true ? 1 : 0
    const calls = event === 'tool' && toolName !== null && isSpoorTool(toolName) ? 1 : 0
    const names = [
      ...new Set((ev.skills ?? []).map((s) => clip(s.name, L.skill)).filter((n): n is string => n !== null)),
    ]
    const skills = JSON.stringify(names.map((n) => ({ n, s: isSpoorSkill(n) })))
    const lastSkill = names.at(-1) ?? null
    const agent: LiveAgentEntry | null =
      !main && event === 'tool'
        ? { type: clip(ev.agent?.type, L.agent), tool: toolName, target: toolTarget, at: ts }
        : null
    const agentStop = event === 'agent_stop'
    // what the subagent's entry becomes: its last tool call, or the marker of its stop; both are merged into the
    // entry it has (started_at, parent and model stay), and a missing type is not written over a known one
    const agentJson = agentStop
      ? JSON.stringify({ at: ts, stopped: true, stopped_at: ts })
      : agent
        ? JSON.stringify(
            Object.fromEntries(Object.entries(agent).filter(([k, v]) => k !== 'type' || v !== null)),
          )
        : null
    const row = this.eventRow(ev, ts, agentId, toolName, toolTarget)

    // ---- the row as it is, seen from inside the statement (T = live_sessions) ----
    const T = sql.raw('live_sessions')
    const reopen = sql`(${canReopen}::boolean AND ${ts}::bigint > coalesce(${T}.ended_ts, 0))`
    const open = sql`(${T}.ended_at IS NULL OR ${reopen})`
    const fresh = sql`(${ts}::bigint >= ${T}.state_ts)`
    const apply = sql`(${open} AND ${fresh})`
    const ending = sql`(${event === 'session_end'}::boolean AND ${T}.ended_at IS NULL AND ${fresh})`
    // the subagent's entry has its own clock: a tool event older than the entry, or not newer than its stop, and
    // a stop older than the entry (the subagent went on since) change nothing
    const entry = sql`(${T}.agents->${agentId}::text)`
    const entryAt = sql`coalesce((${entry}->>'at')::bigint, 0)`
    const staleAgent = sql`(${entryAt} > ${ts}::bigint OR (
      NOT ${agentStop}::boolean AND coalesce((${entry}->>'stopped')::boolean, false) AND ${entryAt} >= ${ts}::bigint))`
    // a stop marks the entry it has; a tool call (newer than the stop, or `staleAgent` held it back) revives it
    const merged = agentStop
      ? sql`(coalesce(${entry}, '{}'::jsonb) || ${agentJson}::jsonb)`
      : sql`((coalesce(${entry}, '{}'::jsonb) - 'stopped' - 'stopped_at') || ${agentJson}::jsonb)`
    // the same skill name again within a few seconds is the same use (a typed skill can be reported twice)
    const counted = (spoor: boolean) => sql`(
      SELECT count(*)::int FROM jsonb_array_elements(${skills}::jsonb) AS e(v)
      WHERE (e.v->>'s')::boolean = ${spoor}::boolean AND NOT (
        ${T}.last_skill IS NOT DISTINCT FROM e.v->>'n'
        AND abs(${ts}::bigint - coalesce(${T}.last_skill_ts, 0)) < ${LIVE_SKILL_REPEAT_MS}::int
      ))`
    const set: SQL = sql`
      user_id = ${auth.user?.id ?? null}::uuid,
      token_id = ${auth.tokenId ?? null}::uuid,
      token_name = ${auth.tokenName ?? null}::text,
      client = coalesce(${client}::text, ${T}.client),
      model = coalesce(${model}::text, ${T}.model),
      effort = coalesce(${effort}::text, ${T}.effort),
      title = coalesce(${title}::text, ${T}.title),
      detail = ${T}.detail OR ${ev.detail}::boolean,
      prompt = CASE WHEN ${apply} THEN coalesce(${prompt}::text, ${T}.prompt) ELSE ${T}.prompt END,
      state = CASE
        WHEN ${ending} THEN 'idle'
        WHEN ${apply} THEN coalesce(${state}::text, ${T}.state)
        ELSE ${T}.state END,
      state_ts = CASE
        WHEN ${ending} OR (${apply} AND ${state}::text IS NOT NULL) THEN ${ts}::bigint
        ELSE ${T}.state_ts END,
      tool_name = CASE
        WHEN ${ending} OR (${apply} AND ${clearsTool}::boolean) THEN NULL
        WHEN ${apply} AND ${isTool}::boolean THEN ${toolName}::text
        ELSE ${T}.tool_name END,
      tool_target = CASE
        WHEN ${ending} OR (${apply} AND ${clearsTool}::boolean) THEN NULL
        WHEN ${apply} AND ${isTool}::boolean THEN ${toolTarget}::text
        ELSE ${T}.tool_target END,
      agents = CASE
        WHEN ${ending} THEN '{}'::jsonb
        WHEN NOT ${open} OR ${agentId}::text IS NULL OR ${agentJson}::text IS NULL THEN ${T}.agents
        WHEN ${staleAgent} THEN ${T}.agents
        ELSE (
          SELECT coalesce(jsonb_object_agg(a.k, a.v), '{}'::jsonb) FROM (
            SELECT e.k, e.v
            FROM jsonb_each(
              (${T}.agents - ${agentId}::text) || jsonb_build_object(${agentId}::text, ${merged})
            ) AS e(k, v)
            ORDER BY (e.v->>'at')::bigint DESC
            LIMIT ${LIVE_AGENTS_MAX}::int
          ) a)
        END,
      turns = ${T}.turns + ${turns}::int,
      spoor_calls = ${T}.spoor_calls + ${calls}::int,
      skills_spoor = ${T}.skills_spoor + ${counted(true)},
      skills_other = ${T}.skills_other + ${counted(false)},
      skill_names = CASE WHEN ${names.length}::int = 0 THEN ${T}.skill_names ELSE (
        SELECT coalesce(jsonb_agg(x.n ORDER BY x.o), '[]'::jsonb) FROM (
          SELECT u.n, min(u.o) AS o FROM (
            SELECT old.name AS n, old.ord AS o
              FROM jsonb_array_elements_text(${T}.skill_names) WITH ORDINALITY AS old(name, ord)
            UNION ALL
            SELECT e.v->>'n', 1000 + e.ord
              FROM jsonb_array_elements(${skills}::jsonb) WITH ORDINALITY AS e(v, ord)
          ) u GROUP BY u.n ORDER BY min(u.o) LIMIT ${LIVE_SKILL_NAMES_MAX}::int
        ) x) END,
      last_skill = coalesce(${lastSkill}::text, ${T}.last_skill),
      last_skill_ts = CASE WHEN ${lastSkill}::text IS NULL THEN ${T}.last_skill_ts ELSE ${ts}::bigint END,
      last_seen_at = CASE WHEN ${open} THEN now() ELSE ${T}.last_seen_at END,
      ended_at = CASE WHEN ${ending} THEN now() WHEN ${reopen} THEN NULL ELSE ${T}.ended_at END,
      ended_ts = CASE WHEN ${ending} THEN ${ts}::bigint WHEN ${reopen} THEN NULL ELSE ${T}.ended_ts END`

    const mine = sql`project_id = ${p} AND owner = ${owner} AND session_key = ${key}`
    // `live.enabled`, read under a share lock: a settings change that switches it off waits for this statement,
    // and this statement waits for one in flight and then sees its result
    const on = sql`WITH on_project AS (
      SELECT 1 FROM projects WHERE id = ${p}::uuid AND ${LIVE_ENABLED_SQL} FOR SHARE)`
    const enabled = sql`EXISTS (SELECT 1 FROM on_project)`
    // the end of a session or of a subagent never creates a row
    const never = event === 'session_end' || event === 'agent_stop'
    const spoorNames = names.filter(isSpoorSkill).length
    const outcome = await this.deps.db.transaction(async (tx) => {
      type Written = { id: string; inserted: boolean; ended: boolean }
      const res = never
        ? await tx.execute<Written>(
            sql`${on} UPDATE live_sessions SET ${set} WHERE ${mine} AND ${enabled}
              RETURNING id, false AS inserted, (ended_at IS NOT NULL) AS ended`,
          )
        : await tx.execute<Written>(sql`
      ${on} INSERT INTO live_sessions (
        project_id, owner, session_key, user_id, token_id, token_name, client, model, effort, title, prompt,
        state, state_ts, detail, tool_name, tool_target, agents, turns, spoor_calls, skills_spoor, skills_other,
        skill_names, last_skill, last_skill_ts)
      SELECT ${p}::uuid, ${owner}::text, ${key}::text, ${auth.user?.id ?? null}::uuid,
        ${auth.tokenId ?? null}::uuid, ${auth.tokenName ?? null}::text, ${client}::text, ${model}::text,
        ${effort}::text, ${title}::text, ${prompt}::text, ${state ?? 'idle'}::text,
        ${state === null ? 0 : ts}::bigint, ${ev.detail}::boolean,
        ${isTool ? toolName : null}::text, ${isTool ? toolTarget : null}::text,
        ${agentId !== null && agent !== null ? JSON.stringify({ [agentId]: agent }) : '{}'}::jsonb,
        ${turns}::int, ${calls}::int, ${spoorNames}::int, ${names.length - spoorNames}::int,
        ${JSON.stringify(names.slice(0, LIVE_SKILL_NAMES_MAX))}::jsonb, ${lastSkill}::text,
        ${lastSkill === null ? null : ts}::bigint
      WHERE ${enabled} AND (EXISTS (SELECT 1 FROM live_sessions WHERE ${mine})
        OR (SELECT count(*) FROM live_sessions
            WHERE project_id = ${p} AND owner = ${owner} AND ended_at IS NULL
              AND last_seen_at > now() - make_interval(secs => ${LIVE_TIMEOUT_S}::int)) < ${LIVE_OWNER_MAX}::int)
      ON CONFLICT ON CONSTRAINT live_sessions_owner_key DO UPDATE SET ${set}
      RETURNING id, (xmax = 0) AS inserted, (ended_at IS NOT NULL) AS ended`)
      const written = res.rows[0]
      // nothing written: the project switched live sessions off (403), or the owner has too many (ignored)
      if (!written) return null
      const stored = await this.append(tx, written.id, p, row, { ended: written.ended, agentId })
      // the digest of the session start is fetched before the first event: attribute what waited for the row
      if (written.inserted) {
        for (const pend of this.takePendingInjects(p, owner, key)) {
          await this.append(tx, written.id, p, this.injectRow(pend), { ended: false, agentId: null })
        }
      }
      // a Spoor call is matched to its request-log row at once (read-only); the end of a turn retries what was
      // too early (the hook's event can arrive before the call's log row is written)
      if ((stored !== null && row.kind === 'spoor') || event === 'turn_end') {
        await this.matchRequests(tx, written.id, this.now())
      }
      return written
    })
    if (outcome === null) await this.assertEnabled(p)
    else if (outcome.inserted) await this.prune(p)
  }

  /** The `live_events` row of an event (no prompt text: a `prompt` is a turn marker). */
  private eventRow(
    ev: LiveEvent,
    ts: number,
    agentId: string | null,
    toolName: string | null,
    toolTarget: string | null,
  ): EventRow {
    const L = LIVE_LIMITS
    const event = ev.event
    const spoor = event === 'tool_end' ? ev.spoor : undefined
    const data: Record<string, unknown> = {}
    if (spoor?.size !== undefined) data.size = spoor.size
    const spawned = event === 'tool_end' ? clip(ev.spawned_agent_id, L.agent) : null
    if (spawned !== null) data.spawned_agent_id = spawned
    if (event === 'tool_end' && ev.background === true) data.background = true
    // PreToolUse of an `Agent` call: the alias the call asked for, applied to the child when the spawn is linked
    const requested = event === 'tool' ? clip(ev.requested_model, L.model) : null
    if (requested !== null) data.requested_model = requested
    // SubagentStart that read its meta file: the spawn call's id (an exact link at start) and the spawner's id
    if (event === 'agent_start' && clip(ev.tool_use_id, L.tool_use_id) !== null) {
      data.declared = true
      const parent = clip(ev.agent?.parent_id, L.agent)
      if (parent !== null) data.parent = parent
    }
    if (ev.background_tasks !== undefined && (event === 'turn_end' || event === 'agent_stop')) {
      data.background_tasks = ev.background_tasks.map((t) => ({
        type: clip(t.type, L.task_type),
        status: clip(t.status, L.task_status),
        ...(t.name === undefined ? {} : { name: clip(t.name, L.agent) }),
      }))
    }
    const named = event === 'agent_start' || event === 'agent_stop' ? clip(ev.agent?.type, L.agent) : null
    const model = clip(ev.agent?.model, L.model)
    return {
      kind: spoor ? 'spoor' : event,
      ts,
      // the result of an `Agent` call names the spawned agent as `agent`; the emitter (the spawner) is its
      // `parent_id`, absent for the main agent
      agentId: spawned !== null && agentId === spawned ? clip(ev.agent?.parent_id, L.agent) : agentId,
      toolUseId: clip(ev.tool_use_id, L.tool_use_id),
      promptId: clip(ev.prompt_id, L.prompt_id),
      name: spoor ? spoor.op : event === 'tool' || event === 'tool_end' ? toolName : named,
      target: event === 'tool' || (event === 'tool_end' && !spoor) ? toolTarget : null,
      model,
      modelSource: model === null ? null : (ev.agent?.model_source ?? null),
      durationMs: ev.duration_ms ?? spoor?.duration_ms ?? null,
      outcome: ev.outcome ?? spoor?.outcome ?? null,
      data,
    }
  }

  /**
   * Append the event to the session's history, count it in `events_n` and `stats` in one statement, keep the ring
   * within `LIVE_EVENTS_MAX`, then let the event settle the subagent entries and spawn links it touches.
   */
  private async append(
    tx: Tx,
    sessionId: string,
    projectId: string,
    row: EventRow,
    more: { ended: boolean; agentId: string | null },
  ): Promise<string | null> {
    // counters of the Spoor calls (stats.ops.<op>, errors, writes, tokens_injected), summed as bigint: one event may
    // add up to LIVE_SPOOR_SIZE_MAX tokens, and an int sum would overflow and fail every later event of the session
    const S = sql.raw('live_sessions.stats')
    const bump = (key: string, by: number) =>
      sql`${key}::text, coalesce((${S}->>${key}::text)::bigint, 0) + ${by}::bigint`
    const parts: SQL[] = []
    const spoor = row.kind === 'spoor'
    // a failed Spoor call; a failed `Agent` call is not a Spoor error
    if (spoor && row.outcome === 'error') parts.push(bump('errors', 1))
    if (spoor && row.outcome === 'ok' && row.name !== null && !SPOOR_READ_OPS.has(row.name)) {
      parts.push(bump('writes', 1))
    }
    // tokens that reached the agent, by source: a Spoor tool result, the digest, a recall
    const tokens = typeof row.data.size === 'number' ? row.data.size : 0
    const injected = row.kind === 'inject' && typeof row.data.tokens === 'number' ? row.data.tokens : 0
    const source = spoor ? 'tool' : row.kind === 'inject' && row.name !== null ? row.name : null
    const by = spoor ? tokens : injected
    if (source !== null && by > 0) {
      parts.push(
        sql`'tokens_injected'::text, coalesce(${S}->'tokens_injected', '{}'::jsonb) || jsonb_build_object(
          ${source}::text, coalesce((${S}->'tokens_injected'->>${source}::text)::bigint, 0) + ${by}::bigint)`,
      )
    }
    if (spoor && row.name !== null) {
      parts.push(
        sql`'ops'::text, coalesce(${S}->'ops', '{}'::jsonb) || jsonb_build_object(${row.name}::text,
          coalesce((${S}->'ops'->>${row.name}::text)::bigint, 0) + 1)`,
      )
    }
    const stats =
      parts.length === 0 ? sql`${S}` : sql`${S} || jsonb_build_object(${sql.join(parts, sql`, `)})`
    const res = await tx.execute<{ n: number; event_id: string }>(sql`
      WITH ins AS (
        INSERT INTO live_events (session_id, project_id, ts, kind, agent_id, tool_use_id, prompt_id, name, target,
          model, model_source, duration_ms, outcome, data)
        VALUES (${sessionId}::uuid, ${projectId}::uuid, ${new Date(row.ts).toISOString()}::timestamptz,
          ${row.kind}::text, ${row.agentId}::text, ${row.toolUseId}::text, ${row.promptId}::text, ${row.name}::text,
          ${row.target}::text, ${row.model}::text, ${row.modelSource}::text, ${row.durationMs}::int,
          ${row.outcome}::text, ${JSON.stringify(row.data)}::jsonb)
        RETURNING id)
      UPDATE live_sessions SET events_n = events_n + 1, stats = ${stats}
      WHERE id = ${sessionId}::uuid
      RETURNING events_n AS n, (SELECT id FROM ins)::text AS event_id`)
    const first = res.rows[0]
    if (!first) return null
    let kept = true
    if (first.n > LIVE_EVENTS_MAX)
      kept = await this.trim(tx, sessionId, first.n - LIVE_EVENTS_MAX, first.event_id)
    if (!kept) return null
    await this.settle(tx, sessionId, row, more)
    return first.event_id
  }

  /**
   * The ring: delete the `excess` oldest `tool` and `tool_end` rows. When there are not enough of them (the history
   * is all protected kinds), the new event is refused instead, so a session never holds more than the cap. Both
   * count in `stats.refused` (the dropped ones in `stats.dropped`). Returns whether the new event is still stored.
   */
  private async trim(tx: Tx, sessionId: string, excess: number, eventId: string): Promise<boolean> {
    const kinds = sql.join(
      RING_KINDS.map((k) => sql`${k}::text`),
      sql`, `,
    )
    const res = await tx.execute<{ n: number; gone: number }>(sql`
      WITH del AS (
        DELETE FROM live_events WHERE id IN (
          SELECT id FROM live_events WHERE session_id = ${sessionId}::uuid AND kind IN (${kinds})
          ORDER BY ts, id LIMIT ${excess}::int)
        RETURNING id)
      UPDATE live_sessions SET
        events_n = events_n - (SELECT count(*) FROM del)::int,
        stats = stats || jsonb_build_object('dropped',
          coalesce((stats->>'dropped')::int, 0) + (SELECT count(*) FROM del)::int)
      WHERE id = ${sessionId}::uuid
      RETURNING events_n AS n, (SELECT count(*) FROM del)::int AS gone`)
    const n = res.rows[0]?.n ?? 0
    if (n <= LIVE_EVENTS_MAX) return true
    // only protected rows left: refuse the event that does not fit
    const refused = await tx.execute<{ id: string }>(sql`
      WITH del AS (DELETE FROM live_events WHERE id = ${eventId}::bigint RETURNING id)
      UPDATE live_sessions SET events_n = events_n - (SELECT count(*) FROM del)::int,
        stats = stats || jsonb_build_object('refused', coalesce((stats->>'refused')::int, 0) + 1)
      WHERE id = ${sessionId}::uuid RETURNING id::text`)
    return refused.rows.length === 0
  }

  /**
   * What an appended event changes in the subagent entries: a `SubagentStart` creates or completes its entry, a
   * model is applied by the rank of its source, and the spawn links are reconciled (late linking, whichever of the
   * spawn call, the start and the call's result arrives last).
   */
  private async settle(
    tx: Tx,
    sessionId: string,
    row: EventRow,
    more: { ended: boolean; agentId: string | null },
  ): Promise<void> {
    const { agentId, ended } = more
    const start = row.kind === 'agent_start' && agentId !== null
    const spawn = row.kind === 'tool' && row.name === 'Agent' && row.toolUseId !== null
    const result = row.kind === 'tool_end' && row.name === 'Agent' && row.data.spawned_agent_id !== undefined
    const model = agentId !== null && row.model !== null && !ended
    if (!(start || spawn || result || model)) return
    if (!ended && (start || model) && agentId !== null) {
      await this.mutateAgents(tx, sessionId, (agents) => {
        const old = agents[agentId]
        if (start) {
          const next: LiveAgentEntry = { ...(old ?? { at: row.ts }) }
          next.started_at = Math.min(old?.started_at ?? row.ts, row.ts)
          next.at = Math.max(old?.at ?? 0, row.ts)
          if (row.name !== null) next.type = row.name
          // a start newer than the entry's stop is a restart; an older one only dates the entry
          if (old?.stopped === true && (old.stopped_at ?? old.at) < row.ts) {
            next.stopped = undefined
            next.stopped_at = undefined
          }
          agents[agentId] = withModel(next, row.model, row.modelSource)
        } else if (old) {
          agents[agentId] = withModel(old, row.model, row.modelSource)
        }
      })
    }
    if (start || spawn || result) await this.reconcileSpawns(tx, sessionId, row, ended)
  }

  /** Read, change and write the `agents` map of a session (its row is locked by this transaction's upsert). */
  private async mutateAgents(
    tx: Tx,
    sessionId: string,
    fn: (agents: Record<string, LiveAgentEntry>) => void,
  ): Promise<void> {
    const res = await tx.execute<{ agents: Record<string, LiveAgentEntry> }>(
      sql`SELECT agents FROM live_sessions WHERE id = ${sessionId}::uuid FOR UPDATE`,
    )
    const agents = res.rows[0]?.agents
    if (!agents) return
    fn(agents)
    // the cap of the map: the newest by their last activity, stopped ones included
    const kept = Object.entries(agents)
      .sort(([, a], [, b]) => b.at - a.at)
      .slice(0, LIVE_AGENTS_MAX)
    const next = Object.fromEntries(
      kept.map(([k, v]) => [k, Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined))]),
    )
    await tx.execute(
      sql`UPDATE live_sessions SET agents = ${JSON.stringify(next)}::jsonb WHERE id = ${sessionId}::uuid`,
    )
  }

  /**
   * Link a subagent to the `Agent` call that started it, from whichever side the last event came. Exact: the
   * call's result (`tool_end` with `spawned_agent_id`, the same `tool_use_id` as the spawn) names the agent.
   * Unique: in one turn (`prompt_id`) exactly one spawn and one start of a `subagent_type` are still unlinked.
   * Anything else stays "origin unknown"; there is no guess between parallel spawns of one type.
   */
  private async reconcileSpawns(tx: Tx, sessionId: string, row: EventRow, ended: boolean): Promise<void> {
    type R = {
      id: string
      kind: string
      agent_id: string | null
      tool_use_id: string | null
      name: string | null
      target: string | null
      model: string | null
      model_source: LiveModelSource | null
      data: Record<string, unknown>
    }
    const cols = sql`id::text, kind, agent_id, tool_use_id, name, target, model, model_source, data`
    const fetch = async (where: SQL) =>
      (
        await tx.execute<R>(
          sql`SELECT ${cols} FROM live_events WHERE session_id = ${sessionId}::uuid AND ${where}`,
        )
      ).rows
    const link = async (child: R, spawn: R, how: 'exact' | 'unique', result: R | undefined) => {
      if (child.data.link === how && child.tool_use_id === spawn.tool_use_id) return
      if (child.data.link === 'exact' && how === 'unique') return
      await tx.execute(sql`
        UPDATE live_events SET tool_use_id = ${spawn.tool_use_id}::text, parent_agent_id = ${spawn.agent_id}::text,
          data = data || jsonb_build_object('link', ${how}::text)
        WHERE id = ${child.id}::bigint`)
      // an exact link settles the spawn: any other start that was only guessed unique onto it (its own event came
      // first, before the call's result arrived) is unlinked again, or one call would have two children
      const displaced =
        how === 'exact'
          ? (
              await tx.execute<{ agent_id: string | null }>(sql`
                UPDATE live_events SET tool_use_id = NULL, parent_agent_id = NULL, data = data - 'link'
                WHERE session_id = ${sessionId}::uuid AND kind = 'agent_start' AND id <> ${child.id}::bigint
                  AND tool_use_id = ${spawn.tool_use_id}::text AND data->>'link' = 'unique'
                RETURNING agent_id`)
            ).rows
          : []
      if (!ended && displaced.length > 0) {
        const lost = new Set(displaced.map((r) => r.agent_id))
        await this.mutateAgents(tx, sessionId, (agents) => {
          for (const [id, e] of Object.entries(agents)) {
            if (lost.has(id) && e.linked === 'unique')
              agents[id] = { ...e, parent: undefined, linked: undefined }
          }
        })
      }
      if (child.agent_id === null || ended) return
      const childId = child.agent_id
      const requested = typeof spawn.data.requested_model === 'string' ? spawn.data.requested_model : null
      // the spawner's model, for a child no source named: the main agent's is the session's
      const sessionModel =
        spawn.agent_id === null
          ? ((
              await tx.execute<{ model: string | null }>(
                sql`SELECT model FROM live_sessions WHERE id = ${sessionId}::uuid`,
              )
            ).rows[0]?.model ?? null)
          : null
      await this.mutateAgents(tx, sessionId, (agents) => {
        const old = agents[childId]
        if (!old) return
        let next: LiveAgentEntry = { ...old, parent: spawn.agent_id, linked: how }
        if (result) next = withModel(next, result.model, result.model_source)
        next = withModel(next, requested, 'requested')
        if (!next.model) {
          const spawner = spawn.agent_id === null ? sessionModel : (agents[spawn.agent_id]?.model ?? null)
          next = withModel(next, spawner, 'inherited')
        }
        agents[childId] = next
      })
    }

    // exact links: the results of the calls this event concerns
    const starts = row.kind === 'agent_start' ? [row.agentId] : []
    const exactBy = await fetch(
      sql`kind = 'tool_end' AND name = 'Agent' AND (
        tool_use_id = ${row.toolUseId}::text OR data->>'spawned_agent_id' = ANY(${textArray(starts)}))`,
    )
    for (const result of exactBy) {
      const childId = result.data.spawned_agent_id
      if (typeof childId !== 'string' || result.tool_use_id === null) continue
      const [spawn] = await fetch(
        sql`kind = 'tool' AND name = 'Agent' AND tool_use_id = ${result.tool_use_id}::text ORDER BY id DESC LIMIT 1`,
      )
      const [child] = await fetch(
        sql`kind = 'agent_start' AND agent_id = ${childId}::text ORDER BY id DESC LIMIT 1`,
      )
      if (spawn && child) await link(child, spawn, 'exact', result)
    }
    // exact links at start: the start named the spawn call itself (meta file), whichever of the two came last
    const declaredWhere =
      row.kind === 'agent_start' && row.agentId !== null
        ? sql`agent_id = ${row.agentId}::text`
        : row.kind === 'tool' && row.toolUseId !== null
          ? sql`tool_use_id = ${row.toolUseId}::text`
          : undefined
    if (declaredWhere) {
      for (const child of await fetch(
        sql`kind = 'agent_start' AND data->>'declared' = 'true' AND ${declaredWhere}`,
      )) {
        if (child.tool_use_id === null) continue
        const [spawn] = await fetch(
          sql`kind = 'tool' AND name = 'Agent' AND tool_use_id = ${child.tool_use_id}::text ORDER BY id DESC LIMIT 1`,
        )
        if (spawn) await link(child, spawn, 'exact', undefined)
      }
    }

    // unique links within the turn
    const turn = row.promptId ?? (await this.turnOf(tx, sessionId, row))
    if (turn === null) return
    const inTurn = await fetch(
      sql`prompt_id = ${turn}::text AND (kind = 'agent_start' OR (name = 'Agent' AND kind IN ('tool', 'tool_end')))`,
    )
    const results = await fetch(
      sql`kind = 'tool_end' AND name = 'Agent' AND data ? 'spawned_agent_id' AND (
        tool_use_id = ANY(${textArray(inTurn.filter((r) => r.kind === 'tool').map((r) => r.tool_use_id))})
        OR data->>'spawned_agent_id' = ANY(${textArray(inTurn.filter((r) => r.kind === 'agent_start').map((r) => r.agent_id))}))`,
    )
    const taken = new Set(results.map((r) => r.tool_use_id))
    const named = new Set(results.map((r) => r.data.spawned_agent_id))
    const starts_ = inTurn.filter((r) => r.kind === 'agent_start')
    const spawns = inTurn.filter(
      (r) => r.kind === 'tool' && r.tool_use_id !== null && !taken.has(r.tool_use_id),
    )
    const free = (r: R) =>
      r.data.link === undefined &&
      r.data.declared === undefined &&
      !(r.agent_id !== null && named.has(r.agent_id)) &&
      r.name !== null
    const unlinked = (spawn: R) => !starts_.some((c) => c.tool_use_id === spawn.tool_use_id)
    const types = new Set(starts_.filter(free).map((r) => r.name))
    for (const type of types) {
      const kids = starts_.filter((r) => free(r) && r.name === type)
      const calls = spawns.filter((r) => unlinked(r) && (r.target ?? DEFAULT_SUBAGENT_TYPE) === type)
      const [kid, call] = [kids[0], calls[0]]
      if (kids.length === 1 && calls.length === 1 && kid && call) await link(kid, call, 'unique', undefined)
    }
  }

  /** The turn of an event that carries no `prompt_id` itself: the one of the spawn it belongs to. */
  private async turnOf(tx: Tx, sessionId: string, row: EventRow): Promise<string | null> {
    if (row.toolUseId === null) return null
    const res = await tx.execute<{ prompt_id: string | null }>(sql`
      SELECT prompt_id FROM live_events WHERE session_id = ${sessionId}::uuid AND kind = 'tool'
        AND tool_use_id = ${row.toolUseId}::text AND prompt_id IS NOT NULL ORDER BY id DESC LIMIT 1`)
    return res.rows[0]?.prompt_id ?? null
  }

  /**
   * The hook's own REST calls (`GET /context`, `GET /recall`) carry `Spoor-Session: <id>`. The header grants
   * nothing and is never stored in `request_log`: it is used only when a live session row with that id exists for
   * the same owner and project, is not ended and the project keeps live sessions. Then an `inject` event (via
   * `digest` or `recall`, the number of items, the estimated tokens) is appended and `stats.tokens_injected` counts
   * the tokens by source. Anything else is ignored without an error, and a failure never reaches the caller.
   */
  async inject(
    auth: BearerAuth,
    header: string | undefined,
    via: 'digest' | 'recall',
    items: number,
    tokens: number,
  ): Promise<void> {
    if (header === undefined || !LIVE_SESSION_ID_RE.test(header) || tokens <= 0) return
    const p = auth.project.id
    try {
      await this.deps.db.transaction(async (tx) => {
        const found = await tx.execute<{ id: string | null; exists: boolean; on: boolean }>(sql`
          WITH on_project AS (
            SELECT 1 FROM projects WHERE id = ${p}::uuid AND ${LIVE_ENABLED_SQL} FOR SHARE)
          SELECT (SELECT s.id FROM live_sessions s
                  WHERE s.project_id = ${p}::uuid AND s.owner = ${liveOwner(auth)} AND s.session_key = ${header}
                    AND s.ended_at IS NULL AND EXISTS (SELECT 1 FROM on_project)) AS id,
            EXISTS (SELECT 1 FROM live_sessions s
                    WHERE s.project_id = ${p}::uuid AND s.owner = ${liveOwner(auth)}
                      AND s.session_key = ${header}) AS exists,
            EXISTS (SELECT 1 FROM on_project) AS on`)
        const r = found.rows[0]
        const id = r?.id
        if (!id) {
          // the digest of the session start is fetched before the session's first event creates the row: keep
          // the numbers (no text) briefly and attribute them when the row appears. Only for a session that does
          // not exist yet; an ended one takes nothing.
          if (r?.on === true && r.exists === false) {
            this.keepPendingInject(p, liveOwner(auth), header, { at: this.now(), via, items, tokens })
          }
          return
        }
        await this.append(tx, id, p, this.injectRow({ at: this.now(), via, items, tokens }), {
          ended: false,
          agentId: null,
        })
      })
    } catch (err) {
      this.deps.logger.warn({ err: loggableError(err) }, 'live inject failed')
    }
  }

  /** The `inject` event row: how many items and tokens reached the agent, no text. */
  private injectRow(i: PendingInject): EventRow {
    return {
      kind: 'inject',
      ts: i.at,
      agentId: null,
      toolUseId: null,
      promptId: null,
      name: i.via,
      target: null,
      model: null,
      modelSource: null,
      durationMs: null,
      outcome: null,
      data: { via: i.via, items: i.items, tokens: i.tokens },
    }
  }

  /** In-memory and bounded (keys, entries per key, age); lost on a restart, which only loses an attribution. */
  private readonly pendingInjects = new Map<string, PendingInject[]>()

  private pendingKey = (p: string, owner: string, session: string) => `${p}\u0000${owner}\u0000${session}`

  private keepPendingInject(p: string, owner: string, session: string, i: PendingInject): void {
    const now = this.now()
    for (const [k, list] of this.pendingInjects) {
      const fresh = list.filter((x) => now - x.at <= PENDING_INJECT_TTL_MS)
      if (fresh.length === 0) this.pendingInjects.delete(k)
      else if (fresh.length !== list.length) this.pendingInjects.set(k, fresh)
    }
    const key = this.pendingKey(p, owner, session)
    const list = this.pendingInjects.get(key) ?? []
    if (list.length >= PENDING_INJECT_PER_KEY) return
    if (!this.pendingInjects.has(key) && this.pendingInjects.size >= PENDING_INJECT_KEYS) {
      const oldest = this.pendingInjects.keys().next().value
      if (oldest !== undefined) this.pendingInjects.delete(oldest)
    }
    this.pendingInjects.set(key, [...list, i])
  }

  private takePendingInjects(p: string, owner: string, session: string): PendingInject[] {
    const key = this.pendingKey(p, owner, session)
    const list = this.pendingInjects.get(key)
    if (list === undefined) return []
    this.pendingInjects.delete(key)
    const now = this.now()
    return list.filter((x) => now - x.at <= PENDING_INJECT_TTL_MS)
  }

  /**
   * Match the session's reported Spoor calls to their `request_log` rows, read-only: nothing is written to that
   * table. A call is matched to the one row of the same token and operation within `MATCH_WINDOW_MS` of its time
   * that no other live event has claimed, and only when the row could belong to no other unmatched Spoor event of
   * that token and operation (unique from both sides); with none or several candidates it stays unmatched (no
   * guessing; a later attempt may find the row, or the claim of a sibling may remove the ambiguity). A match stores
   * `matched_request_id` on the event and copies `hits` (handles of a `search`), at most `MATCH_HANDLES_MAX`
   * handles and the log's outcome into its `data`; `stats.hits` / `stats.handles_used` count the handles of
   * searches and gets. Tries the newest `MATCH_BATCH` unmatched events younger than `MATCH_RETRY_MS`; costs two
   * statements when there is nothing to match. Called when an event is reported and, for the session's events read
   * later, by `enrichSession` (which locks the session row first, as `report` does). Returns how many events were matched.
   */
  private async matchRequests(tx: Tx, sessionId: string, now: number): Promise<number> {
    const pending = await tx.execute<{
      id: string
      ts: Date
      name: string
      project_id: string
      token_id: string | null
    }>(sql`
      SELECT e.id::text, e.ts, e.name, s.project_id::text, s.token_id::text
      FROM live_events e JOIN live_sessions s ON s.id = e.session_id
      WHERE e.session_id = ${sessionId}::uuid AND e.kind = 'spoor' AND e.matched_request_id IS NULL
        AND e.name IS NOT NULL AND e.ts > ${new Date(now - MATCH_RETRY_MS).toISOString()}::timestamptz
      ORDER BY e.id DESC LIMIT ${MATCH_BATCH}::int`)
    const todo = pending.rows.filter((r) => r.token_id !== null)
    const first = todo[0]
    if (!first) return 0
    // two sessions matching at once must not claim one row twice (the unique index would refuse the second)
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`live-match:${first.project_id}`}::text, 0))`,
    )
    let matched = 0
    // oldest first: the earlier call takes the earlier row when the later one only becomes unique after it
    for (const e of [...todo].reverse()) {
      const at = new Date(e.ts).getTime()
      const cand = await tx.execute<{ id: string; handles: string[]; outcome: string }>(sql`
        SELECT r.id::text, r.handles, r.outcome FROM request_log r
        WHERE r.project_id = ${e.project_id}::uuid AND r.token_id = ${e.token_id}::uuid AND r.surface = 'mcp'
          AND r.operation = ${`spoor_${e.name}`}::text
          AND r.at BETWEEN ${new Date(at - MATCH_WINDOW_MS).toISOString()}::timestamptz
            AND ${new Date(at + MATCH_WINDOW_MS).toISOString()}::timestamptz
          AND NOT EXISTS (SELECT 1 FROM live_events c WHERE c.matched_request_id = r.id)
          -- unique from the event's side too: no other unmatched Spoor event of this token and operation could own
          -- the row (a sibling whose own log row is not written yet would swap hits and handles with this one)
          AND (SELECT count(*) FROM live_events o JOIN live_sessions os ON os.id = o.session_id
               WHERE o.kind = 'spoor' AND o.matched_request_id IS NULL AND o.name = ${e.name}::text
                 AND os.project_id = ${e.project_id}::uuid AND os.token_id = ${e.token_id}::uuid
                 AND o.ts BETWEEN r.at - make_interval(secs => ${MATCH_WINDOW_MS / 1000}::int)
                   AND r.at + make_interval(secs => ${MATCH_WINDOW_MS / 1000}::int)) = 1
        LIMIT 2`)
      const hit = cand.rows[0]
      if (cand.rows.length !== 1 || !hit) continue
      const handles = hit.handles.slice(0, MATCH_HANDLES_MAX)
      const count = hit.handles.length
      const stat = e.name === 'search' ? 'hits' : e.name === 'get' ? 'handles_used' : null
      await tx.execute(sql`
        WITH ev AS (
          UPDATE live_events SET matched_request_id = ${hit.id}::bigint,
            data = data || jsonb_build_object('hits', ${count}::int, 'handles', ${JSON.stringify(handles)}::jsonb,
              'outcome', ${hit.outcome}::text)
          WHERE id = ${e.id}::bigint AND matched_request_id IS NULL RETURNING 1)
        UPDATE live_sessions SET stats = stats || ${
          stat === null
            ? sql`'{}'::jsonb`
            : sql`jsonb_build_object(${stat}::text, coalesce((stats->>${stat}::text)::int, 0) + ${count}::int)`
        }
        WHERE id = ${sessionId}::uuid AND EXISTS (SELECT 1 FROM ev)`)
      matched++
    }
    return matched
  }

  /**
   * Retry the read-only request-log match for a session's recent unmatched Spoor calls (the events were reported
   * before the call's log row existed). For the endpoint that reads a session's events; bounded as `matchRequests`.
   */
  async enrichSession(sessionId: string): Promise<number> {
    return this.deps.db.transaction(async (tx) => {
      // one lock order with `report` (session row first, then the project's advisory lock in `matchRequests`):
      // taking the advisory lock first here would deadlock with a report of the same session
      const locked = await tx.execute(
        sql`SELECT 1 FROM live_sessions WHERE id = ${sessionId}::uuid FOR UPDATE`,
      )
      if (locked.rows.length === 0) return 0
      return this.matchRequests(tx, sessionId, this.now())
    })
  }

  /** 403 `live_disabled` unless the project exists and has live sessions on. */
  private async assertEnabled(projectId: string): Promise<void> {
    const [project] = await this.deps.db
      .select({ settings: projects.settings, embeddingModel: projects.embeddingModel })
      .from(projects)
      .where(eq(projects.id, projectId))
    if (!project || !this.enabled(project)) {
      throw new ApiError('live_disabled', { message: 'Live sessions are switched off for this project.' })
    }
  }

  /** Delete what the project no longer keeps (prune.ts). */
  async prune(projectId: string): Promise<number> {
    const res = await this.deps.db.execute(livePruneStatement(projectId))
    return res.rowCount ?? 0
  }

  /** `GET /api/v1/projects/:slug/live`: the sessions to show right now. */
  async read(project: LiveProject): Promise<LiveResponse> {
    const [r] = await this.readMany([project])
    return r as LiveResponse
  }

  /**
   * The sessions of several projects, each as `read` shows it, in the order given. The number of queries does
   * not grow with the projects: live rows, MCP cards and finished rows are one query each over all of them
   * (`GET /api/v1/live`, design embedding-providers.md section 21).
   */
  async readMany(list: readonly LiveProject[]): Promise<LiveResponse[]> {
    const now = this.now()
    const base = { now: new Date(now).toISOString(), timeout_s: LIVE_TIMEOUT_S }
    const ids = list.filter((p) => this.enabled(p)).map((p) => p.id)
    const db = this.deps.db
    const cutoff = new Date(now - LIVE_TIMEOUT_S * 1000)
    const isLive = and(isNull(liveSessions.endedAt), gt(liveSessions.lastSeenAt, cutoff)) as SQL
    const rows = (where: SQL) =>
      db
        .select({ s: liveSessions, userName: users.name })
        .from(liveSessions)
        .leftJoin(users, eq(users.id, liveSessions.userId))
        .where(where)
    const ended = sql`coalesce(${liveSessions.endedAt}, ${liveSessions.lastSeenAt})`
    const [live, mcp, finished] =
      ids.length === 0
        ? [[], [], []]
        : await Promise.all([
            rows(and(inArray(liveSessions.projectId, ids), isLive) as SQL),
            this.mcpCards(ids, now),
            // the newest finished rows per project, at most what `liveFinishedKept` can ask for; cut below
            rows(
              sql`${liveSessions.id} IN (
                SELECT f.id FROM (
                  SELECT ${liveSessions.id} AS id, row_number() OVER (
                    PARTITION BY ${liveSessions.projectId} ORDER BY ${ended} DESC, ${liveSessions.id}) AS rn
                  FROM ${liveSessions}
                  WHERE ${inArray(liveSessions.projectId, ids)} AND NOT ${isLive}
                ) f WHERE f.rn <= ${LIVE_KEEP}::int)`,
            ).orderBy(desc(ended), liveSessions.id),
          ])
    // Live sessions keep their place from one read to the next: reported ones by start (newest first), then the
    // cards derived from MCP calls by their id (their start is the oldest call still in the window, so it moves).
    // Neither the status nor the last event decides, or the cards of a polling page would trade places.
    const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    return list.map((project): LiveResponse => {
      if (!this.enabled(project)) {
        return { enabled: false, ...base, live_count: 0, working_count: 0, sessions: [] }
      }
      const mine = <T extends { s: LiveRow }>(r: T) => r.s.projectId === project.id
      const hooks = live
        .filter(mine)
        .map((r) => sessionJson(r.s, r.userName, now))
        .sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at) || byId(a, b))
      const cards = mcp.filter((c) => c.projectId === project.id).map((c) => c.card)
      const sessions = [
        ...hooks,
        ...cards.sort(byId),
        // finished ones after them, newest end first (the query's order)
        ...finished
          .filter(mine)
          .slice(0, liveFinishedKept(hooks.length + cards.length))
          .map((r) => sessionJson(r.s, r.userName, now)),
      ]
      return {
        enabled: true,
        ...base,
        live_count: sessions.filter((s) => isLiveStatus(s.status)).length,
        working_count: sessions.filter((s) => s.status === 'working').length,
        sessions,
      }
    })
  }

  /**
   * `GET /api/v1/live`: the sessions of every project where the caller holds `live.read` (an instance admin: every
   * project; `_shared` never has live sessions), by slug. Projects without a live session are left out unless
   * `all`.
   */
  async readAll(ctx: UserContext, all = false): Promise<LiveAllResponse> {
    const rows = await this.deps.db
      .select({ project: projects, membership: memberships.role, libraryEditor: memberships.libraryEditor })
      .from(projects)
      .leftJoin(memberships, and(eq(memberships.projectId, projects.id), eq(memberships.userId, ctx.user.id)))
      .orderBy(asc(projects.slug))
    const readable = rows
      .map((r) =>
        accessFor(ctx, r.project, (r.membership ?? null) as ProjectRole | null, r.libraryEditor === true),
      )
      .filter((a) => a.can('live.read'))
      .map((a) => a.project)
    const lives = await this.readMany(readable)
    return {
      projects: readable
        .map((p, i) => ({ slug: p.slug, name: p.name, live: lives[i] as LiveResponse }))
        .filter((p) => all || p.live.live_count > 0),
    }
  }

  /**
   * `GET /api/v1/projects/:slug/live/:sessionId/events?after=<id>`: the session in full (every subagent, the whole
   * counters, the coarse lanes) and up to `LIVE_EVENTS_PAGE` of its events with an id above `after`, in id order.
   * 404 for an id that is no session of this project (or no uuid). A session whose events came from no 0.11 CLI
   * answers an empty page and `timeline: false`. Unmatched Spoor calls of the last seconds are matched first
   * (`enrichSession`), so a reader sees their hits and handles as soon as the request-log row exists.
   */
  async readEvents(
    project: LiveProject,
    sessionId: string,
    after: number | null,
  ): Promise<LiveEventsResponse> {
    const now = this.now()
    const base = { now: new Date(now).toISOString() }
    if (!this.enabled(project)) {
      return {
        enabled: false,
        ...base,
        session: null,
        timeline: false,
        events: [],
        next_after: after,
        truncated: false,
      }
    }
    const notFound = () => new ApiError('not_found', { message: 'No such live session.' })
    if (!UUID_RE.test(sessionId)) throw notFound()
    const db = this.deps.db
    const find = async () => {
      const [r] = await db
        .select({ s: liveSessions, userName: users.name })
        .from(liveSessions)
        .leftJoin(users, eq(users.id, liveSessions.userId))
        .where(and(eq(liveSessions.id, sessionId), eq(liveSessions.projectId, project.id)))
      return r
    }
    if (!(await find())) throw notFound()
    // best effort: a failed match must not fail the read
    await this.enrichSession(sessionId).catch((err) =>
      this.deps.logger.warn({ err: loggableError(err) }, 'live match failed'),
    )
    const found = await find()
    if (!found) throw notFound()
    const [marked] = await db
      .execute<{ ok: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1 FROM live_events
        WHERE session_id = ${sessionId}::uuid
          AND (tool_use_id IS NOT NULL OR prompt_id IS NOT NULL OR kind IN ('agent_start', 'tool_end', 'spoor'))
      ) AS ok`)
      .then((r) => r.rows)
    const timeline = marked?.ok === true
    const [rows, laneRows] = timeline
      ? await Promise.all([
          db
            .select()
            .from(liveEvents)
            .where(and(eq(liveEvents.sessionId, sessionId), gt(liveEvents.id, after ?? 0)))
            .orderBy(asc(liveEvents.id))
            .limit(LIVE_EVENTS_PAGE + 1),
          db
            .select({ ts: liveEvents.ts, tasks: sql<unknown>`${liveEvents.data}->'background_tasks'` })
            .from(liveEvents)
            .where(
              and(
                eq(liveEvents.sessionId, sessionId),
                isNotNull(sql`${liveEvents.data}->'background_tasks'`),
              ),
            )
            .orderBy(asc(liveEvents.id)),
        ])
      : [[], []]
    const page = rows.slice(0, LIVE_EVENTS_PAGE)
    return {
      enabled: true,
      ...base,
      session: sessionDetailJson(found.s, found.userName, now, laneRows),
      timeline,
      events: page.map(eventJson),
      next_after: page.at(-1)?.id ?? after,
      truncated: rows.length > LIVE_EVENTS_PAGE,
    }
  }

  /** The two numbers of the dashboard tile. */
  async counts(project: LiveProject): Promise<{ sessions: number; working: number }> {
    const r = await this.read(project)
    return { sessions: r.live_count, working: r.working_count }
  }

  /**
   * Cards of MCP clients without hooks: the MCP calls of the last half hour, per token and client name. A token
   * that also reports through hooks in that time is left out (its calls are counted by the hook session).
   */
  private async mcpCards(
    projectIds: readonly string[],
    now: number,
  ): Promise<{ projectId: string; card: LiveSessionJson }[]> {
    const cutoff = new Date(now - LIVE_TIMEOUT_S * 1000).toISOString()
    const res = await this.deps.db.execute<{
      project_id: string
      token_id: string
      client_name: string | null
      token_name: string | null
      user_id: string | null
      user_name: string | null
      calls: number
      skill_reads: number
      last_op: string
      first_at: Date
      last_at: Date
    }>(sql`
      SELECT g.*, u.name AS user_name FROM (
        SELECT r.project_id, r.token_id, r.client_name, max(r.token_name) AS token_name,
          (array_agg(r.actor_user_id ORDER BY r.id DESC))[1] AS user_id,
          count(*)::int AS calls,
          (count(*) FILTER (WHERE r.operation = ${SKILL_READ_OPERATION} OR (
            r.operation = 'spoor_get'
            AND EXISTS (SELECT 1 FROM unnest(r.handles) AS h WHERE h ~ '^(S:)?K[0-9]+$'))))::int AS skill_reads,
          (array_agg(r.operation ORDER BY r.id DESC))[1] AS last_op,
          min(r.at) AS first_at, max(r.at) AS last_at
        FROM request_log r
        WHERE ${inArray(sql`r.project_id`, [...projectIds])} AND r.surface = 'mcp' AND r.token_id IS NOT NULL
          AND r.at > ${cutoff}::timestamptz
          AND NOT EXISTS (
            SELECT 1 FROM live_sessions s
            WHERE s.project_id = r.project_id AND s.token_id = r.token_id
              AND s.last_seen_at > ${cutoff}::timestamptz)
        GROUP BY r.project_id, r.token_id, r.client_name
      ) g LEFT JOIN users u ON u.id = g.user_id
      ORDER BY g.last_at DESC`)
    return res.rows.map((r) => ({
      projectId: r.project_id,
      card: {
        id: `mcp:${r.token_id}:${r.client_name ?? ''}`,
        kind: 'mcp',
        status: now - new Date(r.last_at).getTime() <= LIVE_QUIET_S * 1000 ? 'working' : 'idle',
        user: r.user_id && r.user_name ? { id: r.user_id, name: r.user_name } : null,
        token_name: r.token_name,
        client: r.client_name,
        model: null,
        effort: null,
        title: null,
        prompt: null,
        detail: false,
        tool: { name: r.last_op, target: null },
        agents: [],
        turns: 0,
        spoor_calls: r.calls,
        skills_spoor: r.skill_reads,
        skills_other: 0,
        skill_names: [],
        spoor_line: null,
        started_at: iso(new Date(r.first_at)),
        last_seen_at: iso(new Date(r.last_at)),
        ended_at: null,
      },
    }))
  }
}

/**
 * `live.enabled` of the `projects` row in SQL (default on), as `resolveProjectSettings` reads the stored object.
 */
const LIVE_ENABLED_SQL = sql.raw("coalesce(settings->'live'->>'enabled', 'true') <> 'false'")

/** A stored row as the API shows it; stopped subagents and entries older than the quiet window are left out. */
export function sessionJson(s: LiveRow, userName: string | null, now: number): LiveSessionJson {
  const agents: LiveAgentJson[] = Object.entries(s.agents ?? {})
    .filter(([, a]) => typeof a?.at === 'number' && a.stopped !== true && liveAgentFresh(a.at, now))
    .sort(([, a], [, b]) => b.at - a.at)
    .map(([id, a]) => ({
      id,
      type: a.type ?? null,
      tool: a.tool ?? null,
      target: a.target ?? null,
      at: new Date(a.at).toISOString(),
      model: a.model ?? null,
      model_source: a.model ? (a.model_source ?? null) : null,
    }))
  const status: LiveStatus = liveStatus(
    {
      endedAt: s.endedAt ? s.endedAt.getTime() : null,
      lastSeenAt: s.lastSeenAt.getTime(),
      state: s.state,
      agentsAt: agents.map((a) => Date.parse(a.at)),
    },
    now,
  )
  const shown = status === 'ended' || status === 'lost' ? [] : agents
  return {
    id: s.id,
    kind: 'hooks',
    status,
    user: s.userId && userName ? { id: s.userId, name: userName } : null,
    token_name: s.tokenName,
    client: s.client,
    model: s.model,
    effort: s.effort,
    title: s.title,
    prompt: s.prompt,
    detail: s.detail,
    tool: s.toolName ? { name: s.toolName, target: s.toolTarget } : null,
    agents: shown,
    turns: s.turns,
    spoor_calls: s.spoorCalls,
    skills_spoor: s.skillsSpoor,
    skills_other: s.skillsOther,
    skill_names: s.skillNames ?? [],
    spoor_line: spoorLine(s.stats),
    started_at: iso(s.startedAt),
    last_seen_at: iso(s.lastSeenAt),
    ended_at: s.endedAt ? iso(s.endedAt) : null,
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const num = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) ? n : 0)

/** The compact Spoor line of a card; null while the session counted no Spoor call, write or injection. */
function spoorLine(stats: LiveStats | null | undefined): LiveSpoorLineJson | null {
  const t = stats?.tokens_injected
  const line = {
    search: num(stats?.ops?.search),
    get: num(stats?.ops?.get),
    writes: num(stats?.writes),
    tokens: num(t?.tool) + num(t?.digest) + num(t?.recall),
  }
  return line.search + line.get + line.writes + line.tokens === 0 ? null : line
}

/** Every counter present (a missing key is 0), plus the events stored now. */
function statsJson(s: LiveRow): LiveStatsJson {
  const st = s.stats ?? {}
  const t = st.tokens_injected
  return {
    ops: Object.fromEntries(Object.entries(st.ops ?? {}).map(([k, v]) => [k, num(v)])),
    errors: num(st.errors),
    writes: num(st.writes),
    tokens_injected: { tool: num(t?.tool), digest: num(t?.digest), recall: num(t?.recall) },
    hits: num(st.hits),
    handles_used: num(st.handles_used),
    dropped: num(st.dropped),
    refused: num(st.refused),
    events: s.eventsN,
  }
}

/**
 * The coarse lanes: workflow runs and other background tasks as the `background_tasks` lists of `turn_end` and
 * `agent_stop` events name them (type and name only), oldest list first. One lane per type and name.
 */
function lanesJson(rows: readonly { ts: Date; tasks: unknown }[]): LiveLaneJson[] {
  const lanes = new Map<string, LiveLaneJson>()
  for (const r of rows) {
    if (!Array.isArray(r.tasks)) continue
    const at = iso(new Date(r.ts))
    for (const t of r.tasks as { type?: unknown; status?: unknown; name?: unknown }[]) {
      if (typeof t?.type !== 'string') continue
      const name = typeof t.name === 'string' ? t.name : null
      const key = `${t.type}\u0000${name ?? ''}`
      const status = typeof t.status === 'string' ? t.status : ''
      const lane = lanes.get(key)
      if (lane) {
        lane.status = status
        lane.last_at = at
      } else {
        lanes.set(key, {
          kind: t.type === 'workflow' ? 'workflow' : 'background',
          type: t.type,
          name,
          status,
          first_at: at,
          last_at: at,
        })
      }
    }
  }
  return [...lanes.values()]
}

/** The detail of a session: the card's JSON with every subagent entry (stopped ones too), full counters, lanes. */
export function sessionDetailJson(
  s: LiveRow,
  userName: string | null,
  now: number,
  laneRows: readonly { ts: Date; tasks: unknown }[],
): LiveSessionDetailJson {
  const { agents: _cardAgents, spoor_line: _line, ...card } = sessionJson(s, userName, now)
  const agents: LiveAgentDetailJson[] = Object.entries(s.agents ?? {})
    .filter(([, a]) => typeof a?.at === 'number')
    .sort(([ia, a], [ib, b]) => (a.started_at ?? a.at) - (b.started_at ?? b.at) || (ia < ib ? -1 : 1))
    .map(([id, a]) => ({
      id,
      type: a.type ?? null,
      model: a.model ?? null,
      model_source: a.model ? (a.model_source ?? null) : null,
      parent: a.linked ? (a.parent ?? null) : null,
      linked: a.linked ?? null,
      started_at: a.started_at === undefined ? null : new Date(a.started_at).toISOString(),
      stopped_at: a.stopped_at === undefined ? null : new Date(a.stopped_at).toISOString(),
      at: new Date(a.at).toISOString(),
      tool: a.tool ?? null,
      target: a.target ?? null,
      running:
        a.stopped !== true && liveAgentFresh(a.at, now) && card.status !== 'ended' && card.status !== 'lost',
    }))
  return { ...card, agents, stats: statsJson(s), lanes: lanesJson(laneRows) }
}

/** A stored event as the API shows it. */
function eventJson(e: typeof liveEvents.$inferSelect): LiveEventJson {
  return {
    id: e.id,
    ts: iso(e.ts),
    kind: e.kind,
    agent_id: e.agentId,
    parent_agent_id: e.parentAgentId,
    tool_use_id: e.toolUseId,
    name: e.name,
    target: e.target,
    model: e.model,
    model_source: e.modelSource,
    duration_ms: e.durationMs,
    outcome: e.outcome,
    data: e.data ?? {},
  }
}
