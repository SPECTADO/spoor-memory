import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { type ContainerInspect, Docker } from './engine.js'
import { REPO, release, SECRET_VALUES, updaterFixture, world } from './fake-engine.js'
import { MAX_LAUNCH_FAILURES, Updater, WORKER_LABEL, WORKER_PROJECT_LABEL } from './server.js'
import { type RunState, StateStore } from './state.js'
import { runWorker, TIMINGS } from './worker.js'

const SECRET = 'test-secret-test-secret-test-secret-0123'
const ID_A = '6f1c1d0e-6a53-4a0e-9d0f-3f6f6f0f8a11'
const ID_B = '0b9e7c7a-3a0f-4c58-8f1d-0d6f3e2a9b22'

let cleanup: (() => Promise<void>)[] = []
let written: { store: StateStore; logs: string[] }[] = []
afterEach(async () => {
  for (const { store, logs } of written) {
    let state = ''
    try {
      state = readFileSync(store.path, 'utf8')
    } catch {
      // no run was started
    }
    const text = `${state}\n${logs.join('\n')}`
    for (const secret of [...SECRET_VALUES, SECRET]) expect(text).not.toContain(secret)
    expect(text).not.toMatch(/DATABASE_URL|"Env"/)
  }
  for (const fn of cleanup.reverse()) await fn()
  cleanup = []
  written = []
})

/** Any answer of the updater; `run` is typed as present so the tests read it directly. */
interface Reply {
  [k: string]: unknown
  run: Record<string, unknown>
}

const until = async (cond: () => boolean | Promise<boolean>, what = 'condition') => {
  for (let i = 0; i < 400; i++) {
    if (await cond()) return
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error(`timed out waiting for ${what}`)
}

/**
 * What a started worker container does. `real` runs worker.ts in-process against the same fake Engine;
 * `dies` exits without touching anything (a crashed worker).
 */
type WorkerBehaviour = 'real' | 'dies' | 'hangs'

async function setup(
  opts: {
    worker?: WorkerBehaviour
    state?: Partial<RunState> & { phase: RunState['phase'] }
    /** the updater's own container, when it is not the fixture as it is */
    self?: (u: ContainerInspect) => void
  } = {},
) {
  const w = await world()
  opts.self?.(w.updater)
  const dir = mkdtempSync(join(tmpdir(), 'spoor-upd-state-'))
  const store = new StateStore(dir)
  const logs: string[] = []
  written.push({ store, logs })
  const docker = new Docker(w.engine.socketPath)
  const log = (level: string, msg: string, fields?: Record<string, unknown>) =>
    logs.push(JSON.stringify({ level, msg, ...fields }))
  if (opts.state)
    store.write({
      update_id: ID_A,
      from: '0.7.1',
      to: '0.9.0',
      started_at: '2026-12-01T10:00:00.000Z',
      project: 'spoor',
      service: 'app',
      container_id: w.app.Id,
      container_name: 'spoor-app-1',
      image_ref: `${REPO}:latest`,
      old_image_id: w.oldImage.Id,
      resumes: 0,
      ...opts.state,
    })

  const behaviour = { worker: opts.worker ?? 'real' }
  const workers: ContainerInspect[] = []
  const exit = (c: ContainerInspect) => Object.assign(c.State ?? {}, { Status: 'exited', Running: false })
  w.engine.onStart = (c) => {
    if (c.Config.Labels?.[WORKER_LABEL] === undefined) {
      if (c.State && c.Config.Healthcheck?.Test?.[0] !== 'NONE') c.State.Health = { Status: 'healthy' }
      return
    }
    workers.push(c)
    if (behaviour.worker === 'hangs') return
    if (behaviour.worker === 'dies') return void setTimeout(() => exit(c), 5)
    const [, , , updateId = '', mode] = c.Config.Cmd ?? []
    void runWorker(
      {
        docker,
        store,
        log,
        now: Date.now,
        sleep: () => new Promise((r) => setTimeout(r, 1)),
        probe: async (x) => ({ status: 'ok', version: x.Image === w.newImage.Id ? '0.9.0' : '0.7.1' }),
        probeUpdater: async () => true,
        timings: TIMINGS,
      },
      updateId,
      mode === 'resume' ? 'resume' : 'apply',
    ).finally(() => exit(c))
  }

  const updater = new Updater({
    docker,
    store,
    secret: SECRET,
    service: 'app',
    repo: REPO,
    hostname: w.updater.Config.Hostname ?? '',
    version: '0.7.1',
    log,
    now: Date.now,
    sleep: () => new Promise((r) => setTimeout(r, 2)),
    pollMs: 2,
    recoverMs: 20,
  })
  const http = createServer(updater.handle)
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
  cleanup.push(async () => {
    updater.stop()
    http.closeAllConnections()
    await new Promise((r) => http.close(r))
    await w.engine.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const call = async (
    method: string,
    path: string,
    body?: unknown,
    auth: string | null = `Bearer ${SECRET}`,
  ) => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(auth ? { authorization: auth } : {}), 'content-type': 'application/json' },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    })
    return { status: res.status, body: (await res.json()) as Reply }
  }
  const phase = () => store.read()?.phase
  return { ...w, svc: updater, store, logs, call, phase, workers, behaviour, docker }
}

