/**
 * Re-authentication before a change of two-factor settings (docs/design/two-factor.md sections 5 and 9): the password and,
 * when 2FA is on, a second factor. It is asked before a change when the session has not re-authenticated in the last
 * 10 minutes, and again after any `reauth_required`; then the change runs by itself (`useReauthGate().run`).
 */
import type { SecondFactorMethod } from '@spoor/shared'
import { useQueryClient } from '@tanstack/react-query'
import { type FormEvent, type ReactNode, useCallback, useState } from 'react'
import { ApiError, isApiError } from '../api/client'
import { twoFactorQueryOptions, useReauth, useTwoFactor } from '../api/hooks.twoFactor'
import type { TwoFactorStatusJson } from '../api/types'
import {
  isFresh,
  isRecoveryCode,
  isTotpCode,
  lockedText,
  METHOD_LABEL,
  TOTP_UNAVAILABLE_TEXT,
  usableMethods,
  WRONG_RECOVERY_CODE_TEXT,
  WRONG_TOTP_TEXT,
} from '../lib/twoFactor'
import { PASSKEY_UNSUPPORTED_TEXT, promptFailure } from '../lib/webauthn'
import { Alert, Button, Dialog, Input, SkeletonRows } from '../ui'
import { RecoveryCodeInput, TotpCodeInput } from './CodeFields'

/** What went wrong, as the field it belongs to and the words, or a quiet note for a closed passkey prompt. */
function reauthProblem(
  e: unknown,
  method: SecondFactorMethod | null,
): { field: 'password' | 'code' | null; text: string; quiet?: boolean } {
  const failure = promptFailure(e)
  if (failure === 'cancelled') {
    return { field: null, text: 'The passkey prompt was closed. Try again when you are ready.', quiet: true }
  }
  if (failure) return { field: null, text: PASSKEY_UNSUPPORTED_TEXT }
  if (isApiError(e, 'invalid_credentials')) return { field: 'password', text: 'The password is wrong.' }
  if (isApiError(e, 'invalid_second_factor')) {
    return {
      field: 'code',
      text:
        method === 'passkey'
          ? 'That passkey did not work.'
          : method === 'totp'
            ? WRONG_TOTP_TEXT
            : WRONG_RECOVERY_CODE_TEXT,
    }
  }
  if (isApiError(e, 'second_factor_locked')) return { field: null, text: lockedText(e) }
  if (isApiError(e, 'totp_unavailable')) return { field: null, text: TOTP_UNAVAILABLE_TEXT }
  if (isApiError(e, 'challenge_expired'))
    return { field: null, text: 'The passkey prompt expired. Try again.' }
  if (isApiError(e, 'passkeys_unavailable')) {
    return { field: null, text: 'Passkeys do not work at this address. Use another method.' }
  }
  return { field: null, text: e instanceof Error ? e.message : 'The confirmation failed.' }
}

export function ReauthDialog({ open, onClose }: { open: boolean; onClose: (confirmed: boolean) => void }) {
  return (
    <Dialog
      open={open}
      onClose={() => onClose(false)}
      title="Confirm it is you"
      description="Changing two-factor authentication needs your password and, if it is on, a second factor."
      size="sm"
    >
      <ReauthForm onClose={onClose} />
    </Dialog>
  )
}

function ReauthForm({ onClose }: { onClose: (confirmed: boolean) => void }) {
  const status = useTwoFactor()
  if (status.isPending) return <SkeletonRows rows={2} />
  if (!status.data) {
    return (
      <Alert tone="danger">
        {status.error instanceof Error ? status.error.message : 'Your two-factor state could not be loaded.'}
      </Alert>
    )
  }
  return <ReauthFields status={status.data} onClose={onClose} />
}

