/**
 * The one-click update as the dialog shows it (UpdateDialog.tsx): what is on screen for a given run, the last
 * answers of the two polls and the time. Pure, so the whole state machine is tested without a server.
 *
 * The server is replaced in the middle of the run, so "no answer" is the normal case for a while: it reads as
 * the step "Restarting". The outcomes come from the run once a server answers again (`succeeded`, `failed`),
 * from `/healthz` (`checks.schema == 'newer'`: the old version came back onto a migrated database; `ok` on
 * another version than a run recorded as succeeded: it was rolled back after that), or from nobody answering
 * for too long.
 */
import { REPO_URL } from '@spoor/shared'
import type { HealthJson, UpdateRunJson } from '../../api/types'

/** Where the texts point for anything that needs a shell: the operations guide, section 7, "One-click update". */
export const UPDATE_GUIDE_URL = `${REPO_URL}/blob/main/docs/operations.md#one-click-update`

export const UPDATE_STEPS = [
  { id: 'downloading', label: 'Downloading' },
  { id: 'backing_up', label: 'Backing up' },
  { id: 'restarting', label: 'Restarting' },
  { id: 'checking', label: 'Checking' },
] as const
export type UpdateStep = (typeof UPDATE_STEPS)[number]['id']

/**
 * The last poll of `GET /status/update/run`: `ok` an answer (it is in `run`), `unreachable` a network error
 * or any answer that is not the run (a proxy's 502, 503 while starting), `schema_newer` the server's 503 of
 * that name, `session_ended` 401 or 403, `pending` none yet.
 */
export type RunPoll = 'pending' | 'ok' | 'unreachable' | 'schema_newer' | 'session_ended'

export interface ProgressInput {
  /** The run as last read: from the start, the page load, or the last poll that answered. */
  run: UpdateRunJson
  poll: RunPoll
  /** The last `/healthz` answer; null = not asked yet, or nothing answered. */
  health: HealthJson | null
  /** When a server last answered (ms): the run poll, or `/healthz` with `ok` or `starting`. */
  lastAnswerAt: number
  now: number
}

export type ProgressView =
  | { kind: 'running'; step: UpdateStep; unreachable: boolean }
  | { kind: 'succeeded' }
  | { kind: 'failed' }
  | { kind: 'schema_newer' }
  | { kind: 'no_answer' }
  | { kind: 'session_ended' }

/** The updater's own health wait when no `deadline_at` is known (its default, 10 minutes). */
export const DEFAULT_WAIT_MS = 10 * 60_000
/** On top of the deadline: the updater's rollback and the old server's start period. */
export const NO_ANSWER_GRACE_MS = 4 * 60_000

export interface ProgressLimits {
  waitMs: number
  graceMs: number
}
export const DEFAULT_LIMITS: ProgressLimits = { waitMs: DEFAULT_WAIT_MS, graceMs: NO_ANSWER_GRACE_MS }

/**
 * When the dialog stops waiting. With the updater's `deadline_at`: that plus the grace. The server that knew
 * the run is stopped before the updater sets the deadline, so it is usually unknown; then the wait counts from
 * the last answer, and a server that keeps answering `starting` (a long migration) keeps it open.
 */
export function noAnswerAt(i: ProgressInput, limits: ProgressLimits = DEFAULT_LIMITS): number {
  const deadline = i.run.deadline_at ? Date.parse(i.run.deadline_at) : Number.NaN
  return (Number.isNaN(deadline) ? i.lastAnswerAt + limits.waitMs : deadline) + limits.graceMs
}

/** `/healthz` is asked once the server may be going down: after the download, or as soon as a poll fails. */
export function wantsHealth(run: UpdateRunJson, poll: RunPoll): boolean {
  return run.state === 'running'
    ? run.phase !== 'pulling' || poll === 'unreachable'
    : run.state === 'succeeded'
}