describe('updater HTTP: auth and input', () => {
  it('refuses every route without the secret, before reading anything', async () => {
    const s = await setup()
    for (const auth of [null, 'Bearer wrong', `Bearer ${SECRET}x`, `Basic ${SECRET}`, 'Bearer ', SECRET]) {
      expect((await s.call('GET', '/v1/status', undefined, auth)).status).toBe(401)
      expect((await s.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_A }, auth)).status).toBe(401)
      expect((await s.call('GET', '/nope', undefined, auth)).status).toBe(401)
    }
    expect(s.engine.calls).toEqual([])
    expect(s.store.read()).toBeNull()
  })

  it('GET /v1/status: protocol, version, no run yet', async () => {
    const s = await setup()
    expect(await s.call('GET', '/v1/status')).toEqual({
      status: 200,
      body: { protocol: 1, updater_version: '0.7.1', run: null },
    })
  })

  it('serves only its four routes', async () => {
    const s = await setup()
    expect((await s.call('GET', '/v1/pull')).status).toBe(404)
    expect((await s.call('POST', '/v1/status', {})).status).toBe(404)
    expect((await s.call('DELETE', '/v1/apply')).status).toBe(404)
    expect((await s.call('GET', '/')).status).toBe(404)
  })

  it('accepts a version (x.y.z) and a UUID and nothing else', async () => {
    const s = await setup()
    const bad: [string, unknown][] = [
      ['/v1/pull', '{"version":'],
      ['/v1/pull', { version: '0.9.0' }],
      ['/v1/pull', { version: '0.9.0', update_id: 'not-a-uuid' }],
      ['/v1/pull', { version: '0.9.0', update_id: ID_A, image: 'evil/image' }],
      ['/v1/pull', { version: 'latest', update_id: ID_A }],
      ['/v1/pull', { version: '0.9.0-rc.1', update_id: ID_A }],
      ['/v1/pull', { version: '0.9.0&fromImage=evil', update_id: ID_A }],
      ['/v1/pull', { version: '9'.repeat(33), update_id: ID_A }],
      ['/v1/preflight', { version: '../0.9.0' }],
      ['/v1/preflight', { version: 9 }],
      ['/v1/apply', {}],
      ['/v1/apply', { update_id: ID_A, container: 'db' }],
    ]
    for (const [path, body] of bad)
      expect((await s.call('POST', path, body)).status, JSON.stringify(body)).toBe(400)
    expect(s.engine.calls).toEqual([])
    expect(s.store.read()).toBeNull()
  })

  it('refuses a body over 1 KiB', async () => {
    const s = await setup()
    const r = await s.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_A, pad: 'x'.repeat(1100) })
    expect(r).toEqual({ status: 413, body: { error: 'too_large' } })
  })

  it('POST /v1/preflight answers ok or the reason, and changes nothing', async () => {
    const s = await setup()
    expect((await s.call('POST', '/v1/preflight', { version: '0.9.0' })).body).toEqual({ ok: true })
    expect((await s.call('POST', '/v1/preflight', { version: '0.7.1' })).body).toEqual({
      ok: false,
      reason: 'not_newer',
    })
    s.app.Config.Image = 'spoor-memory:local'
    expect((await s.call('POST', '/v1/preflight', { version: '0.9.0' })).body).toEqual({
      ok: false,
      reason: 'repo_not_allowed',
    })
    expect(s.engine.calls).toEqual([])
    expect(s.store.read()).toBeNull()
  })
})

