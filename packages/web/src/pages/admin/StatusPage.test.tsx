import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import {
  GEMMA_TAG,
  healthFixture,
  LOCAL_TAG,
  ollamaProviderFixture,
  pullFixture,
  statusEmbeddingFixture,
} from '../../test/embeddingFixtures'
import { apiError, meFixture, mockApi, type Reply, renderApp } from '../../test/utils'
import { bytes } from './StatusPage'

const status = {
  instance: {
    version: '0.6.1',
    public_url: 'https://spoor.example',
    started_at: '2026-11-10T08:00:00Z',
    uptime_s: 3_700,
    node: 'v24.1.0',
    platform: 'linux/x64',
    hostname: 'spoor-app',
    jobs_enabled: true,
  },
  embedding: {
    default: {
      name: 'local',
      model: 'Xenova/multilingual-e5-small',
      variant: 'q8',
      dims: 384,
      tag: 'local:Xenova/multilingual-e5-small@q8/384',
      max_input_tokens: 512,
    },
    providers: [{ id: 'local', kind: 'local', enabled: true, state: 'ok', status: null }],
    local_threads: 2,
    chunks: [{ model: 'local:Xenova/multilingual-e5-small@q8/384', dims: 384, chunks: 1234, pending: 3 }],
    projects_by_model: [{ model: 'local:Xenova/multilingual-e5-small@q8/384', projects: 4, reembedding: 0 }],
  },
  records: {
    projects: 3,
    users: 5,
    users_active: 4,
    memberships: 9,
    tokens_active: 6,
    web_sessions: 2,
    items: { memories: { active: 40, stale: 2 }, decisions: { active: 7 } },
    items_total: 49,
    revisions: 80,
    edges: 12,
    chunks: 1234,
    chunks_pending: 3,
    audit_rows: 300,
    request_log_rows: 900,
    job_runs: 50,
  },
  database: {
    version: '17.6',
    name: 'spoor',
    size_bytes: 25 * 1024 * 1024,
    connections: 7,
    extensions: [{ name: 'vector', version: '0.8.1' }],
    tables: [{ name: 'chunks', bytes: 10 * 1024 * 1024, rows_estimate: 1234 }],
    pool: { max: 10, total: 3, idle: 2, waiting: 0 },
  },
  runtime: {
    rss_bytes: 300 * 1024 * 1024,
    heap_used_bytes: 80 * 1024 * 1024,
    heap_total_bytes: 120 * 1024 * 1024,
    external_bytes: 5 * 1024 * 1024,
    load_avg: [0.5, 0.4, 0.3],
    cpus: 4,
    system_memory_bytes: 8 * 1024 ** 3,
    system_free_bytes: 2 * 1024 ** 3,
    mcp_sessions: 1,
  },
  update: null as null | { latest: string; available: boolean; url: string },
}
const NOTES = 'https://github.com/SPECTADO/spoor-memory/releases/tag/v0.7.0'

