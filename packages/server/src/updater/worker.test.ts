import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { type ContainerInspect, Docker } from './engine.js'
import { REPO, SECRET_VALUES, world } from './fake-engine.js'
import { buildCreateBody, COMPOSE_IMAGE } from './recreate.js'
import { type RunState, StateStore } from './state.js'
import { type Healthz, runWorker, TIMINGS, type WorkerCtx } from './worker.js'

const UPDATE_ID = '6f1c1d0e-6a53-4a0e-9d0f-3f6f6f0f8a11'
const START = Date.parse('2026-12-01T10:00:00.000Z')
const APP = 'spoor-app-1'
const PREV = 'spoor-app-1_spoor_prev'

let cleanup: (() => Promise<void>)[] = []
let written: { store: StateStore; logs: string[] }[] = []
afterEach(async () => {
  // secrecy, checked after every scenario: nothing of the app's environment in the state file or the log
  for (const { store, logs } of written) {
    const text = `${readFileSync(store.path, 'utf8')}\n${logs.join('\n')}`
    for (const secret of SECRET_VALUES) expect(text).not.toContain(secret)
    expect(text).not.toMatch(/DATABASE_URL|SPOOR_ADMIN_PASSWORD|"Env"/)
  }
  for (const fn of cleanup) await fn()
  cleanup = []
  written = []
})

async function setup(phase: RunState['phase'] = 'launching', extra: Partial<RunState> = {}) {
  const w = await world()
  const dir = mkdtempSync(join(tmpdir(), 'spoor-upd-state-'))
  cleanup.push(async () => {
    await w.engine.close()
    rmSync(dir, { recursive: true, force: true })
  })
  // the long-lived updater has pulled the target already
  w.engine.addImage(w.newImage, `${REPO}:0.9.0`)
  const store = new StateStore(dir)
  store.write({
    update_id: UPDATE_ID,
    from: '0.7.1',
    to: '0.9.0',
    phase,
    started_at: new Date(START).toISOString(),
    project: 'spoor',
    service: 'app',
    container_id: w.app.Id,
    container_name: APP,
    image_ref: `${REPO}:latest`,
    old_image_id: w.oldImage.Id,
    new_image_id: w.newImage.Id,
    resumes: 0,
    ...extra,
  })
  const logs: string[] = []
  written.push({ store, logs })
  const t = {
    now: START,
    /** runs after every sleep: the test's hand on the fake Engine while the worker waits */
    tick: (_c: ContainerInspect | undefined) => {},
    healthz: ((c) =>
      c.Image === w.newImage.Id
        ? { status: 'ok', version: '0.9.0' }
        : { status: 'ok', version: '0.7.1' }) as (c: ContainerInspect) => Healthz | null,
    updaterAnswers: true,
  }
  // a started container is healthy unless a test says otherwise
  w.engine.onStart = (c) => {
    if (c.State && c.Config.Healthcheck?.Test?.[0] !== 'NONE') c.State.Health = { Status: 'healthy' }
  }
  const ctx: WorkerCtx = {
    docker: new Docker(w.engine.socketPath),
    store,
    log: (level, msg, fields) => logs.push(JSON.stringify({ level, msg, ...fields })),
    now: () => t.now,
    sleep: async (ms) => {
      t.now += ms
      t.tick(w.engine.byName(APP))
    },
    probe: async (c) => t.healthz(c),
    probeUpdater: async () => t.updaterAnswers,
    timings: TIMINGS,
  }
  const state = () => {
    const s = store.read()
    if (!s) throw new Error('no state')
    return s
  }
  return {
    ...w,
    ctx,
    store,
    state,
    logs,
    t,
    run: (mode: 'apply' | 'resume' = 'apply') => runWorker(ctx, UPDATE_ID, mode),
  }
}

/** The instance is as before the update: the old container holds the name and runs, `latest` is the old image. */
function expectRestored(s: Awaited<ReturnType<typeof setup>>) {
  const holder = s.engine.byName(APP)
  expect(holder?.Id).toBe(s.app.Id)
  expect(holder?.State?.Running).toBe(true)
  expect(s.engine.byName(PREV)).toBeUndefined()
  expect(s.engine.tags.get(`${REPO}:latest`)).toBe(s.oldImage.Id)
  // only the two fixture containers exist: nothing of the attempt is left
  expect([...s.engine.containers.keys()].sort()).toEqual([s.app.Id, s.updater.Id].sort())
}

