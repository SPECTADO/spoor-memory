/**
 * The long-lived updater: the HTTP API the server calls over the internal network, the pull, and the launch and
 * supervision of the worker. It never replaces a container itself (worker.ts does, from the new image).
 *
 * | Route | Behaviour |
 * |---|---|
 * | `GET /v1/status` | `{protocol, updater_version, run}` |
 * | `POST /v1/preflight` `{version}` | every check, no side effects: `{ok:true}` or `{ok:false, reason}` |
 * | `POST /v1/pull` `{version, update_id}` | 202; supersedes a run in `pulling` or `pulled`, 409 `busy` later |
 * | `POST /v1/apply` `{update_id}` | 202; needs that run in `pulled` |
 *
 * Every route needs `Authorization: Bearer <SPOOR_UPDATER_SECRET>`. The only inputs are a version (`x.y.z`) and
 * a UUID. What it can do with the socket is fixed: pull `<repo>:<x.y.z>` of the configured repository, and start
 * a worker that replaces the one container of the configured service in its own compose project.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { fromRepo, isTargetVersion, type Preflight, preflight, type Target, versionOf } from './checks.js'
import { type ContainerInspect, type Docker, EngineError } from './engine.js'
import { COMPOSE_IMAGE, COMPOSE_PROJECT, COMPOSE_SERVICE, nameOf, PREV_SUFFIX } from './recreate.js'
import { inSwap, isOpen, PROTOCOL, publicRun, type RunState, type StateStore } from './state.js'
import { type Logger, started } from './worker.js'

export const MAX_BODY = 1024
/** Resume workers that ran and died, per run; then `stuck`. */
export const MAX_RESUMES = 2
/** A resume worker the Engine refuses to create or start this often in a row ends the run as `stuck`. */
export const MAX_LAUNCH_FAILURES = 10
/** How often an open run without a worker, and this updater's own leftovers, are looked at again. */
export const RECOVER_EVERY_MS = 15_000
export const PULL_TIMEOUT_MS = 30 * 60_000
/** Labels of a worker container: the run it works on, and the compose project it belongs to. */
export const WORKER_LABEL = 'spoor.updater.worker'
export const WORKER_PROJECT_LABEL = 'spoor.updater.project'

export interface UpdaterCtx {
  docker: Docker
  store: StateStore
  secret: string
  service: string
  repo: string
  /** `os.hostname()`: the updater's own container ID */
  hostname: string
  version: string
  log: Logger
  now: () => number
  sleep: (ms: number) => Promise<void>
  pollMs: number
  /** default `RECOVER_EVERY_MS` (tests) */
  recoverMs?: number
}

const pullBody = z.object({ version: z.string().max(32), update_id: z.uuid() }).strict()
const applyBody = z.object({ update_id: z.uuid() }).strict()
const preflightBody = z.object({ version: z.string().max(32) }).strict()

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(code)
  }
}

const iso = (ms: number) => new Date(ms).toISOString()
const digest = (s: string) => createHash('sha256').update(s).digest()

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'too_large'))
        req.resume()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      if (size > MAX_BODY) return
      try {
        resolve(size === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(new HttpError(400, 'invalid_json'))
      }
    })
    req.on('error', () => reject(new HttpError(400, 'invalid_body')))
  })
}

export class Updater {
  /** mutating routes run one at a time */
  #queue: Promise<unknown> = Promise.resolve()
  #pull: { id: string; abort: AbortController } | null = null
  #watching = new Set<string>()
  #stopped = false
  /** the first recovery after a start also closes a run this process cannot be pulling for */
  #fresh = true
  #launchFailures = 0
  #timer: ReturnType<typeof setInterval> | null = null
  #ticking = false
  #complained = false

  constructor(private readonly ctx: UpdaterCtx) {}

  // ---- HTTP -------------------------------------------------------------------------------------

  handle = (req: IncomingMessage, res: ServerResponse): void => {
    this.#route(req)
      .then(({ status, body }) => send(res, status, body))
      .catch((err) => {
        if (err instanceof HttpError) return send(res, err.status, { error: err.code, ...err.extra })
        this.ctx.log('error', 'request failed', { kind: err instanceof Error ? err.name : 'unknown' })
        send(res, 500, { error: 'internal' })
      })
  }

