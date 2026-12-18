import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiError, meFixture, mockApi, renderApp, twoFactorFixture } from '../test/utils'

const webauthn = vi.hoisted(() => ({ register: vi.fn() }))
vi.mock('@simplewebauthn/browser', () => ({
  browserSupportsWebAuthn: () => true,
  startAuthentication: vi.fn(),
  startRegistration: webauthn.register,
}))

beforeEach(() => webauthn.register.mockReset())

const wall = meFixture({}, [], { enabled: false, setup_required: true })
const done = meFixture({}, [], { enabled: true, setup_required: false })
const future = () => new Date(Date.now() + 5 * 60_000).toISOString()
const CODES = Array.from({ length: 10 }, (_, i) => `ABCD-EFGH-JKMN-PQ${String(10 + i)}`)

describe('the setup wall', () => {
  it('shows only the setup screen on any route while the policy wants 2FA, and remembers where the user was going', async () => {
    const m = mockApi({
      'GET /api/v1/me': [200, wall],
      'GET /api/v1/me/two-factor': [200, twoFactorFixture({ required: true })],
    })
    const { router } = renderApp('/projects/acme/memories?q=x')
    expect(
      await screen.findByRole('heading', { name: 'Set up two-factor authentication' }),
    ).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/two-factor')
    expect(new URLSearchParams(router.state.location.search).get('next')).toBe('/projects/acme/memories?q=x')
    expect(
      screen.getByText('Your instance requires two-factor authentication', { selector: 'p' }),
    ).toBeInTheDocument()
    // outside the app shell: nothing of it was asked for, because the server would refuse it
    expect(screen.queryByText('Skip to content')).not.toBeInTheDocument()
    expect(m.find('GET', '/api/v1/projects')).toHaveLength(0)
    expect(await screen.findByRole('button', { name: 'Add a passkey' })).toBeInTheDocument()
  })

  it('refetches who it is when any request answers two_factor_setup_required', async () => {
    // the policy was switched on while the page was open: the first /me still says nothing is required
    mockApi({
      'GET /api/v1/me': [
        [200, meFixture()],
        [200, wall],
      ],
      'GET /api/v1/projects': apiError(403, 'two_factor_setup_required'),
      'GET /api/v1/me/two-factor': [200, twoFactorFixture({ required: true })],
    })
    const { router } = renderApp('/projects')
    await waitFor(() => expect(router.state.location.pathname).toBe('/two-factor'))
    expect(
      await screen.findByRole('heading', { name: 'Set up two-factor authentication' }),
    ).toBeInTheDocument()
    expect(new URLSearchParams(router.state.location.search).get('next')).toBe('/projects')
  })

  it('adds the first passkey, keeps the codes on screen until they are saved, then goes where the user was going', async () => {
    webauthn.register.mockResolvedValue({
      id: 'n',
      rawId: 'n',
      type: 'public-key',
      response: {},
      clientExtensionResults: {},
    })
    const added = {
      id: 'p1',
      name: 'Laptop',
      created_at: '2026-12-17T10:00:00Z',
      last_used_at: null,
      backed_up: false,
      usable: true,
    }
    const m = mockApi({
      'GET /api/v1/me': [
        [200, wall],
        [200, done],
      ],
      'GET /api/v1/projects': [200, { items: [] }],
      'GET /api/v1/me/two-factor': [200, twoFactorFixture({ required: true })],
      'POST /api/v1/me/two-factor/reauth': [200, { reauth_until: future() }],
      'POST /api/v1/me/two-factor/passkeys/options': [200, { options: { challenge: 'ch' } }],
      'POST /api/v1/me/two-factor/passkeys': [
        201,
        {
          two_factor: twoFactorFixture({
            enabled: true,
            required: true,
            passkeys: { available: true, items: [added] },
            recovery_codes: { left: 10, total: 10 },
          }),
          passkey: added,
          recovery_codes: CODES,
        },
      ],
    })
    const { router } = renderApp('/projects')
    await userEvent.click(await screen.findByRole('button', { name: 'Add a passkey' }))
    const add = await screen.findByRole('dialog', { name: 'Add a passkey' })
    await userEvent.type(within(add).getByLabelText(/^Name/), 'Laptop')
    await userEvent.click(within(add).getByRole('button', { name: 'Continue' }))
    const reauth = await screen.findByRole('dialog', { name: 'Confirm it is you' })
    await userEvent.type(within(reauth).getByLabelText(/^Password/), 'correct horse battery{Enter}')

    const codes = await screen.findByRole('dialog', { name: 'Save your recovery codes' })
    // still on the setup screen, and /me was not fetched again yet: the codes cannot be pulled away
    expect(router.state.location.pathname).toBe('/two-factor')
    expect(m.find('GET', '/api/v1/me')).toHaveLength(1)
    await userEvent.click(within(codes).getByLabelText('I saved these codes'))
    await userEvent.click(within(codes).getByRole('button', { name: 'Done' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/projects'))
    expect(await screen.findByRole('heading', { name: 'Projects' })).toBeInTheDocument()
  })

  it('logs out from the setup screen', async () => {
    const m = mockApi({
      'GET /api/v1/me': [200, wall],
      'GET /api/v1/me/two-factor': [200, twoFactorFixture({ required: true })],
      'POST /api/v1/auth/logout': [204],
    })
    const { router } = renderApp('/two-factor')
    await userEvent.click(await screen.findByRole('button', { name: 'Log out' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/login'))
    expect(m.find('POST', '/api/v1/auth/logout')).toHaveLength(1)
  })

  it('is harmless for a user the policy does not cover', async () => {
    mockApi({
      'GET /api/v1/me': [200, meFixture({}, [], { enabled: false, setup_required: false })],
      'GET /api/v1/me/two-factor': [200, twoFactorFixture()],
    })
    const { router } = renderApp('/two-factor')
    expect(await screen.findByText(/not required for you right now/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Continue to Spoor' })).toHaveAttribute('href', '/projects')
    expect(router.state.location.pathname).toBe('/two-factor')
  })

  it('does not call 2FA optional for a user who has set up what the policy wants', async () => {
    mockApi({
      'GET /api/v1/me': [200, done],
      'GET /api/v1/me/two-factor': [200, twoFactorFixture({ enabled: true, required: true })],
    })
    renderApp('/two-factor')
    expect(await screen.findByText(/Two-factor authentication is set up\./)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Continue to Spoor' })).toHaveAttribute('href', '/projects')
    expect(screen.queryByText(/not required for you/)).not.toBeInTheDocument()
  })

  it('reads a me without two_factor as not required', async () => {
    mockApi({ 'GET /api/v1/me': [200, meFixture()], 'GET /api/v1/projects': [200, { items: [] }] })
    const { router } = renderApp('/projects')
    expect(await screen.findByRole('heading', { name: 'Projects' })).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/projects')
  })
})
