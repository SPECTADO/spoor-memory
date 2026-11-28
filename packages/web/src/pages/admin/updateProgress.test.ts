import { describe, expect, it } from 'vitest'
import type { HealthJson, UpdateRunJson } from '../../api/types'
import {
  DEFAULT_WAIT_MS,
  NO_ANSWER_GRACE_MS,
  noAnswerAt,
  type ProgressInput,
  progressView,
  updateReasonText,
  updateWarningText,
  wantsHealth,
} from './updateProgress'

const T0 = Date.parse('2026-11-28T10:00:00Z')

const run = (over: Partial<UpdateRunJson> = {}): UpdateRunJson => ({
  id: '6f1c1a52-6a0e-4c56-9d0c-0c8d3b8a0001',
  from: '0.9.1',
  to: '0.9.2',
  by: 'Ann',
  state: 'running',
  phase: 'pulling',
  updater_phase: null,
  deadline_at: null,
  backup_id: null,
  started_at: '2026-11-28T10:00:00.000Z',
  finished_at: null,
  error_code: null,
  error: null,
  warnings: [],
  ...over,
})

const health = (over: Partial<HealthJson> = {}): HealthJson => ({
  status: 'ok',
  version: '0.9.2',
  schemaNewer: false,
  ...over,
})

const input = (over: Partial<ProgressInput> = {}): ProgressInput => ({
  run: run(),
  poll: 'ok',
  health: null,
  lastAnswerAt: T0,
  now: T0,
  ...over,
})

const step = (over: Partial<ProgressInput>) => {
  const v = progressView(input(over))
  return v.kind === 'running' ? v.step : v.kind
}

describe('progressView: the steps', () => {
  it('follows the server phases while it answers', () => {
    expect(step({ run: run({ phase: 'pulling' }) })).toBe('downloading')
    expect(step({ run: run({ phase: 'draining' }) })).toBe('backing_up')
    expect(step({ run: run({ phase: 'backing_up' }) })).toBe('backing_up')
    expect(step({ run: run({ phase: 'applying', updater_phase: 'launching' }) })).toBe('restarting')
    expect(step({ run: run({ phase: 'applying', updater_phase: 'stopping' }) })).toBe('restarting')
    expect(step({ run: run({ phase: 'applying', updater_phase: 'waiting' }) })).toBe('checking')
  })

  it('starts with the run it was given, before the first poll answered', () => {
    expect(progressView(input({ poll: 'pending', run: run({ phase: 'backing_up' }) }))).toEqual({
      kind: 'running',
      step: 'backing_up',
      unreachable: false,
    })
  })

  it('reads a server that does not answer as Restarting, whatever phase was read last', () => {
    for (const phase of ['draining', 'backing_up', 'applying'] as const) {
      expect(progressView(input({ poll: 'unreachable', run: run({ phase }) }))).toEqual({
        kind: 'running',
        step: 'restarting',
        unreachable: true,
      })
    }
  })

  it('keeps Downloading through a failed poll: nothing restarts during the download', () => {
    expect(progressView(input({ poll: 'unreachable' }))).toEqual({
      kind: 'running',
      step: 'downloading',
      unreachable: true,
    })
  })

  it('is Checking once /healthz answers with the target version, also while it migrates', () => {
    const applying = run({ phase: 'applying', updater_phase: 'stopping' })
    expect(step({ poll: 'unreachable', run: applying, health: health({ status: 'starting' }) })).toBe(
      'checking',
    )
    expect(step({ poll: 'unreachable', run: applying, health: health() })).toBe('checking')
    // the old version still answering is not the new container
    expect(step({ run: applying, health: health({ version: '0.9.1' }) })).toBe('restarting')
  })
})

describe('progressView: the outcomes', () => {
  it('succeeds when the run says so and the new version is healthy', () => {
    const done = run({ state: 'succeeded', phase: 'applying', updater_phase: 'waiting' })
    expect(progressView(input({ run: done, health: health() })).kind).toBe('succeeded')
    expect(progressView(input({ run: done })).kind).toBe('succeeded')
    // recorded as the new server started, but it is not healthy yet: still checking
    expect(step({ run: done, health: health({ status: 'starting' }) })).toBe('checking')
    // the previous version answers healthy again after a late rollback: failed, whether or not the server
    // ever corrects the run (it cannot when the updater stays away); never an endless "Checking"
    expect(step({ run: done, health: health({ version: '0.9.1' }) })).toBe('failed')
    expect(step({ run: done, health: health({ version: '0.9.1' }), now: T0 + 24 * 3600_000 })).toBe('failed')
    // while it is only starting, it may still be either one
    expect(step({ run: done, health: health({ version: '0.9.1', status: 'starting' }) })).toBe('checking')
  })

  it('fails with the run, and stays failed when the next poll gets no answer', () => {
    const failed = run({ state: 'failed', phase: 'applying', error_code: 'crash_loop' })
    expect(progressView(input({ run: failed })).kind).toBe('failed')
    expect(progressView(input({ run: failed, poll: 'unreachable', now: T0 + 3_600_000 })).kind).toBe('failed')
  })

  it('is the schema-newer outcome from /healthz or from the API answer, before anything else', () => {
    const applying = run({ phase: 'applying' })
    const newer = health({ status: 'unhealthy', version: '0.9.1', schemaNewer: true })
    expect(progressView(input({ run: applying, poll: 'unreachable', health: newer })).kind).toBe(
      'schema_newer',
    )
    expect(progressView(input({ run: applying, poll: 'schema_newer' })).kind).toBe('schema_newer')
    expect(progressView(input({ run: applying, health: newer, now: T0 + 3_600_000 })).kind).toBe(
      'schema_newer',
    )
  })

  it('says the session ended on 401, unless the outcome is already known', () => {
    expect(progressView(input({ poll: 'session_ended' })).kind).toBe('session_ended')
    expect(progressView(input({ poll: 'session_ended', run: run({ state: 'failed' }) })).kind).toBe('failed')
  })
})

