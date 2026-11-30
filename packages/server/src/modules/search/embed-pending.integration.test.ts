/**
 * The embedding queue against the real Postgres test database (docs/design/embedding-providers.md sections 3 and
 * 15): the 0.9.1 head-of-line block (the reported bug: "Ollama embeddings stay pending forever"), partial
 * successes, parking, systemic failures, the health table, the run recording through the real scheduler, and the
 * inline write path skipping a model that backs off. Time is moved by writing `embed_next_at` and
 * `backoff_until` directly.
 */
import { sql } from 'drizzle-orm'
import { pino } from 'pino'
import { describe, expect, it } from 'vitest'
import { testDb } from '../../../test/db.js'
import { createItem, createProject } from '../../../test/factories.js'
import { testConfig } from '../../../test/http.js'
import { FakeEmbeddingProvider, MemoryJobsPort, StaticEmbeddingRegistry } from '../../../test/ports.js'
import { withTx } from '../../lib/db.js'
import type { ServerDeps } from '../../lib/deps.js'
import {
  type EmbeddingProvider,
  type EmbedOptions,
  NO_UPDATER,
  NO_UPDATES,
  NoopSearchPort,
} from '../../ports.js'
import { createScheduler } from '../jobs/index.js'
import { createSearchModule } from './index.js'
import { ProviderError } from './providers/errors.js'

const db = () => testDb()

/**
 * A fake provider with a script per request: `hang` never answers (the queue's timeout must end it, and the
 * provider keeps "computing"), `fail` throws the given error.
 */
class ScriptedFake extends FakeEmbeddingProvider {
  behave: (texts: string[]) => 'ok' | 'hang' | ProviderError = () => 'ok'

  override async embedPassages(texts: string[], _opts: EmbedOptions = {}): Promise<Float32Array[]> {
    const what = this.behave(texts)
    if (what === 'hang') {
      this.calls.push({ kind: 'passages', count: texts.length })
      return new Promise(() => {}) // ignores the signal on purpose
    }
    if (what instanceof ProviderError) {
      this.calls.push({ kind: 'passages', count: texts.length })
      throw what
    }
    return super.embedPassages(texts)
  }
}

function setup(providers: EmbeddingProvider[]) {
  const [first, ...rest] = providers
  const deps: ServerDeps = {
    config: testConfig(),
    logger: pino({ level: 'silent' }),
    db: db(),
    ports: {
      embeddings: new StaticEmbeddingRegistry(first as EmbeddingProvider, rest),
      search: new NoopSearchPort(),
      jobs: new MemoryJobsPort(),
      updates: NO_UPDATES,
      updater: NO_UPDATER,
    },
  }
  const mod = createSearchModule(deps)
  deps.ports.search = mod.search
  return { deps, mod }
}

/** `n` items of a project with one pending chunk each (what an import writes), in id order `<prefix>0`, ... */
async function pendingItems(projectId: string, tag: string, dims: number, prefix: string, n: number) {
  for (let i = 0; i < n; i++) {
    const item = await createItem(db(), { projectId, title: `${prefix}${i}`, body: '' })
    await db().execute(sql`INSERT INTO chunks (item_id, project_id, space, ordinal, item_revision, text, model, dims)
      VALUES (${item.id}, ${projectId}, 'memories', 0, 1, ${`${prefix}${i}`}, ${tag}, ${dims})`)
  }
}

async function chunkState(tag: string) {
  const res = await db().execute<{
    text: string
    embedded: boolean
    attempts: number
    parked: boolean
    error: string | null
  }>(sql`
    SELECT text, embedding IS NOT NULL AS embedded, embed_attempts AS attempts,
           embed_next_at = 'infinity' AS parked, embed_error AS error
    FROM chunks WHERE model = ${tag} ORDER BY id`)
  return res.rows
}

async function health(tag: string) {
  const res = await db().execute<{
    last_error_kind: string | null
    last_error_level: string | null
    last_error: string | null
    consecutive_failures: number
    backing_off: boolean
    last_ok: boolean
    batch_size: number | null
  }>(sql`
    SELECT last_error_kind, last_error_level, last_error, consecutive_failures,
           coalesce(backoff_until > now(), false) AS backing_off, last_ok_at IS NOT NULL AS last_ok, batch_size
    FROM embedding_model_health WHERE tag = ${tag}`)
  return res.rows[0]
}

