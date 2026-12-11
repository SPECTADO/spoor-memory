/**
 * Recall eval (docs/design/search-and-digest.md, "Recall eval"): seeds the frozen corpus into a fresh project through
 * the real item service, runs every frozen query through the real search service (the code `spoor_search` calls) and
 * through the prompt-recall service (the code behind the UserPromptSubmit hook), prints the IR metrics per category,
 * writes a results file and compares the headline numbers with the committed baseline.
 *
 *   DATABASE_URL=postgres://.../spoor_eval_test pnpm eval:recall
 *   pnpm eval:recall --provider fake            # deterministic, no model: only the full-text arm means anything
 *   pnpm eval:recall --update-baseline          # after an intended change; commit the baseline file
 *   pnpm eval:recall --tolerance 0.03 --verbose
 *
 * Exit codes: 0 pass, 1 a metric dropped more than the tolerance (or an inactive item was returned, or there is no
 * baseline), 2 the fixture differs from the baseline's or the run could not start.
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { pino } from 'pino'
import { createDb } from '../../src/db/client.js'
import { runMigrations } from '../../src/db/migrate.js'
import type { ServerDeps } from '../../src/lib/deps.js'
import { type Caller, createItemsModule } from '../../src/modules/items/index.js'
import { createSearchModule, LocalE5Provider } from '../../src/modules/search/index.js'
import { type EmbeddingProvider, NO_UPDATER, NO_UPDATES, NoopSearchPort } from '../../src/ports.js'
import { assertTestDatabase, redactUrl, testDatabaseUrl } from '../../test/db-url.js'
import { createAdmin, createProject } from '../../test/factories.js'
import { testConfig } from '../../test/http.js'
import { FakeEmbeddingProvider, MemoryJobsPort, StaticEmbeddingRegistry } from '../../test/ports.js'
import { CORPUS } from './corpus.js'
import {
  falsePositiveRate,
  hitAtK,
  type QueryRun,
  round4,
  type Scores,
  scoreByCategory,
  scoreRuns,
} from './metrics.js'
import { QUERIES } from './queries.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const SEARCH_LIMIT = 10
const RECALL_LIMIT = 5
/** The fake provider has no measured recall floor; this one is only for the plumbing, see the design doc. */
const FAKE_RECALL_MIN_COS = 0.45

// ---- arguments ---------------------------------------------------------------------------------------------

