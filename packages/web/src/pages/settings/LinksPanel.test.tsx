import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { projectFixture } from '../../test/browseFixtures'
import { apiError, meFixture, mockApi, type Reply, renderInRouter } from '../../test/utils'
import { LinksPanel } from './LinksPanel'

const LOCAL = 'local:Xenova/multilingual-e5-small@q8/384'
const OPENAI = 'openai:text-embedding-3-small/1536'

const project = (slug: string, name: string, model: string) => ({
  ...projectFixture(slug, 'admin'),
  name,
  embedding: { model, target: null, remaining: 0 },
})

const link = (over: Record<string, unknown> = {}) => ({
  id: 'l1',
  consumer: { slug: 'acme', name: 'Acme' },
  provider: { slug: 'billing', name: 'Billing' },
  status: 'pending',
  write_mode: 'none',
  embedding_egress_ack: false,
  requested_by: 'Ann',
  approved_by: null,
  created_at: '2026-12-01T00:00:00Z',
  approved_at: null,
  revoked_at: null,
  ...over,
})

const lists = (outgoing: unknown[], incoming: unknown[]) => [200, { outgoing, incoming }] as [number, unknown]

describe('LinksPanel', () => {
  it('switches the link scan off and says which links the scan skips for different models', async () => {
    const m = mockApi({
      'GET /api/v1/me': [200, meFixture()],
      'GET /api/v1/projects/acme': [200, project('acme', 'Acme', LOCAL)],
      'GET /api/v1/projects/acme/links': lists(
        [
          link({ status: 'active', models_differ: true }),
          link({
            id: 'l3',
            status: 'active',
            provider: { slug: 'ledger', name: 'Ledger' },
            models_differ: false,
          }),
        ],
        [],
      ),
      'PATCH /api/v1/projects/acme': [200, project('acme', 'Acme', LOCAL)],
    })
    renderInRouter(<LinksPanel slug="acme" />, '/projects/acme/settings')
    const box = await screen.findByRole('checkbox', { name: 'Scan linked projects for related items' })
    expect(box).toBeChecked()
    expect(screen.getByText(/Models differ: billing uses a different embedding model/)).toBeInTheDocument()
    await userEvent.click(box)
    await waitFor(() => expect(m.find('PATCH', '/api/v1/projects/acme')).toHaveLength(1))
    expect(m.find('PATCH', '/api/v1/projects/acme')[0]?.body).toEqual({
      settings: { links: { scan: { enabled: false } } },
    })
  })

  describe('AI judge switch (links.scan.judge)', () => {
    const base = (status: unknown, judge = false) => ({
      'GET /api/v1/me': [200, meFixture()] as Reply,
      'GET /api/v1/projects/acme': [
        200,
        {
          ...project('acme', 'Acme', LOCAL),
          settings: { links: { scan: { enabled: true, judge } } },
        },
      ] as Reply,
      'GET /api/v1/projects/acme/links': lists([], []),
      'GET /api/v1/judge/status': [200, status] as Reply,
      'PATCH /api/v1/projects/acme': [200, project('acme', 'Acme', LOCAL)] as Reply,
    })
    const NAME = 'Let an AI judge rate candidate links'

    it('is disabled until a provider is enabled, and says so', async () => {
      const m = mockApi(base({ available: false, destination: null }))
      renderInRouter(<LinksPanel slug="acme" />, '/projects/acme/settings')
      const box = await screen.findByRole('checkbox', { name: NAME })
      await screen.findByText(/No AI judge is set up/)
      expect(box).toBeDisabled()
      expect(m.find('PATCH', '/api/v1/projects/acme')).toHaveLength(0)
    })

    it('states plainly where item text goes, and patches only the judge key', async () => {
      const m = mockApi(
        base({
          available: true,
          destination: { kind: 'anthropic', host: 'api.anthropic.com', local: false },
        }),
      )
      renderInRouter(<LinksPanel slug="acme" />, '/projects/acme/settings')
      expect(
        await screen.findByText(
          /Item text of this project is sent to anthropic at api\.anthropic\.com, outside this instance/,
        ),
      ).toBeInTheDocument()
      const box = screen.getByRole('checkbox', { name: NAME })
      expect(box).toBeEnabled()
      expect(box).not.toBeChecked()
      await userEvent.click(box)
      await waitFor(() => expect(m.find('PATCH', '/api/v1/projects/acme')).toHaveLength(1))
      expect(m.find('PATCH', '/api/v1/projects/acme')[0]?.body).toEqual({
        settings: { links: { scan: { judge: true } } },
      })
    })

    it('says the text stays on this instance for a local Ollama', async () => {
      mockApi(base({ available: true, destination: { kind: 'ollama', host: 'gpu:11434', local: true } }))
      renderInRouter(<LinksPanel slug="acme" />, '/projects/acme/settings')
      expect(
        await screen.findByText(/ollama at gpu:11434, which is on this instance's own network/),
      ).toBeInTheDocument()
    })

    it('a switch that is on stays visible and can be turned off when the provider was disabled', async () => {
      mockApi(base({ available: false, destination: null }, true))
      renderInRouter(<LinksPanel slug="acme" />, '/projects/acme/settings')
      const box = await screen.findByRole('checkbox', { name: NAME })
      expect(box).toBeChecked()
      await screen.findByText(/no AI judge is enabled at the moment, so nothing is sent/)
      expect(box).toBeEnabled()
    })
  })

  it('lists outgoing links with their status and revokes after confirming', async () => {
    const m = mockApi({
      'GET /api/v1/me': [200, meFixture()],
      'GET /api/v1/projects/acme': [200, project('acme', 'Acme', LOCAL)],
      'GET /api/v1/projects/acme/links': [
        lists([link({ status: 'active' })], []),
        lists([link({ status: 'revoked' })], []),
      ],
      'DELETE /api/v1/projects/acme/links/l1': [204],
    })
    renderInRouter(<LinksPanel slug="acme" />, '/projects/acme/settings')
    const table = await screen.findByRole('table', { name: 'Outgoing links' })
    expect(within(table).getByText('Billing')).toBeInTheDocument()
    expect(within(table).getByText('active')).toBeInTheDocument()
    await userEvent.click(within(table).getByRole('button', { name: /Revoke\s*link to billing/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke link' }))
    await waitFor(() => expect(m.find('DELETE', '/api/v1/projects/acme/links/l1')).toHaveLength(1))
    expect(await screen.findByText('revoked')).toBeInTheDocument()
  })

  it('a provider admin approves or rejects an incoming request and sets the write mode', async () => {
    const m = mockApi({
      'GET /api/v1/me': [200, meFixture()],
      'GET /api/v1/projects/billing': [200, project('billing', 'Billing', LOCAL)],
      'GET /api/v1/projects/billing/links': lists(
        [],
        [link(), link({ id: 'l2', status: 'active', consumer: { slug: 'web', name: 'Web' } })],
      ),
      'POST /api/v1/projects/billing/links/l1/approve': [200, link({ status: 'active' })],
      'POST /api/v1/projects/billing/links/l1/reject': [200, link({ status: 'revoked' })],
      'PATCH /api/v1/projects/billing/links/l2': [200, link({ id: 'l2', write_mode: 'propose' })],
    })
    renderInRouter(<LinksPanel slug="billing" />, '/projects/billing/settings')
    await userEvent.click(await screen.findByRole('button', { name: /Approve\s*request of acme/ }))
    await waitFor(() => expect(m.find('POST', '/api/v1/projects/billing/links/l1/approve')).toHaveLength(1))
    await userEvent.click(screen.getByRole('button', { name: /Reject\s*request of acme/ }))
    await waitFor(() => expect(m.find('POST', '/api/v1/projects/billing/links/l1/reject')).toHaveLength(1))
    await userEvent.selectOptions(screen.getByLabelText('Write mode for web'), 'propose')
    await waitFor(() =>
      expect(m.find('PATCH', '/api/v1/projects/billing/links/l2')[0]?.body).toEqual({
        write_mode: 'propose',
      }),
    )
  })

  it('shows a refusal of the cap inline', async () => {
    mockApi({
      'GET /api/v1/me': [200, meFixture()],
      'GET /api/v1/projects/billing': [200, project('billing', 'Billing', LOCAL)],
      'GET /api/v1/projects/billing/links': lists([], [link()]),
      'POST /api/v1/projects/billing/links/l1/approve': apiError(409, 'link_limit', {
        message: 'A project can have at most 5 active links.',
      }),
    })
    renderInRouter(<LinksPanel slug="billing" />, '/projects/billing/settings')
    await userEvent.click(await screen.findByRole('button', { name: /Approve\s*request of acme/ }))
    expect(await screen.findByText('A project can have at most 5 active links.')).toBeInTheDocument()
  })

  it('approves and removes a service token of an active incoming link', async () => {
    const m = mockApi({
      'GET /api/v1/me': [200, meFixture()],
      'GET /api/v1/projects/billing': [200, project('billing', 'Billing', LOCAL)],
      'GET /api/v1/projects/billing/links': lists([], [link({ status: 'active' })]),
      'GET /api/v1/projects/billing/links/l1/tokens': [
        [200, { approved: [], available: [{ id: 't1', name: 'ci', prefix: 'sprs_abc', role: 'viewer' }] }],
        [200, { approved: [{ id: 't1', name: 'ci', prefix: 'sprs_abc', role: 'viewer' }], available: [] }],
      ],
      'PUT /api/v1/projects/billing/links/l1/tokens/t1': [200, { approved: [], available: [] }],
      'DELETE /api/v1/projects/billing/links/l1/tokens/t1': [204],
    })
    renderInRouter(<LinksPanel slug="billing" />, '/projects/billing/settings')
    await userEvent.click(await screen.findByRole('button', { name: /Service\s*tokens/ }))
    await userEvent.click(await screen.findByRole('button', { name: /Approve\s*token ci/ }))
    await waitFor(() => expect(m.find('PUT', '/api/v1/projects/billing/links/l1/tokens/t1')).toHaveLength(1))
    await userEvent.click(await screen.findByRole('button', { name: /Remove\s*approval of ci/ }))
    await waitFor(() =>
      expect(m.find('DELETE', '/api/v1/projects/billing/links/l1/tokens/t1')).toHaveLength(1),
    )
  })

  describe('the request form', () => {
    const base = {
      'GET /api/v1/me': [200, meFixture()],
      'GET /api/v1/projects/acme': [200, project('acme', 'Acme', LOCAL)],
      'GET /api/v1/projects/acme/links': lists([], []),
    } satisfies Record<string, Reply>

    it('asks for the acknowledgement when the provider uses another embedding provider', async () => {
      const m = mockApi({
        ...base,
        'GET /api/v1/projects/billing': [200, project('billing', 'Billing', OPENAI)],
        'POST /api/v1/projects/acme/links': [201, { link: link() }],
      })
      renderInRouter(<LinksPanel slug="acme" />, '/projects/acme/settings')
      await userEvent.type(await screen.findByLabelText('Request a link to the project'), 'billing')
      expect(await screen.findByText(/uses a different embedding provider \(openai\)/)).toBeInTheDocument()
      const submit = screen.getByRole('button', { name: 'Request link' })
      expect(submit).toBeDisabled()
      await userEvent.click(
        screen.getByLabelText(/I accept that queries of acme go to the embedding provider/),
      )
      expect(submit).toBeEnabled()
      await userEvent.click(submit)
      await waitFor(() =>
        expect(m.find('POST', '/api/v1/projects/acme/links')[0]?.body).toEqual({
          provider: 'billing',
          embedding_egress_ack: true,
        }),
      )
    })

    it('needs no acknowledgement when the provider matches', async () => {
      const m = mockApi({
        ...base,
        'GET /api/v1/projects/billing': [200, project('billing', 'Billing', LOCAL)],
        'POST /api/v1/projects/acme/links': [201, { link: link() }],
      })
      renderInRouter(<LinksPanel slug="acme" />, '/projects/acme/settings')
      await userEvent.type(await screen.findByLabelText('Request a link to the project'), 'billing')
      const submit = screen.getByRole('button', { name: 'Request link' })
      await waitFor(() => expect(submit).toBeEnabled())
      expect(screen.queryByText(/different embedding provider/)).not.toBeInTheDocument()
      await userEvent.click(submit)
      await waitFor(() => expect(m.find('POST', '/api/v1/projects/acme/links')).toHaveLength(1))
    })

    it('for a project it cannot see, answers the same whether it exists or not and shows no embedding provider', async () => {
      const m = mockApi({
        ...base, // GET /projects/hidden -> 404 for everything unknown
        'POST /api/v1/projects/acme/links': [202, { link: null }],
      })
      renderInRouter(<LinksPanel slug="acme" />, '/projects/acme/settings')
      await userEvent.type(await screen.findByLabelText('Request a link to the project'), 'hidden')
      expect(
        await screen.findByText(/embedding provider of this project is not shown to you/),
      ).toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: 'Request link' }))
      expect(await screen.findByText(/If that project exists/)).toBeInTheDocument()
      expect(m.find('POST', '/api/v1/projects/acme/links')[0]?.body).toEqual({
        provider: 'hidden',
        embedding_egress_ack: false,
      })
    })
  })
})
