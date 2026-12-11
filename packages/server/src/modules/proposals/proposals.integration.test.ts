/**
 * Proposals (0.11, docs/design/project-links.md section 8): filing through `spoor_remember` / `spoor_decide` with
 * `project=<slug>`, the refusals, reference resolution inside the target, accept and reject by a human of the
 * target, expiry by revoke, by write mode and by the job, and the cap. The MCP endpoint and the cookie app in-process
 * on the test database.
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { PROPOSAL_PENDING_CAP } from '@spoor/shared'
import { and, eq, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { pino } from 'pino'
import { afterEach, describe, expect, it } from 'vitest'
import { testDb, testPool } from '../../../test/db.js'
import {
  addMember,
  createAdmin,
  createItem,
  createProject,
  createToken,
  createUser,
  DEFAULT_PASSWORD,
} from '../../../test/factories.js'
import { json, loginAs, TEST_ORIGIN, testApp, testConfig } from '../../../test/http.js'
import {
  FakeEmbeddingProvider,
  MemoryJobsPort,
  StaticEmbeddingRegistry,
  stubPorts,
} from '../../../test/ports.js'
import { createAppModules } from '../../app.js'
import {
  auditLog,
  itemRevisions,
  items,
  projectLinks,
  projectLinkTokens,
  projects,
  proposals,
  requestLog,
} from '../../db/schema.js'
import { allowPurge, withTx } from '../../lib/db.js'
import type { DedupeCandidate, SearchPort } from '../../ports.js'
import { createRuntime } from '../../runtime.js'
import type { AppEnv } from '../../types.js'
import { authenticateBearer } from '../auth/index.js'
import { createMcpModule, type McpModule } from '../mcp/index.js'
import { readZip } from '../transfer/zip.js'
import { expireStale } from './expire.js'

const db = () => testDb()
const open: { close(): Promise<void> }[] = []
const modules: McpModule[] = []

afterEach(async () => {
  for (const c of open.splice(0)) await c.close().catch(() => {})
  for (const m of modules.splice(0)) m.close()
})

/** A search port whose dedupe candidates the test sets (the real one needs vectors). */
class FakeSearch implements SearchPort {
  candidates: DedupeCandidate[] = []
  async prepareChunks(source: Parameters<SearchPort['prepareChunks']>[0]) {
    return { source, models: ['fake'], chunks: [], pending: false }
  }
  async dedupeCandidates() {
    return { candidates: this.candidates, skipped: false }
  }
  async indexItemChunks(_tx: unknown, _item: unknown, prepared: { pending: boolean }) {
    return { embeddingPending: prepared.pending }
  }
  async relatedCandidates() {
    return { candidates: [], pending: true }
  }
}

