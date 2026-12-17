/**
 * The composition root: the one place where the real cross-module implementations are bound to the ports of
 * src/ports.ts, plus the startup steps 3 to 8 and the graceful shutdown of deployment.md section 4.
 *
 *   embeddings  = the search module's DynamicEmbeddingRegistry (ADR-0069): the configured providers and models from
 *                 the database with the raw-env overlay (ADR-0066), reloaded when the generation id changes
 *   secrets     = the provider secrets box (lib/secrets.ts, ADR-0067) under SPOOR_SECRETS_KEY / _PREVIOUS
 *   ollama      = the search module's OllamaManager (ADR-0070): probes, pulls, digests; the `embedding-probe` and
 *                 `ollama-pull` jobs and embed-pending's `not_found` hook
 *   jobs        = the jobs module's scheduler (JobsPort: `enqueue` is a nudge)
 *   search      = the search module's SearchService (SearchPort: prepare / index chunks, dedupe)
 *   updates     = the status module's update check (UpdatePort: the newest release, cached; off with SPOOR_UPDATE_CHECK=off)
 *   updater     = the update module's client of the `updater` compose service (UpdaterPort; `NO_UPDATER` without SPOOR_UPDATER_SECRET)
 *
 * The scheduler runs the search module's job functions directly: both modules code against `SearchJobs` and
 * `BatchContext` in src/ports.ts. src/index.ts only reads env, opens the pool and the HTTP server, and calls
 * `createRuntime`, `startup` and `shutdown`; tests drive the same functions.
 */
import { sql } from 'drizzle-orm'
import type { Logger } from 'pino'
import type { Config } from './config.js'
import { SchemaNewerError, StartupError } from './db/migrate.js'
import type { Db } from './lib/db.js'
import type { ServerDeps } from './lib/deps.js'
import { createSecrets, type Secrets } from './lib/secrets.js'
import { bootstrapAdmin } from './modules/auth/index.js'
import { applyCarriedTwoFactor } from './modules/backup/restore-two-factor.js'
import {
  createScheduler,
  embeddingProbeJob,
  ollamaPullJob,
  registerJobs,
  type Scheduler,
  type SchedulerOptions,
} from './modules/jobs/index.js'
import { ensureSharedProject } from './modules/projects/index.js'
import {
  bumpEmbeddingGeneration,
  createSearchModule,
  DynamicEmbeddingRegistry,
  isDynamicRegistry,
  OllamaManager,
  type OllamaManagerOptions,
  type SearchModule,
  seedEmbeddingConfig,
} from './modules/search/index.js'
import { createUpdateChecker } from './modules/status/index.js'
import { createUpdaterClient } from './modules/update/index.js'
import {
  type EmbeddingRegistry,
  NO_UPDATER,
  NoopSearchPort,
  type Ports,
  type UpdatePort,
  type UpdaterPort,
} from './ports.js'
import type { ReadyState } from './types.js'
import { VERSION } from './version.js'

export interface RuntimeBase {
  config: Config
  logger: Logger
  db: Db
}

export interface Runtime {
  deps: ServerDeps
  ports: Ports
  scheduler: Scheduler
  search: SearchModule
  /** The provider secrets box (ADR-0067): one per process, shared by the registry and the config service. */
  secrets: Secrets
  /** The Ollama manager (ADR-0070); the embedding routes call it for probes, pulls and accept-digest. */
  ollama: OllamaManager
}

export interface RuntimeOptions {
  /**
   * Defaults to the `DynamicEmbeddingRegistry` over the database and env (ADR-0069). Tests pass a static fake, or a
   * dynamic registry with a fake fetch.
   */
  embeddings?: EmbeddingRegistry
  /** Scheduler overrides (tests: instance id, fake timers / clock). */
  scheduler?: Partial<Omit<SchedulerOptions, 'db' | 'store' | 'logger' | 'jobs'>>
  /** Defaults to the update check configured by env (`SPOOR_UPDATE_CHECK`, `SPOOR_UPDATE_URL`). */
  updates?: UpdatePort
  /** Defaults to the updater client configured by env (`SPOOR_UPDATER_SECRET`, `SPOOR_UPDATER_URL`). */
  updater?: UpdaterPort
  /** Ollama manager overrides (tests: fetch, lookup, shorter timings). */
  ollama?: Partial<Pick<OllamaManagerOptions, 'fetch' | 'lookup' | 'timings'>>
}