describe('updater: pull', () => {
  it('pulls <repo>:<version>, checks what arrived, ends in pulled', async () => {
    const s = await setup()
    const r = await s.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_A })
    expect(r.status).toBe(202)
    expect(r.body.run).toMatchObject({ update_id: ID_A, from: '0.7.1', to: '0.9.0', phase: 'pulling' })
    await until(() => s.phase() === 'pulled', 'pulled')
    expect(s.engine.calls).toEqual([`POST /images/create?fromImage=${REPO}&tag=0.9.0`])
    expect(s.store.read()).toMatchObject({
      new_image_id: s.newImage.Id,
      container_id: s.app.Id,
      project: 'spoor',
    })
    // nothing was changed by a pull
    expect(s.engine.tags.get(`${REPO}:latest`)).toBe(s.oldImage.Id)
  })

  it('/v1/status shows the run without the internal fields', async () => {
    const s = await setup()
    await s.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_A })
    await until(() => s.phase() === 'pulled', 'pulled')
    const { body } = await s.call('GET', '/v1/status')
    expect(Object.keys(body.run).sort()).toEqual(['from', 'phase', 'started_at', 'to', 'update_id'])
  })

  it('refused by preflight: 409 with the reason, no run, no pull', async () => {
    const s = await setup()
    s.app.Config.Image = `${REPO}:0.7.1`
    expect(await s.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_A })).toEqual({
      status: 409,
      body: { error: 'refused', reason: 'tag_not_latest' },
    })
    expect(s.store.read()).toBeNull()
    expect(s.engine.calls).toEqual([])
  })

  it('an error line inside a 200 pull is a failed pull', async () => {
    const s = await setup()
    // 0.9.5 is not in the registry: the Engine answers 200 and reports "manifest unknown" in the stream
    await s.call('POST', '/v1/pull', { version: '0.9.5', update_id: ID_A })
    await until(() => s.phase() === 'failed', 'failed')
    expect(s.store.read()).toMatchObject({ phase: 'failed', error_code: 'pull_failed' })
    expect(s.store.read()?.message).not.toMatch(/manifest/)
    expect(s.store.read()?.finished_at).toBeDefined()
  })

  it('a pull the Engine rejects outright is a failed pull too', async () => {
    const s = await setup()
    s.engine.fail(/POST \/images\/create/, 500)
    await s.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_A })
    await until(() => s.phase() === 'failed', 'failed')
    expect(s.store.read()?.error_code).toBe('pull_failed')
  })

  it('refuses an image that is not the release it was asked for', async () => {
    const s = await setup()
    // the tag 0.9.0 serves an image labelled 0.8.0
    s.engine.registry.set(`${REPO}:0.9.0`, release('0.8.0'))
    await s.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_A })
    await until(() => s.phase() === 'failed', 'failed')
    expect(s.store.read()?.error_code).toBe('image_mismatch')

    const o = await setup()
    // the right label, but no digest in the configured repository
    o.engine.registry.set(`${REPO}:0.9.0`, {
      ...release('0.9.0'),
      RepoDigests: ['ghcr.io/evil/spoor@sha256:abc'],
    })
    await o.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_A })
    await until(() => o.phase() === 'failed', 'failed')
    expect(o.store.read()?.error_code).toBe('image_mismatch')
  })

  it('a new update_id supersedes a run that is still pulling; the old pull cannot write over it', async () => {
    const s = await setup()
    let open: () => void = () => {}
    s.engine.pullGate = new Promise((r) => (open = r))
    s.engine.registry.set(`${REPO}:0.9.1`, release('0.9.1'))
    await s.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_A })
    const r = await s.call('POST', '/v1/pull', { version: '0.9.1', update_id: ID_B })
    expect(r.status).toBe(202)
    expect(s.store.read()).toMatchObject({ update_id: ID_B, to: '0.9.1', phase: 'pulling' })
    open()
    await until(() => s.phase() === 'pulled', 'pulled')
    await new Promise((r) => setTimeout(r, 30))
    expect(s.store.read()).toMatchObject({ update_id: ID_B, to: '0.9.1', phase: 'pulled' })
    expect(s.logs.join('\n')).not.toMatch(/pull failed/)
  })

  it('supersedes a run that is pulled', async () => {
    const s = await setup({ state: { phase: 'pulled', new_image_id: 'sha256:old' } })
    expect((await s.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_B })).status).toBe(202)
    await until(() => s.phase() === 'pulled' && s.store.read()?.update_id === ID_B, 'pulled')
    expect(s.store.read()?.new_image_id).toBe(s.newImage.Id)
  })

  it('the same request again returns the run and pulls once', async () => {
    const s = await setup()
    let open: () => void = () => {}
    s.engine.pullGate = new Promise((r) => (open = r))
    await s.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_A })
    const again = await s.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_A })
    expect(again.status).toBe(202)
    expect(again.body.run.update_id).toBe(ID_A)
    open()
    await until(() => s.phase() === 'pulled', 'pulled')
    expect(s.engine.calls.filter((c) => c.includes('/images/create'))).toHaveLength(1)
  })

  for (const phase of ['launching', 'stopping', 'starting', 'waiting'] as const) {
    it(`409 busy while a run is ${phase}`, async () => {
      const s = await setup({ state: { phase }, worker: 'hangs' })
      expect(await s.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_B })).toEqual({
        status: 409,
        body: { error: 'busy' },
      })
      expect(s.store.read()?.update_id).toBe(ID_A)
    })
  }

  for (const phase of ['succeeded', 'rolled_back', 'failed', 'stuck'] as const) {
    it(`a ${phase} run does not block the next one`, async () => {
      const s = await setup({ state: { phase } })
      expect((await s.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_B })).status).toBe(202)
    })
  }
})

