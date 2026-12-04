import type { LiveEventJson, LiveEventsResponse, LiveSessionDetailJson } from '../api/types'

export const NOW = '2026-12-04T10:00:00.000Z'
export const at = (s: number) => new Date(Date.parse(NOW) - 600_000 + s * 1000).toISOString()

let id = 0
export const resetIds = () => {
  id = 0
}
export const ev = (over: Partial<LiveEventJson> & Pick<LiveEventJson, 'kind'>): LiveEventJson => ({
  id: ++id,
  ts: at(0),
  agent_id: null,
  parent_agent_id: null,
  tool_use_id: null,
  name: null,
  target: null,
  model: null,
  model_source: null,
  duration_ms: null,
  outcome: null,
  data: {},
  ...over,
})

export const detail = (over: Partial<LiveSessionDetailJson> = {}): LiveSessionDetailJson => ({
  id: 's1',
  kind: 'hooks',
  status: 'working',
  user: { id: 'u1', name: 'Ann' },
  token_name: 'laptop',
  client: 'claude-code',
  model: 'claude-opus-4-8',
  effort: 'high',
  title: 'Fix the retry bug',
  prompt: null,
  detail: true,
  tool: null,
  agents: [],
  turns: 2,
  spoor_calls: 3,
  skills_spoor: 0,
  skills_other: 0,
  skill_names: [],
  started_at: at(0),
  last_seen_at: at(590),
  ended_at: null,
  stats: {
    ops: { search: 2, get: 1, remember: 1 },
    errors: 1,
    writes: 1,
    tokens_injected: { tool: 400, digest: 1200, recall: 300 },
    hits: 3,
    handles_used: 1,
    dropped: 0,
    refused: 0,
    events: 10,
  },
  lanes: [],
  ...over,
})

export const response = (
  session: LiveSessionDetailJson | null,
  events: LiveEventJson[],
  over: Partial<LiveEventsResponse> = {},
): LiveEventsResponse => ({
  enabled: true,
  now: NOW,
  session,
  timeline: true,
  events,
  next_after: events.at(-1)?.id ?? null,
  truncated: false,
  ...over,
})

/** A session with a main agent, one linked subagent, a bar, a background tick, Spoor calls and a turn. */
export function sample(): { session: LiveSessionDetailJson; events: LiveEventJson[] } {
  resetIds()
  const events = [
    ev({ kind: 'session_start', ts: at(0) }),
    ev({ kind: 'prompt', ts: at(1), data: {} }),
    ev({ kind: 'inject', ts: at(2), name: 'digest', data: { via: 'digest', items: 12, tokens: 1200 } }),
    ev({
      kind: 'spoor',
      ts: at(5),
      name: 'search',
      duration_ms: 300,
      outcome: 'ok',
      data: { hits: 2, handles: ['m1', 'm2'] },
    }),
    ev({
      kind: 'spoor',
      ts: at(8),
      name: 'get',
      duration_ms: 120,
      outcome: 'ok',
      data: { hits: 1, handles: ['m2'] },
    }),
    ev({ kind: 'tool', ts: at(10), name: 'Agent', target: 'Explore', tool_use_id: 'tu1' }),
    ev({
      kind: 'agent_start',
      ts: at(11),
      agent_id: 'a1',
      name: 'Explore',
      tool_use_id: 'tu1',
      parent_agent_id: null,
      data: { link: 'exact' },
    }),
    ev({ kind: 'tool', ts: at(12), agent_id: 'a1', name: 'Read', target: 'src/a.ts' }),
    ev({
      kind: 'spoor',
      ts: at(14),
      agent_id: 'a1',
      name: 'remember',
      duration_ms: 90,
      outcome: 'error',
      data: {},
    }),
    ev({
      kind: 'tool_end',
      ts: at(30),
      name: 'Agent',
      tool_use_id: 'tu1',
      duration_ms: 20_000,
      outcome: 'ok',
      data: { spawned_agent_id: 'a1' },
    }),
    ev({ kind: 'tool', ts: at(32), name: 'Agent', target: 'Plan', tool_use_id: 'tu2' }),
    ev({
      kind: 'tool_end',
      ts: at(32),
      name: 'Agent',
      tool_use_id: 'tu2',
      duration_ms: 400,
      outcome: 'ok',
      data: { background: true },
    }),
    ev({ kind: 'waiting', ts: at(40) }),
    ev({ kind: 'prompt', ts: at(60) }),
  ]
  const session = detail({
    agents: [
      {
        id: 'a1',
        type: 'Explore',
        model: 'haiku',
        model_source: 'requested',
        parent: null,
        linked: 'exact',
        started_at: at(11),
        stopped_at: at(30),
        at: at(30),
        tool: null,
        target: null,
        running: false,
      },
      {
        id: 'a2',
        type: 'Plan',
        model: null,
        model_source: null,
        parent: null,
        linked: null,
        started_at: at(33),
        stopped_at: null,
        at: at(50),
        tool: null,
        target: null,
        running: true,
      },
    ],
    lanes: [
      {
        kind: 'workflow',
        type: 'workflow',
        name: 'review',
        status: 'running',
        first_at: at(35),
        last_at: at(50),
      },
    ],
  })
  return { session, events }
}