describe('worker: the swap', () => {
  it('tags, stops, renames, creates, starts, then deletes the old container, in that order', async () => {
    const s = await setup()
    await s.run()
    const created = s.engine.byName(APP)
    expect(created?.Id).not.toBe(s.app.Id)
    expect(s.engine.calls).toEqual([
      `POST /images/${s.newImage.Id}/tag?repo=${REPO}&tag=latest`,
      `POST /containers/${s.app.Id}/stop?t=40`,
      `POST /containers/${s.app.Id}/rename?name=${PREV}`,
      `POST /containers/create?name=${APP}`,
      `POST /containers/${created?.Id}/start`,
      `DELETE /containers/${s.app.Id}?force=true`,
    ])
    expect(s.state()).toMatchObject({ phase: 'succeeded', new_container_id: created?.Id })
    expect(s.state().finished_at).toBeDefined()
    expect(s.state().error_code).toBeUndefined()
    expect(s.state().warnings).toBeUndefined()
  })

  it('creates a container that runs the new image under the compose identity of the old one', async () => {
    const s = await setup()
    await s.run()
    const c = s.engine.byName(APP)
    expect(c?.Image).toBe(s.newImage.Id)
    expect(c?.Config.Image).toBe(`${REPO}:latest`)
    expect(c?.Config.Labels?.[COMPOSE_IMAGE]).toBe(s.newImage.Id)
    expect(c?.Config.Labels?.['com.docker.compose.config-hash']).toBe(
      s.app.Config.Labels?.['com.docker.compose.config-hash'],
    )
    // the new image's defaults, not the old one's
    expect(c?.Config.Env).toContain('NODE_VERSION=99.0.0')
    expect(c?.Config.Env?.filter((e) => e.startsWith('NODE_VERSION='))).toHaveLength(1)
    expect(c?.Config.Labels?.['org.opencontainers.image.version']).toBe('0.9.0')
    expect(c?.HostConfig).toEqual(s.app.HostConfig)
    expect(Object.keys(c?.NetworkSettings?.Networks ?? {})).toEqual(['spoor_default', 'spoor_updater'])
    expect(s.engine.tags.get(`${REPO}:latest`)).toBe(s.newImage.Id)
  })

  it('uses the stop timeout of the container, 40 seconds when it has none', async () => {
    const s = await setup()
    s.app.Config.StopTimeout = 7
    await s.run()
    expect(s.engine.calls).toContain(`POST /containers/${s.app.Id}/stop?t=7`)
    const d = await setup()
    d.app.Config.StopTimeout = null
    await d.run()
    expect(d.engine.calls).toContain(`POST /containers/${d.app.Id}/stop?t=40`)
  })

  it('writes the phase before each step', async () => {
    const s = await setup()
    const seen: string[] = []
    const write = s.store.write.bind(s.store)
    s.store.write = (st) => {
      seen.push(`${st.phase}@${s.engine.calls.length}`)
      return write(st)
    }
    await s.run()
    // stopping before the first changing call, starting before the create (call 4), waiting after the start
    expect(seen[0]).toBe('stopping@0')
    expect(seen).toContain('starting@3')
    expect(seen).toContain('waiting@5')
    expect(seen.at(-1)).toBe('succeeded@6')
  })

  it('does nothing for a run that is not waiting for a worker, or for another run', async () => {
    const s = await setup('pulled')
    await s.run()
    expect(s.engine.calls).toEqual([])
    expect(s.state().phase).toBe('pulled')
    await runWorker(s.ctx, '00000000-0000-4000-8000-000000000000', 'apply')
    expect(s.engine.calls).toEqual([])
  })

  it('refuses a target that was replaced since the pull', async () => {
    const s = await setup()
    s.app.Name = '/something-else'
    await s.run()
    // looked, did not touch
    expect(s.engine.calls).toEqual([])
    expect(s.state()).toMatchObject({ phase: 'failed', error_code: 'target_changed' })
    expect(s.app.State?.Running).toBe(true)
    expect(s.app.Name).toBe('/something-else')
  })
})