async function setup() {
  const config = testConfig()
  const provider = new FakeEmbeddingProvider()
  const rt = createRuntime(
    { config, logger: pino({ level: 'silent' }), db: db() },
    { embeddings: new StaticEmbeddingRegistry(provider), scheduler: { instanceId: 'it:proposals' } },
  )
  const mods = createAppModules(rt.deps, { scheduler: rt.scheduler, search: rt.search })
  const mcp = createMcpModule(
    rt.deps,
    { items: mods.items.items, search: mods.search.search, context: mods.search.context },
    { sweepMs: null },
  )
  modules.push(mcp)
  const mcpApp = new Hono<AppEnv>().route('/p/:slug/mcp', mcp.routes)
  // the cookie app, with a search port the test steers (duplicates at accept)
  const search = new FakeSearch()
  const web = testApp({ ports: stubPorts({ search, jobs: new MemoryJobsPort() }) })

  await createProject(db(), { kind: 'shared', embeddingModel: provider.tag })
  const acme = await createProject(db(), { slug: 'acme', embeddingModel: provider.tag })
  const billing = await createProject(db(), {
    slug: 'billing',
    name: 'Billing',
    embeddingModel: provider.tag,
  })
  const dev = await createUser(db(), { email: 'dev@example.com' })
  await addMember(db(), acme.id, dev.id, 'editor')
  await addMember(db(), billing.id, dev.id, 'viewer')
  const bEditor = await createUser(db(), { email: 'b-editor@example.com' })
  await addMember(db(), billing.id, bEditor.id, 'editor')
  const bViewer = await createUser(db(), { email: 'b-viewer@example.com' })
  await addMember(db(), billing.id, bViewer.id, 'viewer')
  const bAdmin = await createUser(db(), { email: 'b-admin@example.com' })
  await addMember(db(), billing.id, bAdmin.id, 'admin')
  const outsider = await createUser(db(), { email: 'out@example.com' })
  const stranger = await createUser(db(), { email: 'stranger@example.com' })
  await addMember(db(), acme.id, stranger.id, 'editor')
  const [link] = await db()
    .insert(projectLinks)
    .values({
      consumerId: acme.id,
      providerId: billing.id,
      status: 'active',
      writeMode: 'propose',
      approvedAt: new Date(),
    })
    .returning()
  const tokens = {
    dev: await createToken(db(), { projectId: acme.id, userId: dev.id, name: 'dev laptop' }),
    viewer: await createToken(db(), { projectId: acme.id, userId: dev.id, role: 'viewer', name: 'ro' }),
    stranger: await createToken(db(), { projectId: acme.id, userId: stranger.id }),
    service: await createToken(db(), { projectId: acme.id, kind: 'service', role: 'editor', name: 'ci' }),
  }
  const connect = async (token: string) => {
    const transport = new StreamableHTTPClientTransport(new URL(`${TEST_ORIGIN}/p/acme/mcp`), {
      fetch: async (url, init) => mcpApp.request(String(url), init),
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    })
    const client = new Client({ name: 'claude-code', version: '2.1.303' })
    await client.connect(transport)
    open.push(client)
    return client
  }
  const login = (email: string) => loginAs(web.app, email, DEFAULT_PASSWORD)
  return {
    rt,
    web,
    search,
    acme,
    billing,
    dev,
    bEditor,
    bViewer,
    bAdmin,
    outsider,
    link,
    tokens,
    connect,
    login,
  }
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const r = (await client.callTool({ name, arguments: args })) as {
    content: { text: string }[]
    isError?: boolean
  }
  return { text: r.content[0]?.text ?? '', isError: r.isError === true }
}

const propose = (c: Client, args: Record<string, unknown>) =>
  call(c, 'spoor_remember', { project: 'billing', ...args })
const rows = (projectId: string) => db().select().from(proposals).where(eq(proposals.projectId, projectId))
const itemCount = async (projectId: string) =>
  (await db().select().from(items).where(eq(items.projectId, projectId))).length
const audits = (projectId: string, action: string) =>
  db()
    .select()
    .from(auditLog)
    .where(and(eq(auditLog.projectId, projectId), eq(auditLog.action, action)))
    .orderBy(auditLog.id)

