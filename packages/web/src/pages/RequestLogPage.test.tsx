import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { projectFixture } from '../test/browseFixtures'
import { meFixture, mockApi, renderApp } from '../test/utils'

const row = {
  id: 7,
  at: '2026-10-20T08:00:00Z',
  kind: 'write',
  surface: 'mcp',
  operation: 'spoor_remember',
  actor: {
    user_id: 'u',
    label: 'ann@example.com',
    token: { id: 't', name: 'laptop', prefix: 'spr_abcdefgh' },
    client_name: 'claude-code/2.1',
  },
  space: 'memories',
  memory_type: 'fact',
  handles: ['m9'],
  query: null,
  outcome: 'ok',
  duration_ms: 12,
  data: {},
}
const failed = {
  ...row,
  id: 6,
  kind: 'read',
  operation: 'spoor_search',
  handles: [],
  space: null,
  memory_type: null,
  query: 'retries',
  outcome: 'invalid_input',
}

const day = (i: number) => `2026-10-${String(7 + i).padStart(2, '0')}`
const statsFixture = {
  window: { days: 14, from: day(0), to: day(13) },
  totals: { requests: 9, reads: 8, writes: 1, errors: 2 },
  by_operation: [
    { operation: 'spoor_search', surface: 'mcp', kind: 'read', requests: 4, errors: 1 },
    { operation: 'GET /context', surface: 'cli', kind: 'read', requests: 2, errors: 0 },
    { operation: 'spoor_remember', surface: 'mcp', kind: 'write', requests: 1, errors: 0 },
  ],
  by_outcome: [
    { outcome: 'ok', requests: 7 },
    { outcome: 'not_found', requests: 2 },
  ],
  by_surface: [
    { surface: 'cli', requests: 2, errors: 0 },
    { surface: 'mcp', requests: 7, errors: 2 },
  ],
  series: ['spoor_search', 'GET /context', 'spoor_remember'],
  per_day: Array.from({ length: 14 }, (_, i) => ({
    day: day(i),
    requests: i === 13 ? 9 : 0,
    errors: i === 13 ? 2 : 0,
    operations: i === 13 ? { spoor_search: 4, 'GET /context': 4, spoor_remember: 1 } : {},
    groups:
      i === 13 ? { search: 4, get: 0, context: 4, other: 1 } : { search: 0, get: 0, context: 0, other: 0 },
    outcomes: i === 13 ? { ok: 7, not_found: 2 } : {},
  })),
  searches: { total: 3, with_hits: 2, hit_rate: 2 / 3 },
}

const setup = (role: 'viewer' | 'admin') =>
  mockApi({
    'GET /api/v1/me': [200, meFixture({}, [{ project: { id: 'p-acme', slug: 'acme', name: 'Acme' }, role }])],
    'GET /api/v1/projects/acme': [200, projectFixture('acme', role)],
    'GET /api/v1/projects/acme/requests': [200, { items: [row, failed], next_cursor: null }],
    'GET /api/v1/projects/acme/requests/stats': [200, statsFixture],
  })