describe('worker: rollback at each step of the swap', () => {
  const steps: [string, RegExp, number][] = [
    ['tag', /POST \/images\/.+\/tag/, 0],
    ['stop', /POST \/containers\/.+\/stop/, 1],
    ['rename', /POST \/containers\/.+\/rename/, 2],
    ['create', /POST \/containers\/create/, 3],
  ]
  for (const [step, match] of steps) {
    it(`${step} fails: the old container runs again under its name, nothing is left`, async () => {
      const s = await setup()
      s.engine.fail(match, 500)
      await s.run()
      expectRestored(s)
      expect(s.state()).toMatchObject({ phase: 'rolled_back', error_code: 'swap_failed' })
      expect(s.state().message).toMatch(/previous version was started again/)
    })
  }

  it('start fails: the new container is removed and the old one started', async () => {
    const s = await setup()
    // the first start is the new container's (the old one is started by the rollback)
    s.engine.fail(/POST \/containers\/.+\/start/, 500, 1)
    await s.run()
    expectRestored(s)
    expect(s.state()).toMatchObject({ phase: 'rolled_back', error_code: 'swap_failed' })
    expect(s.engine.calls.filter((c) => c.startsWith('DELETE'))).toHaveLength(1)
  })

  it('a rejected create never leaves the instance down, and its error text goes nowhere', async () => {
    const s = await setup()
    // the fake answers like the Engine: a 400 that quotes the request, environment included
    s.engine.fail(/POST \/containers\/create/, 400)
    await s.run()
    expectRestored(s)
    expect(JSON.stringify(s.engine.created[0])).toContain('fixture-admin-password')
    expect(s.logs.join('\n')).toContain('create container: Docker Engine HTTP 400')
  })

  it('the image tag resolving to something else is caught before the start', async () => {
    const s = await setup()
    // someone moves `latest` between our tag and our create
    const tag = s.engine.tags.set.bind(s.engine.tags)
    s.engine.tags.set = (k, v) => tag(k, k.endsWith(':latest') && v === s.newImage.Id ? s.oldImage.Id : v)
    await s.run()
    expect(s.state()).toMatchObject({ phase: 'rolled_back', error_code: 'swap_failed' })
    expect(s.engine.calls.filter((c) => /\/start$/.test(c))).toEqual([`POST /containers/${s.app.Id}/start`])
    expect(s.engine.byName(APP)?.Id).toBe(s.app.Id)
  })

  it('stuck when the rollback itself fails, and says so', async () => {
    const s = await setup()
    s.engine.fail(/POST \/containers\/create/, 500)
    s.engine.fail(/POST \/containers\/.+\/start/, 500, 5)
    await s.run()
    expect(s.state()).toMatchObject({ phase: 'stuck', error_code: 'rollback_failed' })
    expect(s.state().message).toMatch(/could not be started again/)
  })

  it('a tag that cannot be moved back is a warning: the old container still runs', async () => {
    const s = await setup()
    s.engine.fail(/POST \/containers\/create/, 500)
    // the first tag call (to the new image) passes, the one of the rollback fails
    s.engine.fail(/POST \/images\/.+\/tag/, 500, 1, 1)
    await s.run()
    expect(s.state()).toMatchObject({ phase: 'rolled_back', warnings: ['tag_not_restored'] })
    expect(s.engine.byName(APP)?.State?.Running).toBe(true)
  })
})

