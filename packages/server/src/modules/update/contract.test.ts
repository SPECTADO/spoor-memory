// The server's client against the real updater (src/updater/server.ts on its fake Engine): the two sides are
// written apart, so this is where a field, a code or a status that one of them renames shows up.
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { UpdaterError, type UpdaterRun } from '../../ports.js'
import { Docker } from '../../updater/engine.js'
import { REPO, world } from '../../updater/fake-engine.js'
import { Updater, WORKER_LABEL } from '../../updater/server.js'
import { PROTOCOL, StateStore } from '../../updater/state.js'
import { runWorker, TIMINGS } from '../../updater/worker.js'
import { createUpdaterClient, UPDATER_PROTOCOL } from './client.js'

const SECRET = 'contract-secret-contract-secret-0123456789'
const ID = '6f1c1d0e-6a53-4a0e-9d0f-3f6f6f0f8a11'

let cleanup: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn()
  cleanup = []
})

/** The updater's HTTP server on a loopback port; a started worker container runs worker.ts in-process. */
async function realUpdater() {
  const w = await world()
  const dir = mkdtempSync(join(tmpdir(), 'spoor-upd-contract-'))
  const store = new StateStore(dir)
  const docker = new Docker(w.engine.socketPath)
  const log = () => {}
  w.engine.onStart = (c) => {
    if (c.Config.Labels?.[WORKER_LABEL] === undefined) {
      if (c.State && c.Config.Healthcheck?.Test?.[0] !== 'NONE') c.State.Health = { Status: 'healthy' }
      return
    }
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
    ).finally(() => Object.assign(c.State ?? {}, { Status: 'exited', Running: false }))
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
  })
  const http = createServer(updater.handle)
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
  cleanup.push(async () => {
    updater.stop()
    http.closeAllConnections()
    await new Promise((r) => http.close(r))
    await w.engine.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
  return { ...w, url, port: createUpdaterClient({ url, secret: SECRET }) }
}

async function until(read: () => Promise<UpdaterRun | null>, phases: string[]): Promise<UpdaterRun> {
  for (let i = 0; i < 1000; i++) {
    const run = await read()
    if (run && phases.includes(run.phase)) return run
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error(`timed out waiting for ${phases.join(' | ')}`)
}

describe('updater client against the real updater', () => {
  it('speaks the updater’s protocol', () => {
    expect(UPDATER_PROTOCOL).toBe(PROTOCOL)
  })

  it('status, preflight, pull and apply: every answer of a whole update validates', async () => {
    const u = await realUpdater()
    expect(await u.port.status()).toEqual({ updater_version: '0.7.1', run: null })
    expect(await u.port.preflight('0.9.0')).toEqual({ ok: true })
    expect(await u.port.preflight('0.7.1')).toEqual({ ok: false, reason: 'not_newer' })

    const pulling = await u.port.pull('0.9.0', ID)
    expect(pulling).toMatchObject({ update_id: ID, to: '0.9.0' })
    const run = async () => (await u.port.status()).run
    expect(await until(run, ['pulled', 'failed'])).toMatchObject({ update_id: ID, phase: 'pulled' })

    expect((await u.port.apply(ID)).update_id).toBe(ID)
    const done = await until(run, ['succeeded', 'rolled_back', 'failed', 'stuck'])
    expect(done).toMatchObject({ update_id: ID, from: '0.7.1', to: '0.9.0', phase: 'succeeded' })
    expect(Date.parse(done.started_at)).not.toBeNaN()
    expect(Date.parse(done.finished_at ?? '')).not.toBeNaN()
  })

  it('names the updater’s refusals and errors as the service expects them', async () => {
    const u = await realUpdater()
    const failure = async (p: Promise<unknown>) => {
      const err = await p.then(
        () => null,
        (e: unknown) => e,
      )
      expect(err).toBeInstanceOf(UpdaterError)
      return [(err as UpdaterError).kind, (err as UpdaterError).reason]
    }
    // pull re-runs the preflight: the reason comes back as a refusal
    expect(await failure(u.port.pull('0.7.1', ID))).toEqual(['refused', 'not_newer'])
    expect(await failure(u.port.apply(ID))).toEqual(['failed', 'unknown_update'])
    const wrong = createUpdaterClient({ url: u.url, secret: `${SECRET}x` })
    expect(await failure(wrong.status())).toEqual(['failed', 'unauthorized'])
    expect(await failure(wrong.preflight('0.9.0'))).toEqual(['failed', 'unauthorized'])
  })
})
