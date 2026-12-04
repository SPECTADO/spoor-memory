/**
 * The digest across links (docs/design/project-links.md section 5c): the Linked projects section, the budget, which
 * foreign items may enter `## Relevant` (human-reviewed, above the floor, from a scope the egress rule allows), the
 * link revoked between two calls, and prompt recall staying project-only. The MCP endpoint in-process.
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { estimateTokens } from '@spoor/shared'
import { eq } from 'drizzle-orm'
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
  const ollama = new RemoteFake('ollama', 'fakeb', 128)
  const voyage = new RemoteFake('voyage', 'fakec', 192)
  const rt = createRuntime(
    { config, logger: pino({ level: 'silent' }), db: db() },
    {
      embeddings: new StaticEmbeddingRegistry(local, [ollama, voyage]),
      scheduler: { instanceId: 'it:linked-digest' },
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
  const plain = await createProject(db(), { slug: 'plain', embeddingModel: local.tag })
  const billing = await createProject(db(), {
    slug: 'billing',
    name: 'Billing service',
    embeddingModel: ollama.tag,
  })
  const ledger = await createProject(db(), { slug: 'ledger', name: 'Ledger', embeddingModel: local.tag })
  const crm = await createProject(db(), { slug: 'crm', name: 'CRM', embeddingModel: voyage.tag })

  const dev = await createUser(db(), { email: 'dev@example.com' })
  for (const p of [acme, plain, billing, ledger, crm]) await addMember(db(), p.id, dev.id, 'editor')
  const link = (providerId: string, over: Partial<typeof projectLinks.$inferInsert> = {}) =>
    db()
      .insert(projectLinks)
      .values({ consumerId: acme.id, providerId, status: 'active', approvedAt: new Date(), ...over })
      .returning()
      .then((r) => r[0] as typeof projectLinks.$inferSelect)
  const links = {
    billing: await link(billing.id, {
      embeddingEgressAck: true,
      embeddingEgressProvider: 'ollama',
      writeMode: 'propose',
    }),
    ledger: await link(ledger.id),
    crm: await link(crm.id),
  }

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
  const tokens = {
    acme: await createToken(db(), { projectId: acme.id, userId: dev.id }),
    plain: await createToken(db(), { projectId: plain.id, userId: dev.id }),
    viewer: await createToken(db(), { projectId: acme.id, userId: dev.id, role: 'viewer' }),
  }
  const connect = async (slug: 'acme' | 'plain', as: 'acme' | 'plain' | 'viewer' = slug) => {
    const transport = new StreamableHTTPClientTransport(new URL(`${TEST_ORIGIN}/p/${slug}/mcp`), {
      fetch: async (url, init) => app.request(String(url), init),
      requestInit: { headers: { authorization: `Bearer ${tokens[as].secret}` } },
    })
    const client = new Client({ name: 'claude-code', version: '2.1.303' })
    await client.connect(transport)
    open.push(client)
    return client
  }
  return { acme, billing, ledger, crm, links, add, connect, ollama, voyage, recall: mods.search.recall }
}

async function digest(client: Client, args: Record<string, unknown> = {}) {
  const r = (await client.callTool({ name: 'spoor_context', arguments: args })) as {
    content: { text: string }[]
  }
  return r.content[0]?.text ?? ''
}

const LINKED_HEADER = '## Linked projects (read-only; ids billing:m42; search with project="billing")'

describe('the digest across linked projects', () => {
  it('prints the Linked projects section before the library, only for a project with links', async () => {
    const s = await setup()
    await s.add({ projectId: s.acme.id, space: 'library', title: 'House rules' })
    await s.add({ projectId: s.billing.id, title: 'one' })
    await s.add({ projectId: s.billing.id, title: 'two' })
    await s.add({ projectId: s.billing.id, space: 'library', title: 'not counted' })
    const text = await digest(await s.connect('acme'), { budget: 4000 })
    const ls = text.split('\n')
    const at = ls.indexOf(LINKED_HEADER)
    expect(at).toBeGreaterThan(1)
    expect(ls[at + 1]).toBe(
      '- billing · Billing service · 2 items · writes become proposals a billing human accepts',
    )
    expect(ls).toContain('- ledger · Ledger · 0 items · read only')
    expect(ls).toContain('- crm · CRM · 0 items · read only')
    expect(ls.findIndex((l) => l.startsWith('## Library'))).toBeGreaterThan(at)
    // a project without links gets none
    const none = await digest(await s.connect('plain'))
    expect(none).not.toContain('Linked projects')
  })

  it('tells a token below editor that a propose link is read only (it cannot file proposals)', async () => {
    const s = await setup()
    const text = await digest(await s.connect('acme', 'viewer'), { budget: 4000 })
    expect(text).toContain('- billing · Billing service · 0 items · read only')
    expect(text).not.toContain('writes become proposals')
  })

  it('keeps the budget invariant with links, at several budgets', async () => {
    const s = await setup()
    for (let i = 0; i < 12; i++) {
      await s.add({ projectId: s.acme.id, title: `Own fact ${i} about invoices`, pinned: true })
      await s.add({ projectId: s.billing.id, title: `Billing fact ${i} about invoices` })
    }
    const c = await s.connect('acme')
    for (const budget of [200, 300, 500, 1000, 2000]) {
      const text = await digest(c, { budget, query: 'invoices' })
      expect(estimateTokens(`${text}\n`), `budget ${budget}`).toBeLessThanOrEqual(budget)
    }
  })

  it('admits a human-reviewed foreign item to Relevant with its prefix, never an unreviewed one', async () => {
    const s = await setup()
    await s.add({ projectId: s.acme.id, title: STRONG })
    const human = await s.add({ projectId: s.billing.id, title: STRONG, provenance: 'human' })
    // a planted agent-written item with the highest possible similarity to the query
    const planted = await s.add({
      projectId: s.billing.id,
      title: STRONG,
      body: 'plant',
      provenance: 'agent',
    })
    const text = await digest(await s.connect('acme'), { query: STRONG })
    expect(text).toContain(`billing:m${human.number} [fact] ${STRONG}`)
    expect(text).not.toContain(`billing:m${planted.number}`)
    expect(text).not.toMatch(/billing:m\d+~/)
  })

  it('agent-written foreign items do not take the slots of a weaker human one (linkedHumanOnly)', async () => {
    const s = await setup()
    await s.add({ projectId: s.acme.id, title: STRONG })
    // more strong agent-written items than the linked search has slots, then one human item that matches slightly less
    for (let i = 0; i < 12; i++) {
      await s.add({ projectId: s.billing.id, title: STRONG, body: `plant ${i}`, provenance: 'agent' })
    }
    const human = await s.add({
      projectId: s.billing.id,
      title: `${STRONG} rule for zebras`,
      provenance: 'human',
    })
    const text = await digest(await s.connect('acme'), { query: STRONG })
    expect(text).toContain(`billing:m${human.number} [fact] ${STRONG} rule for zebras`)
    expect(text).not.toMatch(/billing:m\d+~/)
  })

  it('never lists a foreign library page or skill, and never anchor-scores a foreign item', async () => {
    const s = await setup()
    await s.add({ projectId: s.billing.id, space: 'library', title: STRONG })
    await s.add({ projectId: s.billing.id, space: 'skills', title: STRONG })
    const anchored = await s.add({
      projectId: s.billing.id,
      title: 'Anchored elsewhere',
      anchors: ['src/a.ts'],
    })
    const text = await digest(await s.connect('acme'), { query: STRONG, files: ['src/a.ts'] })
    expect(text).not.toMatch(/## Library.*\n(.*\n)*billing:/)
    expect(text).not.toContain('[lib]')
    expect(text).not.toContain('[skill]')
    expect(text).not.toContain(`billing:m${anchored.number}`)
    expect(text).not.toContain('## Anchored')
  })

  it('leaves a provider behind an unacknowledged egress out of the digest and sends no query text to it', async () => {
    const s = await setup()
    await s.add({ projectId: s.crm.id, title: STRONG })
    const text = await digest(await s.connect('acme'), { query: STRONG })
    expect(text).not.toContain('crm:m')
    expect(s.voyage.queries).toBe(0)
  })

  it('applies the relevance floor: a weak foreign hit stays out', async () => {
    const s = await setup()
    const weak = await s.add({
      projectId: s.ledger.id,
      title: 'invoice archive policy for retention of scanned paper documents and receipts',
    })
    const text = await digest(await s.connect('acme'), { query: STRONG })
    expect(text).not.toContain(`ledger:m${weak.number}`)
  })

  it('a link revoked between two calls removes the section and the foreign items on the next call', async () => {
    const s = await setup()
    const b = await s.add({ projectId: s.billing.id, title: STRONG })
    const c = await s.connect('acme')
    const before = await digest(c, { query: STRONG })
    expect(before).toContain(LINKED_HEADER)
    expect(before).toContain(`billing:m${b.number}`)
    await db().update(projectLinks).set({ status: 'revoked' }).where(eq(projectLinks.id, s.links.billing.id))
    const after = await digest(c, { query: STRONG })
    expect(after).not.toContain('billing')
    expect(after).toContain('## Linked projects (read-only; ids crm:m42; search with project="crm")')
    await db().update(projectLinks).set({ status: 'revoked' }).where(eq(projectLinks.consumerId, s.acme.id))
    expect(await digest(c, { query: STRONG })).not.toContain('Linked projects')
  })

  it('writes the provider-side request-log row for foreign items the digest printed, without the query', async () => {
    const s = await setup()
    const b = await s.add({ projectId: s.billing.id, title: STRONG })
    await digest(await s.connect('acme'), { query: STRONG })
    const rows = await db().select().from(requestLog).where(eq(requestLog.projectId, s.billing.id))
    expect(rows).toHaveLength(1)
    expect(rows[0]?.handles).toEqual([`m${b.number}`])
    expect(rows[0]?.query).toBeNull()
  })

  it('prompt recall stays project-only: no foreign item, however strong', async () => {
    const s = await setup()
    const own = await s.add({ projectId: s.acme.id, title: STRONG })
    await s.add({ projectId: s.billing.id, title: STRONG })
    await s.add({ projectId: s.ledger.id, title: STRONG })
    const r = await s.recall.recall({ projectId: s.acme.id, query: STRONG, minCos: 0.5 })
    expect(r.items).toEqual([`m${own.number}`])
    expect(r.text).not.toContain('billing:')
    expect(r.text).not.toContain('ledger:')
  })
})
