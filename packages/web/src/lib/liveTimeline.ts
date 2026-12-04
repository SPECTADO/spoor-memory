/**
 * The model behind the session timeline page (web-ui.md §8): live events and the session detail in, lanes, spans,
 * markers, connectors and statistics out. Pure functions, no React. Rules that matter:
 *
 * - Events are sorted by `ts` (then `id`) here, never trusted in arrival order: the hooks are async, so a late event
 *   lands in the window already drawn and is simply placed by its time (`mergeEvents`).
 * - A tool call is a bar only when a duration is known and the call was not a background launch; a launch is a tick
 *   (the hook's duration is the launch time, not the run). A call that must still report its end (an `Agent` call)
 *   and has not, in a live session, is an open bar up to now. Everything else is a tick.
 * - A spawn connector is drawn only when the server linked the child (`exact` or `unique`); otherwise the lane
 *   says "origin unknown". Nothing here guesses a parent.
 */
import { isLiveStatus, isSpoorTool } from '@spoor/shared'
import type {
  LiveAgentDetailJson,
  LiveEventJson,
  LiveEventsResponse,
  LiveLaneJson,
  LiveSessionDetailJson,
  LiveStatsJson,
} from '../api/types'
import { orderLanes, packRows, percentile } from '../ui/timelineLayout'

export const MAIN_LANE = 'main'
/** Most rows of overlapping tool bars one lane shows; more overlap shares the last row. */
export const TOOL_ROWS_MAX = 3

const ms = (iso: string): number => Date.parse(iso)

/** Sort by `ts`, then arrival `id`. */
export const byTime = (a: LiveEventJson, b: LiveEventJson): number => ms(a.ts) - ms(b.ts) || a.id - b.id

/**
 * Add `incoming` to `held`: an event already held (same id) is replaced, the result is sorted by time. Returns
 * `held` itself when nothing changed, so a poll without news does not redraw.
 */
export function mergeEvents(
  held: readonly LiveEventJson[],
  incoming: readonly LiveEventJson[],
): LiveEventJson[] {
  if (incoming.length === 0) return held as LiveEventJson[]
  const byId = new Map<number, LiveEventJson>()
  for (const e of held) byId.set(e.id, e)
  let changed = false
  for (const e of incoming) {
    if (byId.get(e.id) !== e) changed = true
    byId.set(e.id, e)
  }
  return changed ? [...byId.values()].sort(byTime) : (held as LiveEventJson[])
}

/** What the page keeps between polls: the last answer with every event received so far. */
export interface LiveEventsState extends Omit<LiveEventsResponse, 'events'> {
  events: LiveEventJson[]
  /** Reads done, for the periodic full read. */
  polls: number
}

/** Fold one answer into the state (`prev` undefined: a full read). */
export function foldEvents(prev: LiveEventsState | undefined, r: LiveEventsResponse): LiveEventsState {
  return { ...r, events: mergeEvents(prev?.events ?? [], r.events), polls: prev?.polls ?? 0 }
}

export type SpoorClass = 'search' | 'get' | 'context' | 'write' | 'inject'
export const SPOOR_CLASSES: readonly SpoorClass[] = ['search', 'get', 'context', 'write', 'inject']
const READ_OPS = new Set(['search', 'get', 'context'])

/** The class of a Spoor call by its operation: reads keep their name, everything else is a write. */
export function spoorClassOf(op: string): Exclude<SpoorClass, 'inject'> {
  return op === 'search' || op === 'get' || op === 'context' ? op : 'write'
}

export type Outcome = 'ok' | 'error' | 'interrupted'

export interface ToolSpan {
  key: string
  kind: 'bar' | 'tick'
  start: number
  end: number
  name: string
  target: string | null
  durationMs: number | null
  /** An open bar: the call has not reported its end in a live session. */
  running: boolean
  /** A background launch: drawn as a tick, never as a bar. */
  background: boolean
  outcome: Outcome | null
  row: number
}

export interface SpoorMark {
  id: number
  t: number
  cls: SpoorClass
  /** The operation (`search`...), or `digest` / `recall` for an injection. */
  op: string
  outcome: Outcome
  durationMs: number | null
  /** null: the hook's event was not matched to the request log (no hits, no handles). */
  hits: number | null
  handles: string[]
  tokens: number | null
  enriched: boolean
}

export interface Lane {
  key: string
  agentId: string | null
  depth: number
  type: string
  model: string | null
  modelSource: LiveAgentDetailJson['model_source']
  start: number
  end: number
  running: boolean
  /** A subagent whose spawning call is neither exact nor unique. Never true for the main lane. */
  originUnknown: boolean
  parentKey: string | null
  tools: ToolSpan[]
  toolRows: number
  spoor: SpoorMark[]
  waits: { start: number; end: number }[]
}

