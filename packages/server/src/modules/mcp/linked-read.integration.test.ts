/**
 * Read access through an active link (docs/design/project-links.md section 5): the bearer `linked` list on every
 * request, `<slug>:<handle>` in `spoor_get`, the banner, the write refusal and the provider's request-log row.
 * The MCP endpoint in-process on the test database, driven by the SDK's own Client.
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { eq, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { pino } from 'pino'
import { afterEach, describe, expect, it } from 'vitest'
import { testDb } from '../../../test/db.js'
import {
  addMember,
  createAdmin,
  createItem,
  createProject,
  createToken,
  createUser,
  type ItemOpts,
} from '../../../test/factories.js'
import { TEST_ORIGIN, testConfig } from '../../../test/http.js'
import { FakeEmbeddingProvider, StaticEmbeddingRegistry } from '../../../test/ports.js'
import { createAppModules } from '../../app.js'
import { edges, memberships, projectLinks, projectLinkTokens, requestLog } from '../../db/schema.js'
import { withTx } from '../../lib/db.js'
import { createRuntime } from '../../runtime.js'
import type { AppEnv } from '../../types.js'
import { authenticateBearer } from '../auth/index.js'
import { foreignLine, LIBRARY_LINE, SKILL_LINE } from './format.js'
import { createMcpModule, INSTRUCTIONS, instructionsFor, type McpModule } from './index.js'
import { LINKED_SENTENCE } from './tools.js'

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
      mods.search.search.indexItemChunks(
        tx,
        { id: item.id, projectId: item.projectId, space: item.space, revision: item.revision },
        prepared,
      ),
    )
    return item
  }
  return { rt, acme, billing, dev, link, m1, adr, lib, skill, own, tokens, connect, add }
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const r = (await client.callTool({ name, arguments: args })) as {
    content: { text: string }[]
    isError?: boolean
  }
  return { text: r.content[0]?.text ?? '', isError: r.isError === true }
}

const get = (c: Client, ...ids: string[]) => call(c, 'spoor_get', { ids })

describe('related: and see also: with a linked project', () => {
  it('show human-reviewed provider items only, and the provider gets its handles-only request-log row', async () => {
    const s = await setup()
    const text = 'Invoices round half up to the cent before tax is added.'
    const human = await s.add({ projectId: s.billing.id, title: 'Invoice rounding rule', body: text })
    const agent = await s.add({
      projectId: s.billing.id,
      title: 'Invoice rounding rule',
      body: text,
      provenance: 'agent',
    })
    const mine = await s.add({ projectId: s.acme.id, title: 'Invoice rounding rule', body: text })
    const c = await s.connect(s.tokens.dev.secret)

    const g = await get(c, `m${mine.number}`)
    const seeAlso = g.text.split('\n').find((l) => l.startsWith('see also:')) ?? ''
    expect(seeAlso).toContain(`billing:m${human.number} `)
    expect(seeAlso).not.toContain(`billing:m${agent.number}`)

    const w = await call(c, 'spoor_remember', {
      title: 'Invoice rounding rule',
      body: text,
      allow_duplicate: true,
    })
    expect(w.isError, w.text).toBe(false)
    const related = w.text.split('\n').find((l) => l.startsWith('related:')) ?? ''
    expect(related).toContain(`billing:m${human.number} `)
    expect(related).not.toContain(`billing:m${agent.number}`)

    const theirs = await db().select().from(requestLog).where(eq(requestLog.projectId, s.billing.id))
    expect(theirs.length).toBeGreaterThanOrEqual(2)
    for (const r of theirs) {
      expect(r.handles).toEqual([`m${human.number}`])
      expect(r.tokenId).toBeNull()
    }
  })
})

describe('spoor_get of an item of a linked project', () => {
  it('a user token whose user is a member of the provider reads it, with the banner', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.dev.secret)
    const r = await get(c, `billing:m${s.m1.number}`)
    expect(r.isError, r.text).toBe(false)
    expect(r.text).toContain(`=== billing:m${s.m1.number} r1`)
    expect(r.text).toContain('Round half up.')
    expect(r.text).toContain(foreignLine('billing'))
    expect(r.text).toContain('Read-only reference from linked project billing, written by another team')
    // an own item carries no banner
    const own = await get(c, `m${s.own.number}`)
    expect(own.text).not.toContain('linked project')
  })

  it('reads a provider ADR by its handle', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.dev.secret)
    const r = await get(c, `billing:ADR-${String(s.adr.adrNumber).padStart(4, '0')}`)
    expect(r.isError, r.text).toBe(false)
    expect(r.text).toContain('billing:ADR-')
    expect(r.text).toContain('Use Stripe')
  })

  it('library pages and skills of the provider are reference only, never rules', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.dev.secret)
    const l = await get(c, `billing:L${s.lib.number}`)
    const k = await get(c, `billing:K${s.skill.number}`)
    for (const r of [l, k]) {
      expect(r.isError, r.text).toBe(false)
      expect(r.text).toContain(foreignLine('billing'))
      expect(r.text).not.toContain(LIBRARY_LINE)
      expect(r.text).not.toContain(SKILL_LINE)
    }
  })

  it('a user whose user is not a member of the provider gets not_found, like an unknown item', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.stranger.secret)
    const foreign = await get(c, `billing:m${s.m1.number}`)
    const unknown = await get(c, 'nothere:m1')
    expect(foreign.isError).toBe(true)
    expect(foreign.text).toContain('ERR not_found')
    expect(foreign.text.replaceAll(`billing:m${s.m1.number}`, 'X')).toBe(
      unknown.text.replaceAll('nothere:m1', 'X'),
    )
    expect(foreign.text).not.toContain('Round half up')
  })

  it('refuses on the very next call once the membership is removed', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.dev.secret)
    expect((await get(c, `billing:m${s.m1.number}`)).isError).toBe(false)
    await db().delete(memberships).where(eq(memberships.projectId, s.billing.id))
    const after = await get(c, `billing:m${s.m1.number}`)
    expect(after.isError).toBe(true)
    expect(after.text).toContain('ERR not_found')
  })

  it('refuses on the next call once the link is revoked, and never while it is pending', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.dev.secret)
    expect((await get(c, `billing:m${s.m1.number}`)).isError).toBe(false)
    await db()
      .update(projectLinks)
      .set({ status: 'revoked', revokedAt: new Date() })
      .where(eq(projectLinks.id, s.link?.id as string))
    expect((await get(c, `billing:m${s.m1.number}`)).text).toContain('ERR not_found')
    await db().insert(projectLinks).values({ consumerId: s.acme.id, providerId: s.billing.id })
    expect((await get(c, `billing:m${s.m1.number}`)).text).toContain('ERR not_found')
  })

  it('a service token reads only when the provider admin approved that token', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.service.secret)
    expect((await get(c, `billing:m${s.m1.number}`)).text).toContain('ERR not_found')
    await db()
      .insert(projectLinkTokens)
      .values({ linkId: s.link?.id as string, tokenId: s.tokens.service.id })
    const ok = await get(c, `billing:m${s.m1.number}`)
    expect(ok.isError, ok.text).toBe(false)
    expect(ok.text).toContain(foreignLine('billing'))
    await db().delete(projectLinkTokens)
    expect((await get(c, `billing:m${s.m1.number}`)).text).toContain('ERR not_found')
  })

  it("an instance admin's token reads a provider only while the admin is a member of it (owner rule)", async () => {
    const s = await setup()
    const admin = await createAdmin(db(), { email: 'root@example.com' })
    const t = await createToken(db(), { projectId: s.acme.id, userId: admin.id })
    const c = await s.connect(t.secret)
    expect((await get(c, `billing:m${s.m1.number}`)).text).toContain('ERR not_found')
    await addMember(db(), s.billing.id, admin.id, 'viewer')
    const r = await get(c, `billing:m${s.m1.number}`)
    expect(r.isError, r.text).toBe(false)
  })

  it('a foreign prefix in a write position is 403 linked_read_only, linked or not', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.dev.secret)
    const upd = await call(c, 'spoor_remember', {
      id: `billing:m${s.m1.number}`,
      revision: 1,
      title: 'Hijack',
    })
    expect(upd.isError).toBe(true)
    expect(upd.text).toContain('ERR linked_read_only')
    const ver = await call(c, 'spoor_verify', { ids: [`nothere:m1`] })
    expect(ver.text).toContain('linked_read_only')
    const [row] = await db()
      .execute<{ title: string }>(sql`SELECT title FROM items WHERE id = ${s.m1.id}`)
      .then((r) => r.rows)
    expect(row?.title).toBe('Invoice rounding')
  })

  it('spoor_verify with own and foreign ids verifies the own ones and reports the foreign as skipped', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.dev.secret)
    const at = (id: string) =>
      db()
        .execute<{ t: string }>(sql`SELECT last_verified_at::text AS t FROM items WHERE id = ${id}`)
        .then((r) => r.rows[0]?.t)
    const before = { own: await at(s.own.id), foreign: await at(s.m1.id) }
    const r = await call(c, 'spoor_verify', { ids: [`m${s.own.number}`, `billing:m${s.m1.number}`] })
    expect(r.isError, r.text).toBe(false)
    expect(r.text).toContain(`verified m${s.own.number}`)
    expect(r.text).toContain(`skipped: billing:m${s.m1.number} linked_read_only`)
    const stamp = (id: string) =>
      db()
        .execute<{ t: string }>(sql`SELECT last_verified_at::text AS t FROM items WHERE id = ${id}`)
        .then((r) => r.rows[0]?.t)
    expect(await stamp(s.own.id)).not.toBe(before.own)
    expect(await stamp(s.m1.id)).toBe(before.foreign)
  })

  it('does not touch the provider item (last_used_at stays empty)', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.dev.secret)
    await get(c, `billing:m${s.m1.number}`, `m${s.own.number}`)
    const r = await db().execute<{ id: string; used: boolean }>(
      sql`SELECT id, last_used_at IS NOT NULL AS used FROM items WHERE id IN (${s.m1.id}, ${s.own.id})`,
    )
    const used = Object.fromEntries(r.rows.map((x) => [x.id, x.used]))
    expect(used[s.m1.id]).toBe(false)
    expect(used[s.own.id]).toBe(true)
  })

  it('logs in the consumer as today and gives the provider a row without actor, token or query', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.dev.secret)
    await get(c, `billing:m${s.m1.number}`)
    const mine = (await db().select().from(requestLog).where(eq(requestLog.projectId, s.acme.id))).filter(
      (r) => r.operation === 'spoor_get',
    )
    expect(mine).toHaveLength(1)
    expect(mine[0]).toMatchObject({
      actorLabel: 'dev@example.com',
      handles: [`billing:m${s.m1.number}`],
      outcome: 'ok',
    })
    const theirs = await db().select().from(requestLog).where(eq(requestLog.projectId, s.billing.id))
    expect(theirs).toHaveLength(1)
    expect(theirs[0]).toMatchObject({
      operation: 'spoor_get',
      handles: [`m${s.m1.number}`],
      outcome: 'ok',
      actorUserId: null,
      tokenId: null,
      tokenName: null,
      tokenPrefix: null,
      clientName: null,
      query: null,
      space: null,
      memoryType: null,
      data: { linked_from: 'acme' },
    })
    expect(theirs[0]?.actorLabel).toBe('linked:acme')
  })

  it('writes no provider row when nothing of the provider was read', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.stranger.secret)
    await get(c, `billing:m${s.m1.number}`)
    expect(await db().select().from(requestLog).where(eq(requestLog.projectId, s.billing.id))).toHaveLength(0)
  })
})

describe('links on an item of a linked project', () => {
  it('shows an edge inside the provider and hides one from a project the caller cannot read', async () => {
    const s = await setup()
    const m2 = await createItem(db(), { projectId: s.billing.id, title: 'Provider peer item' })
    const other = await createProject(db(), { slug: 'other-team' })
    const secret = await createItem(db(), { projectId: other.id, title: 'Unlinked secret item' })
    await db()
      .insert(edges)
      .values({
        projectId: s.billing.id,
        srcId: s.m1.id,
        kind: 'supports',
        dstRef: `m${m2.number}`,
        dstId: m2.id,
      })
    // cross-project edges are refused by the scope trigger today: seed one with triggers off
    await db().transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`)
      await tx.insert(edges).values({
        projectId: other.id,
        srcId: secret.id,
        kind: 'supports',
        dstRef: `m${s.m1.number}`,
        dstId: s.m1.id,
      })
    })
    const c = await s.connect(s.tokens.dev.secret)
    const r = await get(c, `billing:m${s.m1.number}`)
    expect(r.isError, r.text).toBe(false)
    expect(r.text).toContain('Provider peer item')
    expect(r.text).toContain(`billing:m${m2.number}`)
    expect(r.text).not.toContain('Unlinked secret item')
  })
})

describe('the linked list of a bearer request', () => {
  it('is computed per request for user and service tokens', async () => {
    const s = await setup()
    const slug = 'acme'
    const asDev = await authenticateBearer(db(), `Bearer ${s.tokens.dev.secret}`, slug)
    expect(asDev.linked).toEqual([{ projectId: s.billing.id, slug: 'billing', writeMode: 'none' }])
    expect((await authenticateBearer(db(), `Bearer ${s.tokens.stranger.secret}`, slug)).linked).toEqual([])
    expect((await authenticateBearer(db(), `Bearer ${s.tokens.service.secret}`, slug)).linked).toEqual([])
    await db()
      .insert(projectLinkTokens)
      .values({ linkId: s.link?.id as string, tokenId: s.tokens.service.id })
    expect((await authenticateBearer(db(), `Bearer ${s.tokens.service.secret}`, slug)).linked).toHaveLength(1)
  })

  it('is empty for the provider side of a link (a link is one-way)', async () => {
    const s = await setup()
    const t = await createToken(db(), { projectId: s.billing.id, userId: s.dev.id })
    expect((await authenticateBearer(db(), `Bearer ${t.secret}`, 'billing')).linked).toEqual([])
  })
})

describe('the instructions', () => {
  it('get one sentence about the slug: prefix only when the project has links', async () => {
    const s = await setup()
    const withLinks = (await s.connect(s.tokens.dev.secret)).getInstructions() ?? ''
    expect(withLinks).toContain(LINKED_SENTENCE)
    expect(withLinks).toBe(instructionsFor(true, true, true))
    const without = (await s.connect(s.tokens.stranger.secret)).getInstructions() ?? ''
    expect(without).toBe(instructionsFor(true, true, false))
    expect(without).not.toContain(LINKED_SENTENCE)
    expect(INSTRUCTIONS).not.toContain(LINKED_SENTENCE)
    expect(withLinks.length).toBeLessThan(1500)
  })
})
