/**
 * The link scan (0.11, docs/design/project-links.md section 10): the `link-scan` job (cursor, idempotence, direction,
 * remembered dismissals, revoke cleanup, models that differ, what is never scanned), the cookie routes (visibility,
 * accept and dismiss rights, audit, accept after a revoke), the on-demand related items across a link, and the
 * exclusion from exports. The real search module on the test database; vectors from the bag-of-words fake provider
 * (four shared words of five give cos 0.8, between the related floor 0.7 and the duplicate band 0.87).
 */
import { and, eq, sql } from 'drizzle-orm'
import { pino } from 'pino'
import { describe, expect, it } from 'vitest'
import { testDb } from '../../../test/db.js'
import {
  addMember,
  createAdmin,
  createItem,
  createProject,
  createUser,
  DEFAULT_PASSWORD,
  type ItemOpts,
} from '../../../test/factories.js'
import { json, loginAs, testApp, testConfig } from '../../../test/http.js'
import { FakeEmbeddingProvider, StaticEmbeddingRegistry } from '../../../test/ports.js'
import {
  auditLog,
  edges,
  items,
  linkScanCursors,
  linkSuggestions,
  projectLinks,
  projects,
} from '../../db/schema.js'
import { withTx } from '../../lib/db.js'
import { createRuntime } from '../../runtime.js'
import type { JobContext } from '../jobs/types.js'
import { buildExport } from '../transfer/export.js'
import { readZip } from '../transfer/zip.js'
import { runLinkScan } from './scan.js'

const db = () => testDb()
const MIN = 60_000

// five words per item; a shared word count of n gives cos n/5
const BASE = ['invoice', 'rounding', 'half', 'up', 'rule']
const words = (shared: number, tag: string) =>
  [...BASE.slice(0, shared), tag, tag.repeat(2), tag.repeat(3), tag.repeat(4)].slice(0, 5).join(' ')
const four = (tag: string) => words(4, tag)
const same = BASE.join(' ')

interface Sug {
  id: string
  state: string
  cos: number
  src: { handle: string; title: string }
  dst: { handle: string; title: string }
  src_project: string
  dst_project: string
  can_accept: boolean
}

async function setup(opts: { providerModel?: string; consumerSettings?: Record<string, unknown> } = {}) {
  const local = new FakeEmbeddingProvider()
  const rt = createRuntime(
    { config: testConfig(), logger: pino({ level: 'silent' }), db: db() },
    { embeddings: new StaticEmbeddingRegistry(local), scheduler: { instanceId: 'it:link-scan' } },
  )
  const { app, modules } = testApp({ ports: rt.deps.ports })
  const search = rt.deps.ports.search
  await createProject(db(), { kind: 'shared', embeddingModel: local.tag })
  const acme = await createProject(db(), {
    slug: 'acme',
    name: 'Acme',
    embeddingModel: local.tag,
    settings: opts.consumerSettings ?? {},
  })
  const billing = await createProject(db(), {
    slug: 'billing',
    name: 'Billing',
    embeddingModel: opts.providerModel ?? local.tag,
  })
  const dev = await createUser(db(), { email: 'dev@example.com' }) // editor in both
  const reader = await createUser(db(), { email: 'reader@example.com' }) // acme only
  const viewer = await createUser(db(), { email: 'viewer@example.com' }) // viewer in acme, member of billing
  const acmeEditor = await createUser(db(), { email: 'acme-editor@example.com' }) // editor in acme, not in billing
  const root = await createAdmin(db(), { email: 'root@example.com' })
  await addMember(db(), acme.id, dev.id, 'editor')
  await addMember(db(), billing.id, dev.id, 'editor')
  await addMember(db(), acme.id, reader.id, 'editor')
  await addMember(db(), acme.id, viewer.id, 'viewer')
  await addMember(db(), billing.id, viewer.id, 'editor')
  await addMember(db(), acme.id, acmeEditor.id, 'editor')
  const [link] = await db()
    .insert(projectLinks)
    .values({ consumerId: acme.id, providerId: billing.id, status: 'active', approvedAt: new Date() })
    .returning()
  const add = async (o: ItemOpts) => {
    const item = await createItem(db(), o)
    const prepared = await search.prepareChunks({
      projectId: item.projectId,
      space: item.space,
      title: item.title,
      tags: item.tags,
      body: item.body,
    })
    await withTx(db(), (tx) =>
      search.indexItemChunks(
        tx,
        { id: item.id, projectId: item.projectId, space: item.space, revision: item.revision },
        prepared,
      ),
    )
    // long enough ago for the scan's horizon
    await db()
      .update(items)
      .set({ updatedAt: new Date(Date.now() - 10 * MIN) })
      .where(eq(items.id, item.id))
    return item
  }
  const ctx = (signal: AbortSignal = new AbortController().signal): JobContext =>
    ({
      name: 'link-scan',
      db: db(),
      log: pino({ level: 'silent' }),
      signal,
      deadline: Number.POSITIVE_INFINITY,
      projectIds: [],
      renewLease: async () => {},
      markWork: async () => {},
      recordProjectRun: async () => {},
    }) as unknown as JobContext
  const scan = (now?: () => number) => runLinkScan(rt.deps, ctx(), now ? { now } : {})
  const login = (email: string) => loginAs(app, email, DEFAULT_PASSWORD)
  return {
    local,
    rt,
    app,
    modules,
    acme,
    billing,
    link: link as NonNullable<typeof link>,
    add,
    scan,
    ctx,
    login,
    dev,
    root,
  }
}

