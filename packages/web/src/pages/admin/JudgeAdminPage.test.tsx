import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import type { JudgeConfigResponse, JudgeProviderJson } from '../../api/types'
import { apiError, meFixture, mockApi, type Reply, renderApp } from '../../test/utils'

const adminMe = { 'GET /api/v1/me': [200, meFixture({ is_admin: true })] as Reply }

const provider = (over: Partial<JudgeProviderJson> = {}): JudgeProviderJson => ({
  kind: 'anthropic',
  base_url: null,
  model: 'some-model',
  enabled: true,
  secret_set: true,
  secret_readable: true,
  secret_updated_at: '2026-12-04T09:00:00Z',
  last_error: null,
  last_error_at: null,
  last_ok_at: null,
  updated_at: '2026-12-04T09:00:00Z',
  destination: { kind: 'anthropic', host: 'api.anthropic.com', local: false },
  ...over,
})

const config = (over: Partial<JudgeConfigResponse> = {}): JudgeConfigResponse => ({
  provider: null,
  settings: { max_calls_per_day: 200, max_input_chars: 1500, top_k_per_item: 3, min_cos: 0.7 },
  secrets_key_set: true,
  usage: {
    today: { day: '2026-12-04', calls: 0, input_tokens: 0, output_tokens: 0 },
    remaining_today: 200,
    days: [],
    projects_today: [],
  },
  ...over,
})

