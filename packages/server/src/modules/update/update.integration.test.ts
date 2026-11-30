// One-click update, the server's side (operations.md section 7), against the real test database with a fake
// updater behind the real client's `fetch`: every refusal, two starts at once, a failed pull, a failed backup,
// an abort after apply, the status route under the maintenance gate, what a later start resolves, the audit
// rows. The pre-update backup is a real one (test/pg-tools.ts: real binaries, else the docker shim; the tests
// that need it are skipped without).
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  BackupManifest,
  UpdateRunJson,
  UpdateRunResponse,
  UpdateStartedResponse,
  UpdateStatusResponse,
} from '@spoor/shared'
import { asc, like } from 'drizzle-orm'
import pg from 'pg'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { testDb } from '../../../test/db.js'
import { testDatabaseUrl } from '../../../test/db-url.js'
import {
  createAdmin,
  createItem,
  createProject,
  createUser,
  DEFAULT_PASSWORD,
} from '../../../test/factories.js'
import { Client, json, loginAs, testApp } from '../../../test/http.js'
import { resolveTestPgTools } from '../../../test/pg-tools.js'
import { stubPorts } from '../../../test/ports.js'
import { auditLog } from '../../db/schema.js'
import { NO_UPDATER, type UpdatePort, type UpdaterPort } from '../../ports.js'
import { type BackupServiceOptions, HeavyLock, PgTools } from '../backup/index.js'
import { createUpdaterClient } from './client.js'
import {
  readUpdateState,
  type UpdateServiceOptions,
  type UpdateStateFile,
  writeUpdateState,
} from './service.js'

const pgt = resolveTestPgTools()
if (!pgt.available) console.warn(`[update.integration] backup tests skipped: ${pgt.reason}`)

const db = () => testDb()
const SECRET = 'updater-secret-of-at-least-32-characters'
const FROM = '0.9.1'
const TO = '0.9.2'
const NOTES = `https://github.com/SPECTADO/spoor-memory/releases/tag/v${TO}`
const LONG = 120_000

/** The update check with a fixed answer. */
const updates = (latest: string | null = TO): UpdatePort => ({
  enabled: true,
  current: () => (latest ? { latest, available: latest !== FROM, url: NOTES } : null),
})

interface FakeRun {
  update_id: string
  from: string
  to: string
  phase: string
  error_code?: string
  message?: string
  warnings?: string[]
  started_at: string
  deadline_at?: string
  finished_at?: string
}

/** The updater's HTTP API (src/updater/server.ts) as far as the server uses it, driven by the test. */
class FakeUpdater {
  secret = SECRET
  protocol = 1
  down = false
  preflightReason: string | null = null
  /** What `POST /v1/pull` and `/v1/apply` leave the run in. */
  afterPull = 'pulled'
  afterApply = 'launching'
  applyError: { status: number; body: Record<string, unknown> } | null = null
  run: FakeRun | null = null
  readonly calls: string[] = []

  set(change: Partial<FakeRun>): void {
    if (this.run) this.run = { ...this.run, ...change }
  }

  count(call: string): number {
    return this.calls.filter((c) => c === call).length
  }

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const call = `${init?.method ?? 'GET'} ${url.pathname}`
    this.calls.push(call)
    if (this.down) throw new TypeError('fetch failed')
    const answer = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    const auth = new Headers(init?.headers).get('authorization')
    if (auth !== `Bearer ${this.secret}`) return answer(401, { error: 'unauthorized' })
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, string>) : {}
    if (call === 'GET /v1/status') {
      return answer(200, { protocol: this.protocol, updater_version: FROM, run: this.run })
    }
    if (call === 'POST /v1/preflight') {
      return answer(200, this.preflightReason ? { ok: false, reason: this.preflightReason } : { ok: true })
    }
    if (call === 'POST /v1/pull') {
      if (this.preflightReason) return answer(409, { error: 'refused', reason: this.preflightReason })
      this.run = {
        update_id: body.update_id as string,
        from: FROM,
        to: body.version as string,
        phase: this.afterPull,
        started_at: new Date().toISOString(),
        // the real updater sends its own text; the server must not pass it on
        message: 'UPDATER-TEXT must not travel',
        ...(this.afterPull === 'failed' ? { error_code: 'pull_failed' } : {}),
      }
      return answer(202, { run: this.run })
    }
    if (call === 'POST /v1/apply') {
      if (this.applyError) return answer(this.applyError.status, this.applyError.body)
      if (!this.run || this.run.update_id !== body.update_id) return answer(404, { error: 'unknown_update' })
      this.set({ phase: this.afterApply })
      return answer(202, { run: this.run })
    }
    return answer(404, { error: 'not_found' })
  }

  port(secret = SECRET): UpdaterPort {
    return createUpdaterClient({ url: 'http://updater:8765', secret, fetch: this.fetch })
  }
}

let dir: string
let apps: ReturnType<typeof testApp>[] = []
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'spoor-update-it-'))
  apps = []
})
afterEach(async () => {
  // a run still asking the fake updater ends here; its heavy lock goes with it
  for (const a of apps) {
    a.modules.update.service.close()
    await a.modules.update.service.idle()
  }
  vi.restoreAllMocks()
  await rm(dir, { recursive: true, force: true })
})

interface BuildOpts {
  /** A built web app to serve (`SPOOR_WEB_DIR`). */
  webDir?: string
  updater?: UpdaterPort
  latest?: string | null
  backupDir?: string | null
  backup?: BackupServiceOptions
  update?: UpdateServiceOptions
}

function build(fake: FakeUpdater, o: BuildOpts = {}) {
  const backupDir = o.backupDir === undefined ? dir : o.backupDir
  const tools = pgt.available ? pgt.tools : new PgTools({ binDir: '/nonexistent-pg-bin' })
  const t = testApp({
    env: {
      ...(backupDir ? { SPOOR_BACKUP_DIR: backupDir } : {}),
      ...(o.webDir ? { SPOOR_WEB_DIR: o.webDir } : {}),
    },
    ports: stubPorts({
      updates: updates(o.latest === undefined ? TO : o.latest),
      updater: o.updater ?? fake.port(),
    }),
    backup: { tools, busyDelayMs: 5, ...o.backup },
    update: { version: FROM, pollMs: 10, drainMs: 500, settleEveryMs: 0, ...o.update },
  })
  apps.push(t)
  return t
}

async function setup(o: BuildOpts = {}) {
  const fake = new FakeUpdater()
  const t = build(fake, o)
  const admin = await createAdmin(db(), { email: 'admin@example.com' })
  const user = await createUser(db(), { email: 'user@example.com' })
  const client = await loginAs(t.app, admin.email, DEFAULT_PASSWORD)
  const userClient = await loginAs(t.app, user.email, DEFAULT_PASSWORD)
  return { ...t, fake, admin, client, userClient, service: t.modules.update.service }
}

