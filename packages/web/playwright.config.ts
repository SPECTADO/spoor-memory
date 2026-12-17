import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { defineConfig, devices } from '@playwright/test'
import {
  ADMIN,
  BASE_URL,
  E2E_DATABASE_URL,
  PORT,
  TEST_DATABASE_URL,
  TEST_SECRETS_KEY,
  TWO_FACTOR_DATABASE_URL,
  TWO_FACTOR_PORT,
  TWO_FACTOR_URL,
} from './e2e/support/env'

/** One server under test: e2e/support/server.mjs with its own port, database and backup directory. */
const server = (port: number, publicUrl: string, databaseUrl: string, env: Record<string, string> = {}) => ({
  command: 'node e2e/support/server.mjs',
  url: `http://127.0.0.1:${port}/healthz`,
  reuseExistingServer: false,
  timeout: 120_000,
  stdout: 'pipe' as const,
  stderr: 'pipe' as const,
  env: {
    NODE_ENV: 'test',
    LOG_LEVEL: 'warn',
    DATABASE_URL: databaseUrl,
    SPOOR_E2E_ADMIN_DATABASE_URL: TEST_DATABASE_URL,
    SPOOR_PORT: String(port),
    SPOOR_HOST: '127.0.0.1',
    SPOOR_PUBLIC_URL: publicUrl,
    SPOOR_WEB_DIR: resolve(import.meta.dirname, 'dist'),
    SPOOR_ADMIN_EMAIL: ADMIN.email,
    SPOOR_ADMIN_PASSWORD: ADMIN.password,
    SPOOR_ADMIN_NAME: ADMIN.name,
    SPOOR_JOBS: 'on',
    SPOOR_UPDATE_CHECK: 'off', // the e2e server never calls GitHub
    SPOOR_EMBEDDING_DEFAULT: 'local',
    SPOOR_OPENAI_API_KEY: '',
    SPOOR_VOYAGE_API_KEY: '',
    SPOOR_OLLAMA_URL: '',
    SPOOR_TRUST_PROXY: '',
    // a backup directory of this run (server.mjs empties it); pg tools only where installed (CI)
    SPOOR_BACKUP_DIR: resolve(tmpdir(), `spoor-web-e2e-${port}`),
    SPOOR_PG_BIN_DIR: process.env.SPOOR_PG_BIN_DIR ?? '',
    ...env,
  },
})

/**
 * Every spec runs against the BUILT server (packages/server/dist) serving the BUILT SPA (packages/web/dist)
 * on a random port, started by e2e/support/server.mjs on a fresh database of its own with the fake
 * embedding model. `pnpm e2e` at the repo root builds first; the test database must be up (`pnpm test:db:up`).
 * fullstack.spec.ts walks the real stack; two-factor.spec.ts does too, on a second server of its own (why: e2e/support/env.ts);
 * the other specs mock `/api/v1` in the page.
 */
export default defineConfig({
  testDir: './e2e',
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: BASE_URL,
    trace: 'retain-on-failure',
    ...devices['Desktop Chrome'],
  },
  webServer: [
    server(PORT, BASE_URL, E2E_DATABASE_URL),
    server(TWO_FACTOR_PORT, TWO_FACTOR_URL, TWO_FACTOR_DATABASE_URL, { SPOOR_SECRETS_KEY: TEST_SECRETS_KEY }),
  ],
})
