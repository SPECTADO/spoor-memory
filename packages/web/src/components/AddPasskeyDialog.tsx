import { nameSchema, PASSKEY_LIMIT } from '@spoor/shared'
import { type FormEvent, useState } from 'react'
import { isApiError } from '../api/client'
import { useAddPasskey } from '../api/hooks.twoFactor'
import type { PasskeyAddedResponse } from '../api/types'
import { PASSKEY_UNSUPPORTED_TEXT, promptFailure } from '../lib/webauthn'
import { Alert, Button, Dialog, Input } from '../ui'

/** What the user reads when adding a passkey failed. A closed prompt is a quiet note, not an error. */
function addProblem(e: unknown): { text: string; quiet?: boolean } {
  const failure = promptFailure(e)
  if (failure === 'cancelled') return { text: 'The prompt was closed, so no passkey was added.', quiet: true }
  if (failure === 'already_registered') {
    return {
      text: 'This device or security key already has a passkey for Spoor. Use another one, or remove the old passkey first.',
    }
  }
  if (failure) return { text: PASSKEY_UNSUPPORTED_TEXT }
  if (isApiError(e, 'already_exists')) return { text: 'This passkey is already registered.' }
  if (isApiError(e, 'passkey_limit')) {
    return { text: `You have the most passkeys allowed (${PASSKEY_LIMIT}). Remove one first.` }
  }
  if (isApiError(e, 'passkeys_unavailable')) {
    return { text: 'Passkeys do not work at this address. See the note above the list.' }
  }
  if (isApiError(e, 'challenge_expired')) return { text: 'The prompt took too long. Try again.' }
  if (isApiError(e, 'invalid_input')) {
    return { text: 'The server did not accept the answer of your device. Try again, or use another device.' }
  }
  return { text: e instanceof Error ? e.message : 'The passkey could not be added.' }
}

/** Name it, then the browser asks for the biometrics or PIN of the device (docs/design/two-factor.md section 9). */
export function AddPasskeyDialog({
  open,
  run,
  onClose,
  onAdded,
}: {
  open: boolean
  /** `useReauthGate().run`: adding is a change and may need the password again. */
  run: <T>(change: () => Promise<T>) => Promise<T | undefined>
  onClose: () => void
  onAdded: (r: PasskeyAddedResponse) => void
}) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Add a passkey"
      description="A passkey lives on this device, in a password manager or on a security key, and is unlocked with your fingerprint, face or PIN."
      size="sm"
    >
      <AddBody run={run} onClose={onClose} onAdded={onAdded} />
    </Dialog>
  )
}

function AddBody({
  run,
  onClose,
  onAdded,
}: {
  run: <T>(change: () => Promise<T>) => Promise<T | undefined>
  onClose: () => void
  onAdded: (r: PasskeyAddedResponse) => void
}) {
  const add = useAddPasskey()
  const [name, setName] = useState('')
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)
  const parsed = nameSchema.safeParse(name)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!parsed.success || busy) return
    setBusy(true)
    setError(null)
    try {
      const r = await run(async () => {
        const out = await add.mutateAsync({ name: parsed.data })
        add.reset()
        return out
      })
      if (r) onAdded(r)
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  const problem = error ? addProblem(error) : null
  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      {problem && <Alert tone={problem.quiet ? 'info' : 'danger'}>{problem.text}</Alert>}
      <Input
        label="Name"
        hint="So you can tell your passkeys apart, for example the device."
        placeholder="Work laptop"
        autoComplete="off"
        maxLength={100}
        required
        autoFocus
        value={name}
        onChange={(e) => setName(e.target.value)}
      />
      <div className="flex justify-end gap-2">
        <Button onClick={onClose}>Cancel</Button>
        <Button type="submit" variant="primary" loading={busy} disabled={!parsed.success}>
          Continue
        </Button>
      </div>
    </form>
  )
}