const rows = () => db().select().from(linkSuggestions)
const list = async (c: Awaited<ReturnType<typeof loginAs>>, slug: string, qs = '') => {
  const res = await c.get(`/api/v1/projects/${slug}/link-suggestions${qs}`)
  return { status: res.status, body: await json<{ suggestions: Sug[] }>(res) }
}

describe('link-scan job', () => {
  it('files a pair in the direction of the link, once, and moves the cursor', async () => {
    const s = await setup()
    const a = await s.add({ projectId: s.acme.id, title: same })
    const b = await s.add({ projectId: s.billing.id, title: four('zulu') })
    const stats = await s.scan()
    expect(stats).toMatchObject({ links: 1, suggested: 1, models_differ: 0 })
    const [row] = await rows()
    // the source is the consumer's item whichever side was probed first (both are)
    expect(row).toMatchObject({
      srcId: a.id,
      dstId: b.id,
      srcProjectId: s.acme.id,
      dstProjectId: s.billing.id,
      state: 'open',
      model: s.local.tag,
    })
    expect(row?.cos).toBeGreaterThan(0.7)
    expect(row?.cos).toBeLessThan(0.87)
    const [cursor] = await db().select().from(linkScanCursors)
    expect(cursor).toMatchObject({ projectId: s.acme.id, peerProjectId: s.billing.id })
    // idempotent: a second run finds nothing new and adds no row
    const again = await s.scan()
    expect(again.suggested).toBe(0)
    expect(await rows()).toHaveLength(1)
  })

  it('the cursor: an item changed after it is probed, an unchanged one is not', async () => {
    const s = await setup()
    const a = await s.add({ projectId: s.acme.id, title: same })
    await s.scan()
    expect(await rows()).toHaveLength(0)
    const [c1] = await db().select().from(linkScanCursors)
    // a new provider item, edited between the cursor and the next horizon
    const b = await s.add({ projectId: s.billing.id, title: four('zulu') })
    const t = new Date((c1?.scannedUntil.getTime() ?? 0) + 30_000)
    await db().update(items).set({ updatedAt: t }).where(eq(items.id, b.id))
    const stats = await s.scan(() => t.getTime() + 2 * MIN)
    expect(stats.suggested).toBe(1)
    const [row] = await rows()
    // a provider item found the consumer's old item; the pair still points from the consumer to the provider
    expect(row).toMatchObject({ srcId: a.id, dstId: b.id })
    const [c2] = await db().select().from(linkScanCursors)
    expect(c2?.scannedUntil.getTime()).toBeGreaterThan(c1?.scannedUntil.getTime() ?? 0)
  })

  it('keeps below the duplicate band, above the floor, and skips pairs that already have an edge', async () => {
    const s = await setup()
    const a = await s.add({ projectId: s.acme.id, title: same })
    await s.add({ projectId: s.billing.id, title: same }) // cos 1: a duplicate, not a suggestion
    await s.add({ projectId: s.billing.id, title: words(3, 'yankee') }) // cos 0.6: below the floor
    const linked = await s.add({ projectId: s.billing.id, title: four('xray') })
    await db().insert(edges).values({
      projectId: a.projectId,
      srcId: a.id,
      kind: 'refines',
      dstRef: linked.id,
      dstId: linked.id,
      dstProjectId: s.billing.id,
    })
    expect((await s.scan()).suggested).toBe(0)
    expect(await rows()).toHaveLength(0)
  })

  it('never scans library, skills, archived or superseded items, or a project with the scan switched off', async () => {
    const s = await setup()
    await s.add({ projectId: s.acme.id, title: same })
    await s.add({ projectId: s.billing.id, title: four('a1'), space: 'library' })
    const arch = await s.add({ projectId: s.billing.id, title: four('a2') })
    await db()
      .update(items)
      .set({ lifecycle: 'archived', archivedAt: new Date(), archiveReason: 'manual' })
      .where(eq(items.id, arch.id))
    const sup = await s.add({ projectId: s.billing.id, title: four('a3') })
    await db().update(items).set({ status: 'superseded' }).where(eq(items.id, sup.id))
    expect((await s.scan()).suggested).toBe(0)
  })

  it('does not scan a project whose scan is switched off', async () => {
    const off = await setup({ consumerSettings: { links: { scan: { enabled: false } } } })
    await off.add({ projectId: off.acme.id, title: same })
    await off.add({ projectId: off.billing.id, title: four('zulu') })
    expect(await off.scan()).toMatchObject({ disabled: 1, links: 0, suggested: 0 })
  })

  it('skips projects on different models and says so', async () => {
    const s = await setup({ providerModel: 'local:other/model@fake/384' })
    await s.add({ projectId: s.acme.id, title: same })
    await s.add({ projectId: s.billing.id, title: four('zulu') })
    expect(await s.scan()).toMatchObject({ models_differ: 1, links: 0, suggested: 0 })
    expect(await rows()).toHaveLength(0)
    const root = await s.login('root@example.com')
    const rl = await json<{ outgoing: { models_differ?: boolean }[] }>(
      await root.get('/api/v1/projects/acme/links'),
    )
    expect(rl.outgoing[0]?.models_differ).toBe(true)
  })

  it('holds back an item that has no vector yet, then files it once embedded', async () => {
    const s = await setup()
    await s.add({ projectId: s.billing.id, title: four('zulu') })
    const fresh = await createItem(db(), { projectId: s.acme.id, title: same }) // no chunks yet
    await db()
      .update(items)
      .set({ updatedAt: new Date(Date.now() - 5 * MIN) })
      .where(eq(items.id, fresh.id))
    expect(await s.scan()).toMatchObject({ pending: 1, suggested: 0 })
    const prepared = await s.rt.deps.ports.search.prepareChunks({
      projectId: fresh.projectId,
      space: fresh.space,
      title: fresh.title,
      tags: fresh.tags,
      body: fresh.body,
    })
    await withTx(db(), (tx) =>
      s.rt.deps.ports.search.indexItemChunks(
        tx,
        { id: fresh.id, projectId: fresh.projectId, space: fresh.space, revision: fresh.revision },
        prepared,
      ),
    )
    expect((await s.scan()).suggested).toBe(1)
  })

  it('skips an item that stays without a vector for over an hour, instead of waiting for it forever', async () => {
    const stuck = await setup()
    const old = await createItem(db(), { projectId: stuck.acme.id, title: same })
    await db()
      .update(items)
      .set({ updatedAt: new Date(Date.now() - 3 * 60 * MIN) })
      .where(eq(items.id, old.id))
    expect((await stuck.scan()).pending).toBe(0)
  })

  it('honours the abort signal', async () => {
    const s = await setup()
    await s.add({ projectId: s.acme.id, title: same })
    const ac = new AbortController()
    ac.abort(new Error('stop'))
    await expect(runLinkScan(s.rt.deps, s.ctx(ac.signal))).rejects.toThrow('stop')
  })

  it('a dismissed pair is remembered: it is not suggested again, even after every item changed', async () => {
    const s = await setup()
    await s.add({ projectId: s.acme.id, title: same })
    await s.add({ projectId: s.billing.id, title: four('zulu') })
    await s.scan()
    const dev = await s.login('dev@example.com')
    const [open] = (await list(dev, 'acme')).body.suggestions
    const res = await dev.post(`/api/v1/projects/acme/link-suggestions/${open?.id}/dismiss`)
    expect(res.status).toBe(200)
    // everything is edited later than the cursor, and the cursor is reset: the pair is scanned again
    await db().delete(linkScanCursors)
    await db()
      .update(items)
      .set({ updatedAt: new Date(Date.now() - 5 * MIN) })
    expect((await s.scan()).suggested).toBe(0)
    expect((await rows()).map((r) => r.state)).toEqual(['dismissed'])
    expect((await list(dev, 'acme')).body.suggestions).toEqual([])
    expect((await list(dev, 'acme', '?state=dismissed')).body.suggestions).toHaveLength(1)
  })

  it('revoking the link deletes its open suggestions and cursor, and keeps the decided rows', async () => {
    const s = await setup()
    await s.add({ projectId: s.acme.id, title: same })
    const b1 = await s.add({ projectId: s.billing.id, title: four('zulu') })
    await s.add({ projectId: s.billing.id, title: four('yank') })
    await s.scan()
    expect(await rows()).toHaveLength(2)
    const dev = await s.login('dev@example.com')
    const first = (await list(dev, 'acme')).body.suggestions.find((x) => x.dst.title === b1.title)
    await dev.post(`/api/v1/projects/acme/link-suggestions/${first?.id}/dismiss`)
    expect(await db().select().from(linkScanCursors)).toHaveLength(1)
    // an admin of the provider revokes
    const badmin = await createUser(db(), { email: 'badmin@example.com' })
    await addMember(db(), s.billing.id, badmin.id, 'admin')
    const rev = await (await s.login('badmin@example.com')).delete(
      `/api/v1/projects/billing/links/${s.link.id}`,
    )
    expect(rev.status).toBe(204)
    expect((await rows()).map((r) => [r.dstId, r.state])).toEqual([[b1.id, 'dismissed']])
    expect(await db().select().from(linkScanCursors)).toHaveLength(0)
    // a re-request is a new link: the dismissed pair is still not suggested, the other one comes back
    const [again] = await db()
      .insert(projectLinks)
      .values({ consumerId: s.acme.id, providerId: s.billing.id, status: 'active', approvedAt: new Date() })
      .returning()
    expect(again?.id).not.toBe(s.link.id)
    expect((await s.scan()).suggested).toBe(1)
    expect((await rows()).map((r) => r.state).sort()).toEqual(['dismissed', 'open'])
  })

  it('files in the direction of the link only: with a link the other way, the source is that consumer', async () => {
    const s = await setup()
    const a = await s.add({ projectId: s.acme.id, title: same })
    const b = await s.add({ projectId: s.billing.id, title: four('zulu') })
    // reverse the link: billing consumes acme
    await db()
      .update(projectLinks)
      .set({ status: 'revoked', revokedAt: new Date() })
      .where(eq(projectLinks.id, s.link.id))
    await db()
      .insert(projectLinks)
      .values({ consumerId: s.billing.id, providerId: s.acme.id, status: 'active', approvedAt: new Date() })
    await s.scan()
    const [row] = await rows()
    expect(row).toMatchObject({
      srcId: b.id,
      dstId: a.id,
      srcProjectId: s.billing.id,
      dstProjectId: s.acme.id,
    })
    // and with no active link there is nothing to scan at all
    await db().update(projectLinks).set({ status: 'revoked', revokedAt: new Date() })
    await db().delete(linkSuggestions)
    await db().delete(linkScanCursors)
    expect((await s.scan()).links).toBe(0)
    expect(await rows()).toHaveLength(0)
  })
})

