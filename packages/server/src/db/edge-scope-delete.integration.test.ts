// The edge scope trigger and deletes of many items at once (data-model.md section 3, migration 0024). The
// foreign-key actions of one DELETE run after all its rows are gone, in row order: an edge whose target's SET NULL
// runs before its source's cascade is updated while its source is already missing. Edges in both directions make
// this independent of the plan: whichever of two items goes first, one edge has its target deleted first.
import { eq, sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { testDb } from '../../test/db.js'
import { addMember, createAdmin, createItem, createProject, DEFAULT_PASSWORD } from '../../test/factories.js'
import { loginAs, testApp } from '../../test/http.js'
import { allowPurge } from '../lib/db.js'
import { edges, items, projectLinks, projects } from './schema.js'

const db = () => testDb()

/** A project with edges both ways between a and b, a chain c → d → e → f. g has no edges. */
async function graph(slug: string) {
  const p = await createProject(db(), { slug })
  const it = async () => (await createItem(db(), { projectId: p.id })).id
  const [a, b, c, d, e, f, g] = [
    await it(),
    await it(),
    await it(),
    await it(),
    await it(),
    await it(),
    await it(),
  ]
  const edge = (src: string, kind: 'refines' | 'supports' | 'depends_on', dst: string) => ({
    projectId: p.id,
    srcId: src,
    kind,
    dstRef: dst,
    dstId: dst,
  })
  await db()
    .insert(edges)
    .values([
      edge(a, 'refines', b),
      edge(b, 'supports', a),
      edge(c, 'depends_on', d),
      edge(d, 'depends_on', e),
      edge(e, 'depends_on', f),
      edge(f, 'refines', c), // closes the chain into a cycle
    ])
  return { p, ids: { a, b, c, d, e, f, g } }
}

describe('deleting many items with edges between them', () => {
  it('the edges of the table have no deferred foreign keys (the trigger reasoning of 0024 relies on it)', async () => {
    const r = await db().execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid = 'edges'::regclass AND condeferrable`,
    )
    expect(r.rows[0]?.n).toBe(0)
  })

  it('DELETE FROM items WHERE project_id (the bulk delete of a project restore) succeeds in any row order', async () => {
    const { p } = await graph('acme')
    const other = await graph('billing')
    await db().transaction(async (tx) => {
      await allowPurge(tx)
      await tx.execute(sql`DELETE FROM items WHERE project_id = ${p.id}`)
    })
    expect(await db().select().from(items).where(eq(items.projectId, p.id))).toHaveLength(0)
    expect(await db().select().from(edges).where(eq(edges.projectId, p.id))).toHaveLength(0)
    expect(await db().select().from(edges).where(eq(edges.projectId, other.p.id))).toHaveLength(6)
  })

  it('a delete of some of the items, then of the rest (a two-way pair, then a cycle)', async () => {
    const { p, ids } = await graph('acme')
    const order = Object.values(ids)
    // the two-way pair first, then the chain cycle and a lone item: each delete holds a target and its source
    for (const list of [order.slice(0, 2), order.slice(2).reverse()]) {
      await db().transaction(async (tx) => {
        await allowPurge(tx)
        const values = sql.join(
          list.map((id, i) => sql`(${id}::uuid, ${i})`),
          sql`, `,
        )
        await tx.execute(sql`DELETE FROM items i USING (VALUES ${values}) v(id, n) WHERE i.id = v.id`)
      })
    }
    expect(await db().select().from(items).where(eq(items.projectId, p.id))).toHaveLength(0)
    expect(await db().select().from(edges)).toHaveLength(0)
  })

  it('an inbound edge from another project dangles: dst_id NULL, dst_project_id kept', async () => {
    const { p, ids } = await graph('acme')
    const q = await createProject(db(), { slug: 'billing' })
    const x = await createItem(db(), { projectId: q.id })
    // an active link from billing (consumer) to acme (provider) lets the edge in (the 0018 rule)
    await db().insert(projectLinks).values({ consumerId: q.id, providerId: p.id, status: 'active' })
    await db()
      .insert(edges)
      .values({ projectId: q.id, srcId: x.id, kind: 'refines', dstRef: ids.a, dstId: ids.a })
    await db().transaction(async (tx) => {
      await allowPurge(tx)
      await tx.execute(sql`DELETE FROM items WHERE project_id = ${p.id}`)
    })
    const [left] = await db().select().from(edges)
    expect(left).toMatchObject({ srcId: x.id, dstId: null, dstProjectId: p.id })
  })

  it('DELETE /api/v1/projects/:slug removes a project whose items point at each other', async () => {
    const { app } = testApp()
    const admin = await createAdmin(db(), { email: 'admin@example.com' })
    const ia = await loginAs(app, admin.email, DEFAULT_PASSWORD)
    const { p } = await graph('acme')
    await addMember(db(), p.id, admin.id, 'admin')
    expect((await ia.delete('/api/v1/projects/acme?confirm=acme')).status).toBe(204)
    expect(await db().select().from(projects).where(eq(projects.id, p.id))).toHaveLength(0)
    expect(await db().select().from(edges)).toHaveLength(0)
  })

  it('still refuses an edge whose source is missing, and re-pointing src_id or project_id elsewhere', async () => {
    const { p, ids } = await graph('acme')
    const q = await createProject(db(), { slug: 'billing' })
    const y = await createItem(db(), { projectId: q.id })
    const missing = '00000000-0000-4000-8000-000000000000'
    const code = async (run: () => Promise<unknown>) => {
      try {
        await run()
        return 'ok'
      } catch (e) {
        const err = e as { code?: string; cause?: { code?: string } }
        return err.cause?.code ?? err.code
      }
    }
    expect(
      await code(() =>
        db()
          .insert(edges)
          .values({ projectId: p.id, srcId: missing, kind: 'refines', dstRef: 'x', dstId: ids.a }),
      ),
    ).toBe('P0002')
    expect(await code(() => db().update(edges).set({ srcId: missing }).where(eq(edges.srcId, ids.a)))).toBe(
      'P0002',
    )
    expect(await code(() => db().update(edges).set({ srcId: y.id }).where(eq(edges.srcId, ids.a)))).toBe(
      'P0002',
    )
    expect(await code(() => db().update(edges).set({ projectId: q.id }).where(eq(edges.srcId, ids.a)))).toBe(
      'P0002',
    )
  })
})