describe('updater: apply', () => {
  const pulled = async (opts: Parameters<typeof setup>[0] = {}) => {
    const s = await setup(opts)
    await s.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_A })
    await until(() => s.phase() === 'pulled', 'pulled')
    s.engine.calls.length = 0
    return s
  }

  it('needs the same update_id in phase pulled', async () => {
    const s = await setup()
    expect(await s.call('POST', '/v1/apply', { update_id: ID_A })).toEqual({
      status: 404,
      body: { error: 'unknown_update' },
    })
    let open: () => void = () => {}
    s.engine.pullGate = new Promise((r) => (open = r))
    await s.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_A })
    expect((await s.call('POST', '/v1/apply', { update_id: ID_A })).body).toEqual({ error: 'wrong_phase' })
    expect((await s.call('POST', '/v1/apply', { update_id: ID_B })).status).toBe(404)
    open()
    await until(() => s.phase() === 'pulled', 'pulled')
    expect(s.engine.calls.filter((c) => c.includes('/containers/'))).toEqual([])
  })

  it('launches a worker from the new image: own mounts and network, hardened, no secret, no compose labels', async () => {
    const s = await pulled({ worker: 'hangs' })
    const r = await s.call('POST', '/v1/apply', { update_id: ID_A })
    expect(r.status).toBe(202)
    expect(r.body.run.phase).toBe('launching')
    expect(s.engine.created).toHaveLength(1)
    const body = s.engine.created[0] as { [k: string]: unknown; HostConfig: Record<string, unknown> }
    const self = updaterFixture()
    expect(body.Image).toBe(s.newImage.Id)
    expect(body.Cmd).toEqual(['node', 'dist/updater.js', 'worker', ID_A])
    expect(body.Labels).toEqual({ [WORKER_LABEL]: ID_A, [WORKER_PROJECT_LABEL]: 'spoor' })
    expect(body.Env).toEqual([
      'SPOOR_UPDATER_SERVICE=app',
      `SPOOR_UPDATER_IMAGE_REPO=${REPO}`,
      `SPOOR_UPDATER_PARENT=${self.Id}`,
    ])
    expect(JSON.stringify(body)).not.toContain(SECRET)
    expect(JSON.stringify(body)).not.toContain('fixture-updater-secret')
    expect(body.HostConfig).toMatchObject({
      Binds: self.HostConfig.Binds,
      NetworkMode: 'spoor_updater',
      RestartPolicy: { Name: 'no' },
      ReadonlyRootfs: true,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      PidsLimit: 64,
    })
    expect(body.HostConfig.Binds).toContain('spoor_spoor-updater-state:/state:rw')
    expect(body.HostConfig.Privileged).toBeUndefined()
    // state was `launching` before the worker existed
    expect(s.workers).toHaveLength(1)
    expect(s.phase()).toBe('launching')
  })

  it('end to end with the real worker: the service runs the new image, the worker is removed', async () => {
    const s = await pulled()
    await s.call('POST', '/v1/apply', { update_id: ID_A })
    await until(() => s.phase() === 'succeeded', 'succeeded')
    const app = s.engine.byName('spoor-app-1')
    expect(app?.Image).toBe(s.newImage.Id)
    expect(app?.Id).not.toBe(s.app.Id)
    await until(
      () => [...s.engine.containers.values()].every((c) => !c.Config.Labels?.[WORKER_LABEL]),
      'cleanup',
    )
    expect(s.engine.byName('spoor-app-1_spoor_prev')).toBeUndefined()
    const { body } = await s.call('GET', '/v1/status')
    expect(body.run).toMatchObject({ phase: 'succeeded', from: '0.7.1', to: '0.9.0' })
    expect(body.run.deadline_at).toBeDefined()
    expect(JSON.stringify(body)).not.toMatch(/container_id|image_id|project/)
    // only one worker: a finished run is not resumed
    await new Promise((r) => setTimeout(r, 30))
    expect(s.workers).toHaveLength(1)
  })

  it('checks again before launching: a deployment that changed since the pull is refused and the run closed', async () => {
    const s = await pulled()
    s.app.Config.Image = `${REPO}:0.7.1`
    expect(await s.call('POST', '/v1/apply', { update_id: ID_A })).toEqual({
      status: 409,
      body: { error: 'refused', reason: 'tag_not_latest' },
    })
    expect(s.store.read()).toMatchObject({ phase: 'failed', error_code: 'tag_not_latest' })
    // nothing but the image that will not be used is touched
    expect(s.engine.calls).toEqual([`DELETE /images/${REPO}:0.9.0`])
    expect(s.engine.tags.has(`${REPO}:0.9.0`)).toBe(false)
  })

  it('refuses when the service got another container since the pull', async () => {
    const s = await pulled()
    s.engine.containers.delete(s.app.Id)
    s.engine.addContainer({ ...s.app, Id: 'a'.repeat(64) })
    expect((await s.call('POST', '/v1/apply', { update_id: ID_A })).body).toEqual({
      error: 'refused',
      reason: 'not_found',
    })
    expect(s.phase()).toBe('failed')
  })

  it('a worker that cannot be created: failed, nothing changed', async () => {
    const s = await pulled()
    s.engine.fail(/POST \/containers\/create/, 500)
    expect((await s.call('POST', '/v1/apply', { update_id: ID_A })).status).toBe(500)
    expect(s.store.read()).toMatchObject({ phase: 'failed', error_code: 'worker_failed' })
    expect(s.app.State?.Running).toBe(true)
    expect(s.engine.byName('spoor-app-1')?.Id).toBe(s.app.Id)
  })

  it('a worker that cannot be started is removed again', async () => {
    const s = await pulled()
    s.engine.fail(/POST \/containers\/.+\/start/, 500)
    expect((await s.call('POST', '/v1/apply', { update_id: ID_A })).status).toBe(500)
    expect([...s.engine.containers.values()].filter((c) => c.Config.Labels?.[WORKER_LABEL])).toEqual([])
    expect(s.phase()).toBe('failed')
  })

  it('a second apply is refused: the run is past pulled', async () => {
    const s = await pulled({ worker: 'hangs' })
    await s.call('POST', '/v1/apply', { update_id: ID_A })
    expect((await s.call('POST', '/v1/apply', { update_id: ID_A })).body).toEqual({ error: 'wrong_phase' })
    expect(s.workers).toHaveLength(1)
  })

  it('a worker that dies before touching anything: failed, interrupted', async () => {
    const s = await pulled({ worker: 'dies' })
    await s.call('POST', '/v1/apply', { update_id: ID_A })
    await until(() => s.phase() === 'failed', 'failed')
    expect(s.store.read()).toMatchObject({ error_code: 'interrupted' })
    expect(s.workers).toHaveLength(1)
  })
})