const start = (client: Client, version = TO) => client.post('/api/v1/status/update/start', { version })

const errorOf = async (res: Response) =>
  json<{ error: string; message?: string; details?: { reason?: string } }>(res)

const getRun = async (client: Client) =>
  (await json<UpdateRunResponse>(await client.get('/api/v1/status/update/run'))).run

async function waitFor<T>(what: string, read: () => Promise<T | null | undefined | false>): Promise<T> {
  const until = Date.now() + 20_000
  for (;;) {
    const v = await read()
    if (v) return v
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 15))
  }
}

const waitRun = (client: Client, ok: (r: UpdateRunJson) => boolean, what: string) =>
  waitFor(what, async () => {
    const r = await getRun(client)
    return r && ok(r) ? r : null
  })

const updateAudit = async () =>
  (
    await db()
      .select({ action: auditLog.action, via: auditLog.via, actor: auditLog.actorLabel, data: auditLog.data })
      .from(auditLog)
      .where(like(auditLog.action, 'instance.update%'))
      .orderBy(asc(auditLog.id))
  ).map((r) => ({ ...r, data: r.data as Record<string, unknown> }))

const bundles = async () => readdir(join(dir, 'backups')).catch(() => [] as string[])

/** update-state.json as a process that is gone would have left it. */
function openState(over: Partial<UpdateStateFile> = {}): UpdateStateFile {
  return {
    format: 'spoor-update-state/1',
    id: '0b1f6f0c-2f0e-4d6a-9d53-1c9a4c2b7e11',
    from: FROM,
    to: TO,
    by: 'Ada Admin',
    by_user_id: null,
    state: 'running',
    phase: 'applying',
    updater_phase: 'stopping',
    deadline_at: null,
    backup_id: '20261128T100000Z-pre-update',
    started_at: '2026-11-28T10:00:00.000Z',
    finished_at: null,
    error_code: null,
    error: null,
    warnings: [],
    ...over,
  }
}

const theirRun = (over: Partial<FakeRun> = {}): FakeRun => ({
  update_id: openState().id,
  from: FROM,
  to: TO,
  phase: 'rolled_back',
  started_at: '2026-11-28T10:00:01.000Z',
  ...over,
})

describe('GET /status/update', () => {
  it('without an updater: the update check only, `configured: false`, and nothing is asked', async () => {
    const { client, userClient, fake } = await setup({ updater: NO_UPDATER })
    const res = await client.get('/api/v1/status/update')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await json(res)).toEqual({
      update: { latest: TO, available: true, url: NOTES },
      updater: {
        configured: false,
        reachable: false,
        can_update: false,
        reason: null,
        updater_version: null,
      },
      run: null,
    })
    expect((await userClient.get('/api/v1/status/update')).status).toBe(403)
    expect(fake.calls).toEqual([])
  })

  it.skipIf(!pgt.available)('with one: preflight for the newest release, cached for 60 seconds', async () => {
    let now = Date.parse('2026-11-28T10:00:00Z')
    const { client, fake } = await setup({ update: { version: FROM, now: () => now } })
    const view = async () => json<UpdateStatusResponse>(await client.get('/api/v1/status/update'))
    expect((await view()).updater).toEqual({
      configured: true,
      reachable: true,
      can_update: true,
      reason: null,
      updater_version: FROM,
    })
    fake.preflightReason = 'tag_not_latest'
    expect((await view()).updater.can_update).toBe(true) // cached
    expect(fake.count('POST /v1/preflight')).toBe(1)
    now += 61_000
    expect((await view()).updater).toMatchObject({
      reachable: true,
      can_update: false,
      reason: 'tag_not_latest',
    })
    expect(fake.count('POST /v1/preflight')).toBe(2)
  })

  it('says why not: updater down, another protocol, no backups, nothing newer', async () => {
    const down = await setup()
    down.fake.down = true
    const view = async (c: Client) =>
      (await json<UpdateStatusResponse>(await c.get('/api/v1/status/update'))).updater
    expect(await view(down.client)).toEqual({
      configured: true,
      reachable: false,
      can_update: false,
      reason: 'updater_unreachable',
      updater_version: null,
    })

    const old = new FakeUpdater()
    old.protocol = 2
    const oldApp = build(old)
    expect(await view(await loginAs(oldApp.app, 'admin@example.com', DEFAULT_PASSWORD))).toMatchObject({
      reachable: true,
      can_update: false,
      reason: 'updater_outdated',
    })

    const noDir = new FakeUpdater()
    const noDirApp = build(noDir, { backupDir: null })
    expect(await view(await loginAs(noDirApp.app, 'admin@example.com', DEFAULT_PASSWORD))).toMatchObject({
      reachable: true,
      can_update: false,
      reason: 'backups_unavailable',
    })
    expect(noDir.count('POST /v1/preflight')).toBe(0)

    const same = new FakeUpdater()
    const sameApp = build(same, { latest: FROM })
    expect(await view(await loginAs(sameApp.app, 'admin@example.com', DEFAULT_PASSWORD))).toEqual({
      configured: true,
      reachable: true,
      can_update: false,
      reason: null,
      updater_version: FROM,
    })
    expect(same.count('POST /v1/preflight')).toBe(0)
  })

  it('the run is not served under a full restore’s gate: its session lookup would read the database being replaced', async () => {
    const { app, client, modules } = await setup()
    const gate = modules.backup.restore.gate
    expect((await client.get('/api/v1/status/update/run')).status).toBe(200)
    gate.enable('restore')
    try {
      const res = await client.get('/api/v1/status/update/run')
      expect(res.status).toBe(503)
      expect(await errorOf(res)).toMatchObject({
        error: 'maintenance',
        message: 'A full restore is running; Spoor is back in a few minutes.',
      })
      expect((await app.request('/api/v1/backups/restore-status')).status).toBe(200)
    } finally {
      gate.disable()
    }
  })
})

