/**
 * The embedding line of the project lists and the project settings picker in a real browser (embedding-providers.md
 * sections 11.3 to 11.5 and 21), `/api/v1` mocked in the page: the project card shows model, provider, dims and
 * one state badge, "Live" counts the active sessions, the admin list filters by model, and pinning a model in
 * the settings warns about the vendor and sends `settings.embedding.model`.
 */
import { expect, type Page, test } from '@playwright/test'

const LOCAL = 'local:Xenova/multilingual-e5-small@q8/384'
const GEMMA = 'ollama:embeddinggemma/768'
const VENDOR = 'openai:text-embedding-3-small/1536'

const listEmbedding = (over: Record<string, unknown> = {}) => ({
  model: LOCAL,
  label: 'multilingual-e5-small',
  provider_label: 'Built-in',
  target: null,
  target_label: null,
  remaining: null,
  target_pending: 0,
  target_total: 0,
  pending: 0,
  parked: 0,
  error: false,
  pinned: false,
  ...over,
})

const listItem = (slug: string, name: string, embedding: Record<string, unknown>) => ({
  slug,
  name,
  description: '',
  role: 'admin',
  counts: { memories: 1, decisions: 0, docs: 0, library: 0, skills: 0 },
  review_total: 0,
  embedding,
})

const enabledModel = (over: Record<string, unknown>) => ({
  tag: LOCAL,
  provider: 'local',
  provider_label: 'Built-in',
  kind: 'local',
  host_class: 'builtin',
  label: 'multilingual-e5-small',
  dims: 384,
  remote: false,
  multilingual: true,
  deprecated: false,
  state: 'ok',
  is_provider_default: true,
  ...over,
})

const project = {
  id: 'p-acme',
  slug: 'acme',
  name: 'Acme',
  description: '',
  kind: 'project',
  role: 'admin',
  can_edit_library: true,
  settings: {
    cleanup: { stale_days: 90, archive_days: 30, observation_days: 14 },
    digest: { default_budget: 1500, decision_window_days: 30 },
    dedupe: { threshold: 0.9, related_min_cos: 0.7, refuse_threshold: null },
    embedding: { provider: 'local' },
    memory: { exclusive: true },
    skills: { optional: [] },
    live: { enabled: true },
  },
  embedding: {
    model: LOCAL,
    target: null,
    remaining: 0,
    target_pending: 0,
    target_total: 0,
    label: 'multilingual-e5-small',
    pinned: false,
    pending: 4,
    parked: 0,
    provider_state: 'ok',
    last_error: null,
  },
  created_at: '2026-11-01T00:00:00Z',
}

async function mockApi(page: Page) {
  const patches: unknown[] = []
  await page.route('**/api/v1/**', async (route) => {
    const url = new URL(route.request().url())
    const key = `${route.request().method()} ${url.pathname}`
    const json = (status: number, body?: unknown) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body ?? {}) })
    switch (key) {
      case 'GET /api/v1/me':
        return json(200, {
          user: { id: 'u1', email: 'ann@example.com', name: 'Ann', is_admin: true, shared_editor: false },
          memberships: [],
        })
      case 'GET /api/v1/projects':
        return json(200, {
          items: [
            listItem('acme', 'Acme', listEmbedding({ pending: 4 })),
            listItem(
              'beta',
              'Beta',
              listEmbedding({
                model: GEMMA,
                label: 'EmbeddingGemma',
                provider_label: 'Ollama',
                pinned: true,
                error: true,
              }),
            ),
          ],
        })
      case 'GET /api/v1/live':
        return json(200, {
          projects: [
            {
              slug: 'acme',
              name: 'Acme',
              live: {
                enabled: true,
                now: '2026-11-30T10:00:00Z',
                timeout_s: 120,
                live_count: 2,
                working_count: 1,
                sessions: [],
              },
            },
          ],
        })
      case 'GET /api/v1/projects/acme':
        return json(200, project)
      case 'PATCH /api/v1/projects/acme':
        patches.push(route.request().postDataJSON())
        return json(200, project)
      case 'GET /api/v1/projects/acme/jobs':
        return json(200, { embedding: { ...project.embedding, providers_enabled: [] }, runs: [] })
      case 'GET /api/v1/projects/acme/review':
        return json(200, { counts: { stale: 0, archived: 0, expiring: 0, conflicts: 0, push_conflicts: 0 } })
      case 'GET /api/v1/embedding/models/enabled':
        return json(200, {
          default: LOCAL,
          models: [
            enabledModel({}),
            enabledModel({
              tag: VENDOR,
              provider: 'openai',
              provider_label: 'OpenAI',
              kind: 'openai',
              host_class: 'vendor',
              label: 'text-embedding-3-small',
              dims: 1536,
              remote: true,
            }),
          ],
        })
      default:
        return json(404, { error: 'not_found', request_id: 'r' })
    }
  })
  return { patches }
}

test('project cards show the model line, one state badge and the Live count', async ({ page }) => {
  await mockApi(page)
  await page.goto('/projects')
  const acme = page.locator('article', { has: page.getByRole('link', { name: 'Acme', exact: true }) })
  await expect(acme.getByText('multilingual-e5-small · Built-in · 384')).toBeVisible()
  await expect(acme.getByText('4 pending')).toBeVisible()
  const beta = page.locator('article', { has: page.getByRole('link', { name: 'Beta', exact: true }) })
  await expect(beta.getByText('EmbeddingGemma · Ollama · 768')).toBeVisible()
  await expect(beta.getByText('failing')).toBeVisible()
  const live = page.getByRole('link', { name: 'Live sessions: 2 active' })
  await expect(live).toHaveAttribute('href', '/live')
})

test('the admin projects list shows model and state, and filters by model', async ({ page }) => {
  await mockApi(page)
  await page.goto(`/admin/projects?model=${encodeURIComponent(GEMMA)}`)
  const table = page.getByRole('table', { name: 'Projects' })
  await expect(table.getByRole('link', { name: 'Beta', exact: true })).toBeVisible()
  await expect(table.getByRole('link', { name: 'Acme', exact: true })).toHaveCount(0)
  await expect(table.getByText('pinned')).toBeVisible()
  await page.getByRole('button', { name: 'Show all' }).click()
  await expect(table.getByRole('link', { name: 'Acme', exact: true })).toBeVisible()
  await expect(table.getByText('4 pending')).toBeVisible()
})

test('pinning a vendor model in the settings warns and sends the model', async ({ page }) => {
  const { patches } = await mockApi(page)
  await page.goto('/projects/acme/settings')
  const panel = page.getByRole('region', { name: 'Embedding' })
  await expect(panel.getByText('4 chunks waiting for embeddings.')).toBeVisible()
  await panel.getByLabel('Model').selectOption(`m:${VENDOR}`)
  await expect(panel.getByText(/will be sent to OpenAI \(a vendor service\)/)).toBeVisible()
  await panel.getByRole('button', { name: 'Save model' }).click()
  await expect
    .poll(() => patches)
    .toEqual([{ settings: { embedding: { provider: 'openai', model: VENDOR } } }])
})