/** Time passes: every backoff and every chunk wait is over. */
async function timePasses() {
  await db().execute(sql`UPDATE embedding_model_health SET backoff_until = now() - interval '1 second'`)
  await db().execute(sql`UPDATE chunks SET embed_next_at = now() - interval '1 second'
    WHERE embedding IS NULL AND embed_next_at > now() AND embed_next_at <> 'infinity'`)
}

describe('embed-pending: the head-of-line block of 0.9.1 (the reported bug)', () => {
  it('a head batch that always times out does not stop later chunks; timed-out rows keep 0 attempts', async () => {
    // the oldest chunk makes every request it is in hang: in 0.9.1 the same lowest-id batch was read and thrown
    // away every minute, and no later chunk of the tag was ever embedded
    const slow = new ScriptedFake({
      model: 'fake/slow',
      dims: 4,
      timeoutMs: 60,
      batch: { initial: 8, max: 8 },
    })
    slow.behave = (texts) => (texts.includes('h0') ? 'hang' : 'ok')
    const other = new FakeEmbeddingProvider({ model: 'fake/other', dims: 4 })
    const { mod } = setup([slow, other])
    const p = await createProject(db(), { embeddingModel: slow.tag })
    await pendingItems(p.id, slow.tag, 4, 'h', 20)
    await pendingItems(p.id, other.tag, 4, 'o', 5)

    // run 1: the head batch times out (never bisected); the other tag still embeds
    const first = await mod.jobs.embedPending()
    expect(first).toMatchObject({ timeouts: 1, failed: 0, systemic: 0 })
    expect((await chunkState(other.tag)).every((r) => r.embedded)).toBe(true)
    expect((await chunkState(slow.tag)).every((r) => !r.embedded && r.attempts === 0)).toBe(true)

    // runs 2 to 4: the batch halves (4, 2, 1); a lone head row timing out with nothing proven is not blamed,
    // only moved behind the others
    for (let i = 0; i < 3; i++) await mod.jobs.embedPending()
    const head = (await chunkState(slow.tag))[0]
    expect(head).toMatchObject({ text: 'h0', embedded: false, attempts: 0 })
    expect(head?.error).toMatch(/^timeout: no answer within/)

    // run 5: the chunks behind the head are embedded, the batch grows again after fast successes, and every
    // successful request is kept even when a later one (that met the head again) times out
    const fifth = await mod.jobs.embedPending()
    expect(fifth.embedded).toBeGreaterThan(10)
    // run 6: the rest; the head comes back alone after the others, and with a success proven in that run, its
    // timeout now counts against it
    await mod.jobs.embedPending()
    const rows = await chunkState(slow.tag)
    expect(rows.filter((r) => r.embedded)).toHaveLength(19)
    expect(rows[0]).toMatchObject({ text: 'h0', embedded: false, attempts: 1 })
    expect(await health(slow.tag)).toMatchObject({ last_ok: true, backing_off: false })
  })

  it('a head batch that always fails is bisected: the poison chunk is parked after 8 blamed failures', async () => {
    const fake = new ScriptedFake({ model: 'fake/poison', dims: 4, batch: { initial: 16, max: 16 } })
    fake.behave = (texts) =>
      texts.includes('p0') ? new ProviderError('server', 'boom', { status: 500 }) : 'ok'
    const { mod } = setup([fake])
    const p = await createProject(db(), { embeddingModel: fake.tag })
    await pendingItems(p.id, fake.tag, 4, 'p', 40)

    const first = await mod.jobs.embedPending()
    expect(first).toMatchObject({ embedded: 39, failed: 1, parked: 0, systemic: 0 })
    expect((await chunkState(fake.tag))[0]).toMatchObject({
      attempts: 1,
      error: 'server: boom',
      parked: false,
    })

    for (let i = 2; i <= 8; i++) {
      await timePasses()
      // the poison chunk is the only due row: the probe text proves the model works, so it is still blamed
      const stats = await mod.jobs.embedPending()
      expect(stats).toMatchObject({ failed: 1, parked: i === 8 ? 1 : 0, systemic: 0 })
    }
    expect((await chunkState(fake.tag))[0]).toMatchObject({ text: 'p0', attempts: 8, parked: true })
    // a parked chunk is not read again, and is not "remaining"
    await timePasses()
    const after = await mod.jobs.embedPending()
    expect(after).toMatchObject({ requests: 0, remaining: 0 })
    expect(await health(fake.tag)).toMatchObject({ last_error_level: 'chunk', backing_off: false })
  })

  it('parked rows are never read by the due query (10,000 parked rows)', async () => {
    const fake = new FakeEmbeddingProvider({ model: 'fake/parked', dims: 4 })
    const p = await createProject(db(), { embeddingModel: fake.tag })
    const item = await createItem(db(), { projectId: p.id, title: 'Parked' })
    await db().execute(sql`
      INSERT INTO chunks (item_id, project_id, space, ordinal, item_revision, text, model, dims, embed_attempts,
                          embed_next_at)
      SELECT ${item.id}, ${p.id}, 'memories', g, 1, 'x', ${fake.tag}, 4, 8, 'infinity'
      FROM generate_series(0, 9999) g`)
    await db().execute(sql`ANALYZE chunks`)
    const plan = await db().execute<{ 'QUERY PLAN': unknown }>(sql`
      EXPLAIN (ANALYZE, FORMAT JSON) SELECT id, text FROM chunks
      WHERE embedding IS NULL AND model = ${fake.tag} AND embed_next_at <= now()
      ORDER BY embed_next_at, id LIMIT 16`)
    const text = JSON.stringify(plan.rows[0]?.['QUERY PLAN'])
    expect(text).toContain('chunks_pending_idx')
    expect(text).not.toMatch(/"Rows Removed by Filter":\s*[1-9]/)
    const due = await db().execute<{ tags: string[] }>(sql`
      SELECT coalesce(array_agg(DISTINCT model), '{}') AS tags FROM chunks
      WHERE embedding IS NULL AND embed_next_at <= now()`)
    expect(due.rows[0]?.tags).toEqual([])
  })
})

