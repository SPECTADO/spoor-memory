import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { projectFixture, summary } from '../test/browseFixtures'
import { apiError, json, meFixture, mockApi, renderApp } from '../test/utils'

const base = (role: 'viewer' | 'editor' | 'admin', extra: Record<string, never> = {}) => ({
  'GET /api/v1/me': [
    200,
    meFixture({}, [{ project: { id: 'p-acme', slug: 'acme', name: 'Acme' }, role }]),
  ] as [number, unknown],
  'GET /api/v1/projects/acme': [200, projectFixture('acme', role)] as [number, unknown],
  ...extra,
})

/** A filter change is a router navigation (the auth loader revalidates): wait until the last one committed. */
const settled = (router: ReturnType<typeof renderApp>['router']) =>
  waitFor(() => expect(router.state.navigation.state).toBe('idle'))

describe('SpaceListPage', () => {
  it('lists items with stale tint badge, and editors get quick actions and New', async () => {
    mockApi({
      ...base('editor'),
      'GET /api/v1/projects/acme/spaces/memories/items': [
        200,
        {
          items: [
            summary({ id: 'a', handle: 'm1', title: 'Use UTC', tags: ['time'] }),
            summary({ id: 'b', handle: 'm2', title: 'Old fact', lifecycle: 'stale' }),
          ],
          next_cursor: null,
        },
      ],
    })
    renderApp('/projects/acme/memories')
    const link = await screen.findByRole('link', { name: 'Use UTC' })
    expect(link).toHaveAttribute('href', '/projects/acme/i/m1')
    const row = screen.getByRole('link', { name: 'Old fact' }).closest('tr') as HTMLElement
    expect(within(row).getByText('stale')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Pin m1' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'New memory' })).toHaveAttribute(
      'href',
      '/projects/acme/memories/new',
    )
  })

  it('hides write controls from viewers', async () => {
    mockApi({
      ...base('viewer'),
      'GET /api/v1/projects/acme/spaces/decisions/items': [
        200,
        {
          items: [
            summary({ handle: 'ADR-0001', title: 'Pick Postgres', space: 'decisions', status: 'accepted' }),
          ],
          next_cursor: null,
        },
      ],
    })
    renderApp('/projects/acme/decisions')
    expect(await screen.findByRole('link', { name: 'Pick Postgres' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Pin / })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'New decision' })).not.toBeInTheDocument()
  })

  it('puts filters in the URL and sends them to the server', async () => {
    const m = mockApi({
      ...base('viewer'),
      'GET /api/v1/projects/acme/spaces/memories/items': [200, { items: [], next_cursor: null }],
    })
    const { router } = renderApp('/projects/acme/memories')
    expect(await screen.findByText('No memories yet')).toBeInTheDocument()

    await userEvent.selectOptions(screen.getByLabelText('Type'), 'procedure')
    await userEvent.selectOptions(screen.getByLabelText('Lifecycle'), 'archived')
    await userEvent.type(screen.getByLabelText(/^Tag/), 'Auth{Enter}')
    await userEvent.click(screen.getByLabelText('Pinned only'))

    expect(await screen.findByText('No items match these filters')).toBeInTheDocument()
    await settled(router)
    expect(router.state.location.search).toBe('?type=procedure&lifecycle=archived&tag=auth&pinned=1')
    // the empty state may come from the previous filter set; wait for the request of the last one
    await waitFor(() => {
      const last = m.find('GET', '/api/v1/projects/acme/spaces/memories/items').at(-1)
      expect(last?.url.searchParams.get('pinned')).toBe('true')
      expect(last?.url.searchParams.get('type')).toBe('procedure')
      expect(last?.url.searchParams.get('lifecycle')).toBe('archived')
      expect(last?.url.searchParams.getAll('tag')).toEqual(['auth'])
    })

    await userEvent.click(screen.getByRole('button', { name: /Clear filters/ }))
    await settled(router)
    expect(router.state.location.search).toBe('')
  })

  it('keeps a filter change made before the previous one reached the URL', async () => {
    mockApi({
      ...base('viewer'),
      'GET /api/v1/projects/acme/spaces/memories/items': [200, { items: [], next_cursor: null }],
    })
    const { router } = renderApp('/projects/acme/memories')
    expect(await screen.findByText('No memories yet')).toBeInTheDocument()

    // both in one task: the second change happens while the first URL update is still a pending navigation
    fireEvent.change(screen.getByLabelText(/^Tag/), { target: { value: 'auth' } })
    fireEvent.submit(screen.getByRole('button', { name: 'Add tag' }).closest('form') as HTMLFormElement)
    expect(router.state.location.search).toBe('')
    fireEvent.click(screen.getByLabelText('Pinned only'))

    expect(await screen.findByText('No items match these filters')).toBeInTheDocument()
    await settled(router)
    expect(router.state.location.search).toBe('?tag=auth&pinned=1')
  })

  it('adds a tag filter from a row and loads more pages with the cursor', async () => {
    const m = mockApi({
      ...base('viewer'),
      'GET /api/v1/projects/acme/spaces/memories/items': (req) =>
        new Response(
          JSON.stringify(
            req.url.searchParams.get('cursor')
              ? { items: [summary({ id: 'c', handle: 'm3', title: 'Second page' })], next_cursor: null }
              : {
                  items: [summary({ id: 'a', handle: 'm1', title: 'First page', tags: ['db'] })],
                  next_cursor: 'cur1',
                },
          ),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    })
    const { router } = renderApp('/projects/acme/memories')
    await screen.findByRole('link', { name: 'First page' })
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }))
    expect(await screen.findByRole('link', { name: 'Second page' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument()
    expect(
      m.find('GET', '/api/v1/projects/acme/spaces/memories/items').at(-1)?.url.searchParams.get('cursor'),
    ).toBe('cur1')

    await userEvent.click(screen.getByRole('button', { name: 'Filter by tag db' }))
    await settled(router)
    expect(router.state.location.search).toBe('?tag=db')
  })
})

