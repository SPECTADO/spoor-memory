import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiError, meFixture, mockApi, type Reply, renderApp } from '../test/utils'

const webauthn = vi.hoisted(() => ({ supported: true, authenticate: vi.fn() }))
vi.mock('@simplewebauthn/browser', () => ({
  browserSupportsWebAuthn: () => webauthn.supported,
  startAuthentication: webauthn.authenticate,
  startRegistration: vi.fn(),
}))

const assertion = {
  id: 'cred1',
  rawId: 'cred1',
  type: 'public-key',
  response: { clientDataJSON: 'cd', authenticatorData: 'ad', signature: 'sig' },
  clientExtensionResults: {},
}
const options = { options: { challenge: 'ch', rpId: 'localhost', userVerification: 'required' } }
const mfa = (methods: string[]) =>
  [200, { mfa_required: true, methods, expires_at: '2026-12-17T12:05:00Z' }] as [number, unknown]
/** The text of every announced alert (the toast region is always there, but empty). */
const alertTexts = () =>
  screen
    .queryAllByRole('alert')
    .map((a) => a.textContent)
    .filter(Boolean)
const promptError = (name: string) => Object.assign(new Error('prompt'), { name })

beforeEach(() => {
  webauthn.supported = true
  webauthn.authenticate.mockReset()
})

async function fill() {
  await userEvent.type(await screen.findByLabelText(/Email/), 'ann@example.com')
  await userEvent.type(screen.getByLabelText(/Password/), 'secret secret secret')
  await userEvent.click(screen.getByRole('button', { name: 'Log in' }))
}

describe('LoginPage', () => {
  it('shows one message for wrong credentials', async () => {
    const m = mockApi({ 'POST /api/v1/auth/login': apiError(401, 'invalid_credentials') })
    renderApp('/login')
    await fill()
    expect(await screen.findByText('Wrong email or password.')).toBeInTheDocument()
    expect(m.find('POST', '/api/v1/auth/login')[0]?.body).toEqual({
      email: 'ann@example.com',
      password: 'secret secret secret',
    })
  })

  it('links the version in the footer to its GitHub release', async () => {
    mockApi({ 'GET /api/v1/instance': [200, { version: '0.6.1', providers: [] }] })
    renderApp('/login')
    const link = await screen.findByRole('link', { name: 'Spoor 0.6.1' })
    expect(link).toHaveAttribute('href', 'https://github.com/SPECTADO/spoor-memory/releases/tag/v0.6.1')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noreferrer')
  })

  it('ignores a next= that is not an in-app path', async () => {
    mockApi({
      'POST /api/v1/auth/login': [200, { user: meFixture().user }],
      'GET /api/v1/me': [200, meFixture()],
      'GET /api/v1/projects': [200, { items: [] }],
    })
    const { router } = renderApp('/login?next=//evil.example/x')
    await fill()
    expect(await screen.findByRole('heading', { name: 'Projects' })).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/projects')
  })
})

