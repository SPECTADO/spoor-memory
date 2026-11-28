// The skills space (ADR-0044) through the cookie REST API: the library's human-only rules on skill K3 for
// every kind of caller, the skill keys (`name`, `description`, `required`), one live skill per name, which
// skills are active in a project (own + required shared + switched-on optional shared, an own skill hides a
// shared one), the `skills.optional` setting and its rewrite when a shared skill is renamed, and export /
// import.
//
// Actors: IA instance admin, PA project admin, LE editor with the library flag, LV viewer with the flag,
// ED editor without it, VW viewer without it (all six in the web UI); SE a shared editor; UT a user token of
// LE (a library-right holder) on the CLI bearer routes; MCP the real tool handlers with an editor token.
import { and, eq, inArray, sql } from 'drizzle-orm'
import { strToU8, unzipSync } from 'fflate'
import { pino } from 'pino'
import { beforeEach, describe, expect, it } from 'vitest'
import { testDb } from '../../../test/db.js'
import {
  addMember,
  createAdmin,
  createItem,
  createProject,
  createSharedProject,
  createToken,
  createUser,
} from '../../../test/factories.js'
import { Client, json, loginAs, TEST_ORIGIN, testApp } from '../../../test/http.js'
import { stubPorts } from '../../../test/ports.js'
import { auditLog, edges, itemRevisions, items, projects } from '../../db/schema.js'
import type { AuthContext } from '../../lib/auth-context.js'
import { pgError } from '../../lib/db.js'
import { ApiError } from '../../lib/errors.js'
import {
  buildAuthExtra,
  docWriteTool,
  type McpServices,
  relateTool,
  rememberTool,
  verifyTool,
} from '../mcp/handlers.js'
import { docWriteInput, relateInput, rememberInput, verifyInput } from '../mcp/tools.js'
import { writeZip } from '../transfer/zip.js'
import { mapEdgeError } from './links.js'
import { activeSkills, inactiveSharedSkillIds } from './skills.js'
import { libraryGuardError } from './writes.js'

const db = () => testDb()
const P = '/api/v1/projects/acme'
const SH = '/api/v1/projects/_shared'

const WEB = ['IA', 'PA', 'LE', 'LV', 'ED', 'VW'] as const
type WebActor = (typeof WEB)[number]

const skill = (name: string, more: Record<string, unknown> = {}) => ({
  title: `Skill ${name}`,
  body: `# ${name}\n\nDo the thing.`,
  extra: { name, description: `Use ${name} when it fits.`, ...more },
})

async function seed() {
  const { app, modules } = testApp({ ports: stubPorts() })
  const shared = await createSharedProject(db())
  const acme = await createProject(db(), { slug: 'acme' })
  const other = await createProject(db(), { slug: 'other' })
  const users = {
    IA: await createAdmin(db()),
    PA: await createUser(db()),
    LE: await createUser(db()),
    LV: await createUser(db()),
    ED: await createUser(db()),
    VW: await createUser(db()),
  }
  const se = await createUser(db(), { sharedEditor: true })
  await addMember(db(), acme.id, users.PA.id, 'admin')
  await addMember(db(), acme.id, users.LE.id, 'editor', { libraryEditor: true })
  await addMember(db(), acme.id, users.LV.id, 'viewer', { libraryEditor: true })
  await addMember(db(), acme.id, users.ED.id, 'editor')
  await addMember(db(), acme.id, users.VW.id, 'viewer')
  // m1, d2, K3, L4 (one shared counter)
  const m1 = await createItem(db(), { projectId: acme.id, slug: 'session-store', title: 'Session store' })
  const d2 = await createItem(db(), { projectId: acme.id, space: 'docs', slug: 'some-doc', title: 'A doc' })
  const K3 = await createItem(db(), {
    projectId: acme.id,
    space: 'skills',
    slug: 'code-review',
    title: 'Code review',
    extras: { name: 'code-review', description: 'Review a diff before a commit.' },
  })
  const L4 = await createItem(db(), { projectId: acme.id, space: 'library', slug: 'guide', title: 'Guide' })
  const ut = await createToken(db(), { projectId: acme.id, userId: users.LE.id })
  const services: McpServices = {
    items: modules.items.items,
    search: modules.search.search,
    context: modules.search.context,
    logger: pino({ level: 'silent' }),
  }
  const auth: AuthContext & { project: NonNullable<AuthContext['project']> } = {
    user: {
      id: users.ED.id,
      email: users.ED.email,
      name: users.ED.name,
      isAdmin: false,
      sharedEditor: false,
    },
    project: { id: acme.id, slug: 'acme', name: acme.name, kind: 'project' },
    role: 'editor',
    via: 'bearer',
    tokenId: ut.id,
    clientName: 'claude-code/2.1.331',
  }
  const mcpX = buildAuthExtra(auth, shared.id, 'req-1')
  const clients = new Map<string, Client>()
  const web = async (a: WebActor | 'SE') => {
    let c = clients.get(a)
    if (!c) {
      const u = a === 'SE' ? se : users[a]
      c = await loginAs(app, u.email, u.password)
      clients.set(a, c)
    }
    return c
  }
  const bearer = (path: string, body: unknown) =>
    new Client(app).request('POST', `/p/acme/api${path}`, {
      body,
      origin: null,
      headers: { authorization: `Bearer ${ut.secret}`, 'user-agent': 'spoor-cli/0.9.0' },
    })
  return {
    app,
    items: modules.items.items,
    services,
    mcpX,
    shared,
    acme,
    other,
    users,
    m1,
    d2,
    K3,
    L4,
    web,
    bearer,
  }
}
type Ctx = Awaited<ReturnType<typeof seed>>

