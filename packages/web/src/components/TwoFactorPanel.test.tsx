import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PasskeyJson, TwoFactorStatusJson } from '../api/types'
import { apiError, meFixture, mockApi, renderWithProviders, twoFactorFixture } from '../test/utils'
import { TwoFactorPanel } from './TwoFactorPanel'

const webauthn = vi.hoisted(() => ({ supported: true, authenticate: vi.fn(), register: vi.fn() }))
vi.mock('@simplewebauthn/browser', () => ({
  browserSupportsWebAuthn: () => webauthn.supported,
  startAuthentication: webauthn.authenticate,
  startRegistration: webauthn.register,
}))

beforeEach(() => {
  webauthn.supported = true
  webauthn.authenticate.mockReset()
  webauthn.register.mockReset()
})

const promptError = (name: string) => Object.assign(new Error('prompt'), { name })
const inFuture = () => new Date(Date.now() + 5 * 60_000).toISOString()
const PASSWORD = 'correct horse battery'
const SECRET = 'JBSWY3DPEHPK3PXP'
const URI = `otpauth://totp/Spoor:ann%40example.com?secret=${SECRET}&issuer=Spoor&algorithm=SHA1&digits=6&period=30`
const CODES = Array.from({ length: 10 }, (_, i) => `ABCD-EFGH-JKMN-PQ${String(10 + i)}`)

const passkey = (over: Partial<PasskeyJson> = {}): PasskeyJson => ({
  id: 'p1',
  name: 'Work laptop',
  created_at: '2026-12-01T10:00:00Z',
  last_used_at: null,
  backed_up: false,
  usable: true,
  ...over,
})
const withTotp = (over: Partial<TwoFactorStatusJson> = {}) =>
  twoFactorFixture({
    enabled: true,
    totp: { available: true, state: 'on', confirmed_at: '2026-12-01T10:00:00Z' },
    recovery_codes: { left: 8, total: 10 },
    ...over,
  })

/** The password prompt that comes before a change, for a user with 2FA off. */
async function confirmPassword() {
  const dialog = await screen.findByRole('dialog', { name: 'Confirm it is you' })
  await userEvent.type(within(dialog).getByLabelText(/^Password/), PASSWORD)
  await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }))
}

