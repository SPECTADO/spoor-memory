import { beforeEach, describe, expect, it } from 'vitest'
import { at, detail, ev, NOW, resetIds, sample } from '../test/liveFixtures'
import {
  buildTimeline,
  deriveStats,
  foldEvents,
  formatMs,
  MAIN_LANE,
  mergeEvents,
  modelLabel,
  spoorClassOf,
} from './liveTimeline'

const now = Date.parse(NOW)
beforeEach(resetIds)

describe('mergeEvents', () => {
  it('sorts by time and re-places a late event by its ts, not its arrival', () => {
    const a = ev({ kind: 'tool', ts: at(10), name: 'Read' })
    const b = ev({ kind: 'tool', ts: at(20), name: 'Bash' })
    const late = ev({ kind: 'tool', ts: at(15), name: 'Grep' })
    const merged = mergeEvents([a, b], [late])
    expect(merged.map((e) => e.name)).toEqual(['Read', 'Grep', 'Bash'])
    expect(late.id).toBeGreaterThan(b.id)
  })
  it('replaces a held event of the same id and keeps the same array when nothing changed', () => {
    const a = ev({ kind: 'spoor', ts: at(1), name: 'search' })
    const held = [a]
    expect(mergeEvents(held, [])).toBe(held)
    expect(mergeEvents(held, [a])).toBe(held)
    const enriched = { ...a, data: { hits: 3 } }
    const next = mergeEvents(held, [enriched])
    expect(next).toHaveLength(1)
    expect(next[0]?.data.hits).toBe(3)
  })
  it('folds pages into the state', () => {
    const first = foldEvents(undefined, {
      enabled: true,
      now: NOW,
      session: null,
      timeline: true,
      events: [ev({ kind: 'prompt' })],
      next_after: 1,
      truncated: false,
    })
    const second = foldEvents(first, {
      enabled: true,
      now: NOW,
      session: null,
      timeline: true,
      events: [ev({ kind: 'prompt', ts: at(2) })],
      next_after: 2,
      truncated: false,
    })
    expect(second.events).toHaveLength(2)
    expect(second.next_after).toBe(2)
  })
})

describe('spoorClassOf and modelLabel', () => {
  it('names reads and calls everything else a write', () => {
    expect(spoorClassOf('search')).toBe('search')
    expect(spoorClassOf('context')).toBe('context')
    expect(spoorClassOf('decide')).toBe('write')
    expect(spoorClassOf('relate')).toBe('write')
  })
  it('degrades like the cards', () => {
    expect(modelLabel('haiku', 'requested', 'opus')).toEqual({ text: 'haiku', approx: false, reported: true })
    expect(modelLabel(null, 'inherited', 'opus')).toEqual({ text: 'opus', approx: true, reported: true })
    expect(modelLabel(null, null, 'opus')).toEqual({
      text: 'model not reported',
      approx: false,
      reported: false,
    })
    expect(modelLabel(null, 'inherited', null).reported).toBe(false)
  })
})

describe('buildTimeline', () => {
  it('makes a lane per agent, main first, and marks an unlinked one as origin unknown', () => {
    const { session, events } = sample()
    const m = buildTimeline(session, events, now)
    expect(m.lanes.map((l) => l.key)).toEqual([MAIN_LANE, 'a1', 'a2'])
    expect(m.lanes[1]).toMatchObject({ type: 'Explore', model: 'haiku', originUnknown: false, depth: 1 })
    expect(m.lanes[2]).toMatchObject({ type: 'Plan', originUnknown: true })
  })
  it('connects only an exact or unique link, from the Agent call tick', () => {
    const { session, events } = sample()
    const m = buildTimeline(session, events, now)
    expect(m.connectors).toHaveLength(1)
    expect(m.connectors[0]).toMatchObject({
      fromKey: MAIN_LANE,
      toKey: 'a1',
      how: 'exact',
      fromT: Date.parse(at(10)),
      toT: Date.parse(at(11)),
    })
  })
  it('draws a bar for a known duration and a tick for a background launch', () => {
    const { session, events } = sample()
    const main = buildTimeline(session, events, now).lanes[0]
    const agent = main?.tools.find((t) => t.target === 'Explore')
    expect(agent).toMatchObject({ kind: 'bar', durationMs: 20_000 })
    expect(agent?.end).toBe(Date.parse(at(10)) + 20_000)
    const launch = main?.tools.find((t) => t.target === 'Plan')
    expect(launch).toMatchObject({ kind: 'tick', background: true, durationMs: null })
  })
  it('draws a running Agent call as an open bar up to now, and a plain tool as a tick', () => {
    const events = [
      ev({ kind: 'tool', ts: at(100), name: 'Agent', target: 'Explore', tool_use_id: 'x' }),
      ev({ kind: 'tool', ts: at(101), name: 'Bash' }),
    ]
    const m = buildTimeline(detail(), events, now)
    const [open, bash] = m.lanes[0]?.tools ?? []
    expect(open).toMatchObject({ kind: 'bar', running: true, end: now })
    expect(bash).toMatchObject({ kind: 'tick', running: false })
    const ended = buildTimeline(detail({ status: 'ended', ended_at: at(300) }), events, now)
    expect(ended.lanes[0]?.tools[0]?.kind).toBe('tick')
  })
  it('turns prompts into numbered boundaries and waiting into a span to the next event', () => {
    const { session, events } = sample()
    const m = buildTimeline(session, events, now)
    expect(m.turns.map((t) => t.n)).toEqual([1, 2])
    expect(m.lanes[0]?.waits).toEqual([{ start: Date.parse(at(40)), end: Date.parse(at(60)) }])
  })
  it('puts Spoor markers on the calling agent lane, one class per operation', () => {
    const { session, events } = sample()
    const m = buildTimeline(session, events, now)
    expect(m.lanes[0]?.spoor.map((s) => s.cls)).toEqual(['inject', 'search', 'get'])
    const sub = m.lanes[1]?.spoor[0]
    expect(sub).toMatchObject({ cls: 'write', op: 'remember', outcome: 'error', enriched: false })
    const search = m.lanes[0]?.spoor[1]
    expect(search).toMatchObject({ hits: 2, handles: ['m1', 'm2'], enriched: true })
  })
  it('keeps Spoor tool calls out of the tool bars', () => {
    const events = [ev({ kind: 'tool', ts: at(5), name: 'mcp__spoor__spoor_search' })]
    expect(buildTimeline(detail(), events, now).lanes[0]?.tools).toHaveLength(0)
  })
  it('lays coarse lanes from the session background list without a model', () => {
    const { session, events } = sample()
    const [c] = buildTimeline(session, events, now).coarse
    expect(c).toMatchObject({ kind: 'workflow', name: 'review', status: 'running' })
    expect(c?.end).toBeGreaterThanOrEqual(Date.parse(at(50)))
  })
  it('makes a lane for an agent only the events name, and nests a linked grandchild', () => {
    const session = detail({
      agents: [
        {
          id: 'p',
          type: 'Plan',
          model: null,
          model_source: null,
          parent: null,
          linked: 'exact',
          started_at: at(1),
          stopped_at: null,
          at: at(2),
          tool: null,
          target: null,
          running: true,
        },
        {
          id: 'c',
          type: 'Explore',
          model: null,
          model_source: null,
          parent: 'p',
          linked: 'unique',
          started_at: at(3),
          stopped_at: null,
          at: at(4),
          tool: null,
          target: null,
          running: true,
        },
      ],
    })
    const events = [ev({ kind: 'tool', ts: at(5), agent_id: 'ghost', name: 'Read' })]
    const m = buildTimeline(session, events, now)
    expect(m.lanes.map((l) => [l.key, l.depth])).toEqual([
      [MAIN_LANE, 0],
      ['p', 1],
      ['c', 2],
      ['ghost', 1],
    ])
    expect(m.lanes[3]).toMatchObject({ originUnknown: true, type: 'subagent' })
  })
})