describe('updater: supervision and recovery', () => {
  it('a worker that dies mid-swap is resumed, at most twice, then the run is stuck', async () => {
    const s = await setup({ state: { phase: 'starting', new_image_id: 'x' }, worker: 'dies' })
    s.engine.addImage(s.newImage)
    s.store.update((x) => ({ ...x, new_image_id: s.newImage.Id }))
    await s.svc.boot()
    await until(() => s.phase() === 'stuck', 'stuck')
    expect(s.store.read()).toMatchObject({ error_code: 'resume_exhausted', resumes: 2 })
    expect(s.workers).toHaveLength(2)
    for (const w of s.workers)
      expect(w.Config.Cmd).toEqual(['node', 'dist/updater.js', 'worker', ID_A, 'resume'])
    // dead workers are removed
    await until(
      () => [...s.engine.containers.values()].every((c) => !c.Config.Labels?.[WORKER_LABEL]),
      'cleanup',
    )
  })

  it('boot with a run in waiting: a resume worker finishes it', async () => {
    const s = await setup({ state: { phase: 'stopping' } })
    s.engine.addImage(s.newImage)
    s.store.update((x) => ({ ...x, new_image_id: s.newImage.Id }))
    await s.svc.boot()
    // stopping with the container untouched: the real worker closes the run as failed, nothing changed
    await until(() => s.phase() === 'failed', 'failed')
    expect(s.store.read()).toMatchObject({ error_code: 'interrupted', resumes: 1 })
    expect(s.engine.byName('spoor-app-1')?.State?.Running).toBe(true)
  })

  it('a resume worker runs from this updater image when the new image is gone', async () => {
    const s = await setup({ state: { phase: 'waiting', new_image_id: 'sha256:gone' }, worker: 'hangs' })
    await s.svc.boot()
    await until(() => s.workers.length === 1, 'worker')
    expect(s.workers[0]?.Image).toBe(s.oldImage.Id)
  })

  for (const phase of ['pulling', 'pulled', 'launching'] as const) {
    it(`boot with a run in ${phase}: failed, nothing was changed, no worker`, async () => {
      const s = await setup({ state: { phase } })
      await s.svc.boot()
      expect(s.store.read()).toMatchObject({ phase: 'failed', error_code: 'interrupted' })
      expect(s.workers).toEqual([])
      // no container is touched; only the image tag of the run is dropped (there is none in this store)
      expect(s.engine.calls).toEqual([`DELETE /images/${REPO}:0.9.0`])
    })
  }

  for (const phase of ['succeeded', 'rolled_back', 'failed', 'stuck'] as const) {
    it(`boot with a ${phase} run: left as it is`, async () => {
      const s = await setup({ state: { phase } })
      const before = readFileSync(s.store.path, 'utf8')
      await s.svc.boot()
      expect(readFileSync(s.store.path, 'utf8')).toBe(before)
      expect(s.engine.calls).toEqual([])
    })
  }

  it('boot with a succeeded run and a leftover _spoor_prev: one resume worker deletes it', async () => {
    const s = await setup({ state: { phase: 'succeeded' } })
    s.engine.addImage(s.newImage)
    // the new container holds the name, the old one is still there, stopped
    Object.assign(s.app.State ?? {}, { Status: 'exited', Running: false })
    s.app.Name = '/spoor-app-1_spoor_prev'
    const next = s.engine.addContainer({
      ...s.app,
      Id: 'a'.repeat(64),
      Name: '/spoor-app-1',
      Image: s.newImage.Id,
    })
    s.store.update((x) => ({ ...x, new_image_id: s.newImage.Id, new_container_id: next.Id }))
    await s.svc.boot()
    await until(() => !s.engine.containers.has(s.app.Id), 'prev deleted')
    expect(s.engine.containers.has(next.Id)).toBe(true)
    expect(s.phase()).toBe('succeeded')
    await new Promise((r) => setTimeout(r, 30))
    expect(s.workers).toHaveLength(1)
    expect(s.store.read()?.resumes).toBe(0)
  })

  it('boot adopts a worker that is still running and removes the ones that exited', async () => {
    const s = await setup({ state: { phase: 'waiting' }, worker: 'hangs' })
    const labels = { [WORKER_LABEL]: ID_A, [WORKER_PROJECT_LABEL]: 'spoor' }
    const running = s.engine.addContainer({
      ...s.updater,
      Id: '1'.repeat(64),
      Name: '/w-running',
      Config: { Labels: labels },
      State: { Status: 'running', Running: true },
    })
    const dead = s.engine.addContainer({
      ...s.updater,
      Id: '2'.repeat(64),
      Name: '/w-dead',
      Config: { Labels: labels },
      State: { Status: 'exited', Running: false },
    })
    const foreign = s.engine.addContainer({
      ...s.updater,
      Id: '3'.repeat(64),
      Name: '/w-other-project',
      Config: { Labels: { ...labels, [WORKER_PROJECT_LABEL]: 'other' } },
      State: { Status: 'exited', Running: false },
    })
    await s.svc.boot()
    await until(() => !s.engine.containers.has(dead.Id), 'dead worker removed')
    // the running one is left to finish: no second worker, the run stays open, new runs are refused
    expect(s.engine.containers.has(running.Id)).toBe(true)
    expect(s.engine.containers.has(foreign.Id)).toBe(true)
    expect(s.workers).toEqual([])
    expect(s.phase()).toBe('waiting')
    expect((await s.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_B })).status).toBe(409)
    // it dies: now the run is resumed
    Object.assign(running.State ?? {}, { Status: 'exited', Running: false })
    await until(() => s.workers.length === 1, 'resume worker')
    expect(s.store.read()?.resumes).toBe(1)
  })

  it('boot removes its own predecessor, stopped or still running, and only that', async () => {
    const s = await setup()
    const prev = s.engine.addContainer({
      ...updaterFixture(),
      Id: '4'.repeat(64),
      Name: '/spoor-updater-1_spoor_prev',
      State: { Status: 'exited', Running: false },
    })
    await s.svc.boot()
    expect(s.engine.containers.has(prev.Id)).toBe(false)
    expect(s.engine.calls).toEqual([`DELETE /containers/${prev.Id}?force=true`])

    // a worker died between starting this updater and stopping the one it replaces: two would stay otherwise
    const o = await setup()
    const running = o.engine.addContainer({
      ...updaterFixture(),
      Id: '5'.repeat(64),
      Name: '/spoor-updater-1_spoor_prev',
      State: { Status: 'running', Running: true },
    })
    await o.svc.boot()
    expect(o.engine.containers.has(running.Id)).toBe(false)
    expect(o.engine.calls).toEqual([
      `POST /containers/${running.Id}/stop?t=10`,
      `DELETE /containers/${running.Id}?force=true`,
    ])

    const p = await setup()
    const stranger = updaterFixture()
    ;(stranger.Config.Labels ?? {})['com.docker.compose.service'] = 'db'
    p.engine.addContainer({
      ...stranger,
      Id: '6'.repeat(64),
      Name: '/spoor-updater-1_spoor_prev',
      State: { Status: 'exited', Running: false },
    })
    await p.svc.boot()
    expect(p.engine.containers.has('6'.repeat(64))).toBe(true)
    expect(p.engine.calls).toEqual([])
  })

  it('never removes its predecessor while a worker is at work (the worker does that itself)', async () => {
    const s = await setup({ state: { phase: 'waiting' }, worker: 'hangs' })
    const prev = s.engine.addContainer({
      ...updaterFixture(),
      Id: '4'.repeat(64),
      Name: '/spoor-updater-1_spoor_prev',
      State: { Status: 'running', Running: true },
    })
    s.engine.addContainer({
      ...s.updater,
      Id: '1'.repeat(64),
      Name: '/w-running',
      Config: { Labels: { [WORKER_LABEL]: ID_A, [WORKER_PROJECT_LABEL]: 'spoor' } },
      State: { Status: 'running', Running: true },
    })
    await s.svc.boot()
    await new Promise((r) => setTimeout(r, 80))
    expect(s.engine.containers.has(prev.Id)).toBe(true)
    expect(s.engine.calls).toEqual([])
  })

  describe('this updater was renamed aside by a refresh whose worker died', () => {
    const aside = (u: ContainerInspect) => {
      u.Name = '/spoor-updater-1_spoor_prev'
    }
    const successor = (state: ContainerInspect['State'], restarts = 0): ContainerInspect => ({
      ...updaterFixture(),
      Id: '7'.repeat(64),
      Name: '/spoor-updater-1',
      RestartCount: restarts,
      State: state,
    })

    it('no successor: takes the service name back', async () => {
      const s = await setup({ self: aside })
      await s.svc.boot()
      expect(s.engine.byName('spoor-updater-1')?.Id).toBe(s.updater.Id)
      expect(s.engine.calls).toEqual([`POST /containers/${s.updater.Id}/rename?name=spoor-updater-1`])
    })

    for (const [what, state, restarts] of [
      ['was created but never started', { Status: 'created', Running: false }, 0],
      ['keeps restarting', { Status: 'running', Running: true }, 3],
    ] as const) {
      it(`a successor that ${what} is removed, and the name taken back`, async () => {
        const s = await setup({ self: aside })
        const next = s.engine.addContainer(successor({ ...state }, restarts))
        await s.svc.boot()
        expect(s.engine.containers.has(next.Id)).toBe(false)
        expect(s.engine.byName('spoor-updater-1')?.Id).toBe(s.updater.Id)
        expect(s.updater.State?.Running).toBe(true)
      })
    }

    it('a successor that runs is left alone, and so is the open run: one updater recovers, not two', async () => {
      const s = await setup({ self: aside, state: { phase: 'waiting' }, worker: 'hangs' })
      const next = s.engine.addContainer(successor({ Status: 'running', Running: true }))
      await s.svc.boot()
      await new Promise((r) => setTimeout(r, 80))
      expect(s.engine.containers.has(next.Id)).toBe(true)
      expect(s.workers).toEqual([])
      expect(s.engine.calls).toEqual([])
      expect(s.store.read()?.resumes).toBe(0)
    })

    it('never touches a container of another service that holds the name', async () => {
      const s = await setup({ self: aside })
      const other = successor({ Status: 'created', Running: false })
      ;(other.Config.Labels ?? {})['com.docker.compose.service'] = 'db'
      s.engine.addContainer(other)
      await s.svc.boot()
      expect(s.engine.calls).toEqual([])
    })
  })

  it('boot without its own container: warns, refuses updates with self_not_found', async () => {
    const s = await setup()
    s.engine.containers.delete(s.updater.Id)
    await s.svc.boot()
    expect(s.logs.join('\n')).toMatch(/own container not found/)
    expect((await s.call('POST', '/v1/preflight', { version: '0.9.0' })).body).toEqual({
      ok: false,
      reason: 'self_not_found',
    })
  })
})

