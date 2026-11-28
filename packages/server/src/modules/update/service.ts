/**
 * One-click update, the server's side (operations.md section 7): instance admins start it on /admin/status,
 * the optional `updater` compose service does the Docker work, and this service makes sure a full backup
 * exists first and that the outcome can be read afterwards.
 *
 *   start    refusals first (see `start`), then 202 and the run in the background:
 *
 *     1. pulling     the updater pulls the release; a failure ends the run with nothing changed
 *     2. draining    scheduler and export task runner stopped, MCP sessions closed, the maintenance gate on
 *                    (503 `maintenance`, "An update is running"), up to 30 s for requests in flight
 *     3. backing_up  a `pre-update` bundle of the quiet database; when it fails the update is cancelled
 *     4. applying    the updater replaces the container. This process keeps asking it until it is stopped; the
 *                    heavy lock is held until then
 *
 *   abort    whenever the run ends while this process lives: the gate off, background work started again, the
 *            lock released, the run `failed`, audit `instance.update_failed`
 *
 * `update-state.json` in SPOOR_BACKUP_DIR carries the run across the restart. The next start (the new version,
 * or the old one after a rollback) resolves an open run there: running the target version = `succeeded`
 * (audit `instance.update`), otherwise the updater's outcome, `unknown` when it does not answer.
 *
 * What the file says at that moment is not always the end of it, so a finished run is checked against the
 * updater until the updater has an outcome for it (`#settle`):
 * - the new version says `succeeded` while the updater is still watching it. The updater's warnings come with
 *   its own `succeeded`, so the new version keeps asking until then and stores them;
 * - a rollback after that point is recorded by the old version, which finds `succeeded` for another version;
 * - an abort after `apply` cannot know whether the worker went on. The new version, finding `failed` for its
 *   own version, asks the updater and records the success.
 *
 * Nothing here trusts the updater's text: only its fixed codes are kept, and every message is our own.
 */
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  UPDATE_PHASES,
  UPDATE_STATES,
  type UpdatePhase,
  type UpdateRunJson,
  type UpdaterStatusJson,
  type UpdateStartedResponse,
  type UpdateStatusResponse,
} from '@spoor/shared'
import { z } from 'zod'
import { systemActor, webActor, writeAudit } from '../../lib/audit.js'
import { actorLabel } from '../../lib/auth-context.js'
import type { ServerDeps } from '../../lib/deps.js'
import { ApiError, loggableError } from '../../lib/errors.js'
import { UpdaterError, type UpdaterRun } from '../../ports.js'
import { VERSION } from '../../version.js'
import type { UserContext } from '../auth/index.js'
import {
  assertNoOtherInstances,
  type BackgroundHost,
  type BackupService,
  type HeldLock,
  type MaintenanceGate,
  shortError,
  writeJsonFileAtomic,
} from '../backup/index.js'

export const UPDATE_STATE_FILE = 'update-state.json'
const STATE_FORMAT = 'spoor-update-state/1'
/** Requests in flight get this long to finish once the gate is on (as for a full restore). */
export const UPDATE_DRAIN_MS = 30_000
export const UPDATE_POLL_MS = 2000
/** The updater not answering for this long ends the run, as long as the container was not stopped yet. */
export const UPDATE_UNREACHABLE_MS = 60_000
/** A pull that takes longer than this is given up (the updater's own limit is 30 minutes). */
export const UPDATE_PULL_TIMEOUT_MS = 35 * 60_000
/** After `apply` the updater has this long to start stopping the container. */
export const UPDATE_LAUNCH_TIMEOUT_MS = 5 * 60_000
/** The updater's longest health wait (60 minutes) plus its rollback: past this the run is given up. */
export const UPDATE_SWAP_TIMEOUT_MS = 70 * 60_000
/** `GET /status/update` asks the updater at most this often. */
export const UPDATER_VIEW_TTL_MS = 60_000
/** After a start, an open run whose updater does not answer is `unknown` after this long. */
export const UPDATE_RESOLVE_GIVE_UP_MS = 2 * 60_000
/** A finished run that the updater has no outcome for yet is asked about at most this often. */
export const UPDATE_SETTLE_EVERY_MS = 5000

