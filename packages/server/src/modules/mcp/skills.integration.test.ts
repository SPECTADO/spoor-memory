/**
 * Skills reach agents (ADR-0044, docs/design/mcp.md section 9), end to end on the test database through the
 * module's routes: the MCP skills extension in both protocol eras (skills/list, skills/get, resources/read,
 * the manifest verified by the SDK's own SkillsClient), the rules for which skills a project is given
 * (required, optional, switched on, hidden by name), every role reading them, no MCP path writing them, the
 * `spoor_get` framing, the digest's Skills section and the request log.
 */
import { createHash } from 'node:crypto'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { SKILLS_EXTENSION_ID, SkillsClient } from '@modelcontextprotocol/client/ext/skills'
import { sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { pino } from 'pino'
import { afterEach, describe, expect, it } from 'vitest'
import { testDb } from '../../../test/db.js'
import { addMember, createAdmin, createProject, createToken, createUser } from '../../../test/factories.js'
import { TEST_ORIGIN, testConfig } from '../../../test/http.js'
import { FakeEmbeddingProvider, StaticEmbeddingRegistry } from '../../../test/ports.js'
import { createAppModules } from '../../app.js'
import { createRuntime } from '../../runtime.js'
import type { AppEnv } from '../../types.js'
import type { Caller } from '../items/index.js'
import { SKILL_INACTIVE_LINE, SKILL_LINE } from './format.js'
import { createMcpModule, type McpModule, renderSkillMarkdown, SKILLS_CACHE_HINT } from './index.js'

const MODERN = '2026-07-28'
type Era = 'legacy' | 'modern'
const ERAS: Era[] = ['legacy', 'modern']

const db = () => testDb()
const open: { close(): Promise<void> }[] = []
const modulesToClose: McpModule[] = []

afterEach(async () => {
  for (const c of open.splice(0)) await c.close().catch(() => {})
  for (const m of modulesToClose.splice(0)) m.close()
})

async function setup() {
  const logger = pino({ level: 'silent' })
  const provider = new FakeEmbeddingProvider()
  const rt = createRuntime(
    { config: testConfig(), logger, db: db() },
    { embeddings: new StaticEmbeddingRegistry(provider), scheduler: { instanceId: 'it:mcp-skills' } },
  )
  const modules = createAppModules(rt.deps, { scheduler: rt.scheduler, search: rt.search })
  const mcp = createMcpModule(
    rt.deps,
    { items: modules.items.items, search: modules.search.search, context: modules.search.context },
    { sweepMs: null },
  )
  modulesToClose.push(mcp)
  const app = new Hono<AppEnv>().route('/p/:slug/mcp', mcp.routes)

  const shared = await createProject(db(), { kind: 'shared', embeddingModel: provider.tag })
  const project = await createProject(db(), { slug: 'acme', embeddingModel: provider.tag })
  const other = await createProject(db(), { slug: 'other', embeddingModel: provider.tag })
  const admin = await createAdmin(db(), { email: 'admin@example.com' })
  const editor = await createUser(db(), { email: 'dev@example.com' })
  const viewer = await createUser(db(), { email: 'viewer@example.com' })
  await addMember(db(), project.id, editor.id, 'editor')
  await addMember(db(), project.id, viewer.id, 'viewer')
  await addMember(db(), other.id, editor.id, 'editor')
  const tokens = {
    editor: await createToken(db(), { projectId: project.id, userId: editor.id }),
    viewer: await createToken(db(), { projectId: project.id, userId: viewer.id }),
    readOnly: await createToken(db(), { projectId: project.id, userId: editor.id, role: 'viewer' }),
    other: await createToken(db(), { projectId: other.id, userId: editor.id }),
  }

  /** A human with the library right in the web UI: the only writer of skills. */
  const webCaller = (where: 'acme' | 'other' | '_shared'): Caller => {
    const p = where === '_shared' ? shared : where === 'other' ? other : project
    const ref = { id: p.id, slug: where, kind: where === '_shared' ? 'shared' : 'project' } as const
    return {
      ctx: {
        user: { id: admin.id, email: admin.email, name: admin.name, isAdmin: true, sharedEditor: false },
        project: { ...ref, name: where },
        role: 'admin',
        via: 'cookie',
      },
      via: 'web',
      project: ref,
      rights: { item: true, library: true },
    } as Caller
  }

  async function skill(
    where: 'acme' | 'other' | '_shared',
    name: string,
    o: { description?: string; body?: string; required?: boolean; title?: string } = {},
  ) {
    const res = await modules.items.items.create(webCaller(where), 'skills', {
      title: o.title ?? `Skill ${name}`,
      body: o.body ?? `# ${name}\n\nSteps for ${name}.`,
      extra: {
        name,
        description: o.description ?? `How to do ${name}. Use when the task is ${name}.`,
        ...(o.required === undefined ? {} : { required: o.required }),
      },
    })
    const item = res.item as NonNullable<typeof res.item>
    expect(item.handle).toMatch(/^K\d+$/)
    return item
  }

  const switchOn = (projectId: string, names: string[]) =>
    db().execute(
      sql`UPDATE projects SET settings = jsonb_set(settings, '{skills}', ${JSON.stringify({ optional: names })}::jsonb)
           WHERE id = ${projectId}`,
    )

  const fetchVia = async (url: string | URL, init?: RequestInit) => app.request(String(url), init)

  async function connect(token: string, era: Era, slug = 'acme') {
    const transport = new StreamableHTTPClientTransport(new URL(`${TEST_ORIGIN}/p/${slug}/mcp`), {
      fetch: fetchVia,
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    })
    const client = new Client(
      { name: 'claude-code', version: '2.1.331' },
      era === 'modern' ? { versionNegotiation: { mode: { pin: MODERN } } } : undefined,
    )
    await client.connect(transport)
    open.push(client)
    return { client, skills: new SkillsClient(client) }
  }

  const raw = (token: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(`${TEST_ORIGIN}/p/acme/mcp`, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        ...headers,
      },
      body: JSON.stringify(body),
    })

  /** One raw 2026-07-28 request. */
  const modern = (token: string, method: string, params: Record<string, unknown> = {}) =>
    raw(
      token,
      {
        jsonrpc: '2.0',
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': MODERN,
            'io.modelcontextprotocol/clientCapabilities': {},
            'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '1' },
          },
        },
      },
      {
        'mcp-protocol-version': MODERN,
        'mcp-method': method,
        ...(method === 'resources/read' ? { 'mcp-name': String(params.uri) } : {}),
      },
    )

  return { app, modules, project, shared, other, tokens, webCaller, skill, switchOn, connect, raw, modern }
}

