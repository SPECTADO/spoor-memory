// Cross-project relations (0.11, migration 0018, docs/design/project-links.md section 6): the scope trigger
// matrix (kinds x link states), rendering for readers and non-readers, the provider's veto, hard delete audit,
// graph visibility and export / import opacity. Cookie API and plain SQL on the test database.
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import { testDb } from '../../../test/db.js'
import {
  addMember,
  createAdmin,
  createItem,
  createProject,
  createSharedProject,
  createUser,
  DEFAULT_PASSWORD,
} from '../../../test/factories.js'
import { type Client, json, loginAs, TEST_ORIGIN, testApp } from '../../../test/http.js'
import { stubPorts } from '../../../test/ports.js'
import { auditLog, edges, items, projectLinks, projects } from '../../db/schema.js'
import { allowPurge, pgError, withTx } from '../../lib/db.js'
import { readZip } from '../transfer/zip.js'

const db = () => testDb()

type EdgeKind = (typeof edges.$inferInsert)['kind']
const KINDS: EdgeKind[] = [
  'refines',
  'supports',
  'depends_on',
  'conflicts_with',
  'supersedes',
  'drafted_from',
]
const CROSSING: EdgeKind[] = ['refines', 'supports', 'depends_on']

async function seed() {
  const { app, modules } = testApp({ ports: stubPorts() })
  const shared = await createSharedProject(db())
  const acme = await createProject(db(), { slug: 'acme' })
  const billing = await createProject(db(), { slug: 'billing' })
  const dev = await createUser(db(), { email: 'dev@example.com' }) // editor of both
  const solo = await createUser(db(), { email: 'solo@example.com' }) // editor of acme only
  const bpa = await createUser(db(), { email: 'bpa@example.com' }) // admin of billing only
  const bed = await createUser(db(), { email: 'bed@example.com' }) // editor of billing only
  const ia = await createAdmin(db(), { email: 'root@example.com' })
  await addMember(db(), acme.id, dev.id, 'editor')
  await addMember(db(), billing.id, dev.id, 'editor')
  await addMember(db(), acme.id, solo.id, 'editor')
  await addMember(db(), billing.id, bpa.id, 'admin')
  await addMember(db(), billing.id, bed.id, 'editor')
  const [link] = await db()
    .insert(projectLinks)
    .values({ consumerId: acme.id, providerId: billing.id, status: 'active', approvedAt: new Date() })
    .returning()
  const a1 = await createItem(db(), { projectId: acme.id, title: 'Acme claim' })
  const a2 = await createItem(db(), { projectId: acme.id, title: 'Acme second' })
  const b1 = await createItem(db(), { projectId: billing.id, title: 'Invoice rounding secret title' })
  const b2 = await createItem(db(), { projectId: billing.id, title: 'Billing second' })
  const sh = await createItem(db(), { projectId: shared.id, title: 'Shared fact' })
  const login = (u: { email: string }) => loginAs(app, u.email, DEFAULT_PASSWORD)
  return { app, items: modules.items.items, shared, acme, billing, link, a1, a2, b1, b2, sh, login, ia }
}

let s: Awaited<ReturnType<typeof seed>>
beforeEach(async () => {
  s = await seed()
})

/** A purge as the services do it: the append-only guard of the revisions is lifted for one transaction. */
const purge = (fn: (tx: Parameters<Parameters<typeof withTx>[1]>[0]) => Promise<unknown>) =>
  withTx(db(), async (tx) => {
    await allowPurge(tx)
    await fn(tx)
  })

const setLink = (status: 'pending' | 'active' | 'revoked') =>
  db()
    .update(projectLinks)
    .set({ status, revokedAt: status === 'revoked' ? new Date() : null })
    .where(eq(projectLinks.id, s.link?.id as string))

async function insertEdge(srcId: string, projectId: string, kind: EdgeKind, dstId: string) {
  try {
    await db().insert(edges).values({ projectId, srcId, kind, dstRef: dstId, dstId })
    return null
  } catch (err) {
    return pgError(err)?.code ?? 'other'
  }
}