describe('embed-pending: failures that are not the chunks fault', () => {
  it('a request that fails for every input backs the model off (systemic) and blames no chunk', async () => {
    const fake = new ScriptedFake({ model: 'fake/format', dims: 4 })
    fake.behave = () => new ProviderError('bad_input', 'unknown field encoding_format', { status: 400 })
    const { mod } = setup([fake])
    const p = await createProject(db(), { embeddingModel: fake.tag })
    await pendingItems(p.id, fake.tag, 4, 's', 16)
    const stats = await mod.jobs.embedPending()
    expect(stats).toMatchObject({ embedded: 0, failed: 0, systemic: 1 })
    expect((await chunkState(fake.tag)).every((r) => r.attempts === 0 && !r.parked)).toBe(true)
    expect(await health(fake.tag)).toMatchObject({
      last_error_kind: 'bad_input',
      last_error_level: 'systemic',
      last_error: 'bad_input: unknown field encoding_format',
      consecutive_failures: 1,
      backing_off: true,
    })
    // backing off: the next run skips the tag without a request
    const next = await mod.jobs.embedPending()
    expect(next).toMatchObject({ requests: 0, backoff_tags: [fake.tag], remaining: 0 })
  })

  it('a provider that is down backs off; consecutive failures grow the backoff; a success clears it', async () => {
    const fake = new ScriptedFake({ model: 'fake/down', dims: 4 })
    fake.behave = () => new ProviderError('unreachable', 'connection refused')
    const { mod } = setup([fake])
    const p = await createProject(db(), { embeddingModel: fake.tag })
    await pendingItems(p.id, fake.tag, 4, 'd', 3)
    await mod.jobs.embedPending()
    await timePasses()
    await mod.jobs.embedPending()
    const backoff = await db().execute<{ minutes: number }>(sql`
      SELECT round(extract(epoch FROM backoff_until - now()) / 60)::int AS minutes
      FROM embedding_model_health WHERE tag = ${fake.tag}`)
    expect(backoff.rows[0]?.minutes).toBe(2) // 2^(2-1) minutes after the 2nd consecutive failure
    expect(await health(fake.tag)).toMatchObject({ consecutive_failures: 2, last_error_level: 'provider' })
    expect((await chunkState(fake.tag)).every((r) => r.attempts === 0)).toBe(true)

    fake.behave = () => 'ok'
    await timePasses()
    expect((await mod.jobs.embedPending()).embedded).toBe(3)
    expect(await health(fake.tag)).toMatchObject({
      consecutive_failures: 0,
      backing_off: false,
      last_ok: true,
    })
  })
})