describe('a page load while the update holds the maintenance gate', () => {
  it('serves the web app and /me, so the progress dialog can come back; a restore serves neither', async () => {
    const webDir = join(dir, 'web')
    await mkdir(join(webDir, 'assets'), { recursive: true })
    await writeFile(join(webDir, 'index.html'), '<!doctype html><title>Spoor</title>')
    await writeFile(join(webDir, 'assets', 'app.js'), 'console.log(1)')
    const { app, client, modules } = await setup({ webDir })
    const gate = modules.backup.restore.gate
    const get = (path: string) => app.request(path)
    gate.enable('update')
    try {
      for (const path of ['/', '/admin/status', '/assets/app.js']) {
        const res = await get(path)
        expect([path, res.status]).toEqual([path, 200])
      }
      expect(await (await get('/admin/status')).text()).toContain('<title>Spoor</title>')
      expect((await app.request('/', { method: 'HEAD' })).status).toBe(200)
      // the one API call the app cannot start without, with its own guard
      expect((await client.get('/api/v1/me')).status).toBe(200)
      expect((await new Client(app).get('/api/v1/me')).status).toBe(401)
      expect((await client.get('/api/v1/status/update/run')).status).toBe(200)
      // everything else is still shut
      for (const path of ['/api/v1/status', '/api/v1/status/update', '/api/v1/projects', '/p/acme/mcp']) {
        const res = await client.get(path)
        expect([path, res.status]).toEqual([path, 503])
      }
      expect((await client.post('/api/v1/me', {})).status).toBe(503)
      expect((await client.patch('/api/v1/me', {})).status).toBe(503)
      expect((await app.request('/admin/status', { method: 'POST' })).status).toBe(503)
      // not counted as in flight: a page that keeps loading must not hold up the drain
      expect(gate.inFlight).toBe(0)

      gate.enable('restore')
      for (const path of ['/', '/admin/status', '/assets/app.js', '/api/v1/me']) {
        const res = await client.get(path)
        expect([path, res.status]).toEqual([path, 503])
      }
    } finally {
      gate.disable()
    }
  })
})

describe('POST /status/update/start: refusals', () => {
  it('instance admins only, cookie surface, a release version only', async () => {
    const { app, client, userClient, fake } = await setup()
    expect((await start(new Client(app))).status).toBe(401)
    expect((await start(userClient)).status).toBe(403)
    expect((await start(client, 'latest')).status).toBe(400)
    expect((await start(client, '0.9.2-rc.1')).status).toBe(400)
    expect((await client.post('/api/v1/status/update/start', { version: TO, force: true })).status).toBe(400)
    // a cross-site POST never reaches the route
    expect(
      (await client.post('/api/v1/status/update/start', { version: TO }, { origin: 'https://evil.example' }))
        .status,
    ).toBe(403)
    expect(fake.calls).toEqual([])
    expect(await updateAudit()).toEqual([])
  })

  it('404 not_configured without an updater', async () => {
    const { client } = await setup({ updater: NO_UPDATER })
    const res = await start(client)
    expect(res.status).toBe(404)
    expect((await errorOf(res)).error).toBe('not_configured')
  })

  it('409 stale_version: not the newest release, or nothing newer', async () => {
    const { client, fake } = await setup()
    const res = await start(client, '0.9.3')
    expect(res.status).toBe(409)
    expect((await errorOf(res)).error).toBe('stale_version')

    const same = build(new FakeUpdater(), { latest: FROM })
    const res2 = await start(await loginAs(same.app, 'admin@example.com', DEFAULT_PASSWORD), FROM)
    expect(res2.status).toBe(409)
    expect((await errorOf(res2)).error).toBe('stale_version')

    const unknown = build(new FakeUpdater(), { latest: null })
    const res3 = await start(await loginAs(unknown.app, 'admin@example.com', DEFAULT_PASSWORD))
    expect((await errorOf(res3)).error).toBe('stale_version')
    expect(fake.calls).toEqual([])
  })

  it('409 backups_unavailable without a backup directory', async () => {
    const { client, fake } = await setup({ backupDir: null })
    const res = await start(client)
    expect(res.status).toBe(409)
    expect(await errorOf(res)).toMatchObject({
      error: 'backups_unavailable',
      details: { reason: 'no_backup_dir' },
    })
    expect(fake.calls).toEqual([])
  })

  describe.skipIf(!pgt.available)('with backups available', () => {
    it('409 other_instances while another Spoor process is connected', async () => {
      const { client, fake, modules } = await setup()
      const other = new pg.Client({
        connectionString: testDatabaseUrl(),
        application_name: 'spoor:other-host:1:deadbeef',
      })
      await other.connect()
      try {
        const res = await start(client)
        expect(res.status).toBe(409)
        expect((await errorOf(res)).error).toBe('other_instances')
      } finally {
        await other.end()
      }
      expect(fake.calls).toEqual([])
      expect(modules.backup.service.lock.current).toBeNull()
    })

    it('503 busy while another heavy operation runs, 409 update_running while it is an update', async () => {
      const { client, fake } = await setup()
      const elsewhere = new HeavyLock(testDatabaseUrl())
      const verify = await elsewhere.acquire({
        operation: 'verify',
        backup_id: '20261128T090000Z-manual',
        kind: 'manual',
        started_at: new Date().toISOString(),
      })
      try {
        const res = await start(client)
        expect(res.status).toBe(503)
        expect((await errorOf(res)).error).toBe('busy')
      } finally {
        await verify.release()
      }
      const update = await elsewhere.acquire({
        operation: 'update',
        backup_id: '20261128T090000Z-pre-update',
        kind: 'pre-update',
        started_at: new Date().toISOString(),
      })
      try {
        const res = await start(client)
        expect(res.status).toBe(409)
        expect((await errorOf(res)).error).toBe('update_running')
      } finally {
        await update.release()
      }
      expect(fake.calls).toEqual([])
    })

    it('502 updater_unreachable, 409 updater_refused with the reason; each leaves the lock free', async () => {
      const { client, fake, modules } = await setup()
      const lock = modules.backup.service.lock

      fake.down = true
      const down = await start(client)
      expect(down.status).toBe(502)
      expect((await errorOf(down)).error).toBe('updater_unreachable')
      expect(lock.current).toBeNull()

      fake.down = false
      fake.preflightReason = 'tag_not_latest'
      const refused = await start(client)
      expect(refused.status).toBe(409)
      expect(await errorOf(refused)).toMatchObject({
        error: 'updater_refused',
        details: { reason: 'tag_not_latest' },
      })
      expect(lock.current).toBeNull()

      fake.preflightReason = null
      fake.protocol = 7
      const outdated = await start(client)
      expect(outdated.status).toBe(409)
      expect(await errorOf(outdated)).toMatchObject({
        error: 'updater_refused',
        details: { reason: 'updater_outdated' },
      })

      fake.protocol = 1
      fake.secret = 'another-secret-of-at-least-32-characters'
      const secret = await start(client)
      expect(secret.status).toBe(409)
      expect(await errorOf(secret)).toMatchObject({
        error: 'updater_refused',
        details: { reason: 'unauthorized' },
      })

      expect(lock.current).toBeNull()
      expect(fake.count('POST /v1/pull')).toBe(0)
      expect(await readUpdateState(dir)).toBeNull()
      expect(await updateAudit()).toEqual([])
      expect(await getRun(client)).toBeNull()
    })
  })
})

