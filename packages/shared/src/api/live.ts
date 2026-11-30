/**
 * Live agent sessions on the wire (docs/design/api.md sections 4.1 and 7.4): the event the CLI reporter posts
 * to `POST /p/:slug/api/live`, and the answer of `GET /api/v1/projects/:slug/live`.
 */
import { z } from 'zod'
import {
  LIVE_EVENT_SKILLS_MAX,
  LIVE_EVENTS,
  LIVE_LIMITS,
  LIVE_SESSION_ID_RE,
  type LiveStatus,
} from '../live.js'

const L = LIVE_LIMITS
const line = (max: number) => z.string().min(1).max(max)

/** One event per request; unknown keys are rejected. Every text field is a short, already cut line. */
export const liveEventSchema = z.strictObject({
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
export type LiveEvent = z.infer<typeof liveEventSchema>

export interface LiveAgentJson {
  id: string
  type: string | null
  tool: string | null
  target: string | null
  /** ISO time of the subagent's last event. */
  at: string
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