describe('TwoFactorPanel: state and unavailability', () => {
  it('says why authenticator apps and passkeys are not available, in plain words', async () => {
    mockApi({
      'GET /api/v1/me/two-factor': [
        200,
        twoFactorFixture({
          totp: { available: false, state: 'off', confirmed_at: null },
          passkeys: { available: false, items: [] },
        }),
      ],
    })
    renderWithProviders(<TwoFactorPanel />)
    expect(
      await screen.findByText(/no encryption key for their secrets \(SPOOR_SECRETS_KEY\)/),
    ).toBeInTheDocument()
    expect(screen.getByText(/need https with a domain name, or localhost/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Set up an authenticator app' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add a passkey' })).not.toBeInTheDocument()
  })

  it('explains a browser without passkey support and keeps the list', async () => {
    webauthn.supported = false
    mockApi({
      'GET /api/v1/me/two-factor': [200, withTotp({ passkeys: { available: true, items: [passkey()] } })],
    })
    renderWithProviders(<TwoFactorPanel />)
    expect(await screen.findByText('This browser does not support passkeys.')).toBeInTheDocument()
    expect(screen.getByText('Work laptop')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add a passkey' })).not.toBeInTheDocument()
  })

  it('lists passkeys with their state: synced, never used, and one made for another address', async () => {
    mockApi({
      'GET /api/v1/me/two-factor': [
        200,
        withTotp({
          passkeys: {
            available: true,
            items: [passkey({ backed_up: true }), passkey({ id: 'p2', name: 'Old host', usable: false })],
          },
        }),
      ],
    })
    renderWithProviders(<TwoFactorPanel />)
    const list = await screen.findByRole('list', { name: 'Your passkeys' })
    const [first, second] = within(list).getAllByRole('listitem')
    expect(within(first as HTMLElement).getByText('synced')).toBeInTheDocument()
    expect(within(first as HTMLElement).getByText(/never used/)).toBeInTheDocument()
    expect(within(second as HTMLElement).getByText('registered for another address')).toBeInTheDocument()
  })

  it('warns about an authenticator app whose key is gone, and still offers to replace or remove it', async () => {
    mockApi({
      'GET /api/v1/me/two-factor': [
        200,
        withTotp({ totp: { available: true, state: 'unreadable', confirmed_at: '2026-12-01T10:00:00Z' } }),
      ],
    })
    renderWithProviders(<TwoFactorPanel />)
    expect(await screen.findByText('Your authenticator app cannot be read')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Replace the app' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove the app' })).toBeInTheDocument()
  })

  it.each([
    // the key is gone and the app is the only method: nothing to replace it with, and removing it takes the codes along
    { available: false, passkeys: [], says: /Ask an instance admin to restore the key, or add a passkey/ },
    {
      available: false,
      passkeys: [passkey()],
      says: /or add a passkey.*your passkeys and recovery codes stay/,
    },
    { available: true, passkeys: [], says: /Replace it with a new setup/ },
  ])('advises only what can be done about an unreadable app ($available, $passkeys.length)', async (c) => {
    mockApi({
      'GET /api/v1/me/two-factor': [
        200,
        withTotp({
          totp: { available: c.available, state: 'unreadable', confirmed_at: '2026-12-01T10:00:00Z' },
          passkeys: { available: true, items: c.passkeys },
        }),
      ],
    })
    renderWithProviders(<TwoFactorPanel />)
    await screen.findByText('Your authenticator app cannot be read')
    const advice = screen.getByText(/does not have the key that protects its secret/)
    expect(advice).toHaveTextContent(c.says)
    expect(/Replace it/.test(advice.textContent ?? '')).toBe(c.available)
    expect(/recovery codes/.test(advice.textContent ?? '')).toBe(c.passkeys.length > 0)
  })

  it('hides "remove" on the last factor when the instance requires 2FA, with the reason', async () => {
    mockApi({
      'GET /api/v1/me/two-factor': [
        200,
        twoFactorFixture({
          enabled: true,
          required: true,
          passkeys: { available: true, items: [passkey()] },
          recovery_codes: { left: 10, total: 10 },
        }),
      ],
    })
    renderWithProviders(<TwoFactorPanel />)
    expect(await screen.findByText('Work laptop')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Remove/ })).not.toBeInTheDocument()
    expect(screen.getByText('Your only method, required by your instance')).toBeInTheDocument()
  })

  it('tells a user the policy covers that nothing else opens until they set up', async () => {
    mockApi({ 'GET /api/v1/me/two-factor': [200, twoFactorFixture({ required: true })] })
    renderWithProviders(<TwoFactorPanel />)
    expect(await screen.findByText('Your instance requires two-factor authentication')).toBeInTheDocument()
  })

  it('warns when recovery codes run low', async () => {
    mockApi({
      'GET /api/v1/me/two-factor': [200, withTotp({ recovery_codes: { left: 1, total: 10 } })],
    })
    renderWithProviders(<TwoFactorPanel />)
    expect(await screen.findByText('1 of 10 left.')).toBeInTheDocument()
    expect(screen.getByText('You are running low on recovery codes. Make new ones.')).toBeInTheDocument()
  })
})

