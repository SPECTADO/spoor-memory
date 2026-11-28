// Live agent sessions through the assembled app (api.md 4.1 and 7.4): the reporter's events over the bearer
// endpoint, what the Live page reads, retention, and the answers of an endpoint that must never be in the way.
import {
  type DashboardResponse,
  LIVE_AGENTS_MAX,
  LIVE_OWNER_MAX,
  LIVE_QUIET_S,
  LIVE_TIMEOUT_S,
  type LiveResponse,
} from '@spoor/shared'
import { and, eq, sql } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import { testDb, testPool } from '../../../test/db.js'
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
import { liveSessions, requestLog } from '../../db/schema.js'
import { DUMP_ARGS } from '../backup/index.js'
import { runPurgeEphemeral } from '../jobs/index.js'
import type { JobContext } from '../jobs/types.js'

const db = () => testDb()
const LIVE = '/api/v1/projects/acme/live'

async function seed(opts: Parameters<typeof testApp>[0] = {}) {
  // the service clock: the tests move it, and event times are given relative to it
  const clock = { now: Date.now() }
  const { app, modules } = testApp({ ...opts, live: { now: () => clock.now, ...opts.live } })
  await createSharedProject(db())
  const acme = await createProject(db(), { slug: 'acme' })
  const other = await createProject(db(), { slug: 'other' })
  const ann = await createUser(db(), { name: 'Ann' })
  const bob = await createUser(db(), { name: 'Bob' })
  const viewer = await createUser(db())
  const outsider = await createUser(db())
  const admin = await createAdmin(db())
  await addMember(db(), acme.id, ann.id, 'admin')
  await addMember(db(), acme.id, bob.id, 'editor')
  await addMember(db(), acme.id, viewer.id, 'viewer')
  const tokenA = await createToken(db(), { projectId: acme.id, userId: ann.id, name: 'ann laptop' })
  const tokenB = await createToken(db(), { projectId: acme.id, userId: bob.id, name: 'bob laptop' })
  const readOnly = await createToken(db(), { projectId: acme.id, userId: viewer.id, role: 'viewer' })
  const service = await createToken(db(), { projectId: acme.id, kind: 'service', name: 'ci' })
  const login = (u: { email: string }) => loginAs(app, u.email, DEFAULT_PASSWORD)
  return {
    app,
    modules,
    clock,
    acme,
    other,
    ann,
    bob,
    viewer,
    outsider,
    admin,
    tokenA,
    tokenB,
    readOnly,
    service,
    login,
  }
}

let s: Awaited<ReturnType<typeof seed>>
beforeEach(async () => {
  s = await seed()
})

type Ev = Record<string, unknown>
/** An event `at` ms after the clock (negative: before it). */
const ev = (event: string, at = 0, over: Ev = {}): Ev => ({
  v: 1,
  session_id: 's1',
  event,
  ts: s.clock.now + at,
  client: 'claude-code',
  detail: true,
  ...over,
})