const argv = process.argv.slice(2).filter((a, i) => !(i === 0 && a === '--'))
const { values: flags } = parseArgs({
  args: argv,
  options: {
    provider: { type: 'string', default: 'auto' },
    tolerance: { type: 'string', default: '0.02' },
    'category-tolerance': { type: 'string', default: '0.10' },
    'update-baseline': { type: 'boolean', default: false },
    verbose: { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
})
if (flags.help) {
  console.log(
    [
      'pnpm eval:recall [--provider auto|local|fake] [--tolerance 0.02] [--category-tolerance 0.10]',
      '                 [--update-baseline] [--verbose]',
      '  auto  uses the local e5 model when SPOOR_MODEL_DIR holds it, else the fake provider (and says so)',
      '  local needs SPOOR_MODEL_DIR (see scripts/fetch-model.mjs)',
      '  fake  deterministic bag-of-words vectors: only the full-text arm is meaningful',
    ].join('\n'),
  )
  process.exit(0)
}
const tolerance = Number(flags.tolerance)
const categoryTolerance = Number(flags['category-tolerance'])
if (
  !Number.isFinite(tolerance) ||
  tolerance < 0 ||
  !Number.isFinite(categoryTolerance) ||
  categoryTolerance < 0
) {
  console.error('--tolerance and --category-tolerance must be non-negative numbers')
  process.exit(2)
}

// ---- provider and database -----------------------------------------------------------------------------------

const modelDir = process.env.SPOOR_MODEL_DIR
const modelAvailable = !!modelDir && existsSync(join(modelDir, 'Xenova/multilingual-e5-small/config.json'))
let kind: 'local' | 'fake'
if (flags.provider === 'local') {
  if (!modelAvailable) {
    console.error(
      '--provider local needs SPOOR_MODEL_DIR to hold Xenova/multilingual-e5-small (scripts/fetch-model.mjs)',
    )
    process.exit(2)
  }
  kind = 'local'
} else if (flags.provider === 'fake') kind = 'fake'
else if (flags.provider === 'auto') {
  kind = modelAvailable ? 'local' : 'fake'
  if (kind === 'fake') console.warn('NOTE: no local model (SPOOR_MODEL_DIR); running with the fake provider.')
} else {
  console.error('--provider must be auto, local or fake')
  process.exit(2)
}

const databaseUrl = process.env.DATABASE_URL ?? ''
if (!databaseUrl) {
  console.error(
    'DATABASE_URL is required (a pgvector Postgres whose name ends in _test; the eval adds one project).',
  )
  process.exit(2)
}
assertTestDatabase(testDatabaseUrl())

const provider: EmbeddingProvider =
  kind === 'local'
    ? new LocalE5Provider({ modelDir: modelDir as string, threads: 2 })
    : new FakeEmbeddingProvider()
await provider.ready()
const baselineKey =
  kind === 'fake'
    ? 'fake'
    : provider.tag
        .replace(/[^a-z0-9]+/gi, '-')
        .replace(/^-|-$/g, '')
        .toLowerCase()
const baselinePath = join(HERE, 'baselines', `${baselineKey}.json`)
const resultsPath = join(HERE, 'results', `${baselineKey}.json`)

console.log(`recall eval: ${CORPUS.length} items, ${QUERIES.length} queries, provider ${provider.tag}`)
console.log(`database ${redactUrl(databaseUrl)}`)
await runMigrations({ databaseUrl, migrateUrl: process.env.DATABASE_MIGRATE_URL ?? databaseUrl })
const { db, pool } = createDb(databaseUrl, 5)

const deps: ServerDeps = {
  config: testConfig(),
  logger: pino({ level: 'silent' }),
  db,
  ports: {
    embeddings: new StaticEmbeddingRegistry(provider, []),
    search: new NoopSearchPort(),
    jobs: new MemoryJobsPort(),
    updates: NO_UPDATES,
    updater: NO_UPDATER,
  },
}
const searchMod = createSearchModule(deps)
deps.ports.search = searchMod.search
const { items } = createItemsModule(deps)

// ---- seed -----------------------------------------------------------------------------------------------------

const slug = `eval-recall-${Date.now().toString(36)}`
const admin = await createAdmin(db, { email: `${slug}@example.com` })
const project = await createProject(db, { slug, name: 'Recall eval', embeddingModel: provider.tag })
const ref = { id: project.id, slug, kind: 'project' } as const
const caller = {
  ctx: {
    user: { id: admin.id, email: admin.email, name: admin.name, isAdmin: true, sharedEditor: false },
    project: { ...ref, name: project.name },
    role: 'admin',
    via: 'cookie',
  },
  via: 'web',
  project: ref,
  rights: { item: true, library: true },
} as Caller

const byId = new Map<string, string>() // item id -> corpus key
const byHandle = new Map<string, string>() // handle -> corpus key
const handleOf = new Map<string, string>() // corpus key -> handle
const stateOf = new Map(CORPUS.map((i) => [i.key, i.state ?? 'active']))

let exit = 0
try {
  const t0 = performance.now()
  for (const it of CORPUS) {
    const supersedes = it.supersedes ? handleOf.get(it.supersedes) : undefined
    if (it.supersedes && !supersedes)
      throw new Error(`${it.key}: ${it.supersedes} must come first in the corpus`)
    const res = await items.create(
      caller,
      it.space,
      {
        title: it.title,
        body: it.body,
        tags: it.tags,
        anchors: it.anchors,
        ...(it.space === 'memories' ? { type: it.type ?? 'fact' } : {}),
        ...(it.space === 'decisions' ? { status: 'accepted' as const } : {}),
        ...(supersedes ? { supersedes } : {}),
      },
      { dedupe: 'off' },
    )
    const created = res.item
    if (!created) throw new Error(`${it.key}: not created`)
    if (res.warnings.some((w) => w.code === 'embedding_pending')) {
      throw new Error(`${it.key}: embedding failed (stored as pending); the run would measure full-text only`)
    }
    byId.set(created.id, it.key)
    byHandle.set(created.handle, it.key)
    handleOf.set(it.key, created.handle)
    if (it.state === 'archived') await items.archive(caller, created.handle)
  }
  console.log(`seeded in ${((performance.now() - t0) / 1000).toFixed(1)} s`)
  for (const it of CORPUS) {
    if (it.state === 'superseded' && !CORPUS.some((o) => o.supersedes === it.key)) {
      throw new Error(`${it.key} is marked superseded but nothing supersedes it`)
    }
  }

  // ---- run the queries --------------------------------------------------------------------------------------

  const keyOfId = (id: string) => byId.get(id) ?? `?${id}`
  const keyOfHandle = (h: string) => byHandle.get(h.replace(/~$/, '')) ?? `?${h}`
  const decoys = new Set(CORPUS.filter((i) => i.role !== undefined).map((i) => i.key))
  const runs: QueryRun[] = []
  const recallRuns: { id: string; category: string; keys: string[] }[] = []
  const searchMs: number[] = []
  let leaks = 0
  const leakList: string[] = []
  for (const q of QUERIES) {
    const t = performance.now()
    // the arguments of the MCP spoor_search handler with its defaults
    const res = await searchMod.search.search({
      projectId: project.id,
      query: q.query,
      limit: SEARCH_LIMIT,
      includeShared: false, // the fixture has no shared items; foreign ones would take rank slots
      includeInactive: false,
      tags: [],
      linked: [],
    })
    searchMs.push(performance.now() - t)
    if (res.notes.some((n) => n.startsWith('vector search unavailable'))) {
      throw new Error(`${q.id}: search ran without the vector arm (${res.notes.join('; ')})`)
    }
    const ranked = [...new Set(res.hits.map((h) => keyOfId(h.id)))]
    const rec = await searchMod.recall.recall({
      projectId: project.id,
      query: q.query,
      limit: RECALL_LIMIT,
      ...(kind === 'fake' ? { minCos: FAKE_RECALL_MIN_COS } : {}),
    })
    const recKeys = rec.items.map(keyOfHandle)
    // a key not in the fixture is a foreign item, not a leak
    for (const k of [...ranked, ...recKeys]) {
      if (k.startsWith('?')) throw new Error(`${q.id}: returned an item that is not in the fixture (${k})`)
    }
    for (const [where, keys] of [
      ['search', ranked],
      ['recall', recKeys],
    ] as const) {
      for (const k of keys) {
        if (stateOf.get(k) !== 'active') {
          leaks++
          leakList.push(`${q.id} (${where}): ${k}`)
        }
      }
    }
    runs.push({ id: q.id, category: q.category, ranked, relevant: q.relevant })
    recallRuns.push({ id: q.id, category: q.category, keys: recKeys })
  }

  // ---- metrics ------------------------------------------------------------------------------------------------

  const positive = runs.filter((r) => Object.keys(r.relevant).length > 0)
  const overall = scoreRuns(runs)
  const byCategory = scoreByCategory(runs)
  const negRuns = recallRuns.filter((r) => QUERIES.find((q) => q.id === r.id)?.category === 'negative')
  const searchNeg = runs.filter((r) => Object.keys(r.relevant).length === 0)
  const negatives = {
    n: negRuns.length,
    /** Share of negative queries for which prompt recall (with its cosine floor) returned something. */
    fp_recall: falsePositiveRate(negRuns.map((r) => r.keys.length)),
    /** Mean results of plain search for them; search has no floor, so this is information, not a gate. */
    mean_search_results:
      searchNeg.length === 0 ? 0 : searchNeg.reduce((a, r) => a + r.ranked.length, 0) / searchNeg.length,
  }
  const posRecall = recallRuns.filter((r) => positive.some((p) => p.id === r.id))
  const recallHit =
    posRecall.length === 0
      ? 0
      : posRecall.filter((r) => {
          const rel = QUERIES.find((q) => q.id === r.id)?.relevant ?? {}
          return r.keys.some((k) => (rel[k] ?? 0) > 0)
        }).length / posRecall.length
  const decoyAbove =
    positive.filter((r) => {
      const first = r.ranked.findIndex((k) => (r.relevant[k] ?? 0) > 0)
      const end = first < 0 ? r.ranked.length : first
      return r.ranked.slice(0, end).some((k) => decoys.has(k))
    }).length / Math.max(1, positive.length)
  const diagnostics = {
    inactive_returned: leaks,
    /** Positive queries where a decoy item ranks above the first relevant item (or the answer is missing). */
    decoy_above_first_hit: decoyAbove,
    /** Positive queries where prompt recall (cosine floor, limit 5) returned a relevant item. */
    recall_hit: recallHit,
    search_p50_ms: [...searchMs].sort((a, b) => a - b)[Math.floor(searchMs.length / 2)] ?? 0,
  }

  // ---- print ------------------------------------------------------------------------------------------------------

  const pad = (s: string, n: number) => s.padEnd(n)
  const f = (n: number) => n.toFixed(3)
  const row = (name: string, s: Scores) =>
    `${pad(name, 16)}${pad(String(s.n), 4)}${f(s.hit1)}  ${f(s.hit3)}  ${f(s.hit5)}  ${f(s.mrr)}  ${f(s.ndcg10)}`
  console.log(`\n${pad('category', 16)}${pad('n', 4)}hit@1  hit@3  hit@5  mrr    ndcg@10`)
  for (const [c, s] of Object.entries(byCategory)) console.log(row(c, s))
  console.log(row('OVERALL', overall))
  console.log(
    `\nnegative queries: ${negatives.n}; prompt recall returned something for ${(negatives.fp_recall * 100).toFixed(0)} % ` +
      `(false positives); plain search averages ${negatives.mean_search_results.toFixed(1)} results (no floor)`,
  )
  console.log(
    `inactive items returned: ${leaks}; decoy above first hit: ${(decoyAbove * 100).toFixed(0)} % of queries; ` +
      `recall finds a relevant item: ${(recallHit * 100).toFixed(0)} %; search p50 ${diagnostics.search_p50_ms.toFixed(0)} ms`,
  )
  if (leakList.length > 0) console.log(`LEAKS:\n  ${leakList.join('\n  ')}`)
  const misses = positive.filter((r) => hitAtK(r.ranked, r.relevant, 5) === 0)
  const shown = flags.verbose ? positive : misses
  if (shown.length > 0) {
    console.log(
      flags.verbose
        ? '\nall positive queries (first relevant rank, top 3):'
        : '\nmisses at 5 (top 3 returned):',
    )
    for (const r of shown) {
      const rank = r.ranked.findIndex((k) => (r.relevant[k] ?? 0) > 0) + 1
      const text = QUERIES.find((q) => q.id === r.id)?.query
      console.log(
        `  ${r.id} [${r.category}] rank ${rank || '-'}  "${text}"  -> ${r.ranked.slice(0, 3).join(', ') || '(none)'}`,
      )
    }
  }

  // ---- results and baseline -------------------------------------------------------------------------------------------

  const fixtureHash = createHash('sha256')
    .update(JSON.stringify({ CORPUS, QUERIES }))
    .digest('hex')
    .slice(0, 16)
  const rounded = (s: Scores) =>
    Object.fromEntries(Object.entries(s).map(([k, v]) => [k, round4(v)])) as unknown as Scores
  const firstRank = Object.fromEntries(
    positive.map((r) => [r.id, r.ranked.findIndex((k) => (r.relevant[k] ?? 0) > 0) + 1]),
  )
  const metrics = {
    overall: rounded(overall),
    by_category: Object.fromEntries(Object.entries(byCategory).map(([c, s]) => [c, rounded(s)])),
    negatives: {
      n: negatives.n,
      fp_recall: round4(negatives.fp_recall),
      mean_search_results: round4(negatives.mean_search_results),
    },
    diagnostics: {
      inactive_returned: leaks,
      decoy_above_first_hit: round4(decoyAbove),
      recall_hit: round4(recallHit),
    },
  }
  const meta = {
    format: 1,
    provider: {
      tag: provider.tag,
      kind,
      note:
        kind === 'fake'
          ? 'fake bag-of-words vectors: only the full-text arm is meaningful'
          : 'real local model',
    },
    fixture: { hash: fixtureHash, items: CORPUS.length, queries: QUERIES.length },
    recall_floor: kind === 'fake' ? FAKE_RECALL_MIN_COS : 'measured floor of the model',
  }
  const result = {
    ...meta,
    ...metrics,
    first_relevant_rank: firstRank,
    runs: runs.map((r) => ({
      id: r.id,
      search: r.ranked,
      recall: recallRuns.find((x) => x.id === r.id)?.keys ?? [],
    })),
    search_p50_ms: round4(diagnostics.search_p50_ms),
  }
  await mkdir(dirname(resultsPath), { recursive: true })
  await writeFile(resultsPath, `${JSON.stringify(result, null, 2)}\n`)
  console.log(`\nresults: ${resultsPath}`)

  if (leaks > 0) {
    console.error(`FAIL: ${leaks} superseded or archived item(s) were returned`)
    exit = 1
  }
  if (flags['update-baseline']) {
    await mkdir(dirname(baselinePath), { recursive: true })
    await writeFile(
      baselinePath,
      `${JSON.stringify({ ...meta, ...metrics, first_relevant_rank: firstRank }, null, 2)}\n`,
    )
    console.log(`baseline written: ${baselinePath}`)
  } else if (!existsSync(baselinePath)) {
    console.error(`FAIL: no baseline at ${baselinePath}; run with --update-baseline and commit it`)
    exit = 1
  } else {
    const base = JSON.parse(await readFile(baselinePath, 'utf8')) as typeof metrics &
      typeof meta & { first_relevant_rank: Record<string, number> }
    if (base.fixture.hash !== fixtureHash) {
      console.error(
        `FAIL: the fixture changed (baseline ${base.fixture.hash}, now ${fixtureHash}); the numbers are not comparable. ` +
          'Review the change, then run with --update-baseline.',
      )
      exit = 2
    } else {
      const problems: string[] = []
      const metricKeys = ['hit1', 'hit3', 'hit5', 'mrr', 'ndcg10'] as const
      for (const m of metricKeys) {
        const d = metrics.overall[m] - base.overall[m]
        if (d < -tolerance)
          problems.push(`overall ${m}: ${base.overall[m]} -> ${metrics.overall[m]} (${d.toFixed(4)})`)
      }
      for (const [c, s] of Object.entries(metrics.by_category)) {
        const b = base.by_category[c]
        if (!b) continue
        for (const m of ['mrr', 'ndcg10'] as const) {
          const d = s[m] - b[m]
          if (d < -categoryTolerance) problems.push(`${c} ${m}: ${b[m]} -> ${s[m]} (${d.toFixed(4)})`)
        }
      }
      const fpDelta = metrics.negatives.fp_recall - base.negatives.fp_recall
      if (fpDelta > tolerance) {
        problems.push(
          `negative false-positive rate: ${base.negatives.fp_recall} -> ${metrics.negatives.fp_recall} (+${fpDelta.toFixed(4)})`,
        )
      }
      // one query going from the top 5 to missing is a real regression the averages hide (70 positive queries)
      const guarded = new Set(['exact', 'error-code', 'path'])
      for (const r of positive) {
        if (!guarded.has(r.category)) continue
        const was = base.first_relevant_rank[r.id] ?? 0
        const now = firstRank[r.id] ?? 0
        if (was >= 1 && was <= 5 && (now === 0 || now > 5)) {
          problems.push(
            `${r.id} [${r.category}]: first relevant rank ${was} -> ${now === 0 ? 'not returned' : now}`,
          )
        }
      }
      const recallDelta = metrics.diagnostics.recall_hit - base.diagnostics.recall_hit
      if (recallDelta < -tolerance) {
        problems.push(
          `prompt recall hit rate: ${base.diagnostics.recall_hit} -> ${metrics.diagnostics.recall_hit} (${recallDelta.toFixed(4)})`,
        )
      }
      const moved = Object.entries(firstRank).filter(([id, r]) => base.first_relevant_rank[id] !== r)
      if (moved.length > 0) {
        console.log(
          `\nfirst relevant rank changed for ${moved.length} quer${moved.length === 1 ? 'y' : 'ies'} (0 = not returned):`,
        )
        for (const [id, r] of moved) console.log(`  ${id}: ${base.first_relevant_rank[id]} -> ${r}`)
      }
      if (problems.length > 0) {
        console.error(
          `\nFAIL: below the baseline by more than the tolerance (${tolerance}, per category ${categoryTolerance}):`,
        )
        for (const p of problems) console.error(`  ${p}`)
        exit = Math.max(exit, 1)
      } else console.log(`\nOK: within tolerance ${tolerance} of the baseline ${baselineKey}`)
    }
  }
} finally {
  await pool.end().catch(() => {})
}
process.exit(exit)