describe('the edge scope trigger (migration 0018)', () => {
  it('kinds x link states: only refines, supports and depends_on cross, and only through an active link', async () => {
    const expected = (state: string, kind: EdgeKind) =>
      state === 'active' ? (CROSSING.includes(kind) ? null : 'SPL05') : 'P0002'
    for (const state of ['active', 'pending', 'revoked', 'none', 'reverse'] as const) {
      await db().delete(edges)
      await db().delete(projectLinks)
      if (state === 'reverse') {
        // the grant runs the other way (billing reads acme): it does not let acme point into billing
        await db().insert(projectLinks).values({
          consumerId: s.billing.id,
          providerId: s.acme.id,
          status: 'active',
          approvedAt: new Date(),
        })
      } else if (state !== 'none') {
        await db()
          .insert(projectLinks)
          .values({ consumerId: s.acme.id, providerId: s.billing.id, status: state, approvedAt: new Date() })
      }
      for (const kind of KINDS) {
        const code = await insertEdge(s.a1.id, s.acme.id, kind, s.b1.id)
        expect(code, `${state} ${kind}`).toBe(expected(state === 'reverse' ? 'none' : state, kind))
        await db().delete(edges)
      }
    }
  })

  it('fills dst_project_id from dst_id, and keeps it when the item goes', async () => {
    expect(await insertEdge(s.a1.id, s.acme.id, 'refines', s.b1.id)).toBeNull()
    expect(await insertEdge(s.a1.id, s.acme.id, 'supports', s.a2.id)).toBeNull()
    expect(await insertEdge(s.a1.id, s.acme.id, 'conflicts_with', s.sh.id)).toBeNull()
    const rows = await db().select().from(edges).orderBy(edges.kind)
    const byKind = Object.fromEntries(rows.map((r) => [r.kind, r.dstProjectId]))
    expect(byKind).toEqual({ refines: s.billing.id, supports: s.acme.id, conflicts_with: s.shared.id })
    await purge((tx) => tx.delete(items).where(eq(items.id, s.b1.id)))
    const [dangling] = await db().select().from(edges).where(eq(edges.kind, 'refines'))
    expect(dangling).toMatchObject({ dstId: null, dstProjectId: s.billing.id, dstRef: s.b1.id })
    // the project goes: the pointer goes with it
    await purge((tx) => tx.delete(projects).where(eq(projects.id, s.billing.id)))
    const [gone] = await db().select().from(edges).where(eq(edges.kind, 'refines'))
    expect(gone?.dstProjectId).toBeNull()
  })

  it('the _shared rule is unchanged: a project may point into it, it may never point out', async () => {
    expect(await insertEdge(s.a1.id, s.acme.id, 'conflicts_with', s.sh.id)).toBeNull()
    const sh2 = await createItem(db(), { projectId: s.shared.id, title: 'Shared two' })
    expect(await insertEdge(sh2.id, s.shared.id, 'refines', s.a1.id)).toBe('P0002')
    // the edge must belong to its source project
    expect(await insertEdge(s.a1.id, s.billing.id, 'refines', s.a2.id)).toBe('P0002')
  })
})

const edgesOf = async (c: Client, project: string, ref: string) =>
  json<{
    outgoing: {
      id: string
      kind: string
      other: { handle: string; title: string } | null
      [k: string]: unknown
    }[]
    incoming: {
      id: string
      kind: string
      other: { handle: string; title: string } | null
      [k: string]: unknown
    }[]
  }>(await c.get(`/api/v1/projects/${project}/items/${ref}/edges`))

