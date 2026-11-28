import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { UpdateRunJson } from '../../api/types'
import { apiError, json, mockApi, type Reply, renderWithProviders } from '../../test/utils'
import { UpdateConfirmDialog, UpdateProgressDialog } from './UpdateDialog'

const NOTES = 'https://github.com/SPECTADO/spoor-memory/releases/tag/v0.9.2'
const BACKUP = '20261128T100100Z-pre-update'
const RUN = '/api/v1/status/update/run'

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

/** A request that never gets an answer: the server is down. */
const down: Reply = () => {
  throw new TypeError('Failed to fetch')
}
const healthz = (status: string, version: string, checks: Record<string, string> = {}): Reply => [
  status === 'ok' ? 200 : 503,
  { status, version, checks },
]

/** The dialog's own alert (the toast region of the page is an empty one). */
const alertInDialog = async () => within(await screen.findByRole('dialog')).findByRole('alert')

const current = () => screen.getByRole('listitem', { current: 'step' }).textContent

function progress(
  routes: Record<string, Reply | Reply[]>,
  initial = run(),
  props: Partial<Parameters<typeof UpdateProgressDialog>[0]> = {},
) {
  const api = mockApi(routes)
  const onClose = vi.fn()
  const onReload = vi.fn()
  renderWithProviders(
    <UpdateProgressDialog run={initial} onClose={onClose} onReload={onReload} pollMs={15} {...props} />,
  )
  return { api, onClose, onReload }
}

