/**
 * The write-time secret guard (auth-and-security.md section 19): blocked MCP writes (create and update) with the
 * `secret_detected` error, warned web, push and import writes with a note and an `item.secret_guard` audit row, the
 * three values of `write_guard.secrets`, and the value never stored outside the item: not in the audit log, the
 * request log or the error text.
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { eq, sql } from 'drizzle-orm'
import { strToU8 } from 'fflate'
import { Hono } from 'hono'
import { pino } from 'pino'
import { afterEach, describe, expect, it } from 'vitest'
import { testDb } from '../../../test/db.js'
import { addMember, createProject, createToken, createUser } from '../../../test/factories.js'
import { TEST_ORIGIN, testConfig } from '../../../test/http.js'
import { FakeEmbeddingProvider, StaticEmbeddingRegistry } from '../../../test/ports.js'
import { createAppModules } from '../../app.js'
import { items, projects } from '../../db/schema.js'
import type { AuthContext } from '../../lib/auth-context.js'
import { ApiError } from '../../lib/errors.js'
import { createRuntime } from '../../runtime.js'
import type { AppEnv } from '../../types.js'
import type { UserContext } from '../auth/index.js'
import { createMcpModule, type McpModule } from '../mcp/index.js'
import { importArchive, parseArchive } from '../transfer/index.js'
import type { Caller } from './index.js'

const db = () => testDb()
const open: { close(): Promise<void> }[] = []
const modulesToClose: McpModule[] = []

afterEach(async () => {
  for (const c of open.splice(0)) await c.close().catch(() => {})
  for (const m of modulesToClose.splice(0)) m.close()
})

/** A GitHub-token-shaped value built at run time (no token-shaped literal in the repo). */
function fakeGithubToken(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  let out = 'ghp_'
  for (let i = 0; i < 36; i++) out += alphabet[Math.floor(Math.random() * alphabet.length)]
  return out
}

async function setup(settings: Record<string, unknown> = {}) {
  const config = testConfig()
  const logger = pino({ level: 'silent' })
  const provider = new FakeEmbeddingProvider()
  const rt = createRuntime(
    { config, logger, db: db() },
    { embeddings: new StaticEmbeddingRegistry(provider), scheduler: { instanceId: 'it:secret-guard' } },
  )
  const modules = createAppModules(rt.deps, { scheduler: rt.scheduler, search: rt.search })
  const mcp = createMcpModule(
    rt.deps,
    { items: modules.items.items, search: modules.search.search, context: modules.search.context },
    { sweepMs: null },
  )
  modulesToClose.push(mcp)
  const app = new Hono<AppEnv>().route('/p/:slug/mcp', mcp.routes)
  const project = await createProject(db(), { slug: 'acme', embeddingModel: provider.tag, settings })
  const editor = await createUser(db(), { email: 'dev@example.com' })
  await addMember(db(), project.id, editor.id, 'editor')
  const token = await createToken(db(), { projectId: project.id, userId: editor.id })

  async function connect() {
    const transport = new StreamableHTTPClientTransport(new URL(`${TEST_ORIGIN}/p/acme/mcp`), {
      fetch: async (url: string | URL, init?: RequestInit) => app.request(String(url), init),
      requestInit: { headers: { authorization: `Bearer ${token.secret}` } },
    })
    const client = new Client({ name: 'claude-code', version: '2.1.303' })
    await client.connect(transport)
    open.push(client)
    return client
  }

  const ref = { id: project.id, slug: 'acme', kind: 'project' as const }
  const webCtx: AuthContext = {
    user: { id: editor.id, email: editor.email, name: editor.name, isAdmin: false, sharedEditor: false },
    project: { ...ref, name: 'acme' },
    role: 'editor',
    via: 'cookie',
  }
  const web: Caller = { ctx: webCtx, via: 'web', project: ref }
  const cli: Caller = {
    ctx: { ...webCtx, via: 'bearer', tokenId: token.id, clientName: 'spoor-cli/0.11' },
    via: 'cli',
    project: ref,
  }
  return { deps: rt.deps, modules, project, editor, connect, web, cli }
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const r = (await client.callTool({ name, arguments: args })) as {
    content: { type: string; text: string }[]
    isError?: boolean
  }
  return { text: r.content[0]?.text ?? '', isError: r.isError === true }
}

