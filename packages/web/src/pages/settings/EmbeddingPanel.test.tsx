import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import type { ProjectJson } from '../../api/types'
import { projectFixture } from '../../test/browseFixtures'
import {
  enabledModelFixture,
  enabledModelsFixture,
  GEMMA_TAG,
  LOCAL_TAG,
  projectEmbeddingFixture,
} from '../../test/embeddingFixtures'
import { meFixture, mockApi, type Reply, renderInRouter } from '../../test/utils'
import { EmbeddingPanel } from './EmbeddingPanel'

const region = () => screen.getByRole('region', { name: 'Embedding' })
const VENDOR_TAG = 'openai:text-embedding-3-small/1536'

/** Built-in (local), Ollama (self-hosted) and OpenAI (vendor) with two models. */
const enabled = enabledModelsFixture({
  models: [
    ...enabledModelsFixture().models,
    enabledModelFixture({
      tag: VENDOR_TAG,
      provider: 'openai',
      provider_label: 'OpenAI',
      kind: 'openai',
      host_class: 'vendor',
      label: 'text-embedding-3-small',
      dims: 1536,
      remote: true,
      multilingual: true,
      is_provider_default: true,
    }),
    enabledModelFixture({
      tag: 'openai:text-embedding-3-large/1024',
      provider: 'openai',
      provider_label: 'OpenAI',
      kind: 'openai',
      host_class: 'vendor',
      label: 'text-embedding-3-large',
      dims: 1024,
      remote: true,
      multilingual: true,
      is_provider_default: false,
    }),
  ],
})

function project(
  embedding: Partial<ProjectJson['embedding']> = {},
  settings: ProjectJson['settings']['embedding'] = { provider: 'local' },
): ProjectJson {
  const p = projectFixture('acme', 'admin') as unknown as ProjectJson
  return {
    ...p,
    settings: { ...p.settings, embedding: settings },
    embedding: projectEmbeddingFixture(embedding),
  }
}

function routes(p: ProjectJson, extra: Record<string, Reply | Reply[]> = {}) {
  return {
    'GET /api/v1/embedding/models/enabled': [200, enabled] as Reply,
    'GET /api/v1/projects/acme': [200, p] as Reply,
    'GET /api/v1/projects/acme/jobs': [
      200,
      { embedding: { ...p.embedding, providers_enabled: [] }, runs: [] },
    ] as Reply,
    'PATCH /api/v1/projects/acme': [200, p] as Reply,
    ...extra,
  }
}