describe('TwoFactorPanel: set up an authenticator app', () => {
  const on = withTotp({ recovery_codes: { left: 10, total: 10 } })

  it('asks for the password, shows the QR code and secret, and shows the recovery codes once', async () => {
    const onChanged = vi.fn()
    const m = mockApi({
      'GET /api/v1/me/two-factor': [200, twoFactorFixture()],
      'POST /api/v1/me/two-factor/reauth': [200, { reauth_until: inFuture() }],
      'POST /api/v1/me/two-factor/totp/setup': [
        200,
        { secret: SECRET, otpauth_uri: URI, expires_at: inFuture() },
      ],
      'POST /api/v1/me/two-factor/totp/confirm': [200, { two_factor: on, recovery_codes: CODES }],
      'GET /api/v1/me': [200, meFixture({}, [], { enabled: true, setup_required: false })],
    })
    const { qc } = renderWithProviders(<TwoFactorPanel onChanged={onChanged} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Set up an authenticator app' }))
    await confirmPassword()
    expect(m.find('POST', '/api/v1/me/two-factor/reauth')[0]?.body).toEqual({ password: PASSWORD })

    // the QR code and the secret as text, the field made for a one-time code
    const setup = await screen.findByRole('dialog', { name: 'Set up an authenticator app' })
    expect(within(setup).getByRole('img', { name: 'QR code for your authenticator app' })).toBeInTheDocument()
    expect(within(setup).getByLabelText(/Or type this key/)).toHaveValue(SECRET)
    const code = within(setup).getByLabelText(/^Code from the app/)
    expect(code).toHaveFocus()
    expect(code).toHaveAttribute('autocomplete', 'one-time-code')
    expect(code).toHaveAttribute('inputmode', 'numeric')
    await userEvent.type(code, '123456')
    await userEvent.click(within(setup).getByRole('button', { name: 'Confirm' }))
    expect(m.find('POST', '/api/v1/me/two-factor/totp/confirm')[0]?.body).toEqual({ code: '123456' })

    // recovery codes: shown once, and the dialog cannot be left before they are saved
    const codes = await screen.findByRole('dialog', { name: 'Save your recovery codes' })
    expect(
      within(codes)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(CODES)
    const done = within(codes).getByRole('button', { name: 'Done' })
    expect(done).toBeDisabled()
    expect(within(codes).queryByRole('button', { name: 'Close' })).not.toBeInTheDocument()
    expect(onChanged).not.toHaveBeenCalled()
    await userEvent.click(within(codes).getByLabelText('I saved these codes'))
    await userEvent.click(done)
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
    expect(onChanged.mock.calls[0]?.[0]?.two_factor).toEqual({ enabled: true, setup_required: false })

    // neither the secret nor the codes stay anywhere: not on the page, not in a cache
    expect(screen.queryByDisplayValue(SECRET)).not.toBeInTheDocument()
    expect(screen.queryByText(CODES[0] as string)).not.toBeInTheDocument()
    const cached = JSON.stringify([
      qc
        .getQueryCache()
        .getAll()
        .map((q) => q.state.data),
      qc
        .getMutationCache()
        .getAll()
        .map((x) => x.state.data),
    ])
    expect(cached).not.toContain(SECRET)
    expect(cached).not.toContain('ABCD-EFGH')
  })

  it('does not ask for the password again within the window', async () => {
    const m = mockApi({
      'GET /api/v1/me/two-factor': [200, twoFactorFixture({ reauth_until: inFuture() })],
      'POST /api/v1/me/two-factor/totp/setup': [
        200,
        { secret: SECRET, otpauth_uri: URI, expires_at: inFuture() },
      ],
    })
    renderWithProviders(<TwoFactorPanel />)
    await userEvent.click(await screen.findByRole('button', { name: 'Set up an authenticator app' }))
    expect(await screen.findByRole('dialog', { name: 'Set up an authenticator app' })).toBeInTheDocument()
    expect(m.find('POST', '/api/v1/me/two-factor/reauth')).toHaveLength(0)
  })

  it('maps a wrong password to its field, and a wrong code to the code field', async () => {
    mockApi({
      'GET /api/v1/me/two-factor': [200, twoFactorFixture()],
      'POST /api/v1/me/two-factor/reauth': [
        apiError(401, 'invalid_credentials'),
        [200, { reauth_until: inFuture() }],
      ],
      'POST /api/v1/me/two-factor/totp/setup': [
        200,
        { secret: SECRET, otpauth_uri: URI, expires_at: inFuture() },
      ],
      'POST /api/v1/me/two-factor/totp/confirm': apiError(401, 'invalid_second_factor'),
    })
    renderWithProviders(<TwoFactorPanel />)
    await userEvent.click(await screen.findByRole('button', { name: 'Set up an authenticator app' }))
    await confirmPassword()
    const dialog = screen.getByRole('dialog', { name: 'Confirm it is you' })
    expect(await within(dialog).findByText('The password is wrong.')).toBeInTheDocument()
    expect(within(dialog).getByLabelText(/^Password/)).toHaveAttribute('aria-invalid', 'true')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }))

    const setup = await screen.findByRole('dialog', { name: 'Set up an authenticator app' })
    await userEvent.type(within(setup).getByLabelText(/^Code from the app/), '000000')
    await userEvent.click(within(setup).getByRole('button', { name: 'Confirm' }))
    expect(await within(setup).findByText(/That code is wrong, or it was already used/)).toBeInTheDocument()
  })

  it('says a setup that ran out must be started again', async () => {
    mockApi({
      'GET /api/v1/me/two-factor': [200, twoFactorFixture({ reauth_until: inFuture() })],
      'POST /api/v1/me/two-factor/totp/setup': [
        200,
        { secret: SECRET, otpauth_uri: URI, expires_at: inFuture() },
      ],
      'POST /api/v1/me/two-factor/totp/confirm': apiError(400, 'challenge_expired'),
    })
    renderWithProviders(<TwoFactorPanel />)
    await userEvent.click(await screen.findByRole('button', { name: 'Set up an authenticator app' }))
    const setup = await screen.findByRole('dialog', { name: 'Set up an authenticator app' })
    await userEvent.type(within(setup).getByLabelText(/^Code from the app/), '123456')
    await userEvent.click(within(setup).getByRole('button', { name: 'Confirm' }))
    expect(await within(setup).findByText(/ran out after 10 minutes/)).toBeInTheDocument()
  })

  it('names the missing server key when setup is refused', async () => {
    mockApi({
      'GET /api/v1/me/two-factor': [200, twoFactorFixture({ reauth_until: inFuture() })],
      'POST /api/v1/me/two-factor/totp/setup': apiError(409, 'secrets_key_missing'),
    })
    renderWithProviders(<TwoFactorPanel />)
    await userEvent.click(await screen.findByRole('button', { name: 'Set up an authenticator app' }))
    expect(
      await screen.findByText(/need an encryption key on the server \(SPOOR_SECRETS_KEY\)/),
    ).toBeInTheDocument()
  })
})