describe('AdminStatusPage', () => {
  it('shows the embedding model, record counts and database size', async () => {
    mockApi({
      'GET /api/v1/me': [200, meFixture({ is_admin: true })],
      'GET /api/v1/status': [200, status],
    })
    renderApp('/admin/status')
    const embedding = await screen.findByRole('region', { name: 'Embedding' })
    expect(within(embedding).getByText('Xenova/multilingual-e5-small')).toBeInTheDocument()
    expect(within(embedding).getByText('3 chunks')).toBeInTheDocument()
    const db = screen.getByRole('region', { name: 'Database' })
    expect(within(db).getByText('25 MB')).toBeInTheDocument()
    const records = screen.getByRole('region', { name: 'Records' })
    expect(within(records).getByText('4 active of 5')).toBeInTheDocument()
    expect(screen.getByRole('table', { name: 'Table sizes' })).toHaveTextContent('10 MB')
  })

  it('lists every space in the items table, also one without items', async () => {
    mockApi({
      'GET /api/v1/me': [200, meFixture({ is_admin: true })],
      'GET /api/v1/status': [200, status],
    })
    renderApp('/admin/status')
    const table = await screen.findByRole('table', { name: 'Items by space and lifecycle' })
    const spaces = within(table)
      .getAllByRole('row')
      .slice(1)
      .map((r) => within(r).getAllByRole('cell')[0]?.textContent)
    expect(spaces).toEqual(['memories', 'decisions', 'docs', 'library', 'skills'])
  })

  it('shows the latest release next to the version, and links it when it is newer', async () => {
    mockApi({
      'GET /api/v1/me': [200, meFixture({ is_admin: true })],
      'GET /api/v1/status': [200, { ...status, update: { latest: '0.7.0', available: true, url: NOTES } }],
    })
    renderApp('/admin/status')
    const install = await screen.findByRole('region', { name: 'Installation' })
    expect(within(install).getByRole('link', { name: '0.6.1' })).toHaveAttribute(
      'href',
      'https://github.com/SPECTADO/spoor-memory/releases/tag/v0.6.1',
    )
    expect(within(install).getByRole('link', { name: 'Update available: 0.7.0' })).toHaveAttribute(
      'href',
      NOTES,
    )
  })

  it('says "latest" when the server is current, and nothing when the check has no answer', async () => {
    mockApi({
      'GET /api/v1/me': [200, meFixture({ is_admin: true })],
      'GET /api/v1/status': [200, { ...status, update: { latest: '0.6.1', available: false, url: NOTES } }],
    })
    const { unmount } = renderApp('/admin/status')
    const install = await screen.findByRole('region', { name: 'Installation' })
    expect(install).toHaveTextContent('0.6.1 · latest 0.6.1')
    expect(within(install).queryByText(/Update available/)).not.toBeInTheDocument()
    unmount()
    mockApi({
      'GET /api/v1/me': [200, meFixture({ is_admin: true })],
      'GET /api/v1/status': [200, status],
    })
    renderApp('/admin/status')
    const plain = await screen.findByRole('region', { name: 'Installation' })
    expect(plain).not.toHaveTextContent('latest')
  })

  it('warns when scheduled backups are on and the last good one is overdue', async () => {
    const backups = (overdue: boolean, enabled: boolean) => ({
      status: { available: true, overdue, last_good_at: '2026-11-01T03:00:00Z', running: null },
      settings: { enabled },
      items: [],
    })
    mockApi({
      'GET /api/v1/me': [200, meFixture({ is_admin: true })],
      'GET /api/v1/status': [200, status],
      'GET /api/v1/backups': [200, backups(true, true)],
    })
    const { unmount } = renderApp('/admin/status')
    expect(await screen.findByText('Backups need attention')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open Backups' })).toHaveAttribute('href', '/admin/backups')
    unmount()
    mockApi({
      'GET /api/v1/me': [200, meFixture({ is_admin: true })],
      'GET /api/v1/status': [200, status],
      'GET /api/v1/backups': [200, backups(true, false)],
    })
    renderApp('/admin/status')
    await screen.findByRole('region', { name: 'Installation' })
    expect(screen.queryByText('Backups need attention')).not.toBeInTheDocument()
  })

  it('formats byte counts', () => {
    expect(bytes(512)).toBe('512 B')
    expect(bytes(1536)).toBe('1.5 KB')
    expect(bytes(null)).toBe('—')
  })
})

describe('AdminStatusPage: one-click update', () => {
  const NOTES_092 = 'https://github.com/SPECTADO/spoor-memory/releases/tag/v0.9.2'
  const BACKUP = '20261128T100100Z-pre-update'
  const UPDATE = { latest: '0.9.2', available: true, url: NOTES_092 }
  const running = { ...status, instance: { ...status.instance, version: '0.9.1' }, update: UPDATE }
  const updater = (over: Record<string, unknown> = {}) => ({
    configured: true,
    reachable: true,
    can_update: true,
    reason: null,
    updater_version: '0.9.1',
    ...over,
  })
  const run = (over: Record<string, unknown> = {}) => ({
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
  const routes = (update: unknown, more: Record<string, Reply | Reply[]> = {}) =>
    mockApi({
      'GET /api/v1/me': [200, meFixture({ is_admin: true })],
      'GET /api/v1/status': [200, running],
      'GET /api/v1/status/update': [200, update],
      ...more,
    })
  const button = () => screen.queryByRole('button', { name: 'Update to 0.9.2' })

  it('offers "Update to x.y.z" when the updater can install the release', async () => {
    routes({ update: UPDATE, updater: updater(), run: null })
    renderApp('/admin/status')
    expect(await screen.findByRole('button', { name: 'Update to 0.9.2' })).toBeEnabled()
    const notice = screen.getByText('Spoor 0.9.2 is available').closest('[role="status"]') as HTMLElement
    expect(notice).toHaveTextContent('A full backup is made first.')
    expect(within(notice).getByRole('link', { name: 'Release notes' })).toHaveAttribute('href', NOTES_092)
    expect(screen.queryByRole('dialog', { hidden: false })).not.toBeInTheDocument()
  })

  it('keeps the plain notice, without a button, when no updater is set up', async () => {
    routes({
      update: UPDATE,
      updater: updater({ configured: false, reachable: false, can_update: false }),
      run: null,
    })
    const { unmount } = renderApp('/admin/status')
    const install = await screen.findByRole('region', { name: 'Installation' })
    expect(within(install).getByRole('link', { name: 'Update available: 0.9.2' })).toHaveAttribute(
      'href',
      NOTES_092,
    )
    expect(button()).not.toBeInTheDocument()
    expect(screen.queryByText(/Spoor 0.9.2 is available/)).not.toBeInTheDocument()
    unmount()
    // a server older than 0.9 answers without `updater`
    routes({ update: UPDATE })
    renderApp('/admin/status')
    await screen.findByRole('region', { name: 'Installation' })
    expect(button()).not.toBeInTheDocument()
    expect(screen.queryByText(/Spoor 0.9.2 is available/)).not.toBeInTheDocument()
  })

  it.each([
    ['tag_not_latest', /only while the app runs the ":latest" image tag/],
    ['repo_not_allowed', /local build or an image from another repository/],
    ['updater_unreachable', /The updater service does not answer/],
    ['leftover_previous', /container of an earlier update .* is still there/],
    ['backups_unavailable', /Backups are not available on this instance/],
  ])('says why it cannot update instead of the button: %s', async (reason, text) => {
    routes({
      update: UPDATE,
      updater: updater({ can_update: false, reason, reachable: reason !== 'updater_unreachable' }),
      run: null,
    })
    renderApp('/admin/status')
    const title = await screen.findByText('Spoor 0.9.2 is available, but it cannot be installed from here')
    const notice = title.closest('[role="status"]') as HTMLElement
    expect(notice).toHaveTextContent(text)
    expect(within(notice).getByRole('link', { name: 'operations guide, section 7' })).toBeInTheDocument()
    expect(within(notice).getByRole('link', { name: 'Release notes' })).toHaveAttribute('href', NOTES_092)
    expect(button()).not.toBeInTheDocument()
  })

  it('shows nothing about one-click update when the server is current', async () => {
    mockApi({
      'GET /api/v1/me': [200, meFixture({ is_admin: true })],
      'GET /api/v1/status': [200, status],
      'GET /api/v1/status/update': [
        200,
        {
          update: { latest: '0.6.1', available: false, url: NOTES },
          updater: updater({ can_update: false }),
          run: null,
        },
      ],
    })
    renderApp('/admin/status')
    await screen.findByRole('region', { name: 'Installation' })
    expect(screen.queryByText(/is available/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Update to/ })).not.toBeInTheDocument()
  })

  it('confirms first, then starts the update and shows its progress', async () => {
    const api = routes(
      { update: UPDATE, updater: updater(), run: null },
      {
        'POST /api/v1/status/update/start': [202, { run: run() }],
        'GET /api/v1/status/update/run': [200, { run: run({ phase: 'backing_up' }) }],
        'GET /healthz': [200, { status: 'ok', version: '0.9.1', checks: {} }],
      },
    )
    renderApp('/admin/status')
    await userEvent.click(await screen.findByRole('button', { name: 'Update to 0.9.2' }))
    const confirm = await screen.findByRole('dialog')
    expect(within(confirm).getByRole('heading', { name: 'Update Spoor to 0.9.2' })).toBeInTheDocument()
    expect(confirm).toHaveTextContent('This instance runs 0.9.1.')
    expect(api.find('POST', '/api/v1/status/update/start')).toHaveLength(0)
    await userEvent.click(within(confirm).getByRole('button', { name: 'Update now' }))
    expect(await screen.findByRole('heading', { name: 'Updating Spoor to 0.9.2' })).toBeInTheDocument()
    expect(api.find('POST', '/api/v1/status/update/start')[0]?.body).toEqual({ version: '0.9.2' })
    await waitFor(() =>
      expect(screen.getByRole('listitem', { current: 'step' })).toHaveTextContent('Backing up'),
    )
    // the notice with the button is gone while the update runs
    expect(button()).not.toBeInTheDocument()
  })

  it('cancelling the confirmation starts nothing', async () => {
    const api = routes({ update: UPDATE, updater: updater(), run: null })
    renderApp('/admin/status')
    await userEvent.click(await screen.findByRole('button', { name: 'Update to 0.9.2' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(api.find('POST', '/api/v1/status/update/start')).toHaveLength(0)
    expect(button()).toBeInTheDocument()
  })

  it('opens the progress dialog again for a run that is open when the page loads', async () => {
    const open = run({ phase: 'backing_up' })
    routes(
      { update: UPDATE, updater: updater({ can_update: false, reason: 'update_running' }), run: open },
      {
        'GET /api/v1/status/update/run': [200, { run: open }],
        'GET /healthz': [200, { status: 'ok', version: '0.9.1', checks: {} }],
      },
    )
    renderApp('/admin/status')
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByRole('heading', { name: 'Updating Spoor to 0.9.2' })).toBeInTheDocument()
    expect(dialog).toHaveTextContent('From 0.9.1, started by Ann.')
    expect(within(dialog).getByRole('listitem', { current: 'step' })).toHaveTextContent('Backing up')
    expect(within(dialog).queryByRole('button')).not.toBeInTheDocument()
    expect(screen.queryByText(/cannot be installed from here/)).not.toBeInTheDocument()
  })

  it('opens it also when only the run route answers (the maintenance gate of the update is on)', async () => {
    const open = run({ phase: 'applying', updater_phase: 'launching', backup_id: BACKUP })
    mockApi({
      'GET /api/v1/me': [200, meFixture({ is_admin: true })],
      'GET /api/v1/status': apiError(503, 'maintenance', { message: 'An update is running.' }),
      'GET /api/v1/status/update': apiError(503, 'maintenance', { message: 'An update is running.' }),
      'GET /api/v1/status/update/run': [200, { run: open }],
      'GET /healthz': [200, { status: 'ok', version: '0.9.1', checks: {} }],
    })
    renderApp('/admin/status')
    const dialog = await screen.findByRole('dialog', {}, { timeout: 4000 })
    expect(within(dialog).getByRole('listitem', { current: 'step' })).toHaveTextContent('Restarting')
  })

  it('does not open a dialog for a finished run, and shows it as the last update', async () => {
    routes({
      update: { latest: '0.9.2', available: true, url: NOTES_092 },
      updater: updater(),
      run: run({
        state: 'failed',
        phase: 'applying',
        updater_phase: 'rolled_back',
        backup_id: BACKUP,
        finished_at: '2026-11-28T10:06:00.000Z',
        error_code: 'crash_loop',
        error: 'The new version kept restarting; the previous version is running again.',
        warnings: ['tag_not_restored'],
      }),
    })
    renderApp('/admin/status')
    const install = await screen.findByRole('region', { name: 'Installation' })
    await waitFor(() => expect(install).toHaveTextContent('Last update'))
    // a failed run shows the updater's warnings too: this one decides what the next compose command does
    expect(install).toHaveTextContent('Do not run "docker compose up -d" or "docker compose pull" yet')
    expect(install).toHaveTextContent('failed 0.9.1 → 0.9.2')
    expect(install).toHaveTextContent('by Ann')
    expect(install).toHaveTextContent(
      'The new version kept restarting; the previous version is running again.',
    )
    expect(install).toHaveTextContent(`Backup made before it: ${BACKUP}`)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    // the release is still there to try again
    expect(button()).toBeInTheDocument()
  })

  it('shows a succeeded last update with the updater warnings', async () => {
    mockApi({
      'GET /api/v1/me': [200, meFixture({ is_admin: true })],
      'GET /api/v1/status': [200, { ...running, instance: { ...running.instance, version: '0.9.2' } }],
      'GET /api/v1/status/update': [
        200,
        {
          update: { latest: '0.9.2', available: false, url: NOTES_092 },
          updater: updater({ can_update: false }),
          run: run({
            state: 'succeeded',
            phase: 'applying',
            finished_at: '2026-11-28T10:06:00.000Z',
            warnings: ['updater_not_refreshed'],
          }),
        },
      ],
    })
    renderApp('/admin/status')
    const install = await screen.findByRole('region', { name: 'Installation' })
    await waitFor(() => expect(install).toHaveTextContent('0.9.1 → 0.9.2 on'))
    expect(install).not.toHaveTextContent('failed')
    expect(install).toHaveTextContent('The updater service itself still runs the previous image')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('goes back to the page after a failed update is closed', async () => {
    const failed = run({
      state: 'failed',
      error_code: 'pull_failed',
      error: 'The new image could not be downloaded. Nothing was changed.',
    })
    const api = routes(
      { update: UPDATE, updater: updater(), run: null },
      {
        'POST /api/v1/status/update/start': [202, { run: run() }],
        'GET /api/v1/status/update/run': [200, { run: failed }],
      },
    )
    renderApp('/admin/status')
    await userEvent.click(await screen.findByRole('button', { name: 'Update to 0.9.2' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Update now' }))
    expect(
      await screen.findByText('The new image could not be downloaded. Nothing was changed.'),
    ).toBeInTheDocument()
    const asked = api.find('GET', '/api/v1/status/update').length
    await userEvent.click(screen.getAllByRole('button', { name: 'Close' })[1] as HTMLElement)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await waitFor(() => expect(api.find('GET', '/api/v1/status/update').length).toBeGreaterThan(asked))
    expect(button()).toBeInTheDocument()
  })
})

describe('AdminStatusPage embedding and Ollama cards (embedding-providers.md section 11.2)', () => {
  const block = (over: Parameters<typeof statusEmbeddingFixture>[0] = {}) => ({
    ...status,
    embedding: {
      ...status.embedding,
      ...statusEmbeddingFixture(over),
      chunks: [{ model: LOCAL_TAG, dims: 384, chunks: 1234, pending: 3, parked: 2 }],
    },
  })
  const routes = (s: unknown, extra: Record<string, Reply | Reply[]> = {}) => ({
    'GET /api/v1/me': [200, meFixture({ is_admin: true })] as Reply,
    'GET /api/v1/status': [200, s] as Reply,
    ...extra,
  })

  it('lists each enabled model with its state and queue, and links to the Embedding page', async () => {
    mockApi(routes(block()))
    renderApp('/admin/status')
    const card = await screen.findByRole('region', { name: 'Embedding' })
    expect(within(card).getByText('multilingual-e5-small (local)')).toBeInTheDocument()
    const models = within(card).getByRole('list', { name: 'Enabled models' })
    const rows = within(models).getAllByRole('listitem')
    expect(rows).toHaveLength(2)
    expect(rows[1]).toHaveTextContent('EmbeddingGemma')
    expect(rows[1]).toHaveTextContent('4 pending · 4 due · 0 parked')
    expect(within(card).getByRole('link', { name: /Manage embedding/ })).toHaveAttribute(
      'href',
      '/admin/embedding',
    )
    expect(within(card).queryByRole('status')).not.toBeInTheDocument() // no warning line
    const chunks = screen.getByRole('table', { name: 'Chunks per embedding model' })
    expect(within(chunks).getByRole('columnheader', { name: 'Parked' })).toBeInTheDocument()
    expect(within(chunks).getAllByRole('row')[1]).toHaveTextContent('2')
  })

  it('shows the last error kind (message on hover) and backoff, and warns', async () => {
    const until = new Date(Date.now() + 60_000).toISOString()
    const failing = healthFixture({
      consecutive_failures: 3,
      last_error_at: '2026-11-30T10:00:00Z',
      last_error_kind: 'unreachable',
      last_error: 'unreachable: connect ECONNREFUSED',
      backoff_until: until,
    })
    mockApi(
      routes(
        block({
          models: [
            {
              tag: GEMMA_TAG,
              label: 'EmbeddingGemma',
              provider: 'ollama',
              kind: 'ollama',
              state: 'model_changed',
              health: failing,
            },
          ],
          default_unusable: true,
          projects_on_disabled_model: [{ slug: 'acme', name: 'Acme', model: 'voyage:voyage-3.5/1024' }],
          providers: [{ id: 'ollama', kind: 'ollama', enabled: true, state: 'env_conflict' }],
        }),
      ),
    )
    renderApp('/admin/status')
    const card = await screen.findByRole('region', { name: 'Embedding' })
    const row = within(within(card).getByRole('list', { name: 'Enabled models' })).getByRole('listitem')
    expect(within(row).getByText('model changed')).toBeInTheDocument()
    const err = within(row).getByText(/^unreachable/)
    expect(err).toHaveAttribute('title', 'unreachable: connect ECONNREFUSED')
    expect(err).toHaveTextContent('backing off until')
    const warning = within(card).getByRole('status')
    expect(warning).toHaveTextContent('The instance default model cannot embed right now.')
    expect(warning).toHaveTextContent('1 project names a model this instance does not enable: Acme.')
    expect(warning).toHaveTextContent('In backoff: EmbeddingGemma.')
    expect(warning).toHaveTextContent('Changed on the Ollama server, embedding stopped: EmbeddingGemma.')
    expect(warning).toHaveTextContent('Env settings conflict with a stored provider: ollama.')
  })

  it('shows an Ollama card with models, loaded models and "Check now"', async () => {
    const m = mockApi(
      routes(
        block({
          ollama: [
            {
              provider: 'ollama',
              reachable: true,
              version: '0.13.0',
              checked_at: '2026-11-30T09:58:00Z',
              error: null,
              models: [
                { name: 'embeddinggemma', enabled: true, present: true },
                { name: 'nomic-embed-text', enabled: true, present: false },
                { name: 'llama3', enabled: false, present: true },
              ],
              loaded: [{ name: 'embeddinggemma', size_vram: 600 * 1024 * 1024, expires_at: null }],
              pulls: [],
            },
          ],
        }),
        { 'POST /api/v1/embedding/providers/ollama/probe': [200, ollamaProviderFixture()] },
      ),
    )
    renderApp('/admin/status')
    const card = await screen.findByRole('region', { name: 'Ollama: ollama' })
    expect(within(card).getByText('yes')).toBeInTheDocument()
    expect(within(card).getByText('0.13.0')).toBeInTheDocument()
    expect(within(card).getByText('embeddinggemma present')).toBeInTheDocument()
    expect(within(card).getByText('nomic-embed-text missing')).toBeInTheDocument()
    expect(within(card).getByText('llama3')).toBeInTheDocument()
    expect(within(card).getByText(/600 MB VRAM/)).toBeInTheDocument()
    await userEvent.click(within(card).getByRole('button', { name: 'Check now' }))
    await waitFor(() => expect(m.find('POST', '/api/v1/embedding/providers/ollama/probe')).toHaveLength(1))
  })

  it('an unreachable server shows its error; open pulls get progress bars from the 2 s poll', async () => {
    const running = pullFixture({ id: 'p1', completed: 150_000_000, total: 600_000_000 })
    const m = mockApi(
      routes(
        block({
          ollama: [
            {
              provider: 'ollama',
              reachable: false,
              version: null,
              checked_at: '2026-11-30T09:58:00Z',
              error: 'unreachable: connect ECONNREFUSED\u0007',
              models: [],
              loaded: [],
              pulls: [running],
            },
          ],
          pull_active: true,
        }),
        {
          'GET /api/v1/embedding/pulls': [
            200,
            { items: [{ ...running, completed: 300_000_000, status_text: 'pulling layer' }] },
          ],
        },
      ),
    )
    renderApp('/admin/status')
    const card = await screen.findByRole('region', { name: 'Ollama: ollama' })
    expect(within(card).getByText('no')).toBeInTheDocument()
    expect(within(card).getByText('unreachable: connect ECONNREFUSED')).toBeInTheDocument()
    const bar = await within(card).findByLabelText('Pulling embeddinggemma')
    await waitFor(() => expect(bar).toHaveAttribute('value', '300000000'))
    expect(within(card).getByText(/pulling layer/)).toBeInTheDocument()
    expect(m.find('GET', '/api/v1/embedding/pulls')[0]?.url.searchParams.get('open')).toBe('true')
  })

  it('does not poll pulls when none is open', async () => {
    const m = mockApi(routes(block()))
    renderApp('/admin/status')
    await screen.findByRole('region', { name: 'Ollama: ollama' })
    expect(m.find('GET', '/api/v1/embedding/pulls')).toHaveLength(0)
  })
})