describe('JudgeAdminPage', () => {
  it('is in the admin navigation and starts empty: no provider, nothing used', async () => {
    mockApi({ ...adminMe, 'GET /api/v1/judge': [200, config()] })
    renderApp('/admin/judge')
    expect(await screen.findByText(/has not been used yet/)).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'AI judge' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'AI judge' })).toHaveAttribute('href', '/admin/judge')
    expect(screen.getByLabelText('Provider type')).toHaveValue('anthropic')
    expect(screen.queryByLabelText('Base URL')).not.toBeInTheDocument()
  })

  it('is a Forbidden page for a non-admin', async () => {
    mockApi({ 'GET /api/v1/me': [200, meFixture()] })
    renderApp('/admin/judge')
    expect(await screen.findByText(/do not have access/i)).toBeInTheDocument()
  })

  it('saves a provider with a typed key and never shows a stored key', async () => {
    const api = mockApi({
      ...adminMe,
      'GET /api/v1/judge': [
        [200, config()],
        [200, config({ provider: provider() })],
      ] as unknown as Reply,
      'PUT /api/v1/judge/provider': [200, { provider: provider() }],
    })
    renderApp('/admin/judge')
    await screen.findByLabelText('Model')
    await userEvent.type(screen.getByLabelText('Model'), 'free-text-model')
    await userEvent.type(screen.getByLabelText('API key'), 'sk-ant-secret-key')
    await userEvent.click(screen.getByRole('switch', { name: /Enable the AI judge/ }))
    expect(
      screen.getByText(/sent to Anthropic at api\.anthropic\.com, outside this instance/),
    ).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Save provider' }))
    await waitFor(() => expect(api.find('PUT', '/api/v1/judge/provider')).toHaveLength(1))
    expect(api.find('PUT', '/api/v1/judge/provider')[0]?.body).toEqual({
      kind: 'anthropic',
      model: 'free-text-model',
      enabled: true,
      secret: 'sk-ant-secret-key',
    })
    // after the reload the key is not in the form; only "a key is stored"
    expect(await screen.findByText(/Key stored/)).toBeInTheDocument()
    expect(screen.getByLabelText('API key')).toHaveValue('')
    expect(screen.queryByDisplayValue('sk-ant-secret-key')).not.toBeInTheDocument()
  })

  it('needs a key to enable Anthropic, and a URL for Ollama; says text stays local for a local address', async () => {
    const api = mockApi({ ...adminMe, 'GET /api/v1/judge': [200, config()] })
    renderApp('/admin/judge')
    await screen.findByLabelText('Model')
    await userEvent.type(screen.getByLabelText('Model'), 'm')
    await userEvent.click(screen.getByRole('switch', { name: /Enable the AI judge/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Save provider' }))
    expect(await screen.findByText(/An API key is needed to enable this provider/)).toBeInTheDocument()
    expect(api.find('PUT', '/api/v1/judge/provider')).toHaveLength(0)

    await userEvent.selectOptions(screen.getByLabelText('Provider type'), 'ollama')
    await userEvent.type(screen.getByLabelText('Base URL'), 'http://gpu-box:11434')
    expect(screen.getByText(/stays on your own network \(Ollama at gpu-box:11434\)/)).toBeInTheDocument()
  })

  it('tests with the typed values and shows the verdict or the sanitised error', async () => {
    const api = mockApi({
      ...adminMe,
      'GET /api/v1/judge': [
        200,
        config({
          provider: provider({
            kind: 'ollama',
            base_url: 'http://gpu:11434',
            secret_set: false,
            destination: { kind: 'ollama', host: 'gpu:11434', local: true },
          }),
        }),
      ],
      'POST /api/v1/judge/test': [
        [
          200,
          {
            ok: true,
            verdict: { verdict: 'related', kind: 'supports', reason: 'Same database.' },
            duration_ms: 812,
          },
        ],
        [200, { ok: false, error: { kind: 'auth', message: 'auth: invalid key' }, duration_ms: 90 }],
      ] as unknown as Reply,
    })
    renderApp('/admin/judge')
    await screen.findByLabelText('Model')
    await userEvent.click(screen.getByRole('button', { name: 'Test' }))
    expect(await screen.findByText(/The test call worked \(812 ms\)/)).toBeInTheDocument()
    expect(screen.getByText(/Same database\./)).toBeInTheDocument()
    expect(api.find('POST', '/api/v1/judge/test')[0]?.body).toEqual({
      kind: 'ollama',
      base_url: 'http://gpu:11434',
      model: 'some-model',
    })
    await userEvent.click(screen.getByRole('button', { name: 'Test' }))
    expect(await screen.findByText('auth: invalid key')).toBeInTheDocument()
    expect(screen.queryByText(/The test call worked/)).not.toBeInTheDocument()
  })

  it('shows the last error excerpt, an unreadable key and the missing secrets key', async () => {
    mockApi({
      ...adminMe,
      'GET /api/v1/judge': [
        200,
        config({
          secrets_key_set: false,
          provider: provider({
            secret_readable: false,
            last_error: 'timeout: no answer within 60 s',
            last_error_at: '2026-12-04T10:00:00Z',
          }),
        }),
      ],
    })
    renderApp('/admin/judge')
    expect(await screen.findByText('timeout: no answer within 60 s')).toBeInTheDocument()
    expect(screen.getByText(/cannot be decrypted/)).toBeInTheDocument()
    expect(screen.getByText(/SPOOR_SECRETS_KEY is not set/)).toBeInTheDocument()
  })

  it('removes the stored key by sending secret: null', async () => {
    const api = mockApi({
      ...adminMe,
      'GET /api/v1/judge': [200, config({ provider: provider({ enabled: false }) })],
      'PUT /api/v1/judge/provider': [200, { provider: provider({ secret_set: false, enabled: false }) }],
    })
    renderApp('/admin/judge')
    await screen.findByLabelText('Model')
    await userEvent.click(screen.getByRole('checkbox', { name: 'Remove the stored key' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save provider' }))
    await waitFor(() => expect(api.find('PUT', '/api/v1/judge/provider')).toHaveLength(1))
    expect(api.find('PUT', '/api/v1/judge/provider')[0]?.body).toMatchObject({ secret: null, enabled: false })
  })

  it('saves the budget and shows the usage table', async () => {
    const api = mockApi({
      ...adminMe,
      'GET /api/v1/judge': [
        200,
        config({
          provider: provider(),
          usage: {
            today: { day: '2026-12-04', calls: 12, input_tokens: 3400, output_tokens: 500 },
            remaining_today: 188,
            days: [
              { day: '2026-12-04', calls: 12, input_tokens: 3400, output_tokens: 500 },
              { day: '2026-12-03', calls: 40, input_tokens: 9000, output_tokens: 1200 },
            ],
            projects_today: [{ slug: 'acme', calls: 12, input_tokens: 3400, output_tokens: 500 }],
          },
        }),
      ],
      'PUT /api/v1/judge/settings': [200, { settings: {} }],
    })
    renderApp('/admin/judge')
    expect(await screen.findByText(/Today: 12 of 200 calls used, 188 left/)).toBeInTheDocument()
    const days = screen.getByRole('table', { name: 'Judge usage by day' })
    expect(within(days).getByText('2026-12-03')).toBeInTheDocument()
    expect(
      within(screen.getByRole('table', { name: 'Judge usage today by project' })).getByText('acme'),
    ).toBeInTheDocument()
    const calls = screen.getByLabelText('Calls per day')
    await userEvent.clear(calls)
    await userEvent.type(calls, '50')
    await userEvent.click(screen.getByRole('button', { name: 'Save budget' }))
    await waitFor(() => expect(api.find('PUT', '/api/v1/judge/settings')).toHaveLength(1))
    expect(api.find('PUT', '/api/v1/judge/settings')[0]?.body).toEqual({
      max_calls_per_day: 50,
      max_input_chars: 1500,
      top_k_per_item: 3,
      min_cos: 0.7,
    })
  })

  it('refuses a budget value out of range before sending', async () => {
    const api = mockApi({ ...adminMe, 'GET /api/v1/judge': [200, config()] })
    renderApp('/admin/judge')
    const topK = await screen.findByLabelText('Candidates per item')
    await userEvent.clear(topK)
    await userEvent.type(topK, '99')
    expect(screen.getByRole('button', { name: 'Save budget' })).toBeDisabled()
    expect(api.find('PUT', '/api/v1/judge/settings')).toHaveLength(0)
  })

  it('shows a load error with retry', async () => {
    mockApi({ ...adminMe, 'GET /api/v1/judge': apiError(500, 'internal') })
    renderApp('/admin/judge')
    expect(await screen.findByRole('button', { name: /retry|try again/i })).toBeInTheDocument()
  })
})
