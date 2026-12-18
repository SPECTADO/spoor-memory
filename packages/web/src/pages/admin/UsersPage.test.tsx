import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { apiError, meFixture, mockApi, renderApp, twoFactorFixture } from '../../test/utils'

const user = (id: string, email: string, over: Record<string, unknown> = {}) => ({
  id,
  email,
  name: email.split('@')[0],
  is_admin: false,
  shared_editor: false,
  disabled_at: null,
  created_at: '2026-10-01T00:00:00Z',
  memberships: [{ project: { id: 'p1', slug: 'acme', name: 'Acme' }, role: 'editor' }],
  two_factor: false,
  ...over,
})

describe('AdminUsersPage', () => {
  it('shows last_admin inline when demoting the last instance admin', async () => {
    mockApi({
      'GET /api/v1/me': [200, meFixture({ is_admin: true })],
      'GET /api/v1/users': [
        200,
        {
          items: [user('u1', 'ann@example.com', { is_admin: true }), user('u2', 'bob@example.com')],
          next_cursor: null,
        },
      ],
      'PATCH /api/v1/users/u1': apiError(409, 'last_admin', { message: 'This is the last instance admin.' }),
    })
    renderApp('/admin/users')
    await userEvent.click(await screen.findByLabelText('Instance admin: ann@example.com'))
    expect(await screen.findByText(/ann@example.com: This is the last instance admin\./)).toBeInTheDocument()
  })

  it('creates a reset invite for a user and shows the link once', async () => {
    const api = mockApi({
      'GET /api/v1/me': [200, meFixture({ is_admin: true })],
      'GET /api/v1/users': [200, { items: [user('u2', 'bob@example.com')], next_cursor: null }],
      'POST /api/v1/invites': [
        201,
        { invite: { id: 'i1' }, token: 'spi_x', link: 'https://spoor.example/invite#spi_x' },
      ],
    })
    renderApp('/admin/users')
    await userEvent.click(await screen.findByRole('button', { name: 'Create reset invite' }))
    const dialog = await screen.findByRole('dialog', { name: /Reset invite for bob@example.com/ })
    expect(within(dialog).getByLabelText(/revoke this user's API tokens/)).toBeChecked()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create invite' }))
    expect(await screen.findByLabelText('Invite link')).toHaveValue('https://spoor.example/invite#spi_x')
    await waitFor(() => expect(api.find('POST', '/api/v1/invites')).toHaveLength(1))
    expect(api.find('POST', '/api/v1/invites')[0]?.body).toEqual({
      expires_in_hours: 168,
      grants: [],
      reset_user_id: 'u2',
      reset_revoke_tokens: true,
    })
  })

  it('is a Forbidden page for a non-admin', async () => {
    mockApi({ 'GET /api/v1/me': [200, meFixture()] })
    renderApp('/admin/users')
    expect(await screen.findByText(/do not have access/i)).toBeInTheDocument()
  })
})

