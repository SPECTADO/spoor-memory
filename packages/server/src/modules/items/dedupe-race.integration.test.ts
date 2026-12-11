// The same-text refusal of MCP creates (search-and-digest.md section 5, ADR-0025) under parallel writers and
// embedding outages: it is checked in SQL inside the create's transaction, after the project row lock, so it
// needs no vector and two concurrent creates of one text save one item.
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import { testDb } from '../../../test/db.js'
import { addMember, createItem, createProject, createUser } from '../../../test/factories.js'
import { testApp } from '../../../test/http.js'
import { stubPorts } from '../../../test/ports.js'
import { auditLog, items } from '../../db/schema.js'
import type { AuthContext } from '../../lib/auth-context.js'
import type { DbOrTx, Tx } from '../../lib/db.js'
import type {
  ChunkSource,
  DedupeCandidate,
  DedupeQuery,
  IndexedItem,
  PreparedChunks,
  SearchPort,
} from '../../ports.js'
import type { Caller } from './writes.js'

const db = () => testDb()
const ROUNDS = 5

/** No candidates; `skipped` = no probe vector (provider down). `gate`: callers wait until `n` have arrived. */
class FakeSearch implements SearchPort {
  skipped = false
  candidates: DedupeCandidate[] = []
  gate: { n: number; arrived: number; open: () => void; opened: Promise<void> } | null = null
  async prepareChunks(source: ChunkSource): Promise<PreparedChunks> {
    return { source, models: ['fake'], chunks: [], pending: this.skipped }
  }
  async dedupeCandidates(_db: DbOrTx, _q: DedupeQuery) {
    const g = this.gate
    if (g) {
      g.arrived++
      if (g.arrived >= g.n) g.open()
      await g.opened
    }
    return { candidates: this.skipped ? [] : this.candidates, skipped: this.skipped }
  }
  async indexItemChunks(_tx: Tx, _item: IndexedItem, prepared: PreparedChunks) {
    return { embeddingPending: prepared.pending }
  }
  async relatedCandidates() {
    return { candidates: [], pending: true }
  }
  /** Both creates pass the pre-transaction check before either inserts: the race of two parallel agents. */
  barrier(n: number) {
    let open = () => {}
    const opened = new Promise<void>((r) => {
      open = r
    })
    this.gate = { n, arrived: 0, open, opened }
  }
}

let search: FakeSearch
let svc: ReturnType<typeof testApp>['modules']['items']['items']
let acme: { id: string; slug: string }
let caller: Caller
beforeEach(async () => {
  search = new FakeSearch()
  const { modules } = testApp({ ports: stubPorts({ search }) })
  svc = modules.items.items
  acme = await createProject(db(), { slug: 'acme' })
  const u = await createUser(db())
  await addMember(db(), acme.id, u.id, 'editor')
  const ctx: AuthContext = {
    user: { id: u.id, email: u.email, name: u.name, isAdmin: false, sharedEditor: false },
    project: { id: acme.id, slug: 'acme', name: 'acme', kind: 'project' },
    role: 'editor',
    via: 'bearer',
    tokenId: '00000000-0000-4000-8000-000000000001',
    clientName: 'claude-code/2.1.303',
  }
  caller = { ctx, via: 'mcp', project: { id: acme.id, slug: 'acme', kind: 'project' } }
})

const countLike = async (title: string) =>
  (
    await db()
      .select({ id: items.id })
      .from(items)
      .where(and(eq(items.projectId, acme.id), eq(items.title, title)))
  ).length

describe('concurrent MCP creates of the same text', () => {
  it('one is saved, the other is refused as same_text', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const title = `Sessions live in Postgres ${round}`
      search.barrier(2)
      const mk = () =>
        svc.create(caller, 'memories', { title, body: 'Not in JWTs.', type: 'fact' }, { dedupe: 'block' })
      const res = await Promise.all([mk(), mk()])
      search.gate = null
      const saved = res.filter((r) => r.item !== null)
      const refused = res.filter((r) => r.duplicate !== null)
      expect(saved).toHaveLength(1)
      expect(refused).toHaveLength(1)
      expect(refused[0]?.duplicate).toMatchObject({ id: saved[0]?.row?.id, match: 'same_text' })
      expect(await countLike(title)).toBe(1)
    }
  })

  it('web creates (warn) of the same text are both saved', async () => {
    search.barrier(2)
    const title = 'Web twins'
    const mk = () =>
      svc.create({ ...caller, via: 'web' }, 'memories', { title, type: 'fact' }, { dedupe: 'warn' })
    const res = await Promise.all([mk(), mk()])
    expect(res.every((r) => r.item !== null)).toBe(true)
    expect(await countLike(title)).toBe(2)
  })
})

