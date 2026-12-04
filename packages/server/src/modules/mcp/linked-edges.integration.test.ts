/**
 * Cross-project relations over MCP (docs/design/project-links.md section 6): `spoor_relate` and the `relations`
 * of the write tools accept `<slug>:<handle>` under the same read rule as `spoor_get`, write nothing to the
 * provider's rows, and render "no access" after a revoke. The MCP endpoint in-process on the test database.
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { and, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { pino } from 'pino'
import { afterEach, describe, expect, it } from 'vitest'
import { testDb } from '../../../test/db.js'
import { addMember, createItem, createProject, createToken, createUser } from '../../../test/factories.js'
import { TEST_ORIGIN, testConfig } from '../../../test/http.js'
import { FakeEmbeddingProvider, StaticEmbeddingRegistry } from '../../../test/ports.js'
import { createAppModules } from '../../app.js'
import { auditLog, edges, items, projectLinks, projectLinkTokens, requestLog } from '../../db/schema.js'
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

async function setup() {
  const config = testConfig()
  const provider = new FakeEmbeddingProvider()
  const rt = createRuntime(
    { config, logger: pino({ level: 'silent' }), db: db() },
    { embeddings: new StaticEmbeddingRegistry(provider), scheduler: { instanceId: 'it:linked-read' } },
  )
  const mods = createAppModules(rt.deps, { scheduler: rt.scheduler, search: rt.search })
  const mcp = createMcpModule(
    rt.deps,
    { items: mods.items.items, search: mods.search.search, context: mods.search.context },
    { sweepMs: null },
  )
  modules.push(mcp)
  const app = new Hono<AppEnv>().route('/p/:slug/mcp', mcp.routes)

  await createProject(db(), { kind: 'shared', embeddingModel: provider.tag })
  const acme = await createProject(db(), { slug: 'acme', embeddingModel: provider.tag })
  const billing = await createProject(db(), { slug: 'billing', embeddingModel: provider.tag })
  const dev = await createUser(db(), { email: 'dev@example.com' })
  await addMember(db(), acme.id, dev.id, 'editor')
  await addMember(db(), billing.id, dev.id, 'viewer')
  const stranger = await createUser(db(), { email: 'stranger@example.com' })
  await addMember(db(), acme.id, stranger.id, 'editor')
  const [link] = await db()
    .insert(projectLinks)
    .values({ consumerId: acme.id, providerId: billing.id, status: 'active', approvedAt: new Date() })
    .returning()
  const m1 = await createItem(db(), {
    projectId: billing.id,
    title: 'Invoice rounding',
    body: 'Round half up.',
  })
  const adr = await createItem(db(), { projectId: billing.id, space: 'decisions', title: 'Use Stripe' })
  const lib = await createItem(db(), { projectId: billing.id, space: 'library', title: 'Billing rules' })
  const skill = await createItem(db(), { projectId: billing.id, space: 'skills', title: 'Refund skill' })
  const own = await createItem(db(), { projectId: acme.id, title: 'Own memory' })
  const tokens = {
    dev: await createToken(db(), { projectId: acme.id, userId: dev.id }),
    stranger: await createToken(db(), { projectId: acme.id, userId: stranger.id }),
    service: await createToken(db(), { projectId: acme.id, kind: 'service', role: 'editor', name: 'ci' }),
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
  return { rt, acme, billing, dev, link, m1, adr, lib, skill, own, tokens, connect }
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const r = (await client.callTool({ name, arguments: args })) as {
    content: { text: string }[]
    isError?: boolean
  }
  return { text: r.content[0]?.text ?? '', isError: r.isError === true }
}

const get = (c: Client, ...ids: string[]) => call(c, 'spoor_get', { ids })
const relate = (c: Client, from: string, to: string, kind = 'refines', remove = false) =>
  call(c, 'spoor_relate', { from, to, kind, remove })

describe('spoor_relate into a linked project', () => {
  it('a user token whose user is a member of the provider relates, and spoor_get shows slug, handle and title', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.dev.secret)
    const r = await relate(c, `m${s.own.number}`, `billing:m${s.m1.number}`)
    expect(r.isError, r.text).toBe(false)
    expect(r.text).toBe(`OK m${s.own.number} refines billing:m${s.m1.number}`)
    const [edge] = await db().select().from(edges)
    expect(edge).toMatchObject({ projectId: s.acme.id, dstId: s.m1.id, dstProjectId: s.billing.id })
    const g = await get(c, `m${s.own.number}`)
    expect(g.text).toContain(`refines→billing:m${s.m1.number} "Invoice rounding"`)
    // idempotent
    expect((await relate(c, `m${s.own.number}`, `billing:m${s.m1.number}`)).text).toContain('OK unchanged')
  })

  it('a non-member of the provider gets the not_found of an unknown item and no edge', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.stranger.secret)
    const foreign = await relate(c, `m${s.own.number}`, `billing:m${s.m1.number}`)
    const unknown = await relate(c, `m${s.own.number}`, 'nothere:m1')
    expect(foreign.isError).toBe(true)
    expect(foreign.text).toContain('ERR not_found')
    expect(foreign.text.replaceAll(`billing:m${s.m1.number}`, 'X')).toBe(
      unknown.text.replaceAll('nothere:m1', 'X'),
    )
    expect(await db().select().from(edges)).toHaveLength(0)
  })

  it('a service token relates only after the provider admin approved that token', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.service.secret)
    expect((await relate(c, `m${s.own.number}`, `billing:m${s.m1.number}`)).text).toContain('ERR not_found')
    await db()
      .insert(projectLinkTokens)
      .values({ linkId: s.link?.id as string, tokenId: s.tokens.service.id })
    const ok = await relate(c, `m${s.own.number}`, `billing:m${s.m1.number}`, 'supports')
    expect(ok.isError, ok.text).toBe(false)
    expect(await db().select().from(edges)).toHaveLength(1)
  })

  it('writes nothing to the provider: items, revisions and audit untouched, one request-log row per side', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.dev.secret)
    const before = await db().select().from(items).where(eq(items.id, s.m1.id))
    const billingAudit = () => db().select().from(auditLog).where(eq(auditLog.projectId, s.billing.id))
    const auditBefore = (await billingAudit()).length
    expect((await relate(c, `m${s.own.number}`, `billing:m${s.m1.number}`, 'depends_on')).isError).toBe(false)
    expect(await db().select().from(items).where(eq(items.id, s.m1.id))).toEqual(before)
    expect(await billingAudit()).toHaveLength(auditBefore)
    expect(
      await db()
        .select()
        .from(auditLog)
        .where(and(eq(auditLog.projectId, s.acme.id), eq(auditLog.action, 'edge.add'))),
    ).toHaveLength(1)
    const log = await db().select().from(requestLog).where(eq(requestLog.projectId, s.billing.id))
    expect(log).toHaveLength(1)
    expect(JSON.stringify(log[0])).not.toContain('Round half up')
  })

  it('a foreign target in the relations of a write tool leaves the provider its own request-log row', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.dev.secret)
    for (const [tool, args] of [
      [
        'spoor_remember',
        {
          title: 'Rounding note',
          body: 'x',
          relations: [{ kind: 'refines', to: `billing:m${s.m1.number}` }],
        },
      ],
      [
        'spoor_decide',
        { title: 'Round up', body: 'x', relations: [{ kind: 'supports', to: `billing:m${s.m1.number}` }] },
      ],
      [
        'spoor_doc_write',
        {
          title: 'Rounding doc',
          body: 'x',
          relations: [{ kind: 'depends_on', to: `billing:m${s.m1.number}` }],
        },
      ],
    ] as const) {
      const before = (await db().select().from(requestLog).where(eq(requestLog.projectId, s.billing.id)))
        .length
      const r = await call(c, tool, args)
      expect(r.isError, r.text).toBe(false)
      const after = await db().select().from(requestLog).where(eq(requestLog.projectId, s.billing.id))
      expect(after.length, tool).toBe(before + 1)
      expect(JSON.stringify(after.at(-1))).not.toContain('Round half up')
    }
    expect(await db().select().from(edges)).toHaveLength(3)
  })

  it('the update of spoor_remember and spoor_doc_write with a foreign relation also logs the provider-side row', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.dev.secret)
    for (const [tool, args] of [
      ['spoor_remember', { title: 'Note to update', body: 'x' }],
      ['spoor_doc_write', { title: 'Doc to update', body: 'x' }],
    ] as const) {
      const made = await call(c, tool, args)
      const handle = /OK created (\S+)/.exec(made.text)?.[1] as string
      const before = (await db().select().from(requestLog).where(eq(requestLog.projectId, s.billing.id)))
        .length
      const r = await call(c, tool, {
        id: handle,
        revision: 1,
        title: args.title,
        body: args.body,
        relations: [{ kind: 'refines', to: `billing:m${s.m1.number}` }],
      })
      expect(r.isError, r.text).toBe(false)
      const after = await db().select().from(requestLog).where(eq(requestLog.projectId, s.billing.id))
      expect(after.length, tool).toBe(before + 1)
      expect(after.at(-1)?.handles).toEqual([`m${s.m1.number}`])
      expect(after.at(-1)?.query).toBeNull()
    }
  })

  it('conflicts_with does not cross, and a foreign source is refused', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.dev.secret)
    const r = await relate(c, `m${s.own.number}`, `billing:m${s.m1.number}`, 'conflicts_with')
    expect(r.isError).toBe(true)
    expect(r.text).toContain('ERR wrong_space')
    const w = await relate(c, `billing:m${s.m1.number}`, `m${s.own.number}`)
    expect(w.text).toContain('ERR linked_read_only')
    expect(await db().select().from(edges)).toHaveLength(0)
  })

  it('removes a foreign relation like an own one', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.dev.secret)
    await relate(c, `m${s.own.number}`, `billing:m${s.m1.number}`)
    const r = await relate(c, `m${s.own.number}`, `billing:m${s.m1.number}`, 'refines', true)
    expect(r.text).toBe(`OK removed m${s.own.number} refines billing:m${s.m1.number}`)
    expect(await db().select().from(edges)).toHaveLength(0)
  })

  it('the relations of spoor_remember accept a foreign target and refuse conflicts_with', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.dev.secret)
    const ok = await call(c, 'spoor_remember', {
      title: 'Acme depends on invoice rounding',
      body: 'We round the same way.',
      relations: [{ kind: 'depends_on', to: `billing:m${s.m1.number}` }],
    })
    expect(ok.isError, ok.text).toBe(false)
    expect(ok.text).toContain(`note: linked depends_on→billing:m${s.m1.number}`)
    expect(await db().select().from(edges)).toHaveLength(1)
    const bad = await call(c, 'spoor_remember', {
      title: 'Acme conflicts with billing',
      relations: [{ kind: 'conflicts_with', to: `billing:m${s.m1.number}` }],
    })
    expect(bad.isError).toBe(true)
    expect(bad.text).toContain('ERR invalid_input')
    expect(await db().select().from(edges)).toHaveLength(1)
  })

  it('after a revoke or a removed membership spoor_get shows "no access", never the slug or title', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.dev.secret)
    await relate(c, `m${s.own.number}`, `billing:m${s.m1.number}`)
    await db()
      .update(projectLinks)
      .set({ status: 'revoked', revokedAt: new Date() })
      .where(eq(projectLinks.id, s.link?.id as string))
    const g = await get(c, `m${s.own.number}`)
    expect(g.text).toContain('refines→(no access)')
    expect(g.text).not.toContain('billing')
    expect(g.text).not.toContain('Invoice rounding')
    // a new relate is refused by the next-call read check
    expect((await relate(c, `m${s.own.number}`, `billing:m${s.m1.number}`, 'supports')).text).toContain(
      'ERR not_found',
    )
  })
})