let s: Ctx
beforeEach(async () => {
  s = await seed()
})

const SHORT: Record<string, string> = {
  read_only_space: 'RO',
  forbidden: 'FB',
  wrong_space: 'WS',
  invalid_input: 'II',
  already_exists: 'AE',
}

/** `201`, `RO`, `FB`, `WS`, `II`, `AE`, or `<status> <code>` for anything unexpected. */
async function outcome(r: Response): Promise<string> {
  if (r.status < 300) return String(r.status)
  const b = await json<{ error: string }>(r)
  return SHORT[b.error] ?? `${r.status} ${b.error}`
}

async function called(p: Promise<unknown>): Promise<string> {
  try {
    await p
    return 'ok'
  } catch (e) {
    if (e instanceof ApiError) return SHORT[e.code] ?? e.code
    throw e
  }
}

type Created = {
  item: { id: string; handle: string; slug: string; revision: number; extra: Record<string, unknown> }
}
const create = async (c: Client, base: string, body: unknown) => {
  const r = await c.post(`${base}/spaces/skills/items`, body)
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(201)
  return (await json<Created>(r)).item
}
const archiveRow = (id: string) =>
  db()
    .update(items)
    .set({ lifecycle: 'archived', archivedAt: sql`now()`, archiveReason: 'manual' })
    .where(eq(items.id, id))
const optionalOf = async (projectId: string) => {
  const [p] = await db()
    .select({ settings: projects.settings })
    .from(projects)
    .where(eq(projects.id, projectId))
  return ((p?.settings ?? {}) as { skills?: { optional?: string[] } }).skills?.optional
}

// ---- who may write a skill -----------------------------------------------------------------------------

describe('skills are written by humans holding the library right (ADR-0044)', () => {
  /** IA, PA, LE and LV hold `library.write`; ED meets the human-only rule, VW the viewer guard. */
  const humans = (ok: string) => ({ IA: ok, PA: ok, LE: ok, LV: ok, ED: 'RO', VW: 'FB' })
  const ROWS: { row: string; run: (c: Client) => Promise<Response>; expected: Record<WebActor, string> }[] = [
    {
      row: 'POST spaces/skills/items',
      run: (c) => c.post(`${P}/spaces/skills/items`, skill('deploy')),
      expected: humans('201'),
    },
    {
      row: 'PATCH items/K3',
      run: (c) => c.patch(`${P}/items/K3`, { revision: 1, body: 'New steps.' }),
      expected: humans('200'),
    },
    { row: 'POST items/K3/pin', run: (c) => c.post(`${P}/items/K3/pin`, {}), expected: humans('WS') },
    { row: 'POST items/K3/verify', run: (c) => c.post(`${P}/items/K3/verify`, {}), expected: humans('WS') },
    {
      row: 'POST items/K3/archive',
      run: (c) => c.post(`${P}/items/K3/archive`, {}),
      expected: humans('200'),
    },
    {
      row: 'POST items/K3/supersede',
      run: (c) => c.post(`${P}/items/K3/supersede`, { new: { title: 'Newer', type: 'fact' } }),
      expected: humans('WS'),
    },
    {
      row: 'POST items/K3/edges refines d2',
      run: (c) => c.post(`${P}/items/K3/edges`, { kind: 'refines', to: 'd2' }),
      expected: humans('201'),
    },
    {
      row: 'DELETE items/K3 (item.delete: admins)',
      run: (c) => c.delete(`${P}/items/K3?confirm=K3`),
      expected: { IA: '204', PA: '204', LE: 'FB', LV: 'FB', ED: 'FB', VW: 'FB' },
    },
  ]
  const cases = ROWS.flatMap((r) => WEB.map((actor) => ({ ...r, actor, want: r.expected[actor] })))
  it.each(cases)('$row · $actor → $want', async ({ run, actor, want }) => {
    expect(await outcome(await run(await s.web(actor)))).toBe(want)
  })

  it('agents and tokens never write a skill: MCP tools, the create service, CLI push and adr/import', async () => {
    const mcp = {
      remember: (a: unknown) => rememberTool(s.services)(rememberInput.parse(a), s.mcpX, {}),
      docWrite: (a: unknown) => docWriteTool(s.services)(docWriteInput.parse(a), s.mcpX, {}),
      relate: (a: unknown) => relateTool(s.services)(relateInput.parse(a), s.mcpX, {}),
      verify: (a: unknown) => verifyTool(s.services)(verifyInput.parse(a), s.mcpX, {}),
    }
    expect(await called(mcp.docWrite({ id: 'K3', revision: 1, title: 'Hijacked', body: 'x' }))).toBe('RO')
    expect(await called(mcp.remember({ id: 'K3', revision: 1, title: 'Hijacked' }))).toBe('RO')
    expect(await called(mcp.relate({ from: 'K3', kind: 'refines', to: 'm1' }))).toBe('RO')
    expect(String(await mcp.verify({ ids: ['K3'] }))).toMatch(/skipped: K3 read_only_space/)
    // an agent may point at a skill, as at a library page
    expect(await called(mcp.relate({ from: 'm1', kind: 'refines', to: 'K3' }))).toBe('ok')
    const agent = {
      ctx: s.mcpX.auth,
      via: 'mcp' as const,
      project: { id: s.acme.id, slug: 'acme', kind: 'project' as const },
    }
    expect(await called(s.items.create(agent, 'skills', skill('agent-made')))).toBe('RO')
    // the CLI: a library-right holder's token is still a token
    const push = await s.bearer('/push', {
      space: 'docs',
      source_path: 'docs/code-review.md',
      content: `---\nspoor_id: ${s.K3.id}\n---\n# Hijacked\n`,
    })
    expect(await outcome(push)).toBe('RO')
    const [row] = await db().select().from(items).where(eq(items.id, s.K3.id))
    expect(row).toMatchObject({ title: 'Code review', revision: 1, provenance: 'human' })
    expect(
      await json(await (await s.web('ED')).patch(`${P}/items/K3`, { revision: 1, title: 'x' })),
    ).toMatchObject({
      error: 'read_only_space',
      message: 'Skills are read-only here.',
    })
  })

  it('a flagged viewer writes skills and nothing else; can_edit_library covers skills', async () => {
    const lv = await s.web('LV')
    expect(await outcome(await lv.patch(`${P}/items/m1`, { revision: 1, title: 'x' }))).toBe('FB')
    expect(await outcome(await lv.patch(`${P}/items/K3`, { revision: 1, title: 'Reviewing code' }))).toBe(
      '200',
    )
    const revs = await db().select().from(itemRevisions).where(eq(itemRevisions.itemId, s.K3.id))
    expect(revs.map((r) => r.via)).toEqual(['web', 'web'])
    expect(await json(await lv.get(P))).toMatchObject({ can_edit_library: true })
    expect(await json(await (await s.web('ED')).get(P))).toMatchObject({ can_edit_library: false })
  })

  it('the shared skills (S:K<n>): instance admins and shared editors write them, projects only read', async () => {
    const se = await s.web('SE')
    const k = await create(se, SH, skill('org-style', { required: true }))
    expect(k.handle).toBe('K1')
    expect(await outcome(await (await s.web('LE')).post(`${SH}/spaces/skills/items`, skill('nope')))).toBe(
      'FB',
    )
    expect(
      await outcome(await (await s.web('PA')).patch(`${SH}/items/K1`, { revision: 1, title: 'x' })),
    ).toBe('FB')
    const ed = await s.web('ED')
    expect(await json(await ed.get(`${P}/items/S:K1`))).toMatchObject({
      handle: 'S:K1',
      space: 'skills',
      extra: { name: 'org-style', required: true },
    })
    expect(
      await outcome(await (await s.web('PA')).patch(`${P}/items/S:K1`, { revision: 1, title: 'x' })),
    ).toBe('RO')
    expect(await outcome(await ed.post(`${P}/items/m1/edges`, { kind: 'refines', to: 'S:K1' }))).toBe('201')
    expect(await outcome(await (await s.web('IA')).delete(`${SH}/items/K1?confirm=K1`))).toBe('204')
  })
})