describe('TwoFactorPanel: re-authentication when 2FA is on', () => {
  const newCodes = {
    two_factor: withTotp({ recovery_codes: { left: 10, total: 10 } }),
    recovery_codes: CODES,
  }

  async function startNewCodes() {
    await userEvent.click(await screen.findByRole('button', { name: 'New recovery codes' }))
    const confirm = await screen.findByRole('dialog', { name: 'Make new recovery codes?' })
    await userEvent.click(within(confirm).getByRole('button', { name: 'Make new codes' }))
    return screen.findByRole('dialog', { name: 'Confirm it is you' })
  }

  it('wants a code of the authenticator app beside the password', async () => {
    const m = mockApi({
      'GET /api/v1/me/two-factor': [200, withTotp()],
      'POST /api/v1/me/two-factor/reauth': [200, { reauth_until: inFuture() }],
      'POST /api/v1/me/two-factor/recovery-codes': [200, newCodes],
    })
    renderWithProviders(<TwoFactorPanel />)
    const dialog = await startNewCodes()
    const submit = within(dialog).getByRole('button', { name: 'Confirm' })
    await userEvent.type(within(dialog).getByLabelText(/^Password/), PASSWORD)
    expect(submit).toBeDisabled()
    const code = within(dialog).getByLabelText(/^Authenticator code/)
    expect(code).toHaveAttribute('autocomplete', 'one-time-code')
    await userEvent.type(code, '123 456')
    await userEvent.click(submit)
    expect(await screen.findByRole('dialog', { name: 'Save your recovery codes' })).toBeInTheDocument()
    expect(m.find('POST', '/api/v1/me/two-factor/reauth')[0]?.body).toEqual({
      password: PASSWORD,
      second_factor: { method: 'totp', code: '123456' },
    })
  })

  it('can use a recovery code instead, and says when entering codes is locked', async () => {
    const m = mockApi({
      'GET /api/v1/me/two-factor': [200, withTotp()],
      'POST /api/v1/me/two-factor/reauth': apiError(429, 'second_factor_locked', {
        details: { retry_after_s: 900 },
      }),
    })
    renderWithProviders(<TwoFactorPanel />)
    const dialog = await startNewCodes()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Use a recovery code instead' }))
    await userEvent.type(within(dialog).getByLabelText(/^Password/), PASSWORD)
    await userEvent.type(within(dialog).getByLabelText(/^Recovery code/), 'abcd-efgh-jkmn-pqrs')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }))
    expect(await within(dialog).findByText(/Try again in about 15 minutes/)).toBeInTheDocument()
    expect(m.find('POST', '/api/v1/me/two-factor/reauth')[0]?.body).toEqual({
      password: PASSWORD,
      second_factor: { method: 'recovery_code', code: 'abcd-efgh-jkmn-pqrs' },
    })
  })

  it('confirms with a passkey: options, the prompt, then the answer', async () => {
    const response = { id: 'c', rawId: 'c', type: 'public-key', response: {}, clientExtensionResults: {} }
    webauthn.authenticate.mockResolvedValue(response)
    const m = mockApi({
      'GET /api/v1/me/two-factor': [
        200,
        twoFactorFixture({
          enabled: true,
          passkeys: { available: true, items: [passkey()] },
          recovery_codes: { left: 5, total: 10 },
        }),
      ],
      'POST /api/v1/me/two-factor/reauth/passkey/options': [200, { options: { challenge: 'ch' } }],
      'POST /api/v1/me/two-factor/reauth': [200, { reauth_until: inFuture() }],
      'POST /api/v1/me/two-factor/recovery-codes': [200, newCodes],
    })
    renderWithProviders(<TwoFactorPanel />)
    const dialog = await startNewCodes()
    await userEvent.type(within(dialog).getByLabelText(/^Password/), PASSWORD)
    await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm with passkey' }))
    expect(await screen.findByRole('dialog', { name: 'Save your recovery codes' })).toBeInTheDocument()
    expect(webauthn.authenticate).toHaveBeenCalledWith({ optionsJSON: { challenge: 'ch' } })
    expect(m.find('POST', '/api/v1/me/two-factor/reauth')[0]?.body).toEqual({
      password: PASSWORD,
      second_factor: { method: 'passkey', response },
    })
  })

  it('does not call a closed passkey prompt an error', async () => {
    webauthn.authenticate.mockRejectedValue(promptError('NotAllowedError'))
    mockApi({
      'GET /api/v1/me/two-factor': [
        200,
        twoFactorFixture({
          enabled: true,
          passkeys: { available: true, items: [passkey()] },
          recovery_codes: { left: 5, total: 10 },
        }),
      ],
      'POST /api/v1/me/two-factor/reauth/passkey/options': [200, { options: { challenge: 'ch' } }],
    })
    renderWithProviders(<TwoFactorPanel />)
    const dialog = await startNewCodes()
    await userEvent.type(within(dialog).getByLabelText(/^Password/), PASSWORD)
    await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm with passkey' }))
    expect(await within(dialog).findByText(/passkey prompt was closed/)).toBeInTheDocument()
    expect(
      screen
        .queryAllByRole('alert')
        .map((a) => a.textContent)
        .filter(Boolean),
    ).toEqual([])
  })

  it('asks again and repeats the change when the server says reauth_required', async () => {
    const m = mockApi({
      // the page believes it re-authenticated a moment ago; the server disagrees
      'GET /api/v1/me/two-factor': [200, withTotp({ reauth_until: inFuture() })],
      'POST /api/v1/me/two-factor/recovery-codes': [apiError(403, 'reauth_required'), [200, newCodes]],
      'POST /api/v1/me/two-factor/reauth': [200, { reauth_until: inFuture() }],
    })
    renderWithProviders(<TwoFactorPanel />)
    await userEvent.click(await screen.findByRole('button', { name: 'New recovery codes' }))
    await userEvent.click(
      within(await screen.findByRole('dialog', { name: 'Make new recovery codes?' })).getByRole('button', {
        name: 'Make new codes',
      }),
    )
    const dialog = await screen.findByRole('dialog', { name: 'Confirm it is you' })
    await userEvent.type(within(dialog).getByLabelText(/^Password/), PASSWORD)
    await userEvent.type(within(dialog).getByLabelText(/^Authenticator code/), '123456')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }))
    expect(await screen.findByRole('dialog', { name: 'Save your recovery codes' })).toBeInTheDocument()
    expect(m.find('POST', '/api/v1/me/two-factor/recovery-codes')).toHaveLength(2)
  })

  it('says that a code may have been used already, and asks for the next one', async () => {
    mockApi({
      'GET /api/v1/me/two-factor': [200, withTotp()],
      'POST /api/v1/me/two-factor/reauth': apiError(401, 'invalid_second_factor'),
    })
    renderWithProviders(<TwoFactorPanel />)
    const dialog = await startNewCodes()
    await userEvent.type(within(dialog).getByLabelText(/^Password/), PASSWORD)
    const code = within(dialog).getByLabelText(/^Authenticator code/)
    await userEvent.type(code, '123456{Enter}')
    expect(
      await within(dialog).findByText(/it was already used. Wait for the next code in your app/),
    ).toBeInTheDocument()
    // sent again it would only count as one more wrong code
    expect(code).toHaveValue('')
    expect(within(dialog).getByLabelText(/^Password/)).toHaveValue(PASSWORD)
    expect(within(dialog).getByRole('button', { name: 'Confirm' })).toBeDisabled()
  })

  it('keeps a mistyped recovery code in the field, so that it can be corrected', async () => {
    mockApi({
      'GET /api/v1/me/two-factor': [200, withTotp()],
      'POST /api/v1/me/two-factor/reauth': apiError(401, 'invalid_second_factor'),
    })
    renderWithProviders(<TwoFactorPanel />)
    const dialog = await startNewCodes()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Use a recovery code instead' }))
    await userEvent.type(within(dialog).getByLabelText(/^Password/), PASSWORD)
    const code = within(dialog).getByLabelText(/^Recovery code/)
    await userEvent.type(code, 'abcd-efgh-jkmn-pqrs{Enter}')
    expect(
      await within(dialog).findByText('That recovery code is wrong or was already used.'),
    ).toBeInTheDocument()
    expect(code).toHaveValue('abcd-efgh-jkmn-pqrs')
  })

  it('leaves everything as it was when the dialog is cancelled', async () => {
    const m = mockApi({ 'GET /api/v1/me/two-factor': [200, withTotp()] })
    renderWithProviders(<TwoFactorPanel />)
    const dialog = await startNewCodes()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Confirm it is you' })).not.toBeInTheDocument(),
    )
    expect(m.find('POST', '/api/v1/me/two-factor/recovery-codes')).toHaveLength(0)
  })

  it('says what to do when no method of the user works', async () => {
    mockApi({
      'GET /api/v1/me/two-factor': [
        200,
        twoFactorFixture({
          enabled: true,
          totp: { available: false, state: 'unreadable', confirmed_at: '2026-12-01T10:00:00Z' },
          recovery_codes: { left: 0, total: 10 },
        }),
      ],
    })
    renderWithProviders(<TwoFactorPanel />)
    await userEvent.click(await screen.findByRole('button', { name: 'Remove the app' }))
    await userEvent.click(
      within(await screen.findByRole('dialog', { name: 'Remove the authenticator app?' })).getByRole(
        'button',
        {
          name: 'Remove',
        },
      ),
    )
    const dialog = await screen.findByRole('dialog', { name: 'Confirm it is you' })
    expect(within(dialog).getByText(/None of your sign-in methods works here/)).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Confirm' })).toBeDisabled()
  })
})