type Setup = Awaited<ReturnType<typeof setup>>

/**
 * acme: K1 `deploy` (own), K2 `code-review` (own, hides the shared one). `_shared`: K1 `house-style`
 * (required), K2 `changelog` (optional), K3 `code-review` (required), K4 `incident` (optional).
 */
async function world(s: Setup) {
  const deploy = await s.skill('acme', 'deploy', {
    description: 'Deploy the service: "blue/green", with a rollback. Use when asked to ship.',
    body: '# Deploy\n\n1. Run the checks.\n2. Ship it.',
  })
  const ownReview = await s.skill('acme', 'code-review', { body: 'The project way to review.' })
  const house = await s.skill('_shared', 'house-style', { required: true, body: 'Plain English.\n' })
  const changelog = await s.skill('_shared', 'changelog', { body: 'Keep a changelog.' })
  const sharedReview = await s.skill('_shared', 'code-review', { required: true, body: 'The org way.' })
  const incident = await s.skill('_shared', 'incident', { required: false })
  return { deploy, ownReview, house, changelog, sharedReview, incident }
}

const uri = (name: string) => `skill://${name}/SKILL.md`
const sha256 = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`
const names = (entries: { frontmatter: { name: string } }[]) => entries.map((e) => e.frontmatter.name)

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const r = (await client.callTool({ name, arguments: args })) as {
    content: { type: string; text: string }[]
    isError?: boolean
  }
  return { text: r.content[0]?.text ?? '', isError: r.isError === true }
}

const requestRows = async (projectId: string) =>
  (
    await db().execute<{
      operation: string
      kind: string
      surface: string
      space: string | null
      handles: string[]
      outcome: string
      client_name: string | null
      data: Record<string, unknown>
    }>(
      sql`SELECT operation, kind, surface, space, handles, outcome, client_name, data FROM request_log
           WHERE project_id = ${projectId} ORDER BY at, id`,
    )
  ).rows

// ---------------------------------------------------------------------------------------------------------

describe('SKILL.md rendering', () => {
  it('is deterministic: frontmatter with name and a quoted description, the body as stored, one final newline', () => {
    const md = renderSkillMarkdown(
      { name: 'deploy', description: 'Ship: "blue/green".\nUse when asked.' },
      'Body',
    )
    expect(md).toBe(
      '---\nname: deploy\ndescription: "Ship: \\"blue/green\\".\\nUse when asked."\n---\nBody\n',
    )
    expect(renderSkillMarkdown({ name: 'deploy', description: 'd' }, 'Body\n')).toBe(
      '---\nname: deploy\ndescription: "d"\n---\nBody\n',
    )
    expect(renderSkillMarkdown({ name: 'deploy', description: 'd' }, '  \n')).toBe(
      '---\nname: deploy\ndescription: "d"\n---\n',
    )
    // a name YAML would read as a number or a boolean is quoted
    for (const name of ['123', '1e5', 'true', 'null', 'on', 'no', '0x1f']) {
      expect(renderSkillMarkdown({ name, description: 'd' }, '')).toContain(`name: "${name}"\n`)
    }
    expect(renderSkillMarkdown({ name: 'a1-b2', description: 'd' }, '')).toContain('name: a1-b2\n')
    // line separators JSON leaves raw never break the one-line value
    const odd = renderSkillMarkdown({ name: 'x', description: `a${String.fromCharCode(0x2028)}b` }, '')
    expect(odd).toContain('description: "a\\u2028b"\n')
  })
})

describe.each(ERAS)('MCP skills extension (%s client)', (era) => {
  it('declares resources and the extension; lists the active skills with a verifiable manifest', async () => {
    const s = await setup()
    const w = await world(s)
    const { client, skills } = await s.connect(s.tokens.editor.secret, era)

    const caps = client.getServerCapabilities()
    expect(caps?.resources).toBeDefined()
    expect(caps?.extensions?.[SKILLS_EXTENSION_ID]).toEqual({})
    expect(caps?.tools).toBeDefined()
    expect(skills.supported).toBe(true)
    expect(skills.directoryRead).toBe(false)

    // own skills, the required shared one, without: the shared one an own skill hides, the optional ones
    const listing = await skills.list()
    expect(listing.invalid).toEqual([])
    expect(names(listing.skills)).toEqual(['code-review', 'deploy', 'house-style'])
    if (era === 'modern') {
      expect({ ttlMs: listing.ttlMs, cacheScope: listing.cacheScope }).toEqual(SKILLS_CACHE_HINT)
      expect(SKILLS_CACHE_HINT).toEqual({ ttlMs: 60_000, cacheScope: 'private' })
    }

    const deploy = listing.skills.find((e) => e.frontmatter.name === 'deploy')
    const text = renderSkillMarkdown(
      {
        name: 'deploy',
        description: 'Deploy the service: "blue/green", with a rollback. Use when asked to ship.',
      },
      '# Deploy\n\n1. Run the checks.\n2. Ship it.',
    )
    expect(deploy).toEqual({
      uri: uri('deploy'),
      frontmatter: {
        name: 'deploy',
        description: 'Deploy the service: "blue/green", with a rollback. Use when asked to ship.',
      },
      resources: [{ uri: uri('deploy'), digest: sha256(text), size: Buffer.byteLength(text) }],
    })

    // the SDK's client verifies size, digest and frontmatter against the entry
    for (const entry of listing.skills) {
      const file = await skills.read(entry)
      expect(file.verified).toBe(true)
      expect(file.mimeType).toBe('text/markdown')
      expect(file.frontmatter).toEqual(entry.frontmatter)
    }
    const file = await skills.read(deploy as NonNullable<typeof deploy>)
    expect(file.text).toBe(text)
    expect(file.body).toBe('# Deploy\n\n1. Run the checks.\n2. Ship it.\n')
    // the own code-review, not the shared one it hides
    const review = await skills.read(listing.skills[0] as (typeof listing.skills)[number])
    expect(review.body).toBe('The project way to review.\n')
    expect(w.ownReview.handle).toBe('K2')

    // stable: the same skill gives the same manifest on the next listing
    expect((await skills.list()).skills).toEqual(listing.skills)
  })

  it('skills/get answers for an active skill only; resources/read of anything else is not found', async () => {
    const s = await setup()
    await world(s)
    const { client, skills } = await s.connect(s.tokens.editor.secret, era)

    const got = await skills.get(uri('house-style'))
    expect(got.skill.frontmatter.name).toBe('house-style')
    expect((await skills.read(got.skill)).body).toBe('Plain English.\n')
    if (era === 'modern') expect(got.ttlMs).toBe(SKILLS_CACHE_HINT.ttlMs)

    // optional and not switched on, unknown, and not a SKILL.md: -32602, as for an unknown resource
    for (const u of [uri('changelog'), uri('incident'), uri('nope'), 'skill://deploy/other.md']) {
      await expect(skills.get(u), u).rejects.toMatchObject({ code: -32602 })
      await expect(client.readResource({ uri: u }), u).rejects.toMatchObject({ code: -32602 })
    }

    // a plain resources/read (a client without the extension) gets the same file
    const read = await client.readResource({ uri: uri('deploy') })
    expect(read.contents).toHaveLength(1)
    expect(read.contents[0]).toMatchObject({ uri: uri('deploy'), mimeType: 'text/markdown' })
    expect((read.contents[0] as { text: string }).text).toContain('# Deploy')

    // and finds the skills in resources/list
    const listed = await client.listResources()
    expect(listed.resources.map((r) => r.uri)).toEqual([
      uri('code-review'),
      uri('deploy'),
      uri('house-style'),
    ])
    expect(listed.resources[1]).toMatchObject({
      name: 'deploy',
      title: 'Skill deploy',
      mimeType: 'text/markdown',
      description: 'Deploy the service: "blue/green", with a rollback. Use when asked to ship.',
    })
  })

  it('required, optional, switched on and hidden by name: read per request, also inside one connection', async () => {
    const s = await setup()
    const w = await world(s)
    const { skills } = await s.connect(s.tokens.editor.secret, era)
    const list = async () => names((await skills.list()).skills)
    expect(await list()).toEqual(['code-review', 'deploy', 'house-style'])

    // the project admin switches an optional shared skill on; a name no live shared skill carries is inert
    await s.switchOn(s.project.id, ['changelog', 'no-such-skill'])
    expect(await list()).toEqual(['changelog', 'code-review', 'deploy', 'house-style'])
    expect((await skills.read((await skills.get(uri('changelog'))).skill)).body).toBe('Keep a changelog.\n')
    // another project did not switch it on: required ones only, and its code-review is the shared one
    const elsewhere = await s.connect(s.tokens.other.secret, era, 'other')
    expect(names((await elsewhere.skills.list()).skills)).toEqual(['code-review', 'house-style'])
    const theirs = await elsewhere.skills.get(uri('code-review'))
    expect((await elsewhere.skills.read(theirs.skill)).body).toBe('The org way.\n')
    await expect(elsewhere.skills.get(uri('deploy'))).rejects.toMatchObject({ code: -32602 })

    // archiving the own skill un-hides the shared one of its name: a new manifest under the same URI
    const before = await skills.get(uri('code-review'))
    await s.modules.items.items.archive(s.webCaller('acme'), w.ownReview.handle)
    const after = await skills.get(uri('code-review'))
    expect(after.skill.resources).not.toEqual(before.skill.resources)
    expect((await skills.read(after.skill)).body).toBe('The org way.\n')

    // a human edit changes the digest; the old entry no longer verifies
    const house = await skills.get(uri('house-style'))
    await s.modules.items.items.update(s.webCaller('_shared'), w.house.handle, {
      revision: 1,
      body: 'Plain English, short sentences.',
    })
    await expect(skills.read(house.skill, undefined, { cacheMode: 'refresh' })).rejects.toThrow()
    const fresh = await skills.get(uri('house-style'))
    expect((await skills.read(fresh.skill, undefined, { cacheMode: 'refresh' })).body).toBe(
      'Plain English, short sentences.\n',
    )

    // switched off again, and a required one archived: gone
    await s.switchOn(s.project.id, [])
    await s.modules.items.items.archive(s.webCaller('_shared'), w.house.handle)
    expect(await list()).toEqual(['code-review', 'deploy'])
  })

  it('every role reads skills: a viewer and a read-only token list and read them', async () => {
    const s = await setup()
    await world(s)
    for (const token of [s.tokens.viewer, s.tokens.readOnly]) {
      const { client, skills } = await s.connect(token.secret, era)
      expect((await client.listTools()).tools).toHaveLength(3)
      const listing = await skills.list()
      expect(names(listing.skills)).toEqual(['code-review', 'deploy', 'house-style'])
      expect((await skills.read(listing.skills[1] as (typeof listing.skills)[number])).verified).toBe(true)
    }
  })

  it('a skill file read is in the request log with the handle; listings and lookups are not', async () => {
    const s = await setup()
    const w = await world(s)
    const { client, skills } = await s.connect(s.tokens.viewer.secret, era)
    const listing = await skills.list()
    await skills.get(uri('deploy'))
    await skills.read(listing.skills[1] as (typeof listing.skills)[number])
    await skills.read((await skills.get(uri('house-style'))).skill)
    await client.readResource({ uri: uri('changelog') }).catch(() => {})
    // not a skill file's URI, whatever its size: refused and never written to the log
    for (const u of [uri('a'.repeat(200_000)), uri('a'.repeat(65)), 'skill://deploy/other.md', 'skill://x']) {
      await expect(client.readResource({ uri: u })).rejects.toMatchObject({ code: -32602 })
    }

    expect(await requestRows(s.project.id)).toEqual([
      {
        operation: 'resources/read',
        kind: 'read',
        surface: 'mcp',
        space: 'skills',
        handles: [w.deploy.handle],
        outcome: 'ok',
        client_name: 'claude-code/2.1.331',
        data: { uri: uri('deploy') },
      },
      {
        operation: 'resources/read',
        kind: 'read',
        surface: 'mcp',
        space: 'skills',
        handles: [`S:${w.house.handle}`],
        outcome: 'ok',
        client_name: 'claude-code/2.1.331',
        data: { uri: uri('house-style') },
      },
      {
        operation: 'resources/read',
        kind: 'read',
        surface: 'mcp',
        space: 'skills',
        handles: [],
        outcome: 'not_found',
        client_name: 'claude-code/2.1.331',
        data: { uri: uri('changelog') },
      },
    ])
  })

  it('no MCP path writes a skill: every write tool is read_only_space, and the extension has no write method', async () => {
    const s = await setup()
    const w = await world(s)
    const K = w.deploy.handle
    const { client } = await s.connect(s.tokens.editor.secret, era)
    const m = await call(client, 'spoor_remember', { title: 'Deploys go out on Tuesdays', type: 'fact' })
    const mHandle = /^OK created (\S+)/.exec(m.text)?.[1] as string
    const ro = /^ERR read_only_space: /

    for (const id of [K, `S:${w.house.handle}`]) {
      expect((await call(client, 'spoor_remember', { id, revision: 1, title: 'Changed' })).text).toMatch(ro)
      expect(
        (await call(client, 'spoor_doc_write', { id, revision: 1, title: 'X', body: 'changed' })).text,
      ).toMatch(ro)
      expect(
        (await call(client, 'spoor_supersede', { old: id, new: { title: 'A newer skill' } })).text,
      ).toMatch(ro)
      expect((await call(client, 'spoor_decide', { title: 'Drop the skill', supersedes: id })).text).toMatch(
        ro,
      )
      expect((await call(client, 'spoor_relate', { from: id, to: mHandle, kind: 'supports' })).text).toMatch(
        ro,
      )
    }
    expect((await call(client, 'spoor_supersede', { old: mHandle, new_id: K })).text).toMatch(ro)
    expect((await call(client, 'spoor_verify', { ids: [K, mHandle] })).text).toBe(
      `OK verified ${mHandle} · skipped: ${K} read_only_space`,
    )
    // no tool creates one: spoor_doc_write always writes a doc, and its slug cannot claim the space
    const doc = await call(client, 'spoor_doc_write', {
      title: 'A skill by an agent',
      body: 'x',
      slug: 'deploy',
    })
    expect(doc.text).toMatch(/^OK created d\d+ /)

    // the extension's own surface is three reads: nothing else under its names exists
    if (era === 'modern') {
      for (const method of ['skills/create', 'skills/update', 'skills/delete', 'resources/write']) {
        const res = await s.modern(s.tokens.editor.secret, method, { uri: uri('deploy'), text: 'changed' })
        expect(((await res.json()) as { error?: { code: number } }).error?.code, method).toBe(-32601)
      }
    }

    const rows = await db().execute<{ space: string; n: string; rev: string; who: string }>(
      sql`SELECT space, count(*) AS n, max(revision) AS rev, min(provenance) AS who FROM items
           WHERE space = 'skills' GROUP BY space`,
    )
    expect(rows.rows).toEqual([{ space: 'skills', n: '6', rev: 1, who: 'human' }])
    const edges = await db().execute(
      sql`SELECT 1 FROM edges e JOIN items i ON i.id = e.src_id WHERE i.space = 'skills'`,
    )
    expect(edges.rows).toHaveLength(0)
  })
})

describe('MCP skills extension: raw 2026-07-28 requests', () => {
  it('server/discover declares resources and the extension; skills/list and skills/get carry the cache fields', async () => {
    const s = await setup()
    await world(s)
    const discover = (await (await s.modern(s.tokens.viewer.secret, 'server/discover')).json()) as {
      result: { capabilities: Record<string, unknown>; instructions: string }
    }
    expect(discover.result.capabilities).toMatchObject({
      tools: {},
      resources: {},
      extensions: { [SKILLS_EXTENSION_ID]: {} },
    })
    expect(discover.result.instructions).toContain('K = skills')

    const res = await s.modern(s.tokens.viewer.secret, 'skills/list')
    expect(res.status).toBe(200)
    expect(res.headers.get('mcp-session-id')).toBeNull()
    const list = (await res.json()) as { result: Record<string, unknown> }
    expect(list.result).toMatchObject({ resultType: 'complete', ttlMs: 60_000, cacheScope: 'private' })
    expect(list.result.nextCursor).toBeUndefined()
    expect((list.result.skills as { uri: string }[]).map((k) => k.uri)).toEqual([
      uri('code-review'),
      uri('deploy'),
      uri('house-style'),
    ])

    const get = (await (
      await s.modern(s.tokens.viewer.secret, 'skills/get', { uri: uri('deploy') })
    ).json()) as { result: Record<string, unknown> }
    expect(get.result).toMatchObject({ resultType: 'complete', ttlMs: 60_000, cacheScope: 'private' })
    expect(get.result.skill).toMatchObject({ uri: uri('deploy'), frontmatter: { name: 'deploy' } })

    const read = (await (
      await s.modern(s.tokens.viewer.secret, 'resources/read', { uri: uri('deploy') })
    ).json()) as { result: { contents: { text: string; mimeType: string }[]; cacheScope?: string } }
    expect(read.result.contents[0]?.mimeType).toBe('text/markdown')
    expect(read.result.cacheScope).toBe('private')

    const missing = (await (
      await s.modern(s.tokens.viewer.secret, 'skills/get', { uri: uri('changelog') })
    ).json()) as { error: { code: number } }
    expect(missing.error.code).toBe(-32602)
  })

  it('a bad or foreign token gets nothing', async () => {
    const s = await setup()
    await world(s)
    expect((await s.modern('spr_nope', 'skills/list')).status).toBe(401)
    // a token of another project on this endpoint: the usual mismatch, before any skill is read
    expect((await s.modern(s.tokens.other.secret, 'skills/list')).status).toBe(403)
  })
})

describe('everyone else: spoor_get, spoor_search and the digest', () => {
  it('spoor_get K<n> frames an active skill as instructions and an inactive shared one as reference only', async () => {
    const s = await setup()
    const w = await world(s)
    const { client } = await s.connect(s.tokens.viewer.secret, 'legacy')

    const own = await call(client, 'spoor_get', { ids: [w.deploy.handle] })
    expect(own.isError).toBe(false)
    const lines = own.text.split('\n')
    expect(lines[1]).toBe(`=== ${w.deploy.handle} r1 skills/deploy id=${w.deploy.id}`)
    expect(lines[2]).toBe(SKILL_LINE)
    expect(lines[3]).toBe('---')
    expect(own.text).toContain('name: deploy')
    expect(own.text).toContain('# Deploy\n\n1. Run the checks.')

    const required = await call(client, 'spoor_get', { ids: [`S:${w.house.handle}`] })
    expect(required.text).toContain(
      `=== S:${w.house.handle} r1 skills/house-style id=${w.house.id}\n${SKILL_LINE}`,
    )
    expect(required.text).toContain('required: true')

    // readable by handle, but not instructions here: optional and not switched on; hidden by the own skill
    for (const k of [w.changelog, w.sharedReview]) {
      const t = await call(client, 'spoor_get', { ids: [`S:${k.handle}`] })
      expect(t.isError).toBe(false)
      expect(t.text.split('\n')[2], k.handle).toBe(SKILL_INACTIVE_LINE)
      expect(t.text).not.toContain(SKILL_LINE)
    }
    await s.switchOn(s.project.id, ['changelog'])
    const on = await call(client, 'spoor_get', { ids: [`S:${w.changelog.handle}`, w.deploy.handle] })
    expect(on.text.split('\n').filter((l) => l === SKILL_LINE)).toHaveLength(2)
  })

  it('spoor_search finds active skills as [skill]; inactive shared ones only with include_inactive', async () => {
    const s = await setup()
    const w = await world(s)
    const { client } = await s.connect(s.tokens.viewer.secret, 'modern')
    const hits = await call(client, 'spoor_search', {
      query: 'changelog deploy house-style',
      space: 'skills',
    })
    expect(hits.isError).toBe(false)
    expect(hits.text).toContain(`${w.deploy.handle} r1 [skill] Skill deploy`)
    expect(hits.text).toContain(`S:${w.house.handle} r1 [skill] Skill house-style`)
    expect(hits.text).not.toContain('Skill changelog')
    const all = await call(client, 'spoor_search', {
      query: 'changelog deploy house-style',
      space: 'skills',
      include_inactive: true,
    })
    expect(all.text).toContain(`S:${w.changelog.handle} r1 [skill] Skill changelog`)
  })

  it('spoor_context lists the active skills in their own section: handle, name and description', async () => {
    const s = await setup()
    const w = await world(s)
    const { client } = await s.connect(s.tokens.editor.secret, 'modern')
    await call(client, 'spoor_remember', { title: 'Deploys go out on Tuesdays', type: 'fact' })
    const section = (text: string) => {
      const lines = text.split('\n')
      const at = lines.indexOf(
        '## Skills: human-approved; when one fits the task, spoor_get it and follow it',
      )
      const end = lines.findIndex((l, i) => i > at && (l.startsWith('## ') || l.startsWith('(+') || l === ''))
      return at < 0 ? [] : lines.slice(at + 1, end < 0 ? undefined : end)
    }
    const review = 'How to do code-review. Use when the task is code-review.'
    const ctx = await call(client, 'spoor_context', {})
    // required shared first, then own, then optional shared; each by name
    expect(section(ctx.text)).toEqual([
      `S:${w.house.handle} [skill] house-style: How to do house-style. Use when the task is house-style.`,
      `${w.ownReview.handle} [skill] code-review: ${review}`,
      `${w.deploy.handle} [skill] deploy: Deploy the service: "blue/green", with a rollback. Use when asked to ship.`,
    ])
    // not repeated by the recently-verified tier
    expect(ctx.text.split(`\n${w.deploy.handle} [`)).toHaveLength(2)
    expect(ctx.text).toContain('## Recently verified\n')

    await s.switchOn(s.project.id, ['incident'])
    const on = await call(client, 'spoor_context', { budget: 3000 })
    expect(section(on.text).map((l) => l.split(' ')[0])).toEqual([
      `S:${w.house.handle}`,
      w.ownReview.handle,
      w.deploy.handle,
      `S:${w.incident.handle}`,
    ])
    // include_shared=false: the project's own skills only
    const ownOnly = await call(client, 'spoor_context', { include_shared: false })
    expect(section(ownOnly.text).map((l) => l.split(' ')[0])).toEqual([w.ownReview.handle, w.deploy.handle])

    // the same text over the REST digest the SessionStart hook prints
    const rest = await s.modules.search.context.build({ projectId: s.project.id, budget: 3000 })
    expect(section(rest.text)).toEqual(section(on.text))
    expect(rest.items.slice(0, 3)).toEqual([`S:${w.house.handle}`, w.ownReview.handle, w.deploy.handle])
  })

  it('at the default budget every active skill is named, the required shared ones first and in full', async () => {
    const s = await setup()
    const long = (what: string) =>
      `How the team does ${what}, step by step, with the checks to run before and after. Use when asked to do ${what}.`
    const own: string[] = []
    const required: string[] = []
    for (const n of ['build', 'deploy', 'migrate', 'release']) {
      own.push((await s.skill('acme', n, { description: long(n) })).handle)
    }
    for (const n of ['house-style', 'incident', 'privacy', 'security']) {
      required.push(`S:${(await s.skill('_shared', n, { required: true, description: long(n) })).handle}`)
    }
    const { client } = await s.connect(s.tokens.editor.secret, 'modern')
    for (let i = 0; i < 40; i++) {
      await call(client, 'spoor_remember', {
        title: `Fact ${i}: the nightly job number ${i} runs at ${i} past`,
      })
    }
    const ctx = await call(client, 'spoor_context', {})
    const lines = ctx.text.split('\n').filter((l) => /^(S:)?K\d+ \[skill\] /.test(l))
    // all eight have a line; no roll-up hides one
    expect(lines.map((l) => l.split(' ')[0])).toEqual([...required, ...own])
    expect(ctx.text).not.toContain('more skills')
    // what room there is for descriptions goes to the required ones first
    expect(lines[0]).toContain(`house-style: ${long('house-style').slice(0, 40)}`)
    expect(lines.at(-1)).toBe(`${own[3]} [skill] release`)
  })

  it('a project without skills gets no Skills section', async () => {
    const s = await setup()
    await s.skill('_shared', 'changelog')
    const { client } = await s.connect(s.tokens.viewer.secret, 'legacy')
    const ctx = await call(client, 'spoor_context', {})
    expect(ctx.text).not.toContain('## Skills')
    const { skills } = await s.connect(s.tokens.viewer.secret, 'modern')
    expect((await skills.list()).skills).toEqual([])
  })
})
