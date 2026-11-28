/**
 * One-click update (0.9; api.md section 10.4): the request schema and the response shapes of
 * `GET /api/v1/status/update`, `POST /api/v1/status/update/start` and `GET /api/v1/status/update/run`.
 * Instance admins, cookie only. The update itself is done by the optional `updater` compose service; the
 * server only asks it, takes the backup first and reports what happened.
 */
import { z } from 'zod'

/** A release as the updater accepts it: `x.y.z`, nothing else. */
export const UPDATE_VERSION_RE = /^\d+\.\d+\.\d+$/

/** `POST /api/v1/status/update/start` body: the version the admin saw in the dialog. */
export const updateStartRequest = z.strictObject({
  version: z.string().max(32).regex(UPDATE_VERSION_RE, 'must be a release, x.y.z'),
})
export type UpdateStartRequest = z.output<typeof updateStartRequest>

/** `update` of `GET /api/v1/status/update`: the newest release, from the server's update check. */
export interface UpdateInfoJson {
  latest: string
  /** `latest` is newer than the server. */
  available: boolean
  /** Its release notes on GitHub. */
  url: string
}

/**
 * `updater` of `GET /api/v1/status/update`: whether the one-click update can be started now. `reason` says
 * why not: one of the updater's own refusals (`tag_not_latest`, `repo_not_allowed`, `leftover_previous`, ...),
 * `updater_unreachable`, `updater_outdated`, `backups_unavailable` or `update_running`; null when it can, when
 * no updater is configured, and when no newer release exists.
 */
export interface UpdaterStatusJson {
  /** `SPOOR_UPDATER_SECRET` is set on the server. */
  configured: boolean
  reachable: boolean
  can_update: boolean
  reason: string | null
  updater_version: string | null
}

/** What the server itself is doing; after `applying` starts the updater's own phase is in `updater_phase`. */
export const UPDATE_PHASES = ['pulling', 'draining', 'backing_up', 'applying'] as const
export type UpdatePhase = (typeof UPDATE_PHASES)[number]

export const UPDATE_STATES = ['running', 'succeeded', 'failed'] as const
export type UpdateState = (typeof UPDATE_STATES)[number]

/** The last update run (`update-state.json` in the backup directory): it survives the restart. */
export interface UpdateRunJson {
  id: string
  from: string
  to: string
  /** Who started it (name or email, as in the audit log). */
  by: string
  state: UpdateState
  /** The last phase the server reached. */
  phase: UpdatePhase
  /** The updater's phase as last read (`launching`, `stopping`, `waiting`, ...); null before `applying`. */
  updater_phase: string | null
  /** The updater gives up waiting for the new version at this time and rolls back; null until it is known. */
  deadline_at: string | null
  /** The pre-update backup, once it is written. */
  backup_id: string | null
  started_at: string
  finished_at: string | null
  /** A fixed code (`backup_failed`, `pull_failed`, `health_timeout`, `unknown`, ...); null unless failed. */
  error_code: string | null
  /** Our own one-line text for `error_code`; never the updater's or Docker's raw error. */
  error: string | null
  /** The updater's warnings on a finished run (`updater_not_refreshed`, ...). */
  warnings: string[]
}

export interface UpdateStatusResponse {
  update: UpdateInfoJson | null
  updater: UpdaterStatusJson
  run: UpdateRunJson | null
}

/** 202 of `POST /api/v1/status/update/start`. */
export interface UpdateStartedResponse {
  run: UpdateRunJson
}

/** `GET /api/v1/status/update/run`: answers while the maintenance gate of an update is on. */
export interface UpdateRunResponse {
  run: UpdateRunJson | null
}