// ---- the skill keys ------------------------------------------------------------------------------------

describe('a skill is one document: name, description and the body', () => {
  it('create: handle K<n>, slug from the name, the keys in extra, status active, never pinned', async () => {
    const le = await s.web('LE')
    const k = await create(le, P, skill('deploy-app'))
    expect(k).toMatchObject({
      handle: 'K5',
      slug: 'deploy-app',
      space: 'skills',
      status: 'active',
      pinned: false,
      extra: { name: 'deploy-app', description: 'Use deploy-app when it fits.' },
    })
    // a name shaped like a handle gets the x- slug; the name itself is kept
    expect((await create(le, P, skill('k9'))).slug).toBe('x-k9')
    const byHandle = await json<{ id: string }>(await le.get(`${P}/items/k5`))
    expect(byHandle.id).toBe(k.id)
    const list = await json<{ items: { handle: string }[] }>(
      await le.get(`${P}/spaces/skills/items?sort=number&dir=asc`),
    )
    expect(list.items.map((i) => i.handle)).toEqual(['K3', 'K5', 'K6'])
    expect(
      await outcome(await le.post(`${P}/spaces/skills/items`, { ...skill('pinned-one'), pinned: true })),
    ).toBe('II')
    expect(await outcome(await le.patch(`${P}/items/K5`, { revision: 1, status: 'superseded' }))).toBe('II')
    const [rev] = await db().select().from(itemRevisions).where(eq(itemRevisions.itemId, k.id))
    expect(rev?.frontmatter).toMatchObject({
      name: 'deploy-app',
      description: 'Use deploy-app when it fits.',
    })
  })

  it.each([
    ['no name', { description: 'd' }, 'extra.name'],
    ['no description', { name: 'a' }, 'extra.description'],
    ['upper case', { name: 'Deploy', description: 'd' }, 'extra.name'],
    ['double hyphen', { name: 'a--b', description: 'd' }, 'extra.name'],
    ['leading hyphen', { name: '-a', description: 'd' }, 'extra.name'],
    ['trailing hyphen', { name: 'a-', description: 'd' }, 'extra.name'],
    ['65 characters', { name: 'x'.repeat(65), description: 'd' }, 'extra.name'],
    ['empty description', { name: 'a', description: '  ' }, 'extra.description'],
    ['1025 characters', { name: 'a', description: 'x'.repeat(1025) }, 'extra.description'],
    ['required is not a boolean', { name: 'a', description: 'd', required: 'yes' }, 'extra.required'],
    ['required on a project skill', { name: 'a', description: 'd', required: true }, 'extra.required'],
  ])('refuses %s', async (_what, extra, path) => {
    const r = await (await s.web('LE')).post(`${P}/spaces/skills/items`, { title: 'T', extra })
    expect(await json(r)).toMatchObject({ error: 'invalid_input', details: { issues: [{ path }] } })
  })

  it('accepts the limits; required: false on a project skill is dropped; other spaces keep these as plain extras', async () => {
    const le = await s.web('LE')
    const k = await create(le, P, {
      title: 'Edge',
      extra: { name: 'x'.repeat(64), description: 'x'.repeat(1024), required: false, owner: 'ops' },
    })
    expect(k.extra).toEqual({ name: 'x'.repeat(64), description: 'x'.repeat(1024), owner: 'ops' })
    const lib = await le.post(`${P}/spaces/library/items`, {
      title: 'Page',
      extra: { name: 'Any Thing', required: 'x' },
    })
    expect(lib.status).toBe(201)
  })

  it('PATCH: extra replaces the keys as a whole and is validated; without extra they stay', async () => {
    const le = await s.web('LE')
    expect(
      await outcome(await le.patch(`${P}/items/K3`, { revision: 1, extra: { name: 'code-review' } })),
    ).toBe('II')
    const r = await le.patch(`${P}/items/K3`, {
      revision: 1,
      extra: { name: 'review-code', description: 'Review a diff.' },
    })
    expect(await json(r)).toMatchObject({
      item: { revision: 2, slug: 'code-review', extra: { name: 'review-code' } },
    })
    const body = await le.patch(`${P}/items/K3`, { revision: 2, body: 'Steps.' })
    expect(await json(body)).toMatchObject({ item: { revision: 3, extra: { name: 'review-code' } } })
  })

  it('one live skill per name: a second is 409, an archived one frees the name, a restore needs it back', async () => {
    const le = await s.web('LE')
    const dup = await le.post(`${P}/spaces/skills/items`, skill('code-review'))
    expect(await json(dup)).toMatchObject({
      error: 'already_exists',
      details: { name: 'code-review', handle: 'K3', revision: 1 },
    })
    const k5 = await create(le, P, skill('deploy'))
    expect(
      await outcome(
        await le.patch(`${P}/items/K5`, { revision: 1, extra: { name: 'code-review', description: 'd' } }),
      ),
    ).toBe('AE')
    expect(await outcome(await le.post(`${P}/items/K3/archive`, {}))).toBe('200')
    const k6 = await create(le, P, skill('code-review'))
    expect(k6.handle).toBe('K6')
    const restore = await le.post(`${P}/items/K3/restore`, {})
    expect(await json(restore)).toMatchObject({ error: 'already_exists', details: { handle: 'K6' } })
    // an archived skill may be renamed out of the way, then restored
    expect(
      await outcome(
        await le.patch(`${P}/items/K3`, { revision: 1, extra: { name: 'old-review', description: 'd' } }),
      ),
    ).toBe('200')
    expect(await outcome(await le.post(`${P}/items/K3/restore`, {}))).toBe('200')
    // the same name in another project, and in _shared, is fine
    await createItem(db(), {
      projectId: s.other.id,
      space: 'skills',
      extras: { name: 'deploy', description: 'd' },
    })
    expect((await create(await s.web('SE'), SH, skill('deploy'))).handle).toBe('K1')
    expect(k5.handle).toBe('K5')
  })

  it('the database holds the shape and the name: check and unique index', async () => {
    const insert = (extras: Record<string, unknown>, more: Partial<typeof items.$inferInsert> = {}) =>
      createItem(db(), { projectId: s.acme.id, space: 'skills', extras, ...(more as object) }).then(
        () => 'ok',
        (e: unknown) => `${pgError(e)?.code} ${pgError(e)?.constraint}`,
      )
    expect(await insert({ name: 'ok-name', description: 'd' })).toBe('ok')
    for (const bad of [
      {},
      { name: 'a' },
      { description: 'd' },
      { name: 'Bad', description: 'd' },
      { name: 'a--b', description: 'd' },
      { name: 7, description: 'd' },
      { name: 'x'.repeat(65), description: 'd' },
      { name: 'a', description: '' },
      { name: 'a', description: 'x'.repeat(1025) },
      { name: 'a', description: 'd', required: 'yes' },
    ])
      expect(await insert(bad), JSON.stringify(bad).slice(0, 60)).toBe('23514 items_skills_shape_check')
    expect(await insert({ name: 'code-review', description: 'd' })).toBe('23505 items_skill_name_uq')
    expect(await insert({ name: 'p', description: 'd' }, { pinned: true })).toBe(
      '23514 items_skills_shape_check',
    )
    expect(await insert({ name: 'q', description: 'd' }, { provenance: 'agent' })).toBe(
      '23514 items_skills_shape_check',
    )
  })
})