describe('link-scan job: two links and the deadline', () => {
  it('two opposite active links (A->B and B->A) file the pair once, and both cursors move', async () => {
    const s = await setup()
    const a = await s.add({ projectId: s.acme.id, title: same })
    const b = await s.add({ projectId: s.billing.id, title: four('zulu') })
    await db()
      .insert(projectLinks)
      .values({ consumerId: s.billing.id, providerId: s.acme.id, status: 'active', approvedAt: new Date() })
    const stats = await s.scan()
    expect(stats.links).toBe(2)
    // the unordered pair is unique: one open row, in the direction of whichever link got there first
    const got = await rows()
    expect(got).toHaveLength(1)
    expect([a.id, b.id]).toContain(got[0]?.srcId)
    expect(new Set([got[0]?.srcId, got[0]?.dstId])).toEqual(new Set([a.id, b.id]))
    expect(await db().select().from(linkScanCursors)).toHaveLength(2)
    // idempotent
    expect((await s.scan()).suggested).toBe(0)
    expect(await rows()).toHaveLength(1)
  })

  it('a job deadline that has passed scans no link and moves no cursor', async () => {
    const s = await setup()
    await s.add({ projectId: s.acme.id, title: same })
    await s.add({ projectId: s.billing.id, title: four('zulu') })
    const late = { ...s.ctx(), deadline: Date.now() - 1 } as JobContext
    const stats = await runLinkScan(s.rt.deps, late)
    expect(stats).toMatchObject({ links: 0, probed: 0, suggested: 0 })
    expect(await rows()).toHaveLength(0)
    expect(await db().select().from(linkScanCursors)).toHaveLength(0)
  })

  it('a deadline that passes mid-link keeps the cursor behind the unscanned side, and the next run finishes', async () => {
    const s = await setup()
    const a = await s.add({ projectId: s.acme.id, title: same })
    const b = await s.add({ projectId: s.billing.id, title: four('zulu') })
    // alive for the link check and the first page of the first side, expired for the second side
    let reads = 0
    const ctx = s.ctx()
    Object.defineProperty(ctx, 'deadline', {
      get: () => (++reads <= 2 ? Number.POSITIVE_INFINITY : 0),
    })
    const first = await runLinkScan(s.rt.deps, ctx)
    expect(first.links).toBe(1)
    expect(first.suggested).toBe(1) // the first side already found the pair
    expect(await db().select().from(linkScanCursors)).toHaveLength(0)
    const again = await s.scan()
    expect(again.probed).toBeGreaterThan(0) // the cursor stayed, so both sides are looked at again
    const [row] = await rows()
    expect(new Set([row?.srcId, row?.dstId])).toEqual(new Set([a.id, b.id]))
    expect(await db().select().from(linkScanCursors)).toHaveLength(1)
  })
})

