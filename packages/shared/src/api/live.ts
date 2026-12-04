/**
 * Live agent sessions on the wire (docs/design/api.md sections 4.1 and 7.4): the event the CLI reporter posts
 * to `POST /p/:slug/api/live`, and the answer of `GET /api/v1/projects/:slug/live`.
 */
import { z } from 'zod'
import {
  LIVE_BACKGROUND_TASKS_MAX,
  LIVE_DURATION_MAX_MS,
  LIVE_EVENT_SKILLS_MAX,
  LIVE_EVENTS,
  LIVE_EVENTS_V2,
  LIVE_LIMITS,
  LIVE_MODEL_SOURCES,
  LIVE_OUTCOMES,
  LIVE_SESSION_ID_RE,
  LIVE_SPOOR_OP_RE,
  LIVE_SPOOR_SIZE_MAX,
  type LiveModelSource,
  type LiveStatus,
} from '../live.js'

const L = LIVE_LIMITS
const line = (max: number) => z.string().min(1).max(max)

/** Wire `v:1`, unchanged since 0.8: one event per request; unknown keys are rejected. Every text field is a short, already cut line. */
export const liveEventV1Schema = z.strictObject({
  v: z.literal(1),
  session_id: z.string().regex(LIVE_SESSION_ID_RE),
  event: z.enum(LIVE_EVENTS),
  /** ms since the epoch at the start of the hook; the server caps it at its own clock. */
  ts: z.number().int().nonnegative(),
  client: line(40),
  /** True when the full hook block reports (`spoor hook report`): the row shows activity, not only start and stop. */
  detail: z.boolean(),
  model: line(L.model).optional(),
  effort: line(L.effort).optional(),
  title: line(L.title).optional(),
  /** The event happened inside this subagent: it never changes the main session's state, tool or prompt. */
  agent: z.strictObject({ id: line(L.agent), type: line(L.agent).optional() }).optional(),
  prompt: line(L.prompt).optional(),
  tool: z.strictObject({ name: line(L.tool_name), target: line(L.target).optional() }).optional(),
  skills: z
    .array(z.strictObject({ name: line(L.skill), by: z.enum(['model', 'user']) }))
    .max(LIVE_EVENT_SKILLS_MAX)
    .optional(),
  /** `turn_end` of a turn that only went on because a Stop hook asked for it: not counted as a turn. */
  continued: z.boolean().optional(),
})

const durationMs = z.number().int().nonnegative().max(LIVE_DURATION_MAX_MS)
const outcome = z.enum(LIVE_OUTCOMES)

/**
 * Wire `v:2` (0.11 live timeline): everything of `v:1` plus the fields below, all optional, so the server takes
 * what a hook version can give. Only fields Claude Code 2.1.336 was seen to send (docs/research/claude-code-harness.md
 * section 9) are here: no parent of a subagent (the server derives it), no model on SubagentStart (it comes from the
 * spawn call, the tool result or the transcript), no text of a subagent's task, a tool result or a search query.
 * `prompt` still carries the cut excerpt for the session card; the event history stores a turn marker without it.
 */
export const liveEventV2Schema = liveEventV1Schema.extend({
  v: z.literal(2),
  /** `agent_start`: SubagentStart. `tool_end`: PostToolUse or PostToolUseFailure of an `Agent` or Spoor tool. */
  event: z.enum(LIVE_EVENTS_V2),
  /** Claude Code's id of the tool call: equal on Pre, Post and Failure, and the spawn id of the `Agent` call. */
  tool_use_id: line(L.tool_use_id).optional(),
  /** The turn the event belongs to (UserPromptSubmit, SubagentStart carry it). */
  prompt_id: line(L.prompt_id).optional(),
  /** The subagent the event is about or inside, with the model the best available source named. */
  agent: z
    .strictObject({
      id: line(L.agent),
      type: line(L.agent).optional(),
      model: line(L.model).optional(),
      model_source: z.enum(LIVE_MODEL_SOURCES).optional(),
      /**
       * The spawning agent's id (absent: the main agent spawned it). `agent_start`: as the sub-agent's meta file names
       * it. `tool_end` of an `Agent` call (where `agent` is the spawned child): the agent that made the call.
       */
      parent_id: line(L.agent).optional(),
    })
    .optional(),
  /**
   * `tool` of an `Agent` call (PreToolUse): the model alias the call asked for (`tool_input.model`). The server applies
   * it to the child once the spawn is linked, with source `requested`.
   */
  requested_model: line(L.model).optional(),
  /** `tool_end` of an `Agent` call: the id of the subagent it started (`tool_response.agentId`), the exact spawn link. */
  spawned_agent_id: line(L.agent).optional(),
  /**
   * `tool_end`: `duration_ms` of the hook input. Never sent for a background launch (`background: true`): there the
   * hook's duration is the launch time, not the run, and the run is only known from the subagent's own events.
   */
  duration_ms: durationMs.optional(),
  /** `tool_end` of an `Agent` call that launched a background agent (`async_launched`): draw no duration bar from it. */
  background: z.literal(true).optional(),
  outcome: outcome.optional(),
  /** A Spoor MCP call: operation, outcome, duration and size estimate only; hits and handles come from the server. */
  spoor: z
    .strictObject({
      op: z.string().regex(LIVE_SPOOR_OP_RE),
      outcome,
      duration_ms: durationMs.optional(),
      /** The result's size in tokens (characters / 4), never its content. */
      size: z.number().int().nonnegative().max(LIVE_SPOOR_SIZE_MAX).optional(),
    })
    .optional(),
  /** Running workflow, shell and subagent tasks of a Stop or SubagentStop: type, status and name only. */
  background_tasks: z
    .array(
      z.strictObject({
        type: line(L.task_type),
        status: line(L.task_status),
        /** The workflow `name`, or the subagent's `agent_type`; never a command or a description. */
        name: line(L.agent).optional(),
      }),
    )
    .max(LIVE_BACKGROUND_TASKS_MAX)
    .optional(),
})