describe('SpaceListPage library', () => {
  const empty = { items: [], next_cursor: null }

  it('shows the subtitle, the footer and the empty state without the right', async () => {
    mockApi({
      ...base('editor'),
      'GET /api/v1/projects/acme/spaces/library/items': [200, empty],
    })
    renderApp('/projects/acme/library')
    expect(await screen.findByRole('heading', { name: 'Library' })).toBeInTheDocument()
    expect(screen.getByText(/Only people with the library right can change them/)).toBeInTheDocument()
    // an editor without the library right gets no New page
    expect(await screen.findByText('No library pages yet')).toBeInTheDocument()
    expect(screen.getByText('A project admin or a library editor can add pages here.')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'New page' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Shared → Library/ })).toHaveAttribute('href', '/shared/library')
    // the lifecycle filter has Active and Archived only
    const options = within(screen.getByLabelText('Lifecycle')).getAllByRole('option')
    expect(options.map((o) => o.textContent)).toEqual(['Active', 'Archived'])
    expect(screen.queryByLabelText('Pinned only')).not.toBeInTheDocument()
  })

  it('offers New page and Archive/Restore to a viewer holding the library right', async () => {
    mockApi({
      'GET /api/v1/me': [
        200,
        meFixture({}, [{ project: { id: 'p-acme', slug: 'acme', name: 'Acme' }, role: 'viewer' }]),
      ],
      'GET /api/v1/projects/acme': [200, projectFixture('acme', 'viewer', { can_edit_library: true })],
      'GET /api/v1/projects/acme/spaces/library/items': [
        200,
        {
          items: [
            summary({ id: 'l1', handle: 'L1', space: 'library', number: 1, title: 'Graphics guide' }),
            summary({
              id: 'l2',
              handle: 'L2',
              space: 'library',
              number: 2,
              title: 'Old guide',
              lifecycle: 'archived',
            }),
          ],
          next_cursor: null,
        },
      ],
    })
    renderApp('/projects/acme/library')
    expect(await screen.findByRole('link', { name: 'Graphics guide' })).toHaveAttribute(
      'href',
      '/projects/acme/i/L1',
    )
    expect(screen.getByRole('link', { name: 'New page' })).toHaveAttribute(
      'href',
      '/projects/acme/library/new',
    )
    expect(screen.getByRole('button', { name: 'Archive L1' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Restore L2' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Pin / })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Verify / })).not.toBeInTheDocument()
  })

  it('invites the right holder to write the first page', async () => {
    mockApi({
      ...base('admin'),
      'GET /api/v1/projects/acme': [200, projectFixture('acme', 'admin')],
      'GET /api/v1/projects/acme/spaces/library/items': [200, empty],
    })
    renderApp('/projects/acme/library')
    expect(await screen.findByText(/Write the guides agents must follow/)).toBeInTheDocument()
    expect(screen.getAllByRole('link', { name: 'New page' }).length).toBeGreaterThan(0)
  })
})

describe('SpaceListPage skills', () => {
  const empty = { items: [], next_cursor: null }
  const entry = (
    name: string,
    over: Partial<{
      origin: 'project' | 'shared'
      required: boolean
      enabled: boolean
      hidden_by: string | null
      n: number
    }> = {},
  ) => {
    const origin = over.origin ?? 'shared'
    const n = over.n ?? 1
    const required = over.required ?? false
    const enabled = over.enabled ?? false
    const hidden_by = over.hidden_by ?? null
    return {
      item: summary({
        id: `${origin}-${name}`,
        handle: origin === 'shared' ? `S:K${n}` : `K${n}`,
        project: origin === 'shared' ? '_shared' : 'acme',
        space: 'skills',
        number: n,
        title: `Title of ${name}`,
        type: null,
      }),
      name,
      description: `What ${name} does and when to use it.`,
      origin,
      required,
      enabled,
      active: origin === 'project' || (hidden_by === null && (required || enabled)),
      hidden_by,
    }
  }
  const catalog = (optional: string[], can_configure: boolean, hidden = false) => ({
    skills: [
      ...(hidden ? [entry('write-adr', { origin: 'project', n: 4 })] : []),
      entry('house-style', { required: true, n: 1 }),
      entry('review-pr', { enabled: optional.includes('review-pr'), n: 2 }),
      entry('write-adr', {
        enabled: optional.includes('write-adr'),
        hidden_by: hidden ? 'K4' : null,
        n: 3,
      }),
    ],
    optional,
    can_configure,
  })
  const row = (name: string) => screen.getByRole('link', { name }).closest('li') as HTMLElement

  it('shows the subtitle and the empty state without the right, with no pin or stale filters', async () => {
    mockApi({
      ...base('editor'),
      'GET /api/v1/projects/acme/spaces/skills/items': [200, empty],
      'GET /api/v1/projects/acme/skills': [200, { skills: [], optional: [], can_configure: false }],
    })
    renderApp('/projects/acme/skills')
    expect(await screen.findByRole('heading', { name: 'Skills' })).toBeInTheDocument()
    expect(screen.getByText(/Only people with the library right can change them/)).toBeInTheDocument()
    expect(await screen.findByText('No skills yet')).toBeInTheDocument()
    expect(screen.getByText('A project admin or a library editor can add skills here.')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'New skill' })).not.toBeInTheDocument()
    const options = within(screen.getByLabelText('Lifecycle')).getAllByRole('option')
    expect(options.map((o) => o.textContent)).toEqual(['Active', 'Archived'])
    expect(screen.queryByLabelText('Pinned only')).not.toBeInTheDocument()
    expect(await screen.findByText('No shared skills yet.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Shared → Skills/ })).toHaveAttribute('href', '/shared/skills')
  })

  it('offers New skill and Archive/Restore to a viewer holding the library right', async () => {
    mockApi({
      'GET /api/v1/me': [
        200,
        meFixture({}, [{ project: { id: 'p-acme', slug: 'acme', name: 'Acme' }, role: 'viewer' }]),
      ],
      'GET /api/v1/projects/acme': [200, projectFixture('acme', 'viewer', { can_edit_library: true })],
      'GET /api/v1/projects/acme/skills': [200, { skills: [], optional: [], can_configure: false }],
      'GET /api/v1/projects/acme/spaces/skills/items': [
        200,
        {
          items: [
            summary({ id: 'k1', handle: 'K1', space: 'skills', number: 1, title: 'Review a PR' }),
            summary({
              id: 'k2',
              handle: 'K2',
              space: 'skills',
              number: 2,
              title: 'Old skill',
              lifecycle: 'archived',
            }),
          ],
          next_cursor: null,
        },
      ],
    })
    renderApp('/projects/acme/skills')
    expect(await screen.findByRole('link', { name: 'Review a PR' })).toHaveAttribute(
      'href',
      '/projects/acme/i/K1',
    )
    expect(screen.getByRole('link', { name: 'New skill' })).toHaveAttribute(
      'href',
      '/projects/acme/skills/new',
    )
    expect(screen.getByRole('button', { name: 'Archive K1' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Restore K2' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Pin / })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Verify / })).not.toBeInTheDocument()
    expect(screen.queryByRole('columnheader', { name: 'Verified' })).not.toBeInTheDocument()
  })

  it('lists shared skills: required always on, optional with a switch a project admin flips', async () => {
    const m = mockApi({
      ...base('admin'),
      'GET /api/v1/projects/acme': [200, projectFixture('acme', 'admin')],
      'GET /api/v1/projects/acme/spaces/skills/items': [200, empty],
      'GET /api/v1/projects/acme/skills': [
        [200, catalog(['gone-skill'], true)],
        [200, catalog(['gone-skill', 'review-pr'], true)],
      ],
      'PATCH /api/v1/projects/acme': [200, projectFixture('acme', 'admin')],
    })
    renderApp('/projects/acme/skills')
    const panel = await screen.findByRole('region', { name: 'Shared skills' })
    const required = await within(panel).findByRole('switch', { name: 'Use house-style in this project' })
    expect(required).toBeChecked()
    expect(required).toBeDisabled()
    expect(within(row('house-style')).getByText('required')).toBeInTheDocument()
    expect(within(row('house-style')).getByText('Always on')).toBeInTheDocument()
    expect(within(row('house-style')).getByText('S:K1')).toBeInTheDocument()
    expect(within(row('house-style')).getByText('What house-style does and when to use it.')).toBeVisible()
    expect(screen.getByRole('link', { name: 'house-style' })).toHaveAttribute('href', '/shared/i/K1')

    const optional = within(panel).getByRole('switch', { name: 'Use review-pr in this project' })
    expect(optional).not.toBeChecked()
    expect(optional).toBeEnabled()
    expect(within(row('review-pr')).getByText('optional')).toBeInTheDocument()
    await userEvent.click(optional)
    // the whole list is sent, with the stored name no live shared skill carries
    await waitFor(() =>
      expect(m.find('PATCH', '/api/v1/projects/acme')[0]?.body).toEqual({
        settings: { skills: { optional: ['gone-skill', 'review-pr'] } },
      }),
    )
    await waitFor(() =>
      expect(within(panel).getByRole('switch', { name: 'Use review-pr in this project' })).toBeChecked(),
    )
    expect(await screen.findByText('review-pr is on in this project')).toBeInTheDocument()
  })

  it('switching an optional skill off drops its name from the list', async () => {
    const m = mockApi({
      ...base('admin'),
      'GET /api/v1/projects/acme': [200, projectFixture('acme', 'admin')],
      'GET /api/v1/projects/acme/spaces/skills/items': [200, empty],
      'GET /api/v1/projects/acme/skills': [200, catalog(['review-pr', 'write-adr'], true)],
      'PATCH /api/v1/projects/acme': [200, projectFixture('acme', 'admin')],
    })
    renderApp('/projects/acme/skills')
    const on = await screen.findByRole('switch', { name: 'Use review-pr in this project' })
    expect(on).toBeChecked()
    await userEvent.click(on)
    await waitFor(() =>
      expect(m.find('PATCH', '/api/v1/projects/acme')[0]?.body).toEqual({
        settings: { skills: { optional: ['write-adr'] } },
      }),
    )
  })

  it('a second switch flipped before the catalog reloads keeps the first one', async () => {
    // the server as it behaves: the PATCH answers the stored list, the catalog GET is slow
    let stored: string[] = []
    let releaseRefetch: () => void = () => {}
    let gets = 0
    const m = mockApi({
      ...base('admin'),
      'GET /api/v1/projects/acme': [200, projectFixture('acme', 'admin')],
      'GET /api/v1/projects/acme/spaces/skills/items': [200, empty],
      'GET /api/v1/projects/acme/skills': async () => {
        const answer = catalog([...stored], true)
        if (++gets > 1) await new Promise<void>((r) => (releaseRefetch = r))
        return json(200, answer)
      },
      'PATCH /api/v1/projects/acme': (req) => {
        stored = [
          ...(req.body as { settings: { skills: { optional: string[] } } }).settings.skills.optional,
        ].sort()
        const project = projectFixture('acme', 'admin')
        return json(200, { ...project, settings: { ...project.settings, skills: { optional: stored } } })
      },
    })
    renderApp('/projects/acme/skills')
    const sw = (name: string) => screen.getByRole('switch', { name: `Use ${name} in this project` })
    await userEvent.click(await screen.findByRole('switch', { name: 'Use review-pr in this project' }))
    // on at once, from the PATCH answer, while the catalog reload is still on its way
    await waitFor(() => expect(sw('review-pr')).toBeChecked())
    await waitFor(() => expect(sw('write-adr')).toBeEnabled())
    await userEvent.click(sw('write-adr'))
    await waitFor(() => expect(m.find('PATCH', '/api/v1/projects/acme')).toHaveLength(2))
    expect(m.find('PATCH', '/api/v1/projects/acme')[1]?.body).toEqual({
      settings: { skills: { optional: ['review-pr', 'write-adr'] } },
    })
    await waitFor(() => expect(sw('write-adr')).toBeChecked())
    expect(sw('review-pr')).toBeChecked()
    expect(stored).toEqual(['review-pr', 'write-adr'])
    releaseRefetch()
  })

  it('a refused change says so and leaves the switch as it was', async () => {
    const m = mockApi({
      ...base('admin'),
      'GET /api/v1/projects/acme': [200, projectFixture('acme', 'admin')],
      'GET /api/v1/projects/acme/spaces/skills/items': [200, empty],
      'GET /api/v1/projects/acme/skills': [200, catalog([], true)],
      'PATCH /api/v1/projects/acme': apiError(403, 'forbidden_role', { message: 'Project admins only.' }),
    })
    renderApp('/projects/acme/skills')
    const off = await screen.findByRole('switch', { name: 'Use review-pr in this project' })
    await userEvent.click(off)
    expect(await screen.findByText(/Project admins only/)).toBeInTheDocument()
    expect(screen.queryByText('review-pr is on in this project')).not.toBeInTheDocument()
    const after = screen.getByRole('switch', { name: 'Use review-pr in this project' })
    expect(after).not.toBeChecked()
    await waitFor(() => expect(after).toBeEnabled())
    expect(m.find('GET', '/api/v1/projects/acme/skills')).toHaveLength(1)
  })

  it('shows the state read-only to someone who cannot configure the project', async () => {
    mockApi({
      ...base('editor'),
      'GET /api/v1/projects/acme/spaces/skills/items': [200, empty],
      'GET /api/v1/projects/acme/skills': [200, catalog(['review-pr'], false)],
    })
    renderApp('/projects/acme/skills')
    const on = await screen.findByRole('switch', { name: 'Use review-pr in this project' })
    expect(on).toBeChecked()
    expect(on).toBeDisabled()
    const off = screen.getByRole('switch', { name: 'Use write-adr in this project' })
    expect(off).not.toBeChecked()
    expect(off).toBeDisabled()
    expect(within(row('review-pr')).getByText('On')).toBeInTheDocument()
    expect(within(row('write-adr')).getByText('Off')).toBeInTheDocument()
    expect(screen.getByText(/A project admin switches optional skills on or off/)).toBeInTheDocument()
  })

  it('says when a project skill of the same name replaces a shared one', async () => {
    mockApi({
      ...base('admin'),
      'GET /api/v1/projects/acme': [200, projectFixture('acme', 'admin')],
      'GET /api/v1/projects/acme/spaces/skills/items': [200, empty],
      'GET /api/v1/projects/acme/skills': [200, catalog(['write-adr'], true, true)],
    })
    renderApp('/projects/acme/skills')
    const panel = await screen.findByRole('region', { name: 'Shared skills' })
    const note = await within(panel).findByText(/has the same name and replaces it/)
    expect(note).toHaveTextContent('Not used here: this project’s own skill K4 has the same name')
    expect(within(note).getByRole('link', { name: 'K4' })).toHaveAttribute('href', '/projects/acme/i/K4')
    // the project's own skills are not repeated in the shared block
    expect(within(panel).getAllByRole('listitem')).toHaveLength(3)
  })

  it('on /shared marks each skill required or optional and has no shared block', async () => {
    const m = mockApi({
      'GET /api/v1/me': [200, meFixture({ is_admin: true })],
      'GET /api/v1/projects/_shared': [200, projectFixture('_shared', 'admin')],
      'GET /api/v1/projects/_shared/spaces/skills/items': [
        200,
        {
          items: [
            summary({ id: 'shared-house-style', handle: 'K1', space: 'skills', title: 'House style' }),
            summary({ id: 'shared-review-pr', handle: 'K2', space: 'skills', title: 'Review a PR' }),
          ],
          next_cursor: null,
        },
      ],
      'GET /api/v1/projects/_shared/skills': [
        200,
        {
          skills: [
            { ...entry('house-style', { required: true, n: 1 }), origin: 'project' },
            { ...entry('review-pr', { n: 2 }), origin: 'project' },
          ],
          optional: [],
          can_configure: true,
        },
      ],
    })
    renderApp('/shared/skills')
    const first = (await screen.findByRole('link', { name: 'House style' })).closest('tr') as HTMLElement
    expect(await within(first).findByText('required')).toBeInTheDocument()
    const second = screen.getByRole('link', { name: 'Review a PR' }).closest('tr') as HTMLElement
    expect(within(second).getByText('optional')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'New skill' })).toHaveAttribute('href', '/shared/skills/new')
    expect(screen.queryByRole('region', { name: 'Shared skills' })).not.toBeInTheDocument()
    expect(screen.getByText(/A required skill is given to the agents of every project/)).toBeInTheDocument()
    expect(m.find('GET', '/api/v1/projects/_shared/skills')).toHaveLength(1)
  })

  it('does not ask for the catalog on other spaces', async () => {
    const m = mockApi({
      ...base('viewer'),
      'GET /api/v1/projects/acme/spaces/library/items': [200, empty],
    })
    renderApp('/projects/acme/library')
    expect(await screen.findByText('No library pages yet')).toBeInTheDocument()
    expect(m.find('GET', '/api/v1/projects/acme/skills')).toHaveLength(0)
    expect(screen.queryByRole('region', { name: 'Shared skills' })).not.toBeInTheDocument()
  })
})