describe('link suggestion routes', () => {
  async function filed() {
    const s = await setup()
    const a = await s.add({ projectId: s.acme.id, title: same })
    const b = await s.add({ projectId: s.billing.id, title: four('zulu') })
    await s.scan()
    return { ...s, a, b }
  }

  it('lists a suggestion with prefixed handles to a member of both projects, from either side', async () => {
    const s = await filed()
    const dev = await s.login('dev@example.com')
    const fromAcme = (await list(dev, 'acme')).body.suggestions
    expect(fromAcme).toHaveLength(1)
    expect(fromAcme[0]).toMatchObject({
      state: 'open',
      src: { handle: `m${s.a.number}` },
      dst: { handle: `billing:m${s.b.number}`, title: s.b.title },
      src_project: 'acme',
      dst_project: 'billing',
      can_accept: true,
    })
    const fromBilling = (await list(dev, 'billing')).body.suggestions
    expect(fromBilling[0]).toMatchObject({
      src: { handle: `acme:m${s.a.number}` },
      dst: { handle: `m${s.b.number}` },
    })
  })

  it('shows nothing to a reader of one side only, and everything to an instance admin', async () => {
    const s = await filed()
    const reader = await s.login('reader@example.com')
    expect((await list(reader, 'acme')).body.suggestions).toEqual([])
    // the provider is invisible to them: the same 404 as an unknown project
    expect((await reader.get('/api/v1/projects/billing/link-suggestions')).status).toBe(404)
    const row = (await rows())[0]
    expect((await reader.post(`/api/v1/projects/acme/link-suggestions/${row?.id}/dismiss`)).status).toBe(404)
    expect(
      (await reader.post(`/api/v1/projects/acme/link-suggestions/${row?.id}/accept`, { kind: 'refines' }))
        .status,
    ).toBe(404)
    const root = await s.login('root@example.com')
    expect((await list(root, 'acme')).body.suggestions).toHaveLength(1)
    expect((await list(root, 'billing')).body.suggestions).toHaveLength(1)
  })

  it('accept: an editor of the source project creates the edge through the relate path, audited with the suggestion id', async () => {
    const s = await filed()
    const dev = await s.login('dev@example.com')
    const [sug] = (await list(dev, 'acme')).body.suggestions
    const bad = await dev.post(`/api/v1/projects/acme/link-suggestions/${sug?.id}/accept`, {
      kind: 'conflicts_with',
    })
    expect(bad.status).toBe(400)
    const ok = await dev.post(`/api/v1/projects/acme/link-suggestions/${sug?.id}/accept`, {
      kind: 'supports',
    })
    expect(ok.status, await ok.clone().text()).toBe(200)
    const body = await json<{ suggestion: Sug; edge_id: string }>(ok)
    expect(body.suggestion.state).toBe('accepted')
    const [edge] = await db().select().from(edges).where(eq(edges.id, body.edge_id))
    expect(edge).toMatchObject({
      projectId: s.acme.id,
      srcId: s.a.id,
      dstId: s.b.id,
      kind: 'supports',
      dstProjectId: s.billing.id,
    })
    const [audit] = await db()
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.projectId, s.acme.id), eq(auditLog.action, 'edge.add')))
    expect(audit?.data).toMatchObject({ kind: 'supports', suggestion_id: sug?.id, source: 'scan' })
    // nothing was written into the provider's project
    expect(
      await db()
        .select()
        .from(auditLog)
        .where(and(eq(auditLog.projectId, s.billing.id), eq(auditLog.action, 'edge.add'))),
    ).toEqual([])
    // decided: not listed as open, and not accepted twice
    expect((await list(dev, 'acme')).body.suggestions).toEqual([])
    const twice = await dev.post(`/api/v1/projects/acme/link-suggestions/${sug?.id}/accept`, {
      kind: 'supports',
    })
    expect(twice.status).toBe(409)
  })

  it('accept and dismiss answer with the decided row even when 200 better decided rows exist', async () => {
    const s = await filed()
    const dev = await s.login('dev@example.com')
    const [sug] = (await list(dev, 'acme')).body.suggestions
    for (let i = 0; i < 200; i++) await s.add({ projectId: s.billing.id, title: `filler ${i} ${four('x')}` })
    await db().execute(sql`
      INSERT INTO link_suggestions (src_id, dst_id, src_project_id, dst_project_id, cos, model, state, decided_by, decided_at)
      SELECT ${s.a.id}::uuid, i.id, ${s.acme.id}::uuid, ${s.billing.id}::uuid, 0.999, 'm', 'accepted',
        (SELECT id FROM users LIMIT 1), now()
      FROM items i WHERE i.project_id = ${s.billing.id} AND i.id <> ${s.b.id}`)
    const ok = await dev.post(`/api/v1/projects/acme/link-suggestions/${sug?.id}/accept`, {
      kind: 'supports',
    })
    expect(ok.status, await ok.clone().text()).toBe(200)
    expect((await json<{ suggestion: Sug }>(ok)).suggestion.state).toBe('accepted')
  })

  it('accept needs item write in the SOURCE project, whichever page it is called from', async () => {
    const s = await filed()
    const viewer = await s.login('viewer@example.com') // viewer in acme (the source), editor in billing
    const [sug] = (await list(viewer, 'billing')).body.suggestions
    expect(sug).toMatchObject({ can_accept: false })
    const res = await viewer.post(`/api/v1/projects/billing/link-suggestions/${sug?.id}/accept`, {
      kind: 'refines',
    })
    expect(res.status).toBe(403)
    // an editor of acme only does not see the pair at all (they cannot read the provider)
    const only = await s.login('acme-editor@example.com')
    expect((await list(only, 'acme')).body.suggestions).toEqual([])
    expect(await db().select().from(edges)).toEqual([])
  })

  it('accepts from the provider side for an editor of the source project', async () => {
    const s = await filed()
    const dev = await s.login('dev@example.com')
    const [sug] = (await list(dev, 'billing')).body.suggestions
    const ok = await dev.post(`/api/v1/projects/billing/link-suggestions/${sug?.id}/accept`, {
      kind: 'refines',
    })
    expect(ok.status, await ok.clone().text()).toBe(200)
    const [edge] = await db().select().from(edges)
    expect(edge).toMatchObject({ projectId: s.acme.id, srcId: s.a.id, dstId: s.b.id, kind: 'refines' })
  })

  it('accept after a revoke is refused (re-checked at use), also when the cleanup has not run', async () => {
    const s = await filed()
    const dev = await s.login('dev@example.com')
    const [sug] = (await list(dev, 'acme')).body.suggestions
    // the link goes without the cleanup of the revoke route (a race): the row is still open
    await db()
      .update(projectLinks)
      .set({ status: 'revoked', revokedAt: new Date() })
      .where(eq(projectLinks.id, s.link.id))
    expect((await list(dev, 'acme')).body.suggestions).toEqual([])
    const res = await dev.post(`/api/v1/projects/acme/link-suggestions/${sug?.id}/accept`, {
      kind: 'refines',
    })
    expect(res.status).toBe(409)
    expect(await db().select().from(edges)).toEqual([])
    expect((await rows())[0]?.state).toBe('open')
  })

  it('a provider membership that ends takes the pair away from that user at once', async () => {
    const s = await filed()
    const dev = await s.login('dev@example.com')
    const [sug] = (await list(dev, 'acme')).body.suggestions
    await db().execute(
      sql`DELETE FROM memberships WHERE user_id = ${s.dev.id} AND project_id = ${s.billing.id}`,
    )
    expect((await list(dev, 'acme')).body.suggestions).toEqual([])
    const res = await dev.post(`/api/v1/projects/acme/link-suggestions/${sug?.id}/accept`, {
      kind: 'refines',
    })
    expect(res.status).toBe(404)
  })

  it('is not in an export of either project', async () => {
    const s = await filed()
    const [row] = await rows()
    for (const slug of ['acme', 'billing']) {
      const [project] = await db().select().from(projects).where(eq(projects.slug, slug))
      const out = await buildExport(db(), project as typeof projects.$inferSelect, {
        history: true,
        version: '0.11.0',
      })
      const text = [...readZip(out.zip, () => true)]
        .map(([name, bytes]) => `${name}\n${Buffer.from(bytes).toString()}`)
        .join('\n')
      expect(text.length).toBeGreaterThan(100)
      expect(text).not.toContain(row?.id ?? 'x')
      expect(text).not.toContain('link_suggestions')
    }
    expect(s.acme.id).toBeDefined()
  })
})

