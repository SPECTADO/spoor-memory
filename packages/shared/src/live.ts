/**
 * Live agent sessions (docs/design/api.md section 7.4, data-model.md section 4): the names, limits and rules the
 * CLI reporter, the server and the web page share. A live session is one agent session reporting what it does
 * right now; the server keeps the running ones and a few finished ones per project, nothing else.
 */

/** A session with no event for this long is `lost` (the client was killed without an end event). */
export const LIVE_TIMEOUT_S = 1800
/** A working session, or a subagent entry, with no event for this long counts as quiet. */
export const LIVE_QUIET_S = 180
/** Sessions shown per project: every live one, and finished ones while the total stays within this. */
export const LIVE_KEEP = 5
/** A lost session stays stored this long, so a returning session finds its counters. */
export const LIVE_LOST_KEEP_HOURS = 24
/** Most subagent entries kept per session; the oldest are dropped beyond it. */
export const LIVE_AGENTS_MAX = 16
/** Distinct skill names remembered per session. */
export const LIVE_SKILL_NAMES_MAX = 10
/** Skill uses one event may carry. */
export const LIVE_EVENT_SKILLS_MAX = 5
/** The same skill name again within this many ms is one use (a typed skill can be seen twice). */
export const LIVE_SKILL_REPEAT_MS = 5000
/** Live sessions one owner (a user, or a service token) may have per project. */
export const LIVE_OWNER_MAX = 20
/** Events one token may send per minute. */
export const LIVE_RATE_PER_MINUTE = 600
/** Largest request body of one event, in bytes. */
export const LIVE_BODY_MAX = 4096
/** 0.11: events kept per session in the history (the ring); past it the oldest tool events go first. */
export const LIVE_EVENTS_MAX = 2000
/** 0.11: coarse background tasks (workflow, shell, subagent) one event may list. */
export const LIVE_BACKGROUND_TASKS_MAX = 8
/** 0.11: largest duration one event may report, in ms (a day); anything above is a client fault. */
export const LIVE_DURATION_MAX_MS = 86_400_000
/** 0.11: largest size estimate (tokens) a Spoor call may report. */
export const LIVE_SPOOR_SIZE_MAX = 10_000_000

/** `GET /context` answers with it (`on` | `off`), so the CLI learns `live.enabled` without a call of its own. */
export const LIVE_HEADER = 'Spoor-Live'

/**
 * 0.11: the hook's own REST calls (`GET /context` at session start, `GET /recall`) send `Spoor-Session: <session id>`.
 * The server uses it only to attribute the injected tokens to a live session that exists for the same owner and
 * project; it grants nothing and is never stored in the request log.
 */
export const LIVE_SESSION_HEADER = 'Spoor-Session'

/** Field lengths in characters; the CLI cuts to them and the server cuts again. */
export const LIVE_LIMITS = {
  session_id: 128,
  model: 80,
  effort: 16,
  title: 80,
  prompt: 160,
  tool_name: 80,
  target: 120,
  skill: 120,
  agent: 64,
  /** 0.11: Claude Code ids (`toolu_...`, prompt ids) are far shorter. */
  tool_use_id: 64,
  prompt_id: 64,
  /** 0.11: the operation of a Spoor call (`search`, `get`, ...), the `mcp__spoor__spoor_` suffix. */
  spoor_op: 32,
  task_type: 24,
  task_status: 24,
} as const

export const LIVE_SESSION_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/

export const LIVE_EVENTS = [
  'session_start',
  'prompt',
  'tool',
  'turn_end',
  'waiting',
  'agent_stop',
  'session_end',
] as const
/** Event names of wire `v:1`. */
export type LiveEventNameV1 = (typeof LIVE_EVENTS)[number]

/** Event names of wire `v:2` (0.11): `agent_start` (SubagentStart) and `tool_end` (PostToolUse) are new. */
export const LIVE_EVENTS_V2 = [...LIVE_EVENTS, 'agent_start', 'tool_end'] as const
export type LiveEventName = (typeof LIVE_EVENTS_V2)[number]

/**
 * Where a subagent's model came from, listed here in no particular order. The server keeps the best one by this
 * precedence, best first: `transcript`, `resolved` and `meta` (equal: what the tool result named, what the sub-agent's
 * `agent-<id>.meta.json` named when it started), `requested` (what the call asked for), `inherited` (the spawner's own
 * model, an approximation).
 */
