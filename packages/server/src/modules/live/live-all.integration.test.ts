// `GET /api/v1/live` through the assembled app (design embedding-providers.md section 21): the live sessions of
// every project the caller may read them in, in the same shape as `GET /projects/:slug/live`.
import type { LiveAllResponse, LiveResponse } from '@spoor/shared'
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
import { requestLog } from '../../db/schema.js'

const db = () => testDb()
const ALL = '/api/v1/live'

async function seed() {
  const clock = { now: Date.now() }
  const { app } = testApp({ live: { now: () => clock.now } })
  await createSharedProject(db())
  const acme = await createProject(db(), { slug: 'acme', name: 'Acme' })
  const beta = await createProject(db(), { slug: 'beta', name: 'Beta' })
  const gamma = await createProject(db(), { slug: 'gamma', name: 'Gamma' })
  const quiet = await createProject(db(), { slug: 'quiet', name: 'Quiet' })
  const off = await createProject(db(), { slug: 'off', name: 'Off', settings: { live: { enabled: false } } })
  const ann = await createUser(db(), { name: 'Ann' })
  const bob = await createUser(db(), { name: 'Bob' })
  const outsider = await createUser(db())
  const admin = await createAdmin(db())
  await addMember(db(), acme.id, ann.id, 'viewer')
  await addMember(db(), beta.id, ann.id, 'admin')
  await addMember(db(), quiet.id, ann.id, 'editor')
  await addMember(db(), off.id, ann.id, 'editor')
  await addMember(db(), acme.id, bob.id, 'editor')
  const tokens = {
    acme: await createToken(db(), { projectId: acme.id, userId: ann.id, name: 'ann acme' }),
    acmeBob: await createToken(db(), { projectId: acme.id, userId: bob.id, name: 'bob acme' }),
    beta: await createToken(db(), { projectId: beta.id, userId: ann.id, name: 'ann beta' }),
    gamma: await createToken(db(), { projectId: gamma.id, kind: 'service', name: 'ci' }),
    quiet: await createToken(db(), { projectId: quiet.id, userId: ann.id, name: 'ann quiet' }),
  }
  const login = (u: { email: string }) => loginAs(app, u.email, DEFAULT_PASSWORD)
  return { app, clock, acme, beta, gamma, quiet, off, ann, bob, outsider, admin, tokens, login }
}

let s: Awaited<ReturnType<typeof seed>>
beforeEach(async () => {
  s = await seed()
})