describe('related items across a link (on demand)', () => {
  async function seeded() {
    const s = await setup({ consumerSettings: { dedupe: { related_min_cos: 0.4 } } })
    const probe = await s.add({ projectId: s.acme.id, title: same })
    const own = await s.add({ projectId: s.acme.id, title: four('own1') }) // own: 0.8 passes the project floor
    const foreignSame = await s.add({ projectId: s.billing.id, title: same }) // cos 1
    const foreignWeak = await s.add({ projectId: s.billing.id, title: words(3, 'weak') }) // 0.6: below the foreign floor
    const lib = await s.add({ projectId: s.billing.id, title: same, space: 'library' })
    return { ...s, probe, own, foreignSame, foreignWeak, lib }
  }
  const relatedOf = async (c: Awaited<ReturnType<typeof loginAs>>, id: string) => {
    const res = await c.get(`/api/v1/projects/acme/items/${id}/related?limit=20`)
    expect(res.status, await res.clone().text()).toBe(200)
    return (await json<{ items: { item: { handle: string; project: string }; cos: number }[] }>(res)).items
  }
  const foreignHandles = (r: { item: { handle: string } }[]) =>
    r.map((x) => x.item.handle).filter((h) => h.startsWith('billing:'))

  it('adds strong items of a provider the caller reads, with the slug prefix, never library items or weak ones', async () => {
    const s = await seeded()
    const dev = await s.login('dev@example.com')
    const handles = (await relatedOf(dev, `m${s.probe.number}`)).map((r) => r.item.handle)
    expect(handles).toContain(`m${s.own.number}`)
    expect(handles).toContain(`billing:m${s.foreignSame.number}`)
    expect(handles).not.toContain(`billing:m${s.foreignWeak.number}`)
    expect(handles.some((h) => h.includes(`l${s.lib.number}`))).toBe(false)
  })

  it('leaves the provider out for a non-member, after a revoke, and on another model', async () => {
    const s = await seeded()
    const reader = await s.login('reader@example.com')
    expect(foreignHandles(await relatedOf(reader, `m${s.probe.number}`))).toEqual([])
    const dev = await s.login('dev@example.com')
    await db()
      .update(projectLinks)
      .set({ status: 'revoked', revokedAt: new Date() })
      .where(eq(projectLinks.id, s.link.id))
    expect(foreignHandles(await relatedOf(dev, `m${s.probe.number}`))).toEqual([])
    await db()
      .update(projectLinks)
      .set({ status: 'active', revokedAt: null })
      .where(eq(projectLinks.id, s.link.id))
    expect(foreignHandles(await relatedOf(dev, `m${s.probe.number}`))).not.toEqual([])
    await db()
      .update(projects)
      .set({ embeddingModel: 'local:other/model@fake/384' })
      .where(eq(projects.id, s.billing.id))
    expect(foreignHandles(await relatedOf(dev, `m${s.probe.number}`))).toEqual([])
  })
})