describe('worker: the health wait', () => {
  it('succeeds only when the container is healthy AND /healthz reports the target version', async () => {
    const s = await setup()
    s.engine.onStart = (c) => {
      if (c.State) c.State.Health = { Status: 'starting' }
    }
    let ticks = 0
    s.t.healthz = () =>
      ticks >= 3 ? { status: 'ok', version: '0.9.0' } : { status: 'starting', version: '0.9.0' }
    s.t.tick = (c) => {
      ticks++
      // Docker's own healthcheck turns green two polls after /healthz does
      if (ticks === 5 && c?.State) c.State.Health = { Status: 'healthy' }
    }
    await s.run()
    expect(s.state().phase).toBe('succeeded')
    expect(ticks).toBe(5)
    expect(s.t.now - START).toBe(5 * TIMINGS.pollMs)
  })

  it('accepts a container without a healthcheck on the word of /healthz', async () => {
    const s = await setup()
    s.engine.onStart = () => {}
    await s.run()
    expect(s.state().phase).toBe('succeeded')
  })

  it('fails fast on a crash loop (two restarts) and rolls back', async () => {
    const s = await setup()
    s.t.healthz = () => null
    s.t.tick = (c) => {
      if (c && c.Id !== s.app.Id) c.RestartCount = (c.RestartCount ?? 0) + 1
    }
    await s.run()
    expectRestored(s)
    expect(s.state()).toMatchObject({ phase: 'rolled_back', error_code: 'crash_loop' })
    // not the 10-minute deadline: two polls
    expect(s.t.now - START).toBe(2 * TIMINGS.pollMs)
  })

  it('one restart is not a crash loop', async () => {
    const s = await setup()
    let ticks = 0
    s.t.healthz = () => (ticks >= 2 ? { status: 'ok', version: '0.9.0' } : null)
    s.t.tick = (c) => {
      ticks++
      if (c) c.RestartCount = 1
    }
    await s.run()
    expect(s.state().phase).toBe('succeeded')
  })

  for (const status of ['exited', 'dead']) {
    it(`fails fast when the container is ${status}`, async () => {
      const s = await setup()
      s.engine.onStart = (c) => {
        if (c.Id !== s.app.Id) Object.assign(c.State ?? {}, { Status: status, Running: false })
      }
      await s.run()
      expectRestored(s)
      expect(s.state()).toMatchObject({ phase: 'rolled_back', error_code: 'exited' })
      expect(s.t.now).toBe(START)
    })
  }

  it('rolls back when the new container answers with another version', async () => {
    const s = await setup()
    s.t.healthz = () => ({ status: 'ok', version: '0.7.1' })
    await s.run()
    expectRestored(s)
    expect(s.state()).toMatchObject({ phase: 'rolled_back', error_code: 'wrong_version' })
  })

  it('rolls back when the new container disappears', async () => {
    const s = await setup()
    s.t.healthz = () => null
    s.t.tick = (c) => {
      if (c && c.Id !== s.app.Id) s.engine.containers.delete(c.Id)
    }
    await s.run()
    expectRestored(s)
    expect(s.state()).toMatchObject({ phase: 'rolled_back', error_code: 'container_gone' })
  })

  it('gives up after 10 minutes when the server never answers, with deadline_at in the state', async () => {
    const s = await setup()
    s.t.healthz = () => null
    let deadline = ''
    s.t.tick = () => {
      deadline ||= s.state().deadline_at ?? ''
    }
    await s.run()
    expect(deadline).toBe(new Date(START + TIMINGS.waitMs).toISOString())
    expect(s.t.now - START).toBe(TIMINGS.waitMs)
    expectRestored(s)
    expect(s.state()).toMatchObject({ phase: 'rolled_back', error_code: 'health_timeout' })
  })

  it('an unhealthy Docker status alone is not a failure before the deadline', async () => {
    const s = await setup()
    let ticks = 0
    s.engine.onStart = (c) => {
      if (c.State) c.State.Health = { Status: 'unhealthy' }
    }
    s.t.healthz = () =>
      ticks > 200 ? { status: 'ok', version: '0.9.0' } : { status: 'starting', version: '0.9.0' }
    s.t.tick = (c) => {
      if (++ticks === 210 && c?.State) c.State.Health = { Status: 'healthy' }
    }
    await s.run()
    expect(s.state().phase).toBe('succeeded')
  })

  it('extends the deadline while /healthz says starting (a long migration), up to an hour', async () => {
    const s = await setup()
    s.t.healthz = () => ({ status: 'starting', version: '0.9.0' })
    const deadlines = new Set<string>()
    s.t.tick = () => deadlines.add(s.state().deadline_at ?? '')
    await s.run()
    const all = [...deadlines].map((d) => Date.parse(d) - START)
    // first the 10 minutes, then moved in 5-minute steps, never past the hour
    expect(all[0]).toBe(TIMINGS.waitMs)
    expect(all).toEqual([...all].sort((a, b) => a - b))
    expect(all.at(-1)).toBe(TIMINGS.waitMaxMs)
    expect(all.length).toBeGreaterThan(5)
    // the state always showed a deadline still ahead: the server never saw it pass during the migration
    expect(s.t.now - START).toBe(TIMINGS.waitMaxMs)
    expect(s.state()).toMatchObject({ phase: 'rolled_back', error_code: 'health_timeout' })
    expectRestored(s)
  })

  it('a migration that finishes at minute 25 succeeds', async () => {
    const s = await setup()
    s.t.healthz = () =>
      s.t.now - START >= 25 * 60_000
        ? { status: 'ok', version: '0.9.0' }
        : { status: 'starting', version: '0.9.0' }
    await s.run()
    expect(s.state().phase).toBe('succeeded')
    expect(s.t.now - START).toBe(25 * 60_000)
  })

  it('does not extend for a container that restarted, or one that does not answer', async () => {
    const s = await setup()
    s.t.healthz = () => ({ status: 'starting', version: '0.9.0' })
    s.t.tick = (c) => {
      if (c && c.Id !== s.app.Id) c.RestartCount = 1
    }
    await s.run()
    expect(s.t.now - START).toBe(TIMINGS.waitMs)
    expect(s.state()).toMatchObject({ phase: 'rolled_back', error_code: 'health_timeout' })
  })
})

