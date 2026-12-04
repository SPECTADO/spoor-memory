import { QueryClientProvider } from '@tanstack/react-query'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { describe, expect, it } from 'vitest'
import { createQueryClient } from '../../queryClient'
import { meFixture, mockApi } from '../../test/utils'
import { ToastProvider } from '../../ui'
import { ReviewPageImpl } from './ReviewPageImpl'

const summary = (handle: string, project: string, title: string) => ({
  id: `${project}-${handle}`,
  handle,
  project,
  title,
  space: 'memories',
})

const suggestion = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  state: 'open',
  cos: 0.8123,
  created_at: '2026-12-01T00:00:00Z',
  decided_at: null,
  src: summary('m4', 'acme', 'Invoices round half up'),
  dst: summary('billing:m12', 'billing', 'Rounding rule of the ledger'),
  src_project: 'acme',
  dst_project: 'billing',
  can_accept: true,
  judge: null,
  ...over,
})

const project = (role: string) => ({
  id: 'p1',
  slug: 'acme',
  name: 'Acme',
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

const counts = {
  counts: { stale: 0, archived: 0, expiring: 0, conflicts: 0, duplicates: 0, push_conflicts: 0 },
}

const base = (role: string): Record<string, [number, unknown]> => ({
  'GET /api/v1/me': [200, meFixture()],
  'GET /api/v1/projects/acme': [200, project(role)],
  'GET /api/v1/projects/acme/review': [200, counts],
  'GET /api/v1/projects/acme/decisions/undrafted': [200, { items: [] }],
  'GET /api/v1/projects/acme/proposals': [200, { items: [], pending: 0 }],
})

function renderReview() {
  const qc = createQueryClient()
  const router = createMemoryRouter([{ path: '/projects/:slug/review', element: <ReviewPageImpl /> }], {
    initialEntries: ['/projects/acme/review?section=link-suggestions'],
  })
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <RouterProvider router={router} />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

describe('Suggested links (other projects), review tab', () => {
  it('shows both items with prefixed handles, titles and the cosine, and counts them in the tab', async () => {
    mockApi({
      ...base('editor'),
      'GET /api/v1/projects/acme/link-suggestions': [200, { suggestions: [suggestion('s1')] }],
    })
    renderReview()
    const table = await screen.findByRole('table', { name: 'Suggested links between linked projects' })
    const t = within(table)
    expect(t.getByRole('link', { name: 'm4' })).toHaveAttribute('href', '/projects/acme/i/m4')
    // the foreign handle shows prefixed, and links to the item in its own project
    expect(t.getByRole('link', { name: 'billing:m12' })).toHaveAttribute('href', '/projects/billing/i/m12')
    expect(t.getByText('Rounding rule of the ledger')).toBeInTheDocument()
    expect(t.getByText('0.81')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Suggested links \(other projects\)/ })).toHaveTextContent('1')
  })

  it('links with the chosen kind', async () => {
    const api = mockApi({
      ...base('editor'),
      'GET /api/v1/projects/acme/link-suggestions': [200, { suggestions: [suggestion('s1')] }],
      'POST /api/v1/projects/acme/link-suggestions/s1/accept': [
        200,
        { suggestion: suggestion('s1', { state: 'accepted', can_accept: false }), edge_id: 'e1' },
      ],
    })
    renderReview()
    await userEvent.selectOptions(await screen.findByRole('combobox'), 'supports')
    await userEvent.click(screen.getByRole('button', { name: /^Link/ }))
    expect(await screen.findByText('m4 supports billing:m12')).toBeInTheDocument()
    expect(api.find('POST', '/api/v1/projects/acme/link-suggestions/s1/accept')[0]?.body).toEqual({
      kind: 'supports',
    })
  })

  it('shows the judge verdict as an escaped machine suggestion and pre-selects its kind; the human still chooses', async () => {
    const api = mockApi({
      ...base('editor'),
      'GET /api/v1/projects/acme/link-suggestions': [
        200,
        {
          suggestions: [
            suggestion('s1', {
              judge: {
                verdict: 'related',
                kind: 'depends_on',
                reason: '<img src=x onerror=alert(1)> B explains A.',
                provider_model: 'm',
                at: '2026-12-02T00:00:00Z',
              },
            }),
          ],
        },
      ],
      'POST /api/v1/projects/acme/link-suggestions/s1/accept': [
        200,
        { suggestion: suggestion('s1', { state: 'accepted', can_accept: false }), edge_id: 'e1' },
      ],
    })
    renderReview()
    const table = await screen.findByRole('table', { name: 'Suggested links between linked projects' })
    expect(within(table).getByText(/Machine suggestion:/)).toBeInTheDocument()
    // the markup in the reason is text, not an element
    expect(within(table).getByText(/<img src=x onerror=alert\(1\)> B explains A\./)).toBeInTheDocument()
    expect(table.querySelector('img')).toBeNull()
    const picker = screen.getByRole('combobox')
    expect(picker).toHaveValue('depends_on')
    await userEvent.selectOptions(picker, 'supports')
    await userEvent.click(screen.getByRole('button', { name: /^Link/ }))
    await screen.findByText('m4 supports billing:m12')
    expect(api.find('POST', '/api/v1/projects/acme/link-suggestions/s1/accept')[0]?.body).toEqual({
      kind: 'supports',
    })
  })

  it('dismisses a pair', async () => {
    const api = mockApi({
      ...base('editor'),
      'GET /api/v1/projects/acme/link-suggestions': [200, { suggestions: [suggestion('s1')] }],
      'POST /api/v1/projects/acme/link-suggestions/s1/dismiss': [
        200,
        { suggestion: suggestion('s1', { state: 'dismissed' }) },
      ],
    })
    renderReview()
    await userEvent.click(await screen.findByRole('button', { name: /^Dismiss/ }))
    expect(await screen.findByText(/Dismissed/)).toBeInTheDocument()
    expect(api.find('POST', '/api/v1/projects/acme/link-suggestions/s1/dismiss')).toHaveLength(1)
  })

  it('offers no Link to someone who cannot edit the source project, and no Dismiss to a viewer', async () => {
    mockApi({
      ...base('viewer'),
      'GET /api/v1/projects/acme/link-suggestions': [
        200,
        { suggestions: [suggestion('s1', { can_accept: false })] },
      ],
    })
    renderReview()
    expect(await screen.findByText(/An editor of acme can link these/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Link/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Dismiss/ })).not.toBeInTheDocument()
  })

  it('says so when there is nothing to review', async () => {
    mockApi({
      ...base('editor'),
      'GET /api/v1/projects/acme/link-suggestions': [200, { suggestions: [] }],
    })
    renderReview()
    expect(await screen.findByText('No suggested links.')).toBeInTheDocument()
  })
})