function post(body: unknown, token: { secret: string } = s.tokenA, raw?: string) {
  const text = raw ?? JSON.stringify(body)
  return s.app.request(`${TEST_ORIGIN}/p/acme/api/live`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token.secret}`,
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(text)),
    },
    body: text,
  })
}

/** Post events in order; each must be accepted. */
async function send(events: Ev[], token?: { secret: string }) {
  for (const e of events) {
    const r = await post(e, token)
    expect(r.status, JSON.stringify(e)).toBe(204)
  }
}

async function rows(key?: string) {
  const all = await db().select().from(liveSessions).orderBy(liveSessions.startedAt, liveSessions.sessionKey)
  return key === undefined ? all : all.filter((r) => r.sessionKey === key)
}
const row = async (key = 's1') => {
  const [r] = await rows(key)
  if (!r) throw new Error(`no live session ${key}`)
  return r
}

async function read(user: { email: string } = s.viewer) {
  const res = await (await s.login(user)).get(LIVE)
  expect(res.status).toBe(200)
  expect(res.headers.get('cache-control')).toBe('no-store')
  return json<LiveResponse>(res)
}

/** Move a session's last event into the past. */
const age = (key: string, seconds: number, col: 'last_seen_at' | 'ended_at' = 'last_seen_at') =>
  db().execute(
    sql`UPDATE live_sessions SET ${sql.raw(col)} = now() - make_interval(secs => ${seconds}::int)
        WHERE session_key = ${key}`,
  )

describe('reporting', () => {
  it('one row per session: who, what it does now, and the counters', async () => {
    const start = await post(ev('session_start', -9000, { detail: false, model: 'claude-opus-4-8' }))
    expect(start.status).toBe(204)
    expect(await start.text()).toBe('')
    expect(await row()).toMatchObject({
      projectId: s.acme.id,
      owner: `u:${s.ann.id}`,
      userId: s.ann.id,
      tokenId: s.tokenA.id,
      tokenName: 'ann laptop',
      client: 'claude-code',
      model: 'claude-opus-4-8',
      effort: null,
      state: 'idle',
      detail: false,
      turns: 0,
      spoorCalls: 0,
      endedAt: null,
    })
    await send([
      ev('prompt', -8000, { prompt: 'fix the login bug', title: 'Login bug' }),
      ev('tool', -7000, { effort: 'high', tool: { name: 'Bash', target: 'Run the tests' } }),
    ])
    expect(await row()).toMatchObject({
      state: 'working',
      detail: true,
      prompt: 'fix the login bug',
      title: 'Login bug',
      model: 'claude-opus-4-8',
      effort: 'high',
      toolName: 'Bash',
      toolTarget: 'Run the tests',
    })
    await send([
      ev('tool', -6000, { tool: { name: 'mcp__spoor__spoor_search' } }),
      ev('tool', -5000, { tool: { name: 'mcp__github__search' } }),
      ev('tool', -4000, { tool: { name: 'mcp__spoor__spoor_remember' } }),
      ev('turn_end', -3000, { detail: false }),
    ])
    // a later event without a model, effort or title never clears the stored one
    const r = await row()
    expect(r).toMatchObject({
      state: 'idle',
      detail: true,
      toolName: null,
      toolTarget: null,
      prompt: 'fix the login bug',
      model: 'claude-opus-4-8',
      effort: 'high',
      title: 'Login bug',
      turns: 1,
      spoorCalls: 2,
    })
    // a turn that only went on because a Stop hook asked is not a second turn
    await send([
      ev('prompt', -2000, { prompt: 'and the logout' }),
      ev('turn_end', -1000),
      ev('turn_end', -500, { continued: true }),
    ])
    expect(await row()).toMatchObject({ turns: 2, prompt: 'and the logout', state: 'idle' })
    expect(await rows()).toHaveLength(1)
    expect((await row()).startedAt).toEqual(r.startedAt)
  })

  it('skill uses: from Spoor or not, a repeat within 5 s is one use, ten names are remembered', async () => {
    await send([
      ev('tool', -60_000, {
        tool: { name: 'Skill', target: 'spoor:deploy' },
        skills: [{ name: 'spoor:deploy', by: 'model' }],
      }),
      // the same skill seen again right away (typed, then expanded) is the same use
      ev('prompt', -58_000, { skills: [{ name: 'spoor:deploy', by: 'user' }] }),
      ev('tool', -50_000, { tool: { name: 'Skill' }, skills: [{ name: 'spoor:deploy', by: 'model' }] }),
      ev('tool', -49_000, {
        tool: { name: 'Skill' },
        skills: [{ name: 'mattpocock-skills:grilling', by: 'model' }],
      }),
      ev('tool', -48_000, { tool: { name: 'Skill' }, skills: [{ name: 'mcp__spoor__review', by: 'model' }] }),
      // spoor_get of two skill handles: two uses, and one Spoor call
      ev('tool', -47_000, {
        tool: { name: 'mcp__spoor__spoor_get' },
        skills: [
          { name: 'spoor:K5', by: 'model' },
          { name: 'spoor:S:K2', by: 'model' },
        ],
      }),
    ])
    expect(await row()).toMatchObject({
      skillsSpoor: 5,
      skillsOther: 1,
      spoorCalls: 1,
      skillNames: [
        'spoor:deploy',
        'mattpocock-skills:grilling',
        'mcp__spoor__review',
        'spoor:K5',
        'spoor:S:K2',
      ],
      lastSkill: 'spoor:S:K2',
    })
    await send(
      Array.from({ length: 8 }, (_, i) =>
        ev('tool', -40_000 + i * 6000, {
          tool: { name: 'Skill' },
          skills: [{ name: `other-${i}`, by: 'model' }],
        }),
      ),
    )
    const r = await row()
    expect(r.skillsOther).toBe(9)
    expect(r.skillNames).toHaveLength(10)
    expect(r.skillNames.at(-1)).toBe('other-4')
  })

  it('a token cannot touch the session of another owner, and a service token owns its own', async () => {
    await send([ev('prompt', -5000, { prompt: 'ann works' })])
    await send([ev('session_end', -4000), ev('prompt', -3000, { prompt: 'bob was here' })], s.tokenB)
    await send([ev('tool', -2000, { tool: { name: 'Bash' } })], s.service)
    const all = await rows('s1')
    expect(all.map((r) => [r.owner, r.prompt, r.endedAt === null, r.userId])).toEqual([
      [`u:${s.ann.id}`, 'ann works', true, s.ann.id],
      [`u:${s.bob.id}`, 'bob was here', true, s.bob.id],
      [`t:${s.service.id}`, null, true, null],
    ])
    // a read-only token reports too
    await send([ev('prompt', -1000, { session_id: 'v1' })], s.readOnly)
    expect(await rows('v1')).toHaveLength(1)
  })

  it('events that arrive out of order change counters only', async () => {
    await send([
      ev('prompt', -9000, { prompt: 'first' }),
      ev('turn_end', -5000),
      // sent before the turn ended, delivered after it
      ev('tool', -6000, { tool: { name: 'mcp__spoor__spoor_search' } }),
      ev('prompt', -7000, { prompt: 'older prompt' }),
    ])
    expect(await row()).toMatchObject({
      state: 'idle',
      toolName: null,
      prompt: 'first',
      spoorCalls: 1,
      turns: 1,
    })
    // a clock that runs ahead is capped at the server's, so it cannot block later events
    await send([ev('tool', 3600_000, { tool: { name: 'Bash' } })])
    expect((await row()).stateTs).toBe(s.clock.now)
    s.clock.now += 10
    await send([ev('turn_end')])
    expect((await row()).state).toBe('idle')
  })

  it('an ended session is reopened only by a later session start or prompt', async () => {
    await send([ev('prompt', -9000, { prompt: 'p' }), ev('tool', -8000, { tool: { name: 'Bash' } })])
    const started = (await row()).startedAt
    // an end that is older than what the row shows is ignored
    await send([ev('session_end', -8500)])
    expect((await row()).endedAt).toBeNull()
    await send([ev('session_end', -7000)])
    expect(await row()).toMatchObject({
      state: 'idle',
      toolName: null,
      agents: {},
      endedTs: s.clock.now - 7000,
    })
    const ended = (await row()).endedAt
    expect(ended).not.toBeNull()
    // late or other events: counters only, the row stays ended
    await send([
      ev('tool', -6000, { tool: { name: 'mcp__spoor__spoor_get' } }),
      ev('turn_end', -5000),
      ev('tool', -4000, { agent: { id: 'a1', type: 'Explore' }, tool: { name: 'Read' } }),
      ev('prompt', -7500, { prompt: 'sent before the end' }),
      ev('session_start', -7001),
    ])
    expect(await row()).toMatchObject({
      endedAt: ended,
      state: 'idle',
      toolName: null,
      prompt: 'p',
      agents: {},
      spoorCalls: 1,
      turns: 1,
    })
    // a resumed session: the same row, its counters and its start
    await send([ev('session_start', -3000, { detail: false })])
    expect(await row()).toMatchObject({
      endedAt: null,
      endedTs: null,
      spoorCalls: 1,
      turns: 1,
      startedAt: started,
    })
    await send([ev('session_end', -2000), ev('prompt', -1000, { prompt: 'again' })])
    expect(await row()).toMatchObject({ endedAt: null, state: 'working', prompt: 'again' })
    // the end of a session nobody reported creates nothing
    await send([
      ev('session_end', 0, { session_id: 'unknown' }),
      ev('agent_stop', 0, { session_id: 'unknown', agent: { id: 'a' } }),
    ])
    expect(await rows('unknown')).toHaveLength(0)
  })

  it('subagent events touch only their entry and the counters', async () => {
    const agent = { id: 'a83584e0b6be9177c', type: 'general-purpose' }
    await send([
      ev('prompt', -9000, { prompt: 'main prompt' }),
      ev('tool', -8000, { tool: { name: 'Agent', target: 'general-purpose' } }),
      ev('tool', -7000, { agent, tool: { name: 'Bash', target: 'Echo sub' }, effort: 'low', model: 'x' }),
      ev('tool', -6000, { agent, tool: { name: 'mcp__spoor__spoor_search' } }),
      ev('tool', -5000, { agent: { id: 'b2' }, tool: { name: 'Read', target: 'src/a.ts' } }),
    ])
    expect(await row()).toMatchObject({
      state: 'working',
      stateTs: s.clock.now - 8000,
      prompt: 'main prompt',
      toolName: 'Agent',
      toolTarget: 'general-purpose',
      model: null,
      effort: null,
      spoorCalls: 1,
      agents: {
        [agent.id]: {
          type: 'general-purpose',
          tool: 'mcp__spoor__spoor_search',
          target: null,
          at: s.clock.now - 6000,
        },
        b2: { type: null, tool: 'Read', target: 'src/a.ts', at: s.clock.now - 5000 },
      },
    })
    await send([ev('agent_stop', -4000, { agent }), ev('turn_end', -3000)])
    const r = await row()
    // the stopped subagent leaves only the marker of its stop
    expect(r.agents[agent.id]).toEqual({ at: s.clock.now - 4000, stopped: true })
    expect(Object.keys(r.agents).sort()).toEqual([agent.id, 'b2'].sort())
    // the main session waits, a subagent still runs in the background: the session works
    const live = await read()
    expect(live.sessions[0]).toMatchObject({
      status: 'working',
      tool: null,
      agents: [{ id: 'b2', type: null, tool: 'Read', target: 'src/a.ts' }],
    })
    // an entry nobody heard from for the quiet window is ignored
    s.clock.now += (LIVE_QUIET_S + 1) * 1000
    expect((await read()).sessions[0]).toMatchObject({ status: 'idle', agents: [] })
  })

  it('a subagent entry follows the event clock: late events do not bring a stopped subagent back', async () => {
    const a1 = { id: 'a1', type: 'Explore' }
    const shown = async () => {
      const [x] = (await read()).sessions
      return [x?.status, x?.agents.map((a) => `${a.id}:${a.tool}`)]
    }
    await send([
      ev('prompt', -9000),
      ev('tool', -8000, { agent: a1, tool: { name: 'Read' } }),
      ev('agent_stop', -6000, { agent: a1 }),
      ev('turn_end', -5500),
      // the report of a tool call the subagent made before it stopped arrives last (both hooks are async)
      ev('tool', -7000, { agent: a1, tool: { name: 'Grep' } }),
      ev('tool', -6000, { agent: a1, tool: { name: 'Glob' } }),
    ])
    expect((await row()).agents).toEqual({ a1: { at: s.clock.now - 6000, stopped: true } })
    expect(await shown()).toEqual(['idle', []])
    // the late calls are still counted
    await send([ev('tool', -7000, { agent: a1, tool: { name: 'mcp__spoor__spoor_search' } })])
    expect(await row()).toMatchObject({ spoorCalls: 1, state: 'idle' })

    // a subagent that goes on after its stop (it was sent a message) is back, and an older event of it changes
    // neither its entry nor its stop
    await send([
      ev('tool', -3000, { agent: a1, tool: { name: 'Edit' } }),
      ev('tool', -4000, { agent: a1, tool: { name: 'Bash' } }),
      ev('agent_stop', -3500, { agent: a1 }),
    ])
    expect((await row()).agents).toEqual({
      a1: { type: 'Explore', tool: 'Edit', target: null, at: s.clock.now - 3000 },
    })
    expect(await shown()).toEqual(['working', ['a1:Edit']])
    // the stop of a subagent nobody heard of is remembered too, and the markers stay within the cap
    await send(
      Array.from({ length: LIVE_AGENTS_MAX + 2 }, (_, i) =>
        ev('agent_stop', -2000 + i, { agent: { id: `gone${i}` } }),
      ),
    )
    const ids = Object.keys((await row()).agents)
    expect(ids).toHaveLength(LIVE_AGENTS_MAX)
    expect(ids).not.toContain('a1')
    expect(await shown()).toEqual(['idle', []])
  })

  it('a session that waits for the user is idle until its next prompt or tool call', async () => {
    await send([
      ev('prompt', -9000),
      ev('tool', -8000, { tool: { name: 'Bash', target: 'Deploy' } }),
      ev('waiting', -7000),
    ])
    expect(await row()).toMatchObject({
      state: 'idle',
      stateTs: s.clock.now - 7000,
      toolName: null,
      turns: 0,
    })
    expect((await read()).sessions[0]).toMatchObject({ status: 'idle', tool: null })
    // the report of the tool call that asked for permission may arrive after the notification
    await send([ev('tool', -7500, { tool: { name: 'Bash', target: 'Deploy' } })])
    expect(await row()).toMatchObject({ state: 'idle', toolName: null })
    await send([ev('tool', -6000, { tool: { name: 'Read' } })])
    expect(await row()).toMatchObject({ state: 'working', toolName: 'Read' })
    // a new session may be first heard of this way
    await send([ev('waiting', -5000, { session_id: 's2' })])
    expect(await row('s2')).toMatchObject({ state: 'idle', stateTs: s.clock.now - 5000 })
  })

  it(`keeps at most ${LIVE_AGENTS_MAX} subagent entries, dropping the oldest`, async () => {
    await send(
      Array.from({ length: LIVE_AGENTS_MAX + 3 }, (_, i) =>
        ev('tool', -30_000 + i * 100, { agent: { id: `a${i}` }, tool: { name: 'Read' } }),
      ),
    )
    const ids = Object.keys((await row()).agents)
    expect(ids).toHaveLength(LIVE_AGENTS_MAX)
    expect(ids).not.toContain('a0')
    expect(ids).not.toContain('a2')
    expect(ids).toContain('a3')
    // a session first heard of through a subagent waits for its main state
    expect(await row()).toMatchObject({ state: 'idle', stateTs: 0, toolName: null })
  })
})

describe('the endpoint is never in the way', () => {
  it('answers 400 for anything but one well-formed event, and stores every line cleaned', async () => {
    for (const bad of [
      { ...ev('tool'), extra: 1 },
      { ...ev('tool'), tool: { name: 'Bash', input: { command: 'x' } } },
      { ...ev('boom') },
      { ...ev('tool'), session_id: '../x' },
      { ...ev('tool'), prompt: 'x'.repeat(161) },
      { ...ev('tool'), skills: Array.from({ length: 6 }, (_, i) => ({ name: `s${i}`, by: 'user' })) },
      [ev('tool')],
    ]) {
      const r = await post(bad)
      expect(r.status, JSON.stringify(bad)).toBe(400)
      expect((await json(r)).error).toBe('invalid_input')
    }
    expect((await post(null, s.tokenA, '{not json')).status).toBe(400)
    await send([ev('prompt', 0, { prompt: '  fix‮ it\u0007 ', title: 'a\tb' })])
    expect(await row()).toMatchObject({ prompt: 'fix it', title: 'ab' })
  })

  it('half a surrogate pair is stored as U+FFFD, also in the fields kept as JSON', async () => {
    // JSON carries a lone surrogate as an escape, which Postgres refuses in jsonb
    const half = '\ud83d'
    await send([
      ev('prompt', -3000, { prompt: `a${half}b`, skills: [{ name: `skill${half}`, by: 'user' }] }),
      ev('tool', -2000, {
        agent: { id: 'a1', type: `x${half}` },
        tool: { name: `T${half}`, target: `\ude00 t` },
      }),
      // a whole pair stays
      ev('tool', -1000, { tool: { name: 'Bash', target: 'ok \ud83d\ude00' } }),
    ])
    expect(await row()).toMatchObject({
      prompt: 'a\ufffdb',
      skillNames: ['skill\ufffd'],
      toolTarget: 'ok \ud83d\ude00',
      agents: { a1: { type: 'x\ufffd', tool: 'T\ufffd', target: '\ufffd t' } },
    })
  })

  it('answers 413 above 4 KB, 401 without a valid token, and 404 for a path an older server lacks', async () => {
    const big = await post(
      { ...ev('tool'), prompt: 'x' },
      s.tokenA,
      JSON.stringify({ ...ev('tool'), pad: 'x'.repeat(5000) }),
    )
    expect(big.status).toBe(413)
    expect((await post(ev('tool'), { secret: `spr_${'A'.repeat(43)}` })).status).toBe(401)
    // what the CLI reporter gets from a server without live sessions: any unknown bearer path
    const unknown = await s.app.request(`${TEST_ORIGIN}/p/acme/api/live-nope`, {
      method: 'POST',
      headers: { authorization: `Bearer ${s.tokenA.secret}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(unknown.status).toBe(404)
    expect(await rows()).toHaveLength(0)
  })

  it('a project that switched live sessions off answers 403 live_disabled and stores nothing', async () => {
    await send([ev('prompt', -1000)])
    const c = await s.login(s.ann)
    const patched = await c.patch('/api/v1/projects/acme', { settings: { live: { enabled: false } } })
    expect(patched.status).toBe(200)
    // switching it off deleted what was reported
    expect(await rows()).toHaveLength(0)
    const r = await post(ev('prompt'))
    expect(r.status).toBe(403)
    expect((await json(r)).error).toBe('live_disabled')
    expect(await rows()).toHaveLength(0)
    expect(await read()).toMatchObject({ enabled: false, live_count: 0, working_count: 0, sessions: [] })
    const dash = await json<DashboardResponse>(await c.get('/api/v1/projects/acme/dashboard'))
    // no number is better than a 0 next to agents that run unreported
    expect('live_sessions' in dash || 'live_working' in dash).toBe(false)
    // the end of a session that is not stored is refused the same way
    expect((await post(ev('session_end'))).status).toBe(403)
    // and the digest tells the CLI, so its reporter pauses
    const ctx = () =>
      s.app.request(`${TEST_ORIGIN}/p/acme/api/context`, {
        headers: { authorization: `Bearer ${s.tokenA.secret}` },
      })
    expect((await ctx()).headers.get('spoor-live')).toBe('off')
    await c.patch('/api/v1/projects/acme', { settings: { live: { enabled: true } } })
    expect((await ctx()).headers.get('spoor-live')).toBe('on')
    expect((await post(ev('prompt'))).status).toBe(204)
  })

  it('an event in flight while live sessions are switched off leaves no row behind', async () => {
    await send([ev('prompt', -1000)])
    // the settings change as projects/service.ts makes it, stopped just before its commit
    const admin = await testPool().connect()
    let committed = false
    try {
      await admin.query('BEGIN')
      await admin.query('SELECT 1 FROM projects WHERE id = $1 FOR UPDATE', [s.acme.id])
      await admin.query(
        `UPDATE projects SET settings = settings || '{"live":{"enabled":false}}' WHERE id = $1`,
        [s.acme.id],
      )
      await admin.query('DELETE FROM live_sessions WHERE project_id = $1', [s.acme.id])
      let answered = false
      const events = Promise.all([
        post(ev('prompt', 0, { session_id: 'in-flight' })),
        post(ev('tool', 0, { tool: { name: 'Read' } })),
      ]).finally(() => {
        answered = true
      })
      // the events wait for the settings change instead of writing next to it
      await new Promise((r) => setTimeout(r, 300))
      expect(answered).toBe(false)
      await admin.query('COMMIT')
      committed = true
      const answers = await events
      expect(answers.map((r) => r.status)).toEqual([403, 403])
      expect((await json(answers[0] as Response)).error).toBe('live_disabled')
    } finally {
      if (!committed) await admin.query('ROLLBACK')
      admin.release()
    }
    expect(await rows()).toHaveLength(0)
  })

  it('answers 429 above the event budget of a token, per token', async () => {
    s = await seedAgain({ live: { ratePerMinute: 3 } })
    const statuses: number[] = []
    for (let i = 0; i < 5; i++) statuses.push((await post(ev('tool', i, { tool: { name: 'Bash' } }))).status)
    expect(statuses).toEqual([204, 204, 204, 429, 429])
    const refused = await post(ev('tool'))
    expect((await json(refused)).error).toBe('rate_limited')
    expect((await post(ev('tool'), s.tokenB)).status).toBe(204)
    // the next minute starts a new budget
    s.clock.now += 60_000
    expect((await post(ev('tool'))).status).toBe(204)
  })

  it(`ignores a new session of an owner who already has ${LIVE_OWNER_MAX} live ones`, async () => {
    await db()
      .insert(liveSessions)
      .values(
        Array.from({ length: LIVE_OWNER_MAX }, (_, i) => ({
          projectId: s.acme.id,
          owner: `u:${s.ann.id}`,
          sessionKey: `k${i}`,
          userId: s.ann.id,
        })),
      )
    expect((await post(ev('prompt', 0, { session_id: 'one-more' }))).status).toBe(204)
    expect(await rows('one-more')).toHaveLength(0)
    // her running sessions still report, and nobody else is affected
    await send([ev('prompt', 0, { session_id: 'k3', prompt: 'still here' })])
    expect((await row('k3')).prompt).toBe('still here')
    await send([ev('prompt', 0, { session_id: 'bob-1' })], s.tokenB)
    expect(await rows('bob-1')).toHaveLength(1)
    // a lost or ended session frees a place
    await age('k0', LIVE_TIMEOUT_S + 5)
    await send([ev('prompt', 0, { session_id: 'one-more' })])
    expect(await rows('one-more')).toHaveLength(1)
  })

  it('is not written to the request log', async () => {
    await send([ev('prompt'), ev('tool', 1, { tool: { name: 'Bash' } })])
    await s.app.request(`${TEST_ORIGIN}/p/acme/api/context`, {
      headers: { authorization: `Bearer ${s.tokenA.secret}` },
    })
    const logged = await db().select({ operation: requestLog.operation }).from(requestLog)
    expect(logged).toEqual([{ operation: 'GET /context' }])
  })
})