describe('filing a proposal through MCP', () => {
  it('stores a proposal, nothing in the target items, and says so with the URL and the instruction', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.dev.secret)
    const before = await itemCount(s.billing.id)
    const r = await propose(c, { title: 'Invoices round half up', body: 'Always.', tags: ['money'] })
    expect(r.isError, r.text).toBe(false)
    expect(r.text).toContain('PROPOSED billing#P1')
    expect(r.text).toContain('NOT stored yet')
    expect(r.text).toContain('A human of billing must accept it first')
    expect(r.text).toContain(`${TEST_ORIGIN}/projects/billing/proposals/1`)
    expect(r.text).toContain('tell the user now: pass on this message and the link')
    expect(await itemCount(s.billing.id)).toBe(before)
    const [p] = await rows(s.billing.id)
    expect(p).toMatchObject({
      number: 1,
      status: 'pending',
      op: 'remember',
      consumerSlug: 'acme',
      tokenName: 'dev laptop',
      userId: s.dev.id,
      linkId: s.link?.id,
      itemId: null,
    })
    expect(p?.payload).toEqual({
      title: 'Invoices round half up',
      type: 'fact',
      body: 'Always.',
      tags: ['money'],
    })
    // the target's audit row, and the provider's own request-log row (handle only, no query)
    const [a] = await audits(s.billing.id, 'proposal.create')
    expect(a).toMatchObject({ via: 'mcp', data: { proposal: 1, op: 'remember', consumer: 'acme' } })
    const log = await db()
      .select()
      .from(requestLog)
      .where(and(eq(requestLog.projectId, s.billing.id), eq(requestLog.operation, 'spoor_remember')))
    expect(log).toHaveLength(1)
    expect(log[0]?.handles).toEqual(['P1'])
    expect(log[0]?.query).toBeNull()
  })

  it('spoor_decide files a decision proposal; a service token with the editor role may too', async () => {
    const s = await setup()
    // a service token reads through a link only where the provider approved it
    await db()
      .insert(projectLinkTokens)
      .values({ linkId: s.link?.id as string, tokenId: s.tokens.service.id })
    const c = await s.connect(s.tokens.service.secret)
    const r = await call(c, 'spoor_decide', { project: 'billing', title: 'Use Stripe', body: 'Cheaper.' })
    expect(r.isError, r.text).toBe(false)
    expect(r.text).toContain('PROPOSED billing#P1 [dec]')
    const [p] = await rows(s.billing.id)
    expect(p).toMatchObject({ op: 'decide', tokenName: 'ci', userId: null })
    expect(p?.payload).toEqual({ title: 'Use Stripe', body: 'Cheaper.' })
  })

  it('numbers proposals per target project', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.dev.secret)
    for (const n of [1, 2, 3]) {
      const r = await propose(c, { title: `Claim number ${n}` })
      expect(r.text).toContain(`billing#P${n}`)
    }
  })

  it('refuses a token below editor (the write tools are not even listed), and the service says forbidden_role', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.viewer.secret)
    await expect(propose(c, { title: 'Nope nope' })).rejects.toThrow(/not found/)
    const auth = await authenticateBearer(db(), `Bearer ${s.tokens.viewer.secret}`, 'acme')
    await expect(
      s.rt.deps.ports &&
        s.web.modules.proposals.proposals.file(auth as never, 'billing', 'remember', { title: 'Nope nope' }),
    ).rejects.toMatchObject({ code: 'forbidden_role' })
    expect(await rows(s.billing.id)).toHaveLength(0)
  })

  it('refuses a link whose write mode is none, with a message that names the link', async () => {
    const s = await setup()
    await db()
      .update(projectLinks)
      .set({ writeMode: 'none' })
      .where(eq(projectLinks.id, s.link?.id as string))
    const c = await s.connect(s.tokens.dev.secret)
    const r = await propose(c, { title: 'Read only link' })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('link_not_writable')
    expect(r.text).toContain('read-only')
    expect(await rows(s.billing.id)).toHaveLength(0)
  })

  it('gives a non-member, an unknown slug and a revoked link the same not_found (no existence oracle)', async () => {
    const s = await setup()
    const stranger = await s.connect(s.tokens.stranger.secret)
    const dev = await s.connect(s.tokens.dev.secret)
    const a = await propose(stranger, { title: 'Not a member' })
    const b = await propose(dev, { project: 'no-such-project', title: 'Unknown slug' })
    expect(a.isError).toBe(true)
    expect(a.text).toContain('not_found')
    expect(b.text).toContain('not_found')
    expect(a.text.replace('billing', 'X')).toBe(b.text.replace('no-such-project', 'X'))
    await db()
      .update(projectLinks)
      .set({ status: 'revoked', revokedAt: new Date() })
      .where(eq(projectLinks.id, s.link?.id as string))
    const c = await propose(dev, { title: 'After the revoke' })
    expect(c.text).toContain('not_found')
    expect(await rows(s.billing.id)).toHaveLength(0)
  })

  it('refuses an update, supersedes and a target outside the project; stores uuids of the target', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.dev.secret)
    const own = await createItem(db(), { projectId: s.acme.id, title: 'Own item' })
    const target = await createItem(db(), { projectId: s.billing.id, title: 'Billing rule' })
    const sharedItem = await createItem(db(), {
      projectId: (await db().query.projects.findFirst({ where: (p, { eq: e }) => e(p.kind, 'shared') }))
        ?.id as string,
      title: 'Shared fact',
    })
    const upd = await propose(c, { title: 'Update it', id: `m${target.number}`, revision: 1 })
    expect(upd.text).toContain('invalid_input')
    const sup = await call(c, 'spoor_decide', {
      project: 'billing',
      title: 'Replace it',
      supersedes: `m${target.number}`,
    })
    expect(sup.text).toContain('invalid_input')
    expect(sup.text).toContain('supersede')
    // the bare handle m<n> of acme's own item does not exist in billing under that number (or is billing's own)
    const ownRef = await propose(c, {
      title: 'Points at acme',
      relations: [{ kind: 'refines', to: `acme:m${own.number}` }],
    })
    expect(ownRef.text).toContain('not_found')
    const shared = await propose(c, {
      title: 'Points at shared',
      relations: [{ kind: 'refines', to: `S:m${sharedItem.number}` }],
    })
    expect(shared.text).toContain('invalid_input')
    expect(shared.text).toContain('billing')
    expect(await rows(s.billing.id)).toHaveLength(0)
    // a bare handle means billing's item (review defect 4), stored as its uuid
    const ok = await propose(c, {
      title: 'Refines the billing rule',
      relations: [
        { kind: 'refines', to: `m${target.number}` },
        { kind: 'refines', to: target.id },
      ],
    })
    expect(ok.isError, ok.text).toBe(false)
    const [p] = await rows(s.billing.id)
    expect(p?.payload).toMatchObject({ relations: [{ kind: 'refines', to: target.id }] })
  })

  it('refuses an own-project uuid even when the number matches an item of the target', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.dev.secret)
    const own = await createItem(db(), { projectId: s.acme.id, title: 'Own item' })
    const r = await propose(c, { title: 'Wrong project', relations: [{ kind: 'supports', to: own.id }] })
    expect(r.text).toContain('not_found')
    expect(await rows(s.billing.id)).toHaveLength(0)
  })

  it('validates the content like a create (a bad tag fails at filing, not at accept)', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.dev.secret)
    const r = await propose(c, { title: 'Bad tags here', tags: ['Not A Slug!'] })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('invalid_input')
  })

  it('refuses a proposal that looks like it holds a secret (the target blocks MCP writes by default)', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.dev.secret)
    // an AWS-key-shaped value built at run time, so the repo holds no token-shaped literal
    const value = ['AKIA', 'Q7ZB2M4XK9TR3WNE'].join('')
    const r = await propose(c, { title: 'Billing export key', body: `key id ${value}` })
    expect(r.isError).toBe(true)
    expect(r.text).toMatch(/^ERR secret_detected: body looks like it holds an AWS access key id/)
    expect(r.text).not.toContain(value)
    expect(await rows(s.billing.id)).toHaveLength(0)
    const [a] = await audits(s.billing.id, 'item.secret_guard')
    expect(a).toMatchObject({ via: 'mcp', data: { action: 'blocked', fields: ['body'] } })
    expect(JSON.stringify(a)).not.toContain(value)
  })

  describe('the secret guard obeys the stricter of the two projects', () => {
    const guard = async (id: string, mode: 'off' | 'warn' | 'block') => {
      await db()
        .update(projects)
        .set({ settings: { write_guard: { secrets: mode } } })
        .where(eq(projects.id, id))
    }
    const keyBody = () => `key id ${['AKIA', 'Q7ZB2M4XK9TR3WNE'].join('')}`

    it('refuses when the proposing project blocks and the target is off', async () => {
      const s = await setup()
      await guard(s.acme.id, 'block')
      await guard(s.billing.id, 'off')
      const c = await s.connect(s.tokens.dev.secret)
      const r = await propose(c, { title: 'Billing export key', body: keyBody() })
      expect(r.isError).toBe(true)
      expect(r.text).toMatch(/^ERR secret_detected: body looks like it holds an AWS access key id/)
      expect(r.text).not.toContain('AKIAQ7ZB')
      expect(await rows(s.billing.id)).toHaveLength(0)
      const [a] = await audits(s.billing.id, 'item.secret_guard')
      expect(a).toMatchObject({ via: 'mcp', data: { action: 'blocked', fields: ['body'] } })
      expect(JSON.stringify(a)).not.toContain('AKIAQ7ZB')
    })

    it('saves when both projects are off', async () => {
      const s = await setup()
      await guard(s.acme.id, 'off')
      await guard(s.billing.id, 'off')
      const c = await s.connect(s.tokens.dev.secret)
      const r = await propose(c, { title: 'Billing export key', body: keyBody() })
      expect(r.isError).toBeFalsy()
      expect(await rows(s.billing.id)).toHaveLength(1)
      expect(await audits(s.billing.id, 'item.secret_guard')).toHaveLength(0)
    })

    it('refuses when the target blocks and the proposing project is off', async () => {
      const s = await setup()
      await guard(s.acme.id, 'off')
      await guard(s.billing.id, 'block')
      const c = await s.connect(s.tokens.dev.secret)
      const r = await propose(c, { title: 'Billing export key', body: keyBody() })
      expect(r.isError).toBe(true)
      expect(r.text).toContain('secret_detected')
      expect(await rows(s.billing.id)).toHaveLength(0)
    })

    it('files with a warned audit row when the stricter mode is warn', async () => {
      const s = await setup()
      await guard(s.acme.id, 'warn')
      await guard(s.billing.id, 'off')
      const c = await s.connect(s.tokens.dev.secret)
      const r = await propose(c, { title: 'Billing export key', body: keyBody() })
      expect(r.isError).toBeFalsy()
      expect(await rows(s.billing.id)).toHaveLength(1)
      const [a] = await audits(s.billing.id, 'item.secret_guard')
      expect(a).toMatchObject({ data: { action: 'warned', fields: ['body'] } })
      expect(JSON.stringify(a)).not.toContain('AKIAQ7ZB')
    })
  })

  it('caps the pending proposals per link', async () => {
    const s = await setup()
    await db()
      .insert(proposals)
      .values(
        Array.from({ length: PROPOSAL_PENDING_CAP }, (_, i) => ({
          projectId: s.billing.id,
          number: i + 1,
          linkId: s.link?.id,
          consumerId: s.acme.id,
          consumerSlug: 'acme',
          tokenName: 'x',
          op: 'remember' as const,
          payload: { title: `Filler ${i}` },
        })),
      )
    const c = await s.connect(s.tokens.dev.secret)
    const r = await propose(c, { title: 'One too many' })
    expect(r.isError).toBe(true)
    expect(r.text).toContain('proposal_limit')
    expect(await rows(s.billing.id)).toHaveLength(PROPOSAL_PENDING_CAP)
  })

  it('a project without a project param still writes into its own project', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.dev.secret)
    const r = await call(c, 'spoor_remember', { title: 'Own project note' })
    expect(r.text).toContain('OK created')
    expect(await rows(s.billing.id)).toHaveLength(0)
  })
})

