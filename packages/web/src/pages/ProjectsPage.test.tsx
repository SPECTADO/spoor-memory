import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import type { ProjectListEmbeddingJson } from '../api/types'
import { GEMMA_TAG, projectListEmbeddingFixture } from '../test/embeddingFixtures'
import { apiError, meFixture, mockApi, renderApp } from '../test/utils'
import { suggestProjectSlug } from './ProjectsPage'

const list = {
  items: [
    {
      slug: 'acme',
      name: 'Acme',
      description: 'Main app',
      role: 'editor',
      counts: { memories: 12, decisions: 3, docs: 4, library: 2, skills: 5 },
      review_total: 2,
    },
  ],
}

describe('suggestProjectSlug', () => {
  it('slugifies and fits the 40-character project slug', () => {
    expect(suggestProjectSlug('My New Project')).toBe('my-new-project')
    expect(suggestProjectSlug(`${'x'.repeat(39)} yz`).length).toBeLessThanOrEqual(40)
    expect(suggestProjectSlug(`${'x'.repeat(39)} yz`).endsWith('-')).toBe(false)
  })
})

describe('ProjectsPage', () => {
  it('lists projects with counts, role and review badge, plus the shared card; no create for members', async () => {
    mockApi({ 'GET /api/v1/me': [200, meFixture()], 'GET /api/v1/projects': [200, list] })
    renderApp('/projects')
    const link = await screen.findByRole('link', { name: 'Acme' })
    expect(link).toHaveAttribute('href', '/projects/acme')
    const card = link.closest('article') as HTMLElement
    expect(within(card).getByText('12')).toBeInTheDocument()
    expect(within(card).getByText('editor')).toBeInTheDocument()
    expect(within(card).getByText('2 to review')).toBeInTheDocument()
    expect(within(card).getByText('library')).toBeInTheDocument()
    expect(within(card).getByText('skills')).toBeInTheDocument()
    expect(within(card).getByText('5', { selector: 'dd' })).toBeInTheDocument()
    expect(within(card).getByText('2', { selector: 'dd' })).toBeInTheDocument()
    expect(screen.getAllByRole('link', { name: 'Shared knowledge' })[0]).toHaveAttribute('href', '/shared')
    expect(screen.queryByRole('button', { name: 'New project' })).not.toBeInTheDocument()
  })

  it('lets an instance admin create a project, mapping slug_taken to the slug field', async () => {
    const created = {
      id: 'p2',
      slug: 'new-thing',
      name: 'New Thing',
      description: '',
      kind: 'project',
      settings: {},
      role: 'admin',
      embedding: { model: 'e5', target: null, remaining: 0 },
      created_at: '2026-10-19T00:00:00Z',
    }
    const m = mockApi({
      'GET /api/v1/me': [200, meFixture({ is_admin: true })],
      'GET /api/v1/projects': [200, list],
      'POST /api/v1/projects': [apiError(409, 'slug_taken'), [201, created]],
      'GET /api/v1/projects/new-thing': [200, created],
      'GET /api/v1/projects/new-thing/review': [
        200,
        { counts: { stale: 0, archived: 0, expiring: 0, conflicts: 0, push_conflicts: 0 } },
      ],
    })
    const { router } = renderApp('/projects')
    await userEvent.click(await screen.findByRole('button', { name: 'New project' }))
    const dialog = await screen.findByRole('dialog', { name: 'New project' })
    await userEvent.type(within(dialog).getByLabelText(/^Name/), 'New Thing')
    expect(within(dialog).getByLabelText(/^Slug/)).toHaveValue('new-thing')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create project' }))
    expect(await within(dialog).findByText('This slug is taken.')).toBeInTheDocument()

    await userEvent.click(within(dialog).getByRole('button', { name: 'Create project' }))
    expect(await screen.findByText('Project New Thing created.')).toBeInTheDocument()
    // the dashboard is a lazy route: the location changes once its chunk has loaded
    await waitFor(() => expect(router.state.location.pathname).toBe('/projects/new-thing'))
    expect(m.find('POST', '/api/v1/projects')[1]?.body).toEqual({
      slug: 'new-thing',
      name: 'New Thing',
      description: '',
    })
  })

  it('validates the slug locally', async () => {
    const m = mockApi({
      'GET /api/v1/me': [200, meFixture({ is_admin: true })],
      'GET /api/v1/projects': [200, { items: [] }],
    })
    renderApp('/projects')
    await userEvent.click((await screen.findAllByRole('button', { name: 'New project' }))[0] as HTMLElement)
    const dialog = await screen.findByRole('dialog', { name: 'New project' })
    await userEvent.type(within(dialog).getByLabelText(/^Name/), 'API')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create project' }))
    expect(await within(dialog).findByText(/some words are reserved/)).toBeInTheDocument()
    expect(m.find('POST', '/api/v1/projects')).toHaveLength(0)
  })
})

