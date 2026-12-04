import { QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { describe, expect, it } from 'vitest'
import { createQueryClient } from '../../queryClient'
import { apiError, json, meFixture, mockApi } from '../../test/utils'
import { ToastProvider } from '../../ui'
import { ProposalPageImpl } from './ProposalPageImpl'
import { ReviewPageImpl } from './ReviewPageImpl'

const proposal = (n: number, over: Record<string, unknown> = {}) => ({
  id: `p${n}`,
  number: n,
  project: 'billing',
  status: 'pending',
  op: 'remember',
  consumer: 'acme',
  token_name: 'dev laptop',
  relations: [{ kind: 'refines', to: 'u1', handle: 'm3', title: 'Billing rule' }],
  payload: {
    title: `Invoices round half up ${n}`,
    type: 'fact',
    body: 'Always round half up.',
    tags: ['money'],
    relations: [{ kind: 'refines', to: 'u1' }],
  },
  item: null,
  decided_by: null,
  decided_at: null,
  created_at: '2026-12-01T00:00:00Z',
  expires_at: '2026-12-31T00:00:00Z',
  ...over,
})

const project = (role: string) => ({
  id: 'p1',
  slug: 'billing',
  name: 'Billing',
  description: '',
  kind: 'project',
  settings: {
    cleanup: { stale_days: 30, archive_days: 90, observation_days: 7 },
    digest: { default_budget: 1500, decision_window_days: 30 },
    dedupe: { threshold: 0.92 },
    embedding: { provider: 'local' },
    memory: { exclusive: true },
  },
  role,
  embedding: { model: 'x', target: null, remaining: 0 },
  created_at: '2026-10-01T00:00:00Z',
})

const base = (role: string): Record<string, [number, unknown]> => ({
  'GET /api/v1/me': [200, meFixture()],
  'GET /api/v1/projects/billing': [200, project(role)],
})

function renderAt(path: string) {
  const qc = createQueryClient()
  const router = createMemoryRouter(
    [
      { path: '/projects/:slug/review', element: <ReviewPageImpl /> },
      { path: '/projects/:slug/proposals/:n', element: <ProposalPageImpl /> },
    ],
    { initialEntries: [path] },
  )
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <RouterProvider router={router} />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

const counts = {
  counts: { stale: 0, archived: 0, expiring: 0, conflicts: 0, duplicates: 0, push_conflicts: 0 },
}

describe('Proposals from linked projects (review tab)', () => {
  it('lists the pending proposals with proposer, payload preview and the tab count', async () => {
    mockApi({
      ...base('editor'),
      'GET /api/v1/projects/billing/review': [200, counts],
      'GET /api/v1/projects/billing/decisions/undrafted': [200, { items: [] }],
      'GET /api/v1/projects/billing/proposals': [
        200,
        { items: [proposal(1), proposal(2, { status: 'rejected' })], pending: 1 },
      ],
    })
    renderAt('/projects/billing/review?section=proposals')
    const card = within(await screen.findByRole('article', { name: 'Proposal P1' }))
    expect(card.getByText('Invoices round half up 1')).toBeInTheDocument()
    expect(card.getByText('Always round half up.')).toBeInTheDocument()
    expect(card.getByText('acme')).toBeInTheDocument()
    expect(card.getByText('dev laptop')).toBeInTheDocument()
    expect(card.getByRole('link', { name: 'm3' })).toHaveAttribute('href', '/projects/billing/i/m3')
    expect(screen.getByRole('link', { name: /Proposals from linked projects/ })).toHaveTextContent('1')
    // the rejected one is in the decided list, without actions
    expect(screen.getByRole('region', { name: 'Decided proposals' })).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Accept' })).toHaveLength(1)
  })

  it('shows no Accept or Reject to a viewer', async () => {
    mockApi({
      ...base('viewer'),
      'GET /api/v1/projects/billing/review': [200, counts],
      'GET /api/v1/projects/billing/decisions/undrafted': [200, { items: [] }],
      'GET /api/v1/projects/billing/proposals': [200, { items: [proposal(1)], pending: 1 }],
    })
    renderAt('/projects/billing/review?section=proposals')
    expect(await screen.findByRole('article', { name: 'Proposal P1' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reject' })).not.toBeInTheDocument()
    expect(screen.getByText(/An editor of this project decides/)).toBeInTheDocument()
  })

  it('accepts and says which item was created', async () => {
    const api = mockApi({
      ...base('editor'),
      'GET /api/v1/projects/billing/review': [200, counts],
      'GET /api/v1/projects/billing/decisions/undrafted': [200, { items: [] }],
      'GET /api/v1/projects/billing/proposals': [200, { items: [proposal(1)], pending: 1 }],
      'POST /api/v1/projects/billing/proposals/1/accept': [
        200,
        { proposal: proposal(1, { status: 'accepted' }), item: { handle: 'm9', title: 'Invoices' } },
      ],
    })
    renderAt('/projects/billing/review?section=proposals')
    await userEvent.click(await screen.findByRole('button', { name: 'Accept' }))
    expect(await screen.findByText('Accepted as m9')).toBeInTheDocument()
    expect(api.find('POST', '/api/v1/projects/billing/proposals/1/accept')[0]?.body).toEqual({
      allow_duplicate: false,
    })
  })

  it('reports a duplicate and accepts anyway on request', async () => {
    let calls = 0
    const api = mockApi({
      ...base('editor'),
      'GET /api/v1/projects/billing/review': [200, counts],
      'GET /api/v1/projects/billing/decisions/undrafted': [200, { items: [] }],
      'GET /api/v1/projects/billing/proposals': [200, { items: [proposal(1)], pending: 1 }],
      'POST /api/v1/projects/billing/proposals/1/accept': () => {
        calls++
        return calls === 1
          ? apiError(409, 'proposal_duplicate', {
              message: 'm4 "Invoices" already says this.',
              details: { handle: 'm4', title: 'Invoices', match: 'same_text' },
            })
          : json(200, { proposal: proposal(1, { status: 'accepted' }), item: { handle: 'm10', title: 'x' } })
      },
    })
    renderAt('/projects/billing/review?section=proposals')
    await userEvent.click(await screen.findByRole('button', { name: 'Accept' }))
    expect(await screen.findByText('This looks like an item you already have')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'm4' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Accept anyway' }))
    expect(await screen.findByText('Accepted as m10')).toBeInTheDocument()
    expect(api.find('POST', '/api/v1/projects/billing/proposals/1/accept').map((c) => c.body)).toEqual([
      { allow_duplicate: false },
      { allow_duplicate: true },
    ])
  })

  it('rejects after a confirmation', async () => {
    const api = mockApi({
      ...base('editor'),
      'GET /api/v1/projects/billing/review': [200, counts],
      'GET /api/v1/projects/billing/decisions/undrafted': [200, { items: [] }],
      'GET /api/v1/projects/billing/proposals': [200, { items: [proposal(1)], pending: 1 }],
      'POST /api/v1/projects/billing/proposals/1/reject': [200, proposal(1, { status: 'rejected' })],
    })
    renderAt('/projects/billing/review?section=proposals')
    await userEvent.click(await screen.findByRole('button', { name: 'Reject' }))
    expect(await screen.findByText(/Nothing is saved in this project/)).toBeInTheDocument()
    await userEvent.click(screen.getAllByRole('button', { name: 'Reject' }).at(-1) as HTMLElement)
    await waitFor(() =>
      expect(api.find('POST', '/api/v1/projects/billing/proposals/1/reject')).toHaveLength(1),
    )
    expect(await screen.findByText('Rejected P1')).toBeInTheDocument()
  })

  it('says so when nothing is waiting', async () => {
    mockApi({
      ...base('editor'),
      'GET /api/v1/projects/billing/review': [200, counts],
      'GET /api/v1/projects/billing/decisions/undrafted': [200, { items: [] }],
      'GET /api/v1/projects/billing/proposals': [200, { items: [], pending: 0 }],
    })
    renderAt('/projects/billing/review?section=proposals')
    expect(await screen.findByText('No proposals are waiting.')).toBeInTheDocument()
  })
})

describe('Proposal page (the link an agent hands out)', () => {
  it('shows one proposal with its actions', async () => {
    mockApi({
      ...base('editor'),
      'GET /api/v1/projects/billing/proposals/7': [200, proposal(7)],
    })
    renderAt('/projects/billing/proposals/7')
    expect(await screen.findByRole('heading', { name: 'Proposal P7' })).toBeInTheDocument()
    expect(await screen.findByRole('article', { name: 'Proposal P7' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Accept' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'All proposals' })).toHaveAttribute(
      'href',
      '/projects/billing/review?section=proposals',
    )
  })

  it('shows an error for a proposal that is not there (or a project the user cannot see)', async () => {
    mockApi({ ...base('editor'), 'GET /api/v1/projects/billing/proposals/9': [404, { error: 'not_found' }] })
    renderAt('/projects/billing/proposals/9')
    expect(await screen.findByRole('heading', { name: 'Proposal P9' })).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('article')).not.toBeInTheDocument())
  })

  it('refuses a non-numeric id without asking the server', async () => {
    const api = mockApi(base('editor'))
    renderAt('/projects/billing/proposals/abc')
    await waitFor(() => expect(api.calls.filter((c) => c.path.includes('/proposals/'))).toHaveLength(0))
  })
})