describe('updater: a start of the worker that the Engine does not confirm', () => {
  it('keeps a worker that did start, and the update goes through', async () => {
    const s = await setup()
    await s.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_A })
    await until(() => s.phase() === 'pulled', 'pulled')
    s.engine.startUnconfirmed = true
    const r = await s.call('POST', '/v1/apply', { update_id: ID_A })
    expect(r.status).toBe(202)
    s.engine.startUnconfirmed = false
    await until(() => s.phase() === 'succeeded', 'succeeded')
    expect(s.workers).toHaveLength(1)
    expect(s.engine.byName('spoor-app-1')?.Image).toBe(s.newImage.Id)
    expect(s.logs.join('\n')).not.toMatch(/"phase":"failed"|update failed/)
  })

  it('a hanging worker that did start is kept and watched: the run stays open and busy', async () => {
    const s = await setup({ worker: 'hangs' })
    await s.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_A })
    await until(() => s.phase() === 'pulled', 'pulled')
    s.engine.startUnconfirmed = true
    expect((await s.call('POST', '/v1/apply', { update_id: ID_A })).status).toBe(202)
    expect(s.phase()).toBe('launching')
    expect(s.workers[0]?.State?.Running).toBe(true)
    expect(s.engine.containers.has(s.workers[0]?.Id ?? '')).toBe(true)
    expect((await s.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_B })).status).toBe(409)
  })

  it('never writes "nothing was changed" over a state the worker already moved on', async () => {
    const s = await setup({ worker: 'hangs' })
    await s.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_A })
    await until(() => s.phase() === 'pulled', 'pulled')
    // the start is refused, yet by the time the updater looks the state says the swap began
    s.engine.fail(/POST \/containers\/.+\/start/, 500)
    s.engine.onCall = (call) => {
      if (/\/start$/.test(call) && s.phase() === 'launching')
        s.store.update((x) => ({ ...x, phase: 'stopping' }))
    }
    const r = await s.call('POST', '/v1/apply', { update_id: ID_A })
    expect(r.status).toBe(202)
    expect(r.body.run.phase).toBe('stopping')
    // the run stays open and a resume worker is sent to look
    await until(() => s.workers.length === 1, 'resume worker')
    expect(s.workers[0]?.Config.Cmd).toEqual(['node', 'dist/updater.js', 'worker', ID_A, 'resume'])
    expect(s.store.read()).toMatchObject({ phase: 'stopping', resumes: 1 })
    expect(s.store.read()?.error_code).toBeUndefined()
  })
})