async function send(
  slug: string,
  token: { secret: string },
  event: string,
  over: Record<string, unknown> = {},
) {
  const body = JSON.stringify({
    v: 1,
    session_id: 's1',
    event,
    ts: s.clock.now,
    client: 'claude-code',
    detail: true,
    ...over,
  })
  const res = await s.app.request(`${TEST_ORIGIN}/p/${slug}/api/live`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token.secret}`,
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(body)),
    },
    body,
  })
  expect(res.status, `${slug} ${event}`).toBe(204)
}

async function readAll(user: { email: string }, query = ''): Promise<LiveAllResponse> {
  const res = await (await s.login(user)).get(`${ALL}${query}`)
  expect(res.status).toBe(200)
  expect(res.headers.get('cache-control')).toBe('no-store')
  return json<LiveAllResponse>(res)
}

const slugs = (r: LiveAllResponse) => r.projects.map((p) => p.slug)
const keys = (live: LiveResponse) => live.sessions.map((x) => `${x.title}:${x.status}`)

/** acme: two working sessions; beta: one working, one ended; gamma: one of a service token; quiet: only ended. */
async function report() {
  await send('acme', s.tokens.acme, 'prompt', { session_id: 'a1', title: 'acme ann' })
  await send('acme', s.tokens.acmeBob, 'prompt', { session_id: 'a2', title: 'acme bob' })
  await send('beta', s.tokens.beta, 'prompt', { session_id: 'b1', title: 'beta live' })
  await send('beta', s.tokens.beta, 'prompt', { session_id: 'b2', title: 'beta done' })
  await send('beta', s.tokens.beta, 'session_end', { session_id: 'b2', ts: s.clock.now + 1 })
  await send('gamma', s.tokens.gamma, 'prompt', { session_id: 'g1', title: 'gamma ci' })
  await send('quiet', s.tokens.quiet, 'session_start', { session_id: 'q1', title: 'quiet done' })
  await send('quiet', s.tokens.quiet, 'session_end', { session_id: 'q1', ts: s.clock.now + 1 })
}

describe('GET /api/v1/live', () => {
  it('lists the projects with live sessions the member may read, each in the per-project shape', async () => {
    await report()
    const r = await readAll(s.ann)
    // gamma: not a member; quiet: only a finished session; off: live sessions switched off; never `_shared`
    expect(slugs(r)).toEqual(['acme', 'beta'])
    expect(r.projects.map((p) => p.name)).toEqual(['Acme', 'Beta'])
    const beta = r.projects[1]?.live as LiveResponse
    expect(beta).toMatchObject({ enabled: true, live_count: 1, working_count: 1 })
    expect(keys(beta)).toEqual(['beta live:working', 'beta done:ended'])
    // exactly what the project's own Live page reads
    for (const p of r.projects) {
      const own = await json<LiveResponse>(
        await (await s.login(s.ann)).get(`/api/v1/projects/${p.slug}/live`),
      )
      expect({ ...p.live, now: '' }).toEqual({ ...own, now: '' })
    }
  })

  it('shows another member only their projects, and an outsider nothing', async () => {
    await report()
    expect(slugs(await readAll(s.bob))).toEqual(['acme'])
    expect(await readAll(s.outsider)).toEqual({ projects: [] })
  })

  it('shows an instance admin every project with live sessions, members or not', async () => {
    await report()
    const r = await readAll(s.admin)
    expect(slugs(r)).toEqual(['acme', 'beta', 'gamma'])
    expect(keys(r.projects[2]?.live as LiveResponse)).toEqual(['gamma ci:working'])
  })

  it('?all=1 adds the readable projects without a live session', async () => {
    await report()
    const r = await readAll(s.ann, '?all=1')
    expect(slugs(r)).toEqual(['acme', 'beta', 'off', 'quiet'])
    const bySlug = Object.fromEntries(r.projects.map((p) => [p.slug, p.live]))
    expect(bySlug.off).toMatchObject({ enabled: false, live_count: 0, sessions: [] })
    expect(bySlug.quiet).toMatchObject({ enabled: true, live_count: 0 })
    expect(keys(bySlug.quiet as LiveResponse)).toEqual(['quiet done:ended'])
    expect(slugs(await readAll(s.admin, '?all=1'))).toEqual(['acme', 'beta', 'gamma', 'off', 'quiet'])
  })

  it('keeps each project to its own finished sessions and MCP cards', async () => {
    // beta: five finished sessions, all kept (no live one there); acme: one live session
    for (let i = 1; i <= 5; i++) {
      await send('beta', s.tokens.beta, 'prompt', { session_id: `e${i}`, title: `beta e${i}` })
      await send('beta', s.tokens.beta, 'session_end', { session_id: `e${i}`, ts: s.clock.now + i })
    }
    await send('acme', s.tokens.acme, 'prompt', { session_id: 'a1', title: 'acme ann' })
    // an MCP client without hooks in gamma (service token, no hook session there)
    await db().insert(requestLog).values({
      projectId: s.gamma.id,
      kind: 'read',
      surface: 'mcp',
      operation: 'spoor_search',
      actorUserId: null,
      actorLabel: 'x',
      tokenId: s.tokens.gamma.id,
      tokenName: 'ci',
      clientName: 'cursor',
      outcome: 'ok',
      durationMs: 3,
    })
    const r = await readAll(s.admin, '?all=1')
    const bySlug = Object.fromEntries(r.projects.map((p) => [p.slug, p.live]))
    expect(bySlug.acme?.sessions.map((x) => x.status)).toEqual(['working'])
    expect(bySlug.beta?.sessions).toHaveLength(5)
    expect(bySlug.beta?.live_count).toBe(0)
    expect(bySlug.gamma?.sessions.map((x) => `${x.kind}:${x.client}`)).toEqual(['mcp:cursor'])
    expect(bySlug.gamma?.live_count).toBe(1)
    // without all=1 beta has nothing live and is left out; gamma's MCP card counts as live
    expect(slugs(await readAll(s.admin))).toEqual(['acme', 'gamma'])
  })

  it('needs a session', async () => {
    expect((await s.app.request(`${TEST_ORIGIN}${ALL}`)).status).toBe(401)
  })
})