// ---- links ---------------------------------------------------------------------------------------------

describe('skill links follow the library rules', () => {
  it('conflicts_with never joins a skill and an agent-writable item; supersedes never points at one', async () => {
    const le = await s.web('LE')
    const ed = await s.web('ED')
    expect(await outcome(await le.post(`${P}/items/K3/edges`, { kind: 'conflicts_with', to: 'd2' }))).toBe(
      'WS',
    )
    expect(await outcome(await ed.post(`${P}/items/m1/edges`, { kind: 'conflicts_with', to: 'K3' }))).toBe(
      'WS',
    )
    expect(
      await outcome(
        await ed.post(`${P}/spaces/memories/items`, { title: 'N', type: 'fact', supersedes: 'K3' }),
      ),
    ).toBe('RO')
    // the human-only spaces are one side: a skill and a library page may be joined either way
    expect(await outcome(await le.post(`${P}/items/K3/edges`, { kind: 'conflicts_with', to: 'L4' }))).toBe(
      '201',
    )
    for (const kind of ['supports', 'depends_on'])
      expect(await outcome(await le.post(`${P}/items/K3/edges`, { kind, to: 'm1' }))).toBe('201')
  })

  it('SPL01 and SPL02 cover skills and answer as API errors', async () => {
    const edge = (srcId: string, kind: 'conflicts_with' | 'supersedes' | 'drafted_from', dstId: string) =>
      db()
        .insert(edges)
        .values({ projectId: s.acme.id, srcId, kind, dstRef: dstId, dstId })
        .then(
          () => 'ok',
          (e: unknown) => e,
        )
    const a = await edge(s.K3.id, 'conflicts_with', s.d2.id)
    expect(pgError(a)?.code).toBe('SPL01')
    expect(() => mapEdgeError(a)).toThrow(expect.objectContaining({ code: 'wrong_space' }))
    expect(pgError(await edge(s.m1.id, 'supersedes', s.K3.id))?.code).toBe('SPL01')
    expect(pgError(await edge(s.d2.id, 'drafted_from', s.K3.id))?.code).toBe('SPL01')
    expect(await edge(s.K3.id, 'conflicts_with', s.L4.id)).toBe('ok')
    const rev = (via: 'mcp' | 'cli' | 'web') =>
      db()
        .insert(itemRevisions)
        .values({
          itemId: s.K3.id,
          revision: via === 'web' ? 2 : 3,
          title: 'x',
          body: '',
          status: 'active',
          frontmatter: {},
          change: 'update',
          actorLabel: 'a',
          via,
        })
        .then(
          () => 'ok',
          (e: unknown) => e,
        )
    expect(await rev('web')).toBe('ok')
    for (const via of ['mcp', 'cli'] as const) {
      const err = await rev(via)
      expect(pgError(err)?.code).toBe('SPL02')
      expect(libraryGuardError(err, 'skills')).toMatchObject({
        code: 'read_only_space',
        publicMessage: 'Skills are read-only here.',
      })
    }
  })

  it('[[K3]] and the skill slug resolve; a skill wins a slug over a later doc and keeps its links', async () => {
    const ed = await s.web('ED')
    const le = await s.web('LE')
    const m = await ed.post(`${P}/spaces/memories/items`, {
      title: 'Uses the skill',
      type: 'fact',
      body: 'See [[K3]] and [[code-review]] and [[later-skill]].',
    })
    const mid = (await json<{ item: { id: string } }>(m)).item.id
    const linksOf = async (srcId: string) =>
      Object.fromEntries(
        (
          await db()
            .select()
            .from(edges)
            .where(and(eq(edges.srcId, srcId), eq(edges.kind, 'wikilink')))
        ).map((e) => [e.dstRef, e.dstId]),
      )
    expect(await linksOf(mid)).toEqual({ k3: s.K3.id, 'code-review': s.K3.id, 'later-skill': null })
    // a doc with the skill's slug does not take the link over; a new skill claims the dangling one
    await ed.post(`${P}/spaces/docs/items`, { title: 'Code review', slug: 'code-review' })
    const later = await create(le, P, skill('later-skill'))
    expect(await linksOf(mid)).toEqual({ k3: s.K3.id, 'code-review': s.K3.id, 'later-skill': later.id })
    // a skill's own dangling link is filled only by a library page or a skill
    await le.patch(`${P}/items/K3`, { revision: 1, body: 'Read [[house-rules]].' })
    await ed.post(`${P}/spaces/docs/items`, { title: 'House rules', slug: 'house-rules' })
    expect(await linksOf(s.K3.id)).toEqual({ 'house-rules': null })
    const page = await le.post(`${P}/spaces/library/items`, { title: 'House rules', slug: 'house-rules' })
    expect(await linksOf(s.K3.id)).toEqual({
      'house-rules': (await json<{ item: { id: string } }>(page)).item.id,
    })
  })
})