describe('the same text while no probe vector exists (provider down)', () => {
  beforeEach(() => {
    search.skipped = true
  })

  it('an MCP create of an existing text is refused, ignoring case and whitespace runs', async () => {
    const existing = await createItem(db(), {
      projectId: acme.id,
      title: 'Sessions live in Postgres',
      body: 'Not in \n JWTs.',
    })
    const r = await svc.create(
      caller,
      'memories',
      { title: '  sessions LIVE in postgres', body: 'not in JWTs.', type: 'fact' },
      { dedupe: 'block' },
    )
    expect(r.item).toBeNull()
    expect(r.duplicate).toMatchObject({ id: existing.id, match: 'same_text', cos: 1, revision: 1 })
    expect(await countLike('  sessions LIVE in postgres')).toBe(0)
    const [hit] = await db().select().from(auditLog).where(eq(auditLog.action, 'item.dedupe_hit'))
    expect(hit?.summary).toBe(`duplicate of m${existing.number} refused`)
    const [after] = await db().select().from(items).where(eq(items.id, existing.id))
    expect(after?.lastUsedAt).not.toBeNull()
  })

  it('a different body is saved with the skipped note', async () => {
    await createItem(db(), { projectId: acme.id, title: 'Sessions live in Postgres', body: 'Not in JWTs.' })
    const r = await svc.create(
      caller,
      'memories',
      { title: 'Sessions live in Postgres', body: 'Not in Redis.', type: 'fact' },
      { dedupe: 'block' },
    )
    expect(r.item).not.toBeNull()
    expect(r.notes).toEqual(['duplicate check skipped'])
  })

  it('keeps the section 5 scope: allow_duplicate, decisions, other spaces, filters, type rule, supersedes target', async () => {
    const mk = (
      space: 'memories' | 'docs' | 'decisions',
      title: string,
      extra: Record<string, unknown> = {},
    ) =>
      svc.create(
        caller,
        space,
        { title, ...(space === 'memories' ? { type: 'fact' } : {}), ...extra },
        { dedupe: 'block' },
      )
    await createItem(db(), { projectId: acme.id, title: 'Twin' })
    // allow_duplicate skips it
    expect((await mk('memories', 'Twin', { allow_duplicate: true })).item).not.toBeNull()
    // another space is not compared
    expect((await mk('docs', 'Twin')).item).not.toBeNull()
    // decisions are never checked
    await createItem(db(), { projectId: acme.id, space: 'decisions', title: 'A decision' })
    expect((await mk('decisions', 'A decision')).item).not.toBeNull()
    // archived, superseded, deprecated and expired items do not match
    for (const [title, set] of [
      [
        'Archived twin',
        { lifecycle: 'archived' as const, archivedAt: new Date(), archiveReason: 'manual' as const },
      ],
      ['Superseded twin', { status: 'superseded' as const }],
    ] as const) {
      const twin = await createItem(db(), { projectId: acme.id, title })
      await db().update(items).set(set).where(eq(items.id, twin.id))
      expect((await mk('memories', title)).item, title).not.toBeNull()
    }
    const expired = await createItem(db(), { projectId: acme.id, title: 'Expired twin', type: 'observation' })
    await db()
      .update(items)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(items.id, expired.id))
    expect((await mk('memories', 'Expired twin', { type: 'observation' })).item).not.toBeNull()
    // a fact is never a duplicate of an observation; an observation is one of an observation
    await createItem(db(), { projectId: acme.id, title: 'Observed', type: 'observation' })
    expect((await mk('memories', 'Observed')).item).not.toBeNull()
    expect((await mk('memories', 'Observed', { type: 'observation' })).duplicate).toMatchObject({
      match: 'same_text',
    })
    // the supersedes target is excluded
    const old = await createItem(db(), { projectId: acme.id, title: 'Replace me' })
    expect((await mk('memories', 'Replace me', { supersedes: `m${old.number}` })).item).not.toBeNull()
  })

  it('a web create (warn) of an existing text is saved', async () => {
    await createItem(db(), { projectId: acme.id, title: 'Web twin' })
    const r = await svc.create(
      { ...caller, via: 'web' },
      'memories',
      { title: 'Web twin', type: 'fact' },
      { dedupe: 'warn' },
    )
    expect(r.item).not.toBeNull()
  })
})