describe('deriveStats', () => {
  it('counts the hit rate over enriched searches only and says how many were enriched', () => {
    const events = [
      ev({
        kind: 'spoor',
        ts: at(1),
        name: 'search',
        data: { hits: 2, handles: ['m1', 'm2'] },
        duration_ms: 100,
      }),
      ev({ kind: 'spoor', ts: at(2), name: 'search', data: { hits: 0, handles: [] }, duration_ms: 300 }),
      ev({ kind: 'spoor', ts: at(3), name: 'search', data: {}, duration_ms: 200 }),
    ]
    const s = deriveStats(detail().stats, events)
    expect(s.searches).toEqual({ total: 3, enriched: 2, withHits: 1, rate: 0.5 })
    expect(s.duration).toEqual({ n: 3, median: 200, p95: 300 })
  })
  it('has no rate without an enriched search', () => {
    const s = deriveStats(detail().stats, [ev({ kind: 'spoor', ts: at(1), name: 'search', data: {} })])
    expect(s.searches.rate).toBeNull()
    expect(deriveStats(detail().stats, []).duration).toBeNull()
  })
  it('counts handles fetched after an earlier search, not before', () => {
    const events = [
      ev({ kind: 'spoor', ts: at(1), name: 'get', data: { hits: 1, handles: ['m9'] } }),
      ev({ kind: 'spoor', ts: at(2), name: 'search', data: { hits: 2, handles: ['m9', 'm1'] } }),
      ev({ kind: 'spoor', ts: at(3), name: 'get', data: { hits: 2, handles: ['m1', 'm5'] } }),
    ]
    expect(deriveStats(detail().stats, events).fetched).toEqual({ afterSearch: 1, handles: 3, gets: 2 })
  })
  it('uses the session counters for operations, errors, injected tokens and drops', () => {
    const s = deriveStats({ ...detail().stats, dropped: 7 }, [])
    expect(s.ops).toEqual([
      ['search', 2],
      ['get', 1],
      ['remember', 1],
    ])
    expect(s.calls).toBe(4)
    expect(s.errors).toBe(1)
    expect(s.tokens).toEqual({ tool: 400, digest: 1200, recall: 300, total: 1900 })
    expect(s.dropped).toBe(7)
  })
  it('counts successful writes by kind from the events', () => {
    const events = [
      ev({ kind: 'spoor', ts: at(1), name: 'remember', outcome: 'ok' }),
      ev({ kind: 'spoor', ts: at(2), name: 'remember', outcome: 'ok' }),
      ev({ kind: 'spoor', ts: at(3), name: 'decide', outcome: 'error' }),
    ]
    expect(deriveStats(detail().stats, events).writes.byKind).toEqual([['remember', 2]])
  })
})

describe('formatMs', () => {
  it('formats ms, seconds and minutes', () => {
    expect(formatMs(340)).toBe('340 ms')
    expect(formatMs(2400)).toBe('2.4 s')
    expect(formatMs(65_000)).toBe('1 m 5 s')
  })
})