async function filed(s: Awaited<ReturnType<typeof setup>>, args: Record<string, unknown> = {}) {
  const c = await s.connect(s.tokens.dev.secret)
  const r = await propose(c, { title: 'Invoices round half up', body: 'Always.', ...args })
  expect(r.isError, r.text).toBe(false)
  return c
}

describe('deciding in the web UI', () => {
  it('an editor of the target accepts: an item with provenance human, the origin on its revision, audit rows', async () => {
    const s = await setup()
    await filed(s)
    const target = await createItem(db(), { projectId: s.billing.id, title: 'Anchor rule' })
    await db()
      .update(proposals)
      .set({
        payload: sql`payload || ${JSON.stringify({ relations: [{ kind: 'refines', to: target.id }] })}::jsonb`,
      })
    const ed = await s.login('b-editor@example.com')
    const res = await ed.post('/api/v1/projects/billing/proposals/1/accept', {})
    expect(res.status).toBe(200)
    const body = await json<{
      proposal: { status: string; item: string; decided_by: string }
      item: { handle: string }
    }>(res)
    expect(body.proposal).toMatchObject({ status: 'accepted' })
    expect(body.item.handle).toMatch(/^m\d+$/)
    const [p] = await rows(s.billing.id)
    expect(p).toMatchObject({ status: 'accepted', decidedBy: s.bEditor.id })
    const [item] = await db()
      .select()
      .from(items)
      .where(eq(items.id, p?.itemId as string))
    expect(item).toMatchObject({
      title: 'Invoices round half up',
      provenance: 'human',
      projectId: s.billing.id,
    })
    const [rev] = await db()
      .select()
      .from(itemRevisions)
      .where(eq(itemRevisions.itemId, item?.id as string))
    expect(rev).toMatchObject({
      via: 'web',
      actorUserId: s.bEditor.id,
      origin: { proposal: 1, consumer: 'acme', token: 'dev laptop' },
    })
    const [acc] = await audits(s.billing.id, 'proposal.accept')
    expect(acc).toMatchObject({ itemId: item?.id, via: 'web', data: { proposal: 1, consumer: 'acme' } })
    expect(await audits(s.billing.id, 'item.create')).toHaveLength(1)
    // the edge went to the target item that the proposal named
    const edge = await db().execute(sql`SELECT kind, dst_id FROM edges WHERE src_id = ${item?.id}`)
    expect(edge.rows[0]).toMatchObject({ kind: 'refines', dst_id: target.id })
    // a second decision is refused
    const again = await ed.post('/api/v1/projects/billing/proposals/1/accept', {})
    expect(again.status).toBe(409)
    expect((await json<{ error: string }>(again)).error).toBe('proposal_state')
  })

  it('two accepts at once create exactly one item (the loser rolls back with the create)', async () => {
    const s = await setup()
    await filed(s)
    const ed = await s.login('b-editor@example.com')
    const before = (await db().select().from(items).where(eq(items.projectId, s.billing.id))).length
    const rs = await Promise.all([
      ed.post('/api/v1/projects/billing/proposals/1/accept', {}),
      ed.post('/api/v1/projects/billing/proposals/1/accept', {}),
    ])
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409])
    const after = (await db().select().from(items).where(eq(items.projectId, s.billing.id))).length
    expect(after).toBe(before + 1)
    expect(await audits(s.billing.id, 'proposal.accept')).toHaveLength(1)
  })

  it('a proposal older than 30 days cannot be accepted or rejected before the job sweeps it', async () => {
    const s = await setup()
    await filed(s)
    await db().update(proposals).set({ createdAt: sql`now() - interval '31 days'` })
    const ed = await s.login('b-editor@example.com')
    const a = await ed.post('/api/v1/projects/billing/proposals/1/accept', {})
    expect(a.status).toBe(409)
    expect((await rows(s.billing.id))[0]?.status).toBe('expired')
    expect(await audits(s.billing.id, 'item.create')).toHaveLength(0)
    // the expiry found at accept is audited like every other one
    const [expired] = await audits(s.billing.id, 'proposal.expire')
    expect(expired).toMatchObject({ via: 'system', data: { proposal: 1, consumer: 'acme' } })
  })

  it('a decision proposal becomes a decision memory, high confidence', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.dev.secret)
    await call(c, 'spoor_decide', { project: 'billing', title: 'Use Stripe', body: 'Cheaper.' })
    const ed = await s.login('b-editor@example.com')
    expect((await ed.post('/api/v1/projects/billing/proposals/1/accept', {})).status).toBe(200)
    const [p] = await rows(s.billing.id)
    const [item] = await db()
      .select()
      .from(items)
      .where(eq(items.id, p?.itemId as string))
    expect(item).toMatchObject({
      space: 'memories',
      type: 'decision',
      confidence: 'high',
      provenance: 'human',
    })
  })

  it('a viewer of the target and an outsider cannot decide; the outsider cannot see it exists', async () => {
    const s = await setup()
    await filed(s)
    const viewer = await s.login('b-viewer@example.com')
    expect((await viewer.post('/api/v1/projects/billing/proposals/1/accept', {})).status).toBe(403)
    expect((await viewer.post('/api/v1/projects/billing/proposals/1/reject', {})).status).toBe(403)
    // a viewer may read the queue
    const list = await json<{ items: { number: number }[]; pending: number }>(
      await viewer.get('/api/v1/projects/billing/proposals'),
    )
    expect(list).toMatchObject({ pending: 1, items: [{ number: 1 }] })
    const out = await s.login('out@example.com')
    const hidden = await out.post('/api/v1/projects/billing/proposals/1/accept', {})
    const none = await out.post('/api/v1/projects/no-such/proposals/1/accept', {})
    expect(hidden.status).toBe(404)
    expect(none.status).toBe(404)
    expect((await out.get('/api/v1/projects/billing/proposals')).status).toBe(404)
    expect((await rows(s.billing.id))[0]?.status).toBe('pending')
    expect(await itemCount(s.billing.id)).toBe(0)
  })

  it('a member of the consumer cannot decide a proposal into the provider', async () => {
    const s = await setup()
    await filed(s)
    const dev = await s.login('dev@example.com') // viewer in billing
    expect((await dev.post('/api/v1/projects/billing/proposals/1/accept', {})).status).toBe(403)
    const st = await s.login('stranger@example.com') // not a member of billing
    expect((await st.post('/api/v1/projects/billing/proposals/1/accept', {})).status).toBe(404)
  })

  it('reports a duplicate at accept time and keeps the proposal pending; accepting anyway keeps both', async () => {
    const s = await setup()
    await filed(s)
    const existing = await createItem(db(), { projectId: s.billing.id, title: 'Invoices round half up' })
    s.search.candidates = [
      {
        id: existing.id,
        number: existing.number,
        adrNumber: null,
        space: 'memories',
        title: existing.title,
        type: 'fact',
        revision: 1,
        lifecycle: 'active',
        cos: 1,
        sameText: true,
        values: null,
      },
    ]
    const ed = await s.login('b-editor@example.com')
    const res = await ed.post('/api/v1/projects/billing/proposals/1/accept', {})
    expect(res.status).toBe(409)
    const err = await json<{ error: string; details: { handle: string } }>(res)
    expect(err.error).toBe('proposal_duplicate')
    expect(err.details.handle).toBe(`m${existing.number}`)
    expect((await rows(s.billing.id))[0]?.status).toBe('pending')
    expect(await itemCount(s.billing.id)).toBe(1)
    const anyway = await ed.post('/api/v1/projects/billing/proposals/1/accept', { allow_duplicate: true })
    expect(anyway.status).toBe(200)
    expect(await itemCount(s.billing.id)).toBe(2)
  })

  it('drops a relation whose target was deleted since the filing and says so in the audit row', async () => {
    const s = await setup()
    const target = await createItem(db(), { projectId: s.billing.id, title: 'Soon gone' })
    await filed(s, { relations: [{ kind: 'supports', to: target.id }] })
    await withTx(db(), async (tx) => {
      await allowPurge(tx)
      await tx.delete(items).where(eq(items.id, target.id))
    })
    const ed = await s.login('b-editor@example.com')
    expect((await ed.post('/api/v1/projects/billing/proposals/1/accept', {})).status).toBe(200)
    const [acc] = await audits(s.billing.id, 'proposal.accept')
    expect(acc?.data).toMatchObject({ dropped_relations: 1 })
  })

  it('rejects: no item, status rejected, audited, and a decided proposal cannot be decided again', async () => {
    const s = await setup()
    await filed(s)
    const ed = await s.login('b-editor@example.com')
    const res = await ed.post('/api/v1/projects/billing/proposals/1/reject', {})
    expect(res.status).toBe(200)
    expect((await json<{ status: string }>(res)).status).toBe('rejected')
    expect(await itemCount(s.billing.id)).toBe(0)
    expect(await audits(s.billing.id, 'proposal.reject')).toHaveLength(1)
    expect((await ed.post('/api/v1/projects/billing/proposals/1/accept', {})).status).toBe(409)
    expect((await ed.get('/api/v1/projects/billing/proposals/9')).status).toBe(404)
    expect((await ed.get('/api/v1/projects/billing/proposals/zero')).status).toBe(404)
  })

  it('shows a proposal with its relations resolved in the target', async () => {
    const s = await setup()
    const target = await createItem(db(), { projectId: s.billing.id, title: 'Billing rule' })
    await filed(s, { relations: [{ kind: 'refines', to: `m${target.number}` }] })
    const ed = await s.login('b-viewer@example.com')
    const p = await json<{
      consumer: string
      token_name: string
      status: string
      payload: { title: string }
      relations: { kind: string; handle: string; title: string }[]
      expires_at: string
    }>(await ed.get('/api/v1/projects/billing/proposals/1'))
    expect(p).toMatchObject({
      consumer: 'acme',
      token_name: 'dev laptop',
      status: 'pending',
      payload: { title: 'Invoices round half up' },
      relations: [{ kind: 'refines', handle: `m${target.number}`, title: 'Billing rule' }],
    })
    expect(Date.parse(p.expires_at)).toBeGreaterThan(Date.now())
  })
})