describe('AdminUsersPage: two-factor', () => {
  const future = () => new Date(Date.now() + 5 * 60_000).toISOString()
  const admin = meFixture({ is_admin: true })
  const users = (...items: unknown[]) => [200, { items, next_cursor: null }] as [number, unknown]

  it('shows who has 2FA, and offers removal only for other users', async () => {
    mockApi({
      'GET /api/v1/me': [200, admin],
      'GET /api/v1/users': users(
        user('u1', 'ann@example.com', { is_admin: true, two_factor: true }),
        user('u2', 'bob@example.com', { two_factor: true }),
        user('u3', 'cyd@example.com'),
      ),
    })
    renderApp('/admin/users')
    const table = await screen.findByRole('table', { name: 'Users' })
    const rows = within(table).getAllByRole('row').slice(1)
    const badges = rows.map((r) => within(r).getAllByRole('cell')[4]?.textContent)
    expect(badges).toEqual(['on', 'on', 'off'])
    expect(screen.queryByRole('button', { name: 'Remove 2FA of ann@example.com' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove 2FA of bob@example.com' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove 2FA of cyd@example.com' })).not.toBeInTheDocument()
  })

  it('removes 2FA of another user after a confirmation and the admin own password', async () => {
    const m = mockApi({
      'GET /api/v1/me': [200, admin],
      'GET /api/v1/users': [
        users(user('u2', 'bob@example.com', { two_factor: true })),
        users(user('u2', 'bob@example.com')),
      ],
      'GET /api/v1/me/two-factor': [200, twoFactorFixture()],
      'POST /api/v1/me/two-factor/reauth': [200, { reauth_until: future() }],
      'DELETE /api/v1/users/u2/two-factor': [200, user('u2', 'bob@example.com')],
    })
    renderApp('/admin/users')
    await userEvent.click(await screen.findByRole('button', { name: 'Remove 2FA of bob@example.com' }))
    const confirm = await screen.findByRole('dialog', {
      name: 'Remove two-factor authentication of bob@example.com?',
    })
    expect(within(confirm).getByText(/also send a reset invite/)).toBeInTheDocument()
    expect(m.find('DELETE', '/api/v1/users/u2/two-factor')).toHaveLength(0)
    await userEvent.click(within(confirm).getByRole('button', { name: 'Remove 2FA' }))

    const reauth = await screen.findByRole('dialog', { name: 'Confirm it is you' })
    await userEvent.type(within(reauth).getByLabelText(/^Password/), 'my own password')
    await userEvent.click(within(reauth).getByRole('button', { name: 'Confirm' }))
    expect(
      await screen.findByText(/Two-factor authentication of bob@example.com removed/),
    ).toBeInTheDocument()
    expect(m.find('POST', '/api/v1/me/two-factor/reauth')[0]?.body).toEqual({ password: 'my own password' })
    await waitFor(() => expect(m.find('GET', '/api/v1/users')).toHaveLength(2))
  })

  it('does not remove anything when the admin cancels the password prompt', async () => {
    const m = mockApi({
      'GET /api/v1/me': [200, admin],
      'GET /api/v1/users': users(user('u2', 'bob@example.com', { two_factor: true })),
      'GET /api/v1/me/two-factor': [200, twoFactorFixture()],
    })
    renderApp('/admin/users')
    await userEvent.click(await screen.findByRole('button', { name: 'Remove 2FA of bob@example.com' }))
    const confirm = await screen.findByRole('dialog', { name: /Remove two-factor authentication of/ })
    await userEvent.click(within(confirm).getByRole('button', { name: 'Remove 2FA' }))
    const reauth = await screen.findByRole('dialog', { name: 'Confirm it is you' })
    await userEvent.click(within(reauth).getByRole('button', { name: 'Cancel' }))
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Confirm it is you' })).not.toBeInTheDocument(),
    )
    expect(m.find('DELETE', '/api/v1/users/u2/two-factor')).toHaveLength(0)
  })

  it('shows the policy and saves a change, when the admin has 2FA on', async () => {
    const m = mockApi({
      'GET /api/v1/me': [200, admin],
      'GET /api/v1/users': users(),
      'GET /api/v1/two-factor/policy': [200, { policy: 'off' }],
      'GET /api/v1/me/two-factor': [200, twoFactorFixture({ enabled: true })],
      'PUT /api/v1/two-factor/policy': [200, { policy: 'admins' }],
    })
    renderApp('/admin/users')
    const group = await screen.findByRole('group', { name: 'Two-factor policy' })
    expect(within(group).getByLabelText('Optional')).toBeChecked()
    const admins = within(group).getByLabelText('Required for instance admins')
    await waitFor(() => expect(admins).toBeEnabled())
    expect(screen.getByRole('button', { name: 'Save policy' })).toBeDisabled()
    await userEvent.click(admins)
    await userEvent.click(screen.getByRole('button', { name: 'Save policy' }))
    expect(await screen.findByText('Two-factor policy saved.')).toBeInTheDocument()
    expect(m.find('PUT', '/api/v1/two-factor/policy')[0]?.body).toEqual({ policy: 'admins' })
    expect(within(group).getByLabelText('Required for instance admins')).toBeChecked()
  })

  it('a saved policy also counts for the own account page at once', async () => {
    const own = {
      enabled: true,
      totp: { available: true, state: 'on' as const, confirmed_at: '2026-12-01T10:00:00Z' },
    }
    mockApi({
      'GET /api/v1/me': [200, admin],
      'GET /api/v1/users': users(),
      'GET /api/v1/two-factor/policy': [200, { policy: 'all' }],
      // a re-authentication of the last minutes: lowering the policy needs one
      'GET /api/v1/me/two-factor': [
        [200, twoFactorFixture({ ...own, required: true, reauth_until: future() })],
        [200, twoFactorFixture({ ...own, required: false, reauth_until: future() })],
      ],
      'PUT /api/v1/two-factor/policy': [200, { policy: 'off' }],
    })
    const { router } = renderApp('/admin/users')
    const group = await screen.findByRole('group', { name: 'Two-factor policy' })
    await userEvent.click(within(group).getByLabelText('Optional'))
    await userEvent.click(screen.getByRole('button', { name: 'Save policy' }))
    await screen.findByText('Two-factor policy saved.')
    await act(() => router.navigate('/account'))
    expect(await screen.findByRole('button', { name: 'Remove the app' })).toBeInTheDocument()
  })

  it('lowering the policy asks to confirm it is you first, and a cancel changes nothing', async () => {
    const m = mockApi({
      'GET /api/v1/me': [200, admin],
      'GET /api/v1/users': users(),
      'GET /api/v1/two-factor/policy': [200, { policy: 'all' }],
      'GET /api/v1/me/two-factor': [
        200,
        twoFactorFixture({
          enabled: true,
          required: true,
          totp: { available: true, state: 'on', confirmed_at: '2026-12-01T10:00:00Z' },
        }),
      ],
      'PUT /api/v1/two-factor/policy': [200, { policy: 'admins' }],
    })
    renderApp('/admin/users')
    const group = await screen.findByRole('group', { name: 'Two-factor policy' })
    await userEvent.click(within(group).getByLabelText('Required for instance admins'))
    await userEvent.click(screen.getByRole('button', { name: 'Save policy' }))
    const reauth = await screen.findByRole('dialog', { name: 'Confirm it is you' })
    expect(within(reauth).getByLabelText(/^Password/)).toBeInTheDocument()
    expect(m.find('PUT', '/api/v1/two-factor/policy')).toHaveLength(0)
    await userEvent.click(within(reauth).getByRole('button', { name: 'Cancel' }))
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Confirm it is you' })).not.toBeInTheDocument(),
    )
    expect(m.find('PUT', '/api/v1/two-factor/policy')).toHaveLength(0)
    expect(screen.queryByText('Two-factor policy saved.')).not.toBeInTheDocument()
  })

  it('allows only "optional" without 2FA on the own account, and links to where to set it up', async () => {
    mockApi({
      'GET /api/v1/me': [200, admin],
      'GET /api/v1/users': users(),
      'GET /api/v1/two-factor/policy': [200, { policy: 'off' }],
      'GET /api/v1/me/two-factor': [200, twoFactorFixture()],
    })
    renderApp('/admin/users')
    const group = await screen.findByRole('group', { name: 'Two-factor policy' })
    expect(within(group).getByLabelText('Optional')).toBeEnabled()
    await waitFor(() => expect(within(group).getByLabelText('Required for everyone')).toBeDisabled())
    expect(within(group).getByLabelText('Required for instance admins')).toBeDisabled()
    expect(screen.getByRole('link', { name: 'Set it up on your account page' })).toHaveAttribute(
      'href',
      '/account',
    )
  })

  it('reports two_factor_off from the server in words', async () => {
    mockApi({
      'GET /api/v1/me': [200, admin],
      'GET /api/v1/users': users(),
      'GET /api/v1/two-factor/policy': [200, { policy: 'off' }],
      // the page believes it is on (a stale answer), the server knows better
      'GET /api/v1/me/two-factor': [200, twoFactorFixture({ enabled: true })],
      'PUT /api/v1/two-factor/policy': apiError(409, 'two_factor_off'),
    })
    renderApp('/admin/users')
    const group = await screen.findByRole('group', { name: 'Two-factor policy' })
    const all = within(group).getByLabelText('Required for everyone')
    await waitFor(() => expect(all).toBeEnabled())
    await userEvent.click(all)
    await userEvent.click(screen.getByRole('button', { name: 'Save policy' }))
    expect(
      await screen.findByText('Turn on two-factor authentication for your own account first.'),
    ).toBeInTheDocument()
  })
})
