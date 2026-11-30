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
 */
import {
  cleanLine,
  isLiveStatus,
  isSpoorSkill,
  isSpoorTool,
  LIVE_AGENTS_MAX,
  LIVE_KEEP,
  LIVE_LIMITS,
  LIVE_OWNER_MAX,
  LIVE_QUIET_S,
  LIVE_RATE_PER_MINUTE,
  LIVE_SKILL_NAMES_MAX,
  LIVE_SKILL_REPEAT_MS,
  LIVE_TIMEOUT_S,
  type LiveAgentJson,
  type LiveAllResponse,
  type LiveEvent,
  type LiveResponse,
  type LiveSessionJson,
  type LiveStatus,
  liveAgentFresh,
  liveFinishedKept,
  liveStatus,
  type ProjectRole,
  resolveProjectSettings,
} from '@spoor/shared'
import { and, asc, desc, eq, gt, inArray, isNull, type SQL, sql } from 'drizzle-orm'
import { type LiveAgentEntry, liveSessions, memberships, projects, users } from '../../db/schema.js'
import type { AuthContext } from '../../lib/auth-context.js'
import type { ServerDeps } from '../../lib/deps.js'
import { ApiError } from '../../lib/errors.js'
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
    const db = this.deps.db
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
    // what the subagent's entry becomes: its last tool call, or the marker of its stop
    const agentJson = agentStop
      ? JSON.stringify({ at: ts, stopped: true })
      : agent
        ? JSON.stringify(agent)
        : null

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
              (${T}.agents - ${agentId}::text) || jsonb_build_object(${agentId}::text, ${agentJson}::jsonb)
            ) AS e(k, v)
            ORDER BY (e.v->>'at')::bigint DESC LIMIT ${LIVE_AGENTS_MAX}::int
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
    if (event === 'session_end' || event === 'agent_stop') {
      const res = await db.execute(sql`${on} UPDATE live_sessions SET ${set} WHERE ${mine} AND ${enabled}`)
      if ((res.rowCount ?? 0) === 0) await this.assertEnabled(p)
      return
    }
    const spoorNames = names.filter(isSpoorSkill).length
    const res = await db.execute<{ inserted: boolean }>(sql`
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
      RETURNING (xmax = 0) AS inserted`)
    // nothing written: the project switched live sessions off (403), or the owner has too many (ignored)
    if (res.rows.length === 0) await this.assertEnabled(p)
    else if (res.rows[0]?.inserted === true) await this.prune(p)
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
    started_at: iso(s.startedAt),
    last_seen_at: iso(s.lastSeenAt),
    ended_at: s.endedAt ? iso(s.endedAt) : null,
  }
}