describe('UpdateConfirmDialog', () => {
  const target = { from: '0.9.1', to: '0.9.2', url: NOTES }

  it('says what is about to happen: versions, release notes, backup first, downtime, migrations', async () => {
    mockApi({})
    renderWithProviders(<UpdateConfirmDialog target={target} onClose={() => {}} onStarted={() => {}} />)
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByRole('heading', { name: 'Update Spoor to 0.9.2' })).toBeInTheDocument()
    expect(dialog).toHaveTextContent('This instance runs 0.9.1. It will be replaced by 0.9.2')
    expect(within(dialog).getByRole('link', { name: 'release notes' })).toHaveAttribute('href', NOTES)
    expect(dialog).toHaveTextContent(
      'A full backup is made first. If it fails, the update is cancelled and nothing changes.',
    )
    expect(dialog).toHaveTextContent('Spoor is unavailable for a few minutes.')
    expect(dialog).toHaveTextContent('Agents and other MCP clients are disconnected')
    expect(dialog).toHaveTextContent('Database migrations are not undone automatically.')
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Update now' })).toBeEnabled()
  })

  it('starts the update with the version shown and hands the run on', async () => {
    const api = mockApi({ 'POST /api/v1/status/update/start': [202, { run: run() }] })
    const onStarted = vi.fn()
    renderWithProviders(<UpdateConfirmDialog target={target} onClose={() => {}} onStarted={onStarted} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Update now' }))
    await waitFor(() => expect(onStarted).toHaveBeenCalledWith(run()))
    expect(api.find('POST', '/api/v1/status/update/start')[0]?.body).toEqual({ version: '0.9.2' })
  })

  it('does nothing on Cancel', async () => {
    const api = mockApi({})
    const onClose = vi.fn()
    renderWithProviders(<UpdateConfirmDialog target={target} onClose={onClose} onStarted={() => {}} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(onClose).toHaveBeenCalled()
    expect(api.calls).toHaveLength(0)
  })

  it('shows a refusal of the updater in its own words and stays open', async () => {
    mockApi({
      'POST /api/v1/status/update/start': apiError(409, 'updater_refused', {
        message: 'The updater refused the update (tag_not_latest).',
        hint: 'See the operations guide, section 7.',
        details: { reason: 'tag_not_latest' },
      }),
    })
    const onStarted = vi.fn()
    renderWithProviders(<UpdateConfirmDialog target={target} onClose={() => {}} onStarted={onStarted} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Update now' }))
    const alert = await alertInDialog()
    expect(alert).toHaveTextContent('One-click update works only while the app runs the ":latest" image tag.')
    expect(alert).toHaveTextContent('See the operations guide, section 7.')
    expect(onStarted).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Update now' })).toBeEnabled()
  })

  it('shows the server text for the other refusals', async () => {
    mockApi({
      'POST /api/v1/status/update/start': apiError(409, 'stale_version', {
        message: 'The newest release is 0.9.3, not 0.9.2.',
        hint: 'Reload the page and try again.',
      }),
    })
    renderWithProviders(<UpdateConfirmDialog target={target} onClose={() => {}} onStarted={() => {}} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Update now' }))
    const alert = await alertInDialog()
    expect(alert).toHaveTextContent('The newest release is 0.9.3, not 0.9.2.')
    expect(alert).toHaveTextContent('Reload the page and try again.')
  })
})

describe('UpdateProgressDialog', () => {
  it('lists the four steps and marks the one the run is in', async () => {
    progress({ [`GET ${RUN}`]: [200, { run: run() }] })
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByRole('heading', { name: 'Updating Spoor to 0.9.2' })).toBeInTheDocument()
    expect(dialog).toHaveTextContent('From 0.9.1, started by Ann.')
    expect(
      within(dialog)
        .getAllByRole('listitem')
        .map((li) => li.textContent?.replace(' (done)', '')),
    ).toEqual(['Downloading', 'Backing up', 'Restarting', 'Checking'])
    expect(current()).toBe('Downloading')
    expect(dialog).toHaveTextContent('Do not close this page.')
  })

  it('cannot be dismissed while the update runs', async () => {
    const { onClose } = progress({ [`GET ${RUN}`]: [200, { run: run() }] })
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).queryByRole('button')).not.toBeInTheDocument()
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
    await userEvent.keyboard('{Escape}')
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('walks through the steps as the polls answer', async () => {
    progress({
      [`GET ${RUN}`]: [
        [200, { run: run() }],
        [200, { run: run({ phase: 'draining' }) }],
        [200, { run: run({ phase: 'backing_up' }) }],
        [200, { run: run({ phase: 'applying', updater_phase: 'launching', backup_id: BACKUP }) }],
      ],
      'GET /healthz': healthz('ok', '0.9.1'),
    })
    await screen.findByRole('dialog')
    await waitFor(() => expect(current()).toBe('Restarting'))
    const items = screen.getAllByRole('listitem')
    expect(items[0]).toHaveAttribute('data-state', 'done')
    expect(items[1]).toHaveAttribute('data-state', 'done')
    expect(items[3]).toHaveAttribute('data-state', 'pending')
  })

  it('reads a server that is down as Restarting and goes on asking', async () => {
    const { api } = progress(
      { [`GET ${RUN}`]: down, 'GET /healthz': down },
      run({ phase: 'backing_up', backup_id: BACKUP }),
    )
    await waitFor(() => expect(current()).toBe('Restarting'))
    expect(screen.getByRole('dialog')).toHaveTextContent('Spoor is not answering at the moment.')
    expect(within(screen.getByRole('dialog')).queryByRole('alert')).not.toBeInTheDocument()
    await waitFor(() => expect(api.find('GET', RUN).length).toBeGreaterThan(3))
    await waitFor(() => expect(api.find('GET', '/healthz').length).toBeGreaterThan(1))
    expect(current()).toBe('Restarting')
  })

  it('reads a proxy answer without the run (502) as Restarting too', async () => {
    progress(
      { [`GET ${RUN}`]: new Response('Bad Gateway', { status: 502 }), 'GET /healthz': down },
      run({ phase: 'applying', updater_phase: 'launching' }),
    )
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('Spoor is not answering'))
    expect(current()).toBe('Restarting')
  })

  it('is Checking while the new version starts, then says it runs and offers Reload', async () => {
    const applying = run({ phase: 'applying', updater_phase: 'stopping', backup_id: BACKUP })
    const done = run({ ...applying, state: 'succeeded', updater_phase: 'waiting' })
    let up = false
    const { onReload, onClose } = progress(
      {
        [`GET ${RUN}`]: () => {
          if (!up) throw new TypeError('Failed to fetch')
          return json(200, { run: done })
        },
        'GET /healthz': () =>
          json(up ? 200 : 503, { status: up ? 'ok' : 'starting', version: '0.9.2', checks: {} }),
      },
      applying,
    )
    await waitFor(() => expect(current()).toBe('Checking'))
    up = true
    expect(await screen.findByText('Now running 0.9.2')).toBeInTheDocument()
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByRole('heading', { name: 'Updated to 0.9.2' })).toBeInTheDocument()
    expect(dialog).toHaveTextContent(`The backup made before the update: ${BACKUP}`)
    expect(within(dialog).queryByRole('button', { name: 'Close' })).not.toBeInTheDocument()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Reload' }))
    expect(onReload).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('adds the updater warnings to a success', async () => {
    const done = run({ state: 'succeeded', phase: 'applying', warnings: ['updater_not_refreshed'] })
    progress({ [`GET ${RUN}`]: [200, { run: done }], 'GET /healthz': healthz('ok', '0.9.2') }, done)
    expect(await screen.findByText('Now running 0.9.2')).toBeInTheDocument()
    expect(screen.getByRole('dialog')).toHaveTextContent(
      'The updater service itself still runs the previous image',
    )
  })

  it('shows the reason and the backup name when the previous version is back, and can be closed', async () => {
    const applying = run({ phase: 'applying', updater_phase: 'stopping', backup_id: BACKUP })
    const failed = run({
      ...applying,
      state: 'failed',
      updater_phase: 'rolled_back',
      error_code: 'crash_loop',
      error: 'The new version kept restarting; the previous version is running again.',
    })
    const { onClose, api } = progress(
      {
        [`GET ${RUN}`]: [down, down, [200, { run: failed }]],
        'GET /healthz': [down, healthz('ok', '0.9.1')],
      },
      applying,
    )
    const alert = await alertInDialog()
    expect(alert).toHaveTextContent('The update failed')
    expect(alert).toHaveTextContent('The new version kept restarting; the previous version is running again.')
    expect(alert).toHaveTextContent(`The backup made before the update: ${BACKUP}`)
    expect(within(alert).getByRole('link', { name: 'operations guide, section 7' })).toHaveAttribute(
      'href',
      'https://github.com/SPECTADO/spoor-memory/blob/main/docs/operations.md#one-click-update',
    )
    // the outcome is final: the polls stop
    const asked = api.find('GET', RUN).length
    await new Promise((r) => setTimeout(r, 80))
    expect(api.find('GET', RUN).length).toBe(asked)
    // now it can be dismissed: the X of the dialog and the button under the text
    const close = screen.getAllByRole('button', { name: 'Close' })
    expect(close).toHaveLength(2)
    await userEvent.click(close[1] as HTMLElement)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('shows the updater warnings of a failed run too: a tag left on the failed release', async () => {
    const failed = run({
      state: 'failed',
      phase: 'applying',
      updater_phase: 'rolled_back',
      error_code: 'crash_loop',
      error: 'The new version kept restarting; the previous version is running again.',
      warnings: ['tag_not_restored'],
    })
    progress({ [`GET ${RUN}`]: [200, { run: failed }] }, failed)
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect(dialog).toHaveTextContent('Before the next start on the host'))
    expect(dialog).toHaveTextContent('Do not run "docker compose up -d" or "docker compose pull" yet')
    expect(dialog).toHaveTextContent('docker tag')
    expect(within(dialog).getAllByRole('link', { name: 'operations guide, section 7' })).toHaveLength(2)
  })

  it('a failed run without warnings shows no such note', async () => {
    const failed = run({ state: 'failed', error_code: 'crash_loop', error: 'x' })
    progress({ [`GET ${RUN}`]: [200, { run: failed }] }, failed)
    await alertInDialog()
    expect(screen.getByRole('dialog')).not.toHaveTextContent('Before the next start on the host')
  })

  it('a run recorded as succeeded while the previous version answers healthy: failed and closable, not an endless Checking', async () => {
    // rolled back after the new version had started; the server has not corrected the run (the updater is away)
    const done = run({ state: 'succeeded', phase: 'applying', updater_phase: 'waiting', backup_id: BACKUP })
    const { onClose, api } = progress(
      { [`GET ${RUN}`]: [200, { run: done }], 'GET /healthz': healthz('ok', '0.9.1') },
      done,
    )
    const alert = await alertInDialog()
    expect(alert).toHaveTextContent('The update failed')
    expect(alert).toHaveTextContent(
      'Spoor answers as the previous version again: 0.9.2 started, then was rolled back.',
    )
    expect(alert).toHaveTextContent(`The backup made before the update: ${BACKUP}`)
    expect(screen.queryByText('Now running 0.9.2')).not.toBeInTheDocument()
    // the run is still asked: the server's own word replaces this one when it comes
    const asked = api.find('GET', RUN).length
    await waitFor(() => expect(api.find('GET', RUN).length).toBeGreaterThan(asked))
    await userEvent.click(screen.getAllByRole('button', { name: 'Close' })[1] as HTMLElement)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('names no backup when the update failed before one was made', async () => {
    const failed = run({
      state: 'failed',
      error_code: 'pull_failed',
      error: 'The new image could not be downloaded. Nothing was changed.',
    })
    progress({ [`GET ${RUN}`]: [200, { run: failed }] })
    const alert = await alertInDialog()
    expect(alert).toHaveTextContent('The new image could not be downloaded. Nothing was changed.')
    expect(alert).not.toHaveTextContent('The backup made before the update')
  })

  it('explains the two ways out when the old version came back onto a migrated database', async () => {
    const { onClose } = progress(
      {
        [`GET ${RUN}`]: apiError(503, 'schema_newer', { message: 'Migrated by a newer Spoor.' }),
        'GET /healthz': healthz('unhealthy', '0.9.1', { schema: 'newer' }),
      },
      run({ phase: 'applying', updater_phase: 'stopping', backup_id: BACKUP }),
    )
    const alert = await alertInDialog()
    expect(alert).toHaveTextContent('The update failed after the database was migrated')
    expect(alert).toHaveTextContent('Start the new image again; it matches the database.')
    expect(alert).toHaveTextContent(
      `Restore offline: stop the app, copy database.dump from the backup ${BACKUP} and load it with pg_restore into an emptied database.`,
    )
    expect(alert).toHaveTextContent('The restore on the Backups page is not available in this state.')
    expect(within(alert).getByRole('link', { name: 'operations guide, section 7' })).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('reads the schema-newer state from /healthz alone', async () => {
    progress(
      { [`GET ${RUN}`]: down, 'GET /healthz': healthz('unhealthy', '0.9.1', { schema: 'newer' }) },
      run({ phase: 'applying', updater_phase: 'stopping' }),
    )
    const alert = await alertInDialog()
    expect(alert).toHaveTextContent('The update failed after the database was migrated')
    expect(alert).toHaveTextContent('from the backup made before the update and load it')
  })

  it('gives static help with the cached backup name when nothing answers in time', async () => {
    progress(
      { [`GET ${RUN}`]: down, 'GET /healthz': down },
      run({ phase: 'applying', updater_phase: 'stopping', backup_id: BACKUP }),
      { limits: { waitMs: 60, graceMs: 40 } },
    )
    expect(current()).toBe('Restarting')
    const alert = await alertInDialog()
    expect(alert).toHaveTextContent('Spoor has not come back')
    expect(alert).toHaveTextContent('docker compose logs app updater')
    expect(alert).toHaveTextContent(`The backup made before the update: ${BACKUP}`)
    expect(within(alert).getByRole('link', { name: 'operations guide, section 7' })).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('counts the wait from the updater deadline when the run has one', async () => {
    progress(
      { [`GET ${RUN}`]: down, 'GET /healthz': down },
      run({ phase: 'applying', updater_phase: 'waiting', deadline_at: '2026-01-01T00:00:00.000Z' }),
    )
    expect(await screen.findByText('Spoor has not come back')).toBeInTheDocument()
  })

  it('shows the outcome after all when a server answers once the help is on screen', async () => {
    const applying = run({ phase: 'applying', updater_phase: 'stopping', backup_id: BACKUP })
    const failed = run({ ...applying, state: 'failed', error_code: 'health_timeout', error: 'Too slow.' })
    let back = false
    progress(
      {
        [`GET ${RUN}`]: () => {
          if (!back) throw new TypeError('Failed to fetch')
          return json(200, { run: failed })
        },
        'GET /healthz': down,
      },
      applying,
      { limits: { waitMs: 40, graceMs: 20 } },
    )
    expect(await screen.findByText('Spoor has not come back')).toBeInTheDocument()
    back = true
    expect(await screen.findByText('Too slow.')).toBeInTheDocument()
    expect(screen.queryByText('Spoor has not come back')).not.toBeInTheDocument()
  })

  it('ignores an older run in the answer and keeps its own', async () => {
    const older = run({
      id: '00000000-0000-4000-8000-000000000000',
      started_at: '2026-11-01T00:00:00.000Z',
      state: 'failed',
      error: 'Old failure.',
    })
    const { api } = progress({ [`GET ${RUN}`]: [200, { run: older }] }, run({ phase: 'backing_up' }))
    await waitFor(() => expect(api.find('GET', RUN).length).toBeGreaterThan(1))
    expect(screen.queryByText('Old failure.')).not.toBeInTheDocument()
    expect(current()).toBe('Backing up')
  })
})