  #authorized(req: IncomingMessage): boolean {
    const header = req.headers.authorization ?? ''
    const given = header.startsWith('Bearer ') ? header.slice(7) : ''
    // digests, so the comparison takes the same time whatever the lengths are
    return timingSafeEqual(digest(given), digest(this.ctx.secret)) && given.length > 0
  }

  async #route(req: IncomingMessage): Promise<{ status: number; body: unknown }> {
    if (!this.#authorized(req)) {
      req.resume()
      throw new HttpError(401, 'unauthorized')
    }
    const path = (req.url ?? '').split('?')[0]
    const key = `${req.method} ${path}`
    if (key === 'GET /v1/status') {
      req.resume()
      return { status: 200, body: this.status() }
    }
    if (key !== 'POST /v1/preflight' && key !== 'POST /v1/pull' && key !== 'POST /v1/apply') {
      req.resume()
      throw new HttpError(404, 'not_found')
    }
    const raw = await readBody(req)
    const parse = <T>(schema: z.ZodType<T>): T => {
      const r = schema.safeParse(raw)
      if (!r.success) throw new HttpError(400, 'invalid_body')
      return r.data
    }
    if (key === 'POST /v1/preflight') {
      const { version } = parse(preflightBody)
      if (!isTargetVersion(version)) throw new HttpError(400, 'invalid_version')
      const r = await this.#preflight(version)
      return { status: 200, body: r.ok ? { ok: true } : { ok: false, reason: r.reason } }
    }
    if (key === 'POST /v1/pull') {
      const body = parse(pullBody)
      if (!isTargetVersion(body.version)) throw new HttpError(400, 'invalid_version')
      return this.#serial(() => this.#startPull(body.version, body.update_id))
    }
    const body = parse(applyBody)
    return this.#serial(() => this.#startApply(body.update_id))
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(fn, fn)
    this.#queue = next.catch(() => {})
    return next
  }

  /**
   * A state file that is there but cannot be read (a newer worker's) is never reported as "no run": the server
   * would take that for a run that was replaced and lift its maintenance. What can be read of it is served;
   * when nothing can, the call fails.
   */
  status() {
    const p = this.ctx.store.peek()
    if (p.kind === 'unreadable' && !p.run) throw new HttpError(500, 'state_unreadable')
    const run = p.kind === 'ok' ? publicRun(p.state) : p.kind === 'unreadable' ? p.run : null
    return { protocol: PROTOCOL, updater_version: this.ctx.version, run }
  }

  /** Untag `<repo>:<version>` of a run that will not be applied; the Engine keeps an image a container uses. */
  async #dropImage(state: Pick<RunState, 'to'>): Promise<void> {
    if (!isTargetVersion(state.to)) return
    const removed = await this.ctx.docker.removeImage(`${this.ctx.repo}:${state.to}`).catch(() => false)
    if (removed) this.ctx.log('info', 'removed the image of an update that was not applied', { to: state.to })
  }

  #preflight(version: string): Promise<Preflight> {
    const { docker, hostname, service, repo } = this.ctx
    return preflight({ docker, hostname, service, repo, version })
  }

  // ---- pull -------------------------------------------------------------------------------------

  async #startPull(version: string, updateId: string): Promise<{ status: number; body: unknown }> {
    const ctx = this.ctx
    const store = ctx.store
    const current = store.read()
    if (current && isOpen(current.phase)) {
      // the same request again (a retry of the server): the run it started is the answer
      if (current.update_id === updateId && current.to === version)
        return { status: 202, body: { run: publicRun(current) } }
      if (current.phase !== 'pulling' && current.phase !== 'pulled') throw new HttpError(409, 'busy')
    }
    if (await this.#workerRunning()) throw new HttpError(409, 'busy')
    const pre = await this.#preflight(version)
    if (!pre.ok) throw new HttpError(409, 'refused', { reason: pre.reason })

    this.#pull?.abort.abort()
    this.#fresh = false
    const abort = new AbortController()
    this.#pull = { id: updateId, abort }
    const t = pre.target
    const state = store.write({
      update_id: updateId,
      from: t.from,
      to: version,
      phase: 'pulling',
      started_at: iso(ctx.now()),
      project: t.project,
      service: ctx.service,
      container_id: t.container.Id,
      container_name: nameOf(t.container),
      image_ref: t.imageRef,
      old_image_id: t.container.Image,
      resumes: 0,
    })
    ctx.log('info', 'pulling', { from: t.from, to: version })
    // a run that is replaced leaves no image behind: at most one release that is not running stays on disk
    if (current && isOpen(current.phase) && current.to !== version) await this.#dropImage(current)
    void this.#runPull(state, abort)
    return { status: 202, body: { run: publicRun(state) } }
  }

  /** Background: pull, then check that what arrived is the release that was asked for. */
  async #runPull(state: RunState, abort: AbortController): Promise<void> {
    const { docker, store, repo, log } = this.ctx
    // a superseded pull must not write over the run that replaced it
    const mine = () => this.#pull?.abort === abort && store.read()?.update_id === state.update_id
    const fail = (code: string, message: string) => {
      if (!mine()) return
      store.write({ ...state, phase: 'failed', error_code: code, message, finished_at: iso(this.ctx.now()) })
      log('error', 'pull failed', { error_code: code })
    }
    try {
      await docker.pull(repo, state.to, { signal: abort.signal, timeoutMs: PULL_TIMEOUT_MS })
      if (!mine()) return
      const image = await docker.inspectImage(`${repo}:${state.to}`)
      if (!image || !fromRepo(image, repo) || versionOf(image) !== state.to) {
        fail('image_mismatch', `The image ${repo}:${state.to} is not Spoor ${state.to}.`)
        if (mine()) await this.#dropImage(state)
        return
      }
      if (!mine()) return
      store.write({ ...state, phase: 'pulled', new_image_id: image.Id })
      log('info', 'pulled', { to: state.to })
    } catch (err) {
      if (!(err instanceof EngineError)) log('error', 'pull crashed', { kind: (err as Error)?.name })
      fail('pull_failed', `The image ${repo}:${state.to} could not be pulled.`)
    } finally {
      if (this.#pull?.abort === abort) this.#pull = null
    }
  }

  // ---- apply ------------------------------------------------------------------------------------

  async #startApply(updateId: string): Promise<{ status: number; body: unknown }> {
    const { store, log } = this.ctx
    const state = store.read()
    if (!state || state.update_id !== updateId) throw new HttpError(404, 'unknown_update')
    if (state.phase !== 'pulled' || !state.new_image_id) throw new HttpError(409, 'wrong_phase')

    // the checks again: minutes may have passed since the pull (the server took a backup in between)
    const pre = await this.#preflight(state.to)
    const changed = pre.ok && pre.target.container.Id !== state.container_id
    if (!pre.ok || changed) {
      const reason = pre.ok ? 'not_found' : pre.reason
      store.write({
        ...state,
        phase: 'failed',
        error_code: reason,
        message: 'The update was refused before anything was changed.',
        finished_at: iso(this.ctx.now()),
      })
      await this.#dropImage(state)
      throw new HttpError(409, 'refused', { reason })
    }

    const launching = store.write({ ...state, phase: 'launching' })
    try {
      await this.#launchWorker(launching, pre.target, 'apply')
    } catch (err) {
      log('error', 'worker not started', { kind: err instanceof EngineError ? err.message : 'unknown' })
      // the worker is gone, or never existed. Had it written anything before that, the run is not ours to
      // close as "nothing was changed": it stays open and the recovery below sends a resume worker.
      const now = store.read()
      if (now && now.update_id === updateId && now.phase !== 'launching') {
        this.#kick()
        return { status: 202, body: { run: publicRun(now) } }
      }
      store.write({
        ...launching,
        phase: 'failed',
        error_code: 'worker_failed',
        message: 'The update worker could not be started. Nothing was changed.',
        finished_at: iso(this.ctx.now()),
      })
      await this.#dropImage(launching)
      throw new HttpError(500, 'worker_failed')
    }
    return { status: 202, body: { run: publicRun(launching) } }
  }

  // ---- workers ----------------------------------------------------------------------------------

  #self(): Promise<ContainerInspect | null> {
    return this.ctx.docker.inspectContainer(this.ctx.hostname)
  }

  async #workers(project: string) {
    return this.ctx.docker.listContainers([WORKER_LABEL, `${WORKER_PROJECT_LABEL}=${project}`])
  }

  async #workerRunning(): Promise<boolean> {
    const project = (await this.#self())?.Config.Labels?.[COMPOSE_PROJECT]
    if (!project) return false
    return (await this.#workers(project)).some(
      (w) => w.State !== 'exited' && w.State !== 'dead' && w.State !== 'created',
    )
  }

  /**
   * Create and start a worker from the run's new image: this updater's own mounts (the socket, the state volume)
   * and network, its own hardening, restart policy `no`, no compose labels, no secret.
   */
  async #launchWorker(
    state: RunState,
    target: Pick<Target, 'project'>,
    mode: 'apply' | 'resume',
  ): Promise<void> {
    const { docker, service, repo } = this.ctx
    const self = await this.#self()
    if (!self) throw new EngineError('inspect self', 404)
    const network = Object.keys(self.NetworkSettings?.Networks ?? {})[0]
    const suffix = mode === 'apply' ? '' : `_r${state.resumes}`
    const name = `${nameOf(self)}_worker_${state.update_id.slice(0, 8)}${suffix}`
    // a resume uses the new image too when it is still there, else the image this updater runs
    const image =
      state.new_image_id && (await docker.inspectImage(state.new_image_id)) ? state.new_image_id : self.Image
    const stale = await docker.inspectContainer(name)
    if (stale?.Config.Labels?.[WORKER_LABEL] !== undefined && !stale.State?.Running)
      await docker.remove(stale.Id)
    const id = await docker.create(name, {
      Image: image,
      Cmd: ['node', 'dist/updater.js', 'worker', state.update_id, ...(mode === 'resume' ? ['resume'] : [])],
      User: '0:0',
      Env: [
        `SPOOR_UPDATER_SERVICE=${service}`,
        `SPOOR_UPDATER_IMAGE_REPO=${repo}`,
        `SPOOR_UPDATER_PARENT=${self.Id}`,
      ],
      Labels: { [WORKER_LABEL]: state.update_id, [WORKER_PROJECT_LABEL]: target.project },
      Healthcheck: { Test: ['NONE'] },
      HostConfig: {
        Binds: self.HostConfig.Binds ?? null,
        Mounts: self.HostConfig.Mounts ?? null,
        NetworkMode: network ?? 'none',
        RestartPolicy: { Name: 'no' },
        LogConfig: self.HostConfig.LogConfig,
        Init: true,
        ReadonlyRootfs: true,
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges:true'],
        Memory: 128 * 1024 * 1024,
        PidsLimit: 64,
      },
    })
    try {
      await docker.start(id)
    } catch (err) {
      // an error (no answer in time above all) does not mean the container did not start: look. A worker
      // that runs, ran, or cannot be looked at is kept and watched; only one that never started is removed.
      const c = await docker.inspectContainer(id).catch(() => undefined)
      if (c === null || (c && !started(c))) {
        await docker.remove(id).catch(() => {})
        throw err
      }
      this.ctx.log('warn', 'worker start not confirmed; watching it', { mode })
      void this.#watch(id)
      return
    }
    this.ctx.log('info', 'worker started', { mode })
    void this.#watch(id)
  }

  /** Wait for a worker to exit, copy its last lines into this log, remove it, then see what it left behind. */
  async #watch(id: string): Promise<void> {
    const { docker, sleep, pollMs, log } = this.ctx
    if (this.#watching.has(id) || this.#stopped) return
    this.#watching.add(id)
    try {
      for (;;) {
        if (this.#stopped) return
        const c = await docker.inspectContainer(id).catch(() => undefined)
        if (c === null) break
        if (c && !c.State?.Running) {
          for (const line of (await docker.logs(id)).split('\n'))
            if (line.trim()) process.stdout.write(`${line}\n`)
          await docker.remove(id).catch(() => {})
          break
        }
        await sleep(pollMs)
      }
    } finally {
      this.#watching.delete(id)
    }
    if (this.#watching.size > 0 || this.#stopped) return
    try {
      const left = this.ctx.store.read()
      if (left && (left.phase === 'failed' || left.phase === 'rolled_back')) await this.#dropImage(left)
      await this.#serial(() => this.recover())
      await this.#settleSelf()
    } catch {
      log('error', 'recovery failed; trying again shortly')
    }
  }

  /**
   * No worker is running: close or resume whatever the state file says is open.
   * - `launching`, and after a restart `pulling` or `pulled`: nothing was changed, `failed`.
   * - any phase of the swap (`stopping`, `starting`, `waiting`, or a newer worker's word): a resume worker.
   *   One that ran and died counts; after two of those the run is `stuck`. One the Engine would not create
   *   or start does not count: it is tried again (`#tick`) until the Engine has refused ten times in a row.
   * Throws when the Engine does not answer; the caller tries again later.
   */
  async recover(): Promise<void> {
    const { store, log } = this.ctx
    if (this.#stopped) return
    const self = await this.#self()
    const project = self?.Config.Labels?.[COMPOSE_PROJECT]
    if (!self || !project) return
    // an updater that was renamed aside and has a running successor leaves the run to that one
    if (nameOf(self).endsWith(PREV_SUFFIX)) {
      const next = await this.ctx.docker.inspectContainer(nameOf(self).slice(0, -PREV_SUFFIX.length))
      if (next?.State?.Running && (next.RestartCount ?? 0) === 0) return
    }
    // a worker this process does not watch yet (started before a restart, or by a start that timed out)
    const workers = await this.#workers(project)
    for (const w of workers) void this.#watch(w.Id)
    if (workers.some((w) => w.State !== 'exited' && w.State !== 'dead' && w.State !== 'created')) return
    const boot = this.#fresh && !this.#pull
    this.#fresh = false
    const peek = store.peek()
    if (peek.kind === 'unreadable') {
      if (!this.#complained) log('error', 'the state file cannot be read and no worker is running')
      this.#complained = true
      return
    }
    if (peek.kind === 'none') return
    const state = peek.state
    const close = (phase: 'failed' | 'stuck', error_code: string, message: string) => {
      store.write({ ...state, phase, error_code, message, finished_at: iso(this.ctx.now()) })
      log('error', `update ${phase}`, { error_code })
    }
    if (state.phase === 'launching' || (boot && (state.phase === 'pulling' || state.phase === 'pulled'))) {
      close('failed', 'interrupted', 'The update was interrupted before anything was changed.')
      return this.#dropImage(state)
    }
    const leftover = boot && state.phase === 'succeeded' && (await this.#hasPrevious(state))
    if (!leftover && !inSwap(state.phase)) return
    if (!leftover && state.resumes >= MAX_RESUMES)
      return close('stuck', 'resume_exhausted', 'The update could not be finished: see the operations guide.')
    const next = leftover ? state : store.write({ ...state, resumes: state.resumes + 1 })
    try {
      await this.#launchWorker(next, { project: state.project }, 'resume')
      this.#launchFailures = 0
    } catch (err) {
      if (leftover) return
      log('error', 'resume worker not started', {
        kind: err instanceof EngineError ? err.message : 'unknown',
      })
      // the worker never ran, so this was not one of the two resumes (nobody else writes: no worker exists)
      const now = store.read()
      if (now && now.update_id === next.update_id && now.phase === next.phase && now.resumes === next.resumes)
        store.write({ ...now, resumes: state.resumes })
      // an Engine that does not answer is waited for; one that keeps refusing ends the run
      if (!(err instanceof EngineError) || err.status !== 0) this.#launchFailures++
      if (this.#launchFailures >= MAX_LAUNCH_FAILURES) {
        this.#launchFailures = 0
        close('stuck', 'worker_failed', 'The update could not be finished: see the operations guide.')
      }
    }
  }

  async #hasPrevious(state: RunState): Promise<boolean> {
    return (
      (await this.ctx.docker.inspectContainer(state.container_name + PREV_SUFFIX).catch(() => null)) !== null
    )
  }

  /** Look now instead of at the next tick. */
  #kick(): void {
    void this.#tick()
  }

  /**
   * Every 15 seconds, and at start: when no worker is being watched, recover an open run and tidy up after an
   * interrupted refresh of this updater. One failed Engine call must not leave a stopped instance unattended,
   * so nothing here is tried only once.
   */
  async #tick(): Promise<void> {
    if (this.#stopped || this.#ticking || this.#watching.size > 0) return
    this.#ticking = true
    try {
      await this.#serial(() => this.recover())
      await this.#settleSelf()
    } catch {
      this.ctx.log('error', 'recovery failed; trying again shortly')
    } finally {
      this.#ticking = false
    }
  }

  /**
   * At start: find this container, adopt workers that are still running (this updater may be the one a worker
   * just refreshed), remove the ones that exited or never started, recover an open run, tidy up after an
   * interrupted refresh; then the same again every 15 seconds.
   */
  async boot(): Promise<void> {
    const { log } = this.ctx
    let self: ContainerInspect | null = null
    for (let i = 0; i < 5 && !self; i++) {
      self = await this.#self().catch(() => null)
      if (!self) await this.ctx.sleep(this.ctx.pollMs)
    }
    if (!self?.Config.Labels?.[COMPOSE_PROJECT])
      log('warn', 'own container not found: updates will be refused (self_not_found)')
    await this.#tick()
    if (this.#stopped) return
    this.#timer = setInterval(() => void this.#tick(), this.ctx.recoverMs ?? RECOVER_EVERY_MS)
    this.#timer.unref?.()
  }

  /**
   * What a refresh of this updater left when its worker died (worker.ts `refreshUpdater`: the old updater is
   * renamed to `<name>_spoor_prev` and keeps running until the new one answers). Only containers of this
   * updater's own compose service are touched, and never while a worker is at work.
   * - This is the new one (it holds the service's name): the previous one is stopped and removed.
   * - This is the previous one: a successor that runs is left to do the above. One that never started or
   *   keeps restarting is removed, and this container takes its name back.
   */
  async #settleSelf(): Promise<void> {
    const { docker, log } = this.ctx
    if (this.#watching.size > 0 || this.#stopped) return
    const self = await this.#self()
    if (!self) return
    const mine = self.Config.Labels ?? {}
    if (!mine[COMPOSE_PROJECT] || !mine[COMPOSE_SERVICE]) return
    const sibling = (c: ContainerInspect | null): c is ContainerInspect => {
      const theirs = c?.Config.Labels ?? {}
      return (
        !!c &&
        c.Id !== self.Id &&
        COMPOSE_IMAGE in theirs &&
        theirs[COMPOSE_PROJECT] === mine[COMPOSE_PROJECT] &&
        theirs[COMPOSE_SERVICE] === mine[COMPOSE_SERVICE]
      )
    }
    const name = nameOf(self)
    if (!name.endsWith(PREV_SUFFIX)) {
      const prev = await docker.inspectContainer(name + PREV_SUFFIX)
      if (!sibling(prev)) return
      if (prev.State?.Running) await docker.stop(prev.Id, 10)
      await docker.remove(prev.Id)
      log('info', 'removed the previous updater container')
      return
    }
    const base = name.slice(0, -PREV_SUFFIX.length)
    const next = await docker.inspectContainer(base)
    if (next) {
      if (!sibling(next)) return
      if (next.State?.Running && (next.RestartCount ?? 0) === 0) return
      await docker.remove(next.Id)
    }
    await docker.rename(self.Id, base)
    log('warn', 'the refresh of this updater was interrupted: took the service name back')
  }

  stop(): void {
    this.#stopped = true
    if (this.#timer) clearInterval(this.#timer)
    this.#pull?.abort.abort()
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  })
  res.end(text)
}
