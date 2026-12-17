import { TOTP_SETUP_TTL_S } from '@spoor/shared'
import { type FormEvent, useState } from 'react'
import { isApiError } from '../api/client'
import { useTotpConfirm } from '../api/hooks.twoFactor'
import type { FactorAddedResponse, TotpSetupResponse } from '../api/types'
import { isTotpCode, WRONG_TOTP_TEXT } from '../lib/twoFactor'
import { Alert, Button, CopyField, Dialog } from '../ui'
import { TotpCodeInput } from './CodeFields'
import { QrCode } from './QrCode'

/**
 * Set up (or replace) the authenticator app: the QR code, the secret as text and the first code
 * (docs/design/two-factor.md section 9). `setup` holds the secret in component state only; it is dropped when the dialog
 * closes. Until a code is confirmed, an app that was set up before keeps working.
 */
export function TotpSetupDialog({
  setup,
  replacing,
  run,
  onClose,
  onAdded,
}: {
  setup: TotpSetupResponse | null
  replacing: boolean
  /** `useReauthGate().run`: confirming is a change and may need the password again. */
  run: <T>(change: () => Promise<T>) => Promise<T | undefined>
  onClose: () => void
  onAdded: (r: FactorAddedResponse) => void
}) {
  return (
    <Dialog
      open={setup !== null}
      onClose={onClose}
      title={replacing ? 'Replace the authenticator app' : 'Set up an authenticator app'}
      description={
        replacing
          ? 'Your current app keeps working until you confirm a code from the new one.'
          : 'Scan the code with an authenticator app, then enter the code it shows.'
      }
    >
      {setup && <SetupBody setup={setup} run={run} onClose={onClose} onAdded={onAdded} />}
    </Dialog>
  )
}

function SetupBody({
  setup,
  run,
  onClose,
  onAdded,
}: {
  setup: TotpSetupResponse
  run: <T>(change: () => Promise<T>) => Promise<T | undefined>
  onClose: () => void
  onAdded: (r: FactorAddedResponse) => void
}) {
  const confirm = useTotpConfirm()
  const [code, setCode] = useState('')
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)

  const expired = isApiError(error, 'challenge_expired')
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!isTotpCode(code) || busy) return
    setBusy(true)
    setError(null)
    try {
      const r = await run(async () => {
        const out = await confirm.mutateAsync(code.replace(/\s/g, ''))
        confirm.reset()
        return out
      })
      if (r) onAdded(r)
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  const fieldError = isApiError(error, 'invalid_second_factor') ? WRONG_TOTP_TEXT : undefined
  const banner =
    error && !fieldError
      ? expired
        ? `This setup ran out after ${TOTP_SETUP_TTL_S / 60} minutes. Close this window and start again.`
        : error instanceof Error
          ? error.message
          : 'The code could not be confirmed.'
      : null

  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      <div className="flex justify-center">
        <QrCode
          text={setup.otpauth_uri}
          label="QR code for your authenticator app"
          className="size-48 rounded-md border border-border"
        />
      </div>
      <CopyField
        label="Or type this key into your app"
        value={setup.secret}
        hint="Time-based, 6 digits. Keep it private: whoever has it can make your codes."
      />
      <p className="text-sm">
        <a href={setup.otpauth_uri} className="text-accent underline">
          Open in an authenticator app on this device
        </a>
      </p>
      {banner && <Alert tone="danger">{banner}</Alert>}
      <TotpCodeInput
        label="Code from the app"
        value={code}
        onChange={setCode}
        required
        autoFocus
        error={fieldError}
        disabled={expired}
      />
      <div className="flex justify-end gap-2">
        <Button onClick={onClose}>Cancel</Button>
        <Button type="submit" variant="primary" loading={busy} disabled={!isTotpCode(code) || expired}>
          Confirm
        </Button>
      </div>
    </form>
  )
}