/** A second app on the same database with other options (the seed of `beforeEach` already wrote the rows). */
async function seedAgain(opts: Parameters<typeof testApp>[0]) {
  const clock = { now: Date.now() }
  const { app, modules } = testApp({ ...opts, live: { now: () => clock.now, ...opts?.live } })
  return {
    ...s,
    app,
    modules,
    clock,
    login: (u: { email: string }) => loginAs(app, u.email, DEFAULT_PASSWORD),
  }
}

describe('reading', () => {
  it('every member reads the sessions; others get 404, and _shared has none', async () => {
    await send([ev('prompt', -1000, { prompt: 'p', model: 'claude-opus-4-8', effort: 'high' })])
    for (const u of [s.viewer, s.bob, s.ann, s.admin]) {
      const live = await read(u)
      expect(live).toMatchObject({
        enabled: true,
        timeout_s: LIVE_TIMEOUT_S,
        live_count: 1,
        working_count: 1,
      })
      expect(live.sessions).toHaveLength(1)
    }
    expect((await (await s.login(s.outsider)).get(LIVE)).status).toBe(404)
    expect((await (await s.login(s.admin)).get('/api/v1/projects/_shared/live')).status).toBe(403)
    expect((await s.app.request(`${TEST_ORIGIN}${LIVE}`)).status).toBe(401)
    // another project sees nothing of it
    await addMember(db(), s.other.id, s.viewer.id, 'viewer')
    const other = await json<LiveResponse>(await (await s.login(s.viewer)).get('/api/v1/projects/other/live'))
    expect(other.sessions).toEqual([])
  })

  it('a session as the page shows it', async () => {
    await send([
      ev('session_start', -9000, { detail: false, model: 'claude-opus-4-8' }),
      ev('prompt', -8000, {
        prompt: 'fix it',
        title: 'Fixing',
        skills: [{ name: 'spoor:deploy', by: 'user' }],
      }),
      ev('tool', -7000, { effort: 'xhigh', tool: { name: 'Read', target: 'src/a.ts' } }),
    ])
    const live = await read()
    expect(live.now).toBe(new Date(s.clock.now).toISOString())
    const r = await row()
    expect(live.sessions).toEqual([
      {
        id: r.id,
        kind: 'hooks',
        status: 'working',
        user: { id: s.ann.id, name: 'Ann' },
        token_name: 'ann laptop',
        client: 'claude-code',
        model: 'claude-opus-4-8',
        effort: 'xhigh',
        title: 'Fixing',
        prompt: 'fix it',
        detail: true,
        tool: { name: 'Read', target: 'src/a.ts' },
        agents: [],
        turns: 0,
        spoor_calls: 0,
        skills_spoor: 1,
        skills_other: 0,
        skill_names: ['spoor:deploy'],
        started_at: r.startedAt.toISOString(),
        last_seen_at: r.lastSeenAt.toISOString(),
        ended_at: null,
      },
    ])
    const dash = await json<DashboardResponse>(
      await (await s.login(s.viewer)).get('/api/v1/projects/acme/dashboard'),
    )
    expect([dash.live_sessions, dash.live_working]).toEqual([1, 1])
  })

  it('status: working, quiet after three minutes, idle, lost after the timeout, ended; in that order', async () => {
    const start = (id: string, events: Ev[] = []) =>
      send([ev('prompt', -5000, { session_id: id }), ...events.map((e) => ({ ...e, session_id: id }))])
    await start('working')
    await start('quiet')
    await start('idle', [ev('turn_end', -4000)])
    await start('idle-old', [ev('turn_end', -4000)])
    await start('lost')
    await start('ended', [ev('session_end', -4000)])
    await start('ended-old', [ev('session_end', -4000)])
    await age('quiet', LIVE_QUIET_S + 5)
    await age('idle-old', 600)
    await age('lost', LIVE_TIMEOUT_S + 5)
    await age('ended-old', 900, 'ended_at')
    const live = await read()
    const key = new Map((await rows()).map((r) => [r.id, r.sessionKey]))
    expect(live.sessions.map((x) => [key.get(x.id), x.status])).toEqual([
      // live ones by their start, newest first, whatever their status
      ['idle-old', 'idle'],
      ['idle', 'idle'],
      ['quiet', 'quiet'],
      ['working', 'working'],
      // finished ones, newest first; with four live sessions only one is shown
      ['ended', 'ended'],
    ])
    expect(live).toMatchObject({ live_count: 4, working_count: 1 })
    const dash = await json<DashboardResponse>(
      await (await s.login(s.bob)).get('/api/v1/projects/acme/dashboard'),
    )
    expect([dash.live_sessions, dash.live_working]).toEqual([4, 1])
    // a lost session that reports again is live again, with its counters
    await send([ev('tool', 0, { session_id: 'lost', tool: { name: 'mcp__spoor__spoor_search' } })])
    const again = (await read()).sessions.find((x) => key.get(x.id) === 'lost')
    expect(again).toMatchObject({ status: 'working', spoor_calls: 1 })
  })

  it('live sessions keep their place from one read to the next, whichever reported last', async () => {
    for (const id of ['first', 'second', 'third']) await send([ev('prompt', -9000, { session_id: id })])
    const order = async () => {
      const key = new Map((await rows()).map((r) => [r.id, r.sessionKey]))
      return (await read()).sessions.map((x) => key.get(x.id))
    }
    expect(await order()).toEqual(['third', 'second', 'first'])
    // each poll of the page finds another session's event the newest, and another status
    await send([ev('tool', -3000, { session_id: 'first', tool: { name: 'Bash' } })])
    expect(await order()).toEqual(['third', 'second', 'first'])
    await send([ev('turn_end', -2000, { session_id: 'third' })])
    await send([ev('tool', -1000, { session_id: 'second', tool: { name: 'Read' } })])
    expect(await order()).toEqual(['third', 'second', 'first'])
    // a finished one leaves the list of live ones and comes after them
    await send([ev('session_end', 0, { session_id: 'second' })])
    expect(await order()).toEqual(['third', 'first', 'second'])
  })

  it('shows every live session, and finished ones while the total stays within five (always one)', async () => {
    for (let i = 0; i < 4; i++) {
      await send([
        ev('prompt', -9000, { session_id: `e${i}` }),
        ev('session_end', -8000 + i, { session_id: `e${i}` }),
      ])
      await age(`e${i}`, 100 - i * 10, 'ended_at')
    }
    await send([ev('prompt', -5000, { session_id: 'lost' })])
    await age('lost', LIVE_TIMEOUT_S + 60)
    const keys = async () => {
      const key = new Map((await rows()).map((r) => [r.id, r.sessionKey]))
      return (await read()).sessions.map((x) => `${key.get(x.id)}:${x.status}`)
    }
    // nothing runs: the five newest finished ones, a lost one among them by its last event
    expect(await keys()).toEqual(['e3:ended', 'e2:ended', 'e1:ended', 'e0:ended', 'lost:lost'])
    await send([ev('prompt', 0, { session_id: 'l1' }), ev('prompt', 0, { session_id: 'l2' })])
    // live sessions first (the newest start first), then as many finished ones as fit into five
    expect(await keys()).toEqual(['l2:working', 'l1:working', 'e3:ended', 'e2:ended', 'e1:ended'])
    for (let i = 3; i <= 7; i++) await send([ev('prompt', 0, { session_id: `l${i}` })])
    const many = await keys()
    expect(many).toHaveLength(8)
    expect(many.filter((k) => k.endsWith(':working'))).toHaveLength(7)
    expect(many.at(-1)).toBe('e3:ended')
  })
})