describe('TwoFactorPanel: passkeys', () => {
  const registration = {
    id: 'new',
    rawId: 'new',
    type: 'public-key',
    response: {},
    clientExtensionResults: {},
  }
  const added = passkey({ id: 'p9', name: 'Phone' })

  async function openAdd() {
    await userEvent.click(await screen.findByRole('button', { name: 'Add a passkey' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add a passkey' })
    await userEvent.type(within(dialog).getByLabelText(/^Name/), 'Phone')
    return dialog
  }
  const routes = (extra = {}) => ({
    'GET /api/v1/me/two-factor': [200, twoFactorFixture({ reauth_until: inFuture() })] as [number, unknown],
    'POST /api/v1/me/two-factor/passkeys/options': [200, { options: { challenge: 'ch' } }] as [
      number,
      unknown,
    ],
    ...extra,
  })

  it('names it, runs the browser prompt, adds it and shows the recovery codes of a first factor', async () => {
    webauthn.register.mockResolvedValue(registration)
    const m = mockApi(
      routes({
        'POST /api/v1/me/two-factor/passkeys': [
          201,
          {
            two_factor: twoFactorFixture({
              enabled: true,
              passkeys: { available: true, items: [added] },
              recovery_codes: { left: 10, total: 10 },
            }),
            passkey: added,
            recovery_codes: CODES,
          },
        ],
      }),
    )
    renderWithProviders(<TwoFactorPanel />)
    const dialog = await openAdd()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Continue' }))
    expect(await screen.findByRole('dialog', { name: 'Save your recovery codes' })).toBeInTheDocument()
    expect(webauthn.register).toHaveBeenCalledWith({ optionsJSON: { challenge: 'ch' } })
    expect(m.find('POST', '/api/v1/me/two-factor/passkeys')[0]?.body).toEqual({
      name: 'Phone',
      response: registration,
    })
    expect(await screen.findByText('Passkey "Phone" added.')).toBeInTheDocument()
    expect(screen.getByRole('list', { name: 'Your passkeys' })).toHaveTextContent('Phone')
  })

  it('needs a name before it goes on', async () => {
    mockApi(routes())
    renderWithProviders(<TwoFactorPanel />)
    await userEvent.click(await screen.findByRole('button', { name: 'Add a passkey' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add a passkey' })
    expect(within(dialog).getByRole('button', { name: 'Continue' })).toBeDisabled()
  })

  it('treats a closed prompt as a quiet note and lets the user try again', async () => {
    webauthn.register.mockRejectedValue(promptError('NotAllowedError'))
    const m = mockApi(routes())
    renderWithProviders(<TwoFactorPanel />)
    const dialog = await openAdd()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Continue' }))
    expect(await within(dialog).findByText(/no passkey was added/)).toBeInTheDocument()
    expect(m.find('POST', '/api/v1/me/two-factor/passkeys')).toHaveLength(0)
    expect(within(dialog).getByRole('button', { name: 'Continue' })).toBeEnabled()
  })

  it('says so when this device already has a passkey', async () => {
    webauthn.register.mockRejectedValue(promptError('InvalidStateError'))
    mockApi(routes())
    renderWithProviders(<TwoFactorPanel />)
    const dialog = await openAdd()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Continue' }))
    expect(await within(dialog).findByText(/already has a passkey for Spoor/)).toBeInTheDocument()
  })

  it('names a browser or device that cannot make one', async () => {
    webauthn.register.mockRejectedValue(promptError('NotSupportedError'))
    mockApi(routes())
    renderWithProviders(<TwoFactorPanel />)
    const dialog = await openAdd()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Continue' }))
    expect(await within(dialog).findByText(/could not use a passkey/)).toBeInTheDocument()
  })

  it('says when the limit of passkeys is reached', async () => {
    webauthn.register.mockResolvedValue(registration)
    mockApi(routes({ 'POST /api/v1/me/two-factor/passkeys': apiError(409, 'passkey_limit') }))
    renderWithProviders(<TwoFactorPanel />)
    const dialog = await openAdd()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Continue' }))
    expect(await within(dialog).findByText(/most passkeys allowed \(20\)/)).toBeInTheDocument()
  })

  it('removes a passkey after a confirmation and tells the user', async () => {
    const m = mockApi({
      'GET /api/v1/me/two-factor': [
        200,
        withTotp({ reauth_until: inFuture(), passkeys: { available: true, items: [passkey()] } }),
      ],
      'DELETE /api/v1/me/two-factor/passkeys/p1': [200, { two_factor: withTotp() }],
    })
    renderWithProviders(<TwoFactorPanel />)
    await userEvent.click(await screen.findByRole('button', { name: /^Remove passkey Work laptop/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Remove this passkey?' })
    expect(m.find('DELETE', '/api/v1/me/two-factor/passkeys/p1')).toHaveLength(0)
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove' }))
    expect(await screen.findByText('Passkey "Work laptop" removed.')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('list', { name: 'Your passkeys' })).not.toBeInTheDocument())
  })

  it('warns that removing the last method turns 2FA off', async () => {
    mockApi({
      'GET /api/v1/me/two-factor': [
        200,
        twoFactorFixture({
          enabled: true,
          passkeys: { available: true, items: [passkey()] },
          recovery_codes: { left: 10, total: 10 },
        }),
      ],
    })
    renderWithProviders(<TwoFactorPanel />)
    await userEvent.click(await screen.findByRole('button', { name: /^Remove passkey/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Remove this passkey?' })
    expect(within(dialog).getByText(/Removing it turns two-factor authentication off/)).toBeInTheDocument()
  })

  it('warns when only methods that do not work here would be left', async () => {
    const dead = passkey({ id: 'old', name: 'Old host', usable: false })
    const cases: [Partial<TwoFactorStatusJson>, RegExp, RegExp | null][] = [
      [{ passkeys: { available: true, items: [dead] } }, /^Remove the app/, /only with a recovery code/],
      [
        { passkeys: { available: true, items: [dead] }, recovery_codes: { left: 0, total: 10 } },
        /^Remove the app/,
        /you could not log in any more/,
      ],
      [
        {
          totp: { available: true, state: 'unreadable', confirmed_at: '2026-12-01T10:00:00Z' },
          passkeys: { available: true, items: [passkey()] },
        },
        /^Remove passkey Work laptop/,
        /only with a recovery code/,
      ],
      // the app goes on working
      [{ passkeys: { available: true, items: [dead] } }, /^Remove passkey Old host/, null],
    ]
    for (const [over, button, warning] of cases) {
      mockApi({ 'GET /api/v1/me/two-factor': [200, withTotp(over)] })
      const view = renderWithProviders(<TwoFactorPanel />)
      await userEvent.click(await screen.findByRole('button', { name: button }))
      const dialog = await screen.findByRole('dialog', { name: /^Remove/ })
      expect(within(dialog).queryByText(/turns two-factor authentication off/)).not.toBeInTheDocument()
      if (warning) expect(within(dialog).getByText(warning)).toBeInTheDocument()
      else expect(within(dialog).queryByText(/that would be left/)).not.toBeInTheDocument()
      view.unmount()
    }
  })

  it('explains last_factor if the server refuses to remove the last method', async () => {
    mockApi({
      'GET /api/v1/me/two-factor': [
        200,
        withTotp({ reauth_until: inFuture(), passkeys: { available: true, items: [passkey()] } }),
      ],
      'DELETE /api/v1/me/two-factor/passkeys/p1': apiError(409, 'last_factor'),
    })
    renderWithProviders(<TwoFactorPanel />)
    await userEvent.click(await screen.findByRole('button', { name: /^Remove passkey/ }))
    await userEvent.click(
      within(await screen.findByRole('dialog', { name: 'Remove this passkey?' })).getByRole('button', {
        name: 'Remove',
      }),
    )
    expect(await screen.findByText(/last method cannot be removed/)).toBeInTheDocument()
  })
})

describe('TwoFactorPanel: loading', () => {
  it('shows an error with a retry when the state cannot be loaded', async () => {
    mockApi({ 'GET /api/v1/me/two-factor': apiError(500, 'internal') })
    renderWithProviders(<TwoFactorPanel />)
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })
})