export const LIVE_MODEL_SOURCES = ['requested', 'resolved', 'transcript', 'inherited', 'meta'] as const
export type LiveModelSource = (typeof LIVE_MODEL_SOURCES)[number]

/** How a tool or Spoor call ended: `error` is a failed call (PostToolUseFailure), `interrupted` one the user stopped. */
export const LIVE_OUTCOMES = ['ok', 'error', 'interrupted'] as const
export type LiveOutcome = (typeof LIVE_OUTCOMES)[number]

/** The operation of a Spoor call as the hook sends it: the tool name without `mcp__spoor__spoor_`. */
export const LIVE_SPOOR_OP_RE = new RegExp(`^[a-z][a-z0-9_]{0,${LIVE_LIMITS.spoor_op - 1}}$`)

export const LIVE_STATUSES = ['working', 'quiet', 'idle', 'ended', 'lost'] as const
export type LiveStatus = (typeof LIVE_STATUSES)[number]

/**
 * A call of a Spoor MCP tool: the server is named `spoor` in the committed `.mcp.json` (`mcp__spoor__<tool>`), and a
 * plugin that bundles it names it `mcp__plugin_<plugin>_spoor__<tool>`.
 */
export const SPOOR_TOOL_RE = /^mcp__(?:plugin_.+_)?spoor__/
/** A skill that comes from Spoor: delivered by the `spoor` MCP server (either form), or read as a `K` handle. */
export const SPOOR_SKILL_RE = /^(?:spoor:|mcp__(?:plugin_.+_)?spoor__)/
/** A skill handle as `spoor_get` takes it: `K5`, or `S:K5` for a shared one. */
export const SKILL_HANDLE_RE = /^(?:S:)?K\d+$/

export const isSpoorTool = (name: string): boolean => SPOOR_TOOL_RE.test(name)
export const isSpoorSkill = (name: string): boolean => SPOOR_SKILL_RE.test(name)

/** `S:K5` → `spoor:S:K5`: the name a skill read through `spoor_get` is counted under. */
export const spoorSkillName = (handle: string): string => `spoor:${handle}`

/**
 * A typed `/name` at the start of a prompt. The name must end the word, so a prompt that starts with a file path
 * (`/Users/ann/app.ts crashes`, a dragged-in screenshot) is not a command.
 */
export const TYPED_COMMAND_RE = /^\/([\w:-]+)(?=\s|$)/

/** The name of a typed `/name` prompt, or `null`: not a command, or an MCP prompt (`/mcp__server__prompt`). */
export function typedCommandName(prompt: string): string | null {
  const m = TYPED_COMMAND_RE.exec(prompt)
  if (!m) return null
  const name = m[1] as string
  return name.startsWith('mcp__') ? null : name
}

export interface LiveStatusInput {
  /** ms since the epoch, or null while the session has not ended. */
  endedAt: number | null
  lastSeenAt: number
  state: 'working' | 'idle'
  /** `at` (ms) of each subagent entry. */
  agentsAt: readonly number[]
}

/** Whether a subagent entry still counts: it reported within the quiet window. */
export const liveAgentFresh = (at: number, now: number): boolean => now - at <= LIVE_QUIET_S * 1000

/**
 * The status of a session at `now` (ms). `ended` wins, then `lost` after the timeout; a session is `working`
 * while its main state is working or a fresh subagent runs, `quiet` when that held but nothing was reported
 * for the quiet window, `idle` otherwise.
 */
export function liveStatus(s: LiveStatusInput, now: number): LiveStatus {
  if (s.endedAt !== null) return 'ended'
  if (now - s.lastSeenAt >= LIVE_TIMEOUT_S * 1000) return 'lost'
  const quiet = now - s.lastSeenAt > LIVE_QUIET_S * 1000
  if (s.state === 'working') return quiet ? 'quiet' : 'working'
  return s.agentsAt.some((at) => liveAgentFresh(at, now)) ? 'working' : 'idle'
}

export const isLiveStatus = (s: LiveStatus): boolean => s === 'working' || s === 'quiet' || s === 'idle'

/** Finished (ended or lost) sessions shown next to `live` live ones: at least one, and up to `LIVE_KEEP` in all. */
export const liveFinishedKept = (live: number): number => Math.max(1, LIVE_KEEP - live)