describe('sessions of MCP clients without hooks', () => {
  const mcpCall = (
    token: { id: string; name: string; userId: string | null },
    over: Partial<typeof requestLog.$inferInsert> = {},
  ) =>
    db()
      .insert(requestLog)
      .values({
        projectId: s.acme.id,
        kind: 'read',
        surface: 'mcp',
        operation: 'spoor_search',
        actorUserId: token.userId,
        actorLabel: 'x',
        tokenId: token.id,
        tokenName: token.name,
        clientName: 'cursor',
        outcome: 'ok',
        durationMs: 3,
        ...over,
      })

  it('are derived from the request log: calls, Spoor skill reads, the last operation', async () => {
    await mcpCall(s.tokenB, { at: sql`now() - interval '10 minutes'` as never })
    await mcpCall(s.tokenB, {
      operation: 'spoor_get',
      handles: ['K5', 'm2'],
      at: sql`now() - interval '9 minutes'` as never,
    })
    await mcpCall(s.tokenB, { operation: 'resources/read', at: sql`now() - interval '8 minutes'` as never })
    await mcpCall(s.tokenB, {
      operation: 'spoor_get',
      handles: ['m2'],
      at: sql`now() - interval '7 minutes'` as never,
    })
    await mcpCall(s.tokenB, { kind: 'write', operation: 'spoor_remember' })
    // another client of the same token is its own card; CLI calls and old calls are not sessions
    await mcpCall(s.tokenB, { clientName: 'codex', at: sql`now() - interval '20 minutes'` as never })
    await mcpCall(s.tokenB, { surface: 'cli', operation: 'GET /context', clientName: 'spoor-cli' })
    await mcpCall(s.service, { clientName: 'old', at: sql`now() - interval '2 hours'` as never })
    const live = await read()
    // in the order of their ids, which holds from one read to the next
    expect(live.sessions).toMatchObject([
      { id: `mcp:${s.tokenB.id}:codex`, kind: 'mcp', status: 'idle', client: 'codex', spoor_calls: 1 },
      {
        id: `mcp:${s.tokenB.id}:cursor`,
        kind: 'mcp',
        status: 'working',
        user: { id: s.bob.id, name: 'Bob' },
        token_name: 'bob laptop',
        client: 'cursor',
        model: null,
        effort: null,
        prompt: null,
        detail: false,
        tool: { name: 'spoor_remember', target: null },
        spoor_calls: 5,
        skills_spoor: 2,
        skills_other: 0,
        ended_at: null,
      },
    ])
    expect(live).toMatchObject({ live_count: 2, working_count: 1 })
    // nothing was stored for them
    expect(await rows()).toHaveLength(0)
  })

  it('are hidden for a token that reports through hooks', async () => {
    await mcpCall(s.tokenA, { clientName: 'claude-code' })
    await mcpCall(s.tokenB)
    await send([ev('prompt', -1000)])
    const live = await read()
    expect(live.sessions.map((x) => [x.kind, x.token_name])).toEqual([
      ['hooks', 'ann laptop'],
      ['mcp', 'bob laptop'],
    ])
    // also right after the hook session ended: its MCP calls are not a second session
    await send([ev('session_end')])
    expect((await read()).sessions.map((x) => [x.kind, x.status])).toEqual([
      ['mcp', 'working'],
      ['hooks', 'ended'],
    ])
  })
})

