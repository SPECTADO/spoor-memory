/**
 * The one-shot worker: a container started from the NEW image that swaps the service's container, waits for it
 * to become healthy and rolls back when it does not. It runs apart from the long-lived updater so a bug in this
 * file can be fixed by the release being installed.
 *
 * The swap: tag the new image as the service's `repo:latest`, stop the old container, rename it to
 * `<name>_spoor_prev`, create and start the new one. The old container is deleted only after the new one is
 * healthy and reports the target version; until then every failure puts it back (`restore`). The state file is
 * written before each step, so a worker that dies is resumed from where it was (`resume`), never blindly. The
 * outcome is written last, after the updater itself was refreshed, so it carries every warning.
 *
 * Secrecy: the create body carries the app's environment. It goes to the Engine and nowhere else; logs and the
 * state file get fixed codes and our own messages.
 */

import type { ContainerInspect, Docker } from './engine.js'
import {
  buildCreateBody,
  COMPOSE_IMAGE,
  COMPOSE_PROJECT,
  COMPOSE_SERVICE,
  type CreateBody,
  nameOf,
  PREV_SUFFIX,
  parseImageRef,
} from './recreate.js'
import { inSwap, isOpen, type Phase, type RunState, type StateStore } from './state.js'

export const UPDATER_PORT = 8765

export const TIMINGS = {
  /** between two looks at the new container */
  pollMs: 2_000,
  /** the health wait, and how far a long migration may stretch it */
  waitMs: 10 * 60_000,
  waitMaxMs: 60 * 60_000,
  /** the deadline moves by this much, this long before it would pass, while the server still says `starting` */
  extendMs: 5 * 60_000,
  extendMarginMs: 60_000,
  /** `t` of the stop when the container has no StopTimeout */
  stopSeconds: 40,
  /** how long the refreshed updater gets to answer */
  refreshWaitMs: 60_000,
  /** lines of a failed new container's log copied into the worker's before it is removed */
  failedLogLines: 40,
}
export type Timings = typeof TIMINGS

/** What `/healthz` of the new container said; null when it did not answer. */
export interface Healthz {
  status: string
  version: string
}

