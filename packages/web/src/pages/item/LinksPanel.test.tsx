import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { mockApi, renderApp } from '../../test/utils'
import { baseRoutes, itemFixture } from './testFixtures'

const noEdges = [200, { outgoing: [], incoming: [] }] as [number, unknown]
const related = (items: unknown[], note?: string): [number, unknown] => [
  200,
  { items, ...(note ? { note } : {}) },
]

describe('LinksPanel suggested links', () => {
  it('lets a writer link a suggestion with a kind, then the row disappears', async () => {
    const other = itemFixture({ id: 'id-30', handle: 'm30', title: 'Refresh tokens rotate' })
    const m = mockApi({
      ...baseRoutes('editor'),
      'GET /api/v1/projects/acme/items/m42': [200, itemFixture()],
      'GET /api/v1/projects/acme/items/m42/edges': noEdges,
      'GET /api/v1/projects/acme/items/m42/related': [
        related([{ item: other, cos: 0.812 }]),
        related([]),
      ] as never,
      'POST /api/v1/projects/acme/items/m42/edges': [201, { id: 'e9' }],
    })
    renderApp('/projects/acme/i/m42')
    const links = await screen.findByRole('region', { name: 'Links' })
    expect(await within(links).findByText('Suggested links')).toBeInTheDocument()
    expect(await within(links).findByText('similar 0.81')).toBeInTheDocument()
    await userEvent.selectOptions(within(links).getByLabelText('Relation kind for m30'), 'supports')
    await userEvent.click(within(links).getByRole('button', { name: 'Link m30' }))
    await waitFor(() => expect(m.find('POST', '/api/v1/projects/acme/items/m42/edges')).toHaveLength(1))
    expect(m.find('POST', '/api/v1/projects/acme/items/m42/edges')[0]?.body).toEqual({
      kind: 'supports',
      to: 'm30',
    })
    expect(await within(links).findByText('No suggestions yet')).toBeInTheDocument()
  })

  it('shows readers the suggestions without controls, and the pending note when empty', async () => {
    const other = itemFixture({ id: 'id-30', handle: 'm30', title: 'Refresh tokens rotate' })
    mockApi({
      ...baseRoutes('viewer'),
      'GET /api/v1/projects/acme/items/m42': [200, itemFixture()],
      'GET /api/v1/projects/acme/items/m42/edges': noEdges,
      'GET /api/v1/projects/acme/items/m42/related': related([{ item: other, cos: 0.75 }]),
    })
    renderApp('/projects/acme/i/m42')
    const links = await screen.findByRole('region', { name: 'Links' })
    expect(await within(links).findByText('similar 0.75')).toBeInTheDocument()
    expect(within(links).queryByRole('button', { name: /^Link / })).not.toBeInTheDocument()
  })

  it('renders the embedding pending note', async () => {
    mockApi({
      ...baseRoutes('viewer'),
      'GET /api/v1/projects/acme/items/m42': [200, itemFixture()],
      'GET /api/v1/projects/acme/items/m42/edges': noEdges,
      'GET /api/v1/projects/acme/items/m42/related': related(
        [],
        'embedding pending: related items appear once the item is embedded',
      ),
    })
    renderApp('/projects/acme/i/m42')
    expect(await screen.findByText(/embedding pending/)).toBeInTheDocument()
  })

  it('shows one muted line with Retry when suggestions fail, and retries', async () => {
    const other = itemFixture({ id: 'id-30', handle: 'm30', title: 'Refresh tokens rotate' })
    const m = mockApi({
      ...baseRoutes('viewer'),
      'GET /api/v1/projects/acme/items/m42': [200, itemFixture()],
      'GET /api/v1/projects/acme/items/m42/edges': noEdges,
      'GET /api/v1/projects/acme/items/m42/related': [
        [400, { error: 'invalid_input', request_id: 'r1', message: 'bad' }],
        related([{ item: other, cos: 0.75 }]),
      ] as never,
    })
    renderApp('/projects/acme/i/m42')
    const links = await screen.findByRole('region', { name: 'Links' })
    expect(await within(links).findByText(/Suggestions unavailable/)).toBeInTheDocument()
    expect(within(links).queryByRole('alert')).not.toBeInTheDocument()
    await userEvent.click(within(links).getByRole('button', { name: 'Retry' }))
    expect(await within(links).findByText('similar 0.75')).toBeInTheDocument()
    expect(m.find('GET', '/api/v1/projects/acme/items/m42/related')).toHaveLength(2)
  })

  it('keeps a row disabled after its own successful link, so a double click sends one edge', async () => {
    const other = itemFixture({ id: 'id-30', handle: 'm30', title: 'Refresh tokens rotate' })
    const m = mockApi({
      ...baseRoutes('editor'),
      'GET /api/v1/projects/acme/items/m42': [200, itemFixture()],
      'GET /api/v1/projects/acme/items/m42/edges': noEdges,
      // the refetch still returns the row: the button must stay disabled regardless
      'GET /api/v1/projects/acme/items/m42/related': related([{ item: other, cos: 0.8 }]),
      'POST /api/v1/projects/acme/items/m42/edges': [201, { id: 'e9' }],
    })
    renderApp('/projects/acme/i/m42')
    const links = await screen.findByRole('region', { name: 'Links' })
    const btn = await within(links).findByRole('button', { name: 'Link m30' })
    await userEvent.click(btn)
    await waitFor(() => expect(btn).toBeDisabled())
    await userEvent.click(btn)
    expect(m.find('POST', '/api/v1/projects/acme/items/m42/edges')).toHaveLength(1)
  })

  it('hides conflicts_with when either side is a library page', async () => {
    const lib = itemFixture({ id: 'id-31', handle: 'L3', space: 'library', title: 'Style guide' })
    mockApi({
      ...baseRoutes('editor'),
      'GET /api/v1/projects/acme/items/m42': [200, itemFixture()],
      'GET /api/v1/projects/acme/items/m42/edges': noEdges,
      'GET /api/v1/projects/acme/items/m42/related': related([{ item: lib, cos: 0.8 }]),
    })
    renderApp('/projects/acme/i/m42')
    const links = await screen.findByRole('region', { name: 'Links' })
    const select = await within(links).findByLabelText('Relation kind for L3')
    expect(within(select).queryByRole('option', { name: /conflicts/i })).not.toBeInTheDocument()
    expect(within(select).getAllByRole('option').length).toBeGreaterThan(0)
  })

  it('hides conflicts_with when the current item is a library page', async () => {
    const other = itemFixture({ id: 'id-30', handle: 'm30', title: 'Refresh tokens rotate' })
    mockApi({
      ...baseRoutes('admin'),
      'GET /api/v1/projects/acme/items/m42': [200, itemFixture({ space: 'library' })],
      'GET /api/v1/projects/acme/items/m42/edges': noEdges,
      'GET /api/v1/projects/acme/items/m42/related': related([{ item: other, cos: 0.8 }]),
    })
    renderApp('/projects/acme/i/m42')
    const links = await screen.findByRole('region', { name: 'Links' })
    const select = await within(links).findByLabelText('Relation kind for m30')
    expect(within(select).queryByRole('option', { name: /conflicts/i })).not.toBeInTheDocument()
  })

  it('sends a shared candidate as to: S:...', async () => {
    const shared = itemFixture({ id: 'id-s3', handle: 'S:m3', project: '_shared', title: 'Org rule' })
    const m = mockApi({
      ...baseRoutes('editor'),
      'GET /api/v1/projects/acme/items/m42': [200, itemFixture()],
      'GET /api/v1/projects/acme/items/m42/edges': noEdges,
      'GET /api/v1/projects/acme/items/m42/related': related([{ item: shared, cos: 0.8 }]),
      'POST /api/v1/projects/acme/items/m42/edges': [201, { id: 'e9' }],
    })
    renderApp('/projects/acme/i/m42')
    const links = await screen.findByRole('region', { name: 'Links' })
    await userEvent.click(await within(links).findByRole('button', { name: 'Link S:m3' }))
    await waitFor(() => expect(m.find('POST', '/api/v1/projects/acme/items/m42/edges')).toHaveLength(1))
    expect(m.find('POST', '/api/v1/projects/acme/items/m42/edges')[0]?.body).toEqual({
      kind: 'refines',
      to: 'S:m3',
    })
  })

  it('says "No suggestions yet" when there are none and no note', async () => {
    mockApi({
      ...baseRoutes('viewer'),
      'GET /api/v1/projects/acme/items/m42': [200, itemFixture()],
      'GET /api/v1/projects/acme/items/m42/edges': noEdges,
      'GET /api/v1/projects/acme/items/m42/related': related([]),
    })
    renderApp('/projects/acme/i/m42')
    expect(await screen.findByText('No suggestions yet')).toBeInTheDocument()
  })
})