describe('retention', () => {
  const ended = async (id: string, secondsAgo: number) => {
    await send([ev('prompt', -9000, { session_id: id }), ev('session_end', -8000, { session_id: id })])
    await age(id, secondsAgo, 'ended_at')
  }
  const kept = async () => (await rows()).map((r) => r.sessionKey).sort()

  it('a new session prunes: live rows stay, finished ones up to five in all, at least one', async () => {
    for (let i = 0; i < 6; i++) await ended(`e${i}`, 600 - i * 60)
    // every new session's first event pruned on the way: six ended and no live one leave five
    expect(await kept()).toEqual(['e1', 'e2', 'e3', 'e4', 'e5'])
    await send([ev('prompt', 0, { session_id: 'l1' }), ev('prompt', 0, { session_id: 'l2' })])
    // the prune runs before nothing else changes: the row just inserted counts as live
    expect(await kept()).toEqual(['e3', 'e4', 'e5', 'l1', 'l2'])
    for (let i = 3; i <= 6; i++) await send([ev('prompt', 0, { session_id: `l${i}` })])
    expect(await kept()).toEqual(['e5', 'l1', 'l2', 'l3', 'l4', 'l5', 'l6'])
    // an event of a known session does not prune
    await ended('l6', 1)
    expect(await kept()).toEqual(['e5', 'l1', 'l2', 'l3', 'l4', 'l5', 'l6'])
    expect(await s.modules.live.service.prune(s.acme.id)).toBe(1)
    expect(await kept()).toEqual(['l1', 'l2', 'l3', 'l4', 'l5', 'l6'])
  })

  it('a session reopened while the prune waits for it is kept', async () => {
    await ended('old', 600)
    for (let i = 0; i < 5; i++) await send([ev('prompt', 0, { session_id: `l${i}` })])
    await ended('newer', 60)
    // 'old' is outside the kept rank; its session resumes, and the event's update is not committed yet
    const reopening = await testPool().connect()
    let done = false
    try {
      await reopening.query('BEGIN')
      await reopening.query(
        `UPDATE live_sessions SET ended_at = NULL, ended_ts = NULL, last_seen_at = now() WHERE session_key = 'old'`,
      )
      const pruned = s.modules.live.service.prune(s.acme.id)
      await new Promise((r) => setTimeout(r, 300))
      await reopening.query('COMMIT')
      done = true
      expect(await pruned).toBe(0)
    } finally {
      if (!done) await reopening.query('ROLLBACK')
      reopening.release()
    }
    expect(await kept()).toContain('old')
    expect(await row('old')).toMatchObject({ endedAt: null })
  })

  it('every row of a project that has live sessions off is deleted', async () => {
    await send([ev('prompt', 0, { session_id: 'l1' })])
    await ended('e1', 60)
    // a row that outlived the switch (written past the service, as no event can do it)
    await db().execute(
      sql`UPDATE projects SET settings = settings || '{"live":{"enabled":false}}'::jsonb WHERE id = ${s.acme.id}`,
    )
    expect(await s.modules.live.service.prune(s.other.id)).toBe(0)
    expect(await kept()).toEqual(['e1', 'l1'])
    expect(await s.modules.live.service.prune(s.acme.id)).toBe(2)
    expect(await kept()).toEqual([])
  })

  it('a lost session stays a day, so it can come back with its counters', async () => {
    await send([
      ev('tool', -5000, { session_id: 'lost-new', tool: { name: 'mcp__spoor__spoor_search' } }),
      ev('prompt', -5000, { session_id: 'lost-old' }),
    ])
    for (let i = 0; i < 6; i++) await send([ev('prompt', 0, { session_id: `l${i}` })])
    await age('lost-new', 23 * 3600)
    await age('lost-old', 25 * 3600)
    await s.modules.live.service.prune(s.acme.id)
    expect(await kept()).toEqual(['l0', 'l1', 'l2', 'l3', 'l4', 'l5', 'lost-new'])
    await send([ev('prompt', 0, { session_id: 'lost-new' })])
    expect(await row('lost-new')).toMatchObject({ spoorCalls: 1, state: 'working' })
  })

  it('the last finished session stays however old it is, also a lost one', async () => {
    await send([ev('prompt', -5000, { session_id: 'only-lost' })])
    await age('only-lost', 40 * 3600)
    expect(await s.modules.live.service.prune(s.acme.id)).toBe(0)
    expect((await read()).sessions.map((x) => x.status)).toEqual(['lost'])
    // six live sessions leave room for one finished one: the newest, and a younger lost one for its day
    for (let i = 0; i < 6; i++) await send([ev('prompt', 0, { session_id: `l${i}` })])
    await send([ev('prompt', -5000, { session_id: 'lost-young' })])
    await age('lost-young', 2 * 3600)
    await ended('e-new', 60)
    await s.modules.live.service.prune(s.acme.id)
    expect(await kept()).toEqual(['e-new', 'l0', 'l1', 'l2', 'l3', 'l4', 'l5', 'lost-young'])
  })

  it('the purge job prunes every project, and only what a project no longer keeps', async () => {
    for (let i = 0; i < 6; i++) await ended(`e${i}`, 600 - i * 60)
    const tokenOther = await createToken(db(), { projectId: s.other.id, userId: s.ann.id })
    await addMember(db(), s.other.id, s.ann.id, 'editor')
    const postOther = (e: Ev) =>
      s.app.request(`${TEST_ORIGIN}/p/other/api/live`, {
        method: 'POST',
        headers: { authorization: `Bearer ${tokenOther.secret}`, 'content-type': 'application/json' },
        body: JSON.stringify(e),
      })
    expect((await postOther(ev('prompt', 0, { session_id: 'o-live' }))).status).toBe(204)
    expect((await postOther(ev('prompt', 0, { session_id: 'o-lost' }))).status).toBe(204)
    for (let i = 0; i < 5; i++)
      expect((await postOther(ev('prompt', 0, { session_id: `o-live${i}` }))).status).toBe(204)
    expect((await postOther(ev('prompt', 0, { session_id: 'o-lost-new' }))).status).toBe(204)
    await age('o-lost', 30 * 3600)
    await age('o-lost-new', 2 * 3600)
    await send([ev('prompt', 0, { session_id: 'l1' })])
    const others = ['o-live', 'o-live0', 'o-live1', 'o-live2', 'o-live3', 'o-live4']
    expect(await kept()).toEqual(['e2', 'e3', 'e4', 'e5', 'l1', ...others, 'o-lost', 'o-lost-new'])
    // older finished rows that no new session pruned yet
    await db()
      .insert(liveSessions)
      .values(
        ['x0', 'x1', 'x2'].map((sessionKey) => ({
          projectId: s.acme.id,
          owner: `u:${s.bob.id}`,
          sessionKey,
          endedAt: sql`now() - interval '2 hours'`,
          endedTs: 1,
        })),
      )
    const stats = await runPurgeEphemeral({
      db: db(),
      signal: new AbortController().signal,
    } as unknown as JobContext)
    // acme: one live session leaves room for four finished ones; other: six live ones leave room for one
    // finished one, and the lost row beyond it is older than a day
    expect(stats.live_sessions).toBe(4)
    expect(await kept()).toEqual(['e2', 'e3', 'e4', 'e5', 'l1', ...others, 'o-lost-new'])
  })

  it('rows go with their project, and are never part of a backup', async () => {
    await send([ev('prompt')])
    await db().execute(sql`DELETE FROM tokens WHERE project_id = ${s.acme.id}`)
    expect(await rows()).toHaveLength(1)
    const [r] = await db()
      .select({ n: sql<number>`count(*)::int` })
      .from(liveSessions)
      .where(and(eq(liveSessions.projectId, s.acme.id)))
    expect(r?.n).toBe(1)
    expect(DUMP_ARGS).toContain('--exclude-table-data=public.live_sessions')
  })
})