// ---- never stale, never reviewed, counted ----------------------------------------------------------------

describe('skills in counts, the review queue and search', () => {
  it('counted per space; an archived skill is not in the review queue', async () => {
    const ia = await s.web('IA')
    await archiveRow(s.L4.id)
    const before = await json<{ counts: { archived: number } }>(await ia.get(`${P}/review`))
    await create(ia, P, skill('second'))
    await archiveRow(s.K3.id)
    const list = await json<{
      items: { slug: string; counts: Record<string, number>; review_total: number }[]
    }>(await ia.get('/api/v1/projects'))
    expect(list.items.find((p) => p.slug === 'acme')).toMatchObject({
      counts: { memories: 1, docs: 1, library: 0, skills: 1 },
      review_total: 0,
    })
    const dash = await json<{ counts: Record<string, unknown> }>(await ia.get(`${P}/dashboard`))
    expect(dash.counts.skills).toEqual({ active: 1, stale: 0, archived: 1 })
    expect(await json(await ia.get(`${P}/review`))).toMatchObject({
      counts: { archived: before.counts.archived },
    })
    const bulk = await ia.post(`${P}/review/bulk`, { action: 'verify', refs: ['K3', 'm1'] })
    expect(await json(bulk)).toMatchObject({
      done: ['m1'],
      skipped: [{ handle: 'K3', reason: 'wrong_space' }],
    })
  })

  it('the graph and the space filter of search take skills', async () => {
    const ia = await s.web('IA')
    const g = await json<{ nodes: { space: string }[] }>(await ia.get(`${P}/graph?spaces=skills`))
    expect(g.nodes.map((n) => n.space)).toEqual(['skills'])
    expect((await ia.get(`${P}/search?q=review&space=skills`)).status).toBe(200)
    expect((await ia.get(`${P}/spaces/skillz/items`)).status).toBe(404)
  })
})

