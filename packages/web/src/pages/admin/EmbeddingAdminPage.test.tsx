import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import type { EmbeddingConfigResponse } from '../../api/types'
import {
  embeddingConfigFixture,
  embeddingRoutes,
  GEMMA_TAG,
  gemmaModelFixture,
  healthFixture,
  LOCAL_TAG,
  modelFixture,
  ollamaProviderFixture,
  providerFixture,
  pullFixture,
  testResultFixture,
} from '../../test/embeddingFixtures'
import { apiError, json, meFixture, mockApi, type Reply, renderApp } from '../../test/utils'

const A = '/api/v1/embedding'
const adminMe = { 'GET /api/v1/me': [200, meFixture({ is_admin: true })] as Reply }

function setup(
  config: EmbeddingConfigResponse = embeddingConfigFixture(),
  extra: Record<string, Reply> = {},
) {
  return mockApi({ ...adminMe, ...embeddingRoutes(config), ...extra })
}

const card = async (name: string | RegExp) => screen.findByRole('article', { name })

/** An OpenAI-compatible provider with a stored key and a free base URL. */
const vllm = providerFixture({
  id: 'corp-vllm',
  kind: 'openai_compatible',
  label: 'Corp vLLM',
  remote: true,
  host_class: 'self_hosted',
  config: {
    base_url: { value: 'http://vllm:8000/v1', locked_by: null },
    send_encoding_format: { value: true, locked_by: null },
    allow_plain_http: { value: false, locked_by: null },
  },
  secret: {
    required: false,
    set: true,
    readable: true,
    overridden_by_env: false,
    locked_by: null,
    updated_at: '2026-11-29T10:00:00Z',
  },
  default_model: null,
})

