import { serve } from '@hono/node-server'
import { createApp, createAppModules } from './app.js'
import { ConfigError, loadConfig } from './config.js'
import { createDb } from './db/client.js'
import { runMigrations, SchemaNewerError, StartupError } from './db/migrate.js'
import { createSecrets } from './lib/secrets.js'
import { createLogger } from './logger.js'
import { createRuntime, shutdown, startup } from './runtime.js'
import { newReadyState } from './types.js'

let config: ReturnType<typeof loadConfig>
try {
  config = loadConfig()
} catch (err) {
  console.error(err instanceof ConfigError ? err.message : err)
  process.exit(1)
}

const logger = createLogger(config.LOG_LEVEL)
// one line, never the key (embedding-providers.md section 9.1)
logger.info(
  createSecrets({
    current: config.SPOOR_SECRETS_KEY,
    previous: config.SPOOR_SECRETS_KEY_PREVIOUS,
  }).describe(),
  'secrets key',
)
const state = newReadyState()
const { pool, db } = createDb(config.DATABASE_URL, config.SPOOR_DB_POOL_MAX)
// real ports: embedding providers, SearchService, scheduler (src/runtime.ts)
const rt = createRuntime({ config, logger, db })
// the embedding admin routes get the runtime's Ollama manager (probe, pulls, accept-digest; 501 without one)
const modules = createAppModules(rt.deps, {
  scheduler: rt.scheduler,
  search: rt.search,
  embedding: { secrets: rt.secrets, ollama: rt.ollama },
})

const app = createApp({
  config,
  logger,
  state,
  ports: rt.ports,
  modules,
  pingDb: () => pool.query('SELECT 1').then(() => true),
})

// deployment.md section 4 step 2: listen immediately, answer 503 `starting` until ready
const server = serve({ fetch: app.fetch, port: config.SPOOR_PORT, hostname: config.SPOOR_HOST }, (info) =>
  logger.info({ port: info.port }, 'listening'),
)

const migrate = () =>
  runMigrations({
    databaseUrl: config.DATABASE_URL,
    migrateUrl: config.DATABASE_MIGRATE_URL,
    migrationsDir: config.SPOOR_MIGRATIONS_DIR,
    log: (m) => logger.info(m),
  })

async function connectedStartup() {
  for (let i = 1; ; i++) {
    try {
      return await startup(rt, state, { migrate })
    } catch (err) {
      if (err instanceof StartupError || i >= 30) throw err
      logger.warn({ attempt: i, err: (err as Error).message }, 'startup step failed, retrying')
      await new Promise((r) => setTimeout(r, 2000))
    }
  }
}

connectedStartup()
  .then(async () => {
    // a full restore a previous process left open: its restore-state.json and the nonce decide (ADR-0039)
    const restore = await modules.backup.restore.resolveAtBoot().catch((err) => {
      logger.warn({ err }, 'restore state unreadable')
      return null
    })
    // Markdown zips a restart put back in the queue (ADR-0041): picked up now, also with SPOOR_JOBS=off;
    // not while another process is still restoring the database
    if (restore?.state !== 'running') modules.transfer.exportTasks.kick()
    // a one-click update a previous process left open: this version or the updater decides how it ended
    await modules.update.service
      .resolveAtBoot()
      .catch((err) => logger.warn({ err }, 'update state unreadable'))
  })
  .catch((err) => {
    if (err instanceof SchemaNewerError) {
      // no exit: a restart loop would hide the reason. /healthz is 503 and every page explains the ways out
      logger.fatal({ applied: err.applied, known: err.known }, err.message)
      return
    }
    state.db = state.db === 'ok' ? 'ok' : 'failed'
    logger.fatal({ err }, 'startup failed')
    process.exit(1)
  })

let stopping = false
function onSignal(signal: string) {
  if (stopping) return
  stopping = true
  logger.info({ signal }, 'shutting down')
  // the scheduler waits up to 25 s for running jobs; compose's stop_grace_period is 40 s
  setTimeout(() => process.exit(1), 35_000).unref()
  modules.mcp.close() // stop the MCP session sweep, close every session
  modules.update.service.close() // a running update stops asking the updater (this is how one ends)
  shutdown(rt, {
    closeServer: () => new Promise<void>((resolve) => server.close(() => resolve())),
    // a running Markdown zip goes back to `queued` (ADR-0041) before the pool closes
    drain: () => modules.transfer.exportTasks.stop(),
    endPool: () => pool.end(),
  })
    .then(() => process.exit(0))
    .catch((err) => {
      logger.error({ err }, 'shutdown failed')
      process.exit(1)
    })
}
process.on('SIGTERM', () => onSignal('SIGTERM'))
process.on('SIGINT', () => onSignal('SIGINT'))
