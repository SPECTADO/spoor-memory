// Project links (0.11): request, approve, reject, revoke, the cap, service tokens, audit in both projects, the
// existence-oracle rule and the database guards. No read access is granted by a link in this slice.
import { eq, sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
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
import { type Client, json, loginAs, testApp } from '../../../test/http.js'
import { auditLog, projectLinks, projectLinkTokens, projects } from '../../db/schema.js'
import { pgError } from '../../lib/db.js'

const db = () => testDb()

/** The Postgres message behind a drizzle "Failed query" error (constraint names, trigger text). */
const pgFails = async (p: Promise<unknown>, re: RegExp) => {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(err, 'the statement should have failed').toBeDefined()
  expect(`${pgError(err)?.message ?? ''} ${pgError(err)?.constraint ?? ''}`).toMatch(re)
}

interface Link {
  id: string
  consumer: { slug: string }
  provider: { slug: string }
  status: string
  write_mode: string
  embedding_egress_ack: boolean
}
interface Links {
  outgoing: Link[]
  incoming: Link[]
}

async function admin(app: ReturnType<typeof testApp>['app'], email: string, project: { id: string }) {
  const u = await createUser(db(), { email })
  await addMember(db(), project.id, u.id, 'admin')
  return { user: u, c: await loginAs(app, email, DEFAULT_PASSWORD) }
}

async function setup() {
  const { app } = testApp()
  const a = await createProject(db(), { slug: 'alpha', name: 'Alpha' })
  const b = await createProject(db(), { slug: 'beta', name: 'Beta' })
  const aa = await admin(app, 'a-admin@example.com', a)
  const ba = await admin(app, 'b-admin@example.com', b)
  return { app, a, b, aa, ba }
}

const links = async (c: Client, slug: string) => json<Links>(await c.get(`/api/v1/projects/${slug}/links`))
const audits = (projectId: string) =>
  db().select().from(auditLog).where(eq(auditLog.projectId, projectId)).orderBy(auditLog.id)

describe('project links: request, approve, reject, revoke', () => {
  it('the consumer admin requests; the provider admin sees it, approves; audited in both projects', async () => {
    const { a, b, aa, ba } = await setup()
    // the consumer's admin is not a member of beta: the provider is not visible to them
    const res = await aa.c.post('/api/v1/projects/alpha/links', {
      provider: 'beta',
      embedding_egress_ack: true,
    })
    expect(res.status).toBe(202)
    expect(await json(res)).toEqual({ link: null })
    const [row] = await db().select().from(projectLinks)
    expect(row).toMatchObject({
      consumerId: a.id,
      providerId: b.id,
      status: 'pending',
      writeMode: 'none',
      embeddingEgressAck: true,
      requestedBy: aa.user.id,
    })

    const incoming = (await links(ba.c, 'beta')).incoming
    expect(incoming).toHaveLength(1)
    expect(incoming[0]).toMatchObject({ consumer: { slug: 'alpha' }, status: 'pending' })

    const ok = await ba.c.post(`/api/v1/projects/beta/links/${row?.id}/approve`)
    expect(ok.status).toBe(200)
    expect(await json<Link>(ok)).toMatchObject({ status: 'active', write_mode: 'none' })
    const after = await links(aa.c, 'alpha')
    expect(after.outgoing.map((l) => [l.provider.slug, l.status])).toEqual([['beta', 'active']])

    expect((await audits(a.id)).map((x) => x.action)).toEqual(['link.request', 'link.approve'])
    expect((await audits(b.id)).map((x) => x.action)).toEqual(['link.request', 'link.approve'])
    // the provider's copy of the request names the provider once, not the consumer twice
    const theirs = (await audits(b.id)).find((x) => x.action === 'link.request')
    expect(theirs?.summary).toMatch(/^an admin of alpha requested a link to beta( \(|$)/)
    const [stored] = await db().select().from(projectLinks)
    expect(stored?.approvedBy).toBe(ba.user.id)
  })

  it('a requester who can see the provider gets 201 with the link, and 409 for a second open request', async () => {
    const { app, a, b } = await setup()
    const both = await createUser(db(), { email: 'both@example.com' })
    await addMember(db(), a.id, both.id, 'admin')
    await addMember(db(), b.id, both.id, 'viewer')
    const c = await loginAs(app, both.email, DEFAULT_PASSWORD)
    const res = await c.post('/api/v1/projects/alpha/links', { provider: 'beta' })
    expect(res.status).toBe(201)
    expect((await json<{ link: Link }>(res)).link).toMatchObject({
      status: 'pending',
      embedding_egress_ack: false,
    })
    const again = await c.post('/api/v1/projects/alpha/links', { provider: 'beta' })
    expect(again.status).toBe(409)
    expect((await links(c, 'alpha')).outgoing).toHaveLength(1)
  })

  it('approve racing a revoke cannot reactivate the link', async () => {
    const { aa, ba } = await setup()
    await aa.c.post('/api/v1/projects/alpha/links', { provider: 'beta' })
    const [row] = await db().select().from(projectLinks)
    let approve: Promise<{ status: number }> | undefined
    await db().transaction(async (tx) => {
      // hold the link lock while the approval arrives, then revoke inside the same transaction
      await tx.execute(sql`SELECT 1 FROM project_links WHERE id = ${row?.id} FOR UPDATE`)
      approve = ba.c.post(`/api/v1/projects/beta/links/${row?.id}/approve`)
      await new Promise((r) => setTimeout(r, 300))
      await tx
        .update(projectLinks)
        .set({ status: 'revoked', revokedAt: sql`now()` })
        .where(eq(projectLinks.id, row?.id as string))
    })
    expect((await approve)?.status).toBe(409)
    const [after] = await db().select().from(projectLinks)
    expect(after?.status).toBe('revoked')
  })

  it('reject is a status change and allows a new request later', async () => {
    const { aa, ba } = await setup()
    await aa.c.post('/api/v1/projects/alpha/links', { provider: 'beta' })
    const [row] = await db().select().from(projectLinks)
    const res = await ba.c.post(`/api/v1/projects/beta/links/${row?.id}/reject`)
    expect(res.status).toBe(200)
    expect((await json<Link>(res)).status).toBe('revoked')
    expect((await ba.c.post(`/api/v1/projects/beta/links/${row?.id}/approve`)).status).toBe(409)
    expect((await aa.c.post('/api/v1/projects/alpha/links', { provider: 'beta' })).status).toBe(202)
    const all = await db().select().from(projectLinks)
    expect(all.map((l) => l.status).sort()).toEqual(['pending', 'revoked'])
  })

  it('either side revokes an active link; the row stays; a stranger gets 404', async () => {
    const { app, aa, ba } = await setup()
    await aa.c.post('/api/v1/projects/alpha/links', { provider: 'beta' })
    const [row] = await db().select().from(projectLinks)
    await ba.c.post(`/api/v1/projects/beta/links/${row?.id}/approve`)
    const stranger = await admin(app, 'x@example.com', await createProject(db(), { slug: 'gamma' }))
    expect((await stranger.c.delete(`/api/v1/projects/gamma/links/${row?.id}`)).status).toBe(404)
    expect((await stranger.c.delete(`/api/v1/projects/alpha/links/${row?.id}`)).status).toBe(404)

    expect((await aa.c.delete(`/api/v1/projects/alpha/links/${row?.id}`)).status).toBe(204)
    const [after] = await db().select().from(projectLinks)
    expect(after).toMatchObject({ id: row?.id, status: 'revoked' })
    expect(after?.revokedAt).not.toBeNull()
    expect((await aa.c.delete(`/api/v1/projects/alpha/links/${row?.id}`)).status).toBe(404)

    // the provider revokes a second, fresh link
    await aa.c.post('/api/v1/projects/alpha/links', { provider: 'beta' })
    const fresh = (await db().select().from(projectLinks).where(eq(projectLinks.status, 'pending')))[0]
    await ba.c.post(`/api/v1/projects/beta/links/${fresh?.id}/approve`)
    expect((await ba.c.delete(`/api/v1/projects/beta/links/${fresh?.id}`)).status).toBe(204)
    const actions = (await audits(after?.consumerId as string)).map((x) => x.action)
    expect(actions.filter((x) => x === 'link.revoke')).toHaveLength(2)
  })

  it('only an admin of the right side may act; an instance admin may do all; the wrong side is refused', async () => {
    const { app, a, aa, ba } = await setup()
    const editor = await createUser(db(), { email: 'ed@example.com' })
    await addMember(db(), a.id, editor.id, 'editor')
    const edC = await loginAs(app, editor.email, DEFAULT_PASSWORD)
    expect((await edC.post('/api/v1/projects/alpha/links', { provider: 'beta' })).status).toBe(403)
    expect((await edC.get('/api/v1/projects/alpha/links')).status).toBe(403)

    await aa.c.post('/api/v1/projects/alpha/links', { provider: 'beta' })
    const [row] = await db().select().from(projectLinks)
    // the consumer's admin cannot approve on the provider's behalf, nor through the consumer's slug
    expect((await aa.c.post(`/api/v1/projects/beta/links/${row?.id}/approve`)).status).toBe(404)
    expect((await aa.c.post(`/api/v1/projects/alpha/links/${row?.id}/approve`)).status).toBe(404)
    expect(
      (await aa.c.patch(`/api/v1/projects/alpha/links/${row?.id}`, { write_mode: 'propose' })).status,
    ).toBe(404)

    await createAdmin(db(), { email: 'ia@example.com' })
    const ia = await loginAs(app, 'ia@example.com', DEFAULT_PASSWORD)
    expect((await ia.post(`/api/v1/projects/beta/links/${row?.id}/approve`)).status).toBe(200)
    expect((await ia.delete(`/api/v1/projects/alpha/links/${row?.id}`)).status).toBe(204)
    void ba
  })

  it('the provider admin sets the write mode; the consumer admin cannot', async () => {
    const { aa, ba } = await setup()
    await aa.c.post('/api/v1/projects/alpha/links', { provider: 'beta' })
    const [row] = await db().select().from(projectLinks)
    await ba.c.post(`/api/v1/projects/beta/links/${row?.id}/approve`)
    const res = await ba.c.patch(`/api/v1/projects/beta/links/${row?.id}`, { write_mode: 'propose' })
    expect(res.status).toBe(200)
    expect((await json<Link>(res)).write_mode).toBe('propose')
    expect(
      (await ba.c.patch(`/api/v1/projects/beta/links/${row?.id}`, { write_mode: 'direct' })).status,
    ).toBe(400)
    expect((await audits(row?.providerId as string)).map((x) => x.action)).toContain('link.write_mode')
  })

  it('refuses a link to itself, to _shared and to a reserved slug, before anything else', async () => {
    const { aa } = await setup()
    await createSharedProject(db())
    expect((await aa.c.post('/api/v1/projects/alpha/links', { provider: 'alpha' })).status).toBe(400)
    expect((await aa.c.post('/api/v1/projects/alpha/links', { provider: '_shared' })).status).toBe(400)
    expect((await aa.c.post('/api/v1/projects/alpha/links', { provider: 'adr' })).status).toBe(400)
    expect((await aa.c.post('/api/v1/projects/alpha/links', { provider: 's' })).status).toBe(400)
    expect(await db().select().from(projectLinks)).toHaveLength(0)
  })
})

describe('project links: the cap', () => {
  it('allows 5 active links per consumer; the 6th request and an over-cap approval get 409 link_limit', async () => {
    const { app, a, aa } = await setup()
    const providers: { link: string; c: Client }[] = []
    for (let i = 0; i < 6; i++) {
      const p = await createProject(db(), { slug: `prov-${i}` })
      const pa = await admin(app, `prov-${i}@example.com`, p)
      await db()
        .insert(projectLinks)
        .values({
          consumerId: a.id,
          providerId: p.id,
          requestedBy: aa.user.id,
          status: i < 5 ? 'pending' : 'pending',
        })
      const [l] = await db().select().from(projectLinks).where(eq(projectLinks.providerId, p.id))
      providers.push({ link: l?.id as string, c: pa.c })
    }
    for (let i = 0; i < 5; i++) {
      expect(
        (await providers[i]?.c.post(`/api/v1/projects/prov-${i}/links/${providers[i]?.link}/approve`))
          ?.status,
      ).toBe(200)
    }
    const over = await providers[5]?.c.post(`/api/v1/projects/prov-5/links/${providers[5]?.link}/approve`)
    expect(over?.status).toBe(409)
    expect((await json<{ error: string }>(over as Response)).error).toBe('link_limit')
    const extra = await createProject(db(), { slug: 'extra' })
    void extra
    const res = await aa.c.post('/api/v1/projects/alpha/links', { provider: 'extra' })
    expect(res.status).toBe(409)
    // a revoked link frees a slot
    await providers[0]?.c.delete(`/api/v1/projects/prov-0/links/${providers[0]?.link}`)
    expect(
      (await providers[5]?.c.post(`/api/v1/projects/prov-5/links/${providers[5]?.link}/approve`))?.status,
    ).toBe(200)
  })
})

describe('project links: no existence oracle (review defect 10)', () => {
  it('a requester who cannot see the provider gets the same answer for an unknown, a pending and an active target', async () => {
    const { app, a, aa, ba } = await setup()
    const known = await aa.c.post('/api/v1/projects/alpha/links', { provider: 'beta' })
    const unknown = await aa.c.post('/api/v1/projects/alpha/links', { provider: 'does-not-exist' })
    const again = await aa.c.post('/api/v1/projects/alpha/links', { provider: 'beta' })
    for (const r of [known, unknown, again]) {
      expect(r.status).toBe(202)
      expect(await json(r)).toEqual({ link: null })
    }
    // a duplicate request creates no second row
    expect(await db().select().from(projectLinks)).toHaveLength(1)
    // the consumer's list does not show the pending row for a provider they cannot see
    expect((await links(aa.c, 'alpha')).outgoing).toEqual([])
    // approved: now it is listed (the provider's admin consented to being shown)
    const [row] = await db().select().from(projectLinks)
    await ba.c.post(`/api/v1/projects/beta/links/${row?.id}/approve`)
    expect((await links(aa.c, 'alpha')).outgoing.map((l) => l.provider.slug)).toEqual(['beta'])
    const active = await aa.c.post('/api/v1/projects/alpha/links', { provider: 'beta' })
    expect(active.status).toBe(202)
    // the consumer-side audit trail has one request row per submission, existing target or not
    const rows = (await audits(a.id)).filter((x) => x.action === 'link.request')
    expect(rows.map((x) => (x.data as { provider: string }).provider)).toEqual([
      'beta',
      'does-not-exist',
      'beta',
      'beta',
    ])
    // an instance admin sees every project, so an unknown slug is a plain 404 for them
    await createAdmin(db(), { email: 'ia@example.com' })
    const ia = await loginAs(app, 'ia@example.com', DEFAULT_PASSWORD)
    expect((await ia.post('/api/v1/projects/alpha/links', { provider: 'nope' })).status).toBe(404)
  })

  it('a revoked row to an unseen provider is not listed either', async () => {
    const { aa, ba } = await setup()
    await aa.c.post('/api/v1/projects/alpha/links', { provider: 'beta' })
    const [row] = await db().select().from(projectLinks)
    await ba.c.post(`/api/v1/projects/beta/links/${row?.id}/reject`)
    expect((await links(aa.c, 'alpha')).outgoing).toEqual([])
    expect((await links(ba.c, 'beta')).incoming.map((l) => l.status)).toEqual(['revoked'])
  })
})

describe('project links: service tokens', () => {
  it('the provider admin approves and removes a consumer service token; only consumer service tokens qualify', async () => {
    const { a, b, aa, ba } = await setup()
    await aa.c.post('/api/v1/projects/alpha/links', { provider: 'beta' })
    const [row] = await db().select().from(projectLinks)
    const url = `/api/v1/projects/beta/links/${row?.id}/tokens`
    expect((await ba.c.get(url)).status).toBe(409) // still pending
    await ba.c.post(`/api/v1/projects/beta/links/${row?.id}/approve`)

    const svc = await createToken(db(), { projectId: a.id, kind: 'service', role: 'viewer', name: 'ci' })
    const user = await createToken(db(), { projectId: a.id, userId: aa.user.id, name: 'mine' })
    const foreign = await createToken(db(), {
      projectId: b.id,
      kind: 'service',
      role: 'viewer',
      name: 'beta-ci',
    })
    const revoked = await createToken(db(), { projectId: a.id, kind: 'service', role: 'viewer', name: 'old' })
    await db().execute(sql`UPDATE tokens SET revoked_at = now() WHERE id = ${revoked.id}`)

    const avail = await json<{ approved: { id: string }[]; available: { id: string; name: string }[] }>(
      await ba.c.get(url),
    )
    expect(avail.approved).toEqual([])
    expect(avail.available.map((t) => t.name)).toEqual(['ci'])

    for (const bad of [user.id, foreign.id, revoked.id]) {
      expect((await ba.c.request('PUT', `${url}/${bad}`)).status).toBe(404)
    }
    const put = await ba.c.request('PUT', `${url}/${svc.id}`)
    expect(put.status).toBe(200)
    expect((await json<{ approved: { name: string }[] }>(put)).approved.map((t) => t.name)).toEqual(['ci'])
    expect(await db().select().from(projectLinkTokens)).toHaveLength(1)
    // consumer admins cannot approve their own tokens
    expect(
      (await aa.c.request('PUT', `/api/v1/projects/alpha/links/${row?.id}/tokens/${svc.id}`)).status,
    ).toBe(404)

    expect((await ba.c.delete(`${url}/${svc.id}`)).status).toBe(204)
    expect((await ba.c.delete(`${url}/${svc.id}`)).status).toBe(404)
    expect(await db().select().from(projectLinkTokens)).toHaveLength(0)
    const actions = (await audits(b.id)).map((x) => x.action)
    expect(actions).toEqual(expect.arrayContaining(['link.token_approve', 'link.token_remove']))
  })
})

describe('project links: database guards', () => {
  it('cascade on project delete; unique among non-revoked rows; ids differ; no _shared side', async () => {
    const { a, b } = await setup()
    const shared = await createSharedProject(db())
    const row = { consumerId: a.id, providerId: b.id }
    await db().insert(projectLinks).values(row)
    await pgFails(db().insert(projectLinks).values(row), /project_links_open_uq/)
    await db().update(projectLinks).set({ status: 'revoked' })
    await db().insert(projectLinks).values(row) // a new request after a revoke
    await pgFails(
      db().insert(projectLinks).values({ consumerId: a.id, providerId: a.id }),
      /project_links_sides_check/,
    )
    await pgFails(
      db().insert(projectLinks).values({ consumerId: a.id, providerId: shared.id }),
      /shared space/,
    )
    await pgFails(
      db().insert(projectLinks).values({ consumerId: shared.id, providerId: a.id }),
      /shared space/,
    )
    await db().delete(projects).where(eq(projects.id, b.id))
    expect(await db().select().from(projectLinks)).toHaveLength(0)
  })

  it('a link token must be a service token of the link consumer', async () => {
    const { a, b } = await setup()
    const [link] = await db().insert(projectLinks).values({ consumerId: a.id, providerId: b.id }).returning()
    const foreign = await createToken(db(), { projectId: b.id, kind: 'service', role: 'viewer' })
    await pgFails(
      db()
        .insert(projectLinkTokens)
        .values({ linkId: link?.id as string, tokenId: foreign.id }),
      /service tokens of its consumer/,
    )
    const svc = await createToken(db(), { projectId: a.id, kind: 'service', role: 'viewer' })
    await db()
      .insert(projectLinkTokens)
      .values({ linkId: link?.id as string, tokenId: svc.id })
    // deleting the token cascades the approval away
    await db().execute(sql`DELETE FROM tokens WHERE id = ${svc.id}`)
    expect(await db().select().from(projectLinkTokens)).toHaveLength(0)
  })

  it('reserved slugs: the CHECK refuses shared, s and adr', async () => {
    for (const slug of ['shared', 's', 'adr']) {
      await pgFails(createProject(db(), { slug }), /projects_slug_check/)
    }
    await createProject(db(), { slug: 'adr-2' })
  })
})