describe('progressView: no answer', () => {
  const applying = run({ phase: 'applying', updater_phase: 'stopping' })

  it('gives up 4 minutes after the deadline the updater set', () => {
    const r = run({ ...applying, deadline_at: '2026-11-28T10:10:00.000Z' })
    const limit = Date.parse('2026-11-28T10:10:00.000Z') + NO_ANSWER_GRACE_MS
    const i = input({ run: r, poll: 'unreachable' })
    expect(NO_ANSWER_GRACE_MS).toBe(4 * 60_000)
    expect(noAnswerAt(i)).toBe(limit)
    expect(step({ ...i, now: limit })).toBe('restarting')
    expect(step({ ...i, now: limit + 1 })).toBe('no_answer')
    // a deadline is a deadline, also when something still answers
    expect(step({ ...i, lastAnswerAt: limit, now: limit + 1 })).toBe('no_answer')
  })

  it('counts from the last answer when no deadline is known', () => {
    const i = input({ run: applying, poll: 'unreachable', lastAnswerAt: T0 })
    const limit = T0 + DEFAULT_WAIT_MS + NO_ANSWER_GRACE_MS
    expect(noAnswerAt(i)).toBe(limit)
    expect(step({ ...i, now: limit })).toBe('restarting')
    expect(step({ ...i, now: limit + 1 })).toBe('no_answer')
    // a long migration keeps answering `starting`, which moves the last answer along
    expect(step({ ...i, lastAnswerAt: limit, now: limit + 1, health: health({ status: 'starting' }) })).toBe(
      'checking',
    )
  })

  it('shows the outcome instead as soon as a server answers with one', () => {
    const late = T0 + 3_600_000
    expect(progressView(input({ run: run({ state: 'failed' }), now: late })).kind).toBe('failed')
    expect(progressView(input({ run: run({ state: 'succeeded' }), now: late })).kind).toBe('succeeded')
  })

  it('takes the limits it is given', () => {
    const i = input({ run: applying, poll: 'unreachable', now: T0 + 31 })
    expect(progressView(i, { waitMs: 20, graceMs: 10 }).kind).toBe('no_answer')
    expect(progressView({ ...i, now: T0 + 30 }, { waitMs: 20, graceMs: 10 }).kind).toBe('running')
  })
})

describe('wantsHealth', () => {
  it('asks /healthz once the server may go down, not during the download', () => {
    expect(wantsHealth(run({ phase: 'pulling' }), 'ok')).toBe(false)
    expect(wantsHealth(run({ phase: 'pulling' }), 'unreachable')).toBe(true)
    expect(wantsHealth(run({ phase: 'draining' }), 'ok')).toBe(true)
    expect(wantsHealth(run({ phase: 'applying' }), 'ok')).toBe(true)
    expect(wantsHealth(run({ state: 'succeeded', phase: 'applying' }), 'ok')).toBe(true)
    expect(wantsHealth(run({ state: 'failed', phase: 'applying' }), 'ok')).toBe(false)
  })
})

describe('texts', () => {
  it('explains the refusals an operator can act on, and names an unknown one', () => {
    expect(updateReasonText('tag_not_latest')).toMatch(/":latest" image tag/)
    expect(updateReasonText('repo_not_allowed')).toMatch(/local build/)
    expect(updateReasonText('leftover_previous')).toMatch(/_spoor_prev/)
    expect(updateReasonText('updater_unreachable')).toMatch(/does not answer/)
    expect(updateReasonText('something_new')).toBe('The updater refused the update (something_new).')
  })

  it('explains the warnings of a finished run', () => {
    expect(updateWarningText('updater_not_refreshed')).toMatch(/docker compose up -d/)
    expect(updateWarningText('other')).toBe('other')
  })
})

describe('updateWarningText', () => {
  it('tells what not to run after a rollback that left the tag on the failed release', () => {
    const text = updateWarningText('tag_not_restored')
    expect(text).toContain('Do not run "docker compose up -d" or "docker compose pull"')
    expect(text).toContain('docker tag')
    // pulling is exactly what brings the failed release back: never advised
    expect(text).not.toMatch(/pull or retag/)
  })

  it('says how a leftover previous container bites: the next compose up starts it', () => {
    const text = updateWarningText('previous_not_removed')
    expect(text).toContain('docker rm')
    expect(text).toContain('docker compose up -d')
  })
})