describe('relate and render over the cookie API', () => {
  it('a human editor of A who reads B relates to billing:m<n>; the edge shows slug, handle and title', async () => {
    const dev = await s.login({ email: 'dev@example.com' })
    const res = await dev.post(`/api/v1/projects/acme/items/m${s.a1.number}/edges`, {
      kind: 'refines',
      to: `billing:m${s.b1.number}`,
    })
    expect(res.status).toBe(201)
    const out = (await edgesOf(dev, 'acme', `m${s.a1.number}`)).outgoing
    expect(out).toHaveLength(1)
    expect(out[0]?.other).toMatchObject({
      handle: `billing:m${s.b1.number}`,
      title: 'Invoice rounding secret title',
    })
    const [row] = await db().select().from(edges)
    expect(row).toMatchObject({
      projectId: s.acme.id,
      dstId: s.b1.id,
      dstProjectId: s.billing.id,
      dstRef: s.b1.id,
    })
  })

  it('an editor of A who is not a member of B cannot name the target, and conflicts_with is refused', async () => {
    const solo = await s.login({ email: 'solo@example.com' })
    const r = await solo.post(`/api/v1/projects/acme/items/m${s.a1.number}/edges`, {
      kind: 'refines',
      to: `billing:m${s.b1.number}`,
    })
    expect(r.status).toBe(404)
    const dev = await s.login({ email: 'dev@example.com' })
    const c = await dev.post(`/api/v1/projects/acme/items/m${s.a1.number}/edges`, {
      kind: 'conflicts_with',
      to: `billing:m${s.b1.number}`,
    })
    expect(c.status).toBe(400)
    expect(await json(c)).toMatchObject({ error: 'wrong_space' })
    expect(await db().select().from(edges)).toHaveLength(0)
  })

  it('writes nothing to the provider: no last_used_at, no revision, no audit row in billing', async () => {
    const dev = await s.login({ email: 'dev@example.com' })
    const before = await db().select().from(items).where(eq(items.id, s.b1.id))
    const billingAudit = () => db().select().from(auditLog).where(eq(auditLog.projectId, s.billing.id))
    const auditBefore = (await billingAudit()).length
    const res = await dev.post(`/api/v1/projects/acme/items/m${s.a1.number}/edges`, {
      kind: 'supports',
      to: `billing:m${s.b1.number}`,
    })
    expect(res.status).toBe(201)
    const after = await db().select().from(items).where(eq(items.id, s.b1.id))
    expect(after).toEqual(before)
    expect(await billingAudit()).toHaveLength(auditBefore)
    const mine = await db()
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.projectId, s.acme.id), eq(auditLog.action, 'edge.add')))
    expect(mine).toHaveLength(1)
    expect(mine[0]?.summary).toBe(`m${s.a1.number} supports a linked item`)
    expect(JSON.stringify(mine[0])).not.toContain('billing')
  })

  it('after a revoke the edge stays and renders "no access" without slug or title; relinking restores it', async () => {
    const dev = await s.login({ email: 'dev@example.com' })
    await dev.post(`/api/v1/projects/acme/items/m${s.a1.number}/edges`, {
      kind: 'refines',
      to: `billing:m${s.b1.number}`,
    })
    await setLink('revoked')
    const out = (await edgesOf(dev, 'acme', `m${s.a1.number}`)).outgoing
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ other: null, no_access: true })
    expect(out[0]).not.toHaveProperty('dst_ref')
    expect(JSON.stringify(out)).not.toMatch(/billing|rounding/i)
    // a reader who is not a member of billing sees the same with an active link
    await setLink('active')
    const solo = await s.login({ email: 'solo@example.com' })
    const hidden = (await edgesOf(solo, 'acme', `m${s.a1.number}`)).outgoing
    expect(hidden[0]).toMatchObject({ other: null, no_access: true })
    // the grant is back: the target is readable again
    const back = (await edgesOf(dev, 'acme', `m${s.a1.number}`)).outgoing
    expect(back[0]?.other?.handle).toBe(`billing:m${s.b1.number}`)
  })

  it('a deleted provider item or project leaves a dangling edge', async () => {
    const dev = await s.login({ email: 'dev@example.com' })
    await db()
      .insert(edges)
      .values({ projectId: s.acme.id, srcId: s.a1.id, kind: 'refines', dstRef: s.b1.id, dstId: s.b1.id })
    await purge((tx) => tx.delete(projects).where(eq(projects.id, s.billing.id)))
    const out = (await edgesOf(dev, 'acme', `m${s.a1.number}`)).outgoing
    expect(out[0]).toMatchObject({ other: null, dst_ref: s.b1.id })
    expect(out[0]).not.toHaveProperty('no_access')
  })
})