describe('LoginPage: sign in with a passkey', () => {
  const instance = (passkeys: boolean): Record<string, Reply> => ({
    'GET /api/v1/instance': [200, { version: '0.13.0', providers: [], passkeys }],
  })

  it('offers the button only when the instance and the browser can do passkeys', async () => {
    mockApi(instance(false))
    const first = renderApp('/login')
    await screen.findByRole('link', { name: /Spoor 0.13.0/ })
    expect(screen.queryByRole('button', { name: 'Sign in with a passkey' })).not.toBeInTheDocument()
    first.unmount()

    webauthn.supported = false
    mockApi(instance(true))
    const second = renderApp('/login')
    await screen.findByRole('link', { name: /Spoor 0.13.0/ })
    expect(screen.queryByRole('button', { name: 'Sign in with a passkey' })).not.toBeInTheDocument()
    second.unmount()

    webauthn.supported = true
    mockApi(instance(true))
    renderApp('/login')
    expect(await screen.findByRole('button', { name: 'Sign in with a passkey' })).toBeInTheDocument()
  })

  it('asks for options on the click, signs in and honours next=', async () => {
    webauthn.authenticate.mockResolvedValue(assertion)
    const m = mockApi({
      ...instance(true),
      'POST /api/v1/auth/passkey/options': [200, options],
      'POST /api/v1/auth/passkey': [200, { user: meFixture().user }],
      'GET /api/v1/me': [200, meFixture()],
      'GET /api/v1/projects': [200, { items: [] }],
    })
    const { router } = renderApp('/login?next=/account')
    const button = await screen.findByRole('button', { name: 'Sign in with a passkey' })
    expect(m.find('POST', '/api/v1/auth/passkey/options')).toHaveLength(0)
    await userEvent.click(button)
    await waitFor(() => expect(router.state.location.pathname).toBe('/account'))
    expect(webauthn.authenticate).toHaveBeenCalledWith({ optionsJSON: options.options })
    expect(m.find('POST', '/api/v1/auth/passkey')[0]?.body).toEqual({ response: assertion })
  })

  it('treats a closed prompt as a quiet note, not an error', async () => {
    webauthn.authenticate.mockRejectedValue(promptError('NotAllowedError'))
    const m = mockApi({ ...instance(true), 'POST /api/v1/auth/passkey/options': [200, options] })
    renderApp('/login')
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in with a passkey' }))
    expect(await screen.findByText(/passkey prompt was closed/)).toBeInTheDocument()
    expect(alertTexts()).toEqual([])
    expect(m.find('POST', '/api/v1/auth/passkey')).toHaveLength(0)
  })

  it('says a passkey was not recognised without a reason', async () => {
    webauthn.authenticate.mockResolvedValue(assertion)
    mockApi({
      ...instance(true),
      'POST /api/v1/auth/passkey/options': [200, options],
      'POST /api/v1/auth/passkey': apiError(401, 'invalid_passkey'),
    })
    renderApp('/login')
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in with a passkey' }))
    expect(await screen.findByText(/That passkey was not recognised/)).toBeInTheDocument()
  })

  it('names a device that cannot use passkeys in plain words', async () => {
    webauthn.authenticate.mockRejectedValue(promptError('NotSupportedError'))
    mockApi({ ...instance(true), 'POST /api/v1/auth/passkey/options': [200, options] })
    renderApp('/login')
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in with a passkey' }))
    expect(await screen.findByText(/could not use a passkey/)).toBeInTheDocument()
  })
})