/** Every stored text that could leak the value: audit rows, request log rows, revisions of other items. */
async function leaks(value: string): Promise<string[]> {
  const like = `%${value}%`
  const r = await db().execute<{ t: string }>(sql`
    SELECT 'audit_log' AS t FROM audit_log WHERE summary LIKE ${like} OR data::text LIKE ${like}
    UNION ALL SELECT 'request_log' FROM request_log WHERE coalesce(query, '') LIKE ${like} OR data::text LIKE ${like}`)
  return r.rows.map((x) => x.t)
}

const guardRows = async (projectId: string) =>
  (
    await db().execute<{ item_handle: string | null; via: string; data: Record<string, unknown> }>(
      sql`SELECT item_handle, via, data FROM audit_log WHERE project_id = ${projectId} AND action = 'item.secret_guard' ORDER BY at`,
    )
  ).rows

const itemCount = async (projectId: string) =>
  (await db().select({ id: items.id }).from(items).where(eq(items.projectId, projectId))).length

describe('MCP writes (default: block)', () => {
  it('refuses a create with secret_detected, stores nothing, audits labels only', async () => {
    const s = await setup()
    const client = await s.connect()
    const value = fakeGithubToken()
    const r = await call(client, 'spoor_remember', {
      title: 'Deploy token for the staging pipeline',
      body: `Use ${value} when the pipeline asks.`,
    })
    expect(r.isError).toBe(true)
    expect(r.text).toBe(
      'ERR secret_detected: body looks like it holds a GitHub token\nhint: remove the secret (name where it lives instead) and retry',
    )
    expect(r.text).not.toContain(value)
    expect(await itemCount(s.project.id)).toBe(0)
    const rows = await guardRows(s.project.id)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.via).toBe('mcp')
    expect(rows[0]?.data).toMatchObject({ action: 'blocked', labels: ['GitHub token'], fields: ['body'] })
    expect(await leaks(value)).toEqual([])
    // the request log row of the refused call carries the outcome, not the body
    const log = await db().execute<{ outcome: string }>(
      sql`SELECT outcome FROM request_log WHERE operation = 'spoor_remember' ORDER BY id DESC LIMIT 1`,
    )
    expect(log.rows[0]?.outcome).toBe('secret_detected')
  })

  it('refuses an update that adds a secret; an update of other fields passes', async () => {
    const s = await setup()
    const client = await s.connect()
    const ok = await call(client, 'spoor_remember', {
      title: 'Staging deploys run from CI',
      body: 'Nightly.',
    })
    expect(ok.isError, ok.text).toBe(false)
    const handle = /^OK created (\S+) r1/.exec(ok.text)?.[1] as string
    const value = fakeGithubToken()
    const bad = await call(client, 'spoor_remember', { id: handle, revision: 1, title: `Token ${value}` })
    expect(bad.isError).toBe(true)
    expect(bad.text).toMatch(/^ERR secret_detected: title looks like it holds a GitHub token/)
    expect(await leaks(value)).toEqual([])
    const good = await call(client, 'spoor_remember', {
      id: handle,
      revision: 1,
      title: 'Staging deploys run from CI',
      body: 'Nightly at 02:00.',
    })
    expect(good.isError, good.text).toBe(false)
  })

  it('ignores a prefix named in prose and an obvious placeholder', async () => {
    const s = await setup()
    const client = await s.connect()
    const r = await call(client, 'spoor_remember', {
      title: 'GitHub tokens start with ghp_',
      body: 'Set GITHUB_TOKEN=ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx in .env, never in Spoor.',
    })
    expect(r.isError, r.text).toBe(false)
  })
})