describe('backlinks on the provider, the provider veto and hard delete', () => {
  const relate = async () => {
    const dev = await s.login({ email: 'dev@example.com' })
    const r = await dev.post(`/api/v1/projects/acme/items/m${s.a1.number}/edges`, {
      kind: 'depends_on',
      to: `billing:m${s.b1.number}`,
    })
    expect(r.status).toBe(201)
    return dev
  }

  it('billing shows the backlink only to callers who can read acme', async () => {
    const dev = await relate()
    const seen = (await edgesOf(dev, 'billing', `m${s.b1.number}`)).incoming
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ kind: 'depends_on', foreign: true })
    expect(seen[0]?.other?.handle).toBe(`acme:m${s.a1.number}`)
    // an editor of billing who is not a member of acme sees nothing of it
    const bed = await s.login({ email: 'bed@example.com' })
    expect((await edgesOf(bed, 'billing', `m${s.b1.number}`)).incoming).toHaveLength(0)
    // a billing admin who is not a member of acme learns of it opaquely: id and kind, no slug, handle or title
    const bpa = await s.login({ email: 'bpa@example.com' })
    const opaque = (await edgesOf(bpa, 'billing', `m${s.b1.number}`)).incoming
    expect(opaque).toHaveLength(1)
    expect(opaque[0]).toMatchObject({ kind: 'depends_on', foreign: true, other: null, no_access: true })
    expect(JSON.stringify(opaque)).not.toMatch(/acme|Acme claim/)
    const root = await s.login({ email: 'root@example.com' })
    expect((await edgesOf(root, 'billing', `m${s.b1.number}`)).incoming).toHaveLength(1)
  })

  it('a provider admin removes an incoming foreign edge, audited in both projects; an editor cannot', async () => {
    await relate()
    // a billing admin who is not a member of acme finds the edge through the API alone
    const bpa = await s.login({ email: 'bpa@example.com' })
    const found = (await edgesOf(bpa, 'billing', `m${s.b1.number}`)).incoming
    expect(found).toHaveLength(1)
    const [edge] = await db().select().from(edges)
    expect(found[0]?.id).toBe(edge?.id)
    const bed = await s.login({ email: 'bed@example.com' })
    expect((await bed.delete(`/api/v1/projects/billing/edges/${edge?.id}`)).status).toBe(404)
    // the consumer's own route does not reach the edge of another project either
    const solo = await s.login({ email: 'solo@example.com' })
    expect((await solo.delete(`/api/v1/projects/billing/edges/${edge?.id}`)).status).toBe(404)
    expect(await db().select().from(edges)).toHaveLength(1)

    expect((await bpa.delete(`/api/v1/projects/billing/edges/${edge?.id}`)).status).toBe(204)
    expect(await db().select().from(edges)).toHaveLength(0)
    const inBilling = await db()
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.projectId, s.billing.id), eq(auditLog.action, 'edge.remove_incoming')))
    expect(inBilling).toHaveLength(1)
    expect(inBilling[0]?.summary).toContain(`acme:m${s.a1.number}`)
    const inAcme = await db()
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.projectId, s.acme.id), eq(auditLog.action, 'edge.remove')))
    expect(inAcme).toHaveLength(1)
    // acme's row names neither the provider's slug nor its user
    expect(inAcme[0]?.summary).toContain('an admin of the provider removed')
    expect(JSON.stringify(inAcme[0])).not.toContain('billing')
    expect(inAcme[0]?.actorUserId).toBeNull()
  })

  it('hard delete of the target removes the foreign edge and writes an audit row in acme', async () => {
    await relate()
    const bpa = await s.login({ email: 'bpa@example.com' })
    const res = await bpa.delete(`/api/v1/projects/billing/items/m${s.b1.number}?confirm=m${s.b1.number}`)
    expect(res.status).toBe(204)
    expect(await db().select().from(edges)).toHaveLength(0)
    const inAcme = await db()
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.projectId, s.acme.id), eq(auditLog.action, 'edge.remove')))
    expect(inAcme).toHaveLength(1)
    expect(inAcme[0]).toMatchObject({ itemId: s.a1.id })
    expect(inAcme[0]?.data).toMatchObject({ reason: 'target_deleted', provider_id: s.billing.id })
    expect(JSON.stringify(inAcme[0])).not.toContain('billing')
    expect(inAcme[0]?.actorUserId).toBeNull()
  })

  it('deleting the provider project audits the dangling relations in acme', async () => {
    await relate()
    const root = await s.login({ email: 'root@example.com' })
    expect((await root.delete(`/api/v1/projects/billing?confirm=billing`)).status).toBe(204)
    const inAcme = await db()
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.projectId, s.acme.id), eq(auditLog.action, 'edge.dangling')))
    expect(inAcme).toHaveLength(1)
    expect(JSON.stringify(inAcme[0])).not.toContain('billing')
    expect(inAcme[0]?.actorUserId).toBeNull()
    const [edge] = await db().select().from(edges)
    expect(edge).toMatchObject({ dstId: null, dstProjectId: null })
  })
})