/** Build the ports and the modules that implement them, sharing one SearchService and one scheduler. */
export function createRuntime(base: RuntimeBase, opts: RuntimeOptions = {}): Runtime {
  const secrets = createSecrets({
    current: base.config.SPOOR_SECRETS_KEY,
    previous: base.config.SPOOR_SECRETS_KEY_PREVIOUS,
  })
  // until startup reloads it from the database, the registry serves the env-only snapshot (0.9.1's providers)
  const embeddings =
    opts.embeddings ??
    new DynamicEmbeddingRegistry({ db: base.db, config: base.config, secrets, logger: base.logger })
  const scheduler = createScheduler(base, opts.scheduler)
  // `search` is replaced below: the SearchService reads `deps.ports` lazily, so it may see itself there
  const updates =
    opts.updates ??
    createUpdateChecker({
      enabled: base.config.SPOOR_UPDATE_CHECK === 'on',
      url: base.config.SPOOR_UPDATE_URL,
      currentVersion: VERSION,
      logger: base.logger,
    })
  const secret = base.config.SPOOR_UPDATER_SECRET
  const updater =
    opts.updater ??
    (secret ? createUpdaterClient({ url: base.config.SPOOR_UPDATER_URL, secret }) : NO_UPDATER)
  const ports: Ports = { embeddings, jobs: scheduler, search: new NoopSearchPort(), updates, updater }
  const deps: ServerDeps = { ...base, ports }
  const search = createSearchModule(deps)
  ports.search = search.search
  registerJobs(scheduler, { searchJobs: search.jobs })
  const ollama = new OllamaManager({
    db: base.db,
    logger: base.logger.child({ module: 'ollama' }),
    registry: embeddings,
    secrets,
    health: search.search.health,
    jobs: scheduler,
    holder: scheduler.instanceId,
    ...opts.ollama,
  })
  scheduler.register(embeddingProbeJob((ctx) => ollama.probeJob(ctx)))
  scheduler.register(ollamaPullJob((ctx) => ollama.runPulls(ctx)))
  // a 404 from an Ollama model in embed-pending queues an automatic pull (section 8.2)
  search.queue.onNotFound = (p) => {
    if (p.kind === 'ollama') ollama.onNotFound(p.name, p.model)
  }
  return { deps, ports, scheduler, search, secrets, ollama }
}

export interface StartupOptions {
  /** Step 4: extensions + migrations (index.ts passes `runMigrations`; tests a no-op, global setup ran them). */
  migrate: () => Promise<void>
}

/**
 * Startup steps 3 to 8 (deployment.md section 4). Flips `state` as each gate passes; `/healthz` turns 200
 * only after the default embedding provider is ready and the scheduler has started. Throws on any failure
 * (index.ts retries, then exits non-zero); `state.embedding` is `failed` when the provider was the cause.
 *
 * A database migrated by a newer Spoor (`SchemaNewerError` from step 4) sets `state.schemaNewer` and throws
 * before anything is written: no migration, no seeding, no scheduler. index.ts then keeps serving /healthz
 * and the help page only.
 */
export async function startup(rt: Runtime, state: ReadyState, opts: StartupOptions): Promise<void> {
  const { db, logger } = rt.deps
  await db.execute(sql`SELECT 1`) // step 3
  state.db = 'ok'
  try {
    await opts.migrate() // step 4
  } catch (err) {
    if (err instanceof SchemaNewerError) {
      state.migrations = 'failed'
      state.schemaNewer = true
    }
    throw err
  }
  state.migrations = 'ok'
  const parts = startupParts(rt)
  await carryTwoFactorOver(parts)
  // the embedding config: env rows seeded, then the registry built from the tables (section 6.5 startup order)
  await loadEmbeddingConfig(parts)
  await seedBaseRows(parts)
  // step 7: the default provider is the readiness gate; projects on another tag get an embedding_target
  state.embedding = 'loading'
  const provider = rt.ports.embeddings.defaultProvider
  try {
    await provider.ready()
  } catch (err) {
    state.embedding = 'failed'
    throw err
  }
  state.embedding = 'ok'
  logger.info({ provider: provider.tag }, 'default embedding provider ready')
  await syncTargets(parts)
  // step 8
  await rt.scheduler.start()
  // every process compares the embedding generation id every 15 s (ADR-0069)
  if (isDynamicRegistry(rt.ports.embeddings)) rt.ports.embeddings.start()
  state.ready = true
  logger.info('ready')
  // background work that must not delay readiness (the Ollama startup probe and its pulls, ADR-0070)
  backgroundStartup(rt)
  // the first update check runs in the background, so /admin/status has an answer soon (no-op when off)
  rt.ports.updates.current()
}

/** What the startup steps 5 to 7 need; src/app.ts builds the same from the modules for a full restore. */
export interface StartupParts {
  db: Db
  logger: Logger
  config: Config
  embeddings: EmbeddingRegistry
  scheduler: Scheduler
  syncEmbeddingTargets: () => Promise<readonly unknown[]>
}

