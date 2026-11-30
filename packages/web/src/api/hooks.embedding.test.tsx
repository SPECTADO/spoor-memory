import { QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createQueryClient } from '../queryClient'
import {
  embeddingConfigFixture,
  embeddingRoutes,
  GEMMA_TAG,
  ollamaProviderFixture,
  pullFixture,
} from '../test/embeddingFixtures'
import { apiError, json, mockApi } from '../test/utils'
import { isApiError } from './client'
import {
  flattenPages,
  useCreateEmbeddingModel,
  useEmbeddingConfig,
  useEmbeddingFailures,
  useEnabledModels,
  useOpenPulls,
  usePatchEmbeddingModel,
  usePatchEmbeddingProvider,
  useProbeEmbeddingProvider,
  useRetryEmbedding,
  useSetProviderDefaultModel,
  useStartEmbeddingPull,
} from './hooks'
import { qk } from './keys'
import type { EmbeddingConfigResponse } from './types'

function setup() {
  const qc = createQueryClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  )
  return { qc, wrapper }
}

/** Cache entries a config write must refresh (section 11.1): seeded, so their invalidation can be read. */
function seedViews(qc: ReturnType<typeof createQueryClient>) {
  qc.setQueryData(qk.projects(), { items: [] })
  qc.setQueryData(qk.project('acme'), { slug: 'acme' })
  qc.setQueryData(qk.adminStatus(), {})
  qc.setQueryData(qk.instanceModels(), { default: 'x', models: [] })
}
const invalidated = (qc: ReturnType<typeof createQueryClient>, key: readonly unknown[]) =>
  qc.getQueryState(key)?.isInvalidated === true

afterEach(() => {
  vi.useRealTimers()
})

describe('embedding reads', () => {
  it('reads the config and the enabled models', async () => {
    const api = mockApi(embeddingRoutes())
    const { wrapper } = setup()
    const { result } = renderHook(() => ({ config: useEmbeddingConfig(), enabled: useEnabledModels() }), {
      wrapper,
    })
    await waitFor(() =>
      expect(result.current.config.data?.providers.map((p) => p.id)).toEqual(['local', 'ollama']),
    )
    await waitFor(() => expect(result.current.enabled.data?.models.map((m) => m.tag)).toContain(GEMMA_TAG))
    expect(api.find('GET', '/api/v1/embedding/models/enabled')).toHaveLength(1)
  })

  it('does not ask for the config when disabled (not an instance admin)', async () => {
    const api = mockApi(embeddingRoutes())
    const { wrapper } = setup()
    renderHook(() => useEmbeddingConfig(false), { wrapper })
    await new Promise((r) => setTimeout(r, 20))
    expect(api.find('GET', '/api/v1/embedding/config')).toHaveLength(0)
  })

  it('sends the failure filters and pages by cursor', async () => {
    const api = mockApi({
      ...embeddingRoutes(),
      'GET /api/v1/embedding/failures': (req) =>
        json(
          200,
          req.url.searchParams.get('cursor')
            ? { items: [{ chunk_id: 'c2' }], next_cursor: null }
            : { items: [{ chunk_id: 'c1' }], next_cursor: 'n1' },
        ),
    })
    const { wrapper } = setup()
    const { result } = renderHook(() => useEmbeddingFailures({ model: GEMMA_TAG, parked: true }), { wrapper })
    await waitFor(() => expect(flattenPages(result.current.data)).toHaveLength(1))
    const first = api.find('GET', '/api/v1/embedding/failures')[0]
    expect(first?.url.searchParams.get('model')).toBe(GEMMA_TAG)
    expect(first?.url.searchParams.get('parked')).toBe('true')
    await act(() => result.current.fetchNextPage())
    await waitFor(() =>
      expect(flattenPages(result.current.data).map((r) => r.chunk_id)).toEqual(['c1', 'c2']),
    )
    expect(api.find('GET', '/api/v1/embedding/failures')[1]?.url.searchParams.get('cursor')).toBe('n1')
  })
})

describe('useOpenPulls', () => {
  it('polls every 2 s while a pull is open, refreshes the config when it ends, then stops', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const running = pullFixture()
    const api = mockApi({
      ...embeddingRoutes(),
      'GET /api/v1/embedding/pulls': [
        [200, { items: [running] }],
        [200, { items: [running] }],
        [200, { items: [] }],
      ],
    })
    const { qc, wrapper } = setup()
    seedViews(qc)
    qc.setQueryData(qk.embeddingConfig(), embeddingConfigFixture())
    const { result } = renderHook(() => useOpenPulls(), { wrapper })
    await waitFor(() => expect(result.current.data?.items).toHaveLength(1))
    expect(api.find('GET', '/api/v1/embedding/pulls')[0]?.url.searchParams.get('open')).toBe('true')
    expect(invalidated(qc, qk.embeddingConfig())).toBe(false)

    await act(() => vi.advanceTimersByTimeAsync(2_000))
    await waitFor(() => expect(api.find('GET', '/api/v1/embedding/pulls')).toHaveLength(2))
    expect(invalidated(qc, qk.adminStatus())).toBe(false)

    await act(() => vi.advanceTimersByTimeAsync(2_000))
    await waitFor(() => expect(result.current.data?.items).toHaveLength(0))
    // the pull ended: model states leave `pulling` on the admin page, the Status page and the picker
    expect(invalidated(qc, qk.adminStatus())).toBe(true)
    expect(invalidated(qc, qk.instanceModels())).toBe(true)

    await act(() => vi.advanceTimersByTimeAsync(6_000))
    expect(api.find('GET', '/api/v1/embedding/pulls')).toHaveLength(3)
  })
})

