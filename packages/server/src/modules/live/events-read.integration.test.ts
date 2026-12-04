// `GET /api/v1/projects/:slug/live/:sessionId/events` (0.11): the detail of one live session and a page of its
// event history, read through the assembled app. The list endpoints keep their shape.
import type { LiveEventsResponse, LiveResponse } from '@spoor/shared'
import { LIVE_EVENTS_PAGE, LIVE_SPOOR_SIZE_MAX } from '@spoor/shared'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import { testDb } from '../../../test/db.js'
import {
  addMember,
  createAdmin,
  createProject,
  createSharedProject,
  createToken,
  createUser,
  DEFAULT_PASSWORD,
} from '../../../test/factories.js'
import { json, loginAs, TEST_ORIGIN, testApp } from '../../../test/http.js'
import { liveEvents, liveSessions, projects } from '../../db/schema.js'

const db = () => testDb()

async function seed() {
  const clock = { now: Date.now() }
  const { app } = testApp({ live: { now: () => clock.now } })
  await createSharedProject(db())
  const acme = await createProject(db(), { slug: 'acme' })
  const other = await createProject(db(), { slug: 'other' })
  const ann = await createUser(db(), { name: 'Ann' })
  const vic = await createUser(db(), { name: 'Vic' })
  const outsider = await createUser(db())
  const admin = await createAdmin(db())
  await addMember(db(), acme.id, ann.id, 'editor')
  await addMember(db(), acme.id, vic.id, 'viewer')
  await addMember(db(), other.id, ann.id, 'editor')
  const tokenA = await createToken(db(), { projectId: acme.id, userId: ann.id, name: 'ann laptop' })
  const tokenO = await createToken(db(), { projectId: other.id, userId: ann.id, name: 'ann other' })
  const login = (u: { email: string }) => loginAs(app, u.email, DEFAULT_PASSWORD)
  return { app, clock, acme, other, ann, vic, outsider, admin, tokenA, tokenO, login }
}

let s: Awaited<ReturnType<typeof seed>>
beforeEach(async () => {
  s = await seed()
})

type Ev = Record<string, unknown>
const ev = (event: string, at = 0, over: Ev = {}): Ev => ({
  v: 2,
  session_id: 's1',
  event,
  ts: s.clock.now + at,
  client: 'claude-code',
  detail: true,
  ...over,
})