describe.skipIf(!pgt.available)('the run', () => {
  it('two starts at once: one 202, one 409 update_running, one pull', async () => {
    const { client, fake, service, modules } = await setup()
    fake.afterPull = 'failed'
    const both = await Promise.all([start(client), start(client)])
    expect(both.map((r) => r.status).sort()).toEqual([202, 409])
    const refused = both.find((r) => r.status === 409) as Response
    expect((await errorOf(refused)).error).toBe('update_running')
    await service.idle()
    expect(fake.count('POST /v1/pull')).toBe(1)
    expect((await updateAudit()).filter((a) => a.action === 'instance.update_start')).toHaveLength(1)
    // the failed run is over: the next start is accepted again
    expect(modules.backup.service.lock.current).toBeNull()
    expect((await start(client)).status).toBe(202)
  })

  it('a failed pull ends the run with nothing changed: no gate, no backup, the lock free, both audit rows', async () => {
    const { client, fake, service, modules } = await setup()
    const stop = vi.spyOn(modules.transfer.exportTasks, 'stop')
    fake.afterPull = 'failed'
    const res = await start(client)
    expect(res.status).toBe(202)
    const started = (await json<UpdateStartedResponse>(res)).run
    expect(started).toMatchObject({
      from: FROM,
      to: TO,
      by: 'admin@example.com',
      state: 'running',
      phase: 'pulling',
    })
    await service.idle()

    const run = await getRun(client)
    expect(run).toMatchObject({
      id: started.id,
      state: 'failed',
      phase: 'pulling',
      error_code: 'pull_failed',
      error: 'The new image could not be downloaded. Nothing was changed.',
      backup_id: null,
    })
    expect(run?.finished_at).not.toBeNull()
    expect(JSON.stringify(run)).not.toContain('UPDATER-TEXT')
    expect(await readUpdateState(dir)).toMatchObject({
      id: started.id,
      state: 'failed',
      error_code: 'pull_failed',
    })
    expect(modules.backup.restore.gate.on).toBe(false)
    expect(stop).not.toHaveBeenCalled()
    expect(await bundles()).toEqual([])
    expect(fake.count('POST /v1/apply')).toBe(0)
    expect(modules.backup.service.lock.current).toBeNull()
    expect(await updateAudit()).toEqual([
      {
        action: 'instance.update_start',
        via: 'web',
        actor: 'admin@example.com',
        data: { id: started.id, from: FROM, to: TO },
      },
      {
        action: 'instance.update_failed',
        via: 'system',
        actor: 'system',
        data: {
          id: started.id,
          from: FROM,
          to: TO,
          by: 'admin@example.com',
          phase: 'pulling',
          error_code: 'pull_failed',
          backup_id: null,
        },
      },
    ])
  })

  it('an updater that goes silent during the pull ends the run', async () => {
    const { client, fake, service, modules } = await setup({
      update: { version: FROM, pollMs: 10, unreachableMs: 60 },
    })
    fake.afterPull = 'pulling'
    expect((await start(client)).status).toBe(202)
    await waitFor('the pull', async () => fake.count('POST /v1/pull') === 1)
    fake.down = true
    await service.idle()
    expect(await getRun(client)).toMatchObject({ state: 'failed', error_code: 'updater_unreachable' })
    expect(modules.backup.restore.gate.on).toBe(false)
    expect(modules.backup.service.lock.current).toBeNull()
  })

  it(
    'a failed backup cancels the update: apply is never sent, maintenance is lifted, background work is back',
    async () => {
      const { app, client, fake, service, modules } = await setup({
        backup: { freeBytes: async () => 0 },
      })
      const stop = vi.spyOn(modules.transfer.exportTasks, 'stop')
      const resume = vi.spyOn(modules.transfer.exportTasks, 'resume')
      const closeAll = vi.spyOn(modules.mcp.sessions, 'closeAll')
      expect((await start(client)).status).toBe(202)
      await service.idle()

      const run = await getRun(client)
      expect(run).toMatchObject({
        state: 'failed',
        phase: 'backing_up',
        error_code: 'backup_failed',
        backup_id: null,
      })
      expect(run?.error).toContain('the update was cancelled')
      expect(run?.error).toContain('not enough free space')
      expect(fake.count('POST /v1/apply')).toBe(0)
      expect(stop).toHaveBeenCalledTimes(1)
      expect(closeAll).toHaveBeenCalledTimes(1)
      expect(resume).toHaveBeenCalledTimes(1)
      expect(modules.backup.restore.gate.on).toBe(false)
      expect((await app.request('/api/v1/instance')).status).toBe(200)
      expect(await bundles()).toEqual([])
      expect(modules.backup.service.lock.current).toBeNull()
      expect((await updateAudit()).map((a) => [a.action, a.data.error_code])).toEqual([
        ['instance.update_start', undefined],
        ['instance.update_failed', 'backup_failed'],
      ])
    },
    LONG,
  )

  it(
    'backs up under the gate, applies, and aborts when the updater rolls back',
    async () => {
      const { app, client, userClient, fake, service, modules } = await setup()
      const project = await createProject(db(), { slug: 'acme' })
      await createItem(db(), { projectId: project.id, space: 'memories', title: 'Kept by the backup' })
      const stop = vi.spyOn(modules.transfer.exportTasks, 'stop')
      const resume = vi.spyOn(modules.transfer.exportTasks, 'resume')
      const closeAll = vi.spyOn(modules.mcp.sessions, 'closeAll')
      const gate = modules.backup.restore.gate

      expect((await start(client)).status).toBe(202)
      const applying = await waitRun(
        client,
        (r) => r.phase === 'applying' && r.updater_phase !== null,
        'apply',
      )
      expect(applying).toMatchObject({ state: 'running', updater_phase: 'launching', deadline_at: null })
      expect(applying.backup_id).toMatch(/^\d{8}T\d{6}Z-pre-update$/)

      // the pre-update backup was written with background work stopped and the gate on
      expect(await bundles()).toEqual([applying.backup_id])
      const manifest = JSON.parse(
        await readFile(join(dir, 'backups', applying.backup_id as string, 'backup.json'), 'utf8'),
      ) as BackupManifest
      expect(manifest.kind).toBe('pre-update')
      expect(manifest.verified_at).not.toBeNull()
      expect(manifest.projects.map((p) => [p.slug, p.items])).toEqual([['acme', 1]])
      expect(stop).toHaveBeenCalledTimes(1)
      expect(closeAll).toHaveBeenCalledTimes(1)
      expect(resume).not.toHaveBeenCalled()

      // the gate: everything is 503 "An update is running" ...
      expect(gate.on).toBe(true)
      const blocked = await client.get('/api/v1/status')
      expect(blocked.status).toBe(503)
      expect(blocked.headers.get('retry-after')).toBe('5')
      expect(await errorOf(blocked)).toMatchObject({
        error: 'maintenance',
        message: 'An update is running; Spoor is back in a few minutes.',
      })
      expect((await client.post('/api/v1/status/update/start', { version: TO })).status).toBe(503)
      expect((await client.post('/api/v1/status/update/run')).status).toBe(503)
      expect((await app.request('/', { method: 'POST' })).status).toBe(503)
      expect((await app.request('/p/acme/mcp')).status).toBe(503)
      expect((await app.request('/healthz')).status).toBe(200)
      // ... and what a page load needs: the web app's files (200, or 404 where no web build exists) and /me
      expect([200, 404]).toContain((await app.request('/admin/status')).status)
      expect((await client.get('/api/v1/me')).status).toBe(200)
      expect((await new Client(app).get('/api/v1/me')).status).toBe(401)
      // ... except the run, which keeps its guards
      expect((await new Client(app).get('/api/v1/status/update/run')).status).toBe(401)
      expect((await userClient.get('/api/v1/status/update/run')).status).toBe(403)
      // the heavy lock says what is going on, and stays held
      expect(modules.backup.service.lock.current).toMatchObject({ operation: 'update', kind: 'pre-update' })

      // the updater works on the container: its phase and deadline show in the run
      const deadline = new Date(Date.now() + 600_000).toISOString()
      fake.set({ phase: 'waiting', deadline_at: deadline })
      expect(await waitRun(client, (r) => r.updater_phase === 'waiting', 'waiting')).toMatchObject({
        state: 'running',
        deadline_at: deadline,
      })
      // the run shows the in-memory state, which is set just before the file is saved
      await vi.waitFor(async () =>
        expect(await readUpdateState(dir)).toMatchObject({ updater_phase: 'waiting', deadline_at: deadline }),
      )

      // it gives up and rolls back: the server that is still here aborts
      fake.set({ phase: 'rolled_back', error_code: 'health_timeout', warnings: ['tag_not_restored'] })
      await service.idle()
      const run = await getRun(client)
      expect(run).toMatchObject({
        state: 'failed',
        phase: 'applying',
        updater_phase: 'rolled_back',
        error_code: 'health_timeout',
        error: 'The new version did not become healthy in time; the previous version is running again.',
        backup_id: applying.backup_id,
        warnings: ['tag_not_restored'],
      })
      expect(gate.on).toBe(false)
      expect((await client.get('/api/v1/status')).status).toBe(200)
      expect(resume).toHaveBeenCalledTimes(1)
      expect(modules.backup.service.lock.current).toBeNull()
      expect((await updateAudit()).map((a) => [a.action, a.data.error_code, a.data.backup_id])).toEqual([
        ['instance.update_start', undefined, undefined],
        ['instance.update_failed', 'health_timeout', applying.backup_id],
      ])
      // the pre-update backup is listed like any other
      const list = await json<{ items: { id: string; kind: string }[] }>(await client.get('/api/v1/backups'))
      expect(list.items).toEqual([expect.objectContaining({ id: applying.backup_id, kind: 'pre-update' })])
    },
    LONG,
  )

  it(
    'a refused apply aborts; so does an updater that never starts, or goes silent before the container is touched',
    async () => {
      const refused = await setup()
      refused.fake.applyError = { status: 409, body: { error: 'refused', reason: 'leftover_previous' } }
      expect((await start(refused.client)).status).toBe(202)
      await refused.service.idle()
      expect(await getRun(refused.client)).toMatchObject({
        state: 'failed',
        error_code: 'leftover_previous',
        error: 'The update failed before anything was changed (leftover_previous).',
      })
      expect(refused.modules.backup.restore.gate.on).toBe(false)

      const never = new FakeUpdater()
      const neverApp = build(never, {
        update: { version: FROM, pollMs: 10, drainMs: 500, launchTimeoutMs: 80 },
      })
      const neverClient = await loginAs(neverApp.app, 'admin@example.com', DEFAULT_PASSWORD)
      expect((await start(neverClient)).status).toBe(202)
      await neverApp.modules.update.service.idle()
      expect(await getRun(neverClient)).toMatchObject({ state: 'failed', error_code: 'apply_timeout' })
      expect(neverApp.modules.backup.restore.gate.on).toBe(false)

      // silence after `apply` is not "nothing was changed": only the launch timeout ends the wait
      const silent = new FakeUpdater()
      const silentApp = build(silent, {
        update: { version: FROM, pollMs: 10, drainMs: 500, unreachableMs: 40, launchTimeoutMs: 600 },
      })
      const silentClient = await loginAs(silentApp.app, 'admin@example.com', DEFAULT_PASSWORD)
      expect((await start(silentClient)).status).toBe(202)
      await waitRun(silentClient, (r) => r.updater_phase === 'launching', 'launching')
      silent.down = true
      await new Promise((r) => setTimeout(r, 250))
      expect(silentApp.modules.backup.restore.gate.on).toBe(true)
      expect(await getRun(silentClient)).toMatchObject({ state: 'running' })
      await silentApp.modules.update.service.idle()
      const ended = await getRun(silentClient)
      expect(ended).toMatchObject({ state: 'failed', error_code: 'apply_timeout' })
      expect(ended?.error).not.toMatch(/Nothing was changed/)
      expect(silentApp.modules.backup.restore.gate.on).toBe(false)
      expect(silentApp.modules.backup.service.lock.current).toBeNull()
    },
    LONG,
  )

  it(
    'after apply, an updater that answers with an error, or without the run, is waited for: no abort, the gate stays on',
    async () => {
      const { client, fake, service, modules } = await setup({
        update: { version: FROM, pollMs: 10, drainMs: 500, unreachableMs: 40, launchTimeoutMs: 60_000 },
      })
      const resume = vi.spyOn(modules.transfer.exportTasks, 'resume')
      const gate = modules.backup.restore.gate
      expect((await start(client)).status).toBe(202)
      await waitRun(client, (r) => r.updater_phase === 'launching', 'launching')
      const real = fake.fetch
      // the updater restarts just after it launched the worker: a 500, a body that is not an answer, no run
      const answers: (() => Response)[] = [
        () => new Response('{"error":"internal"}', { status: 500 }),
        () => new Response('<html>bad gateway</html>', { status: 502 }),
        () =>
          new Response(JSON.stringify({ protocol: 1, updater_version: FROM, run: null }), { status: 200 }),
        () => new Response('{"error":"state_unreadable"}', { status: 500 }),
      ]
      let odd = 0
      fake.fetch = async (input, init) => {
        const next = answers[odd++ % answers.length]
        return odd <= 12 && next ? next() : real(input, init)
      }
      const port = modules.update.service as unknown as { deps: { ports: { updater: UpdaterPort } } }
      port.deps.ports.updater = createUpdaterClient({
        url: 'http://updater:8765',
        secret: SECRET,
        fetch: (i, n) => fake.fetch(i, n),
      })
      await waitFor('the odd answers', async () => odd >= 12)
      expect(await getRun(client)).toMatchObject({ state: 'running', phase: 'applying' })
      expect(gate.on).toBe(true)
      expect(resume).not.toHaveBeenCalled()
      // the worker did go on; the server follows it as if nothing had happened
      fake.set({ phase: 'stopping' })
      await waitRun(client, (r) => r.updater_phase === 'stopping', 'stopping')
      expect(gate.on).toBe(true)
      service.close()
      await service.idle()
      expect((await updateAudit()).map((a) => a.action)).toEqual(['instance.update_start'])
    },
    LONG,
  )

  it(
    'once the container is being replaced, a silent updater is waited for: maintenance stays on',
    async () => {
      const { client, fake, service, modules } = await setup({
        update: { version: FROM, pollMs: 10, drainMs: 500, unreachableMs: 60 },
      })
      const resume = vi.spyOn(modules.transfer.exportTasks, 'resume')
      expect((await start(client)).status).toBe(202)
      await waitRun(client, (r) => r.updater_phase === 'launching', 'launching')
      fake.set({ phase: 'stopping' })
      await waitRun(client, (r) => r.updater_phase === 'stopping', 'stopping')
      fake.down = true
      await new Promise((r) => setTimeout(r, 400))
      expect(await getRun(client)).toMatchObject({
        state: 'running',
        phase: 'applying',
        updater_phase: 'stopping',
      })
      expect(modules.backup.restore.gate.on).toBe(true)
      expect(modules.backup.service.lock.current).toMatchObject({ operation: 'update' })
      // SIGTERM: the run stops asking, and nothing is aborted
      service.close()
      await service.idle()
      expect(await readUpdateState(dir)).toMatchObject({ state: 'running', phase: 'applying' })
      expect(modules.backup.restore.gate.on).toBe(true)
      expect(resume).not.toHaveBeenCalled()
      expect((await updateAudit()).map((a) => a.action)).toEqual(['instance.update_start'])
    },
    LONG,
  )
})