/** The event the server accepts: `v:1` as before, or `v:2`. */
export const liveEventSchema = z.discriminatedUnion('v', [liveEventV1Schema, liveEventV2Schema])
export type LiveEventV1 = z.infer<typeof liveEventV1Schema>
export type LiveEventV2 = z.infer<typeof liveEventV2Schema>
/** Either version, read through the `v:2` shape (a `v:1` event just never has the new fields). */
export type LiveEvent = Omit<LiveEventV2, 'v'> & { v: 1 | 2 }

export interface LiveAgentJson {
  id: string
  type: string | null
  tool: string | null
  target: string | null
  /** ISO time of the subagent's last event. */
  at: string
  /** 0.11: the model the best available source named (null: "model not reported"), and where it came from. */
  model: string | null
  model_source: LiveModelSource | null
}

/** 0.11: the compact Spoor line of a card (`search 4 · get 7 · writes 2 · ~3.1k tok injected`); the full counters are in the detail. */
export interface LiveSpoorLineJson {
  search: number
  get: number
  writes: number
  /** Tokens (characters / 4) that reached the agent through Spoor: tool results, digest and recall. */
  tokens: number
}

export interface LiveSessionJson {
  id: string
  /** `hooks`: reported by the CLI reporter. `mcp`: derived from the MCP calls of a client without hooks. */
  kind: 'hooks' | 'mcp'
  status: LiveStatus
  user: { id: string; name: string } | null
  token_name: string | null
  client: string | null
  model: string | null
  effort: string | null
  title: string | null
  prompt: string | null
  /** False: only start and turn end are reported (an old hook block), or nothing but MCP calls is known. */
  detail: boolean
  tool: { name: string; target: string | null } | null
  agents: LiveAgentJson[]
  turns: number
  spoor_calls: number
  skills_spoor: number
  skills_other: number
  skill_names: string[]
  /** 0.11: null for an `mcp` card and for a session that has not counted a Spoor call or injection yet. */
  spoor_line: LiveSpoorLineJson | null
  started_at: string
  last_seen_at: string
  ended_at: string | null
}

export interface LiveResponse {
  /** `live.enabled` of the project; false answers no sessions. */
  enabled: boolean
  /** Server time (ISO): the clock the times in `sessions` are measured against. */
  now: string
  timeout_s: number
  /** Sessions that are working, quiet or idle. */
  live_count: number
  working_count: number
  /**
   * Live sessions first, in an order that holds while they run (reported ones by start, newest first, then the
   * cards derived from MCP calls), then ended and lost ones, newest end first.
   */
  sessions: LiveSessionJson[]
}

/** One project of `GET /api/v1/live`: its slug and name, and its sessions as `GET /projects/:slug/live` shows them. */
export interface LiveAllProject {
  slug: string
  name: string
  live: LiveResponse
}

/**
 * `GET /api/v1/live`: the live sessions of every project the caller may read them in (`live.read`), by slug.
 * Projects without a live session are left out unless `?all=1`.
 */
export interface LiveAllResponse {
  projects: LiveAllProject[]
}

// ---- 0.11 live timeline: `GET /api/v1/projects/:slug/live/:sessionId/events` -------------------------------

/** Most events one page of the events read answers. */
export const LIVE_EVENTS_PAGE = 500