describe('LoginPage: the second step', () => {
  const loggedIn: Record<string, Reply> = {
    'GET /api/v1/me': [200, meFixture()],
    'GET /api/v1/projects': [200, { items: [] }],
  }

  it('takes a code from the authenticator app and keeps next=', async () => {
    const m = mockApi({
      'POST /api/v1/auth/login': mfa(['totp', 'recovery_code']),
      'POST /api/v1/auth/login/totp': [200, { user: meFixture().user }],
      ...loggedIn,
    })
    const { router } = renderApp('/login?next=/account')
    await fill()
    // focus moves to the new step, and the field is made for a one-time code
    const field = await screen.findByLabelText(/^Authenticator code/)
    expect(field).toHaveFocus()
    expect(field).toHaveAttribute('autocomplete', 'one-time-code')
    expect(field).toHaveAttribute('inputmode', 'numeric')
    expect(screen.getByRole('button', { name: 'Log in' })).toBeDisabled()
    await userEvent.type(field, '123 456')
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/account'))
    expect(m.find('POST', '/api/v1/auth/login/totp')[0]?.body).toEqual({ code: '123456' })
    // the session exists only after the second step: nothing was asked for before it
    expect(m.calls.findIndex((c) => c.path === '/api/v1/me')).toBeGreaterThan(
      m.calls.findIndex((c) => c.path === '/api/v1/auth/login/totp'),
    )
  })

  it('keeps the cache until the login is finished', async () => {
    mockApi({
      'GET /api/v1/instance': [200, { version: '0.13.0', providers: [], passkeys: false }],
      'POST /api/v1/auth/login': mfa(['totp']),
    })
    const { qc } = renderApp('/login')
    await screen.findByRole('link', { name: /Spoor 0.13.0/ })
    await fill()
    await screen.findByLabelText(/^Authenticator code/)
    expect(qc.getQueryData(['instance'])).toBeDefined()
  })

  it('submits with the Enter key', async () => {
    const m = mockApi({
      'POST /api/v1/auth/login': mfa(['totp']),
      'POST /api/v1/auth/login/totp': [200, { user: meFixture().user }],
      ...loggedIn,
    })
    renderApp('/login')
    await fill()
    await userEvent.type(await screen.findByLabelText(/^Authenticator code/), '654321{Enter}')
    await waitFor(() => expect(m.find('POST', '/api/v1/auth/login/totp')).toHaveLength(1))
  })

  it('explains a wrong code and a lock, and keeps the step', async () => {
    mockApi({
      'POST /api/v1/auth/login': mfa(['totp', 'recovery_code']),
      'POST /api/v1/auth/login/totp': [
        apiError(401, 'invalid_second_factor'),
        apiError(429, 'second_factor_locked', { details: { retry_after_s: 900 } }),
      ],
    })
    renderApp('/login')
    await fill()
    await userEvent.type(await screen.findByLabelText(/^Authenticator code/), '111111')
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }))
    expect(await screen.findByText(/That code is wrong, or it was already used/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }))
    expect(
      await screen.findByText(/locked for now. Try again in about 15 minutes. A passkey still works/),
    ).toBeInTheDocument()
    expect(screen.getByLabelText(/^Authenticator code/)).toBeInTheDocument()
  })

  it('goes back to the password when the step expired, with a note', async () => {
    mockApi({
      'POST /api/v1/auth/login': mfa(['totp']),
      'POST /api/v1/auth/login/totp': apiError(400, 'challenge_expired'),
    })
    renderApp('/login')
    await fill()
    await userEvent.type(await screen.findByLabelText(/^Authenticator code/), '111111')
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }))
    expect(
      await screen.findByText(/took too long, had too many wrong tries or was already used/),
    ).toBeInTheDocument()
    expect(screen.getByLabelText(/Email/)).toHaveValue('ann@example.com')
    const password = screen.getByLabelText(/Password/)
    expect(password).toHaveValue('')
    expect(password).toHaveFocus()
  })

  it('says after the fifth wrong try that the login is over, and goes back to the password at once', async () => {
    webauthn.authenticate.mockResolvedValue(assertion)
    const m = mockApi({
      'POST /api/v1/auth/login': mfa(['totp', 'passkey']),
      'POST /api/v1/auth/login/totp': [
        apiError(401, 'invalid_second_factor'),
        // refused without being counted
        apiError(429, 'second_factor_locked', { details: { retry_after_s: 900 } }),
        apiError(401, 'invalid_second_factor'),
      ],
      'POST /api/v1/auth/login/passkey/options': [200, options],
      'POST /api/v1/auth/login/passkey': apiError(401, 'invalid_second_factor'),
    })
    renderApp('/login')
    for (let login = 1; login <= 2; login++) {
      if (login === 1) await fill()
      else {
        await userEvent.type(screen.getByLabelText(/Password/), 'secret secret secret')
        await userEvent.click(screen.getByRole('button', { name: 'Log in' }))
      }
      await userEvent.click(await screen.findByRole('button', { name: 'Use a passkey' }))
      expect(await screen.findByText(/That passkey did not work/)).toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: 'Use an authenticator code instead' }))
      await userEvent.type(await screen.findByLabelText(/^Authenticator code/), '111111')
      const before = m.find('POST', '/api/v1/auth/login/totp').length
      const tries = login === 1 ? 5 : 4 // the first time one of them meets the lock
      for (let i = 1; i <= tries; i++) {
        expect(screen.queryByText(/Too many wrong tries/)).not.toBeInTheDocument()
        await userEvent.click(screen.getByRole('button', { name: 'Log in' }))
        await waitFor(() => expect(m.find('POST', '/api/v1/auth/login/totp')).toHaveLength(before + i))
      }
      expect(
        await screen.findByText('Too many wrong tries. Enter your password to start again.'),
      ).toBeInTheDocument()
      expect(screen.getByLabelText(/Password/)).toHaveValue('')
    }
  })

  it('signs in with a recovery code and says how many are left', async () => {
    const m = mockApi({
      'POST /api/v1/auth/login': mfa(['recovery_code']),
      'POST /api/v1/auth/login/recovery': [200, { user: meFixture().user, recovery_codes_left: 3 }],
      ...loggedIn,
    })
    renderApp('/login')
    await fill()
    const field = await screen.findByLabelText(/^Recovery code/)
    expect(field).toHaveFocus()
    await userEvent.type(field, 'abcd-efgh-jkmn-pqrs')
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }))
    expect(await screen.findByText('Recovery code used. 3 codes left.')).toBeInTheDocument()
    expect(m.find('POST', '/api/v1/auth/login/recovery')[0]?.body).toEqual({ code: 'abcd-efgh-jkmn-pqrs' })
  })

  it('offers a passkey first, then the other methods by link', async () => {
    webauthn.authenticate.mockResolvedValue(assertion)
    const m = mockApi({
      'POST /api/v1/auth/login': mfa(['totp', 'passkey', 'recovery_code']),
      'POST /api/v1/auth/login/passkey/options': [200, options],
      'POST /api/v1/auth/login/passkey': [200, { user: meFixture().user }],
      ...loggedIn,
    })
    const { router } = renderApp('/login')
    await fill()
    const passkey = await screen.findByRole('button', { name: 'Use a passkey' })
    expect(passkey).toHaveFocus()
    // another method and back
    await userEvent.click(screen.getByRole('button', { name: 'Use an authenticator code instead' }))
    expect(await screen.findByLabelText(/^Authenticator code/)).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Use a passkey instead' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Use a passkey instead' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Use a passkey' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/projects'))
    expect(m.find('POST', '/api/v1/auth/login/passkey')[0]?.body).toEqual({ response: assertion })
  })

  it('does not call a closed passkey prompt an error', async () => {
    webauthn.authenticate.mockRejectedValue(promptError('AbortError'))
    mockApi({
      'POST /api/v1/auth/login': mfa(['passkey', 'recovery_code']),
      'POST /api/v1/auth/login/passkey/options': [200, options],
    })
    renderApp('/login')
    await fill()
    await userEvent.click(await screen.findByRole('button', { name: 'Use a passkey' }))
    expect(await screen.findByText(/prompt was closed/)).toBeInTheDocument()
    expect(alertTexts()).toEqual([])
  })

  it('moves on from an authenticator app the server cannot read', async () => {
    mockApi({
      'POST /api/v1/auth/login': mfa(['totp', 'recovery_code']),
      'POST /api/v1/auth/login/totp': apiError(409, 'totp_unavailable'),
    })
    renderApp('/login')
    await fill()
    await userEvent.type(await screen.findByLabelText(/^Authenticator code/), '111111')
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }))
    expect(await screen.findByText(/authenticator app cannot be used on this server/)).toBeInTheDocument()
    expect(await screen.findByLabelText(/^Recovery code/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /authenticator code instead/ })).not.toBeInTheDocument()
  })

  it('says what to do when no method works, and starts again', async () => {
    mockApi({ 'POST /api/v1/auth/login': mfa([]) })
    renderApp('/login')
    await fill()
    expect(
      await screen.findByText(
        'None of your sign-in methods works here. Ask an instance admin to remove your two-factor authentication.',
      ),
    ).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Start again' }))
    expect(await screen.findByLabelText(/Password/)).toBeInTheDocument()
  })
})
