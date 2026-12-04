/**
 * The job table of cleanup-and-jobs.md section 4. Cadence and leases are design constants, not config
 * (deployment.md section 5). `mcp-session-sweep` is in-memory per process and belongs to the MCP module.
 */
import type { JobName } from '../../ports.js'
import { runCleanup } from './cleanup.js'
import { runPurgeEphemeral } from './purge.js'
import { embedPendingHandler, noopSearchJobs, reembedHandler, type SearchJobs } from './search-jobs.js'
import type { JobDefinition, JobHandler, JobStats } from './types.js'

const MIN = 60_000
const HOUR = 60 * MIN

export const JOB_SCHEDULE: Record<JobName, { everyMs: number; leaseMs: number; budgetMs?: number }> = {
  cleanup: { everyMs: HOUR, leaseMs: 10 * MIN },
  'embed-pending': { everyMs: MIN, leaseMs: 5 * MIN, budgetMs: 4 * MIN },
  reembed: { everyMs: MIN, leaseMs: 5 * MIN },
  'purge-ephemeral': { everyMs: HOUR, leaseMs: 5 * MIN },
  'resource-sample': { everyMs: 5 * MIN, leaseMs: 2 * MIN },
  // 0.8: the handler decides whether a scheduled backup is due (ADR-0040); the lease is renewed while working
  backup: { everyMs: 15 * MIN, leaseMs: 10 * MIN },
  exports: { everyMs: MIN, leaseMs: 2 * MIN },
  // 0.10: the Ollama manager (ADR-0070); the pull lease is renewed on every progress write
  'embedding-probe': { everyMs: 5 * MIN, leaseMs: MIN },
  'ollama-pull': { everyMs: MIN, leaseMs: 10 * MIN },
  // 0.11: cross-project link suggestions by embedding similarity (project-links.md section 10); the lease is renewed per page
  'link-scan': { everyMs: 15 * MIN, leaseMs: 10 * MIN, budgetMs: 8 * MIN },
  // 0.11: the optional AI judge of stored suggestions (project-links.md section 11); the lease is renewed per call
  'link-judge': { everyMs: 15 * MIN, leaseMs: 10 * MIN, budgetMs: 8 * MIN },
}

export function jobDefinitions(opts: { searchJobs?: SearchJobs } = {}): JobDefinition[] {
  const search = opts.searchJobs ?? noopSearchJobs
  return [
    { name: 'cleanup', ...JOB_SCHEDULE.cleanup, handler: (ctx) => runCleanup(ctx, search) },
    {
      name: 'embed-pending',
      ...JOB_SCHEDULE['embed-pending'],
      recordOnlyWithWork: true,
      handler: embedPendingHandler(search),
    },
    { name: 'reembed', ...JOB_SCHEDULE.reembed, recordOnlyWithWork: true, handler: reembedHandler(search) },
    { name: 'purge-ephemeral', ...JOB_SCHEDULE['purge-ephemeral'], handler: runPurgeEphemeral },
  ]
}

/**
 * `resource-sample` (ADR-0033): the status module's sampler writes one `resource_samples` row. Registered by
 * app.ts once the status module exists (the sampler reads the MCP session count through `StatusSources`).
 * No `job_runs` row unless it fails, so the 5-minute cadence does not crowd the Jobs page's recent runs;
 * `job_locks` still shows its last run and status.
 */
export function resourceSampleJob(sample: () => Promise<JobStats>): JobDefinition {
  return {
    name: 'resource-sample',
    ...JOB_SCHEDULE['resource-sample'],
    recordOnlyWithWork: true,
    handler: () => sample(),
  }
}

/**
 * `backup` (ADR-0038, ADR-0040): every 15 minutes the handler checks whether a scheduled backup is due and
 * makes it (then prunes). Registered by app.ts with the backup module's handler; a `job_runs` row only when a
 * backup was made (`markWork`) or the run failed.
 */
export function backupJob(handler: JobHandler): JobDefinition {
  return { name: 'backup', ...JOB_SCHEDULE.backup, recordOnlyWithWork: true, handler }
}

/**
 * `exports` (ADR-0041): picks up queued export tasks left after a restart, fails running tasks whose heartbeat
 * is older than 5 minutes, expires ready files after 24 hours and deletes old safety archives. Registered by
 * app.ts with the transfer module's handler; a `job_runs` row only when it did something or failed.
 */
export function exportsJob(handler: JobHandler): JobDefinition {
  return { name: 'exports', ...JOB_SCHEDULE.exports, recordOnlyWithWork: true, handler }
}

/**
 * `embedding-probe` (ADR-0070): probes every enabled Ollama provider (`/api/version`, `/api/tags`, `/api/ps`),
 * checks digests and queues auto pulls of missing models. Registered by runtime.ts with the Ollama manager's
 * handler; a `job_runs` row only when a provider's reachability changed or a pull was queued.
 */
export function embeddingProbeJob(handler: JobHandler): JobDefinition {
  return { name: 'embedding-probe', ...JOB_SCHEDULE['embedding-probe'], recordOnlyWithWork: true, handler }
}

/**
 * `ollama-pull` (ADR-0070): queues stale `running` pulls again, then streams the oldest queued pull of each
 * Ollama provider, one per provider at a time. Registered by runtime.ts; a `job_runs` row only when it pulled,
 * failed or requeued something.
 */
export function ollamaPullJob(handler: JobHandler): JobDefinition {
  return { name: 'ollama-pull', ...JOB_SCHEDULE['ollama-pull'], recordOnlyWithWork: true, handler }
}

/**
 * `link-scan` (0.11, project-links.md section 10): for every active link on one embedding model, files the related
 * items of the two projects as suggestions in the review queue. Embeddings only. Registered by app.ts with the links
 * module's handler; a `job_runs` row only when it probed an item or filed a suggestion.
 */
export function linkScanJob(handler: JobHandler): JobDefinition {
  return { name: 'link-scan', ...JOB_SCHEDULE['link-scan'], recordOnlyWithWork: true, handler }
}

/**
 * `link-judge` (0.11, project-links.md section 11): an optional LLM judges the best stored link suggestions. Does
 * nothing unless a judge provider is enabled; a `job_runs` row only when it sent at least one call.
 */
export function linkJudgeJob(handler: JobHandler): JobDefinition {
  return { name: 'link-judge', ...JOB_SCHEDULE['link-judge'], recordOnlyWithWork: true, handler }
}

/** A handler that does nothing: the placeholder until a module supplies the real one. */
export const noopJobHandler: JobHandler = async () => ({})