/** One subagent of a session as the detail shows it: stopped ones included (up to `LIVE_AGENTS_MAX`). */
export interface LiveAgentDetailJson {
  id: string
  type: string | null
  model: string | null
  model_source: LiveModelSource | null
  /**
   * The spawning agent: null = the main agent. Only meaningful when `linked` is set; without a link the origin is
   * unknown and `parent` is null too.
   */
  parent: string | null
  /** `exact`: the `Agent` call's result named this agent; `unique`: the one candidate; null: origin unknown. */
  linked: 'exact' | 'unique' | null
  /** ISO times; `started_at` is null for an agent seen only through its tool calls (no SubagentStart). */
  started_at: string | null
  stopped_at: string | null
  /** ISO time of the agent's last event. */
  at: string
  tool: string | null
  target: string | null
  /** Not stopped and reported within the quiet window of the server clock (`now` of the answer). */
  running: boolean
}

/**
 * A coarse lane of work no hook reports exactly: a workflow run (`type` `workflow`, `kind: 'workflow'`) or another
 * background task (shell, subagent; `kind: 'background'`), seen only through the `background_tasks` lists of
 * `turn_end` and `agent_stop` events. No model and no exact times: `first_at` and `last_at` are the first and last
 * list that named it, `status` the one in the last such list.
 */
export interface LiveLaneJson {
  kind: 'workflow' | 'background'
  type: string
  name: string | null
  status: string
  first_at: string
  last_at: string
}

/** The counters of a session (`live_sessions.stats`) with every key present. */
export interface LiveStatsJson {
  /** Spoor calls by operation (`search`, `get`, ...). */
  ops: Record<string, number>
  errors: number
  writes: number
  tokens_injected: { tool: number; digest: number; recall: number }
  /** Handles of the matched `search` calls, and of the matched `get` calls (`handles_used`). */
  hits: number
  handles_used: number
  /** Tool events the ring dropped to make room (subagents, Spoor calls and turns are never dropped this way). */
  dropped: number
  /** Protected events (Spoor calls, subagent starts, turns...) refused because the ring held only such events. */
  refused: number
  /** Events stored for the session now (`events_n`). */
  events: number
}

/** The session of the events read: the card's JSON, but with every subagent, the full counters and the lanes. */
export interface LiveSessionDetailJson extends Omit<LiveSessionJson, 'agents' | 'spoor_line'> {
  agents: LiveAgentDetailJson[]
  stats: LiveStatsJson
  lanes: LiveLaneJson[]
}

/** The kinds of a stored event (`live_events.kind`). */
export type LiveEventKindJson =
  | 'session_start'
  | 'prompt'
  | 'tool'
  | 'tool_end'
  | 'agent_start'
  | 'agent_stop'
  | 'waiting'
  | 'turn_end'
  | 'spoor'
  | 'inject'
  | 'session_end'

/**
 * One stored event. `ts` is the event clock and `id` the arrival order: ids grow, but an event can arrive late, so
 * a client sorts what it holds by `ts` (then `id`) and re-places a late event, instead of trusting the order.
 */
export interface LiveEventJson {
  id: number
  ts: string
  kind: LiveEventKindJson
  /** null = the main agent. */
  agent_id: string | null
  /** Only set on an `agent_start` whose spawn is known; null alone does not mean "the main agent". */
  parent_agent_id: string | null
  tool_use_id: string | null
  name: string | null
  target: string | null
  model: string | null
  model_source: LiveModelSource | null
  duration_ms: number | null
  outcome: 'ok' | 'error' | 'interrupted' | null
  /** Kind-specific, no text of a prompt, a tool result or a query: handles, hits, tokens, background_tasks, link... */
  data: Record<string, unknown>
}

/** `GET /api/v1/projects/:slug/live/:sessionId/events`. */
export interface LiveEventsResponse {
  /** `live.enabled` of the project; false answers `session: null` and no events. */
  enabled: boolean
  /** Server time (ISO), the clock the session's times are measured against. */
  now: string
  session: LiveSessionDetailJson | null
  /**
   * False: the session has no event written by a 0.11 CLI (no tool_use_id, prompt_id, agent, Spoor-call or tool end
   * event): it was reported by a v1 hook block, or predates the history. `events` is then empty, and the UI says
   * "timeline needs spoor init (0.11)".
   */
  timeline: boolean
  /** At most `LIVE_EVENTS_PAGE` events with an id above `after`, in id order. */
  events: LiveEventJson[]
  /** The id to pass as `after` next: the last returned id, else the `after` given (null without one). */
  next_after: number | null
  /** More events wait beyond this page: ask again at once instead of after the poll interval. */
  truncated: boolean
}