type Graph = {
  nodes: { id: string; handle: string; project: string; ghost: boolean }[]
  edges: { id: string }[]
}

describe('graph visibility', () => {
  beforeEach(async () => {
    await db()
      .insert(edges)
      .values({ projectId: s.acme.id, srcId: s.a1.id, kind: 'refines', dstRef: s.b1.id, dstId: s.b1.id })
  })
  const graphOf = async (c: Client, project: string) =>
    json<Graph>(await c.get(`/api/v1/projects/${project}/graph`))

  it('a ghost of the provider shows for a reader of both projects and is dropped for anyone else', async () => {
    const dev = await s.login({ email: 'dev@example.com' })
    const g = await graphOf(dev, 'acme')
    expect(g.edges).toHaveLength(1)
    const ghost = g.nodes.find((n) => n.id === s.b1.id)
    expect(ghost).toMatchObject({ ghost: true, project: 'billing', handle: `billing:m${s.b1.number}` })
    const solo = await s.login({ email: 'solo@example.com' })
    const none = await graphOf(solo, 'acme')
    expect(none.edges).toHaveLength(0)
    expect(none.nodes.find((n) => n.id === s.b1.id)).toBeUndefined()
    // revoked: dropped for the reader too
    await setLink('revoked')
    const after = await graphOf(dev, 'acme')
    expect(after.edges).toHaveLength(0)
    expect(JSON.stringify(after)).not.toContain('Invoice rounding')
  })

  it('billing draws acme as a ghost backlink only for a member of acme or an instance admin', async () => {
    const dev = await s.login({ email: 'dev@example.com' })
    const seen = await graphOf(dev, 'billing')
    expect(seen.edges).toHaveLength(1)
    expect(seen.nodes.find((n) => n.id === s.a1.id)).toMatchObject({ ghost: true, project: 'acme' })
    const bpa = await s.login({ email: 'bpa@example.com' })
    expect((await graphOf(bpa, 'billing')).edges).toHaveLength(0)
    const root = await s.login({ email: 'root@example.com' })
    expect((await graphOf(root, 'billing')).edges).toHaveLength(1)
  })
})