export function progressView(i: ProgressInput, limits: ProgressLimits = DEFAULT_LIMITS): ProgressView {
  const { run, poll, health } = i
  if (health?.schemaNewer || poll === 'schema_newer') return { kind: 'schema_newer' }
  if (run.state === 'failed') return { kind: 'failed' }
  if (run.state === 'succeeded') {
    // the new server records `succeeded` as it starts; wait until it is healthy on the new version too
    const settled =
      !health || (health.status === 'ok' && (health.version === null || health.version === run.to))
    if (settled) return { kind: 'succeeded' }
    // a healthy server of another version: the new one was rolled back after it had recorded its start. The
    // old server corrects the run once the updater tells it; until then (or if it never does) this is the word
    if (health.status === 'ok' && health.version !== null) return { kind: 'failed' }
    return { kind: 'running', step: 'checking', unreachable: false }
  }
  if (poll === 'session_ended') return { kind: 'session_ended' }
  if (i.now > noAnswerAt(i, limits)) return { kind: 'no_answer' }

  const unreachable = poll === 'unreachable'
  // any answer of the target version: the new container is up and is being watched
  if (health?.version === run.to) return { kind: 'running', step: 'checking', unreachable: false }
  if (run.phase === 'pulling') return { kind: 'running', step: 'downloading', unreachable }
  if (unreachable) return { kind: 'running', step: 'restarting', unreachable }
  if (run.phase !== 'applying') return { kind: 'running', step: 'backing_up', unreachable }
  return { kind: 'running', step: run.updater_phase === 'waiting' ? 'checking' : 'restarting', unreachable }
}

/** Why the updater cannot start an update (`updater.reason`, `details.reason` of 409 `updater_refused`). */
const REASONS: Record<string, string> = {
  tag_not_latest:
    'One-click update works only while the app runs the ":latest" image tag. This instance is pinned to another tag (SPOOR_IMAGE).',
  repo_not_allowed:
    'This instance runs a local build or an image from another repository, so it cannot be updated from here.',
  leftover_previous:
    'A container of an earlier update (its name ends in "_spoor_prev") is still there. Remove it first.',
  updater_unreachable:
    'The updater service does not answer. Check that it is running: docker compose ps updater',
  updater_outdated:
    'The updater service and this server do not speak the same protocol version. Bring both to the same release with docker compose.',
  backups_unavailable: 'Backups are not available on this instance, and an update makes one first.',
  update_running: 'An update is already running.',
  docker_unreachable:
    'The updater cannot reach Docker. Check that the Docker socket is mounted into the updater service.',
  docker_too_old: 'Docker on this host is too old for one-click update (Engine API 1.44 or newer).',
  self_not_found:
    'The updater could not find its own container, so it cannot tell which project it belongs to.',
  not_found: 'The updater could not find the Spoor app container in its compose project.',
  multiple_instances: 'More than one Spoor app container runs in this compose project.',
  anonymous_volume: 'The app container uses an anonymous volume, which an update would not carry over.',
  no_shared_network:
    'The updater and the app do not share a network, so the updater could not check the new version.',
  version_unknown:
    'The running image does not say which release it is, so the updater cannot compare versions.',
  not_newer: 'The updater sees the running image as already up to date.',
}

export const updateReasonText = (reason: string): string =>
  REASONS[reason] ?? `The updater refused the update (${reason}).`

/** The updater's warnings on a finished run: none stops Spoor, each needs a command on the host (guide, section 7). */
const WARNINGS: Record<string, string> = {
  updater_not_refreshed:
    'The updater service itself still runs the previous image; "docker compose up -d" brings it up to date.',
  tag_not_restored:
    'On the host, the ":latest" image tag still points at the release that failed. Do not run "docker compose up -d" or "docker compose pull" yet: either would install that release again, without a backup. First point the tag back at the running image with the "docker tag" command in the operations guide.',
  previous_not_removed:
    'The previous container (its name ends in "_spoor_prev") could not be removed. Remove it with "docker rm" before the next "docker compose up -d", which would otherwise start it next to the new one; it also blocks the next update.',
}

export const updateWarningText = (code: string): string => WARNINGS[code] ?? code