describe('updater: recovery is tried again, not once', () => {
  const midSwap = async (worker: WorkerBehaviour = 'hangs') => {
    const s = await setup({ state: { phase: 'starting' }, worker })
    s.engine.addImage(s.newImage)
    s.store.update((x) => ({ ...x, new_image_id: s.newImage.Id }))
    return s
  }

  it('an Engine that fails the first look at start: the open run is resumed at the next tick', async () => {
    const s = await midSwap()
    s.engine.fail(/GET \/containers\/json/, 500, 2)
    await s.svc.boot()
    expect(s.workers).toEqual([])
    await until(() => s.workers.length === 1, 'resume worker')
    expect(s.store.read()).toMatchObject({ phase: 'starting', resumes: 1 })
  })

  it('a resume worker the Engine refuses a few times does not use up the resumes, and is not stuck', async () => {
    const s = await midSwap()
    s.engine.fail(/POST \/containers\/create/, 500, 3)
    await s.svc.boot()
    await until(() => s.workers.length === 1, 'resume worker')
    expect(s.store.read()).toMatchObject({ phase: 'starting', resumes: 1 })
    expect(s.engine.calls.filter((c) => c.startsWith('POST /containers/create'))).toHaveLength(4)
  })

  it('a start that fails leaves no worker behind and is tried again', async () => {
    const s = await midSwap()
    s.engine.fail(/POST \/containers\/.+\/start/, 500, 1)
    await s.svc.boot()
    await until(() => s.workers.length === 1, 'resume worker')
    expect([...s.engine.containers.values()].filter((c) => c.Config.Labels?.[WORKER_LABEL])).toHaveLength(1)
    expect(s.store.read()?.resumes).toBe(1)
  })

  it(`stuck only after the Engine refused ${MAX_LAUNCH_FAILURES} times in a row`, async () => {
    const s = await midSwap()
    s.engine.fail(/POST \/containers\/create/, 500, 1000)
    await s.svc.boot()
    expect(s.phase()).toBe('starting')
    await until(() => s.phase() === 'stuck', 'stuck')
    expect(s.store.read()).toMatchObject({ error_code: 'worker_failed', resumes: 0 })
    expect(s.engine.calls.filter((c) => c.startsWith('POST /containers/create'))).toHaveLength(
      MAX_LAUNCH_FAILURES,
    )
  })

  it('adopts a worker it did not know about instead of starting a second one', async () => {
    const s = await midSwap()
    await s.svc.boot()
    await until(() => s.workers.length === 1, 'resume worker')
    await new Promise((r) => setTimeout(r, 100))
    expect(s.workers).toHaveLength(1)
    expect(s.store.read()?.resumes).toBe(1)
  })
})