const startupParts = (rt: Runtime): StartupParts => ({
  ...rt.deps,
  embeddings: rt.ports.embeddings,
  scheduler: rt.scheduler,
  syncEmbeddingTargets: () => rt.search.jobs.syncEmbeddingTargets(),
})

/**
 * After the migrations, before `_shared` (which needs the default model): seed the env rows and build the
 * registry from the tables (embedding-providers.md sections 6.5 and 7.3). The seed never fails startup; a reload
 * that cannot read the tables does (index.ts retries). `SPOOR_EMBEDDING_DEFAULT` naming a provider that is not
 * configured at all is a StartupError (not retried). A static registry (tests) skips all of this.
 */
async function loadEmbeddingConfig(p: StartupParts, opts: { freshGeneration?: boolean } = {}): Promise<void> {
  const registry = p.embeddings
  if (!isDynamicRegistry(registry)) return
  await seedEmbeddingConfig(p.db, registry.env, p.logger)
  // after a full restore: the restored id may be one another process last read for another config
  if (opts.freshGeneration) await bumpEmbeddingGeneration(p.db)
  await registry.reload()
  const missing = registry.missingEnvDefault()
  if (missing) throw new StartupError(missing)
  p.logger.info(
    { default: registry.defaultProvider.tag, models: registry.list().length },
    'embedding config loaded',
  )
}

/**
 * The Ollama startup probe and its pulls run here, in the background after the scheduler starts, so a slow or
 * absent Ollama never delays readiness (ADR-0070). It never throws; the `embedding-probe` job retries every
 * 5 minutes, so an Ollama that comes up after Spoor is handled too.
 */
function backgroundStartup(rt: Runtime): void {
  void rt.ollama.startupProbe()
}

/**
 * Directly after the migrations, before anybody can log in: the two-factor state a full restore carried over
 * (docs/design/two-factor.md section 8). At a start it finishes a restore whose process died after the commit.
 */
async function carryTwoFactorOver(p: StartupParts): Promise<void> {
  if (await applyCarriedTwoFactor(p.db)) p.logger.info('restore: live two-factor state applied')
}

/** Steps 5 and 6: the `_shared` row, the job_locks rows, the bootstrap admin. */
async function seedBaseRows(p: StartupParts): Promise<void> {
  // step 5: the `_shared` project row with the default provider's tag, and the job_locks rows
  const shared = await ensureSharedProject(p.db, p.embeddings.defaultProvider, p.embeddings)
  if (shared.created) p.logger.info('shared project created')
  await p.scheduler.seed()
  // step 6: StartupError (missing SPOOR_ADMIN_*) is not retried by index.ts
  const boot = await bootstrapAdmin(p.db, p.config)
  if (boot.created) p.logger.info({ email: boot.email }, 'bootstrap instance admin created')
}

/** Step 7's second half: projects on another tag get an embedding_target, and the re-embed job a nudge. */
async function syncTargets(p: StartupParts): Promise<void> {
  const retargeted = await p.syncEmbeddingTargets()
  if (retargeted.length > 0) {
    p.logger.info({ projects: retargeted.length }, 'projects set to re-embed for a new model')
    p.scheduler.enqueue('reembed')
  }
}

/**
 * The startup steps again after a full restore replaced the database (ADR-0039): migrations forward (a dump of
 * an older schema), the live two-factor state, the embedding config (seed, a fresh generation id, reload),
 * `_shared`, the job_locks rows, the bootstrap admin, embedding targets. The provider is ready already, `state`
 * stays ready, and the caller starts the scheduler again.
 */
export async function startupStepsAfterRestore(p: StartupParts, migrate: () => Promise<void>): Promise<void> {
  await migrate()
  await carryTwoFactorOver(p)
  // the restored tables replace the config: seed env rows, a fresh generation id (every process reloads), reload
  await loadEmbeddingConfig(p, { freshGeneration: true })
  await seedBaseRows(p)
  await syncTargets(p)
}

export interface ShutdownOptions {
  /** Stop accepting connections and wait for in-flight requests. */
  closeServer?: () => Promise<void>
  /** Background work that must finish before the pool closes (the import's chunk rebuild). */
  drain?: () => Promise<void>
  /** Close the pool. */
  endPool?: () => Promise<void>
}

/**
 * Graceful shutdown (SIGTERM): stop the HTTP server and the scheduler together (the scheduler aborts running
 * jobs and waits up to 25 s), let background chunk rebuilds finish, then close the pool.
 */
export async function shutdown(rt: Runtime, opts: ShutdownOptions = {}): Promise<void> {
  if (isDynamicRegistry(rt.ports.embeddings)) rt.ports.embeddings.stop()
  await Promise.all([opts.closeServer?.(), rt.scheduler.stop()])
  await opts.drain?.()
  await opts.endPool?.()
}