// ---- active skills, the opt-in and the rename ------------------------------------------------------------

describe('required and optional shared skills (ADR-0044)', () => {
  type Catalog = {
    skills: {
      item: { handle: string }
      name: string
      origin: string
      required: boolean
      enabled: boolean
      active: boolean
      hidden_by: string | null
    }[]
    optional: string[]
    can_configure: boolean
  }
  const row = (c: Catalog, handle: string) => {
    const e = c.skills.find((x) => x.item.handle === handle)
    return (
      e && {
        name: e.name,
        origin: e.origin,
        required: e.required,
        enabled: e.enabled,
        active: e.active,
        hidden_by: e.hidden_by,
      }
    )
  }
  const names = async (projectId: string) =>
    (await activeSkills(db(), projectId)).map((x) => `${x.origin}:${x.meta.name}`)

  /** `_shared`: K1 house-style (required), K2 changelog (optional), K3 code-review (required), K4 retired (archived). */
  async function sharedSkills() {
    const se = await s.web('SE')
    await create(se, SH, skill('house-style', { required: true }))
    await create(se, SH, skill('changelog'))
    await create(se, SH, skill('code-review', { required: true }))
    const k4 = await create(se, SH, skill('retired', { required: true }))
    await archiveRow(k4.id)
    return se
  }

  it('active = own + required shared + switched-on optional shared; an own skill hides a shared one', async () => {
    await sharedSkills()
    expect(await names(s.acme.id)).toEqual(['project:code-review', 'shared:house-style'])
    expect(await names(s.other.id)).toEqual(['shared:code-review', 'shared:house-style'])
    expect(await names(s.shared.id)).toEqual([
      'project:changelog',
      'project:code-review',
      'project:house-style',
    ])
    const pa = await s.web('PA')
    const on = await pa.patch(P, {
      settings: { skills: { optional: ['changelog', 'changelog', 'not-there'] } },
    })
    expect(await json(on)).toMatchObject({ settings: { skills: { optional: ['changelog', 'not-there'] } } })
    expect(await names(s.acme.id)).toEqual(['shared:changelog', 'project:code-review', 'shared:house-style'])
    expect(await names(s.other.id)).toEqual(['shared:code-review', 'shared:house-style'])
    // what delivery and default search leave out: the hidden one here, the optional one there
    const inactive = async (projectId: string) =>
      (
        await db()
          .select({ slug: items.slug })
          .from(items)
          .where(inArray(items.id, await inactiveSharedSkillIds(db(), projectId)))
      )
        .map((r) => r.slug)
        .sort()
    expect(await inactive(s.acme.id)).toEqual(['code-review'])
    expect(await inactive(s.other.id)).toEqual(['changelog'])
    // an inactive shared skill stays readable by handle
    expect((await (await s.web('VW')).get(`${P}/items/S:K2`)).status).toBe(200)
    // archiving the own skill un-hides the shared one; archiving a shared one leaves its name inert
    await archiveRow(s.K3.id)
    expect(await names(s.acme.id)).toEqual(['shared:changelog', 'shared:code-review', 'shared:house-style'])
    expect(await optionalOf(s.acme.id)).toEqual(['changelog', 'not-there'])
  })

  it('GET …/skills lists what a project sees, for every reader; only an admin may configure', async () => {
    await sharedSkills()
    const pa = await s.web('PA')
    await pa.patch(P, { settings: { skills: { optional: ['changelog'] } } })
    const c = await json<Catalog>(await pa.get(`${P}/skills`))
    expect(c.skills.map((x) => x.item.handle)).toEqual(['K3', 'S:K2', 'S:K3', 'S:K1'])
    expect(row(c, 'K3')).toEqual({
      name: 'code-review',
      origin: 'project',
      required: false,
      enabled: false,
      active: true,
      hidden_by: null,
    })
    expect(row(c, 'S:K1')).toEqual({
      name: 'house-style',
      origin: 'shared',
      required: true,
      enabled: false,
      active: true,
      hidden_by: null,
    })
    expect(row(c, 'S:K2')).toEqual({
      name: 'changelog',
      origin: 'shared',
      required: false,
      enabled: true,
      active: true,
      hidden_by: null,
    })
    expect(row(c, 'S:K3')).toEqual({
      name: 'code-review',
      origin: 'shared',
      required: true,
      enabled: false,
      active: false,
      hidden_by: 'K3',
    })
    expect(c).toMatchObject({ optional: ['changelog'], can_configure: true })
    for (const a of ['LE', 'ED', 'VW'] as const) {
      const r = await (await s.web(a)).get(`${P}/skills`)
      expect(r.status).toBe(200)
      expect(await json(r)).toMatchObject({ can_configure: false })
    }
    const outsider = await createUser(db())
    expect((await (await loginAs(s.app, outsider.email, outsider.password)).get(`${P}/skills`)).status).toBe(
      404,
    )
    // `_shared` lists its own skills with their flag and has nothing to switch on
    const sh = await json<Catalog>(await (await s.web('IA')).get(`${SH}/skills`))
    expect(sh.skills.map((x) => [x.item.handle, x.origin, x.required, x.active])).toEqual([
      ['K2', 'project', false, true],
      ['K3', 'project', true, true],
      ['K1', 'project', true, true],
    ])
    expect(sh).toMatchObject({ optional: [], can_configure: false })
  })

  it('skills.optional is changed by a project admin through the settings endpoint, and audited', async () => {
    const body = { settings: { skills: { optional: ['changelog'] } } }
    for (const a of ['LE', 'LV', 'ED', 'VW'] as const)
      expect(await outcome(await (await s.web(a)).patch(P, body))).toBe('FB')
    expect(await outcome(await (await s.web('PA')).patch(P, body))).toBe('200')
    expect(await optionalOf(s.acme.id)).toEqual(['changelog'])
    const [audit] = await db().select().from(auditLog).where(eq(auditLog.action, 'project.settings'))
    expect(audit?.data).toMatchObject({ changed: ['skills.optional'] })
    const ia = await s.web('IA')
    expect(await outcome(await ia.patch(P, { settings: { skills: { optional: ['Bad Name'] } } }))).toBe('II')
    expect(await json(await ia.patch(SH, body))).toMatchObject({
      error: 'invalid_input',
      details: { issues: [{ path: 'settings.skills.optional' }] },
    })
    expect(await outcome(await ia.patch(P, { settings: { skills: { optional: [] } } }))).toBe('200')
    expect(await optionalOf(s.acme.id)).toEqual([])
    // another setting leaves the list alone
    await ia.patch(P, body)
    await ia.patch(P, { settings: { cleanup: { stale_days: 40 } } })
    expect(await optionalOf(s.acme.id)).toEqual(['changelog'])
  })

  it('renaming a shared skill rewrites the name in every project that switched it on, in one transaction', async () => {
    const se = await sharedSkills()
    const ia = await s.web('IA')
    await ia.patch(P, { settings: { skills: { optional: ['zeta', 'changelog'] } } })
    await ia.patch('/api/v1/projects/other', {
      settings: { skills: { optional: ['changelog', 'release-notes'] } },
    })
    const r = await se.patch(`${SH}/items/K2`, {
      revision: 1,
      extra: { name: 'release-notes', description: 'Write the release notes.' },
    })
    expect(r.status).toBe(200)
    expect(await optionalOf(s.acme.id)).toEqual(['release-notes', 'zeta'])
    expect(await optionalOf(s.other.id)).toEqual(['release-notes'])
    expect(await names(s.acme.id)).toEqual([
      'project:code-review',
      'shared:house-style',
      'shared:release-notes',
    ])
    const [audit] = await db()
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, 'item.update'), eq(auditLog.projectId, s.shared.id)))
    expect(audit?.data).toMatchObject({
      skill_renamed: { from: 'changelog', to: 'release-notes' },
      projects_rewritten: 2,
    })
    // a refused rename (the name is taken) rewrites nothing
    const taken = await se.patch(`${SH}/items/K2`, {
      revision: 2,
      extra: { name: 'house-style', description: 'd' },
    })
    expect(await outcome(taken)).toBe('AE')
    expect(await optionalOf(s.acme.id)).toEqual(['release-notes', 'zeta'])
    // an archived shared skill holds no name: renaming it rewrites nothing
    await archiveRow((await create(se, SH, skill('zeta'))).id)
    const [zeta] = await db()
      .select()
      .from(items)
      .where(and(eq(items.projectId, s.shared.id), eq(items.slug, 'zeta')))
    await se.patch(`${SH}/items/${zeta?.id}`, { revision: 1, extra: { name: 'omega', description: 'd' } })
    expect(await optionalOf(s.acme.id)).toEqual(['release-notes', 'zeta'])
    // renaming a project's own skill touches no setting
    await ia.patch(P, { settings: { skills: { optional: ['code-review'] } } })
    await (await s.web('LE')).patch(`${P}/items/K3`, {
      revision: 1,
      extra: { name: 'review', description: 'd' },
    })
    expect(await optionalOf(s.acme.id)).toEqual(['code-review'])
    // switching required on and off is an edit of the shared skill
    const off = await se.patch(`${SH}/items/K1`, {
      revision: 1,
      extra: { name: 'house-style', description: 'd', required: false },
    })
    expect(off.status).toBe(200)
    expect(await names(s.other.id)).toEqual(['shared:code-review', 'shared:release-notes'])
  })
})

