import { describe, expect, it } from 'vitest'
import { embedPendingError, embedPendingHandler } from './search-jobs.js'
import { type JobContext, JobError, type JobStats } from './types.js'

/** Runs the handler with a fake context; returns whether it marked work and its result or error. */
async function runWith(stats: JobStats) {
  let marked = false
  const ctx = {
    markWork: async () => {
      marked = true
    },
  } as unknown as JobContext
  const handler = embedPendingHandler({ embedPending: async () => stats })
  const result = await handler(ctx).catch((e: unknown) => e)
  return { marked, result }
}

const base = {
  embedded: 0,
  requests: 0,
  failed: 0,
  parked: 0,
  timeouts: 0,
  systemic: 0,
  remaining: 0,
  by_tag: {},
  provider_errors: {},
  skipped_tags: [],
  backoff_tags: [],
}

describe('embedPendingHandler (embedding-providers.md section 3.7)', () => {
  it('a run that only skipped tags in backoff writes no row', async () => {
    const { marked, result } = await runWith({ ...base, backoff_tags: ['ollama:m/768'] })
    expect(marked).toBe(false)
    expect(result).toMatchObject({ backoff_tags: ['ollama:m/768'] })
  })

  it('marks work on embedded, failed, systemic, remaining and provider errors', async () => {
    for (const extra of [
      { embedded: 3 },
      { failed: 1 },
      { systemic: 1, provider_errors: { t: 'bad_input: x' } },
      { remaining: 5 },
      { provider_errors: { t: 'unreachable: connection refused' } },
    ]) {
      expect((await runWith({ ...base, ...extra })).marked).toBe(true)
    }
  })

  it('fails the run only when nothing was embedded and a provider-level or systemic failure happened', async () => {
    const down = await runWith({
      ...base,
      provider_errors: { 'ollama:embeddinggemma/768': 'unreachable: connection refused' },
    })
    expect(down.result).toBeInstanceOf(JobError)
    expect((down.result as JobError).message).toBe(
      'embedding failed: ollama:embeddinggemma/768: unreachable: connection refused',
    )
    expect((down.result as JobError).stats).toMatchObject({ provider_errors: expect.any(Object) })

    // something was embedded: the run is ok even with another tag down
    const partial = await runWith({ ...base, embedded: 4, provider_errors: { t: 'auth: invalid key' } })
    expect(partial.result).not.toBeInstanceOf(JobError)
  })

  it('stays ok for chunk-only failures (a poison chunk must not paint the job red)', async () => {
    const r = await runWith({ ...base, failed: 2, parked: 1 })
    expect(r.marked).toBe(true)
    expect(r.result).not.toBeInstanceOf(Error)
    expect(embedPendingError({ ...base, failed: 2 })).toBeNull()
  })
})