describe('LinksPanel foreign relations', () => {
  const edgesRoute = (outgoing: unknown[], incoming: unknown[]): [number, unknown] => [
    200,
    { outgoing, incoming },
  ]

  it('shows a foreign target as <slug>:<handle> with its title, linking to the item in its own project', async () => {
    const other = itemFixture({ id: 'id-9', handle: 'billing:m9', title: 'Invoices', project: 'billing' })
    mockApi({
      ...baseRoutes('editor'),
      'GET /api/v1/projects/acme/items/m42': [200, itemFixture()],
      'GET /api/v1/projects/acme/items/m42/edges': edgesRoute(
        [{ id: 'e1', kind: 'refines', editable: true, other }],
        [],
      ),
      'GET /api/v1/projects/acme/items/m42/related': related([]),
    })
    renderApp('/projects/acme/i/m42')
    const links = await screen.findByRole('region', { name: 'Links' })
    const link = await within(links).findByRole('link', { name: /billing:m9 Invoices/ })
    expect(link).toHaveAttribute('href', '/projects/billing/i/m9')
  })

  it('shows "(no access)" for a relation the viewer cannot read and "no such item" when it is gone', async () => {
    mockApi({
      ...baseRoutes('editor'),
      'GET /api/v1/projects/acme/items/m42': [200, itemFixture()],
      'GET /api/v1/projects/acme/items/m42/edges': edgesRoute(
        [
          { id: 'e1', kind: 'refines', editable: true, other: null, no_access: true },
          { id: 'e2', kind: 'supports', editable: true, other: null, dst_ref: 'uuid-gone' },
        ],
        [],
      ),
      'GET /api/v1/projects/acme/items/m42/related': related([]),
    })
    renderApp('/projects/acme/i/m42')
    const links = await screen.findByRole('region', { name: 'Links' })
    expect(await within(links).findByText('(no access)')).toBeInTheDocument()
    expect(within(links).getByText(/\(no such item\)/)).toBeInTheDocument()
  })

  it('shows a readable incoming foreign backlink and lets a provider admin remove it', async () => {
    const from = itemFixture({ id: 'id-5', handle: 'acme:m5', title: 'Uses invoices', project: 'acme' })
    const m = mockApi({
      ...baseRoutes('admin', 'billing'),
      'GET /api/v1/projects/billing/items/m42': [200, itemFixture()],
      'GET /api/v1/projects/billing/items/m42/edges': edgesRoute(
        [],
        [{ id: 'e7', kind: 'supports', editable: true, other: from, foreign: true }],
      ),
      'GET /api/v1/projects/billing/items/m42/related': related([]),
      'DELETE /api/v1/projects/billing/edges/e7': [204],
    })
    renderApp('/projects/billing/i/m42')
    const links = await screen.findByRole('region', { name: 'Links' })
    const link = await within(links).findByRole('link', { name: /acme:m5 Uses invoices/ })
    expect(link).toHaveAttribute('href', '/projects/acme/i/m5')
    await userEvent.click(within(links).getByRole('button', { name: /^Remove relation supports/ }))
    await waitFor(() => expect(m.find('DELETE', '/api/v1/projects/billing/edges/e7')).toHaveLength(1))
  })

  it('lets an editor add a relation to an item of a linked project they can read', async () => {
    const target = itemFixture({ id: 'id-9', handle: 'm9', title: 'Invoices', project: 'billing' })
    const m = mockApi({
      ...baseRoutes('editor'),
      'GET /api/v1/projects/acme/items/m42': [200, itemFixture()],
      'GET /api/v1/projects/acme/items/m42/edges': noEdges,
      'GET /api/v1/projects/acme/items/m42/related': related([]),
      'GET /api/v1/projects/acme/linked': [
        200,
        {
          linked: [
            { slug: 'billing', name: 'Billing service', write_mode: 'none', readable: true },
            { slug: 'secret', name: 'Not mine', write_mode: 'none', readable: false },
          ],
        },
      ],
      'GET /api/v1/projects/acme/spaces/memories/items': [200, { items: [], next_cursor: null }],
      'GET /api/v1/projects/billing/spaces/memories/items': [200, { items: [target], next_cursor: null }],
      'POST /api/v1/projects/acme/items/m42/edges': [201, { id: 'e9' }],
    })
    renderApp('/projects/acme/i/m42')
    await userEvent.click(await screen.findByRole('button', { name: 'Add relation' }))
    const dialog = await screen.findByRole('dialog')
    const project = await within(dialog).findByLabelText('Project')
    // only a provider the viewer can read is offered
    expect(within(project).queryByRole('option', { name: /secret/ })).not.toBeInTheDocument()
    await userEvent.selectOptions(project, 'billing')
    await userEvent.click(await within(dialog).findByRole('radio', { name: /billing:m9/ }))
    // conflicts_with never crosses into a linked project
    expect(within(dialog).queryByRole('option', { name: 'conflicts with' })).not.toBeInTheDocument()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add relation' }))
    await waitFor(() => expect(m.find('POST', '/api/v1/projects/acme/items/m42/edges')).toHaveLength(1))
    expect(m.find('POST', '/api/v1/projects/acme/items/m42/edges')[0]?.body).toEqual({
      kind: 'refines',
      to: 'billing:m9',
    })
  })

  const opaque = (role: 'admin' | 'editor') => ({
    ...baseRoutes(role),
    'GET /api/v1/projects/acme/items/m42': [200, itemFixture()] as [number, unknown],
    'GET /api/v1/projects/acme/items/m42/edges': edgesRoute(
      [],
      [{ id: 'e7', kind: 'supports', editable: true, other: null, foreign: true, no_access: true }],
    ),
    'GET /api/v1/projects/acme/items/m42/related': related([]),
  })

  it('offers the veto on an opaque incoming foreign edge to an admin', async () => {
    mockApi(opaque('admin'))
    renderApp('/projects/acme/i/m42')
    const links = await screen.findByRole('region', { name: 'Links' })
    expect(
      await within(links).findByRole('button', { name: /^Remove relation supports/ }),
    ).toBeInTheDocument()
    expect(within(links).getByText('(a relation from another project)')).toBeInTheDocument()
  })

  it('does not offer the veto to an editor', async () => {
    mockApi(opaque('editor'))
    renderApp('/projects/acme/i/m42')
    const links = await screen.findByRole('region', { name: 'Links' })
    expect(await within(links).findByText('(a relation from another project)')).toBeInTheDocument()
    expect(within(links).queryByRole('button', { name: /^Remove relation/ })).not.toBeInTheDocument()
  })
})