describe('embed-pending through the scheduler: run recording (section 3.7)', () => {
  it('a failing run records a job_runs row with status error; a run that only skipped backoff tags writes none', async () => {
    const fake = new ScriptedFake({ model: 'fake/recorded', dims: 4 })
    fake.behave = () => new ProviderError('unreachable', 'connection refused')
    const { deps, mod } = setup([fake])
    const scheduler = createScheduler(
      { db: deps.db, logger: deps.logger, config: { SPOOR_JOBS: 'on' } },
      { searchJobs: mod.jobs },
    )
    const p = await createProject(db(), { embeddingModel: fake.tag })
    await pendingItems(p.id, fake.tag, 4, 'r', 2)

    expect(await scheduler.runNow('embed-pending')).toEqual({ started: true })
    await scheduler.idle()
    const runs = async () =>
      (
        await db().execute<{ status: string; error: string | null; stats: Record<string, unknown> }>(sql`
          SELECT status, error, stats FROM job_runs WHERE name = 'embed-pending' ORDER BY id`)
      ).rows
    const [run] = await runs()
    expect(run).toMatchObject({
      status: 'error',
      error: `embedding failed: ${fake.tag}: unreachable: connection refused`,
      stats: { embedded: 0, provider_errors: { [fake.tag]: 'unreachable: connection refused' } },
    })
    const lock = await db().execute<{ last_status: string; last_error: string | null }>(
      sql`SELECT last_status, last_error FROM job_locks WHERE name = 'embed-pending'`,
    )
    expect(lock.rows[0]?.last_status).toBe('error')

    // the model backs off: the next run only skips it, and writes no row
    expect(await scheduler.runNow('embed-pending')).toEqual({ started: true })
    await scheduler.idle()
    expect(await runs()).toHaveLength(1)

    // a blamed or parked chunk does not paint the job red
    fake.behave = (texts) =>
      texts.includes('r0') ? new ProviderError('bad_input', 'bad', { status: 400 }) : 'ok'
    await timePasses()
    expect(await scheduler.runNow('embed-pending')).toEqual({ started: true })
    await scheduler.idle()
    const all = await runs()
    expect(all).toHaveLength(2)
    expect(all[1]).toMatchObject({ status: 'ok', stats: { embedded: 1, failed: 1 } })
    await scheduler.stop()
  })
})

describe('the inline write path', () => {
  it('skips a model that backs off and stores pending chunks at once; an inline failure sets no backoff', async () => {
    const fake = new ScriptedFake({ model: 'fake/inline', dims: 4 })
    const { mod } = setup([fake])
    const p = await createProject(db(), { embeddingModel: fake.tag })
    const write = async (title: string) => {
      const item = await createItem(db(), { projectId: p.id, title })
      const prepared = await mod.search.prepareChunks({
        projectId: p.id,
        space: item.space,
        title,
        tags: [],
        body: '',
      })
      await withTx(db(), (tx) =>
        mod.search.indexItemChunks(
          tx,
          { id: item.id, projectId: p.id, space: item.space, revision: item.revision },
          prepared,
        ),
      )
      return prepared
    }
    // an inline failure updates last_error only
    fake.behave = () => new ProviderError('server', 'boom', { status: 500 })
    expect((await write('First')).pending).toBe(true)
    expect(await health(fake.tag)).toMatchObject({ last_error: 'server: boom', backing_off: false })

    // the job backs the model off; the write path no longer calls it
    await db().execute(sql`UPDATE embedding_model_health SET backoff_until = now() + interval '5 minutes'
      WHERE tag = ${fake.tag}`)
    mod.search.health.invalidate()
    const calls = fake.calls.length
    fake.behave = () => 'ok'
    const second = await write('Second')
    expect(second.pending).toBe(true)
    expect(fake.calls.length).toBe(calls)
    // the pending chunks carry the model's dims and are due at once (-infinity), ahead of re-embed rows
    const rows = await db().execute<{ dims: number; fresh: boolean }>(sql`
      SELECT dims, embed_next_at = '-infinity' AS fresh FROM chunks WHERE model = ${fake.tag}`)
    expect(rows.rows.every((r) => r.dims === 4 && r.fresh)).toBe(true)

    // an inline success clears the backoff
    await db().execute(sql`UPDATE embedding_model_health SET backoff_until = NULL WHERE tag = ${fake.tag}`)
    mod.search.health.invalidate()
    expect((await write('Third')).pending).toBe(false)
    expect(await health(fake.tag)).toMatchObject({ last_ok: true, backing_off: false })
  })
})