describe('updater: a state file written by a newer version', () => {
  const newer = (s: Awaited<ReturnType<typeof setup>>, change: Record<string, unknown>) => {
    const json = JSON.parse(readFileSync(s.store.path, 'utf8')) as Record<string, unknown>
    writeFileSync(s.store.path, JSON.stringify({ ...json, ...change }))
  }

  it('an extra field and an unknown phase: the run is served, busy, and resumed when its worker is gone', async () => {
    const s = await setup({ state: { phase: 'waiting' }, worker: 'hangs' })
    s.engine.addImage(s.newImage)
    newer(s, { phase: 'verifying', pull_percent: 40, new_image_id: s.newImage.Id, format: 2 })
    const st = await s.call('GET', '/v1/status')
    expect(st.status).toBe(200)
    expect(st.body.run).toMatchObject({ update_id: ID_A, phase: 'verifying' })
    expect(st.body.run).not.toHaveProperty('pull_percent')
    expect((await s.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_B })).status).toBe(409)
    await s.svc.boot()
    await until(() => s.workers.length === 1, 'resume worker')
    expect(s.workers[0]?.Config.Cmd).toEqual(['node', 'dist/updater.js', 'worker', ID_A, 'resume'])
    // this updater wrote the file (the resume count) and kept what it does not know
    const file = JSON.parse(readFileSync(s.store.path, 'utf8')) as Record<string, unknown>
    expect(file).toMatchObject({ phase: 'verifying', pull_percent: 40, resumes: 1, format: 2 })
  })

  it('a file whose fields it cannot use: still a run for /v1/status, never "no run", and never acted on', async () => {
    const s = await setup({ state: { phase: 'waiting' } })
    newer(s, { resumes: 'two', container_id: { id: 'x' } })
    const before = readFileSync(s.store.path, 'utf8')
    const st = await s.call('GET', '/v1/status')
    expect(st.body.run).toEqual({
      update_id: ID_A,
      from: '0.7.1',
      to: '0.9.0',
      phase: 'waiting',
      started_at: '2026-12-01T10:00:00.000Z',
    })
    await s.svc.boot()
    await new Promise((r) => setTimeout(r, 60))
    expect(s.workers).toEqual([])
    expect(readFileSync(s.store.path, 'utf8')).toBe(before)
    expect(s.logs.join('\n')).toMatch(/state file cannot be read/)
    expect((await s.call('POST', '/v1/apply', { update_id: ID_A })).status).toBe(404)
  })

  it('a file that is not JSON at all: /v1/status fails instead of saying there is no run', async () => {
    const s = await setup({ state: { phase: 'waiting' } })
    writeFileSync(s.store.path, '{"update_id":')
    expect(await s.call('GET', '/v1/status')).toEqual({ status: 500, body: { error: 'state_unreadable' } })
  })

  it('an unreadable file does not hide a worker that is running: still busy', async () => {
    const s = await setup({ state: { phase: 'waiting' } })
    writeFileSync(s.store.path, 'garbage')
    s.engine.addContainer({
      ...s.updater,
      Id: '1'.repeat(64),
      Name: '/w-running',
      Config: { Labels: { [WORKER_LABEL]: ID_A, [WORKER_PROJECT_LABEL]: 'spoor' } },
      State: { Status: 'running', Running: true },
    })
    expect((await s.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_B })).status).toBe(409)
    writeFileSync(s.store.path, JSON.stringify({ phase: 'failed' }))
  })
})

describe('updater: the image of a run that is not applied does not stay', () => {
  it('a run that is replaced by one for another release: its image is untagged', async () => {
    const s = await setup()
    s.engine.registry.set(`${REPO}:0.9.1`, release('0.9.1'))
    await s.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_A })
    await until(() => s.phase() === 'pulled', 'pulled')
    expect(s.engine.images.has(s.newImage.Id)).toBe(true)
    await s.call('POST', '/v1/pull', { version: '0.9.1', update_id: ID_B })
    await until(() => s.phase() === 'pulled' && s.store.read()?.update_id === ID_B, 'second pull')
    expect(s.engine.tags.has(`${REPO}:0.9.0`)).toBe(false)
    expect(s.engine.images.has(s.newImage.Id)).toBe(false)
    expect(s.engine.tags.has(`${REPO}:0.9.1`)).toBe(true)
    // the running image and its tag are never candidates
    expect(s.engine.tags.get(`${REPO}:latest`)).toBe(s.oldImage.Id)
  })

  it('the same release pulled again keeps its image', async () => {
    const s = await setup()
    await s.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_A })
    await until(() => s.phase() === 'pulled', 'pulled')
    await s.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_B })
    await until(() => s.store.read()?.update_id === ID_B && s.phase() === 'pulled', 'second pull')
    expect(s.engine.calls.filter((c) => c.startsWith('DELETE /images/'))).toEqual([])
    expect(s.engine.images.has(s.newImage.Id)).toBe(true)
  })

  it('an image that is not the release asked for is dropped', async () => {
    const s = await setup()
    s.engine.registry.set(`${REPO}:0.9.0`, release('0.8.5'))
    await s.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_A })
    await until(() => s.phase() === 'failed', 'failed')
    expect(s.store.read()?.error_code).toBe('image_mismatch')
    await until(() => !s.engine.tags.has(`${REPO}:0.9.0`), 'untagged')
    // the running image and its tag stay
    expect(s.engine.tags.get(`${REPO}:latest`)).toBe(s.oldImage.Id)
  })

  it('after a rollback, once the worker is gone: untagged; after a success it stays', async () => {
    const s = await setup()
    await s.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_A })
    await until(() => s.phase() === 'pulled', 'pulled')
    // the new container answers with the old version: the worker rolls back
    const newId = s.newImage.Id
    s.engine.fail(/POST \/containers\/create/, 500, 1, 1)
    await s.call('POST', '/v1/apply', { update_id: ID_A })
    await until(() => s.phase() === 'rolled_back', 'rolled back')
    await until(() => !s.engine.tags.has(`${REPO}:0.9.0`), 'untagged')
    expect(s.engine.images.has(newId)).toBe(false)
    expect(s.engine.tags.get(`${REPO}:latest`)).toBe(s.oldImage.Id)
    expect(s.engine.byName('spoor-app-1')?.Id).toBe(s.app.Id)

    const ok = await setup()
    await ok.call('POST', '/v1/pull', { version: '0.9.0', update_id: ID_A })
    await until(() => ok.phase() === 'pulled', 'pulled')
    await ok.call('POST', '/v1/apply', { update_id: ID_A })
    await until(() => ok.phase() === 'succeeded', 'succeeded')
    await new Promise((r) => setTimeout(r, 60))
    expect(ok.engine.calls.filter((c) => c.startsWith('DELETE /images/'))).toEqual([])
  })
})
