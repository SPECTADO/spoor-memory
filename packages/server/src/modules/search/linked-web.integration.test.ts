/**
 * The cookie routes of linked projects (docs/design/project-links.md sections 5b and 9): `GET /projects/:slug/search`
 * over own, `_shared` and the providers the member also belongs to (same floor, cap and labelling as the MCP search),
 * its `project` filter, and the read-only list `GET /projects/:slug/linked`. The real search service on the test
 * database, the cookie app in-process.
 */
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
import { projectLinks } from '../../db/schema.js'
import { withTx } from '../../lib/db.js'
import { createRuntime } from '../../runtime.js'

const db = () => testDb()
const STRONG = 'invoice rounding half up'

interface Hit {
  item: { handle: string; project: string; title: string }
  score: number
}

async function setup() {
  const local = new FakeEmbeddingProvider()
  const rt = createRuntime(
    { config: testConfig(), logger: pino({ level: 'silent' }), db: db() },
    { embeddings: new StaticEmbeddingRegistry(local), scheduler: { instanceId: 'it:linked-web' } },
  )
  const { app } = testApp({ ports: rt.deps.ports })
  const search = rt.deps.ports.search
  await createProject(db(), { kind: 'shared', embeddingModel: local.tag })
  const acme = await createProject(db(), { slug: 'acme', embeddingModel: local.tag })
  const billing = await createProject(db(), {
    slug: 'billing',
    name: 'Billing service',
    embeddingModel: local.tag,
  })
  const ledger = await createProject(db(), { slug: 'ledger', name: 'Ledger', embeddingModel: local.tag })
  const old = await createProject(db(), { slug: 'old', embeddingModel: local.tag })
  const dev = await createUser(db(), { email: 'dev@example.com' }) // member of all
  const solo = await createUser(db(), { email: 'solo@example.com' }) // member of acme and ledger only
  const root = await createAdmin(db(), { email: 'root@example.com' })
  for (const p of [acme, billing, ledger, old]) await addMember(db(), p.id, dev.id, 'editor')
  await addMember(db(), acme.id, solo.id, 'editor')
  await addMember(db(), ledger.id, solo.id, 'viewer')
  const link = (providerId: string, status: 'active' | 'revoked', writeMode: 'none' | 'propose' = 'none') =>
    db()
      .insert(projectLinks)
      .values({
        consumerId: acme.id,
        providerId,
        status,
        writeMode,
        approvedAt: new Date(),
        ...(status === 'revoked' ? { revokedAt: new Date() } : {}),
      })
  await link(billing.id, 'active', 'propose')
  await link(ledger.id, 'active')
  await link(old.id, 'revoked')
  const add = async (opts: ItemOpts) => {
    const item = await createItem(db(), opts)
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
    return item
  }
  const login = (email: string) => loginAs(app, email, DEFAULT_PASSWORD)
  return { acme, billing, ledger, root, add, login }
}

const hits = async (c: Awaited<ReturnType<typeof loginAs>>, qs: string) => {
  const res = await c.get(`/api/v1/projects/acme/search?q=${encodeURIComponent(STRONG)}${qs}`)
  return { status: res.status, body: await json<{ items: Hit[]; notes: string[] }>(res) }
}

