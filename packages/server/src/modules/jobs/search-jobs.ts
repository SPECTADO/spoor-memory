/**
 * The scheduler side of the search module's background work (search-and-digest.md section 3). The contract
 * (`SearchJobs`, `BatchContext`) lives in src/ports.ts; src/runtime.ts passes the search module's `jobs`
 * straight to `registerJobs`. `noopSearchJobs` is what a scheduler built without the search module runs
 * (tests of the scheduler itself), so cleanup and purge still work on their own.
 */
import type { SearchJobs } from '../../ports.js'
import { JobError, type JobHandler, type JobStats } from './types.js'

export type { SearchJobs } from '../../ports.js'

export const noopSearchJobs: SearchJobs = {
  embedPending: async () => ({ embedded: 0, remaining: 0 }),
  reembed: async () => ({ projects: 0 }),
  chunkSweep: async () => ({ rechunked: 0 }),
}

const positive = (v: unknown) => typeof v === 'number' && v > 0

/** True when stats say the run did or attempted something (then it gets a `job_runs` row). */
export function hadWork(stats: JobStats, keys: string[]): boolean {
  return keys.some((k) => positive(stats[k]))
}

function hasEntries(v: unknown): boolean {
  return typeof v === 'object' && v !== null && Object.keys(v).length > 0
}

/**
 * The error of an embed-pending run (embedding-providers.md section 3.7): only when it embedded nothing and had a
 * provider-level or systemic failure (`provider_errors`). A run that only blamed or parked chunks stays `ok`, so
 * a poison chunk does not paint the job red for hours.
 */
export function embedPendingError(stats: JobStats): string | null {
  if (positive(stats.embedded)) return null
  const errors = stats.provider_errors
  if (typeof errors !== 'object' || errors === null) return null
  const [first] = Object.entries(errors as Record<string, unknown>)
  if (!first) return null
  return `embedding failed: ${first[0]}: ${String(first[1])}`
}

/**
 * `embed-pending`: records a run when it embedded, blamed, failed systemically, had provider errors or left due
 * rows (cleanup-and-jobs.md section 4). A run that only skipped tags in backoff writes no row, so a provider that
 * is down shows one row per backoff attempt, not one per minute. Fails (`status = 'error'`) per
 * `embedPendingError`.
 */
export function embedPendingHandler(search: Pick<SearchJobs, 'embedPending'>): JobHandler {
  return async (ctx) => {
    const stats = await search.embedPending(ctx)
    if (
      hadWork(stats, ['embedded', 'failed', 'systemic', 'remaining']) ||
      hasEntries(stats.provider_errors)
    ) {
      await ctx.markWork()
    }
    const error = embedPendingError(stats)
    if (error !== null) throw new JobError(error, stats)
    return stats
  }
}

/** `reembed`: records a run only when a project had a target (it runs every minute). */
export function reembedHandler(search: Pick<SearchJobs, 'reembed'>): JobHandler {
  return async (ctx) => {
    const stats = await search.reembed(ctx)
    if (hadWork(stats, ['projects', 'embedded', 'remaining'])) await ctx.markWork()
    return stats
  }
}
