/**
 * Search across links (docs/design/project-links.md section 5b): own, shared and linked scopes each under their
 * own embedding model, the cosine floor and the one-third cap of foreign hits, the `project` parameter, the
 * egress rule for a provider that differs, a revoked link, a user who is not a member of the provider, and the
 * provider's request-log row without the query. The MCP endpoint in-process on the test database.
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { eq, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { pino } from 'pino'
import { afterEach, describe, expect, it } from 'vitest'
import { testDb } from '../../../test/db.js'
import {
  addMember,
  createItem,
  createProject,
  createToken,
  createUser,
  type ItemOpts,
} from '../../../test/factories.js'
import { TEST_ORIGIN, testConfig } from '../../../test/http.js'
import { FakeEmbeddingProvider, StaticEmbeddingRegistry } from '../../../test/ports.js'
import { createAppModules } from '../../app.js'
import { projectLinks, requestLog } from '../../db/schema.js'
import { withTx } from '../../lib/db.js'
import type { EmbeddingProvider } from '../../ports.js'
import { createRuntime } from '../../runtime.js'
import type { AppEnv } from '../../types.js'
import { createMcpModule, type McpModule } from './index.js'

const db = () => testDb()
const open: { close(): Promise<void> }[] = []
const modules: McpModule[] = []

afterEach(async () => {
  for (const c of open.splice(0)) await c.close().catch(() => {})
  for (const m of modules.splice(0)) m.close()
})

/** A remote model of another provider (`ollama`, `voyage`) over the fake embedder, counting the queries it gets. */
class RemoteFake implements EmbeddingProvider {
  readonly kind = 'ollama' as const
  readonly remote = true
  readonly hostClass = 'builtin' as const
  readonly variant = ''
  readonly tag: string
  queries = 0
  readonly #inner: FakeEmbeddingProvider
  constructor(
    readonly name: string,
    readonly model: string,
    readonly dims: number,
  ) {
    this.#inner = new FakeEmbeddingProvider({ dims })
    this.tag = `${name}:${model}/${dims}`
  }
  get maxInputTokens() {
    return this.#inner.maxInputTokens
  }
  get batch() {
    return this.#inner.batch
  }
  get coldTimeoutMs() {
    return this.#inner.coldTimeoutMs
  }
  get testTimeoutMs() {
    return this.#inner.testTimeoutMs
  }
  timeoutMs(n: number) {
    return this.#inner.timeoutMs(n)
  }
  ready() {
    return this.#inner.ready()
  }
  countTokens(t: string) {
    return this.#inner.countTokens(t)
  }
  async embedQuery(t: string) {
    this.queries++
    return this.#inner.vector(t)
  }
  embedPassages(texts: string[]) {
    return this.#inner.embedPassages(texts)
  }
}

const STRONG = 'invoice rounding half up'