describe('export and import', () => {
  const exportOf = async (c: Client, slug: string) => {
    const res = await c.get(`/api/v1/projects/${slug}/export`)
    expect(res.status).toBe(200)
    return new Uint8Array(await res.arrayBuffer())
  }

  it('a foreign ref is exported as the bare uuid: no slug, no title', async () => {
    // through relate, so the edge.add audit row exists and goes out with the history
    const dev = await s.login({ email: 'dev@example.com' })
    const r = await dev.post(`/api/v1/projects/acme/items/m${s.a1.number}/edges`, {
      kind: 'refines',
      to: `billing:m${s.b1.number}`,
    })
    expect(r.status).toBe(201)
    const root = await s.login({ email: 'root@example.com' })
    const zip = await exportOf(root, 'acme')
    const files = readZip(zip, () => true)
    const text = [...files.values()].map((b) => new TextDecoder().decode(b)).join('\n')
    expect(text).toContain(s.b1.id)
    expect(text).not.toContain('Invoice rounding secret title')
    expect(text).not.toMatch(/billing/)
  })

  it('re-resolves on import into a project with an active link, stays dangling without one', async () => {
    await db()
      .insert(edges)
      .values({ projectId: s.acme.id, srcId: s.a1.id, kind: 'refines', dstRef: s.b1.id, dstId: s.b1.id })
    const root = await s.login({ email: 'root@example.com' })
    const zip = await exportOf(root, 'acme')
    const linked = await createProject(db(), { slug: 'linked-copy' })
    const plain = await createProject(db(), { slug: 'plain-copy' })
    await db()
      .insert(projectLinks)
      .values({ consumerId: linked.id, providerId: s.billing.id, status: 'active', approvedAt: new Date() })
    for (const slug of ['linked-copy', 'plain-copy']) {
      const form = new FormData()
      form.set('file', new File([zip as Uint8Array<ArrayBuffer>], 'a.zip', { type: 'application/zip' }))
      form.set('remap_ids', 'true')
      const res = await s.app.request(`${TEST_ORIGIN}/api/v1/projects/${slug}/import`, {
        method: 'POST',
        headers: { origin: TEST_ORIGIN, cookie: root.cookieHeader() ?? '' },
        body: form,
      })
      expect(res.status, await res.clone().text()).toBe(200)
    }
    const copied = async (projectId: string) =>
      (await db().select().from(edges).where(eq(edges.projectId, projectId)))[0]
    expect(await copied(linked.id)).toMatchObject({ dstId: s.b1.id, dstProjectId: s.billing.id })
    expect(await copied(plain.id)).toMatchObject({ dstId: null })
  })

  it('an importer who cannot read the provider gets the edge dangling, even through an active link', async () => {
    await db()
      .insert(edges)
      .values({ projectId: s.acme.id, srcId: s.a1.id, kind: 'refines', dstRef: s.b1.id, dstId: s.b1.id })
    const root = await s.login({ email: 'root@example.com' })
    const zip = await exportOf(root, 'acme')
    const outsider = await createUser(db(), { email: 'outsider@example.com' }) // admin of its copy, not in billing
    const member = await createUser(db(), { email: 'member@example.com' }) // admin of its copy, member of billing
    await addMember(db(), s.billing.id, member.id, 'viewer')
    const importAs = async (who: typeof outsider, slug: string) => {
      const copy = await createProject(db(), { slug })
      await db()
        .insert(projectLinks)
        .values({ consumerId: copy.id, providerId: s.billing.id, status: 'active', approvedAt: new Date() })
      await addMember(db(), copy.id, who.id, 'admin')
      const c = await s.login({ email: who.email })
      const form = new FormData()
      form.set('file', new File([zip as Uint8Array<ArrayBuffer>], 'a.zip', { type: 'application/zip' }))
      form.set('remap_ids', 'true')
      const res = await s.app.request(`${TEST_ORIGIN}/api/v1/projects/${slug}/import`, {
        method: 'POST',
        headers: { origin: TEST_ORIGIN, cookie: c.cookieHeader() ?? '' },
        body: form,
      })
      expect(res.status, await res.clone().text()).toBe(200)
      return (await db().select().from(edges).where(eq(edges.projectId, copy.id)))[0]
    }
    expect(await importAs(outsider, 'copy-outsider')).toMatchObject({ dstId: null })
    expect(await importAs(member, 'copy-member')).toMatchObject({ dstId: s.b1.id })
  })
})