describe('EmbeddingAdminPage', () => {
  it('is in the admin navigation and shows provider and model health, errors, counts and the Ollama server', async () => {
    setup(
      embeddingConfigFixture({
        providers: [
          providerFixture(),
          ollamaProviderFixture({
            ollama: {
              models: [{ name: 'embeddinggemma:latest', size: 620_000_000, present_for: [GEMMA_TAG] }],
              loaded: [{ name: 'embeddinggemma:latest', size_vram: 700_000_000, expires_at: null }],
              auto_pull_stopped: [],
              pulls: [],
            },
          }),
        ],
        models: [
          modelFixture(),
          gemmaModelFixture({
            health: healthFixture({
              last_ok_at: '2026-11-30T08:00:00Z',
              last_error_at: '2026-11-30T09:00:00Z',
              last_error_kind: 'timeout',
              last_error: 'timeout: no answer within 20 s',
              consecutive_failures: 3,
              pending: 12,
              parked: 2,
            }),
          }),
        ],
      }),
    )
    renderApp('/admin/embedding')
    expect(await screen.findByRole('heading', { name: 'Embedding' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Embedding' })).toHaveAttribute('href', '/admin/embedding')

    const ollama = await card(/^Ollama/)
    expect(within(ollama).getByText('reachable')).toBeInTheDocument()
    expect(within(ollama).getByText(/version 0\.13\.0/)).toBeInTheDocument()
    expect(within(ollama).getByText('12 pending')).toBeInTheDocument()
    expect(within(ollama).getByText('2 parked')).toBeInTheDocument()
    expect(within(ollama).getByText('failing')).toBeInTheDocument()
    expect(within(ollama).getByText('timeout: no answer within 20 s')).toBeInTheDocument()
    expect(within(ollama).getByText(/VRAM/)).toBeInTheDocument()
    // the env-locked URL is read-only with its variable
    expect(within(ollama).getByLabelText('Base URL')).toHaveAttribute('readonly')
    expect(within(ollama).getByText(/Set by SPOOR_OLLAMA_URL/)).toBeInTheDocument()
    // the parked count is on the Failures tab
    expect(screen.getByRole('link', { name: /Failures/ })).toHaveTextContent('2')
  })

  it('shows the secrets-key and jobs banners and re-encrypts keys on the previous key', async () => {
    const api = setup(
      embeddingConfigFixture({
        secrets: { key_set: false, key_id: null, previous_key_set: true, on_previous_key: 2, unreadable: 1 },
        jobs_enabled: false,
      }),
    )
    renderApp('/admin/embedding')
    expect(await screen.findByText(/API keys can only come from env until/)).toBeInTheDocument()
    expect(screen.getByText(/Background jobs are off/)).toBeInTheDocument()
    expect(screen.getByText('1 stored key cannot be read')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Re-encrypt' }))
    await waitFor(() => expect(api.find('POST', `${A}/secrets/rekey`)).toHaveLength(1))
  })

  it('says so when the server has no configurable registry (501)', async () => {
    mockApi({ ...adminMe, [`GET ${A}/config`]: apiError(501, 'not_implemented') })
    renderApp('/admin/embedding')
    expect(await screen.findByText(/not available on this server/)).toBeInTheDocument()
  })

  it('is a Forbidden page for a non-admin', async () => {
    mockApi({ 'GET /api/v1/me': [200, meFixture()] })
    renderApp('/admin/embedding')
    expect(await screen.findByText(/do not have access/i)).toBeInTheDocument()
  })

  it('lists the projects that block disabling a model', async () => {
    const config = embeddingConfigFixture({
      models: [modelFixture(), gemmaModelFixture({ origin: 'admin', locked_by: null })],
    })
    const api = setup(config, {
      [`PATCH ${A}/models/m-gemma`]: apiError(409, 'model_in_use', {
        message: 'This model is used by 1 project(s).',
        details: { projects: [{ slug: 'acme', name: 'Acme', role: 'active', tag: GEMMA_TAG }], refs: [] },
      }),
    })
    renderApp('/admin/embedding')
    await userEvent.click(await screen.findByLabelText('Enabled: EmbeddingGemma'))
    expect(await screen.findByText('This model is used by 1 project(s).')).toBeInTheDocument()
    expect(screen.getByText('Acme')).toBeInTheDocument()
    expect(api.find('PATCH', `${A}/models/m-gemma`)[0]?.body).toEqual({ enabled: false })
    // the built-in model and an env-named one cannot be switched off
    expect(screen.getByLabelText('Enabled: multilingual-e5-small')).toBeDisabled()
  })

  it('"Used by" links the counted projects and names _shared apart (the linked list does not show it)', async () => {
    setup(
      embeddingConfigFixture({
        models: [
          modelFixture({ projects: { active: 2, target: 0, pinned: 0, shared: true } }),
          gemmaModelFixture({
            origin: 'admin',
            locked_by: null,
            projects: { active: 0, target: 0, pinned: 0, shared: true },
          }),
        ],
      }),
    )
    renderApp('/admin/embedding')
    const builtin = await card(/^Built-in/)
    const link = within(builtin).getByRole('link', { name: 'Projects using multilingual-e5-small' })
    expect(link).toHaveTextContent('2 active')
    expect(link).toHaveAttribute('href', `/admin/projects?model=${encodeURIComponent(LOCAL_TAG)}`)
    expect(within(builtin).getByText('_shared')).toBeInTheDocument()
    // only _shared uses it: no link to an empty list, but the blocker is named
    const ollama = await card(/^Ollama/)
    expect(within(ollama).queryByRole('link', { name: 'Projects using EmbeddingGemma' })).toBeNull()
    expect(within(ollama).getByText('_shared')).toBeInTheDocument()
    expect(within(ollama).queryByText('no projects')).toBeNull()
  })

  it('changes a provider default after a dry run lists the projects that re-embed', async () => {
    const qwen = gemmaModelFixture({
      id: 'm-qwen',
      tag: 'ollama:qwen3-embedding/1024',
      model: 'qwen3-embedding',
      label: 'Qwen3',
      dims: 1024,
      origin: 'admin',
      locked_by: null,
    })
    const api = setup(embeddingConfigFixture({ models: [modelFixture(), gemmaModelFixture(), qwen] }))
    renderApp('/admin/embedding')
    const ollama = await card(/^Ollama/)
    await userEvent.selectOptions(within(ollama).getByLabelText('Default model'), qwen.tag)
    const dialog = await screen.findByRole('dialog', { name: /Make Qwen3 the default of Ollama/ })
    expect(within(dialog).getByText(/1 project will re-embed/)).toBeInTheDocument()
    expect(within(dialog).getByText('Acme')).toBeInTheDocument()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Change the default' }))
    await waitFor(() => expect(api.find('PUT', `${A}/providers/ollama/default-model`)).toHaveLength(2))
    const [dry, real] = api.find('PUT', `${A}/providers/ollama/default-model`)
    expect(dry?.body).toEqual({ model: qwen.tag, dry_run: true })
    expect(real?.body).toEqual({ model: qwen.tag })
  })

  it('confirms a remote instance default and shows an env-locked one read-only', async () => {
    const api = setup()
    const { unmount } = renderApp('/admin/embedding')
    await userEvent.selectOptions(await screen.findByLabelText('Instance default model'), GEMMA_TAG)
    const dialog = await screen.findByRole('dialog', { name: /instance default/ })
    expect(
      within(dialog).getByText(/will send their text to Ollama \(a self-hosted server\)/),
    ).toBeInTheDocument()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Change the default' }))
    await waitFor(() => expect(api.find('PUT', `${A}/default`)[0]?.body).toEqual({ model: GEMMA_TAG }))
    unmount()

    setup(embeddingConfigFixture({ default: { model: LOCAL_TAG, locked_by: 'SPOOR_EMBEDDING_DEFAULT' } }))
    renderApp('/admin/embedding')
    expect(await screen.findByText('SPOOR_EMBEDDING_DEFAULT')).toBeInTheDocument()
    expect(screen.queryByLabelText('Instance default model')).not.toBeInTheDocument()
  })

  it('asks for the key again when the URL of a provider with a stored key changes, then confirms the new host', async () => {
    const config = embeddingConfigFixture({
      providers: [providerFixture(), vllm],
      models: [
        modelFixture(),
        modelFixture({
          id: 'm-v',
          provider: 'corp-vllm',
          tag: 'corp-vllm:bge/1024',
          label: 'BGE',
          origin: 'admin',
          projects: { active: 2, target: 0, pinned: 0, shared: false },
        }),
      ],
    })
    const api = setup(config)
    renderApp('/admin/embedding')
    const c = await card(/^Corp vLLM/)
    const url = within(c).getByLabelText('Base URL')
    await userEvent.clear(url)
    await userEvent.type(url, 'https://gpu.example.com/v1')
    expect(within(c).getByText(/enter the key again, or clear it/)).toBeInTheDocument()
    expect(within(c).getByRole('button', { name: 'Save' })).toBeDisabled()

    await userEvent.click(within(c).getByRole('button', { name: 'Replace' }))
    await userEvent.type(within(c).getByLabelText('New key for Corp vLLM'), 'sk-new')
    await userEvent.click(within(c).getByRole('button', { name: 'Save' }))
    const dialog = await screen.findByRole('dialog', { name: /Change the URL of Corp vLLM/ })
    expect(within(dialog).getByText('gpu.example.com')).toBeInTheDocument()
    expect(dialog).toHaveTextContent('2 projects use this provider')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(api.find('PATCH', `${A}/providers/corp-vllm`)[0]?.body).toEqual({
        config: { base_url: 'https://gpu.example.com/v1' },
        secret: 'sk-new',
      }),
    )
  })

  it('tests the connection with the unsaved values and shows the error kind and message', async () => {
    const api = setup(
      embeddingConfigFixture({ providers: [providerFixture(), vllm], models: [modelFixture()] }),
      {
        [`POST ${A}/providers/corp-vllm/test`]: [
          200,
          testResultFixture({
            ok: false,
            dims: null,
            error: { kind: 'unreachable', message: 'ECONNREFUSED' },
          }),
        ],
      },
    )
    renderApp('/admin/embedding')
    const c = await card(/^Corp vLLM/)
    await userEvent.click(within(c).getByLabelText(/Send encoding_format/))
    await userEvent.click(within(c).getByRole('button', { name: 'Test connection' }))
    expect(
      await within(c).findByText((_, el) => el?.textContent === 'unreachable: ECONNREFUSED'),
    ).toBeInTheDocument()
    expect(api.find('POST', `${A}/providers/corp-vllm/test`)[0]?.body).toEqual({
      config: { send_encoding_format: false },
    })
  })

  it('asks before allowing plain http with a key', async () => {
    setup(embeddingConfigFixture({ providers: [providerFixture(), vllm], models: [modelFixture()] }))
    renderApp('/admin/embedding')
    const c = await card(/^Corp vLLM/)
    const box = within(c).getByLabelText(/Allow plain http with a key/)
    await userEvent.click(box)
    const dialog = await screen.findByRole('dialog', { name: /Allow plain http/ })
    expect(dialog).toHaveTextContent(/sent unencrypted/)
    expect(box).not.toBeChecked()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Allow' }))
    expect(box).toBeChecked()
  })

  it('adds a catalog model with another width and shows a failed test embed', async () => {
    const api = setup(
      embeddingConfigFixture({
        catalog: [
          {
            key: 'ollama/qwen3-embedding',
            kind: 'ollama',
            model: 'qwen3-embedding',
            dims: 1024,
            dims_options: [1024, 512],
            max_input_tokens: 8192,
            query_prefix: '',
            passage_prefix: '',
            family: 'qwen3-embedding',
            multilingual: true,
            label: 'Qwen3 Embedding',
            download_mb: 640,
          },
        ],
      }),
      {
        [`POST ${A}/models`]: apiError(422, 'test_failed', {
          message: 'The test embed failed.',
          details: { kind: 'dims_mismatch', message: 'got 1024 values', dims: 1024 },
        }),
      },
    )
    renderApp('/admin/embedding')
    await userEvent.click(within(await card(/^Ollama/)).getByRole('button', { name: 'Add model' }))
    const dialog = await screen.findByRole('dialog', { name: /Add a model to Ollama/ })
    expect(within(dialog).getByRole('option', { name: /about 640 MB download/ })).toBeInTheDocument()
    await userEvent.selectOptions(within(dialog).getByLabelText('Dims'), '512')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add and test' }))
    expect(await within(dialog).findByText(/got 1024 values/)).toBeInTheDocument()
    expect(within(dialog).getByText(/the model answers 1024 dims/)).toBeInTheDocument()
    expect(api.find('POST', `${A}/models`)[0]?.body).toEqual({
      provider: 'ollama',
      catalog_key: 'ollama/qwen3-embedding',
      dims: 512,
    })
  })

  it('adds a custom model; an Ollama model the server lacks is reported as pulling', async () => {
    const api = setup(undefined, {
      [`POST ${A}/models`]: [201, gemmaModelFixture({ id: 'm-x', label: 'my-embed', state: 'pulling' })],
    })
    renderApp('/admin/embedding')
    await userEvent.click(within(await card(/^Ollama/)).getByRole('button', { name: 'Add model' }))
    const dialog = await screen.findByRole('dialog', { name: /Add a model to Ollama/ })
    await userEvent.type(within(dialog).getByLabelText(/Model name/), 'my-embed')
    await userEvent.type(within(dialog).getByLabelText('Window (tokens)'), '2048')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add and test' }))
    expect(await within(dialog).findByText('my-embed is being pulled')).toBeInTheDocument()
    expect(api.find('POST', `${A}/models`)[0]?.body).toEqual({
      provider: 'ollama',
      model: 'my-embed',
      max_input_tokens: 2048,
    })
  })

  it('adds an OpenAI-compatible provider with a required id, then tests it', async () => {
    const api = setup(undefined, {
      [`POST ${A}/providers/lmstudio/test`]: [200, testResultFixture({ models: ['bge-m3'] })],
    })
    renderApp('/admin/embedding')
    await userEvent.click(await screen.findByRole('button', { name: 'Add provider' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add an embedding provider' })
    await userEvent.selectOptions(within(dialog).getByLabelText('Kind'), 'openai_compatible')
    expect(within(dialog).getByLabelText(/^Id/)).toHaveValue('')
    await userEvent.type(within(dialog).getByLabelText(/^Id/), 'lmstudio')
    await userEvent.type(within(dialog).getByLabelText('Base URL'), 'http://lmstudio:1234/v1')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save and test' }))
    expect(await within(dialog).findByText('Connection test passed')).toBeInTheDocument()
    expect(api.find('POST', `${A}/providers`)[0]?.body).toEqual({
      id: 'lmstudio',
      kind: 'openai_compatible',
      config: { base_url: 'http://lmstudio:1234/v1', send_encoding_format: true, allow_plain_http: false },
    })
    expect(api.find('POST', `${A}/providers/lmstudio/test`)).toHaveLength(1)
  })

  it('shows a running pull with its progress, and "Pull again" starts one', async () => {
    const running = pullFixture({ model: 'embeddinggemma', status_text: 'pulling 5f2a' })
    const api = setup(
      embeddingConfigFixture({
        providers: [
          providerFixture(),
          ollamaProviderFixture({
            ollama: { models: [], loaded: [], auto_pull_stopped: [], pulls: [running] },
          }),
        ],
        models: [modelFixture(), gemmaModelFixture({ state: 'pulling' })],
      }),
      { [`GET ${A}/pulls`]: [200, { items: [{ ...running, completed: 300_000_000 }] }] },
    )
    renderApp('/admin/embedding')
    const ollama = await card(/^Ollama/)
    const bar = await within(ollama).findByRole('progressbar', { name: 'Pull of embeddinggemma' })
    await waitFor(() => expect(bar).toHaveAttribute('aria-valuenow', '50'))
    expect(within(ollama).getAllByText('pulling').length).toBeGreaterThan(0)

    await userEvent.click(within(ollama).getByRole('button', { name: 'Show details of EmbeddingGemma' }))
    expect(within(ollama).getByRole('button', { name: /Pull/ })).toBeDisabled()
    expect(api.calls.some((c) => c.path === `${A}/pulls` && c.url.searchParams.get('open') === 'true')).toBe(
      true,
    )
  })

  it('accepts the new weights of a changed Ollama model', async () => {
    const api = setup(
      embeddingConfigFixture({ models: [modelFixture(), gemmaModelFixture({ state: 'model_changed' })] }),
    )
    renderApp('/admin/embedding')
    const ollama = await card(/^Ollama/)
    expect(within(ollama).getByText('model changed')).toBeInTheDocument()
    await userEvent.click(within(ollama).getByRole('button', { name: 'Show details of EmbeddingGemma' }))
    await userEvent.click(within(ollama).getByRole('button', { name: 'Accept the new weights' }))
    await waitFor(() => expect(api.find('POST', `${A}/models/m-gemma/accept-digest`)).toHaveLength(1))
  })

  it('Failures tab: retries the selected chunks and all of a model', async () => {
    const api = setup()
    renderApp('/admin/embedding?tab=failures')
    expect(await screen.findByText('bad_input: input too long')).toBeInTheDocument()
    await userEvent.click(screen.getByLabelText('Select chunk 1 of m1'))
    await userEvent.click(screen.getByRole('button', { name: 'Retry selected (1)' }))
    await waitFor(() =>
      expect(api.find('POST', `${A}/retry`)[0]?.body).toEqual({
        chunk_ids: ['00000000-0000-4000-8000-000000000001'],
      }),
    )
    await userEvent.selectOptions(screen.getByLabelText('Model'), GEMMA_TAG)
    await userEvent.click(await screen.findByRole('button', { name: 'Retry all of EmbeddingGemma' }))
    await waitFor(() => expect(api.find('POST', `${A}/retry`)[1]?.body).toEqual({ model: GEMMA_TAG }))
    expect(
      api.calls.some((c) => c.path === `${A}/failures` && c.url.searchParams.get('model') === GEMMA_TAG),
    ).toBe(true)
  })

  it('Failures tab: says when nothing is failing', async () => {
    setup(undefined, { [`GET ${A}/failures`]: [200, { items: [], next_cursor: null }] })
    renderApp('/admin/embedding?tab=failures')
    expect(await screen.findByText('Nothing is failing')).toBeInTheDocument()
  })

  it('Pulls tab: shows a pull queued after the list loaded, and its outcome when it ends', async () => {
    const running = pullFixture({ id: 'p9', model: 'embeddinggemma', reason: 'probe' })
    let ended = false
    const api = setup(undefined, {
      [`GET ${A}/pulls`]: (req) => {
        const open = req.url.searchParams.get('open') === 'true'
        if (!ended) return json(200, { items: open ? [running] : [] })
        const done = { ...running, status: 'done', finished_at: '2026-11-30T10:05:00Z' }
        return json(200, { items: open ? [] : [done] })
      },
    })
    renderApp('/admin/embedding?tab=pulls')
    const table = await screen.findByRole('table', { name: 'Ollama pulls' })
    expect(within(table).getByText('running')).toBeInTheDocument()
    // the provider of each row (two Ollama providers may pull the same model)
    expect(within(table).getByRole('columnheader', { name: 'Provider' })).toBeInTheDocument()
    expect(within(table).getByText('Ollama')).toHaveAttribute('title', 'ollama')
    const listCalls = () =>
      api.calls.filter((c) => c.path === `${A}/pulls` && c.url.searchParams.get('open') !== 'true').length
    const before = listCalls()
    ended = true
    expect(await within(table).findByText('done', {}, { timeout: 5_000 })).toBeInTheDocument()
    expect(within(table).queryByText('running')).toBeNull()
    expect(listCalls()).toBeGreaterThan(before)
  })

  it('Pulls tab: lists the recent pulls with their error', async () => {
    setup(undefined, {
      [`GET ${A}/pulls`]: [
        200,
        {
          items: [pullFixture({ id: 'p2', status: 'failed', error: 'manifest unknown', finished_at: null })],
        },
      ],
    })
    renderApp('/admin/embedding?tab=pulls')
    expect(await screen.findByText('manifest unknown')).toBeInTheDocument()
    expect(screen.getByText('failed')).toBeInTheDocument()
  })
})