export interface Connector {
  fromKey: string
  toKey: string
  fromT: number
  toT: number
  how: 'exact' | 'unique'
}

export interface CoarseLane {
  key: string
  kind: LiveLaneJson['kind']
  type: string
  name: string | null
  status: string
  start: number
  end: number
}

export interface TimelineModel {
  t0: number
  t1: number
  live: boolean
  lanes: Lane[]
  /** Turn boundaries (a prompt marker: no text), numbered from 1. */
  turns: { t: number; n: number }[]
  connectors: Connector[]
  coarse: CoarseLane[]
}

const outcomeOf = (o: LiveEventJson['outcome']): Outcome => o ?? 'ok'
const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/** Calls whose end the CLI reports (PostToolUse): an open one in a live session is still running. */
const REPORTS_END = new Set(['Agent'])

/** Build the lanes, spans, markers and connectors of a session from its detail and events (any order). */
export function buildTimeline(
  session: LiveSessionDetailJson,
  events: readonly LiveEventJson[],
  now: number,
): TimelineModel {
  const sorted = [...events].sort(byTime)
  const live = isLiveStatus(session.status)
  const lastEvent = sorted.length > 0 ? ms((sorted[sorted.length - 1] as LiveEventJson).ts) : 0
  const firstEvent = sorted.length > 0 ? ms((sorted[0] as LiveEventJson).ts) : Number.POSITIVE_INFINITY
  const startedAt = ms(session.started_at)
  const t0 = Math.min(
    startedAt,
    firstEvent,
    ...session.agents.map((a) => (a.started_at ? ms(a.started_at) : startedAt)),
  )
  const endBound = live
    ? Math.max(now, lastEvent)
    : Math.max(ms(session.ended_at ?? session.last_seen_at), lastEvent)
  const t1 = endBound > t0 ? endBound : t0 + 1000

  // lanes: the main agent, the subagents of the detail, and agents only the events name (ring or cap dropped them)
  const firstOf = new Map<string, number>()
  const lastOf = new Map<string, number>()
  const typeOf = new Map<string, string>()
  const modelOf = new Map<string, Pick<LiveEventJson, 'model' | 'model_source'>>()
  for (const e of sorted) {
    if (e.agent_id === null) continue
    const t = ms(e.ts)
    firstOf.set(e.agent_id, Math.min(firstOf.get(e.agent_id) ?? t, t))
    lastOf.set(e.agent_id, Math.max(lastOf.get(e.agent_id) ?? t, t))
    if (e.kind === 'agent_start' && e.name) typeOf.set(e.agent_id, e.name)
    if (e.model) modelOf.set(e.agent_id, e)
  }
  const detail = new Map(session.agents.map((a) => [a.id, a]))
  const base = (key: string): Lane => ({
    key,
    agentId: key === MAIN_LANE ? null : key,
    depth: 0,
    type: 'main agent',
    model: session.model,
    modelSource: null,
    start: t0,
    end: t1,
    running: live,
    originUnknown: false,
    parentKey: null,
    tools: [],
    toolRows: 1,
    spoor: [],
    waits: [],
  })
  const sub = new Map<string, Lane>()
  const nodes: { id: string; parent: string | null; start: number }[] = []
  const agentIds = new Set<string>([...detail.keys(), ...firstOf.keys()])
  for (const id of agentIds) {
    const a = detail.get(id)
    const start = a?.started_at ? ms(a.started_at) : (firstOf.get(id) ?? (a ? ms(a.at) : t0))
    const stopped = a?.stopped_at ? ms(a.stopped_at) : null
    const running = a ? a.running : false
    const last = Math.max(lastOf.get(id) ?? 0, a ? ms(a.at) : 0)
    const end = stopped ?? (running ? Math.max(t1, last) : Math.max(last, start))
    const linked = a?.linked ?? null
    const seen = modelOf.get(id)
    const lane: Lane = {
      ...base(id),
      type: a?.type ?? typeOf.get(id) ?? 'subagent',
      model: a?.model ?? seen?.model ?? null,
      modelSource: a?.model ? a.model_source : (seen?.model_source ?? null),
      start,
      end,
      running,
      originUnknown: linked === null,
      parentKey: linked === null ? null : (a?.parent ?? MAIN_LANE),
    }
    sub.set(id, lane)
    nodes.push({ id, parent: lane.parentKey === MAIN_LANE ? null : lane.parentKey, start })
  }
  const main = base(MAIN_LANE)
  const order = orderLanes(nodes)
  const lanes: Lane[] = [main]
  for (const o of order) {
    const lane = sub.get(o.id)
    if (lane) lanes.push({ ...lane, depth: o.depth })
  }
  const laneOf = (agentId: string | null): Lane =>
    (agentId === null ? main : lanes.find((l) => l.key === agentId)) ?? main
  const laneByKey = new Map(lanes.map((l) => [l.key, l]))

  // tool spans
  const ends = new Map<string, LiveEventJson>()
  for (const e of sorted) if (e.kind === 'tool_end' && e.tool_use_id) ends.set(e.tool_use_id, e)
  const matched = new Set<string>()
  const spawns = new Map<string, LiveEventJson>()
  for (const e of sorted) {
    if (e.kind === 'tool' && e.name === 'Agent' && e.tool_use_id) spawns.set(e.tool_use_id, e)
    if (e.kind !== 'tool' || !e.name || isSpoorTool(e.name)) continue
    const t = ms(e.ts)
    const end = e.tool_use_id ? ends.get(e.tool_use_id) : undefined
    if (end && e.tool_use_id) matched.add(e.tool_use_id)
    const background = end?.data.background === true
    const dur = background ? null : (end?.duration_ms ?? null)
    const open = !end && live && REPORTS_END.has(e.name)
    const bar = !background && (dur !== null || open)
    laneOf(e.agent_id).tools.push({
      key: `t${e.id}`,
      kind: bar ? 'bar' : 'tick',
      start: t,
      end: bar ? (dur !== null ? t + dur : Math.max(now, t)) : t,
      name: e.name,
      target: e.target,
      durationMs: dur,
      running: open && dur === null,
      background,
      outcome: end?.outcome ?? null,
      row: 0,
    })
  }
  // a call whose start the ring dropped: its end still tells when it was over
  for (const e of sorted) {
    if (e.kind !== 'tool_end' || !e.name || isSpoorTool(e.name)) continue
    if (e.tool_use_id && matched.has(e.tool_use_id)) continue
    const t = ms(e.ts)
    const background = e.data.background === true
    const dur = background ? null : e.duration_ms
    laneOf(e.agent_id).tools.push({
      key: `t${e.id}`,
      kind: dur === null ? 'tick' : 'bar',
      start: dur === null ? t : t - dur,
      end: t,
      name: e.name,
      target: e.target,
      durationMs: dur,
      running: false,
      background,
      outcome: e.outcome,
      row: 0,
    })
  }

  // Spoor track, turns, waiting
  const turns: { t: number; n: number }[] = []
  for (const [i, e] of sorted.entries()) {
    const lane = laneOf(e.agent_id)
    if (e.kind === 'spoor' && e.name) {
      const hits = num(e.data.hits)
      lane.spoor.push({
        id: e.id,
        t: ms(e.ts),
        cls: spoorClassOf(e.name),
        op: e.name,
        outcome: outcomeOf(e.outcome),
        durationMs: e.duration_ms,
        hits,
        handles: strings(e.data.handles),
        tokens: num(e.data.size),
        enriched: hits !== null,
      })
    } else if (e.kind === 'inject') {
      lane.spoor.push({
        id: e.id,
        t: ms(e.ts),
        cls: 'inject',
        op: typeof e.data.via === 'string' ? e.data.via : (e.name ?? 'inject'),
        outcome: 'ok',
        durationMs: null,
        hits: num(e.data.items),
        handles: [],
        tokens: num(e.data.tokens),
        enriched: false,
      })
    } else if (e.kind === 'prompt' && e.agent_id === null) {
      turns.push({ t: ms(e.ts), n: turns.length + 1 })
    } else if (e.kind === 'waiting') {
      const t = ms(e.ts)
      const next = sorted
        .slice(i + 1)
        .find((n) => n.agent_id === e.agent_id && n.kind !== 'waiting' && ms(n.ts) > t)
      lane.waits.push({ start: t, end: next ? ms(next.ts) : Math.max(t, lane.end) })
    }
  }

  // pack overlapping bars of a lane into rows
  for (const lane of lanes) {
    lane.tools.sort((a, b) => a.start - b.start || (a.key < b.key ? -1 : 1))
    const bars = lane.tools.filter((t) => t.kind === 'bar')
    const rows = packRows(bars, TOOL_ROWS_MAX)
    bars.forEach((b, i) => {
      b.row = rows[i] as number
    })
    lane.toolRows = Math.min(TOOL_ROWS_MAX, Math.max(1, ...bars.map((b) => b.row + 1)))
  }

  // spawn connectors: only for a link the server called exact or unique
  const connectors: Connector[] = []
  for (const lane of lanes) {
    const a = lane.agentId === null ? undefined : detail.get(lane.agentId)
    if (!a || a.linked === null || lane.parentKey === null) continue
    const parent = laneByKey.get(lane.parentKey) ? lane.parentKey : MAIN_LANE
    const startEv = sorted.find((e) => e.kind === 'agent_start' && e.agent_id === lane.agentId)
    const spawn = startEv?.tool_use_id ? spawns.get(startEv.tool_use_id) : undefined
    connectors.push({
      fromKey: parent,
      toKey: lane.key,
      fromT: spawn ? ms(spawn.ts) : lane.start,
      toT: lane.start,
      how: a.linked,
    })
  }

  const coarse: CoarseLane[] = session.lanes.map((l, i) => {
    const start = ms(l.first_at)
    const last = ms(l.last_at)
    const open = live && l.status === 'running'
    return {
      key: `c${i}`,
      kind: l.kind,
      type: l.type,
      name: l.name,
      status: l.status,
      start,
      end: open ? Math.max(last, t1) : Math.max(last, start),
    }
  })

  return { t0, t1, live, lanes, turns, connectors, coarse }
}

