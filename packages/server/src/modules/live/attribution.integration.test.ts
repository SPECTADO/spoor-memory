// Attribution of Spoor calls to live sessions (0.11): the `Spoor-Session` header of the hook's own REST calls,
// and the read-only match of reported MCP calls to their request-log rows. Nothing is written to `request_log`.
import { LIVE_SESSION_HEADER } from '@spoor/shared'
import { eq, sql } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import { testDb } from '../../../test/db.js'
import {
  addMember,
  createProject,
  createSharedProject,
  createToken,
  createUser,
} from '../../../test/factories.js'
import { TEST_ORIGIN, testApp } from '../../../test/http.js'
import { liveEvents, liveSessions, requestLog } from '../../db/schema.js'

const db = () => testDb()

async function seed() {
  const clock = { now: Date.now() }
  const { app, modules } = testApp({ live: { now: () => clock.now } })
  await createSharedProject(db())
  const acme = await createProject(db(), { slug: 'acme' })
  const other = await createProject(db(), { slug: 'other' })
  const ann = await createUser(db(), { name: 'Ann' })
  const bob = await createUser(db(), { name: 'Bob' })
  await addMember(db(), acme.id, ann.id, 'admin')
  await addMember(db(), acme.id, bob.id, 'editor')
  await addMember(db(), other.id, ann.id, 'admin')
  const tokenA = await createToken(db(), { projectId: acme.id, userId: ann.id, name: 'ann laptop' })
  const tokenB = await createToken(db(), { projectId: acme.id, userId: bob.id, name: 'bob laptop' })
  const tokenO = await createToken(db(), { projectId: other.id, userId: ann.id, name: 'ann other' })
  return { app, modules, clock, acme, other, tokenA, tokenB, tokenO }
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

async function post(body: Ev, token: { secret: string } = s.tokenA, slug = 'acme') {
  const text = JSON.stringify(body)
  return s.app.request(`${TEST_ORIGIN}/p/${slug}/api/live`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token.secret}`,
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(text)),
    },
    body: text,
  })
}
async function send(events: Ev[], token?: { secret: string }) {
  for (const e of events) expect((await post(e, token)).status, JSON.stringify(e)).toBe(204)
}

const get = (path: string, token: { secret: string }, headers: Record<string, string> = {}, slug = 'acme') =>
  s.app.request(`${TEST_ORIGIN}/p/${slug}/api${path}`, {
    headers: { authorization: `Bearer ${token.secret}`, ...headers },
  })

const session = async (key = 's1', project = s.acme.id) => {
  const rows = await db().select().from(liveSessions)
  const r = rows.find((x) => x.sessionKey === key && x.projectId === project)
  if (!r) throw new Error(`no live session ${key}`)
  return r
}
const events = async (key = 's1') =>
  db()
    .select()
    .from(liveEvents)
    .where(eq(liveEvents.sessionId, (await session(key)).id))
    .orderBy(liveEvents.id)
const injects = async () => (await events()).filter((e) => e.kind === 'inject')
const logRows = () => db().select().from(requestLog).orderBy(requestLog.id)

/** A request-log row of an MCP call, `at` ms after the clock. */
async function logCall(
  at: number,
  operation: string,
  over: Partial<typeof requestLog.$inferInsert> & { token?: { id: string } } = {},
) {
  const { token, ...rest } = over
  const [r] = await db()
    .insert(requestLog)
    .values({
      at: new Date(s.clock.now + at),
      projectId: s.acme.id,
      kind: 'read',
      surface: 'mcp',
      operation,
      actorLabel: 'Ann',
      tokenId: (token ?? s.tokenA).id,
      handles: ['m1', 'm2', 'm3'],
      outcome: 'ok',
      durationMs: 12,
      ...rest,
    })
    .returning()
  return r as typeof requestLog.$inferSelect
}
const spoorEvent = (at: number, op: string, over: Ev = {}) =>
  ev('tool_end', at, {
    tool: { name: `mcp__spoor__spoor_${op}` },
    spoor: { op, outcome: 'ok', duration_ms: 30, size: 100 },
    ...over,
  })

describe('the Spoor-Session header', () => {
  const H = (id: string) => ({ [LIVE_SESSION_HEADER]: id })

  it('adds an inject event for the digest and counts the tokens by source', async () => {
    await send([ev('session_start', -1000)])
    const before = (await logRows()).length
    const r = await get('/context', s.tokenA, H('s1'))
    expect(r.status).toBe(200)
    const text = await r.text()
    const [i] = await injects()
    expect(i).toMatchObject({ kind: 'inject', name: 'digest', agentId: null })
    expect(i?.data).toMatchObject({ via: 'digest', tokens: Math.ceil(text.length / 4) })
    expect(typeof i?.data.items).toBe('number')
    const stats = (await session()).stats
    expect(stats.tokens_injected).toEqual({ digest: Math.ceil(text.length / 4) })
    // a second digest adds to it
    await get('/context', s.tokenA, H('s1'))
    expect((await session()).stats.tokens_injected?.digest).toBe(2 * Math.ceil(text.length / 4))
    expect((await session()).eventsN).toBe(3)
    // the context call is logged as ever, with nothing of the session in the row
    const rows = (await logRows()).slice(before)
    expect(rows.map((x) => x.operation)).toEqual(['GET /context', 'GET /context'])
    expect(JSON.stringify(rows)).not.toContain('s1"')
    expect(JSON.stringify(rows)).not.toContain(LIVE_SESSION_HEADER)
  })

  it('a digest fetched before the session row exists is attributed when its first event arrives', async () => {
    expect((await get('/context', s.tokenA, H('s1'))).status).toBe(200)
    expect(await db().select().from(liveSessions)).toHaveLength(0)
    await send([ev('session_start', -500)])
    const [i] = await injects()
    expect(i).toMatchObject({ kind: 'inject', name: 'digest' })
    expect((await session()).stats.tokens_injected?.digest).toBe(i?.data.tokens)
    // it is applied once only
    await send([ev('prompt', 0)])
    expect(await injects()).toHaveLength(1)
  })

  it('a kept inject is bound to its owner and project, expires, and is never kept for an ended session', async () => {
    // another owner and another project's session of the same id take nothing
    await get('/context', s.tokenB, H('s1'))
    await send([ev('session_start', -500)])
    expect(await injects()).toHaveLength(0)
    // expired: older than a minute when the row appears
    await get('/context', s.tokenA, H('s2'))
    s.clock.now += 61_000
    await send([ev('session_start', 0, { session_id: 's2' })])
    expect((await events('s2')).filter((e) => e.kind === 'inject')).toHaveLength(0)
    // an ended session is not a candidate: nothing is kept
    await send([ev('session_end', 1)])
    await get('/context', s.tokenA, H('s1'))
    await send([ev('session_start', 2)])
    expect(await injects()).toHaveLength(0)
  })

  it('an empty recall injected nothing and adds no event', async () => {
    await send([ev('session_start', -1000)])
    const r = await get('/recall?query=nothing%20matches%20this%20prompt%20at%20all', s.tokenA, H('s1'))
    expect(r.status).toBe(200)
    expect(await injects()).toHaveLength(0)
  })

  it('is ignored unless a live session of the same owner and project exists', async () => {
    await send([ev('session_start', -1000)])
    const none = async () => {
      expect(await injects()).toHaveLength(0)
      expect((await session()).stats.tokens_injected).toBeUndefined()
    }
    // no session of that id
    expect((await get('/context', s.tokenA, H('nope'))).status).toBe(200)
    // not an id the live pattern accepts
    expect((await get('/context', s.tokenA, H('bad id!'))).status).toBe(200)
    // another owner's token, same id
    expect((await get('/context', s.tokenB, H('s1'))).status).toBe(200)
    // the same user's token of another project
    expect((await get('/context', s.tokenO, H('s1'), 'other')).status).toBe(200)
    await none()
    // an ended session takes nothing
    await send([ev('session_end', -500)])
    expect((await get('/context', s.tokenA, H('s1'))).status).toBe(200)
    await none()
    expect(await db().select().from(liveSessions)).toHaveLength(1)
  })

  it('does nothing while live.enabled is off, and the call still answers', async () => {
    await send([ev('session_start', -1000)])
    await db().execute(
      sql`UPDATE projects SET settings = settings || '{"live":{"enabled":false}}'::jsonb WHERE id = ${s.acme.id}`,
    )
    expect((await get('/context', s.tokenA, H('s1'))).status).toBe(200)
    expect(await injects()).toHaveLength(0)
    // a Spoor event is refused and writes nothing either
    expect((await post(spoorEvent(-100, 'search'))).status).toBe(403)
    expect((await events()).map((e) => e.kind)).toEqual(['session_start'])
  })

  it('does not widen what the token may read: the header names no project and grants nothing', async () => {
    await send([ev('session_start', -1000)])
    // bob's token with ann's session id reads bob's digest only and writes nothing into ann's session
    expect((await get('/context', s.tokenB, H('s1'))).status).toBe(200)
    expect(await injects()).toHaveLength(0)
    // without a token the header does not help
    const r = await s.app.request(`${TEST_ORIGIN}/p/acme/api/context`, { headers: H('s1') })
    expect(r.status).toBe(401)
  })
})

describe('matching a reported Spoor call to the request log (read-only)', () => {
  const handles = Array.from({ length: 12 }, (_, i) => `m${i + 1}`)

  it('a unique candidate is matched: hits, at most 10 handles and the outcome, in the event and the stats', async () => {
    await send([ev('session_start', -3000)])
    const logged = await logCall(-200, 'spoor_search', { handles, outcome: 'ok' })
    const before = await logRows()
    await send([spoorEvent(0, 'search')])
    const [e] = (await events()).filter((x) => x.kind === 'spoor')
    expect(e?.matchedRequestId).toBe(logged.id)
    expect(e?.data).toMatchObject({ hits: 12, handles: handles.slice(0, 10), outcome: 'ok', size: 100 })
    expect((await session()).stats).toMatchObject({ ops: { search: 1 }, hits: 12 })
    expect(await logRows()).toEqual(before)
  })

  it('counts the handles of a get as handles_used, not as hits', async () => {
    await send([ev('session_start', -3000)])
    await logCall(-200, 'spoor_get', { handles: ['m1', 'm2'] })
    await send([spoorEvent(0, 'get')])
    const stats = (await session()).stats
    expect(stats.handles_used).toBe(2)
    expect(stats.hits).toBeUndefined()
  })

  it('an ambiguous match stays unenriched: two candidate rows', async () => {
    await send([ev('session_start', -3000)])
    await logCall(-300, 'spoor_search')
    await logCall(-100, 'spoor_search')
    const before = await logRows()
    await send([spoorEvent(0, 'search')])
    const [e] = (await events()).filter((x) => x.kind === 'spoor')
    expect(e?.matchedRequestId).toBeNull()
    expect(e?.data).toEqual({ size: 100 })
    expect((await session()).stats.hits).toBeUndefined()
    expect(await logRows()).toEqual(before)
  })

  it('another token, another operation, a row out of the 5 s window or of another surface is no candidate', async () => {
    await send([ev('session_start', -3000)])
    await logCall(-100, 'spoor_search', { token: s.tokenB })
    await logCall(-100, 'spoor_get')
    await logCall(-6000, 'spoor_search')
    await logCall(5500, 'spoor_search')
    await logCall(-100, 'spoor_search', { surface: 'cli' })
    await send([spoorEvent(0, 'search')])
    const [e] = (await events()).filter((x) => x.kind === 'spoor')
    expect(e?.matchedRequestId).toBeNull()
    // the one real candidate makes it unique
    const row = await logCall(-100, 'spoor_search')
    await send([ev('turn_end', 100)])
    const [again] = (await events()).filter((x) => x.kind === 'spoor')
    expect(again?.matchedRequestId).toBe(row.id)
  })

  it('a row is claimed by one event: the second call finds nothing left', async () => {
    await send([ev('session_start', -3000)])
    const row = await logCall(-100, 'spoor_search')
    await send([spoorEvent(-50, 'search'), spoorEvent(0, 'search')])
    const matched = (await events()).filter((x) => x.kind === 'spoor').map((x) => x.matchedRequestId)
    expect(matched).toEqual([row.id, null])
    expect((await session()).stats.hits).toBe(3)
  })

  it('a late log row is found when the session next reports, or when its events are enriched', async () => {
    await send([ev('session_start', -3000), spoorEvent(-100, 'search'), spoorEvent(-90, 'get')])
    expect((await events()).filter((x) => x.matchedRequestId !== null)).toHaveLength(0)
    const search = await logCall(-110, 'spoor_search')
    const get = await logCall(-95, 'spoor_get')
    // the end of a turn tries again
    await send([ev('turn_end', 0)])
    const byName = Object.fromEntries(
      (await events()).filter((x) => x.kind === 'spoor').map((x) => [x.name, x]),
    )
    expect(byName.search?.matchedRequestId).toBe(search.id)
    expect(byName.get?.matchedRequestId).toBe(get.id)
    // enrichSession is what a read of the session's events calls; a match is made once only
    expect(await s.modules.live.service.enrichSession((await session()).id)).toBe(0)
    const stats = (await session()).stats
    expect(stats).toMatchObject({ hits: 3, handles_used: 3 })
  })

  it('enrichSession matches a row written after the last report', async () => {
    await send([ev('session_start', -3000), spoorEvent(-100, 'search')])
    const row = await logCall(-100, 'spoor_search')
    expect(await s.modules.live.service.enrichSession((await session()).id)).toBe(1)
    expect((await events()).find((x) => x.kind === 'spoor')?.matchedRequestId).toBe(row.id)
  })

  it('is unique from the row side too: an event whose sibling could own the row stays unenriched', async () => {
    await send([ev('session_start', -3000)])
    // call B (3 s) is reported before call A (0), neither log row is written yet
    await send([spoorEvent(3000, 'search'), spoorEvent(0, 'search')])
    // then only A's row appears, in reach of both: B must not take it, nor A (it could be either's)
    const rowA = await logCall(-100, 'spoor_search', { handles: ['m1'] })
    expect(await s.modules.live.service.enrichSession((await session()).id)).toBe(0)
    let found = (await events()).filter((x) => x.kind === 'spoor')
    expect(found.map((x) => x.matchedRequestId)).toEqual([null, null])
    // B's own row arrives: both rows are in reach of both calls, still no guess
    await logCall(2900, 'spoor_search', { handles: ['m1', 'm2'] })
    expect(await s.modules.live.service.enrichSession((await session()).id)).toBe(0)
    found = (await events()).filter((x) => x.kind === 'spoor')
    expect(found.map((x) => x.matchedRequestId)).toEqual([null, null])
    expect(rowA.id).toBeGreaterThan(0)
  })

  it('a report and enrichSession of one session at once never deadlock', async () => {
    await send([ev('session_start', -3000)])
    for (let i = 0; i < 25; i++) {
      // a reported call whose log row is written afterwards: both paths have a match to make
      s.clock.now += 10_000
      await send([spoorEvent(0, 'search')])
      await logCall(-100, 'spoor_search')
      const sid = (await session()).id
      const results = await Promise.allSettled([
        post(ev('turn_end', 1)),
        s.modules.live.service.enrichSession(sid),
        post(ev('tool', 2, { tool: { name: 'Read' } })),
        s.modules.live.service.enrichSession(sid),
      ])
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled'])
      for (const r of [results[0], results[2]]) {
        if (r?.status === 'fulfilled') expect((r.value as Response).status).toBe(204)
      }
    }
    expect((await events()).filter((x) => x.kind === 'spoor' && x.matchedRequestId === null)).toHaveLength(0)
  })

  it('stops retrying an event older than the retry window', async () => {
    await send([ev('session_start', -90_000), spoorEvent(-60_000, 'search')])
    await logCall(-60_000, 'spoor_search')
    expect(await s.modules.live.service.enrichSession((await session()).id)).toBe(0)
  })

  it('writes nothing into request_log: events, matches and injects leave every row as it was', async () => {
    await send([ev('session_start', -3000)])
    await logCall(-100, 'spoor_search')
    const before = JSON.stringify(await logRows())
    await send([spoorEvent(0, 'search'), ev('turn_end', 100)])
    expect(JSON.stringify(await logRows())).toBe(before)
    expect(
      (
        await db().execute<{ c: string }>(sql`SELECT column_name AS c FROM information_schema.columns
      WHERE table_name = 'request_log' AND column_name ILIKE '%session%'`)
      ).rows,
    ).toEqual([])
  })
})

describe('spawn links displaced by an exact link', () => {
  const A1 = { id: 'agent-1', type: 'Explore' }
  const A2 = { id: 'agent-2', type: 'Explore' }
  it('the result of a spawn names another child than the one guessed unique: the guess is cleared', async () => {
    await send([
      ev('tool', -5000, {
        tool: { name: 'Agent', target: 'Explore' },
        tool_use_id: 'toolu_a',
        prompt_id: 'p1',
      }),
      ev('agent_start', -4000, { agent: A1, prompt_id: 'p1' }),
      ev('agent_start', -3000, { agent: A2, prompt_id: 'p1' }),
    ])
    let list = (await events()).filter((e) => e.kind === 'agent_start')
    expect(list.map((e) => [e.agentId, e.data.link ?? null])).toEqual([
      ['agent-1', 'unique'],
      ['agent-2', null],
    ])
    await send([
      ev('tool_end', -2000, {
        tool: { name: 'Agent' },
        tool_use_id: 'toolu_a',
        spawned_agent_id: A2.id,
        agent: { id: A2.id },
        outcome: 'ok',
      }),
    ])
    list = (await events()).filter((e) => e.kind === 'agent_start')
    expect(list.map((e) => [e.agentId, e.data.link ?? null, e.toolUseId])).toEqual([
      ['agent-1', null, null],
      ['agent-2', 'exact', 'toolu_a'],
    ])
    const agents = (await session()).agents
    expect(agents[A1.id]?.linked).toBeUndefined()
    expect(agents[A1.id]?.parent).toBeUndefined()
    expect(agents[A2.id]).toMatchObject({ linked: 'exact', parent: null })
  })
})