describe('worker: resume', () => {
  /** The state a dead worker left: old container stopped and renamed. */
  const renamed = (s: Awaited<ReturnType<typeof setup>>) => {
    s.engine.tags.set(`${REPO}:latest`, s.newImage.Id)
    Object.assign(s.app.State ?? {}, { Status: 'exited', Running: false })
    s.app.Name = `/${PREV}`
  }
  const createNew = async (s: Awaited<ReturnType<typeof setup>>) => {
    const id = await s.ctx.docker.create(
      APP,
      buildCreateBody(s.app, s.oldImage, `${REPO}:latest`, s.newImage.Id),
    )
    s.engine.calls.length = 0
    return id
  }

  it('stopping, nothing touched yet: failed, the container keeps running', async () => {
    const s = await setup('stopping')
    await s.run('resume')
    expectRestored(s)
    expect(s.state()).toMatchObject({ phase: 'failed', error_code: 'interrupted' })
    expect(s.engine.calls.filter((c) => !/\/tag\?/.test(c))).toEqual([])
  })

  it('stopping, stopped but not renamed: started again, failed, the tag moved back', async () => {
    const s = await setup('stopping')
    s.engine.tags.set(`${REPO}:latest`, s.newImage.Id)
    Object.assign(s.app.State ?? {}, { Status: 'exited', Running: false })
    await s.run('resume')
    expectRestored(s)
    expect(s.state()).toMatchObject({ phase: 'failed', error_code: 'interrupted' })
  })

  it('stopping, renamed, no new container: rolled back', async () => {
    const s = await setup('stopping')
    renamed(s)
    await s.run('resume')
    expectRestored(s)
    expect(s.state()).toMatchObject({ phase: 'rolled_back', error_code: 'interrupted' })
  })

  it('starting, new container created but never started: removed, rolled back', async () => {
    const s = await setup('starting')
    renamed(s)
    const id = await createNew(s)
    await s.run('resume')
    expectRestored(s)
    expect(s.engine.calls).toContain(`DELETE /containers/${id}?force=true`)
    expect(s.state()).toMatchObject({ phase: 'rolled_back', error_code: 'interrupted' })
  })

  it('starting, new container started: the health wait goes on, no rollback', async () => {
    const s = await setup('starting')
    renamed(s)
    const id = await createNew(s)
    await s.ctx.docker.start(id)
    s.engine.calls.length = 0
    await s.run('resume')
    expect(s.state()).toMatchObject({ phase: 'succeeded', new_container_id: id })
    expect(s.engine.byName(APP)?.Id).toBe(id)
    expect(s.engine.calls).toEqual([`DELETE /containers/${s.app.Id}?force=true`])
  })

  it('starting, new container started but broken: rolled back after the wait says so', async () => {
    const s = await setup('starting')
    renamed(s)
    const id = await createNew(s)
    await s.ctx.docker.start(id)
    const c = s.engine.find(id)
    if (c) c.RestartCount = 3
    await s.run('resume')
    expectRestored(s)
    expect(s.state()).toMatchObject({ phase: 'rolled_back', error_code: 'crash_loop' })
  })

  it('waiting: resumes with the remaining deadline, not a new one', async () => {
    const waitStart = new Date(START - 8 * 60_000).toISOString()
    const deadline = new Date(START + 2 * 60_000).toISOString()
    const s = await setup('waiting', { wait_started_at: waitStart, deadline_at: deadline })
    renamed(s)
    const id = await createNew(s)
    await s.ctx.docker.start(id)
    s.store.update((x) => ({ ...x, new_container_id: id }))
    s.t.healthz = () => null
    await s.run('resume')
    // two minutes were left
    expect(s.t.now - START).toBe(2 * 60_000)
    expect(s.state().deadline_at).toBe(deadline)
    expect(s.state()).toMatchObject({ phase: 'rolled_back', error_code: 'health_timeout' })
    expectRestored(s)
  })

  it('waiting, healthy in the meantime: succeeded, the old container deleted', async () => {
    const s = await setup('waiting', {
      wait_started_at: new Date(START - 60_000).toISOString(),
      deadline_at: new Date(START + 9 * 60_000).toISOString(),
    })
    renamed(s)
    const id = await createNew(s)
    await s.ctx.docker.start(id)
    s.store.update((x) => ({ ...x, new_container_id: id }))
    await s.run('resume')
    expect(s.state().phase).toBe('succeeded')
    expect(s.engine.byName(PREV)).toBeUndefined()
    expect(s.engine.byName(APP)?.Id).toBe(id)
  })

  it('succeeded with a leftover _spoor_prev: deletes it and nothing else', async () => {
    const s = await setup('succeeded', { finished_at: new Date(START).toISOString() })
    renamed(s)
    const id = await createNew(s)
    await s.ctx.docker.start(id)
    s.engine.calls.length = 0
    const before = readFileSync(s.store.path, 'utf8')
    await s.run('resume')
    expect(s.engine.calls).toEqual([`DELETE /containers/${s.app.Id}?force=true`])
    expect(s.engine.byName(APP)?.Id).toBe(id)
    expect(readFileSync(s.store.path, 'utf8')).toBe(before)
  })

  it('never deletes a _spoor_prev that is not the old container of this run', async () => {
    const s = await setup('succeeded', { container_id: 'e'.repeat(64) })
    renamed(s)
    await s.run('resume')
    expect(s.engine.calls).toEqual([])
    expect(s.engine.byName(PREV)?.Id).toBe(s.app.Id)
  })

  for (const phase of ['pulling', 'pulled', 'launching', 'rolled_back', 'failed', 'stuck'] as const) {
    it(`${phase}: a resume worker changes nothing (the updater closes such a run itself)`, async () => {
      const s = await setup(phase)
      await s.run('resume')
      expect(s.engine.calls).toEqual([])
      expect(s.state().phase).toBe(phase)
    })
  }

  it('never removes a container that does not belong to the service', async () => {
    const s = await setup('starting')
    renamed(s)
    // something else took the service's name
    const stranger = s.engine.addContainer({
      ...s.updater,
      Id: '9'.repeat(64),
      Name: `/${APP}`,
      Config: { ...s.updater.Config, Labels: { 'com.docker.compose.project': 'other' } },
    })
    await s.run('resume')
    expect(s.engine.containers.has(stranger.Id)).toBe(true)
    expect(s.state()).toMatchObject({ phase: 'stuck', error_code: 'rollback_failed' })
  })
})