export type Logger = (level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void

export interface WorkerCtx {
  docker: Docker
  store: StateStore
  /** the long-lived updater's container, refreshed after a successful update (best effort) */
  updaterId?: string
  log: Logger
  now: () => number
  sleep: (ms: number) => Promise<void>
  /** GET `/healthz` of the service's new container */
  probe: (c: ContainerInspect) => Promise<Healthz | null>
  /** one line as it is, for the copied log of a failed container (default: dropped) */
  logRaw?: (line: string) => void
  /** true when the refreshed updater answers HTTP */
  probeUpdater: (c: ContainerInspect) => Promise<boolean>
  timings: Timings
}

/** One container being replaced: the service's, or the updater's own. */
interface Swap {
  project: string
  service: string
  name: string
  oldId: string
  /** the service's `repo:latest` */
  imageRef: string
  oldImageId: string
  newImageId: string
}

const iso = (ms: number) => new Date(ms).toISOString()
const ZERO_TIME = '0001-01-01T00:00:00Z'
/** The container runs, or ran at some point (a created one that never started has the zero time). */
export const started = (c: ContainerInspect): boolean =>
  c.State?.Running === true || (c.State?.StartedAt !== undefined && c.State.StartedAt !== ZERO_TIME)

/** The container may be touched only when it belongs to the project's service (our own copies carry the labels). */
function allowed(c: ContainerInspect, s: Pick<Swap, 'project' | 'service'>): boolean {
  const l = c.Config.Labels ?? {}
  return l[COMPOSE_PROJECT] === s.project && l[COMPOSE_SERVICE] === s.service
}

async function retag(docker: Docker, imageId: string, imageRef: string): Promise<void> {
  const ref = parseImageRef(imageRef)
  await docker.tag(imageId, ref.repo, ref.tag ?? 'latest')
}

/** Look before touching: the container must still be the one preflight saw. Changes nothing. */
async function prepare(ctx: WorkerCtx, s: Swap): Promise<{ body: CreateBody; stopSeconds: number }> {
  const old = await ctx.docker.inspectContainer(s.oldId)
  if (!old || !allowed(old, s) || nameOf(old) !== s.name || old.Image !== s.oldImageId)
    throw new Error('target changed')
  const oldImage = await ctx.docker.inspectImage(old.Image)
  if (!oldImage) throw new Error('old image missing')
  return {
    body: buildCreateBody(old, oldImage, s.imageRef, s.newImageId),
    stopSeconds: old.Config.StopTimeout ?? ctx.timings.stopSeconds,
  }
}

/**
 * Tag, stop, rename, create, start. Throws on the first failure; `onCreated` reports the new container's ID as
 * soon as it exists. The caller restores on a throw. With `keepRunning` the old container is renamed while it
 * runs and is not stopped here (the updater's own refresh: somebody must stay to supervise).
 */
async function replace(
  ctx: WorkerCtx,
  s: Swap,
  plan: { body: CreateBody; stopSeconds: number },
  hooks: { beforeCreate?: () => void; onCreated?: (id: string) => void; keepRunning?: boolean } = {},
): Promise<string> {
  const { docker } = ctx
  await retag(docker, s.newImageId, s.imageRef)
  if (!hooks.keepRunning) await docker.stop(s.oldId, plan.stopSeconds)
  await docker.rename(s.oldId, s.name + PREV_SUFFIX)
  hooks.beforeCreate?.()
  const newId = await docker.create(s.name, plan.body)
  hooks.onCreated?.(newId)
  // the tag is the only link between the request and the image: make sure it resolved to the pulled one
  const created = await docker.inspectContainer(newId)
  if (!created || created.Image !== s.newImageId) throw new Error('wrong image')
  await docker.start(newId)
  return newId
}

/**
 * Put the old container back, from whatever state the swap reached: remove whatever else holds the service's
 * name, rename the old container back, start it, then point the tag at the old image again. Idempotent. The
 * tag comes last because a running instance matters more; a tag that cannot be moved back is a warning.
 */
async function restore(ctx: WorkerCtx, s: Swap, opts: { retag: boolean }): Promise<{ tagRestored: boolean }> {
  const { docker } = ctx
  // nothing is removed unless the old container is there to take its place
  const old = await docker.inspectContainer(s.oldId)
  if (!old) throw new Error('old container is gone')
  const holder = await docker.inspectContainer(s.name)
  if (holder && holder.Id !== s.oldId) {
    if (!allowed(holder, s)) throw new Error('unknown container holds the name')
    await docker.stop(holder.Id, 10).catch(() => {})
    await docker.remove(holder.Id)
  }
  if (nameOf(old) !== s.name) await docker.rename(s.oldId, s.name)
  if (!old.State?.Running) await docker.start(s.oldId)
  if (!opts.retag) return { tagRestored: true }
  try {
    await retag(docker, s.oldImageId, s.imageRef)
    return { tagRestored: true }
  } catch {
    return { tagRestored: false }
  }
}

type WaitResult = { ok: true } | { ok: false; code: string; message: string }

/**
 * Watch the new container until it is healthy and reports the target version, or it is clear it never will be.
 * Fail fast on a crash loop or an exit. The deadline is 10 minutes after the start, stretched (to an hour at
 * most) while the container runs without a restart and `/healthz` still says `starting`: a long migration.
 */
async function waitHealthy(ctx: WorkerCtx, newId: string, to: string): Promise<WaitResult> {
  const { docker, store, timings } = ctx
  const no = (code: string, message: string): WaitResult => ({ ok: false, code, message })
  for (;;) {
    const state = store.read()
    if (!state?.wait_started_at || !state.deadline_at) return no('state_lost', 'The update state was lost.')
    const hardLimit = Date.parse(state.wait_started_at) + timings.waitMaxMs
    const deadline = Date.parse(state.deadline_at)

    let c: ContainerInspect | null = null
    try {
      c = await docker.inspectContainer(newId)
      if (!c) return no('container_gone', 'The new container was removed.')
    } catch {
      // the Engine may be busy; the deadline below still applies
    }
    let hz: Healthz | null = null
    if (c) {
      const status = c.State?.Status
      if ((c.RestartCount ?? 0) >= 2) return no('crash_loop', `Spoor ${to} kept restarting.`)
      if (status === 'exited' || status === 'dead') return no('exited', `Spoor ${to} exited after starting.`)
      if (c.State?.Running) hz = await ctx.probe(c).catch(() => null)
      if (hz?.status === 'ok') {
        if (hz.version !== to) return no('wrong_version', `The new container does not run Spoor ${to}.`)
        const health = c.State?.Health?.Status
        // no Health at all: the container has no healthcheck, /healthz is the only word
        if (health === undefined || health === 'healthy') return { ok: true }
      }
    }

    const now = ctx.now()
    const migrating = hz?.status === 'starting' && c?.State?.Running === true && (c.RestartCount ?? 0) === 0
    if (migrating && now >= deadline - timings.extendMarginMs && deadline < hardLimit) {
      store.write({ ...state, deadline_at: iso(Math.min(hardLimit, deadline + timings.extendMs)) })
    } else if (now >= deadline) {
      return no('health_timeout', `Spoor ${to} did not become healthy in time.`)
    }
    await ctx.sleep(timings.pollMs)
  }
}

function finish(
  ctx: WorkerCtx,
  phase: Phase,
  extra: { error_code?: string; message?: string; warnings?: (string | undefined)[] } = {},
): void {
  const warnings = (extra.warnings ?? []).filter((w): w is string => w !== undefined)
  ctx.store.update((s) => ({
    ...s,
    phase,
    ...(extra.error_code ? { error_code: extra.error_code } : {}),
    ...(extra.message ? { message: extra.message } : {}),
    ...(warnings.length ? { warnings: [...new Set([...(s.warnings ?? []), ...warnings])] } : {}),
    finished_at: iso(ctx.now()),
  }))
  ctx.log(phase === 'succeeded' ? 'info' : 'error', `update ${phase}`, { error_code: extra.error_code })
}

const swapOf = (s: RunState): Swap => ({
  project: s.project,
  service: s.service,
  name: s.container_name,
  oldId: s.container_id,
  imageRef: s.image_ref,
  oldImageId: s.old_image_id,
  newImageId: s.new_image_id ?? '',
})

/**
 * The rollback removes the new container and its log with it, and that log is the only place that says why the
 * release did not start. Its last lines are copied here first (the updater copies the worker's log into its
 * own). They are the app's own log lines, the same `docker compose logs app` shows; nothing of its inspect.
 */
async function keepFailedLog(ctx: WorkerCtx, s: Swap): Promise<void> {
  try {
    const holder = await ctx.docker.inspectContainer(s.name)
    if (!holder || holder.Id === s.oldId || !allowed(holder, s) || !started(holder)) return
    const lines = (await ctx.docker.logs(holder.Id, ctx.timings.failedLogLines))
      .split('\n')
      .filter((l) => l.trim())
    if (lines.length === 0) return
    ctx.log('info', 'last log lines of the container that is being removed', { lines: lines.length })
    for (const l of lines) ctx.logRaw?.(`  | ${l.slice(0, 2000)}`)
  } catch {
    // only a convenience
  }
}

/** Roll back and record it. A rollback that fails leaves the run `stuck`: a person has to look. */
async function rollBack(ctx: WorkerCtx, s: Swap, code: string, message: string): Promise<void> {
  await keepFailedLog(ctx, s)
  try {
    const r = await restore(ctx, s, { retag: true })
    finish(ctx, 'rolled_back', {
      error_code: code,
      message: `${message} The previous version was started again.`,
      warnings: [r.tagRestored ? undefined : 'tag_not_restored'],
    })
  } catch (err) {
    ctx.log('error', 'rollback failed', { step: err instanceof Error ? err.name : 'unknown' })
    finish(ctx, 'stuck', {
      error_code: 'rollback_failed',
      message: `${message} The previous version could not be started again: see the operations guide.`,
    })
  }
}

/**
 * The health wait and what follows it: roll back, or refresh the updater and delete the old container.
 * `succeeded` is written last, with every warning: the server reads the outcome once, when the phase is final.
 * Until then the run is `waiting`, so a worker that dies here is resumed and does these steps again (each is
 * a no-op when already done).
 */
async function settle(ctx: WorkerCtx, s: Swap, newId: string, to: string): Promise<void> {
  const r = await waitHealthy(ctx, newId, to)
  if (!r.ok) return rollBack(ctx, s, r.code, r.message)
  const warnings: (string | undefined)[] = []
  warnings.push(await refreshUpdater(ctx, s).catch(() => 'updater_not_refreshed'))
  try {
    await removePrevious(ctx, s)
  } catch {
    warnings.push('previous_not_removed')
  }
  finish(ctx, 'succeeded', { warnings })
}

/** Delete `<name>_spoor_prev` when it is the old container of this run (or already gone). */
async function removePrevious(ctx: WorkerCtx, s: Swap): Promise<void> {
  const prev = await ctx.docker.inspectContainer(s.name + PREV_SUFFIX)
  if (!prev) return
  if (prev.Id !== s.oldId || !allowed(prev, s)) throw new Error('unexpected previous container')
  await ctx.docker.remove(prev.Id)
}

/**
 * After a successful update, best effort: recreate the long-lived updater the same way, so it runs the new
 * image and the old one becomes prunable. Skipped unless the updater runs the same `repo:latest`.
 *
 * The old updater is the only thing that supervises this worker, so it is never stopped before its successor
 * answers: it is renamed while it runs, the new one is created under the service's name and started, and only
 * then the old one is stopped and removed. For a moment both run; whichever is left tidies up if this worker
 * dies in between (server.ts `#settleSelf`). A failure puts the old updater back under its name and returns
 * the warning `updater_not_refreshed`; the update itself stays succeeded.
 */
async function refreshUpdater(ctx: WorkerCtx, app: Swap): Promise<string | undefined> {
  const { docker, timings } = ctx
  if (!ctx.updaterId) return undefined
  const warn = () => {
    ctx.log('warn', 'updater not refreshed')
    return 'updater_not_refreshed'
  }
  let s: Swap
  try {
    const u = await docker.inspectContainer(ctx.updaterId)
    const labels = u?.Config.Labels ?? {}
    if (
      !u ||
      labels[COMPOSE_PROJECT] !== app.project ||
      !labels[COMPOSE_SERVICE] ||
      !(COMPOSE_IMAGE in labels)
    )
      return undefined
    if (u.Config.Image !== app.imageRef || u.Image === app.newImageId) return undefined
    const service = labels[COMPOSE_SERVICE]
    let name = nameOf(u)
    if (name.endsWith(PREV_SUFFIX)) {
      // an earlier worker died in the middle of this refresh: undo its half, then start over
      name = name.slice(0, -PREV_SUFFIX.length)
      const half = await docker.inspectContainer(name)
      if (half) {
        if (!allowed(half, { project: app.project, service })) return warn()
        await docker.stop(half.Id, 10).catch(() => {})
        await docker.remove(half.Id)
      }
      await docker.rename(u.Id, name)
    }
    s = {
      project: app.project,
      service,
      name,
      oldId: u.Id,
      imageRef: app.imageRef,
      oldImageId: u.Image,
      newImageId: app.newImageId,
    }
  } catch {
    return warn()
  }
  let plan: Awaited<ReturnType<typeof prepare>>
  try {
    plan = await prepare(ctx, s)
  } catch {
    return warn()
  }
  try {
    const newId = await replace(ctx, s, plan, { keepRunning: true })
    const until = ctx.now() + timings.refreshWaitMs
    for (;;) {
      await ctx.sleep(timings.pollMs)
      const c = await docker.inspectContainer(newId)
      if (!c || (c.RestartCount ?? 0) > 0 || c.State?.Status === 'exited' || c.State?.Status === 'dead')
        throw new Error('updater did not stay up')
      if (c.State?.Running && (await ctx.probeUpdater(c).catch(() => false))) break
      if (ctx.now() >= until) throw new Error('updater did not answer')
    }
    await docker.stop(s.oldId, plan.stopSeconds)
    await removePrevious(ctx, s)
    ctx.log('info', 'updater refreshed')
    return undefined
  } catch {
    // the tag stays on the new image: the app already runs it
    await restore(ctx, s, { retag: false }).catch(() => ctx.log('error', 'updater rollback failed'))
    return warn()
  }
}

/** `worker <update_id>`: the swap of a run in `launching`. */
async function apply(ctx: WorkerCtx, state: RunState): Promise<void> {
  const { store } = ctx
  if (!state.new_image_id) return finish(ctx, 'failed', { error_code: 'state_invalid', message: 'No image.' })
  const s = swapOf(state)
  let plan: Awaited<ReturnType<typeof prepare>>
  try {
    plan = await prepare(ctx, s)
  } catch (err) {
    ctx.log('error', 'not started', { step: err instanceof Error ? err.message.slice(0, 80) : 'unknown' })
    return finish(ctx, 'failed', {
      error_code: 'target_changed',
      message: 'The container changed since the update was prepared. Nothing was changed.',
    })
  }
  // from here on something may have changed: a dead worker is resumed, not just reported
  store.write({ ...state, phase: 'stopping' })
  ctx.log('info', 'replacing the container', { container: s.name, to: state.to })
  let newId: string
  try {
    newId = await replace(ctx, s, plan, {
      beforeCreate: () => store.update((x) => ({ ...x, phase: 'starting' })),
      onCreated: (id) => store.update((x) => ({ ...x, new_container_id: id })),
    })
  } catch (err) {
    ctx.log('error', 'swap failed', { step: err instanceof Error ? err.message.slice(0, 80) : 'unknown' })
    return rollBack(ctx, s, 'swap_failed', `Spoor ${state.to} could not be started.`)
  }
  beginWait(ctx)
  await settle(ctx, s, newId, state.to)
}

function beginWait(ctx: WorkerCtx): void {
  const now = ctx.now()
  ctx.store.update((x) => ({
    ...x,
    phase: 'waiting',
    wait_started_at: x.wait_started_at ?? iso(now),
    deadline_at: x.deadline_at ?? iso(now + ctx.timings.waitMs),
  }))
}

/**
 * `worker <update_id> resume`: a worker died, or the updater restarted, with the run open. Look first:
 * - the old container still has its name: nothing was swapped. Start it if it is stopped; `failed`.
 * - the new container exists and was started: carry on with the health wait.
 * - otherwise (renamed, and no started new container): roll back.
 * A run that already succeeded only gets its leftover `_spoor_prev` deleted.
 */
async function resume(ctx: WorkerCtx, state: RunState): Promise<void> {
  const { docker } = ctx
  const s = swapOf(state)
  if (state.phase === 'succeeded') {
    await removePrevious(ctx, s).catch(() => ctx.log('warn', 'previous container not removed'))
    return
  }
  if (state.phase === 'waiting' && state.new_container_id) {
    ctx.log('info', 'resuming the health wait')
    return settle(ctx, s, state.new_container_id, state.to)
  }
  // any other phase of the swap, a newer worker's word included, is looked at the same way
  if (!inSwap(state.phase)) return

  const interrupted = 'The update was interrupted.'
  try {
    const old = await docker.inspectContainer(s.oldId)
    if (old && nameOf(old) === s.name) {
      // untouched (at most stopped, and the tag moved)
      const r = await restore(ctx, s, { retag: true })
      return finish(ctx, 'failed', {
        error_code: 'interrupted',
        message: `${interrupted} Nothing was changed.`,
        warnings: [r.tagRestored ? undefined : 'tag_not_restored'],
      })
    }
    const holder = await docker.inspectContainer(s.name)
    if (holder && holder.Id !== s.oldId && allowed(holder, s) && started(holder)) {
      ctx.store.update((x) => ({ ...x, new_container_id: holder.Id }))
      beginWait(ctx)
      ctx.log('info', 'new container found, resuming the health wait')
      return settle(ctx, s, holder.Id, state.to)
    }
  } catch {
    // fall through to the rollback, which reports its own failure
  }
  await rollBack(ctx, s, 'interrupted', interrupted)
}

/** Entry of the worker container. Never throws; whatever happens ends up in the state file. */
export async function runWorker(ctx: WorkerCtx, updateId: string, mode: 'apply' | 'resume'): Promise<void> {
  const state = ctx.store.read()
  if (!state || state.update_id !== updateId) {
    ctx.log('error', 'no such run')
    return
  }
  try {
    if (mode === 'resume') return await resume(ctx, state)
    if (state.phase !== 'launching') {
      ctx.log('error', 'run is not waiting for a worker', { phase: state.phase })
      return
    }
    await apply(ctx, state)
  } catch (err) {
    ctx.log('error', 'worker failed', { kind: err instanceof Error ? err.name : 'unknown' })
    const now = ctx.store.read()
    // nothing above leaves a run open on purpose; if one is, the updater resumes it
    if (now && !isOpen(now.phase)) return
    throw err
  }
}