/** Updater phases in which the container this process runs in is still untouched. */
const BEFORE_SWAP = new Set(['pulling', 'pulled', 'launching'])
const UPDATER_FAILED = new Set(['failed', 'rolled_back', 'stuck'])

const stateFileSchema = z.object({
  format: z.literal(STATE_FORMAT),
  id: z.uuid(),
  from: z.string().max(64),
  to: z.string().max(32),
  by: z.string().max(300),
  by_user_id: z.string().nullable(),
  state: z.enum(UPDATE_STATES),
  // the file outlives the version that wrote it: a phase this version does not know reads as the last one
  phase: z.enum(UPDATE_PHASES).catch('applying'),
  updater_phase: z.string().max(64).nullable(),
  deadline_at: z.string().max(40).nullable(),
  backup_id: z.string().max(40).nullable(),
  started_at: z.string().max(40),
  finished_at: z.string().max(40).nullable(),
  error_code: z.string().max(64).nullable(),
  error: z.string().max(400).nullable(),
  warnings: z.array(z.string().max(64)).max(8),
})
export type UpdateStateFile = z.infer<typeof stateFileSchema>

export async function readUpdateState(root: string): Promise<UpdateStateFile | null> {
  let text: string
  try {
    text = await readFile(join(root, UPDATE_STATE_FILE), 'utf8')
  } catch {
    return null
  }
  try {
    const parsed = stateFileSchema.safeParse(JSON.parse(text))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

/** Atomic (a sibling temp file, then rename), like restore-state.json. */
export function writeUpdateState(root: string, state: UpdateStateFile): Promise<void> {
  return writeJsonFileAtomic(root, UPDATE_STATE_FILE, stateFileSchema.parse(state))
}

/** Our own text for a failure code; `swapped` = the updater had started on the container. */
export function updateErrorText(code: string, swapped: boolean): string {
  const fixed: Record<string, string> = {
    backup_failed: 'The backup before the update failed, so the update was cancelled. Nothing was changed.',
    pull_failed: 'The new image could not be downloaded. Nothing was changed.',
    image_mismatch: 'The downloaded image is not the release that was asked for. Nothing was changed.',
    pull_timeout: 'Downloading the new image took too long. Nothing was changed.',
    superseded: 'Another update request replaced this one. Nothing was changed.',
    updater_unreachable: 'The updater stopped answering. Nothing was changed.',
    apply_timeout:
      'The updater did not confirm that it started replacing the container. If Spoor restarts shortly, the update went on all the same; this page then shows its outcome.',
    health_timeout: 'The new version did not become healthy in time; the previous version is running again.',
    crash_loop: 'The new version kept restarting; the previous version is running again.',
    exited: 'The new version stopped right after its start; the previous version is running again.',
    wrong_version: 'The new container reported another version; the previous version is running again.',
    rollback_failed: 'The update failed and could not be rolled back. See the operations guide, section 7.',
    resume_exhausted: 'The update could not be finished. See the operations guide, section 7.',
    deadline_passed: 'The updater did not finish in time. See the operations guide, section 7.',
    not_restarted: 'The updater reported success, but this server was not replaced.',
    interrupted: 'The server stopped before the update reached the updater. Nothing was changed.',
    unknown:
      'The outcome is not known: the updater did not answer after the restart. This server runs the previous version.',
  }
  return (
    fixed[code] ??
    (swapped
      ? `The update failed (${code}); the previous version is running again.`
      : `The update failed before anything was changed (${code}).`)
  )
}

const toJson = (s: UpdateStateFile): UpdateRunJson => ({
  id: s.id,
  from: s.from,
  to: s.to,
  by: s.by,
  state: s.state,
  phase: s.phase,
  updater_phase: s.updater_phase,
  deadline_at: s.deadline_at,
  backup_id: s.backup_id,
  started_at: s.started_at,
  finished_at: s.finished_at,
  error_code: s.error_code,
  error: s.error,
  warnings: s.warnings,
})

export interface UpdateServiceOptions {
  /** This server's version (tests). */
  version?: string
  /** Clock of the timeouts (tests). */
  now?: () => number
  pollMs?: number
  drainMs?: number
  unreachableMs?: number
  pullTimeoutMs?: number
  launchTimeoutMs?: number
  swapTimeoutMs?: number
  resolveGiveUpMs?: number
  settleEveryMs?: number
  /** Called as each phase starts (tests pause or break things here). */
  onPhase?: (phase: UpdatePhase) => Promise<void> | void
}

/** What the update needs from the rest of the app (wired in src/app.ts). */
export interface UpdateLinks {
  backup: BackupService
  gate: MaintenanceGate
  /** The same background host a full restore uses. */
  host: BackgroundHost
}

const NOT_CONFIGURED: UpdaterStatusJson = {
  configured: false,
  reachable: false,
  can_update: false,
  reason: null,
  updater_version: null,
}

class RunFailed extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

/** The code of a failed updater call: its refusal reason, its error code, or `updater_unreachable`. */
function callFailure(err: unknown): string {
  if (!(err instanceof UpdaterError)) return 'internal'
  if (err.kind === 'unreachable') return 'updater_unreachable'
  if (err.kind === 'outdated') return 'updater_outdated'
  return err.reason ?? 'updater_failed'
}

export class UpdateService {
  readonly #version: string
  readonly #now: () => number
  /** This process's run (open or finished); null = read update-state.json. */
  #current: UpdateStateFile | null = null
  /** Set synchronously in `start`, before its first await: two requests of one process cannot both pass. */
  #busy = false
  #closed = false
  #background: Promise<void> = Promise.resolve()
  #view: { at: number; latest: string | null; value: Promise<UpdaterStatusJson> } | null = null
  #resolving: Promise<UpdateStateFile | null> | null = null
  #resolveSince: number | null = null
  /** The finished run the updater had an outcome for (or will never have one): not asked about again. */
  #settled: string | null = null
  #settleAskedAt: number | null = null
  #wake: (() => void) | null = null

  constructor(
    private readonly deps: ServerDeps,
    private readonly links: UpdateLinks,
    private readonly opts: UpdateServiceOptions = {},
  ) {
    this.#version = opts.version ?? VERSION
    this.#now = opts.now ?? Date.now
  }

  /** Resolves when the background run has ended (tests): by an abort, or by `close()`. */
  idle(): Promise<void> {
    return this.#background
  }

  /**
   * Shutdown: the background run stops asking the updater and lets go of the heavy lock. It is not an abort:
   * the gate stays as it is and the run stays open for the next start to resolve.
   */
  close(): void {
    this.#closed = true
    this.#wake?.()
  }

  #sleep(ms: number): Promise<void> {
    if (this.#closed) return Promise.resolve()
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        this.#wake = null
        resolve()
      }
      const timer = setTimeout(done, ms)
      timer.unref?.()
      this.#wake = done
    })
  }

  // ---- status -------------------------------------------------------------------------------------------

  /** Whether an update to `latest` could start now; asks the updater, at most once a minute. */
  async #updaterView(latest: string | null): Promise<UpdaterStatusJson> {
    const updater = this.deps.ports.updater
    if (!updater.enabled) return NOT_CONFIGURED
    const base = { configured: true, reachable: false, can_update: false, updater_version: null }
    let version: string
    try {
      version = (await updater.status()).updater_version
    } catch (err) {
      return {
        ...base,
        reachable: !(err instanceof UpdaterError && err.kind === 'unreachable'),
        reason: callFailure(err),
      }
    }
    const reached = { ...base, reachable: true, updater_version: version }
    if (latest === null) return { ...reached, reason: null }
    if (this.#busy) return { ...reached, reason: 'update_running' }
    if (!(await this.links.backup.availability()).available)
      return { ...reached, reason: 'backups_unavailable' }
    try {
      const pre = await updater.preflight(latest)
      return pre.ok ? { ...reached, can_update: true, reason: null } : { ...reached, reason: pre.reason }
    } catch (err) {
      return { ...reached, reason: callFailure(err) }
    }
  }

  /** `GET /status/update`: the newest release, what the updater says about it (cached 60 s), the last run. */
  async view(): Promise<UpdateStatusResponse> {
    const update = this.deps.ports.updates.current()
    const latest = update?.available ? update.latest : null
    const now = this.#now()
    if (!this.#view || this.#view.latest !== latest || now - this.#view.at >= UPDATER_VIEW_TTL_MS) {
      const value = this.#updaterView(latest).catch(
        (): UpdaterStatusJson => ({ ...NOT_CONFIGURED, configured: this.deps.ports.updater.enabled }),
      )
      this.#view = { at: now, latest, value }
    }
    const [updater, run] = await Promise.all([this.#view.value, this.run()])
    return { update, updater, run }
  }

  /** `GET /status/update/run`: this process's run, else update-state.json (an open one is resolved first). */
  async run(): Promise<UpdateRunJson | null> {
    if (this.#current) return toJson(this.#current)
    const file = await this.#resolveOpen()
    return file ? toJson(file) : null
  }

  // ---- start --------------------------------------------------------------------------------------------

  /**
   * `POST /status/update/start`. Refusals, in this order: 404 `not_configured`; 409 `stale_version` (not the
   * newest release the server knows, or nothing newer); 409 `update_running`; 409 `backups_unavailable`; 409
   * `other_instances`; 409 `update_running` or 503 `busy` (the heavy lock is taken); 502 `updater_unreachable`;
   * 409 `updater_refused` with `details.reason`. Otherwise 202 and the run in the background.
   */
  async start(ctx: UserContext, version: string): Promise<UpdateStartedResponse> {
    const { ports, db } = this.deps
    const updater = ports.updater
    if (!updater.enabled) {
      throw new ApiError('not_configured', {
        message: 'One-click update is not set up on this instance.',
        hint: 'See the operations guide, section 7.',
      })
    }
    const info = ports.updates.current()
    if (!info?.available || info.latest !== version) {
      throw new ApiError('stale_version', {
        message: info?.available
          ? `The newest release is ${info.latest}, not ${version}.`
          : 'No newer release is known to this server.',
        hint: 'Reload the page and try again.',
      })
    }
    if (this.#busy) throw new ApiError('update_running', { message: 'An update is already running.' })
    // from here to the end of the run: the single in-process "run open" flag (no await above this line)
    this.#busy = true
    let held: HeldLock | null = null
    try {
      const backup = this.links.backup
      const root = await backup.requireAvailable()
      await assertNoOtherInstances(db, 'the update')
      try {
        held = await backup.acquireFor('pre-update', 'update')
      } catch (err) {
        if (err instanceof ApiError && err.code === 'busy') {
          const running = await backup.lock.running(db).catch(() => null)
          if (running?.operation === 'update') {
            throw new ApiError('update_running', { message: 'An update is already running.' })
          }
        }
        throw err
      }
      try {
        await updater.status() // the protocol check
        const pre = await updater.preflight(version)
        if (!pre.ok) throw new UpdaterError('refused', pre.reason)
      } catch (err) {
        if (!(err instanceof UpdaterError)) throw err
        if (err.kind === 'unreachable') {
          throw new ApiError('updater_unreachable', {
            message: 'The updater did not answer.',
            hint: 'Check that the `updater` service is running (docker compose ps).',
          })
        }
        const reason = callFailure(err)
        throw new ApiError('updater_refused', {
          message: `The updater refused the update (${reason}).`,
          hint: 'See the operations guide, section 7.',
          details: { reason },
        })
      }
      const state: UpdateStateFile = {
        format: STATE_FORMAT,
        id: randomUUID(),
        from: this.#version,
        to: version,
        by: actorLabel(ctx),
        by_user_id: ctx.user.id,
        state: 'running',
        phase: 'pulling',
        updater_phase: null,
        deadline_at: null,
        backup_id: null,
        started_at: new Date(this.#now()).toISOString(),
        finished_at: null,
        error_code: null,
        error: null,
        warnings: [],
      }
      await writeUpdateState(root, state)
      await writeAudit(db, webActor(ctx), {
        action: 'instance.update_start',
        summary: `Started the update from ${state.from} to ${state.to}`,
        data: { id: state.id, from: state.from, to: state.to },
      }).catch(async (err: unknown) => {
        // no audit row, no update: the file must not claim a run that never started
        await writeUpdateState(root, {
          ...state,
          state: 'failed',
          error_code: 'internal',
          error: updateErrorText('internal', false),
          finished_at: new Date(this.#now()).toISOString(),
        }).catch(() => {})
        throw err
      })
      this.#current = state
      this.#view = null
      const lock = held
      this.#background = this.#run(root, state, lock).catch((err: unknown) => {
        this.deps.logger.error({ err: loggableError(err), update: state.id }, 'update: unexpected failure')
      })
      return { run: toJson(state) }
    } catch (err) {
      await held?.release()
      this.#busy = false
      throw err
    }
  }

  // ---- the run ------------------------------------------------------------------------------------------

  async #save(root: string, state: UpdateStateFile): Promise<void> {
    await writeUpdateState(root, state).catch((err: unknown) =>
      this.deps.logger.warn({ err: loggableError(err) }, 'update: cannot write update-state.json'),
    )
  }

  async #setPhase(root: string, state: UpdateStateFile, phase: UpdatePhase): Promise<void> {
    state.phase = phase
    await this.#save(root, state)
    await this.opts.onPhase?.(phase)
  }

  /**
   * The updater's run, or null while it does not answer; throws `RunFailed` once that lasted too long.
   *
   * `applied`: `apply` was sent, so a worker may be at work whatever the updater says. From then on only an
   * outcome it reports ends the run: an error answer, an answer without this run, or silence all read as "no
   * answer", and the caller's launch timeout is the only limit. Before that, each of them ends the run.
   */
  async #poll(
    state: UpdateStateFile,
    silence: { since: number | null },
    limit: number | null,
    applied = false,
  ) {
    try {
      const s = await this.deps.ports.updater.status()
      if (!s.run || s.run.update_id !== state.id) {
        if (applied) return null
        throw new RunFailed('superseded')
      }
      silence.since = null
      return s.run
    } catch (err) {
      if (err instanceof RunFailed) throw err
      if (applied) return null
      if (!(err instanceof UpdaterError) || err.kind !== 'unreachable') throw new RunFailed(callFailure(err))
      silence.since ??= this.#now()
      if (limit !== null && this.#now() - silence.since >= limit) throw new RunFailed('updater_unreachable')
      return null
    }
  }

  async #run(root: string, state: UpdateStateFile, held: HeldLock): Promise<void> {
    const log = this.deps.logger.child({ update: state.id })
    const { updater } = this.deps.ports
    const { backup, gate, host } = this.links
    const o = this.opts
    const pollMs = o.pollMs ?? UPDATE_POLL_MS
    const unreachableMs = o.unreachableMs ?? UPDATE_UNREACHABLE_MS
    let stopped = false
    let swapped = false

    /** Abort: the gate off, background work back, the lock released, the run failed, the audit row. */
    const abort = async (code: string, detail?: string) => {
      state.state = 'failed'
      state.error_code = code
      state.error = detail ?? updateErrorText(code, swapped)
      state.finished_at = new Date(this.#now()).toISOString()
      await this.#save(root, state)
      if (stopped) {
        await host
          .startBackground()
          .catch((err: unknown) =>
            log.error({ err: loggableError(err) }, 'update: restarting background work failed'),
          )
      }
      if (gate.on && gate.reason === 'update') gate.disable()
      await held.release()
      this.#busy = false
      this.#view = null
      log.error({ error_code: code, phase: state.phase }, 'update: failed')
      await writeAudit(this.deps.db, systemActor, {
        action: 'instance.update_failed',
        summary: `Update from ${state.from} to ${state.to} failed (${code})`,
        data: {
          id: state.id,
          from: state.from,
          to: state.to,
          by: state.by,
          phase: state.phase,
          error_code: code,
          backup_id: state.backup_id,
        },
      }).catch((err: unknown) => log.error({ err: loggableError(err) }, 'update: audit row not written'))
    }

    try {
      // 1. the pull, while the app runs as usual
      await this.#setPhase(root, state, 'pulling')
      try {
        await updater.pull(state.to, state.id)
      } catch (err) {
        throw new RunFailed(callFailure(err))
      }
      const pullStarted = this.#now()
      const silence = { since: null as number | null }
      for (;;) {
        if (this.#closed) return held.release()
        const run = await this.#poll(state, silence, unreachableMs)
        if (run?.phase === 'pulled') break
        if (run && run.phase !== 'pulling') throw new RunFailed(run.error_code ?? 'pull_failed')
        if (this.#now() - pullStarted >= (o.pullTimeoutMs ?? UPDATE_PULL_TIMEOUT_MS)) {
          throw new RunFailed('pull_timeout')
        }
        await this.#sleep(pollMs)
      }
      log.info({ to: state.to }, 'update: image pulled')

      // 2. quiet the process, then the gate
      await this.#setPhase(root, state, 'draining')
      stopped = true
      await host.stopBackground()
      host.closeSessions()
      gate.enable('update')
      const drained = await gate.drain(o.drainMs ?? UPDATE_DRAIN_MS)
      if (!drained) log.warn({ in_flight: gate.inFlight }, 'update: requests still in flight; going on')

      // 3. the backup of the quiet database; without it there is no update
      await this.#setPhase(root, state, 'backing_up')
      try {
        const entry = await backup.runBackup('pre-update', {
          info: { ...held.info, started_at: backup.now().toISOString() },
          release: async () => {},
        })
        state.backup_id = entry.id
        log.info({ backup: entry.id }, 'update: pre-update backup written')
      } catch (err) {
        log.error({ err: loggableError(err) }, 'update: pre-update backup failed')
        await abort(
          'backup_failed',
          `${updateErrorText('backup_failed', false)} (${shortError(err)})`.slice(0, 400),
        )
        return
      }

      // 4. apply, then keep asking until this process is stopped
      await this.#setPhase(root, state, 'applying')
      try {
        state.updater_phase = (await updater.apply(state.id)).phase
      } catch (err) {
        // no answer in time is not a refusal: the updater may have started all the same, the loop below decides
        if (!(err instanceof UpdaterError) || err.kind !== 'unreachable')
          throw new RunFailed(callFailure(err))
        state.updater_phase = 'pulled'
      }
      await this.#save(root, state)
      const applied = this.#now()
      let swapAt: number | null = null
      for (;;) {
        if (this.#closed) return held.release()
        // a worker may be running from here on: only the updater's word, or the launch timeout, ends the run
        const run = await this.#poll(state, silence, null, true)
        const now = this.#now()
        if (run) {
          if (!BEFORE_SWAP.has(run.phase)) swapped = true
          if (UPDATER_FAILED.has(run.phase)) {
            state.updater_phase = run.phase
            state.warnings = run.warnings ?? []
            throw new RunFailed(run.error_code ?? run.phase)
          }
          if (run.phase === 'succeeded') {
            state.updater_phase = run.phase
            throw new RunFailed('not_restarted')
          }
          const deadline = run.deadline_at ?? null
          if (run.phase !== state.updater_phase || deadline !== state.deadline_at) {
            state.updater_phase = run.phase
            state.deadline_at = deadline
            await this.#save(root, state)
          }
        }
        if (swapped) {
          swapAt ??= now
          const deadline = state.deadline_at ? Date.parse(state.deadline_at) : Number.NaN
          if (
            !Number.isNaN(deadline)
              ? now > deadline
              : now - swapAt >= (o.swapTimeoutMs ?? UPDATE_SWAP_TIMEOUT_MS)
          ) {
            throw new RunFailed('deadline_passed')
          }
        } else if (now - applied >= (o.launchTimeoutMs ?? UPDATE_LAUNCH_TIMEOUT_MS)) {
          throw new RunFailed('apply_timeout')
        }
        await this.#sleep(pollMs)
      }
    } catch (err) {
      if (!(err instanceof RunFailed)) log.error({ err: loggableError(err) }, 'update: unexpected error')
      await abort(err instanceof RunFailed ? err.code : 'internal')
    }
  }

  // ---- after the restart -----------------------------------------------------------------------------------

  /**
   * update-state.json, with a run that a process now gone left open resolved: this server runs the target
   * version = `succeeded`; otherwise the updater's outcome. While the updater is still working on it (or does
   * not answer yet) the run stays open and the next read asks again.
   */
  #resolveOpen(): Promise<UpdateStateFile | null> {
    this.#resolving ??= this.#resolve().finally(() => {
      this.#resolving = null
    })
    return this.#resolving
  }

  async #resolve(): Promise<UpdateStateFile | null> {
    const root = this.links.backup.root
    if (!root) return null
    const file = await readUpdateState(root)
    if (!file) return null
    const { db, logger, ports } = this.deps
    if (file.state !== 'running') return this.#settle(root, file)
    try {
      // an update of another process that still holds the heavy lock is not ours to judge
      if ((await this.links.backup.lock.running(db))?.operation === 'update') return file
    } catch {
      return file
    }
    const finish = async (
      change: Partial<UpdateStateFile>,
      audit: 'instance.update' | 'instance.update_failed',
    ) => {
      const done: UpdateStateFile = { ...file, ...change, finished_at: new Date(this.#now()).toISOString() }
      await writeUpdateState(root, done)
      const ok = audit === 'instance.update'
      await writeAudit(db, systemActor, {
        action: audit,
        summary: ok
          ? `Updated from ${done.from} to ${done.to}`
          : `Update from ${done.from} to ${done.to} failed (${done.error_code})`,
        data: {
          id: done.id,
          from: done.from,
          to: done.to,
          by: done.by,
          backup_id: done.backup_id,
          ...(ok ? { warnings: done.warnings } : { phase: done.phase, error_code: done.error_code }),
        },
      }).catch((err: unknown) => logger.error({ err: loggableError(err) }, 'update: audit row not written'))
      logger.info({ update: done.id, state: done.state, error_code: done.error_code }, 'update: last update')
      this.#view = null
      return done
    }
    const failed = (code: string) =>
      finish(
        { state: 'failed', error_code: code, error: updateErrorText(code, file.phase === 'applying') },
        'instance.update_failed',
      )

    let theirs: UpdaterRun | null = null
    let answered = false
    if (ports.updater.enabled) {
      try {
        const s = await ports.updater.status()
        answered = true
        theirs = s.run?.update_id === file.id ? s.run : null
      } catch {
        // decided below
      }
    }
    if (this.#version === file.to) {
      return finish(
        {
          state: 'succeeded',
          updater_phase: theirs?.phase ?? file.updater_phase,
          warnings: theirs?.warnings ?? [],
        },
        'instance.update',
      )
    }
    if (!answered) {
      this.#resolveSince ??= this.#now()
      const giveUp = this.opts.resolveGiveUpMs ?? UPDATE_RESOLVE_GIVE_UP_MS
      if (ports.updater.enabled && this.#now() - this.#resolveSince < giveUp) return file
      return failed('unknown')
    }
    // the run never reached the updater, or only its pull did: nothing was changed
    if (!theirs || theirs.phase === 'pulling' || theirs.phase === 'pulled') return failed('interrupted')
    if (UPDATER_FAILED.has(theirs.phase)) {
      return finish(
        {
          state: 'failed',
          updater_phase: theirs.phase,
          warnings: theirs.warnings ?? [],
          error_code: theirs.error_code ?? theirs.phase,
          error: updateErrorText(theirs.error_code ?? theirs.phase, true),
        },
        'instance.update_failed',
      )
    }
    if (theirs.phase === 'succeeded') return failed('not_restarted')
    // the updater is still at it (a resumed worker): this server may be replaced again shortly
    const open: UpdateStateFile = {
      ...file,
      updater_phase: theirs.phase,
      deadline_at: theirs.deadline_at ?? null,
    }
    await writeUpdateState(root, open).catch(() => {})
    return open
  }

  /**
   * A finished run, checked against the updater until the updater has an outcome for it (see the header).
   * Asked at most every 5 seconds, never past the updater's longest wait after the run was recorded, and not
   * again once it answered with an outcome, or with a run that is not this one.
   */
  async #settle(root: string, file: UpdateStateFile): Promise<UpdateStateFile> {
    const { db, logger, ports } = this.deps
    const here = this.#version === file.to
    const pendingWarnings = file.state === 'succeeded' && here && file.updater_phase !== 'succeeded'
    const rolledBackLater = file.state === 'succeeded' && !here
    const wentOn = file.state === 'failed' && here
    if (!ports.updater.enabled || this.#settled === file.id) return file
    if (!pendingWarnings && !rolledBackLater && !wentOn) return file
    const now = this.#now()
    const recorded = Date.parse(file.finished_at ?? file.started_at)
    const swapMs = this.opts.swapTimeoutMs ?? UPDATE_SWAP_TIMEOUT_MS
    if (!Number.isNaN(recorded) && now - recorded > swapMs) {
      this.#settled = file.id
      return file
    }
    const every = this.opts.settleEveryMs ?? UPDATE_SETTLE_EVERY_MS
    if (this.#settleAskedAt !== null && now - this.#settleAskedAt < every) return file
    this.#settleAskedAt = now
    let theirs: UpdaterRun | null
    try {
      const s = await ports.updater.status()
      theirs = s.run?.update_id === file.id ? s.run : null
    } catch {
      return file // no answer: asked again later
    }
    // the updater has moved on to another run, or lost this one: nothing more to learn
    if (!theirs) {
      this.#settled = file.id
      return file
    }
    const final = theirs.phase === 'succeeded' || UPDATER_FAILED.has(theirs.phase)
    const data = { id: file.id, from: file.from, to: file.to, by: file.by, backup_id: file.backup_id }
    const audit = (action: string, summary: string, more: Record<string, unknown>) =>
      writeAudit(db, systemActor, { action, summary, data: { ...data, ...more } }).catch((err: unknown) =>
        logger.error({ err: loggableError(err) }, 'update: audit row not written'),
      )
    const save = async (done: UpdateStateFile) => {
      await writeUpdateState(root, done)
      this.#view = null
      return done
    }

    if (pendingWarnings) {
      // a rollback reported while this version still runs is the other version's to record, when it is back
      if (theirs.phase !== 'succeeded') {
        if (final) this.#settled = file.id
        return file
      }
      this.#settled = file.id
      const warnings = theirs.warnings ?? []
      const done = await save({ ...file, updater_phase: 'succeeded', warnings })
      if (warnings.length > 0) {
        await audit('instance.update_warning', `Update to ${file.to} finished with a note`, { warnings })
        logger.warn({ update: file.id, warnings }, 'update: finished with a note')
      }
      return done
    }

    if (rolledBackLater) {
      if (!final) return file // still watching the new version: asked again later
      this.#settled = file.id
      if (theirs.phase === 'succeeded') return file
      const code = theirs.error_code ?? theirs.phase
      const done = await save({
        ...file,
        state: 'failed',
        updater_phase: theirs.phase,
        warnings: theirs.warnings ?? [],
        error_code: code,
        error: updateErrorText(code, true),
        finished_at: new Date(now).toISOString(),
      })
      await audit(
        'instance.update_failed',
        `Update from ${done.from} to ${done.to} was rolled back after its start (${code})`,
        { phase: done.phase, error_code: code },
      )
      logger.warn(
        { update: done.id, error_code: code },
        'update: rolled back after it was recorded as succeeded',
      )
      return done
    }

    // `failed` on file, and this server runs the version the update was for: did the updater do it after all?
    if (UPDATER_FAILED.has(theirs.phase) || BEFORE_SWAP.has(theirs.phase)) {
      // no: the version came some other way (docker compose by hand)
      this.#settled = file.id
      return file
    }
    const warnings = theirs.phase === 'succeeded' ? (theirs.warnings ?? []) : []
    if (theirs.phase === 'succeeded') this.#settled = file.id
    const done = await save({
      ...file,
      state: 'succeeded',
      updater_phase: theirs.phase,
      warnings,
      error_code: null,
      error: null,
      finished_at: new Date(now).toISOString(),
    })
    await audit(
      'instance.update',
      `Updated from ${done.from} to ${done.to} (first recorded as failed: ${file.error_code})`,
      { warnings, recorded_as: file.error_code },
    )
    logger.warn(
      { update: done.id, was: file.error_code },
      'update: went through after it was recorded as failed',
    )
    return done
  }

  /** Called once after startup: resolves (and logs) an update a previous process left open. */
  async resolveAtBoot(): Promise<UpdateRunJson | null> {
    const file = await this.#resolveOpen()
    return file ? toJson(file) : null
  }
}