describe('proposals end without a human', () => {
  it('a revoke expires the pending ones and keeps the history; accept is then refused', async () => {
    const s = await setup()
    await filed(s)
    const admin = await s.login('b-admin@example.com')
    const res = await admin.delete(`/api/v1/projects/billing/links/${s.link?.id}`)
    expect(res.status).toBe(204)
    const [p] = await rows(s.billing.id)
    expect(p).toMatchObject({ status: 'expired', linkId: s.link?.id })
    expect(p?.decidedAt).not.toBeNull()
    expect(await audits(s.billing.id, 'proposal.expire')).toHaveLength(1)
    const ed = await s.login('b-editor@example.com')
    expect((await ed.post('/api/v1/projects/billing/proposals/1/accept', {})).status).toBe(409)
    // the link row stays (revoked), so the proposal keeps its link
    expect(
      await db()
        .select()
        .from(projectLinks)
        .where(eq(projectLinks.id, s.link?.id as string)),
    ).toHaveLength(1)
  })

  it('switching the write mode back to none expires the pending ones', async () => {
    const s = await setup()
    await filed(s)
    const admin = await s.login('b-admin@example.com')
    const res = await admin.patch(`/api/v1/projects/billing/links/${s.link?.id}`, { write_mode: 'none' })
    expect(res.status).toBe(200)
    expect((await rows(s.billing.id))[0]?.status).toBe('expired')
  })

  it('the cleanup job expires a proposal pending for 30 days, and only that one', async () => {
    const s = await setup()
    const c = await filed(s)
    await propose(c, { title: 'A younger proposal' })
    await db()
      .update(proposals)
      .set({ createdAt: sql`now() - interval '31 days'` })
      .where(eq(proposals.number, 1))
    const n = await withTx(db(), (tx) => expireStale(tx))
    expect(n).toBe(1)
    const byNumber = Object.fromEntries((await rows(s.billing.id)).map((p) => [p.number, p.status]))
    expect(byNumber).toEqual({ 1: 'expired', 2: 'pending' })
    const [a] = await audits(s.billing.id, 'proposal.expire')
    expect(a).toMatchObject({ via: 'system' })
  })

  it('deleting the consumer project expires its pending proposals and keeps the target history', async () => {
    const s = await setup()
    await filed(s)
    const root = await createAdmin(db(), { email: 'root@example.com' })
    const ia = await s.login(root.email)
    expect((await ia.delete('/api/v1/projects/acme?confirm=acme')).status).toBe(204)
    const [p] = await rows(s.billing.id)
    expect(p).toMatchObject({ consumerId: null, linkId: null, consumerSlug: 'acme', status: 'expired' })
    expect(p?.decidedAt).not.toBeNull()
    expect(await audits(s.billing.id, 'proposal.expire')).toHaveLength(1)
    // no consumer, no link: it can no longer be accepted
    const ed = await s.login('b-editor@example.com')
    expect((await ed.post('/api/v1/projects/billing/proposals/1/accept', {})).status).toBe(409)
  })
})