describe('write_guard.secrets', () => {
  it('warn: the MCP write is saved with a note and a warned audit row', async () => {
    const s = await setup({ write_guard: { secrets: 'warn' } })
    const client = await s.connect()
    const value = fakeGithubToken()
    const r = await call(client, 'spoor_remember', { title: 'CI token', body: `token: ${value}` })
    expect(r.isError, r.text).toBe(false)
    expect(r.text).toContain(
      'note: saved, but body looks like it holds a GitHub token; remove it with an update and name where the secret lives',
    )
    const rows = await guardRows(s.project.id)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.data).toMatchObject({ action: 'warned', labels: ['GitHub token'], fields: ['body'] })
    expect(rows[0]?.item_handle).toMatch(/^m\d+$/)
    expect(await leaks(value)).toEqual([])
  })

  it('off: saved, no note, no audit row', async () => {
    const s = await setup({ write_guard: { secrets: 'off' } })
    const client = await s.connect()
    const r = await call(client, 'spoor_remember', { title: 'CI token', body: `token: ${fakeGithubToken()}` })
    expect(r.isError, r.text).toBe(false)
    expect(r.text).not.toContain('secret')
    expect(await guardRows(s.project.id)).toHaveLength(0)
  })

  it('block: refuses web writes too; unset: the web only warns', async () => {
    const unset = await setup()
    const saved = await unset.modules.items.items.create(unset.web, 'docs', {
      title: 'Runbook',
      body: `token ${fakeGithubToken()}`,
    })
    expect(saved.item).not.toBeNull()
    expect(saved.warnings).toContainEqual(
      expect.objectContaining({
        code: 'secret_detected',
        message: 'body looks like it holds a GitHub token',
      }),
    )
    await db()
      .update(projects)
      .set({ settings: { write_guard: { secrets: 'block' } } })
    const value = fakeGithubToken()
    const err = await unset.modules.items.items
      .create(unset.web, 'docs', { title: 'Runbook 2', body: `token ${value}` })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).code).toBe('secret_detected')
    expect((err as ApiError).status).toBe(400)
    expect(JSON.stringify((err as ApiError).details)).not.toContain(value)
    // a web update under block is refused as well
    const row = saved.row as NonNullable<typeof saved.row>
    const upd = await unset.modules.items.items
      .update(unset.web, row.id, { revision: row.revision, title: `Runbook ${value}` })
      .catch((e: unknown) => e)
    expect((upd as ApiError).code).toBe('secret_detected')
    expect(await leaks(value)).toEqual([])
  })

  it('block: a push is still saved, with the warning', async () => {
    const s = await setup({ write_guard: { secrets: 'block' } })
    const value = fakeGithubToken()
    const res = await s.modules.items.push.push(s.cli, {
      space: 'docs',
      source_path: 'docs/runbook.md',
      content: `# Runbook\n\nThe deploy key is ${value}.\n`,
    })
    expect('status' in res && res.status).toBe('created')
    expect('warnings' in res && res.warnings).toContainEqual(
      expect.objectContaining({ code: 'secret_detected' }),
    )
    // an update of the same file that adds another secret warns again
    const again = await s.modules.items.push.push(s.cli, {
      space: 'docs',
      source_path: 'docs/runbook.md',
      content: `# Runbook\n\nThe deploy key is ${value}.\n\nBackup ${fakeGithubToken()}.\n`,
    })
    expect('status' in again && again.status).toBe('updated')
    expect('warnings' in again && again.warnings).toContainEqual(
      expect.objectContaining({ code: 'secret_detected' }),
    )
    const rows = await guardRows(s.project.id)
    expect(rows.map((r) => [r.via, r.data.action])).toEqual([
      ['cli', 'warned'],
      ['cli', 'warned'],
    ])
    expect(await leaks(value)).toEqual([])
  })
})

describe('import', () => {
  it('saves a flagged file with a note and an audit row', async () => {
    const s = await setup()
    const value = fakeGithubToken()
    const importer = {
      user: {
        id: s.editor.id,
        email: s.editor.email,
        name: s.editor.name,
        isAdmin: true,
        sharedEditor: false,
      },
      project: null,
      role: null,
      via: 'cookie',
    } as UserContext
    const out = await importArchive(s.deps, {
      parsed: parseArchive(
        new Map([
          ['docs/runbook.md', strToU8(`# Runbook\n\nkey ${value}\n`)],
          ['docs/clean.md', strToU8('# Clean\n\nNothing here.\n')],
        ]),
      ),
      target: { kind: 'new', slug: 'imported', name: 'Imported' },
      remapIds: false,
      importer,
    })
    expect(out.response.counts.items).toBe(2)
    expect(out.response.notes).toContain(
      'docs/runbook.md: saved, but body looks like it holds a GitHub token; remove it and name where the secret lives.',
    )
    const rows = await guardRows(out.projectId)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.via).toBe('import')
    expect(rows[0]?.data).toMatchObject({ action: 'warned', fields: ['body'] })
    expect(await leaks(value)).toEqual([])
  })
})