describe('embedding writes', () => {
  it('a model change refreshes the admin page, Status, the project lists and the picker', async () => {
    const api = mockApi(embeddingRoutes())
    const { qc, wrapper } = setup()
    seedViews(qc)
    const { result } = renderHook(() => usePatchEmbeddingModel(), { wrapper })
    await act(() => result.current.mutateAsync({ id: 'm-gemma', body: { enabled: false } }))
    expect(api.find('PATCH', '/api/v1/embedding/models/m-gemma')[0]?.body).toEqual({ enabled: false })
    for (const key of [qk.projects(), qk.project('acme'), qk.adminStatus(), qk.instanceModels()])
      expect(invalidated(qc, key)).toBe(true)
  })

  it('a provider PATCH lays its answer over the cached config', async () => {
    mockApi({
      ...embeddingRoutes(),
      'PATCH /api/v1/embedding/providers/ollama': [200, ollamaProviderFixture({ label: 'GPU box' })],
    })
    const { qc, wrapper } = setup()
    qc.setQueryData(qk.embeddingConfig(), embeddingConfigFixture())
    const { result } = renderHook(() => usePatchEmbeddingProvider(), { wrapper })
    await act(() => result.current.mutateAsync({ id: 'ollama', body: { label: 'GPU box', secret: null } }))
    const cached = qc.getQueryData<EmbeddingConfigResponse>(qk.embeddingConfig())
    expect(cached?.providers.find((p) => p.id === 'ollama')?.label).toBe('GPU box')
  })

  it('a default-model dry run writes nothing and refreshes nothing; the real change does', async () => {
    const api = mockApi(embeddingRoutes())
    const { qc, wrapper } = setup()
    seedViews(qc)
    const { result } = renderHook(() => useSetProviderDefaultModel(), { wrapper })
    const dry = await act(() =>
      result.current.mutateAsync({ id: 'ollama', body: { model: GEMMA_TAG, dry_run: true } }),
    )
    expect(dry.retargeted).toEqual([{ slug: 'acme', name: 'Acme' }])
    expect(invalidated(qc, qk.projects())).toBe(false)
    await act(() => result.current.mutateAsync({ id: 'ollama', body: { model: GEMMA_TAG } }))
    expect(invalidated(qc, qk.projects())).toBe(true)
    expect(api.find('PUT', '/api/v1/embedding/providers/ollama/default-model').map((c) => c.body)).toEqual([
      { model: GEMMA_TAG, dry_run: true },
      { model: GEMMA_TAG },
    ])
  })

  it('a failed test embed surfaces 422 test_failed with its details', async () => {
    mockApi({
      ...embeddingRoutes(),
      'POST /api/v1/embedding/models': apiError(422, 'test_failed', {
        details: { kind: 'dims_mismatch', message: 'got 1024', dims: 1024 },
      }),
    })
    const { wrapper } = setup()
    const { result } = renderHook(() => useCreateEmbeddingModel(), { wrapper })
    act(() => result.current.mutate({ provider: 'ollama', model: 'bge-m3' }))
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(isApiError(result.current.error, 'test_failed')).toBe(true)
    expect((result.current.error as { details?: unknown }).details).toEqual({
      kind: 'dims_mismatch',
      message: 'got 1024',
      dims: 1024,
    })
  })

  it('probe puts the fresh status into the cached provider', async () => {
    const fresh = ollamaProviderFixture({
      status: { checked_at: '2026-11-30T10:05:00Z', reachable: false, version: null, error: 'unreachable' },
    })
    mockApi({ ...embeddingRoutes(), 'POST /api/v1/embedding/providers/ollama/probe': [200, fresh] })
    const { qc, wrapper } = setup()
    qc.setQueryData(qk.embeddingConfig(), embeddingConfigFixture())
    const { result } = renderHook(() => useProbeEmbeddingProvider(), { wrapper })
    await act(() => result.current.mutateAsync('ollama'))
    const cached = qc.getQueryData<EmbeddingConfigResponse>(qk.embeddingConfig())
    expect(cached?.providers.find((p) => p.id === 'ollama')?.status?.reachable).toBe(false)
  })

  it('starting a pull refreshes the open pulls list so it starts polling', async () => {
    const api = mockApi(embeddingRoutes())
    const { qc, wrapper } = setup()
    qc.setQueryData(qk.embeddingPulls({ open: true }), { items: [] })
    const { result } = renderHook(() => useStartEmbeddingPull(), { wrapper })
    const pull = await act(() => result.current.mutateAsync({ provider: 'ollama', model: 'embeddinggemma' }))
    expect(pull.status).toBe('queued')
    expect(api.find('POST', '/api/v1/embedding/providers/ollama/pulls')[0]?.body).toEqual({
      model: 'embeddinggemma',
    })
    expect(invalidated(qc, qk.embeddingPulls({ open: true }))).toBe(true)
  })

  it('retry refreshes the failures list', async () => {
    mockApi(embeddingRoutes())
    const { qc, wrapper } = setup()
    qc.setQueryData(qk.embeddingFailures({ model: GEMMA_TAG }), { pages: [], pageParams: [] })
    const { result } = renderHook(() => useRetryEmbedding(), { wrapper })
    const res = await act(() => result.current.mutateAsync({ model: GEMMA_TAG }))
    expect(res.reset).toBe(1)
    expect(invalidated(qc, qk.embeddingFailures({ model: GEMMA_TAG }))).toBe(true)
  })
})