async function setup() {
  const config = testConfig()
  const local = new FakeEmbeddingProvider()
  const localOther = new FakeEmbeddingProvider({ model: 'fake/other', dims: 256 })
  const ollama = new RemoteFake('ollama', 'fakeb', 128)
  const voyage = new RemoteFake('voyage', 'fakec', 192)
  const rt = createRuntime(
    { config, logger: pino({ level: 'silent' }), db: db() },
    {
      embeddings: new StaticEmbeddingRegistry(local, [localOther, ollama, voyage]),
      scheduler: { instanceId: 'it:linked-search' },
    },
  )
  const mods = createAppModules(rt.deps, { scheduler: rt.scheduler, search: rt.search })
  const mcp = createMcpModule(
    rt.deps,
    { items: mods.items.items, search: mods.search.search, context: mods.search.context },
    { sweepMs: null },
  )
  modules.push(mcp)
  const app = new Hono<AppEnv>().route('/p/:slug/mcp', mcp.routes)
  const search = mods.search.search

  await createProject(db(), { kind: 'shared', embeddingModel: local.tag })
  const acme = await createProject(db(), { slug: 'acme', embeddingModel: local.tag })
  const billing = await createProject(db(), { slug: 'billing', embeddingModel: ollama.tag })
  const ledger = await createProject(db(), { slug: 'ledger', embeddingModel: localOther.tag })
  const crm = await createProject(db(), { slug: 'crm', embeddingModel: voyage.tag })
  const old = await createProject(db(), { slug: 'old', embeddingModel: local.tag })

  const dev = await createUser(db(), { email: 'dev@example.com' })
  const solo = await createUser(db(), { email: 'solo@example.com' })
  for (const p of [acme, billing, ledger, crm, old]) await addMember(db(), p.id, dev.id, 'editor')
  await addMember(db(), acme.id, solo.id, 'editor')
  await addMember(db(), ledger.id, solo.id, 'viewer')
  const link = (providerId: string, status: 'active' | 'revoked', ack = false, ackProvider = 'ollama') =>
    db()
      .insert(projectLinks)
      .values({
        consumerId: acme.id,
        providerId,
        status,
        embeddingEgressAck: ack,
        embeddingEgressProvider: ack ? ackProvider : null,
        approvedAt: new Date(),
        ...(status === 'revoked' ? { revokedAt: new Date() } : {}),
      })
      .returning()
      .then((r) => r[0] as typeof projectLinks.$inferSelect)
  const links = {
    billing: await link(billing.id, 'active', true),
    ledger: await link(ledger.id, 'active'),
    crm: await link(crm.id, 'active'),
    old: await link(old.id, 'revoked'),
  }

  // createItem + the write path's chunk indexing, under the project's own model
  const add = async (opts: ItemOpts) => {
    const item = await createItem(db(), opts)
    const prepared = await mods.search.search.prepareChunks({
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
  const tokens = {
    dev: await createToken(db(), { projectId: acme.id, userId: dev.id }),
    solo: await createToken(db(), { projectId: acme.id, userId: solo.id }),
  }
  const connect = async (token: string) => {
    const transport = new StreamableHTTPClientTransport(new URL(`${TEST_ORIGIN}/p/acme/mcp`), {
      fetch: async (url, init) => app.request(String(url), init),
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    })
    const client = new Client({ name: 'claude-code', version: '2.1.303' })
    await client.connect(transport)
    open.push(client)
    return client
  }
  return { acme, billing, ledger, crm, old, links, add, tokens, connect, ollama, voyage }
}

async function call(client: Client, args: Record<string, unknown>) {
  const r = (await client.callTool({ name: 'spoor_search', arguments: args })) as {
    content: { text: string }[]
    isError?: boolean
  }
  return { text: r.content[0]?.text ?? '', isError: r.isError === true }
}

const lines = (text: string) => text.split('\n')

describe('spoor_search across linked projects', () => {
  it('finds own and linked hits, each under its own model, with the slug prefix and the banner', async () => {
    const s = await setup()
    const own = await s.add({ projectId: s.acme.id, title: STRONG })
    const b = await s.add({ projectId: s.billing.id, title: STRONG, provenance: 'agent' })
    const l = await s.add({ projectId: s.ledger.id, title: STRONG })
    const c = await s.connect(s.tokens.dev.secret)
    const r = await call(c, { query: STRONG })
    expect(r.isError, r.text).toBe(false)
    expect(r.text).toContain(`m${own.number} r1`)
    // `~` marks an agent-written foreign item as it does an own one
    expect(r.text).toContain(`billing:m${b.number}~ r1`)
    expect(r.text).toContain(`ledger:m${l.number} r1`)
    expect(r.text).toContain('note: Read-only reference from linked project billing')
    expect(r.text).toContain('note: Read-only reference from linked project ledger')
    expect(r.text).not.toContain('crm:m')
  })

  it('applies a relevance floor per foreign scope: a weak foreign hit is dropped, a weak own hit is not', async () => {
    const s = await setup()
    const weakText = 'invoice archive policy for retention of scanned paper documents and receipts'
    const weakOwn = await s.add({ projectId: s.acme.id, title: weakText })
    const weakB = await s.add({ projectId: s.billing.id, title: weakText })
    const strongB = await s.add({ projectId: s.billing.id, title: STRONG })
    const c = await s.connect(s.tokens.dev.secret)
    const r = await call(c, { query: STRONG })
    expect(r.text).toContain(`billing:m${strongB.number} `)
    expect(r.text).not.toContain(`billing:m${weakB.number} `)
    expect(r.text).toContain(`m${weakOwn.number} r1`)
  })

  it('caps foreign hits at a third of the list, but not under an explicit project', async () => {
    const s = await setup()
    for (let i = 0; i < 4; i++) {
      await s.add({ projectId: s.billing.id, title: STRONG, body: `variant ${i}` })
      await s.add({ projectId: s.ledger.id, title: STRONG, body: `variant ${i}` })
    }
    await s.add({ projectId: s.acme.id, title: STRONG })
    const c = await s.connect(s.tokens.dev.secret)
    const def = await call(c, { query: STRONG, limit: 6 })
    expect(lines(def.text).filter((l) => /^(billing|ledger):m\d+/.test(l))).toHaveLength(2)
    const one = await call(c, { query: STRONG, limit: 1 })
    // floor(1 / 3) = 0: below a limit of 3 no foreign hit is returned, however strong
    expect(lines(one.text).filter((l) => /^(billing|ledger):m\d+/.test(l))).toHaveLength(0)
    const two = await call(c, { query: STRONG, limit: 2 })
    expect(lines(two.text).filter((l) => /^(billing|ledger):m\d+/.test(l))).toHaveLength(0)
    const three = await call(c, { query: STRONG, limit: 3 })
    expect(lines(three.text).filter((l) => /^(billing|ledger):m\d+/.test(l))).toHaveLength(1)
    const narrowed = await call(c, { query: STRONG, limit: 6, project: 'billing' })
    expect(lines(narrowed.text).filter((l) => /^billing:m\d+/.test(l))).toHaveLength(4)
  })

  it('project narrows to one linked project or to own, and refuses any other slug alike', async () => {
    const s = await setup()
    const own = await s.add({ projectId: s.acme.id, title: STRONG })
    const b = await s.add({ projectId: s.billing.id, title: STRONG })
    const l = await s.add({ projectId: s.ledger.id, title: STRONG })
    const c = await s.connect(s.tokens.dev.secret)
    const onlyB = await call(c, { query: STRONG, project: 'billing' })
    expect(onlyB.text).toContain(`billing:m${b.number} `)
    expect(onlyB.text).not.toContain(`ledger:m${l.number}`)
    expect(onlyB.text).not.toMatch(new RegExp(`^m${own.number} `, 'm'))
    const onlyOwn = await call(c, { query: STRONG, project: 'own' })
    expect(onlyOwn.text).toMatch(new RegExp(`^m${own.number} `, 'm'))
    expect(onlyOwn.text).not.toContain('billing:')
    expect(onlyOwn.text).not.toContain('ledger:')
    // unknown, revoked and never linked: the same refusal
    const refusals = await Promise.all(
      ['nothere', 'old', 'shared'].map((project) => call(c, { query: STRONG, project })),
    )
    for (const r of refusals) {
      expect(r.isError).toBe(true)
      expect(r.text).toContain('ERR not_found')
    }
    expect(new Set(refusals.map((r) => r.text.replace(/"[^"]*"/, '"x"'))).size).toBe(1)
  })

  it('leaves a provider that differs out of default search without the acknowledgement, and says why on project=', async () => {
    const s = await setup()
    const k = await s.add({ projectId: s.crm.id, title: STRONG })
    const c = await s.connect(s.tokens.dev.secret)
    const def = await call(c, { query: STRONG })
    expect(def.text).not.toContain('crm:m')
    expect(def.text).toContain('linked project crm is left out of search')
    const kw = await call(c, { query: STRONG, project: 'crm' })
    expect(kw.text).toContain('linked project crm is excluded from vector search')
    expect(kw.text).toContain('no embedding egress acknowledgement')
    // keyword matching still runs: no text leaves the server
    expect(kw.text).toContain(`crm:m${k.number} `)
    // the consumer's query text never went to the provider's model, in either call
    expect(s.voyage.queries).toBe(0)
  })

  it('searches that provider by vector once the link carries the acknowledgement', async () => {
    const s = await setup()
    const k = await s.add({ projectId: s.crm.id, title: STRONG })
    await db()
      .update(projectLinks)
      .set({ embeddingEgressAck: true, embeddingEgressProvider: 'voyage' })
      .where(eq(projectLinks.id, s.links.crm.id))
    const c = await s.connect(s.tokens.dev.secret)
    const r = await call(c, { query: STRONG })
    expect(r.text).toContain(`crm:m${k.number} `)
    expect(r.text).not.toContain('left out of search')
    expect(s.voyage.queries).toBe(1)
  })

  it('an acknowledgement given for another provider does not count', async () => {
    const s = await setup()
    const k = await s.add({ projectId: s.crm.id, title: STRONG })
    // acknowledged while the provider was `ollama`; crm now embeds with `voyage`
    await db()
      .update(projectLinks)
      .set({ embeddingEgressAck: true, embeddingEgressProvider: 'ollama' })
      .where(eq(projectLinks.id, s.links.crm.id))
    const c = await s.connect(s.tokens.dev.secret)
    const def = await call(c, { query: STRONG })
    expect(def.text).not.toContain('crm:m')
    expect(def.text).toContain('linked project crm is left out of search')
    const kw = await call(c, { query: STRONG, project: 'crm' })
    expect(kw.text).toContain('excluded from vector search')
    expect(kw.text).toContain(`crm:m${k.number} `)
    // a bare boolean from before the provider was recorded counts for nothing either
    await db()
      .update(projectLinks)
      .set({ embeddingEgressProvider: null })
      .where(eq(projectLinks.id, s.links.crm.id))
    expect((await call(c, { query: STRONG })).text).toContain('linked project crm is left out of search')
    expect(s.voyage.queries).toBe(0)
  })

  it('needs no acknowledgement for a provider that is the same or does not leave the server', async () => {
    const s = await setup()
    const l = await s.add({ projectId: s.ledger.id, title: STRONG })
    const c = await s.connect(s.tokens.dev.secret)
    const r = await call(c, { query: STRONG })
    expect(r.text).toContain(`ledger:m${l.number} `)
    expect(r.text).not.toContain('linked project ledger is left out')
    expect(r.text).not.toContain('linked project billing is left out')
  })

  it('a link revoked between two calls stops working on the next one', async () => {
    const s = await setup()
    const b = await s.add({ projectId: s.billing.id, title: STRONG })
    const c = await s.connect(s.tokens.dev.secret)
    expect((await call(c, { query: STRONG })).text).toContain(`billing:m${b.number} `)
    await db().update(projectLinks).set({ status: 'revoked' }).where(eq(projectLinks.id, s.links.billing.id))
    const after = await call(c, { query: STRONG })
    expect(after.text).not.toContain('billing:')
    const named = await call(c, { query: STRONG, project: 'billing' })
    expect(named.isError).toBe(true)
    expect(named.text).toContain('ERR not_found')
  })

  it('a user who is not a member of the provider does not reach it', async () => {
    const s = await setup()
    const b = await s.add({ projectId: s.billing.id, title: STRONG })
    const l = await s.add({ projectId: s.ledger.id, title: STRONG })
    const c = await s.connect(s.tokens.solo.secret)
    const r = await call(c, { query: STRONG })
    expect(r.text).not.toContain(`billing:m${b.number}`)
    expect(r.text).toContain(`ledger:m${l.number} `)
    const named = await call(c, { query: STRONG, project: 'billing' })
    expect(named.isError).toBe(true)
    expect(named.text).toContain('ERR not_found')
  })

  it('does not list library pages or skills of a provider, and touches no foreign row', async () => {
    const s = await setup()
    const lib = await s.add({ projectId: s.billing.id, space: 'library', title: STRONG })
    const mem = await s.add({ projectId: s.billing.id, title: STRONG })
    const c = await s.connect(s.tokens.dev.secret)
    const r = await call(c, { query: STRONG, project: 'billing' })
    expect(r.text).toContain(`billing:m${mem.number} `)
    expect(r.text).not.toContain(`billing:L${lib.number}`)
    const asked = await call(c, { query: STRONG, project: 'billing', space: 'library' })
    expect(asked.text).toContain('0 results')
    expect(asked.text).toContain('by handle only')
    const used = await db().execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM items WHERE project_id = ${s.billing.id} AND last_used_at IS NOT NULL`,
    )
    expect(used.rows[0]?.n).toBe(0)
  })

  it('logs the search in the consumer with the query and in the provider without it', async () => {
    const s = await setup()
    const b = await s.add({ projectId: s.billing.id, title: STRONG })
    const c = await s.connect(s.tokens.dev.secret)
    await call(c, { query: STRONG, project: 'billing' })
    const mine = (await db().select().from(requestLog).where(eq(requestLog.projectId, s.acme.id))).filter(
      (r) => r.operation === 'spoor_search',
    )
    expect(mine).toHaveLength(1)
    expect(mine[0]).toMatchObject({ query: STRONG, handles: [`billing:m${b.number}`] })
    const theirs = await db().select().from(requestLog).where(eq(requestLog.projectId, s.billing.id))
    expect(theirs).toHaveLength(1)
    expect(theirs[0]).toMatchObject({
      operation: 'spoor_search',
      handles: [`m${b.number}`],
      outcome: 'ok',
      actorUserId: null,
      tokenId: null,
      tokenName: null,
      clientName: null,
      query: null,
      space: null,
      memoryType: null,
      data: { linked_from: 'acme' },
    })
    expect(theirs[0]?.actorLabel).toBe('linked:acme')
    expect(JSON.stringify(theirs[0])).not.toContain(STRONG)
    // a search that did not reach a provider (own only) writes nothing there
    await call(c, { query: STRONG, project: 'own' })
    expect(await db().select().from(requestLog).where(eq(requestLog.projectId, s.billing.id))).toHaveLength(1)
    // nor does the project that was left out for egress
    await call(c, { query: STRONG })
    expect(await db().select().from(requestLog).where(eq(requestLog.projectId, s.crm.id))).toHaveLength(0)
  })
})