describe('web search across linked projects', () => {
  it('a member of both projects sees linked hits with the slug prefix, and can narrow with project', async () => {
    const s = await setup()
    const own = await s.add({ projectId: s.acme.id, title: STRONG })
    const b = await s.add({ projectId: s.billing.id, title: STRONG })
    const l = await s.add({ projectId: s.ledger.id, title: STRONG })
    const dev = await s.login('dev@example.com')
    const all = await hits(dev, '')
    expect(all.status).toBe(200)
    const handles = all.body.items.map((h) => h.item.handle)
    expect(handles).toContain(`m${own.number}`)
    expect(handles).toContain(`billing:m${b.number}`)
    expect(handles).toContain(`ledger:m${l.number}`)
    expect(all.body.items.find((h) => h.item.handle === `billing:m${b.number}`)?.item.project).toBe('billing')

    const onlyB = await hits(dev, '&project=billing')
    expect(onlyB.body.items.map((h) => h.item.handle)).toEqual([`billing:m${b.number}`])
    const onlyOwn = await hits(dev, '&project=own')
    expect(onlyOwn.body.items.map((h) => h.item.handle)).toEqual([`m${own.number}`])
  })

  it('a member of acme who is not a member of the provider gets nothing from it, and the same 404 as an unknown slug', async () => {
    const s = await setup()
    await s.add({ projectId: s.billing.id, title: STRONG })
    const l = await s.add({ projectId: s.ledger.id, title: STRONG })
    const solo = await s.login('solo@example.com')
    const all = await hits(solo, '')
    expect(all.body.items.map((h) => h.item.handle)).toEqual([`ledger:m${l.number}`])
    const named = await hits(solo, '&project=billing')
    const unknown = await hits(solo, '&project=nothere')
    const revoked = await hits(solo, '&project=old')
    expect(named.status).toBe(404)
    expect(unknown.status).toBe(404)
    expect(revoked.status).toBe(404)
  })

  it('caps foreign hits at floor(limit / 3), but not under an explicit project', async () => {
    const s = await setup()
    for (let i = 0; i < 4; i++) {
      await s.add({ projectId: s.billing.id, title: STRONG, body: `variant ${i}` })
      await s.add({ projectId: s.acme.id, title: STRONG, body: `own variant ${i}` })
    }
    const dev = await s.login('dev@example.com')
    const foreign = (r: Awaited<ReturnType<typeof hits>>) =>
      r.body.items.filter((h) => h.item.handle.startsWith('billing:')).length
    expect(foreign(await hits(dev, '&limit=2'))).toBe(0)
    expect(foreign(await hits(dev, '&limit=3'))).toBeLessThanOrEqual(1)
    expect(foreign(await hits(dev, '&limit=6'))).toBeLessThanOrEqual(2)
    expect(foreign(await hits(dev, '&limit=6&project=billing'))).toBe(4)
  })

  it('drops a weak foreign hit (the floor) and never lists library pages of a provider', async () => {
    const s = await setup()
    const weak = await s.add({
      projectId: s.billing.id,
      title: 'invoice archive policy for retention of scanned paper documents and receipts',
    })
    const lib = await s.add({ projectId: s.billing.id, space: 'library', title: STRONG })
    const dev = await s.login('dev@example.com')
    const all = (await hits(dev, '')).body.items.map((h) => h.item.handle)
    expect(all).not.toContain(`billing:m${weak.number}`)
    expect(all.join(' ')).not.toContain(`billing:L${lib.number}`)
  })
})

describe('GET /projects/:slug/linked', () => {
  it('lists the active links with readable true only for a member of the provider', async () => {
    const s = await setup()
    const dev = await s.login('dev@example.com')
    const solo = await s.login('solo@example.com')
    const root = await s.login('root@example.com')
    type Body = { linked: { slug: string; name: string; write_mode: string; readable: boolean }[] }
    const devBody = await json<Body>(await dev.get('/api/v1/projects/acme/linked'))
    expect(devBody.linked).toEqual([
      { slug: 'billing', name: 'Billing service', write_mode: 'propose', readable: true },
      { slug: 'ledger', name: 'Ledger', write_mode: 'none', readable: true },
    ])
    const soloBody = await json<Body>(await solo.get('/api/v1/projects/acme/linked'))
    expect(soloBody.linked.map((l) => [l.slug, l.readable])).toEqual([
      ['billing', false],
      ['ledger', true],
    ])
    // an instance admin counts as a member of every project
    const rootBody = await json<Body>(await root.get('/api/v1/projects/acme/linked'))
    expect(rootBody.linked.every((l) => l.readable)).toBe(true)
    // billing consumes nothing
    const none = await json<Body>(await dev.get('/api/v1/projects/billing/linked'))
    expect(none.linked).toEqual([])
    expect(s.billing.id).toBeTruthy()
  })

  it('needs membership: a stranger gets 404', async () => {
    await setup()
    await createUser(db(), { email: 'out@example.com' })
    const out = await loginAs(testApp().app, 'out@example.com', DEFAULT_PASSWORD)
    expect((await out.get('/api/v1/projects/acme/linked')).status).toBe(404)
  })
})