async function send(events: Ev[], token: { secret: string } = s.tokenA, slug = 'acme') {
  for (const e of events) {
    const text = JSON.stringify(e)
    const res = await s.app.request(`${TEST_ORIGIN}/p/${slug}/api/live`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token.secret}`,
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(text)),
      },
      body: text,
    })
    expect(res.status, text).toBe(204)
  }
}

async function sessionId(projectId = s.acme.id): Promise<string> {
  const [r] = await db()
    .select({ id: liveSessions.id })
    .from(liveSessions)
    .where(eq(liveSessions.projectId, projectId))
  if (!r) throw new Error('no session')
  return r.id
}

const url = (id: string, query = '', slug = 'acme') => `/api/v1/projects/${slug}/live/${id}/events${query}`

async function read(who: { email: string }, id: string, query = '', slug = 'acme') {
  return (await s.login(who)).get(url(id, query, slug))
}

/** Add `n` plain tool rows to the stored history, ts one second apart, so pages can be asserted cheaply. */
async function bulk(id: string, n: number, over: Partial<typeof liveEvents.$inferInsert> = {}) {
  const base = s.clock.now - 10_000_000
  await db()
    .insert(liveEvents)
    .values(
      Array.from({ length: n }, (_, i) => ({
        sessionId: id,
        projectId: s.acme.id,
        ts: new Date(base + i * 1000),
        kind: 'tool' as const,
        name: `T${i}`,
        ...over,
      })),
    )
}

const A1 = { id: 'agent-1', type: 'Explore' }

describe('GET /projects/:slug/live/:sessionId/events', () => {
  it('answers the session in full, the events in id order and a cursor', async () => {
    await send([
      ev('session_start', -9000),
      ev('prompt', -8000, { prompt_id: 'p1', prompt: 'never stored' }),
      ev('tool', -7000, {
        tool: { name: 'Agent', target: 'Explore' },
        tool_use_id: 'toolu_a',
        prompt_id: 'p1',
      }),
      ev('agent_start', -6000, { agent: A1, prompt_id: 'p1' }),
      ev('tool_end', -5000, {
        tool: { name: 'Agent' },
        tool_use_id: 'toolu_a',
        spawned_agent_id: A1.id,
        agent: { id: A1.id, model: 'claude-sonnet-5-5', model_source: 'resolved' },
        duration_ms: 1200,
        outcome: 'ok',
      }),
      ev('tool_end', -4000, {
        tool: { name: 'mcp__spoor__spoor_search' },
        spoor: { op: 'search', outcome: 'ok', duration_ms: 80, size: 300 },
      }),
      ev('agent_stop', -3000, { agent: A1 }),
      ev('turn_end', -2000, {
        background_tasks: [
          { type: 'workflow', status: 'running', name: 'review' },
          { type: 'shell', status: 'running' },
        ],
      }),
      ev('turn_end', -1000, {
        background_tasks: [{ type: 'workflow', status: 'completed', name: 'review' }],
      }),
    ])
    const id = await sessionId()
    const res = await read(s.ann, id)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const r = await json<LiveEventsResponse>(res)
    expect(r.enabled).toBe(true)
    expect(r.timeline).toBe(true)
    expect(r.truncated).toBe(false)
    const ids = r.events.map((e) => e.id)
    expect(ids).toEqual([...ids].sort((a, b) => a - b))
    expect(r.next_after).toBe(ids.at(-1))
    expect(r.events.map((e) => e.kind)).toEqual([
      'session_start',
      'prompt',
      'tool',
      'agent_start',
      'tool_end',
      'spoor',
      'agent_stop',
      'turn_end',
      'turn_end',
    ])
    // an event has exactly these fields, and a prompt marker carries no text
    expect(Object.keys(r.events[0] as object).sort()).toEqual(
      [
        'agent_id',
        'data',
        'duration_ms',
        'id',
        'kind',
        'model',
        'model_source',
        'name',
        'outcome',
        'parent_agent_id',
        'target',
        'tool_use_id',
        'ts',
      ].sort(),
    )
    expect(JSON.stringify(r.events)).not.toContain('never stored')
    expect(r.events.find((e) => e.kind === 'spoor')).toMatchObject({
      name: 'search',
      duration_ms: 80,
      outcome: 'ok',
    })
    // the session: card JSON plus every subagent (stopped too), the whole counters and the coarse lanes
    const ses = r.session
    expect(ses).toMatchObject({ id, kind: 'hooks', title: null, spoor_calls: 0 })
    expect(ses?.agents).toEqual([
      expect.objectContaining({
        id: A1.id,
        type: 'Explore',
        model: 'claude-sonnet-5-5',
        model_source: 'resolved',
        linked: 'exact',
        parent: null,
        running: false,
        started_at: new Date(s.clock.now - 6000).toISOString(),
        stopped_at: new Date(s.clock.now - 3000).toISOString(),
      }),
    ])
    expect(ses?.stats).toEqual({
      ops: { search: 1 },
      errors: 0,
      writes: 0,
      tokens_injected: { tool: 300, digest: 0, recall: 0 },
      hits: 0,
      handles_used: 0,
      dropped: 0,
      refused: 0,
      events: 9,
    })
    expect(ses?.lanes).toEqual([
      {
        kind: 'workflow',
        type: 'workflow',
        name: 'review',
        status: 'completed',
        first_at: new Date(s.clock.now - 2000).toISOString(),
        last_at: new Date(s.clock.now - 1000).toISOString(),
      },
      {
        kind: 'background',
        type: 'shell',
        name: null,
        status: 'running',
        first_at: new Date(s.clock.now - 2000).toISOString(),
        last_at: new Date(s.clock.now - 2000).toISOString(),
      },
    ])
  })

  it('pages by id: at most 500 events, `truncated` while more wait, `after` continues', async () => {
    await send([ev('session_start', -1000), ev('prompt', -900, { prompt_id: 'p1' })])
    const id = await sessionId()
    await bulk(id, LIVE_EVENTS_PAGE + 100)
    const first = await json<LiveEventsResponse>(await read(s.ann, id))
    expect(first.events).toHaveLength(LIVE_EVENTS_PAGE)
    expect(first.truncated).toBe(true)
    expect(first.next_after).toBe(first.events.at(-1)?.id)
    const second = await json<LiveEventsResponse>(await read(s.ann, id, `?after=${first.next_after}`))
    expect(second.events).toHaveLength(102)
    expect(second.truncated).toBe(false)
    expect(second.next_after).toBe(second.events.at(-1)?.id)
    expect(second.events[0]?.id).toBeGreaterThan(first.next_after as number)
  })

  it('an `after` at the end answers an empty page and keeps the cursor', async () => {
    await send([ev('session_start', -1000), ev('prompt', -900, { prompt_id: 'p1' })])
    const id = await sessionId()
    const all = await json<LiveEventsResponse>(await read(s.ann, id))
    expect(all.events).toHaveLength(2)
    const again = await json<LiveEventsResponse>(await read(s.ann, id, `?after=${all.next_after}`))
    expect(again).toMatchObject({ events: [], next_after: all.next_after, truncated: false, timeline: true })
    // a late event with an older `ts` arrives with a bigger id: the page is by id, the client sorts by ts
    await send([ev('tool', -5000, { tool: { name: 'Read' }, tool_use_id: 'toolu_late' })])
    const late = await json<LiveEventsResponse>(await read(s.ann, id, `?after=${all.next_after}`))
    expect(late.events.map((e) => e.name)).toEqual(['Read'])
    expect(Date.parse(late.events[0]?.ts as string)).toBeLessThan(Date.parse(all.events[1]?.ts as string))
    // without `after` the answer carries no cursor of its own
    const empty = await json<LiveEventsResponse>(await read(s.ann, id, '?after=999999999999'))
    expect(empty).toMatchObject({ events: [], next_after: 999999999999 })
  })

  it('refuses a malformed `after` with 400', async () => {
    await send([ev('session_start', -1000)])
    const id = await sessionId()
    for (const bad of ['?after=-1', '?after=abc', '?after=1.5', '?after=', '?after=99999999999999999999']) {
      const res = await read(s.ann, id, bad)
      expect(res.status, bad).toBe(400)
      expect((await json(res)).error).toBe('invalid_input')
    }
  })

  it('every member reads it: a viewer and an instance admin; a non-member and a visitor get 404 or 401', async () => {
    await send([ev('session_start', -1000), ev('prompt', -900, { prompt_id: 'p1' })])
    const id = await sessionId()
    expect((await read(s.vic, id)).status).toBe(200)
    expect((await read(s.admin, id)).status).toBe(200)
    const out = await read(s.outsider, id)
    expect(out.status).toBe(404)
    expect((await json(out)).error).toBe('not_found')
    expect((await s.app.request(`${TEST_ORIGIN}${url(id)}`)).status).toBe(401)
  })

  it('a session of another project, an unknown id, a card id and `_shared` are 404 or 403', async () => {
    await send([ev('session_start', -1000)])
    await send([ev('session_start', -1000, { session_id: 'o1' })], s.tokenO, 'other')
    const mine = await sessionId(s.acme.id)
    const theirs = await sessionId(s.other.id)
    // ann is a member of both: the id still has to belong to the project in the path
    expect((await read(s.ann, theirs)).status).toBe(404)
    expect((await read(s.ann, theirs, '', 'other')).status).toBe(200)
    expect((await read(s.ann, mine, '', 'other')).status).toBe(404)
    for (const id of ['00000000-0000-4000-8000-000000000000', 'mcp:abc:claude', 'not-a-uuid']) {
      expect((await read(s.ann, id)).status, id).toBe(404)
    }
    expect((await read(s.ann, mine, '', '_shared')).status).toBe(403)
  })

  it('a session written by a v1 CLI is a well-formed empty timeline with `timeline: false`', async () => {
    const v1 = (event: string, at: number, over: Ev = {}) => ({ ...ev(event, at, over), v: 1 })
    await send([
      v1('session_start', -3000),
      v1('prompt', -2000, { prompt: 'x' }),
      v1('tool', -1000, { tool: { name: 'Bash', target: 'ls' } }),
    ])
    const id = await sessionId()
    const r = await json<LiveEventsResponse>(await read(s.ann, id))
    expect(r).toMatchObject({
      enabled: true,
      timeline: false,
      events: [],
      next_after: null,
      truncated: false,
    })
    expect(r.session).toMatchObject({ id, kind: 'hooks', agents: [], lanes: [] })
    expect(r.session?.stats.events).toBe(3)
    // a cursor the client already holds is kept
    expect((await json<LiveEventsResponse>(await read(s.ann, id, '?after=7'))).next_after).toBe(7)
  })

  it('answers `enabled: false` and no session while live sessions are off', async () => {
    await send([ev('session_start', -1000)])
    const id = await sessionId()
    await db()
      .update(projects)
      .set({ settings: { live: { enabled: false } } })
      .where(eq(projects.id, s.acme.id))
    const r = await json<LiveEventsResponse>(await read(s.ann, id))
    expect(r).toEqual({
      enabled: false,
      now: expect.any(String),
      session: null,
      timeline: false,
      events: [],
      next_after: null,
      truncated: false,
    })
  })

  it('a running subagent is `running`, an unlinked one has no parent and no `linked`', async () => {
    await send([
      ev('prompt', -3000, { prompt_id: 'p1' }),
      ev('agent_start', -2000, { agent: { id: 'ag-x', type: 'Plan' }, prompt_id: 'p1' }),
    ])
    const r = await json<LiveEventsResponse>(await read(s.ann, await sessionId()))
    expect(r.session?.agents).toEqual([
      expect.objectContaining({
        id: 'ag-x',
        type: 'Plan',
        parent: null,
        linked: null,
        running: true,
        model: null,
        model_source: null,
        stopped_at: null,
      }),
    ])
  })
})

describe('counters and attribution of the event history', () => {
  it('sums the injected tokens as bigint: a session past 2^31 keeps taking events', async () => {
    await send([ev('session_start', -3000)])
    const id = await sessionId()
    // as if ~215 Spoor results of the maximum size had been counted already
    await db()
      .update(liveSessions)
      .set({ stats: { tokens_injected: { tool: 2_147_000_000 }, ops: { get: 214 } } })
      .where(eq(liveSessions.id, id))
    const big = (at: number) =>
      ev('tool_end', at, {
        tool: { name: 'mcp__spoor__spoor_get' },
        spoor: { op: 'get', outcome: 'ok', size: LIVE_SPOOR_SIZE_MAX },
      })
    await send([big(-2000), big(-1000)])
    const r = await json<LiveEventsResponse>(await read(s.ann, id))
    expect(r.session?.stats.tokens_injected.tool).toBe(2_147_000_000 + 2 * LIVE_SPOOR_SIZE_MAX)
    expect(r.session?.stats.ops).toEqual({ get: 216 })
    expect(r.events.filter((e) => e.kind === 'spoor')).toHaveLength(2)
  })

  it('`errors` counts failed Spoor calls only, not a failed Agent call', async () => {
    await send([
      ev('session_start', -5000),
      ev('tool', -4000, { tool: { name: 'Agent', target: 'Explore' }, tool_use_id: 'toolu_f' }),
      ev('tool_end', -3000, {
        tool: { name: 'Agent' },
        tool_use_id: 'toolu_f',
        outcome: 'error',
        duration_ms: 9,
      }),
    ])
    const id = await sessionId()
    expect((await json<LiveEventsResponse>(await read(s.ann, id))).session?.stats.errors).toBe(0)
    await send([
      ev('tool_end', -2000, {
        tool: { name: 'mcp__spoor__spoor_search' },
        spoor: { op: 'search', outcome: 'error', duration_ms: 5 },
      }),
    ])
    expect((await json<LiveEventsResponse>(await read(s.ann, id))).session?.stats.errors).toBe(1)
  })

  it("a nested spawn's end is recorded under the sub-agent that made the call, a main spawn's under the main agent", async () => {
    const A2 = { id: 'agent-2', type: 'general-purpose' }
    await send([
      ev('prompt', -6000, { prompt_id: 'p1' }),
      ev('tool', -5000, {
        tool: { name: 'Agent', target: 'Explore' },
        tool_use_id: 'toolu_m',
        prompt_id: 'p1',
      }),
      ev('agent_start', -4900, { agent: A1, prompt_id: 'p1' }),
      ev('tool', -4000, {
        agent: A1,
        tool: { name: 'Agent', target: 'general-purpose' },
        tool_use_id: 'toolu_n',
        prompt_id: 'p1',
      }),
      ev('agent_start', -3900, { agent: A2, prompt_id: 'p1' }),
      ev('tool_end', -3000, {
        tool: { name: 'Agent' },
        tool_use_id: 'toolu_n',
        spawned_agent_id: A2.id,
        agent: { id: A2.id, model: 'claude-haiku-5-5', model_source: 'resolved', parent_id: A1.id },
        duration_ms: 900,
        outcome: 'ok',
      }),
      ev('tool_end', -2000, {
        tool: { name: 'Agent' },
        tool_use_id: 'toolu_m',
        spawned_agent_id: A1.id,
        agent: { id: A1.id, model: 'claude-sonnet-5-5', model_source: 'resolved' },
        duration_ms: 3000,
        outcome: 'ok',
      }),
    ])
    const r = await json<LiveEventsResponse>(await read(s.ann, await sessionId()))
    const end = (tu: string) => r.events.find((e) => e.kind === 'tool_end' && e.tool_use_id === tu)
    expect(end('toolu_n')?.agent_id).toBe(A1.id)
    expect(end('toolu_m')?.agent_id).toBeNull()
    // the child still gets its model and the exact link to the call inside A1
    expect(r.session?.agents.find((a) => a.id === A2.id)).toMatchObject({
      model: 'claude-haiku-5-5',
      linked: 'exact',
      parent: A1.id,
    })
  })
})

describe('the list endpoints keep their shape', () => {
  it('cards carry `type · model` of running subagents and a compact Spoor line, nothing of the detail', async () => {
    await send([
      ev('prompt', -3000, { prompt_id: 'p1' }),
      ev('agent_start', -2900, { agent: A1, prompt_id: 'p1' }),
      ev('tool', -2800, { agent: { ...A1 }, tool: { name: 'Grep', target: 'x' } }),
      ev('tool_end', -2700, {
        tool: { name: 'Agent' },
        tool_use_id: 'toolu_a',
        spawned_agent_id: A1.id,
        agent: { id: A1.id, model: 'claude-sonnet-5-5', model_source: 'resolved' },
      }),
      ev('tool_end', -2600, {
        tool: { name: 'mcp__spoor__spoor_search' },
        spoor: { op: 'search', outcome: 'ok', size: 4000 },
      }),
      // a stopped subagent
      ev('agent_start', -2500, { agent: { id: 'old', type: 'Plan' }, prompt_id: 'p1' }),
      ev('tool', -2400, { agent: { id: 'old', type: 'Plan' }, tool: { name: 'Read' } }),
      ev('agent_stop', -2300, { agent: { id: 'old', type: 'Plan' } }),
    ])
    const c = await s.login(s.ann)
    const list = await json<LiveResponse>(await c.get('/api/v1/projects/acme/live'))
    const all = await json<{ projects: { live: LiveResponse }[] }>(await c.get('/api/v1/live'))
    for (const live of [list, all.projects[0]?.live as LiveResponse]) {
      const card = live.sessions[0] as unknown as Record<string, unknown>
      expect(Object.keys(card).sort()).toEqual(
        [
          'agents',
          'client',
          'detail',
          'effort',
          'ended_at',
          'id',
          'kind',
          'last_seen_at',
          'model',
          'prompt',
          'skill_names',
          'skills_other',
          'skills_spoor',
          'spoor_calls',
          'spoor_line',
          'started_at',
          'status',
          'title',
          'token_name',
          'tool',
          'turns',
          'user',
        ].sort(),
      )
      expect(card.spoor_line).toEqual({ search: 1, get: 0, writes: 0, tokens: 4000 })
      // running subagents only, with the model; no stopped one, no parent, no lanes, no stats
      expect(card.agents).toEqual([
        {
          id: A1.id,
          type: 'Explore',
          tool: 'Grep',
          target: 'x',
          at: expect.any(String),
          model: 'claude-sonnet-5-5',
          model_source: 'resolved',
        },
      ])
      expect(card).not.toHaveProperty('stats')
      expect(card).not.toHaveProperty('lanes')
    }
  })

  it('a session without Spoor activity has `spoor_line: null`', async () => {
    await send([ev('prompt', -1000, { prompt_id: 'p1' })])
    const list = await json<LiveResponse>(await (await s.login(s.ann)).get('/api/v1/projects/acme/live'))
    expect(list.sessions[0]?.spoor_line).toBeNull()
  })
})
