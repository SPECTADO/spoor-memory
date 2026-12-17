/**
 * Hooks of two-factor login, passkeys and the policy (docs/design/two-factor.md). They live apart from hooks.ts so
 * that the WebAuthn browser library loads with the pages that use it, not with the shell.
 *
 * Whatever is shown once (the TOTP secret, recovery codes) comes back from a mutation with `gcTime: 0`; a component
 * takes it from `mutateAsync` into its own state and calls `reset()`, so it never stays in a cache.
 */
import { startAuthentication, startRegistration } from '@simplewebauthn/browser'
import { type QueryClient, queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import * as E from './endpoints'
import { meQueryOptions } from './hooks'
import { qk } from './keys'
import type { TwoFactorPolicyJson, TwoFactorStatusJson } from './types'

const SECRET_MUTATION = { gcTime: 0, retry: false } as const

// ---- login ---------------------------------------------------------------------------------------------------

/** A finished login drops everything cached: nothing of a previous user may survive it. */
export function useLoginTotp() {
  const qc = useQueryClient()
  return useMutation({ mutationFn: E.loginTotp, onSuccess: () => qc.clear() })
}

export function useLoginRecovery() {
  const qc = useQueryClient()
  return useMutation({ mutationFn: E.loginRecovery, onSuccess: () => qc.clear() })
}

/** Passkey as the second step: options, the browser prompt, then the answer. */
export function useLoginPasskey() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async () => {
      const { options } = await E.loginPasskeyOptions()
      return E.loginPasskey(await startAuthentication({ optionsJSON: options }))
    },
    onSuccess: () => qc.clear(),
  })
}

/** "Sign in with a passkey": no password and no second step. */
export function usePasskeySignIn() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async () => {
      const { options } = await E.passkeySignInOptions()
      return E.passkeySignIn(await startAuthentication({ optionsJSON: options }))
    },
    onSuccess: () => qc.clear(),
  })
}

// ---- the own account ---------------------------------------------------------------------------------------

export const twoFactorQueryOptions = () =>
  queryOptions({
    queryKey: qk.twoFactor(),
    queryFn: ({ signal }) => E.getTwoFactor({ signal }),
    staleTime: 30_000,
  })

export const useTwoFactor = () => useQuery(twoFactorQueryOptions())

const setStatus = (qc: QueryClient, status: TwoFactorStatusJson) => qc.setQueryData(qk.twoFactor(), status)

/**
 * `GET /me` carries `two_factor` (the setup wall reads it): fetch it again after a change has been shown to the user.
 * Resolves with the fresh answer, or `undefined` when it could not be fetched.
 */
export function useRefreshMe() {
  const qc = useQueryClient()
  return () => qc.fetchQuery({ ...meQueryOptions(), staleTime: 0 }).catch(() => undefined)
}

export type ReauthSecondFactor = { method: 'totp' | 'recovery_code'; code: string } | { method: 'passkey' }

/** The password and, when 2FA is on, a second factor. On success the status learns its new `reauth_until`. */
export function useReauth() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({ password, second }: { password: string; second?: ReauthSecondFactor }) => {
      if (!second) return E.reauth({ password })
      if (second.method !== 'passkey') return E.reauth({ password, second_factor: second })
      const { options } = await E.reauthPasskeyOptions()
      const response = await startAuthentication({ optionsJSON: options })
      return E.reauth({ password, second_factor: { method: 'passkey', response } })
    },
    onSuccess: ({ reauth_until }) => {
      qc.setQueryData<TwoFactorStatusJson>(qk.twoFactor(), (s) => (s ? { ...s, reauth_until } : s))
    },
  })
}

export const useTotpSetup = () => useMutation({ mutationFn: E.totpSetup, ...SECRET_MUTATION })

export function useTotpConfirm() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: E.totpConfirm,
    onSuccess: (r) => setStatus(qc, r.two_factor),
    ...SECRET_MUTATION,
  })
}

export function useRemoveTotp() {
  const qc = useQueryClient()
  return useMutation({ mutationFn: E.removeTotp, onSuccess: (r) => setStatus(qc, r.two_factor) })
}

/** Register a passkey: options, the browser prompt, then the name and the answer. */
export function useAddPasskey() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({ name }: { name: string }) => {
      const { options } = await E.passkeyAddOptions()
      return E.addPasskey({ name, response: await startRegistration({ optionsJSON: options }) })
    },
    onSuccess: (r) => setStatus(qc, r.two_factor),
    ...SECRET_MUTATION,
  })
}

export function useRemovePasskey() {
  const qc = useQueryClient()
  return useMutation({ mutationFn: E.removePasskey, onSuccess: (r) => setStatus(qc, r.two_factor) })
}

export function useNewRecoveryCodes() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: E.newRecoveryCodes,
    onSuccess: (r) => setStatus(qc, r.two_factor),
    ...SECRET_MUTATION,
  })
}

// ---- instance admin ----------------------------------------------------------------------------------------

export function useRemoveUserTwoFactor() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: E.removeUserTwoFactor,
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.users() }),
  })
}

export const useTwoFactorPolicy = () =>
  useQuery({ queryKey: qk.twoFactorPolicy(), queryFn: ({ signal }) => E.getTwoFactorPolicy({ signal }) })

export function usePutTwoFactorPolicy() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: TwoFactorPolicyJson) => E.putTwoFactorPolicy(body),
    onSuccess: (policy) => {
      qc.setQueryData(qk.twoFactorPolicy(), policy)
      // the policy changes who has to set up 2FA and who may remove the last method, for this admin too
      void qc.invalidateQueries({ queryKey: qk.me() })
      void qc.invalidateQueries({ queryKey: qk.twoFactor() })
    },
  })
}