describe('filing and revoking are serialised', () => {
  it('deleting the provider while a filing holds the link does not deadlock: the filing finishes, then the delete', async () => {
    const s = await setup()
    const root = await createAdmin(db(), { email: 'root@example.com' })
    const ia = await s.login(root.email)
    // a filing as ProposalService.file takes its locks: the link row, then the provider's project row
    const filer = await testPool().connect()
    try {
      await filer.query('BEGIN')
      await filer.query('SELECT id FROM project_links WHERE id = $1 FOR UPDATE', [s.link?.id])
      const del = ia.delete('/api/v1/projects/billing?confirm=billing').then((r) => r.status)
      await new Promise((r) => setTimeout(r, 300))
      await filer.query('SELECT 1 FROM projects WHERE id = $1 FOR UPDATE', [s.billing.id])
      await filer.query('COMMIT')
      expect(await del).toBe(204)
    } finally {
      filer.release()
    }
  })

  it('a filing that waits for a revoke files nothing: no pending proposal survives on a revoked link', async () => {
    const s = await setup()
    const c = await s.connect(s.tokens.dev.secret)
    let locked!: () => void
    const held = new Promise<void>((r) => {
      locked = r
    })
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    // a revoke as links/service.ts does it: the link row is locked, then changed, committed after a pause
    const revoke = withTx(db(), async (tx) => {
      await tx.execute(sql`SELECT 1 FROM project_links WHERE id = ${s.link?.id} FOR UPDATE`)
      locked()
      await gate
      await tx
        .update(projectLinks)
        .set({ status: 'revoked' })
        .where(eq(projectLinks.id, s.link?.id as string))
    })
    await held
    const filing = propose(c, { title: 'Races a revoke' })
    await new Promise((r) => setTimeout(r, 300))
    release()
    await revoke
    const r = await filing
    expect(r.isError).toBe(true)
    expect(r.text).toContain('not_found')
    expect(await rows(s.billing.id)).toHaveLength(0)
  })
})

describe('proposals and export', () => {
  it('the export of the target project carries no proposal', async () => {
    const s = await setup()
    // the audit history of billing (which goes out with its export) names the proposal; its payload is not exported
    await filed(s, { body: 'Payload body that must not leave through an export' })
    const admin = await s.login('b-admin@example.com')
    const res = await admin.get('/api/v1/projects/billing/export')
    expect(res.status).toBe(200)
    const files = readZip(new Uint8Array(await res.arrayBuffer()), () => true)
    const text = [...files.values()].map((b) => new TextDecoder().decode(b)).join('\n')
    expect(text).not.toContain('Payload body that must not leave')
    expect([...files.keys()].some((k) => /proposal/i.test(k))).toBe(false)
  })
})