function ReauthFields({
  status,
  onClose,
}: {
  status: TwoFactorStatusJson
  onClose: (confirmed: boolean) => void
}) {
  const reauth = useReauth()
  const methods = status.enabled ? usableMethods(status) : []
  const [method, setMethod] = useState<SecondFactorMethod | null>(methods[0] ?? null)
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const stuck = status.enabled && methods.length === 0

  const codeOk =
    method === 'totp' ? isTotpCode(code) : method === 'recovery_code' ? isRecoveryCode(code) : true
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!password || !codeOk || stuck || reauth.isPending) return
    const second = !method
      ? undefined
      : method === 'passkey'
        ? ({ method } as const)
        : ({ method, code: code.replace(/\s/g, '') } as const)
    reauth.mutate(
      { password, second },
      {
        onSuccess: () => onClose(true),
        onError: (err) => {
          // This code is no use any more, and sent again it counts as one more wrong one. (A login does not count as a
          // re-authentication, so the code just used for it is a usual mistake.) A recovery code may be a typo: it stays.
          if (method === 'totp' && isApiError(err, 'invalid_second_factor')) setCode('')
        },
      },
    )
  }

  const problem = reauth.error ? reauthProblem(reauth.error, method) : null
  const pick = (m: SecondFactorMethod) => {
    reauth.reset()
    setCode('')
    setMethod(m)
  }

  let factor: ReactNode = null
  if (method === 'totp') {
    factor = (
      <TotpCodeInput
        key="totp"
        value={code}
        onChange={setCode}
        required
        error={problem?.field === 'code' ? problem.text : undefined}
      />
    )
  } else if (method === 'recovery_code') {
    factor = (
      <RecoveryCodeInput
        key="recovery"
        value={code}
        onChange={setCode}
        required
        error={problem?.field === 'code' ? problem.text : undefined}
      />
    )
  } else if (method === 'passkey') {
    factor = (
      <p className="text-sm text-muted">
        After you enter the password, your browser asks for your passkey.
        {problem?.field === 'code' && <span className="block text-danger">{problem.text}</span>}
      </p>
    )
  }

  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      {stuck && (
        <Alert tone="warning">
          None of your sign-in methods works here. Ask an instance admin to remove your two-factor
          authentication.
        </Alert>
      )}
      {problem && problem.field === null && (
        <Alert tone={problem.quiet ? 'info' : 'danger'}>{problem.text}</Alert>
      )}
      <Input
        label="Password"
        type="password"
        autoComplete="current-password"
        required
        autoFocus
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        error={problem?.field === 'password' ? problem.text : undefined}
      />
      {factor}
      {methods.length > 1 && method && (
        <p className="flex flex-wrap gap-x-3 text-sm">
          {methods
            .filter((m) => m !== method)
            .map((m) => (
              <button key={m} type="button" className="text-accent underline" onClick={() => pick(m)}>
                Use {METHOD_LABEL[m]} instead
              </button>
            ))}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button onClick={() => onClose(false)}>Cancel</Button>
        <Button
          type="submit"
          variant="primary"
          loading={reauth.isPending}
          disabled={!password || !codeOk || stuck}
        >
          {method === 'passkey' ? 'Confirm with passkey' : 'Confirm'}
        </Button>
      </div>
    </form>
  )
}

/**
 * `run(change)` performs a change of two-factor settings. Without a recent re-authentication it asks first; if the
 * server still answers `reauth_required` it asks and runs the change once more. Resolves to `undefined` when the user
 * cancels the dialog; other errors reach the caller.
 */
export function useReauthGate() {
  const qc = useQueryClient()
  const [prompt, setPrompt] = useState<{ done: (confirmed: boolean) => void } | null>(null)
  const ask = useCallback(() => new Promise<boolean>((done) => setPrompt({ done })), [])

  const run = useCallback(
    async <T,>(change: () => Promise<T>): Promise<T | undefined> => {
      const status = await qc.ensureQueryData(twoFactorQueryOptions())
      if (!isFresh(status.reauth_until) && !(await ask())) return undefined
      try {
        return await change()
      } catch (e) {
        if (!(e instanceof ApiError) || e.code !== 'reauth_required') throw e
        if (!(await ask())) return undefined
        return change()
      }
    },
    [qc, ask],
  )

  const dialog = (
    <ReauthDialog
      open={prompt !== null}
      onClose={(confirmed) => {
        prompt?.done(confirmed)
        setPrompt(null)
      }}
    />
  )
  return { run, dialog }
}