describe('worker: refreshing the updater after a success', () => {
  it('recreates the updater from the new image and deletes the old one', async () => {
    const s = await setup()
    s.ctx.updaterId = s.updater.Id
    await s.run()
    const u = s.engine.byName('spoor-updater-1')
    expect(u?.Id).not.toBe(s.updater.Id)
    expect(u?.Image).toBe(s.newImage.Id)
    expect(u?.Config.Labels?.[COMPOSE_IMAGE]).toBe(s.newImage.Id)
    expect(u?.Config.Cmd).toEqual(['node', 'dist/updater.js'])
    expect(u?.State?.Running).toBe(true)
    expect(s.engine.containers.has(s.updater.Id)).toBe(false)
    expect(s.engine.byName('spoor-updater-1_spoor_prev')).toBeUndefined()
    expect(s.state()).toMatchObject({ phase: 'succeeded' })
    expect(s.state().warnings).toBeUndefined()
  })

  it('never stops the old updater before the new one runs: renamed while running, stopped last', async () => {
    const s = await setup()
    s.ctx.updaterId = s.updater.Id
    let looks = 0
    s.engine.onCall = () => {
      looks++
      const running = [...s.engine.containers.values()].filter(
        (c) => c.Config.Labels?.['com.docker.compose.service'] === 'updater' && c.State?.Running,
      )
      // at every step of the whole update at least one updater is running
      expect(running.length).toBeGreaterThanOrEqual(1)
    }
    await s.run()
    const calls = s.engine.calls
    const at = (c: string) => calls.indexOf(c)
    const created = s.engine.byName('spoor-updater-1')?.Id ?? ''
    expect(at(`POST /containers/${s.updater.Id}/rename?name=spoor-updater-1_spoor_prev`)).toBeGreaterThan(-1)
    expect(at(`POST /containers/${created}/start`)).toBeGreaterThan(
      at(`POST /containers/${s.updater.Id}/rename?name=spoor-updater-1_spoor_prev`),
    )
    expect(at(`POST /containers/${s.updater.Id}/stop?t=40`)).toBeGreaterThan(
      at(`POST /containers/${created}/start`),
    )
    expect(calls.filter((c) => c.includes(`${s.updater.Id}/stop`))).toHaveLength(1)
    expect(looks).toBeGreaterThan(5)
  })

  it('the old app container is deleted, and `succeeded` written, only after the updater was dealt with', async () => {
    const s = await setup()
    s.ctx.updaterId = s.updater.Id
    const phases: string[] = []
    s.engine.onCall = (call) => phases.push(`${s.state().phase} ${call}`)
    await s.run()
    // every call of the refresh, and the removal of the old app container, happen while the run is `waiting`
    const afterStart = phases.slice(phases.findIndex((p) => p.startsWith('waiting')))
    expect(afterStart.length).toBeGreaterThan(4)
    expect(afterStart.every((p) => p.startsWith('waiting '))).toBe(true)
    expect(afterStart.at(-1)).toBe(`waiting DELETE /containers/${s.app.Id}`)
    expect(s.state().phase).toBe('succeeded')
  })

  for (const [what, match] of [
    ['create', /POST \/containers\/create/],
    ['rename', /POST \/containers\/.+\/rename/],
  ] as const) {
    it(`${what} of the new updater fails: the old one is put back, warning, still succeeded`, async () => {
      const s = await setup()
      s.ctx.updaterId = s.updater.Id
      // the app's own call passes; the updater's fails
      s.engine.fail(match, 500, 1, 1)
      await s.run()
      const u = s.engine.byName('spoor-updater-1')
      expect(u?.Id).toBe(s.updater.Id)
      expect(u?.State?.Running).toBe(true)
      expect(s.engine.byName('spoor-updater-1_spoor_prev')).toBeUndefined()
      expect(s.state()).toMatchObject({ phase: 'succeeded', warnings: ['updater_not_refreshed'] })
      // the app keeps the new version and the tag
      expect(s.engine.byName(APP)?.Image).toBe(s.newImage.Id)
      expect(s.engine.tags.get(`${REPO}:latest`)).toBe(s.newImage.Id)
    })
  }

  it('a new updater that does not answer is replaced by the old one again', async () => {
    const s = await setup()
    s.ctx.updaterId = s.updater.Id
    s.t.updaterAnswers = false
    // the warning is part of the outcome: the run is never `succeeded` without it
    const early: unknown[] = []
    s.t.tick = () => {
      if (s.state().phase === 'succeeded') early.push(s.state().warnings)
    }
    await s.run()
    expect(s.engine.byName('spoor-updater-1')?.Id).toBe(s.updater.Id)
    expect(s.engine.byName('spoor-updater-1')?.State?.Running).toBe(true)
    expect(s.engine.byName('spoor-updater-1_spoor_prev')).toBeUndefined()
    expect(s.state()).toMatchObject({ phase: 'succeeded', warnings: ['updater_not_refreshed'] })
    expect(early).toEqual([])
    // it was never stopped: it ran the whole time
    expect(s.engine.calls.some((c) => c.includes(`${s.updater.Id}/stop`))).toBe(false)
    // only the two service containers are left
    expect([...s.engine.containers.values()].map((c) => c.Name).sort()).toEqual([
      '/spoor-app-1',
      '/spoor-updater-1',
    ])
  })

  it('both warnings of one run arrive together with `succeeded`', async () => {
    const s = await setup()
    s.ctx.updaterId = s.updater.Id
    s.t.updaterAnswers = false
    s.engine.fail(new RegExp(`DELETE /containers/${s.app.Id}`), 500)
    await s.run()
    expect(s.state()).toMatchObject({
      phase: 'succeeded',
      warnings: ['updater_not_refreshed', 'previous_not_removed'],
    })
    expect(s.engine.byName(PREV)?.Id).toBe(s.app.Id)
  })

  it('a worker that died during the refresh: the resumed one finishes it and reports success', async () => {
    const s = await setup()
    s.ctx.updaterId = s.updater.Id
    // the first worker dies right after it renamed the old updater aside: it never gets any further
    const rename = s.ctx.docker.rename.bind(s.ctx.docker)
    let died: () => void = () => {}
    const dead = new Promise<void>((r) => (died = r))
    s.ctx.docker.rename = async (id, name) => {
      await rename(id, name)
      if (id !== s.updater.Id) return
      died()
      await new Promise(() => {})
    }
    void s.run()
    await dead
    s.ctx.docker.rename = rename
    // the run is still open, the old updater still runs (under its other name): somebody is there to resume
    expect(s.state().phase).toBe('waiting')
    expect(s.updater.State?.Running).toBe(true)
    expect(s.updater.Name).toBe('/spoor-updater-1_spoor_prev')
    await s.run('resume')
    expect(s.state().phase).toBe('succeeded')
    expect(s.engine.byName(APP)?.Image).toBe(s.newImage.Id)
    expect(s.engine.byName(PREV)).toBeUndefined()
    const updaters = [...s.engine.containers.values()].filter(
      (c) => c.Config.Labels?.['com.docker.compose.service'] === 'updater',
    )
    expect(updaters).toHaveLength(1)
    expect(updaters[0]?.State?.Running).toBe(true)
    expect(updaters[0]?.Name).toBe('/spoor-updater-1')
  })

  it('leaves an updater alone that runs another image reference, or is not in the project', async () => {
    const s = await setup()
    s.ctx.updaterId = s.updater.Id
    s.updater.Config.Image = `${REPO}:0.7.1`
    await s.run()
    expect(s.engine.byName('spoor-updater-1')?.Id).toBe(s.updater.Id)
    expect(s.state().warnings).toBeUndefined()

    const o = await setup()
    o.ctx.updaterId = o.updater.Id
    ;(o.updater.Config.Labels ?? {})['com.docker.compose.project'] = 'other'
    await o.run()
    expect(o.engine.byName('spoor-updater-1')?.Id).toBe(o.updater.Id)
  })

  it('does not refresh after a rollback', async () => {
    const s = await setup()
    s.ctx.updaterId = s.updater.Id
    s.t.healthz = () => ({ status: 'ok', version: '0.7.1' })
    await s.run()
    expect(s.state().phase).toBe('rolled_back')
    expect(s.engine.byName('spoor-updater-1')?.Id).toBe(s.updater.Id)
    expect(s.engine.calls.some((c) => c.includes(s.updater.Id))).toBe(false)
  })
})