describe('after the restart', () => {
  async function boot(o: BuildOpts & { run?: FakeRun | null } = {}) {
    const fake = new FakeUpdater()
    fake.run = o.run ?? null
    const t = build(fake, o)
    await createAdmin(db(), { email: 'admin@example.com' })
    return { ...t, fake, service: t.modules.update.service }
  }

  it('running the target version: succeeded, audit `instance.update`, shown on /status/update', async () => {
    await writeUpdateState(dir, openState())
    const { app, service } = await boot({
      update: { version: TO },
      latest: TO,
      run: theirRun({ phase: 'succeeded', warnings: ['updater_not_refreshed'] }),
    })
    expect(await service.resolveAtBoot()).toMatchObject({
      state: 'succeeded',
      from: FROM,
      to: TO,
      updater_phase: 'succeeded',
      error_code: null,
      backup_id: '20261128T100000Z-pre-update',
      warnings: ['updater_not_refreshed'],
    })
    expect((await readUpdateState(dir))?.finished_at).not.toBeNull()
    expect(await updateAudit()).toEqual([
      {
        action: 'instance.update',
        via: 'system',
        actor: 'system',
        data: {
          id: openState().id,
          from: FROM,
          to: TO,
          by: 'Ada Admin',
          backup_id: '20261128T100000Z-pre-update',
          warnings: ['updater_not_refreshed'],
        },
      },
    ])
    const client = await loginAs(app, 'admin@example.com', DEFAULT_PASSWORD)
    const view = await json<UpdateStatusResponse>(await client.get('/api/v1/status/update'))
    expect(view.run).toMatchObject({ state: 'succeeded', to: TO })
    // read again, and by a second process start: still one audit row
    await service.resolveAtBoot()
    expect(await updateAudit()).toHaveLength(1)
  })

  it('the updater is still watching when the new version starts: its warnings are fetched when it is done', async () => {
    // the order on real Docker: the new server records `succeeded` first; the updater finishes afterwards
    await writeUpdateState(dir, openState())
    const { fake, service } = await boot({
      update: { version: TO },
      latest: TO,
      run: theirRun({ phase: 'waiting' }),
    })
    expect(await service.resolveAtBoot()).toMatchObject({
      state: 'succeeded',
      updater_phase: 'waiting',
      warnings: [],
    })
    // asked again on later reads while the updater has no outcome
    expect(await service.run()).toMatchObject({ state: 'succeeded', updater_phase: 'waiting', warnings: [] })
    fake.down = true
    expect(await service.run()).toMatchObject({ state: 'succeeded', updater_phase: 'waiting' })
    fake.down = false
    fake.set({ phase: 'succeeded', warnings: ['previous_not_removed', 'updater_not_refreshed'] })
    expect(await service.run()).toMatchObject({
      state: 'succeeded',
      updater_phase: 'succeeded',
      warnings: ['previous_not_removed', 'updater_not_refreshed'],
    })
    expect(await readUpdateState(dir)).toMatchObject({
      updater_phase: 'succeeded',
      warnings: ['previous_not_removed', 'updater_not_refreshed'],
    })
    expect((await updateAudit()).map((a) => [a.action, a.data.warnings])).toEqual([
      ['instance.update', []],
      ['instance.update_warning', ['previous_not_removed', 'updater_not_refreshed']],
    ])
    // settled: stored once, never asked again, also by the next process
    const asked = fake.count('GET /v1/status')
    await service.run()
    await service.run()
    expect(fake.count('GET /v1/status')).toBe(asked)
    const again = build(fake, { update: { version: TO } }).modules.update.service
    expect(await again.resolveAtBoot()).toMatchObject({
      warnings: ['previous_not_removed', 'updater_not_refreshed'],
    })
    expect(fake.count('GET /v1/status')).toBe(asked)
    expect(await updateAudit()).toHaveLength(2)
  })

  it('a clean finish of the updater writes no second audit row', async () => {
    await writeUpdateState(dir, openState())
    const { fake, service } = await boot({ update: { version: TO }, run: theirRun({ phase: 'waiting' }) })
    await service.resolveAtBoot()
    fake.set({ phase: 'succeeded' })
    expect(await service.run()).toMatchObject({ updater_phase: 'succeeded', warnings: [] })
    expect((await updateAudit()).map((a) => a.action)).toEqual(['instance.update'])
  })

  it('asks at most every few seconds, and not at all an hour after the run', async () => {
    await writeUpdateState(dir, openState())
    let now = Date.parse('2026-11-28T10:05:00Z')
    const { fake, service } = await boot({
      update: { version: TO, now: () => now, settleEveryMs: 5000 },
      run: theirRun({ phase: 'waiting' }),
    })
    await service.resolveAtBoot()
    const asked = fake.count('GET /v1/status')
    await service.run()
    expect(fake.count('GET /v1/status')).toBe(asked + 1)
    await service.run()
    await service.run()
    expect(fake.count('GET /v1/status')).toBe(asked + 1)
    now += 5000
    await service.run()
    expect(fake.count('GET /v1/status')).toBe(asked + 2)
    now += 71 * 60_000
    await service.run()
    await service.run()
    expect(fake.count('GET /v1/status')).toBe(asked + 2)
  })

  it('recorded as failed by an abort after apply, yet this server runs the target version: the updater did it', async () => {
    const failed = openState({
      state: 'failed',
      error_code: 'apply_timeout',
      error: 'x',
      finished_at: '2026-11-28T10:04:00.000Z',
    })
    await writeUpdateState(dir, failed)
    const { fake, service } = await boot({
      update: { version: TO, now: () => Date.parse('2026-11-28T10:06:00Z') },
      run: theirRun({ phase: 'waiting' }),
    })
    expect(await service.resolveAtBoot()).toMatchObject({
      state: 'succeeded',
      updater_phase: 'waiting',
      error_code: null,
      error: null,
      backup_id: failed.backup_id,
    })
    expect((await updateAudit()).map((a) => [a.action, a.data.recorded_as])).toEqual([
      ['instance.update', 'apply_timeout'],
    ])
    // and the updater's warnings follow when it is done, like for any success
    fake.set({ phase: 'succeeded', warnings: ['updater_not_refreshed'] })
    expect(await service.run()).toMatchObject({ state: 'succeeded', warnings: ['updater_not_refreshed'] })
  })

  it('a failed run stays failed when the updater did not do it: it failed too, never got that far, or knows another run', async () => {
    const failed = openState({
      state: 'failed',
      error_code: 'pull_failed',
      error: 'x',
      finished_at: '2026-11-28T10:04:00.000Z',
    })
    await writeUpdateState(dir, failed)
    const at = { version: TO, now: () => Date.parse('2026-11-28T10:06:00Z') }
    for (const run of [
      theirRun({ phase: 'failed', error_code: 'pull_failed' }),
      theirRun({ phase: 'rolled_back', error_code: 'crash_loop' }),
      theirRun({ phase: 'pulled' }),
      { ...theirRun({ phase: 'succeeded' }), update_id: '11111111-2222-4333-8444-555555555555' },
      null,
    ]) {
      const fake = new FakeUpdater()
      fake.run = run
      const service = build(fake, { update: at }).modules.update.service
      expect(await service.resolveAtBoot()).toMatchObject({ state: 'failed', error_code: 'pull_failed' })
      expect(fake.count('GET /v1/status')).toBe(1)
    }
    // the old version never asks about its own failure
    const old = new FakeUpdater()
    old.run = theirRun({ phase: 'succeeded' })
    const oldService = build(old, { update: { ...at, version: FROM } }).modules.update.service
    expect(await oldService.resolveAtBoot()).toMatchObject({ state: 'failed' })
    expect(old.count('GET /v1/status')).toBe(0)
    expect(await readUpdateState(dir)).toEqual(failed)
    expect(await updateAudit()).toEqual([])
  })

  it('running the target version while the updater is away (refreshing itself): succeeded all the same', async () => {
    await writeUpdateState(dir, openState())
    const { fake, service } = await boot({ update: { version: TO } })
    fake.down = true
    expect(await service.resolveAtBoot()).toMatchObject({ state: 'succeeded', warnings: [] })
  })

  it('the old version again: failed with the updater’s code, audit `instance.update_failed`', async () => {
    await writeUpdateState(dir, openState())
    const { service } = await boot({ run: theirRun({ phase: 'rolled_back', error_code: 'crash_loop' }) })
    const [a, b] = await Promise.all([service.resolveAtBoot(), service.run()])
    expect(a).toEqual(b)
    expect(a).toMatchObject({
      state: 'failed',
      updater_phase: 'rolled_back',
      error_code: 'crash_loop',
      error: 'The new version kept restarting; the previous version is running again.',
      backup_id: '20261128T100000Z-pre-update',
    })
    expect(await updateAudit()).toEqual([
      {
        action: 'instance.update_failed',
        via: 'system',
        actor: 'system',
        data: {
          id: openState().id,
          from: FROM,
          to: TO,
          by: 'Ada Admin',
          backup_id: '20261128T100000Z-pre-update',
          phase: 'applying',
          error_code: 'crash_loop',
        },
      },
    ])
  })

  it('a rollback that failed (`stuck`) is reported as such', async () => {
    await writeUpdateState(dir, openState())
    const { service } = await boot({ run: theirRun({ phase: 'stuck', error_code: 'rollback_failed' }) })
    expect(await service.resolveAtBoot()).toMatchObject({
      state: 'failed',
      updater_phase: 'stuck',
      error_code: 'rollback_failed',
    })
  })

  it('rolled back after the new version had recorded `succeeded`: the old version corrects it, once', async () => {
    const succeeded = openState({ state: 'succeeded', finished_at: '2026-11-28T10:03:00.000Z' })
    await writeUpdateState(dir, succeeded)
    const { fake, service } = await boot({
      update: { version: FROM, now: () => Date.parse('2026-11-28T10:04:00Z') },
      run: theirRun({ phase: 'rolled_back', error_code: 'health_timeout' }),
    })
    expect(await service.resolveAtBoot()).toMatchObject({
      state: 'failed',
      updater_phase: 'rolled_back',
      error_code: 'health_timeout',
      error: 'The new version did not become healthy in time; the previous version is running again.',
      backup_id: '20261128T100000Z-pre-update',
    })
    expect((await readUpdateState(dir))?.state).toBe('failed')
    expect((await updateAudit()).map((a) => [a.action, a.data.error_code])).toEqual([
      ['instance.update_failed', 'health_timeout'],
    ])
    await service.run()
    expect(await updateAudit()).toHaveLength(1)
    expect(fake.count('GET /v1/status')).toBe(1)
  })

  it('the old version asks again until the updater has an outcome: away at first, still watching, then rolled back', async () => {
    const succeeded = openState({ state: 'succeeded', finished_at: '2026-11-28T10:03:00.000Z' })
    await writeUpdateState(dir, succeeded)
    const { fake, service } = await boot({
      update: { version: FROM, now: () => Date.parse('2026-11-28T10:04:00Z') },
      run: theirRun({ phase: 'waiting' }),
    })
    fake.down = true
    expect(await service.resolveAtBoot()).toMatchObject({ state: 'succeeded' })
    fake.down = false
    // the updater has not written its outcome yet
    expect(await service.run()).toMatchObject({ state: 'succeeded' })
    expect(await readUpdateState(dir)).toEqual(succeeded)
    fake.set({ phase: 'rolled_back', error_code: 'crash_loop', warnings: ['tag_not_restored'] })
    expect(await service.run()).toMatchObject({
      state: 'failed',
      error_code: 'crash_loop',
      updater_phase: 'rolled_back',
      warnings: ['tag_not_restored'],
    })
    expect((await updateAudit()).map((a) => [a.action, a.data.error_code])).toEqual([
      ['instance.update_failed', 'crash_loop'],
    ])
    const asked = fake.count('GET /v1/status')
    await service.run()
    expect(fake.count('GET /v1/status')).toBe(asked)
  })

  it('a `succeeded` run stays as it is: the target version, an updater that agrees, is away, or knows another run', async () => {
    const succeeded = openState({ state: 'succeeded', finished_at: '2026-11-28T10:03:00.000Z' })
    await writeUpdateState(dir, succeeded)
    const at = () => Date.parse('2026-11-28T10:04:00Z')
    const process = (o: BuildOpts & { run?: FakeRun; down?: boolean } = {}) => {
      const fake = new FakeUpdater()
      fake.run = o.run ?? null
      fake.down = o.down ?? false
      const update = { version: FROM, ...o.update, now: at }
      return { fake, service: build(fake, { ...o, update }).modules.update.service }
    }
    const rolledBack = theirRun({ phase: 'rolled_back', error_code: 'health_timeout' })
    // the new version asks for the updater's warnings, and leaves a rollback for the other version to record
    const target = process({ update: { version: TO }, run: rolledBack })
    expect(await target.service.resolveAtBoot()).toMatchObject({ state: 'succeeded' })
    await target.service.run()
    expect(target.fake.count('GET /v1/status')).toBe(1)
    // another version (a later downgrade by hand): the updater agrees, has moved on, or does not answer
    for (const o of [
      { run: theirRun({ phase: 'succeeded' }) },
      { run: { ...rolledBack, update_id: '11111111-2222-4333-8444-555555555555' } },
      { run: rolledBack, down: true },
      { run: rolledBack, updater: NO_UPDATER },
    ]) {
      expect(await process(o).service.resolveAtBoot()).toMatchObject({ state: 'succeeded' })
    }
    expect(await readUpdateState(dir)).toEqual(succeeded)
    expect(await updateAudit()).toEqual([])
  })

  it('the updater does not answer: the run stays open for two minutes, then `unknown`', async () => {
    await writeUpdateState(dir, openState())
    let now = Date.parse('2026-11-28T10:10:00Z')
    const { fake, service } = await boot({ update: { version: FROM, now: () => now } })
    fake.down = true
    expect(await service.resolveAtBoot()).toMatchObject({ state: 'running' })
    expect(await updateAudit()).toEqual([])
    now += 121_000
    expect(await service.run()).toMatchObject({
      state: 'failed',
      error_code: 'unknown',
      backup_id: '20261128T100000Z-pre-update',
    })
    expect((await updateAudit()).map((a) => [a.action, a.data.error_code])).toEqual([
      ['instance.update_failed', 'unknown'],
    ])
  })

  it('no updater configured any more: `unknown` at once', async () => {
    await writeUpdateState(dir, openState())
    const { service } = await boot({ updater: NO_UPDATER })
    expect(await service.resolveAtBoot()).toMatchObject({ state: 'failed', error_code: 'unknown' })
  })

  it('the updater is still at it (a resumed worker): open until it has an outcome', async () => {
    await writeUpdateState(dir, openState())
    const deadline = '2026-11-28T10:30:00.000Z'
    const { fake, service } = await boot({ run: theirRun({ phase: 'waiting', deadline_at: deadline }) })
    expect(await service.resolveAtBoot()).toMatchObject({
      state: 'running',
      updater_phase: 'waiting',
      deadline_at: deadline,
    })
    expect(await updateAudit()).toEqual([])
    fake.set({ phase: 'rolled_back', error_code: 'health_timeout' })
    expect(await service.run()).toMatchObject({ state: 'failed', error_code: 'health_timeout' })
  })

  it('a run the updater never took over, or only pulled for: `interrupted`, nothing was changed', async () => {
    await writeUpdateState(dir, openState({ phase: 'pulling', updater_phase: null, backup_id: null }))
    const other = await boot({ run: theirRun({ update_id: '11111111-2222-4333-8444-555555555555' }) })
    expect(await other.service.resolveAtBoot()).toMatchObject({
      state: 'failed',
      error_code: 'interrupted',
      error: 'The server stopped before the update reached the updater. Nothing was changed.',
    })

    await writeUpdateState(dir, openState({ phase: 'backing_up', updater_phase: null, backup_id: null }))
    const fake = new FakeUpdater()
    fake.run = theirRun({ phase: 'pulled' })
    const again = build(fake)
    expect(await again.modules.update.service.resolveAtBoot()).toMatchObject({
      state: 'failed',
      error_code: 'interrupted',
    })
    expect(await updateAudit()).toHaveLength(2)
  })

  it('an update another process is still running is not judged', async () => {
    await writeUpdateState(dir, openState())
    const { service } = await boot({ run: theirRun({ phase: 'rolled_back', error_code: 'exited' }) })
    const elsewhere = new HeavyLock(testDatabaseUrl())
    const held = await elsewhere.acquire({
      operation: 'update',
      backup_id: '20261128T100000Z-pre-update',
      kind: 'pre-update',
      started_at: new Date().toISOString(),
    })
    try {
      expect(await service.resolveAtBoot()).toMatchObject({ state: 'running' })
    } finally {
      await held.release()
    }
    expect(await service.resolveAtBoot()).toMatchObject({ state: 'failed', error_code: 'exited' })
  })

  it('a finished run is read back as it is, and an unreadable file is no run', async () => {
    const done = openState({
      state: 'failed',
      error_code: 'pull_failed',
      error: 'x',
      finished_at: '2026-11-28T10:05:00.000Z',
    })
    await writeUpdateState(dir, done)
    const { service, fake } = await boot()
    expect(await service.resolveAtBoot()).toMatchObject({ state: 'failed', error_code: 'pull_failed' })
    expect(fake.calls).toEqual([])
    await writeFile(join(dir, 'update-state.json'), '{"format":"something else"}')
    expect(await service.resolveAtBoot()).toBeNull()
  })

  it('a file of another version, with a phase and a field this one does not know, is still the run', async () => {
    // the version that rolls back reads what the newer one wrote
    const theirs = {
      ...openState({ state: 'failed', error_code: 'crash_loop', error: 'x' }),
      phase: 'verifying',
      extra: 1,
    }
    await writeFile(join(dir, 'update-state.json'), JSON.stringify(theirs))
    const { service } = await boot()
    expect(await service.resolveAtBoot()).toMatchObject({
      id: theirs.id,
      state: 'failed',
      phase: 'applying',
      error_code: 'crash_loop',
      backup_id: theirs.backup_id,
    })
  })
})