describe('ProjectsPage embedding line (embedding-providers.md section 11.4)', () => {
  const withEmbedding = (embedding: Partial<ProjectListEmbeddingJson>) => ({
    items: [{ ...list.items[0], embedding: projectListEmbeddingFixture(embedding) }],
  })
  const card = async () =>
    (await screen.findByRole('link', { name: 'Acme' })).closest('article') as HTMLElement

  it('shows the model, provider and dims, with the full tag as a tooltip', async () => {
    mockApi({
      'GET /api/v1/me': [200, meFixture()],
      'GET /api/v1/projects': [
        200,
        withEmbedding({ model: GEMMA_TAG, label: 'EmbeddingGemma', provider_label: 'Ollama' }),
      ],
    })
    renderApp('/projects')
    const line = within(await card()).getByText('EmbeddingGemma · Ollama · 768')
    expect(line.closest('[title]')).toHaveAttribute('title', GEMMA_TAG)
    expect(within(await card()).queryByText(/pending|parked|failing|re-embedding/)).not.toBeInTheDocument()
  })

  it.each([
    [{ target: GEMMA_TAG, target_pending: 40, error: true, parked: 2, pending: 5 }, 're-embedding · 40 left'],
    [{ error: true, parked: 2, pending: 5 }, 'failing'],
    [{ parked: 2, pending: 5 }, '2 parked'],
    [{ pending: 5 }, '5 pending'],
  ])('shows at most one state badge, in order: %o gives "%s"', async (embedding, badge) => {
    mockApi({ 'GET /api/v1/me': [200, meFixture()], 'GET /api/v1/projects': [200, withEmbedding(embedding)] })
    renderApp('/projects')
    const c = await card()
    expect(within(c).getByText(badge)).toBeInTheDocument()
    expect(within(c).getAllByText(/re-embedding ·|^failing$|parked$|pending$/)).toHaveLength(1)
  })

  it('leaves the line out for a server that sends no embedding', async () => {
    mockApi({ 'GET /api/v1/me': [200, meFixture()], 'GET /api/v1/projects': [200, list] })
    renderApp('/projects')
    expect(within(await card()).queryByText(/Embedding model/)).not.toBeInTheDocument()
  })
})

describe('ProjectsPage Live button (embedding-providers.md section 21)', () => {
  const live = (slug: string, live_count: number) => ({
    slug,
    name: slug,
    live: {
      enabled: true,
      now: '2026-11-30T10:00:00Z',
      timeout_s: 120,
      live_count,
      working_count: 0,
      sessions: [],
    },
  })

  it('links to /live with the number of active sessions in all projects', async () => {
    mockApi({
      'GET /api/v1/me': [200, meFixture()],
      'GET /api/v1/projects': [200, list],
      'GET /api/v1/live': [200, { projects: [live('acme', 2), live('beta', 1)] }],
    })
    renderApp('/projects')
    const button = await screen.findByRole('link', { name: 'Live sessions: 3 active' })
    expect(button).toHaveAttribute('href', '/live')
    expect(button).toHaveTextContent('Live3')
  })

  it('shows the button without a count when the live list fails', async () => {
    mockApi({
      'GET /api/v1/me': [200, meFixture()],
      'GET /api/v1/projects': [200, list],
      'GET /api/v1/live': [500, { error: 'internal', request_id: 'r' }],
    })
    renderApp('/projects')
    await screen.findByRole('link', { name: 'Acme' })
    const links = screen.getAllByRole('link', { name: 'Live sessions' })
    expect(links.some((l) => l.textContent === 'Live')).toBe(true)
  })
})