describe('EmbeddingPanel picker (embedding-providers.md section 11.3)', () => {
  it('says which model search uses, and groups the enabled models by provider', async () => {
    const p = project()
    mockApi(routes(p))
    renderInRouter(<EmbeddingPanel project={p} />, '/projects/acme/settings')
    const select = await screen.findByLabelText('Model')
    const panel = screen.getByRole('region', { name: 'Embedding' })
    expect(panel).toHaveTextContent(
      'Search uses: multilingual-e5-small (Built-in, 384 dims), provider default.',
    )
    expect(select).toHaveValue('p:local')
    const groups = within(select).getAllByRole('group')
    expect(groups.map((g) => g.getAttribute('label'))).toEqual(['Built-in', 'Ollama', 'OpenAI'])
    const openai = groups[2] as HTMLElement
    expect(
      within(openai)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual([
      'Provider default (currently text-embedding-3-small)',
      'text-embedding-3-small · 1536 dims · vendor · multilingual',
      'text-embedding-3-large · 1024 dims · vendor · multilingual',
    ])
    expect(
      within(groups[1] as HTMLElement).getByRole('option', { name: /^EmbeddingGemma ·/ }),
    ).toHaveTextContent('EmbeddingGemma · 768 dims · self-hosted · multilingual')
    expect(screen.getByRole('button', { name: 'Save model' })).toBeDisabled()
  })

  it('pins a model: the warning names the provider and its host class, and the patch carries model', async () => {
    const p = project()
    const m = mockApi(routes(p))
    renderInRouter(<EmbeddingPanel project={p} />, '/projects/acme/settings')
    await userEvent.selectOptions(await screen.findByLabelText('Model'), `m:${VENDOR_TAG}`)
    expect(within(region()).getByRole('status')).toHaveTextContent(
      'Item text and search queries of this project will be sent to OpenAI (a vendor service). Keys stay on the server.',
    )
    await userEvent.click(screen.getByRole('button', { name: 'Save model' }))
    await waitFor(() => expect(m.find('PATCH', '/api/v1/projects/acme')).toHaveLength(1))
    expect(m.find('PATCH', '/api/v1/projects/acme')[0]?.body).toEqual({
      settings: { embedding: { provider: 'openai', model: VENDOR_TAG } },
    })
  })

  it('a self-hosted provider default is "a self-hosted server"; following a default sends model null', async () => {
    const p = project({ model: LOCAL_TAG, pinned: true }, { provider: 'local', model: LOCAL_TAG })
    const m = mockApi(routes(p))
    renderInRouter(<EmbeddingPanel project={p} />, '/projects/acme/settings')
    const select = await screen.findByLabelText('Model')
    expect(select).toHaveValue(`m:${LOCAL_TAG}`)
    expect(screen.getByRole('region', { name: 'Embedding' })).toHaveTextContent('pinned.')
    await userEvent.selectOptions(select, 'p:ollama')
    expect(within(region()).getByRole('status')).toHaveTextContent('sent to Ollama (a self-hosted server)')
    await userEvent.click(screen.getByRole('button', { name: 'Save model' }))
    await waitFor(() => expect(m.find('PATCH', '/api/v1/projects/acme')).toHaveLength(1))
    expect(m.find('PATCH', '/api/v1/projects/acme')[0]?.body).toEqual({
      settings: { embedding: { provider: 'ollama', model: null } },
    })
  })

  it('keeps a pinned model that is no longer enabled selectable as the current value', async () => {
    const gone = 'voyage:voyage-3.5/1024'
    const p = project({ model: gone, label: 'voyage-3.5', pinned: true }, { provider: 'voyage', model: gone })
    mockApi(routes(p))
    renderInRouter(<EmbeddingPanel project={p} />, '/projects/acme/settings')
    const select = await screen.findByLabelText('Model')
    expect(select).toHaveValue(`m:${gone}`)
    expect(within(select).getByRole('option', { name: 'voyage-3.5 (no longer enabled)' })).toBeInTheDocument()
    // nothing is sent until another model is chosen
    expect(screen.getByRole('button', { name: 'Save model' })).toBeDisabled()
  })
})

describe('EmbeddingPanel queue state (section 11.3)', () => {
  it('shows waiting and held chunks', async () => {
    const p = project({ pending: 12, parked: 1 })
    mockApi(routes(p))
    renderInRouter(<EmbeddingPanel project={p} />, '/projects/acme/settings')
    expect(await screen.findByText('12 chunks waiting for embeddings.')).toBeInTheDocument()
    expect(screen.getByText('1 chunk failed repeatedly and is on hold.')).toBeInTheDocument()
  })

  it('a project admin gets the fixed text of the error kind, an instance admin also the message', async () => {
    const err = {
      kind: 'unreachable',
      message: 'unreachable: connect ECONNREFUSED',
      at: '2026-11-30T10:00:00Z',
    }
    const asMember = project({ last_error: { kind: 'unreachable', at: err.at } })
    mockApi({ ...routes(asMember), 'GET /api/v1/me': [200, meFixture()] })
    const { unmount } = renderInRouter(<EmbeddingPanel project={asMember} />, '/projects/acme/settings')
    const alert = await within(await screen.findByRole('region', { name: 'Embedding' })).findByRole('alert')
    expect(alert).toHaveTextContent('The embedding provider cannot be reached.')
    expect(alert).toHaveTextContent('An instance admin can see details under Admin, Embedding.')
    expect(alert).not.toHaveTextContent('ECONNREFUSED')
    unmount()

    const asAdmin = project({ last_error: err })
    mockApi({ ...routes(asAdmin), 'GET /api/v1/me': [200, meFixture({ is_admin: true })] })
    renderInRouter(<EmbeddingPanel project={asAdmin} />, '/projects/acme/settings')
    const full = await within(await screen.findByRole('region', { name: 'Embedding' })).findByRole('alert')
    await waitFor(() => expect(full).toHaveTextContent('unreachable: connect ECONNREFUSED'))
    expect(within(full).getByRole('link', { name: 'Admin, Embedding' })).toHaveAttribute(
      'href',
      '/admin/embedding?tab=failures',
    )
  })

  it('says why a model cannot embed (a changed Ollama model waits for an admin)', async () => {
    const p = project({ model: GEMMA_TAG, label: 'EmbeddingGemma', provider_state: 'model_changed' })
    mockApi(routes(p))
    renderInRouter(<EmbeddingPanel project={p} />, '/projects/acme/settings')
    expect(
      await screen.findByText(
        'The model changed on the provider; embedding waits until an instance admin accepts it.',
      ),
    ).toBeInTheDocument()
  })
})

describe('EmbeddingPanel re-embed progress (embedding-providers.md section 3.8)', () => {
  it('counts target chunks when the server sends them', async () => {
    const p = project({
      model: LOCAL_TAG,
      target: GEMMA_TAG,
      remaining: 0,
      target_pending: 30,
      target_total: 120,
    })
    mockApi(routes(p))
    renderInRouter(<EmbeddingPanel project={p} />, '/projects/acme/settings')
    expect(await screen.findByText(/30 chunks remaining/)).toBeInTheDocument()
    const bar = screen.getByLabelText('Re-embedding progress')
    expect(bar).toHaveAttribute('max', '120')
    expect(bar).toHaveAttribute('value', '90')
  })

  it('shows target chunks parked mid re-embed from the polled jobs endpoint', async () => {
    const p = project({
      model: LOCAL_TAG,
      target: GEMMA_TAG,
      target_pending: 30,
      target_total: 120,
      parked: 0,
    })
    mockApi(
      routes(p, {
        'GET /api/v1/projects/acme/jobs': [
          200,
          { embedding: { ...p.embedding, parked: 4, providers_enabled: [LOCAL_TAG, GEMMA_TAG] }, runs: [] },
        ],
      }),
    )
    renderInRouter(<EmbeddingPanel project={p} />, '/projects/acme/settings')
    expect(await screen.findByText('4 chunks failed repeatedly and are on hold.')).toBeInTheDocument()
  })

  it('falls back to items from a server before 0.10', async () => {
    const p = {
      ...project(),
      embedding: { model: 'e5', target: GEMMA_TAG, remaining: 3 },
    } as unknown as ProjectJson
    mockApi(routes(p))
    renderInRouter(<EmbeddingPanel project={p} />, '/projects/acme/settings')
    expect(await screen.findByText(/3 items remaining/)).toBeInTheDocument()
  })
})
