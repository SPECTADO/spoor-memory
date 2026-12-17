// Starts the BUILT server (packages/server/dist) for the Playwright run, serving the built SPA
// (packages/web/dist), exactly like src/index.ts except for the built-in embedding model: the database-backed
// DynamicEmbeddingRegistry (so the admin Embedding page and its routes work, embedding-providers.md section 15)
// builds the deterministic bag-of-words fake of packages/server/test/ports.ts for the `local` model instead of the
// e5 ONNX model (not downloaded in CI). Every other kind (an OpenAI-compatible provider pointing at
// e2e/support/embed-stub.mjs, say) is built as in production.
//
// Env (set by playwright.config.ts): DATABASE_URL (the e2e database, dropped and created here),
// SPOOR_E2E_ADMIN_DATABASE_URL (a database on the same server to run DROP/CREATE from), SPOOR_PORT,
// SPOOR_PUBLIC_URL, SPOOR_ADMIN_EMAIL, SPOOR_ADMIN_PASSWORD, SPOOR_WEB_DIR, SPOOR_BACKUP_DIR (emptied and
// created here; pg tools come from SPOOR_PG_BIN_DIR or PATH, else backups report 'unavailable') and the
// other SPOOR_* settings.
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const serverDir = resolve(here, '../../../server')
const fromServer = createRequire(resolve(serverDir, 'package.json'))
const dist = (p) => pathToFileURL(resolve(serverDir, 'dist', p)).href

function fail(message) {
  console.error(`\n[e2e server] ${message}\n`)
  process.exit(1)
}

for (const [name, f] of [
  ['the built server (packages/server/dist/app.js)', resolve(serverDir, 'dist/app.js')],
  ['the built web app (index.html in SPOOR_WEB_DIR)', resolve(process.env.SPOOR_WEB_DIR ?? '', 'index.html')],
]) {
  if (!existsSync(f)) fail(`${name} does not exist. Run \`pnpm e2e\` (it builds first) or \`pnpm build\`.`)
}

// ---- a fresh database ---------------------------------------------------------------------------------

const pg = fromServer('pg')
const target = new URL(process.env.DATABASE_URL)
const dbName = decodeURIComponent(target.pathname.slice(1))
if (!dbName.endsWith('_test')) fail('refusing to drop the DATABASE_URL database: its name must end in _test.')
const admin = new pg.Client({
  connectionString: process.env.SPOOR_E2E_ADMIN_DATABASE_URL,
  connectionTimeoutMillis: 3000,
})
try {
  await admin.connect()
} catch (err) {
  fail(
    `Test database not reachable (${err.code || err.message || err}). ` +
      'Start it with `pnpm test:db:up` (docker, pgvector, port 55432) or set DATABASE_URL to a pgvector Postgres.',
  )
}
await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
await admin.query(`CREATE DATABASE "${dbName}"`)
await admin.end()

// ---- a fresh backup directory (bundles, export task files) ----------------------------------------------

if (process.env.SPOOR_BACKUP_DIR) {
  rmSync(process.env.SPOOR_BACKUP_DIR, { recursive: true, force: true })
  mkdirSync(process.env.SPOOR_BACKUP_DIR, { recursive: true, mode: 0o700 })
}

// ---- the fake embedding model -------------------------------------------------------------------------

function hash32(s) {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/**
 * The built-in model with the full 0.10 `EmbeddingProvider` port (ports.ts), built from the `local` model row, so
 * its tag is the row's (the registry checks they match).
 */
class FakeEmbeddingProvider {
  name = 'local'
  kind = 'local'
  remote = false
  hostClass = 'builtin'
  maxInputTokens = 512
  batch = { initial: 16, max: 16 }
  coldTimeoutMs = 20_000
  testTimeoutMs = 20_000
  constructor(row) {
    this.model = row.model
    this.variant = row.variant
    this.dims = row.dims
    this.tag = row.tag
  }
  timeoutMs() {
    return 20_000
  }
  async ready() {}
  countTokens(text) {
    return Math.ceil(text.length / 4) + 2
  }
  vector(text) {
    const v = new Float32Array(this.dims)
    for (const w of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) v[hash32(w) % this.dims] += 1
    const n = Math.sqrt(v.reduce((a, x) => a + x * x, 0)) || 1
    return v.map((x) => x / n)
  }
  async embedQuery(text) {
    return this.vector(text)
  }
  async embedPassages(texts) {
    return texts.map((t) => this.vector(t))
  }
}

// ---- the server (src/index.ts with the fake built-in model) ---------------------------------------------

const { serve } = fromServer('@hono/node-server')
const { createApp, createAppModules } = await import(dist('app.js'))
const { loadConfig } = await import(dist('config.js'))
const { createDb } = await import(dist('db/client.js'))
const { runMigrations } = await import(dist('db/migrate.js'))
const { createSecrets } = await import(dist('lib/secrets.js'))
const { createLogger } = await import(dist('logger.js'))
const { createRuntime, startup } = await import(dist('runtime.js'))
const { buildProvider, DynamicEmbeddingRegistry } = await import(dist('modules/search/providers/registry.js'))
const { newReadyState } = await import(dist('types.js'))

const config = loadConfig()
const logger = createLogger(config.LOG_LEVEL)
const state = newReadyState()
const { pool, db } = createDb(config.DATABASE_URL, config.SPOOR_DB_POOL_MAX)
const secrets = createSecrets({
  current: config.SPOOR_SECRETS_KEY,
  previous: config.SPOOR_SECRETS_KEY_PREVIOUS,
})
const embeddings = new DynamicEmbeddingRegistry({
  db,
  config,
  secrets,
  logger,
  build: (input) =>
    input.provider.kind === 'local' ? new FakeEmbeddingProvider(input.model) : buildProvider(input),
})
const rt = createRuntime({ config, logger, db }, { embeddings, scheduler: { instanceId: 'web-e2e' } })
const modules = createAppModules(rt.deps, {
  scheduler: rt.scheduler,
  search: rt.search,
  embedding: { secrets, ollama: rt.ollama },
})
const app = createApp({
  config,
  logger,
  state,
  ports: rt.ports,
  modules,
  pingDb: () => pool.query('SELECT 1').then(() => true),
})
serve({ fetch: app.fetch, port: config.SPOOR_PORT, hostname: config.SPOOR_HOST })
await startup(rt, state, {
  migrate: () => runMigrations({ databaseUrl: config.DATABASE_URL, migrateUrl: config.DATABASE_URL }),
}).catch((err) => fail(`startup failed: ${err?.stack ?? err}`))
await modules.backup.restore.resolveAtBoot()
console.log(`[e2e server] ready on ${config.SPOOR_PUBLIC_URL}`)