/** "model not reported", or the model with `approx` for one inherited from the session (the card's degradation). */
export function modelLabel(
  model: string | null,
  source: LiveAgentDetailJson['model_source'],
  sessionModel: string | null,
): { text: string; approx: boolean; reported: boolean } {
  const m = model ?? (source === 'inherited' ? sessionModel : null)
  if (m === null) return { text: 'model not reported', approx: false, reported: false }
  return { text: m, approx: source === 'inherited', reported: true }
}

export interface TimelineStats {
  /** Spoor calls by operation, most first (the session's counters, which the event ring never loses). */
  ops: [string, number][]
  calls: number
  errors: number
  searches: {
    total: number
    /** Searches matched to the request log: only those say whether anything was found. */
    enriched: number
    withHits: number
    rate: number | null
  }
  fetched: {
    /** Distinct handles a `get` returned that an earlier `search` of the session had returned. */
    afterSearch: number
    /** Distinct handles of the enriched `get` calls. */
    handles: number
    gets: number
  }
  writes: { total: number; byKind: [string, number][] }
  tokens: { tool: number; digest: number; recall: number; total: number }
  duration: { n: number; median: number; p95: number } | null
  dropped: number
  refused: number
}

/** Statistics of a session: counters from `session.stats`, the rest derived from the events held. */
export function deriveStats(stats: LiveStatsJson, events: readonly LiveEventJson[]): TimelineStats {
  const sorted = [...events].sort(byTime)
  const spoor = sorted.filter((e) => e.kind === 'spoor' && e.name)
  const ops = Object.entries(stats.ops)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
  const searches = spoor.filter((e) => e.name === 'search')
  const enriched = searches.filter((e) => num(e.data.hits) !== null)
  const withHits = enriched.filter((e) => (num(e.data.hits) ?? 0) > 0).length

  const seen = new Set<string>()
  const fetchedAll = new Set<string>()
  const after = new Set<string>()
  let gets = 0
  for (const e of spoor) {
    const handles = strings(e.data.handles)
    if (e.name === 'search') for (const h of handles) seen.add(h)
    else if (e.name === 'get' && num(e.data.hits) !== null) {
      gets++
      for (const h of handles) {
        fetchedAll.add(h)
        if (seen.has(h)) after.add(h)
      }
    }
  }

  const byKind = new Map<string, number>()
  for (const e of spoor) {
    if (e.name && !READ_OPS.has(e.name) && outcomeOf(e.outcome) === 'ok')
      byKind.set(e.name, (byKind.get(e.name) ?? 0) + 1)
  }
  const durations = spoor.map((e) => e.duration_ms).filter((d): d is number => d !== null)
  const median = percentile(durations, 0.5)
  const p95 = percentile(durations, 0.95)
  const t = stats.tokens_injected
  return {
    ops,
    calls: ops.reduce((n, [, c]) => n + c, 0),
    errors: stats.errors,
    searches: {
      total: searches.length,
      enriched: enriched.length,
      withHits,
      rate: enriched.length > 0 ? withHits / enriched.length : null,
    },
    fetched: { afterSearch: after.size, handles: fetchedAll.size, gets },
    writes: {
      total: stats.writes,
      byKind: [...byKind].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)),
    },
    tokens: { ...t, total: t.tool + t.digest + t.recall },
    duration: median !== null && p95 !== null ? { n: durations.length, median, p95 } : null,
    dropped: stats.dropped,
    refused: stats.refused,
  }
}

/** "340 ms", "2.4 s", "1 m 5 s". */
export function formatMs(n: number): string {
  if (n < 1000) return `${Math.round(n)} ms`
  if (n < 60_000) return `${(Math.round(n / 100) / 10).toString()} s`
  const s = Math.round(n / 1000)
  return `${Math.floor(s / 60)} m ${s % 60} s`
}