// ---- export and import ---------------------------------------------------------------------------------

async function upload(c: Client, path: string, zip: Uint8Array, fields: Record<string, string> = {}) {
  const form = new FormData()
  form.set('file', new File([zip as Uint8Array<ArrayBuffer>], 'archive.zip', { type: 'application/zip' }))
  for (const [k, v] of Object.entries(fields)) form.set(k, v)
  const headers: Record<string, string> = { origin: TEST_ORIGIN }
  const cookie = c.cookieHeader()
  if (cookie) headers.cookie = cookie
  return s.app.request(`${TEST_ORIGIN}${path}`, { method: 'POST', headers, body: form })
}

describe('skills in export and import', () => {
  it('an export carries skills/<slug>.md with the keys; a new project from it has the skill', async () => {
    const ia = await s.web('IA')
    const zip = new Uint8Array(await (await ia.get(`${P}/export`)).arrayBuffer())
    const files = unzipSync(zip)
    expect(Object.keys(files)).toContain('skills/code-review.md')
    const text = new TextDecoder().decode(files['skills/code-review.md'])
    expect(text).toMatch(/^name: code-review$/m)
    expect(text).toMatch(/^description: Review a diff before a commit\.$/m)
    const r = await upload(ia, '/api/v1/projects/import', zip, { slug: 'copy', remap_ids: 'true' })
    expect(r.status, JSON.stringify(await r.clone().json())).toBe(200)
    const [copy] = await db().select().from(projects).where(eq(projects.slug, 'copy'))
    const [k] = await db()
      .select()
      .from(items)
      .where(and(eq(items.projectId, (copy as { id: string }).id), eq(items.space, 'skills')))
    expect(k).toMatchObject({
      number: 3,
      slug: 'code-review',
      provenance: 'human',
      frontmatter: { name: 'code-review', description: 'Review a diff before a commit.' },
    })
    expect((await activeSkills(db(), (copy as { id: string }).id)).map((x) => x.meta.name)).toEqual([
      'code-review',
    ])
  })

  it('an archive without any skill (as written before 0.9) still imports', async () => {
    const ia = await s.web('IA')
    await createItem(db(), { projectId: s.other.id, title: 'A plain memory' })
    await createItem(db(), { projectId: s.other.id, space: 'library', title: 'A guide' })
    const zip = new Uint8Array(await (await ia.get('/api/v1/projects/other/export')).arrayBuffer())
    const files = unzipSync(zip)
    expect(Object.keys(files).some((n) => n.startsWith('skills/'))).toBe(false)
    // an older server wrote no `skills` settings key either
    const manifest = JSON.parse(new TextDecoder().decode(files['manifest.json'])) as {
      project: { settings: Record<string, unknown> }
    }
    expect(manifest.project.settings.skills).toBeUndefined()
    const r = await upload(ia, '/api/v1/projects/import', zip, { slug: 'older', remap_ids: 'true' })
    expect(r.status).toBe(200)
    const [older] = await db().select().from(projects).where(eq(projects.slug, 'older'))
    const rows = await db()
      .select({ space: items.space })
      .from(items)
      .where(eq(items.projectId, (older as { id: string }).id))
    expect(rows.map((x) => x.space).sort()).toEqual(['library', 'memories'])
    expect(await json(await ia.get('/api/v1/projects/older'))).toMatchObject({
      settings: { skills: { optional: [] } },
    })
  })

  it('a folder of Markdown files: skills/ needs the keys, a taken name is refused, admins only', async () => {
    const md = (name: string, more = '') =>
      strToU8(`---\nname: ${name}\ndescription: Use it.\npinned: true\n${more}---\n# ${name}\n\nSteps.\n`)
    const pa = await s.web('PA')
    const ok = await upload(pa, `${P}/import`, writeZip({ 'skills/release.md': md('release') }, new Date()))
    expect(ok.status, JSON.stringify(await ok.clone().json())).toBe(200)
    expect((await json<{ notes: string[] }>(ok)).notes).toContain(
      'skills/release.md: skill normalised (unpinned).',
    )
    const [row] = await db()
      .select()
      .from(items)
      .where(and(eq(items.projectId, s.acme.id), eq(items.slug, 'release')))
    expect(row).toMatchObject({
      space: 'skills',
      pinned: false,
      provenance: 'human',
      frontmatter: { name: 'release', description: 'Use it.' },
    })
    const dup = await upload(
      pa,
      `${P}/import`,
      writeZip({ 'skills/again.md': md('code-review') }, new Date()),
    )
    expect(await json(dup)).toMatchObject({ error: 'invalid_archive' })
    const twice = await upload(
      pa,
      `${P}/import`,
      writeZip({ 'skills/a.md': md('twin'), 'skills/b.md': md('twin') }, new Date()),
    )
    expect(await json(twice)).toMatchObject({ error: 'invalid_archive' })
    const noName = writeZip({ 'skills/bare.md': strToU8('# Bare\n\nNo keys.\n') }, new Date())
    expect(await json(await upload(pa, `${P}/import`, noName))).toMatchObject({ error: 'invalid_archive' })
    expect(
      await outcome(
        await upload(await s.web('LE'), `${P}/import`, writeZip({ 'skills/x.md': md('x') }, new Date())),
      ),
    ).toBe('FB')
  })
})
