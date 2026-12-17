/**
 * The `purge-ephemeral` job (cleanup-and-jobs.md section 4): deletes rows past fixed cutoffs from tables
 * that are not append-only, the agent request log among them (14 days, ADR-0018), and the host resource
 * samples of the usage page (14 days, ADR-0033), the state of unfinished two-factor logins and setups
 * (docs/design/two-factor.md section 2), and the live agent sessions no project keeps any more
 * (`livePruneStatement`: finished sessions beyond the few shown, lost ones after a day). Nothing else in Spoor
 * deletes automatically; content (items, revisions, audit) is never touched here.
 */
import { REQUEST_LOG_KEEP_DAYS, RESOURCE_SAMPLE_KEEP_DAYS } from '@spoor/shared'
import { sql } from 'drizzle-orm'
import { livePruneStatement } from '../live/prune.js'
import { type JobContext, type JobStats, throwIfAborted } from './types.js'

/** auth-and-security.md section 3 (sessions: absolute `expires_at`, idle 14 days after `last_seen_at`). */
export const SESSION_IDLE_DAYS = 14
/** Device codes are kept one day past `expires_at` (auth-and-security.md section 6). */
export const DEVICE_CODE_KEEP_DAYS = 1
/** Invites used, revoked or expired for longer than this are deleted. */
export const INVITE_KEEP_DAYS = 30
/** A count of wrong second-factor codes nobody added to for this long is forgotten; no lock lasts as long. */
export const SECOND_FACTOR_LOCK_KEEP_DAYS = 30
/** `job_runs` history kept for the admin page. */
export const JOB_RUNS_KEEP_DAYS = 30

const STATEMENTS = {
  sessions: sql`DELETE FROM sessions
    WHERE expires_at <= now() OR last_seen_at <= now() - make_interval(days => ${SESSION_IDLE_DAYS}::int)`,
  device_codes: sql`DELETE FROM device_codes
    WHERE expires_at < now() - make_interval(days => ${DEVICE_CODE_KEEP_DAYS}::int)`,
  auth_challenges: sql`DELETE FROM auth_challenges WHERE expires_at <= now()`,
  // a setup nobody confirmed: the row goes when it holds nothing else, else only the pending secret
  totp_setups: sql`DELETE FROM user_totp WHERE secret_enc IS NULL AND pending_expires_at <= now()`,
  totp_replacements: sql`UPDATE user_totp SET pending_secret_enc = NULL, pending_expires_at = NULL
    WHERE secret_enc IS NOT NULL AND pending_expires_at <= now()`,
  second_factor_locks: sql`DELETE FROM second_factor_locks
    WHERE updated_at < now() - make_interval(days => ${SECOND_FACTOR_LOCK_KEEP_DAYS}::int)`,
  invites: sql`DELETE FROM invites
    WHERE least(used_at, revoked_at, expires_at) < now() - make_interval(days => ${INVITE_KEEP_DAYS}::int)`,
  job_runs: sql`DELETE FROM job_runs
    WHERE status <> 'running' AND started_at < now() - make_interval(days => ${JOB_RUNS_KEEP_DAYS}::int)`,
  request_log: sql`DELETE FROM request_log
    WHERE at < now() - make_interval(days => ${REQUEST_LOG_KEEP_DAYS}::int)`,
  resource_samples: sql`DELETE FROM resource_samples
    WHERE at < now() - make_interval(days => ${RESOURCE_SAMPLE_KEEP_DAYS}::int)`,
  live_sessions: livePruneStatement(),
} as const

export async function runPurgeEphemeral(ctx: JobContext): Promise<JobStats> {
  const stats: Record<keyof typeof STATEMENTS, number> = {
    sessions: 0,
    device_codes: 0,
    auth_challenges: 0,
    totp_setups: 0,
    totp_replacements: 0,
    second_factor_locks: 0,
    invites: 0,
    job_runs: 0,
    request_log: 0,
    resource_samples: 0,
    live_sessions: 0,
  }
  for (const key of Object.keys(STATEMENTS) as (keyof typeof STATEMENTS)[]) {
    throwIfAborted(ctx.signal)
    const res = await ctx.db.execute(STATEMENTS[key])
    stats[key] = res.rowCount ?? 0
  }
  return stats
}
