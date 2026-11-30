import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import type { ProjectListEmbeddingJson } from '../../api/types'
import { GEMMA_TAG, LOCAL_TAG, projectListEmbeddingFixture } from '../../test/embeddingFixtures'
import { meFixture, mockApi, renderApp } from '../../test/utils'

const project = (slug: string, embedding?: Partial<ProjectListEmbeddingJson>) => ({
  slug,
  name: slug[0]?.toUpperCase() + slug.slice(1),
  description: '',
  role: 'admin',
  counts: { memories: 1, decisions: 0, docs: 0, library: 0, skills: 0 },
  review_total: 0,
  ...(embedding && { embedding: projectListEmbeddingFixture(embedding) }),
})

const list = {
  items: [
    project('alpha', { pinned: false }),
    project('beta', {
      model: GEMMA_TAG,
      label: 'EmbeddingGemma',
      provider_label: 'Ollama',
      pinned: true,
      error: true,
    }),
    project('gamma', { target: GEMMA_TAG, target_label: 'EmbeddingGemma', target_pending: 7 }),
    project('old'),
  ],
}

function rowOf(name: string): HTMLElement {
  return screen.getByRole('link', { name }).closest('tr') as HTMLElement
}

describe('ProjectsAdminPage model columns (embedding-providers.md section 11.5)', () => {
  it('shows each project model (pinned marked, tag as tooltip) and its embedding state, "ok" when fine', async () => {
    mockApi({ 'GET /api/v1/me': [200, meFixture({ is_admin: true })], 'GET /api/v1/projects': [200, list] })
    renderApp('/admin/projects')
    const table = await screen.findByRole('table', { name: 'Projects' })
    expect(within(table).getByRole('columnheader', { name: 'Model' })).toBeInTheDocument()
    expect(within(table).getByRole('columnheader', { name: 'Embeddings' })).toBeInTheDocument()

    const alpha = rowOf('Alpha')
    expect(within(alpha).getByText('multilingual-e5-small')).toHaveAttribute('title', LOCAL_TAG)
    expect(within(alpha).queryByText('pinned')).not.toBeInTheDocument()
    expect(within(alpha).getByText('ok')).toBeInTheDocument()

    const beta = rowOf('Beta')
    expect(within(beta).getByText('EmbeddingGemma')).toHaveAttribute('title', GEMMA_TAG)
    expect(within(beta).getByText('pinned')).toBeInTheDocument()
    expect(within(beta).getByText('failing')).toBeInTheDocument()

    expect(within(rowOf('Gamma')).getByText('re-embedding · 7 left')).toBeInTheDocument()
    // a server before 0.10 sends no embedding
    expect(within(rowOf('Old')).getAllByText('—')).toHaveLength(2)
  })

  it('?model= keeps the projects that use the model, as active model or as target, and "Show all" clears it', async () => {
    mockApi({ 'GET /api/v1/me': [200, meFixture({ is_admin: true })], 'GET /api/v1/projects': [200, list] })
    const { router } = renderApp(`/admin/projects?model=${encodeURIComponent(GEMMA_TAG)}`)
    const table = await screen.findByRole('table', { name: 'Projects' })
    expect(
      within(table)
        .getAllByRole('link', { name: /^(Alpha|Beta|Gamma|Old)$/ })
        .map((l) => l.textContent),
    ).toEqual(['Beta', 'Gamma'])
    expect(screen.getByText(/Projects using/)).toHaveTextContent(`Projects using ${GEMMA_TAG}: 2`)
    await userEvent.click(screen.getByRole('button', { name: 'Show all' }))
    expect(router.state.location.search).toBe('')
    await waitFor(() =>
      expect(
        within(screen.getByRole('table', { name: 'Projects' })).getAllByRole('link', {
          name: /^(Alpha|Beta|Gamma|Old)$/,
        }),
      ).toHaveLength(4),
    )
  })

  it('says so when no project uses the model', async () => {
    mockApi({ 'GET /api/v1/me': [200, meFixture({ is_admin: true })], 'GET /api/v1/projects': [200, list] })
    renderApp('/admin/projects?model=voyage%3Avoyage-3.5%2F1024')
    expect(await screen.findByText('No project uses this model.')).toBeInTheDocument()
  })
})