describe('worker: the log of a release that did not start', () => {
  it('copies the last lines of the new container before the rollback removes it', async () => {
    const s = await setup()
    const raw: string[] = []
    s.ctx.logRaw = (l) => raw.push(l)
    s.t.healthz = () => null
    const start = s.engine.onStart
    s.engine.onStart = (c) => {
      start(c)
      if (c.Id !== s.app.Id) {
        s.engine.logs.set(c.Id, 'migrating\nError: relation "x" does not exist\n')
        Object.assign(c.State ?? {}, { Status: 'exited', Running: false })
      }
    }
    await s.run()
    expect(s.state().phase).toBe('rolled_back')
    expect(raw).toEqual(['  | migrating', '  | Error: relation "x" does not exist'])
    // the copy is the container's own output only; our log line says how many lines, not what they are
    expect(s.logs.join('\n')).not.toContain('relation')
    expectRestored(s)
  })

  it('copies nothing when the new container never started, and never reads the old container', async () => {
    const s = await setup()
    const raw: string[] = []
    s.ctx.logRaw = (l) => raw.push(l)
    s.engine.logs.set(s.app.Id, 'old container output')
    s.engine.fail(/POST \/containers\/.+\/start/, 500)
    await s.run()
    expect(s.state().phase).toBe('rolled_back')
    expect(raw).toEqual([])
  })
})

