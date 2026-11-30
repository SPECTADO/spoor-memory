/**
 * The embedding model of a project made from an archive (embedding-providers.md sections 10.3 and 13): kept when
 * assignable here; else a transfer import falls back to the provider default, then the instance default, and a
 * project restore (`same_remote`) to a model with the archive's `remote` value, else `local`. Each fallback is a
 * note; export writes `embedding.model` only for a pinned project.
 */
import { eq, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { pino } from 'pino'
import { describe, expect, it } from 'vitest'
import { testDb } from '../../../test/db.js'
import { createAdmin, createItem, createProject, DEFAULT_PASSWORD } from '../../../test/factories.js'
import { type Client, json, loginAs, TEST_ORIGIN, testConfig } from '../../../test/http.js'
import { FakeEmbeddingProvider, StaticEmbeddingRegistry, stubPorts } from '../../../test/ports.js'
import { projects } from '../../db/schema.js'
import type { ServerDeps } from '../../lib/deps.js'
import { ApiError, apiErrorResponse } from '../../lib/errors.js'
import type { EmbeddingProvider } from '../../ports.js'
import type { AppEnv } from '../../types.js'
import { createAuthModule, type UserContext } from '../auth/index.js'
import { createTransferModule, entryAllowed, importArchive, parseArchive, readZip } from './index.js'

const db = () => testDb()

/** A fake model under another provider id and remote flag. */
function fake(name: string, model: string, remote: boolean): EmbeddingProvider {
  const p = new FakeEmbeddingProvider({ model, dims: 8 })
  return Object.assign(p, { name, remote, tag: `${name}:${model}/8` }) as unknown as EmbeddingProvider
}

const local = new FakeEmbeddingProvider()
const ollama = fake('ollama', 'og', true)
const lm = fake('lm', 'x', true)

function buildApp() {
  const ports = stubPorts({ embeddings: new StaticEmbeddingRegistry(local, [ollama, lm]) })
  const deps: ServerDeps = { config: testConfig(), logger: pino({ level: 'silent' }), db: db(), ports }
  const auth = createAuthModule(deps)
  const transfer = createTransferModule(deps)
  const api = new Hono<AppEnv>()
  api.use('*', ...auth.cookieApiGuards)
  api.route('/', auth.routes)
  api.route('/', transfer.routes)
  const app = new Hono<AppEnv>()
  app.route('/api/v1', api)
  app.onError((err, c) => {
    if (err instanceof ApiError) return apiErrorResponse(c, err)
    throw err
  })
  return { app, deps }
}

async function exportOf(ia: Client, settings: Record<string, unknown>): Promise<Uint8Array> {
  const p = await createProject(db(), { slug: 'src', settings, embeddingModel: ollama.tag })
  await createItem(db(), { projectId: p.id })
  const res = await ia.get('/api/v1/projects/src/export')
  expect(res.status).toBe(200)
  return new Uint8Array(await res.arrayBuffer())
}

async function importNew(app: Hono<AppEnv>, ia: Client, zip: Uint8Array, slug: string) {
  const form = new FormData()
  form.set('file', new File([zip as Uint8Array<ArrayBuffer>], 'a.zip', { type: 'application/zip' }))
  form.set('slug', slug)
  form.set('remap_ids', 'true')
  const res = await app.request(`${TEST_ORIGIN}/api/v1/projects/import`, {
    method: 'POST',
    headers: { origin: TEST_ORIGIN, cookie: ia.cookieHeader() ?? '' },
    body: form,
  })
  expect(res.status).toBe(200)
  return json<{ notes: string[] }>(res)
}

async function row(slug: string) {
  const [r] = await db().select().from(projects).where(eq(projects.slug, slug))
  return { settings: r?.settings, model: r?.embeddingModel }
}

async function setup() {
  const { app, deps } = buildApp()
  const admin = await createAdmin(db(), { email: 'admin@example.com' })
  const ia = await loginAs(app, admin.email, DEFAULT_PASSWORD)
  const ctx = {
    user: { id: admin.id, email: admin.email, name: admin.name, isAdmin: true, sharedEditor: false },
    project: null,
    role: null,
    via: 'cookie',
  } as UserContext
  return { app, deps, ia, ctx }
}

describe('transfer import', () => {
  it('keeps an assignable pinned model; export carries the pin', async () => {
    const { app, ia } = await setup()
    const zip = await exportOf(ia, { embedding: { provider: 'ollama', model: ollama.tag } })
    const manifest = JSON.parse(new TextDecoder().decode(readZip(zip, entryAllowed).get('manifest.json')))
    expect(manifest.project.settings.embedding).toEqual({ provider: 'ollama', model: ollama.tag })
    const res = await importNew(app, ia, zip, 'copy')
    expect(res.notes.join('\n')).not.toContain('not enabled here')
    expect(await row('copy')).toEqual({
      settings: { embedding: { provider: 'ollama', model: ollama.tag } },
      model: ollama.tag,
    })
  })

  it('an unknown pinned model falls back to the provider default, an unknown provider to the instance default', async () => {
    const { app, ia } = await setup()
    const zip = await exportOf(ia, { embedding: { provider: 'ollama', model: 'ollama:gone/768' } })
    const res = await importNew(app, ia, zip, 'copy')
    expect(res.notes).toContain(
      `The embedding model "ollama:gone/768" is not enabled here; the project uses the default model of "ollama" (${ollama.tag}).`,
    )
    expect(await row('copy')).toEqual({ settings: { embedding: { provider: 'ollama' } }, model: ollama.tag })

    await db().execute(
      sql`UPDATE projects SET settings = '{"embedding":{"provider":"voyage","model":"voyage:v/8"}}' WHERE slug = 'src'`,
    )
    const zip2 = new Uint8Array(await (await ia.get('/api/v1/projects/src/export')).arrayBuffer())
    const res2 = await importNew(app, ia, zip2, 'copy2')
    expect(res2.notes.some((n) => n.startsWith('The embedding model "voyage:v/8" is not enabled here'))).toBe(
      true,
    )
    expect(await row('copy2')).toEqual({ settings: { embedding: { provider: 'local' } }, model: local.tag })
  })
})

describe('project restore (same_remote)', () => {
  it('a remote model that is gone goes to another remote model, a local one to local', async () => {
    const { deps, ia, ctx } = await setup()
    const zip = await exportOf(ia, { embedding: { provider: 'cf', model: 'cf:gone/8' } })
    const parsed = parseArchive(readZip(zip, entryAllowed))
    const remote = await importArchive(deps, {
      parsed,
      target: { kind: 'new', slug: 'r1', name: 'R1' },
      remapIds: true,
      importer: ctx,
      embeddingFallback: 'same_remote',
    })
    expect(remote.response.notes.some((n) => n.includes('a remote model (lm:x/8)'))).toBe(true)
    expect(await row('r1')).toEqual({ settings: { embedding: { provider: 'lm' } }, model: lm.tag })

    await db().execute(
      sql`UPDATE projects SET settings = '{"embedding":{"provider":"local","model":"local:other/384"}}' WHERE slug = 'src'`,
    )
    const zip2 = new Uint8Array(await (await ia.get('/api/v1/projects/src/export')).arrayBuffer())
    const onLocal = await importArchive(deps, {
      parsed: parseArchive(readZip(zip2, entryAllowed)),
      target: { kind: 'new', slug: 'r2', name: 'R2' },
      remapIds: true,
      importer: ctx,
      embeddingFallback: 'same_remote',
    })
    expect(onLocal.response.notes.some((n) => n.includes(`the built-in model (${local.tag})`))).toBe(true)
    expect(await row('r2')).toEqual({ settings: { embedding: { provider: 'local' } }, model: local.tag })
  })
})