describe('RequestLogPage', () => {
  it('lists agent requests with actor, token, agent, items and outcome', async () => {
    setup('admin')
    renderApp('/projects/acme/requests')
    const table = await screen.findByRole('table', { name: 'Request log' })
    const [, first, second] = within(table).getAllByRole('row')
    const r1 = within(first as HTMLElement)
    expect(r1.getByText('ann@example.com')).toBeInTheDocument()
    expect(r1.getByText(/token laptop/)).toBeInTheDocument()
    expect(r1.getByText('claude-code/2.1')).toBeInTheDocument()
    expect(r1.getByText('spoor_remember')).toBeInTheDocument()
    expect(r1.getByText('memories · fact')).toBeInTheDocument()
    expect(r1.getByRole('link', { name: 'm9' })).toHaveAttribute('href', '/projects/acme/i/m9')
    const r2 = within(second as HTMLElement)
    expect(r2.getByText('retries')).toBeInTheDocument()
    expect(r2.getByText('invalid_input')).toBeInTheDocument()
  })

  it('sends the filters', async () => {
    const m = setup('admin')
    renderApp('/projects/acme/requests')
    await screen.findByRole('table', { name: 'Request log' })
    await userEvent.selectOptions(screen.getByLabelText('Kind'), 'write')
    await userEvent.type(screen.getByLabelText(/Actor, token or agent/), 'laptop')
    await userEvent.click(screen.getByRole('button', { name: 'Apply filters' }))
    await waitFor(() => expect(m.find('GET', '/api/v1/projects/acme/requests')).toHaveLength(2))
    const url = m.find('GET', '/api/v1/projects/acme/requests')[1]?.url
    expect(url?.searchParams.get('kind')).toBe('write')
    expect(url?.searchParams.get('actor')).toBe('laptop')
  })

  it('shows the statistics: tiles, accessible charts and the operation and outcome tables', async () => {
    const m = setup('admin')
    renderApp('/projects/acme/requests')
    expect(await screen.findByRole('heading', { name: 'Statistics' })).toBeInTheDocument()
    expect(await screen.findByText('67 %')).toBeInTheDocument()
    expect(screen.getByText('2 of 3 searches')).toBeInTheDocument()
    expect(screen.getByText('MCP tools')).toBeInTheDocument()
    expect(screen.getByText('Hooks and CLI (REST)')).toBeInTheDocument()
    // every chart has a name, a description and a hidden table of the numbers
    const chart = screen.getByRole('img', { name: /Requests per day by operation/ })
    expect(chart).toHaveAccessibleName(/9 in total/)
    const numbers = screen.getAllByRole('table', { name: 'Requests per day by operation', hidden: true })[0]
    const last = within(numbers as HTMLElement)
      .getAllByRole('row', { hidden: true })
      .at(-1) as HTMLElement
    // search 4, get 0, context 4, other 1
    expect(
      within(last)
        .getAllByRole('cell', { hidden: true })
        .map((c) => c.textContent),
    ).toEqual(['4', '0', '4', '1'])
    expect(screen.getByRole('img', { name: /Requests per day by outcome/ })).toHaveAccessibleName(
      /2 failed in total/,
    )
    const byOp = screen.getByRole('table', { name: 'Requests by operation' })
    expect(within(byOp).getByText('spoor_search')).toBeInTheDocument()
    expect(within(byOp).getByText('GET /context')).toBeInTheDocument()
    expect(
      within(screen.getByRole('table', { name: 'Requests by outcome' })).getByText('not_found'),
    ).toBeInTheDocument()
    expect(m.find('GET', '/api/v1/projects/acme/requests/stats')).toHaveLength(1)
  })

  it('shows an empty state and no hit rate without requests', async () => {
    mockApi({
      'GET /api/v1/me': [
        200,
        meFixture({}, [{ project: { id: 'p-acme', slug: 'acme', name: 'Acme' }, role: 'admin' }]),
      ],
      'GET /api/v1/projects/acme': [200, projectFixture('acme', 'admin')],
      'GET /api/v1/projects/acme/requests': [200, { items: [], next_cursor: null }],
      'GET /api/v1/projects/acme/requests/stats': [
        200,
        { ...statsFixture, totals: { requests: 0, reads: 0, writes: 0, errors: 0 } },
      ],
    })
    renderApp('/projects/acme/requests')
    expect(await screen.findByText('No agent requests in the last 14 days')).toBeInTheDocument()
    expect(screen.queryByText(/Searches with a hit/)).not.toBeInTheDocument()
  })

  it('is forbidden to members who are not admins', async () => {
    const m = setup('viewer')
    renderApp('/projects/acme/requests')
    expect(await screen.findByText('No access')).toBeInTheDocument()
    expect(m.find('GET', '/api/v1/projects/acme/requests')).toHaveLength(0)
    expect(m.find('GET', '/api/v1/projects/acme/requests/stats')).toHaveLength(0)
  })
})