describe('worker: a phase written by a newer version', () => {
  it('resume treats a phase it does not know as the middle of the swap: looks, then acts', async () => {
    const s = await setup('launching')
    // renamed away, no new container: exactly what a rollback is for
    Object.assign(s.app.State ?? {}, { Status: 'exited', Running: false })
    s.app.Name = `/${PREV}`
    s.store.update((x) => ({ ...x, phase: 'verifying' }))
    await s.run('resume')
    expect(s.state()).toMatchObject({ phase: 'rolled_back', error_code: 'interrupted' })
    expectRestored(s)
  })

  it('resume with an unknown phase and a started new container goes on waiting instead of rolling back', async () => {
    const s = await setup('launching')
    Object.assign(s.app.State ?? {}, { Status: 'exited', Running: false })
    s.app.Name = `/${PREV}`
    const next = s.engine.addContainer({
      ...s.app,
      Id: 'b'.repeat(64),
      Name: `/${APP}`,
      Image: s.newImage.Id,
      State: {
        Status: 'running',
        Running: true,
        StartedAt: '2026-12-01T10:00:05Z',
        Health: { Status: 'healthy' },
      },
    })
    s.store.update((x) => ({ ...x, phase: 'verifying' }))
    await s.run('resume')
    expect(s.state().phase).toBe('succeeded')
    expect(s.engine.byName(APP)?.Id).toBe(next.Id)
  })
})

describe('the fake Engine keeps the secrets test honest', () => {
  it('the create body does carry the environment the state and log must not', async () => {
    const s = await setup()
    await s.run()
    const body = JSON.stringify(s.engine.created[0])
    for (const secret of SECRET_VALUES) expect(body).toContain(secret)
    expect(s.logs.length).toBeGreaterThan(1)
  })
})
