/**
 * The two-factor settings of the signed-in user (docs/design/two-factor.md section 9): the state, the authenticator app,
 * passkeys and recovery codes. Used on the Account page and on the setup screen a policy sends a user to. Every change
 * goes through the re-authentication gate; whatever is shown once (the secret, recovery codes) is kept in state here only.
 */
import { PASSKEY_LIMIT } from '@spoor/shared'
import { Plus } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { isApiError } from '../api/client'
import {
  useNewRecoveryCodes,
  useRefreshMe,
  useRemovePasskey,
  useRemoveTotp,
  useTotpSetup,
  useTwoFactor,
} from '../api/hooks.twoFactor'
import type { MeResponse, PasskeyJson, TotpSetupResponse, TwoFactorStatusJson } from '../api/types'
import { dateTime, fromNow } from '../lib/format'
import { browserSupportsWebAuthn } from '../lib/webauthn'
import { Alert, Badge, Button, ConfirmDialog, ErrorState, SkeletonRows, useToast } from '../ui'
import { AddPasskeyDialog } from './AddPasskeyDialog'
import { useReauthGate } from './ReauthDialog'
import { RecoveryCodesDialog } from './RecoveryCodesDialog'
import { TotpSetupDialog } from './TotpSetupDialog'

type Removal = { kind: 'totp' } | { kind: 'passkey'; passkey: PasskeyJson } | { kind: 'codes' }

/** `onChanged` runs after a change was shown to the user (recovery codes saved), with the fresh `GET /me`. */
export function TwoFactorPanel({ onChanged }: { onChanged?: (me: MeResponse | undefined) => void }) {
  const status = useTwoFactor()
  if (status.isPending) return <SkeletonRows rows={3} label="Loading two-factor settings" />
  if (!status.data) return <ErrorState error={status.error} onRetry={() => status.refetch()} />
  return <Panel status={status.data} onChanged={onChanged} />
}

function SubSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-2 border-t border-border pt-4">
      <h3 className="text-sm font-semibold">{title}</h3>
      {children}
    </div>
  )
}

function Panel({
  status,
  onChanged,
}: {
  status: TwoFactorStatusJson
  onChanged?: (me: MeResponse | undefined) => void
}) {
  const toast = useToast()
  const refreshMe = useRefreshMe()
  const afterChange = async () => onChanged?.(await refreshMe())
  const gate = useReauthGate()
  const setupM = useTotpSetup()
  const removeTotp = useRemoveTotp()
  const removePasskey = useRemovePasskey()
  const newCodes = useNewRecoveryCodes()

  const [setup, setSetup] = useState<TotpSetupResponse | null>(null)
  const [adding, setAdding] = useState(false)
  const [codes, setCodes] = useState<string[] | null>(null)
  const [removal, setRemoval] = useState<Removal | null>(null)

  const factors = (status.totp.state === 'off' ? 0 : 1) + status.passkeys.items.length
  const lastRequired = status.required && factors === 1
  const replacing = status.totp.state !== 'off'
  // what stays after the removal being asked about, and how much of it works here
  const left = {
    totp: removal?.kind === 'totp' ? 'off' : status.totp.state,
    passkeys: status.passkeys.items.filter((p) => removal?.kind !== 'passkey' || p.id !== removal.passkey.id),
  }
  const noneLeftWorks = left.totp !== 'on' && !left.passkeys.some((p) => p.usable)

  // show the new codes first when there are some; the setup screen leaves only after they were saved
  const added = (message: string, newRecoveryCodes: string[] | null) => {
    toast.success(message)
    if (newRecoveryCodes) setCodes(newRecoveryCodes)
    else void afterChange()
  }
  const closeCodes = () => {
    setCodes(null)
    void afterChange()
  }

  const startTotp = async () => {
    try {
      const r = await gate.run(async () => {
        const out = await setupM.mutateAsync()
        setupM.reset()
        return out
      })
      if (r) setSetup(r)
    } catch (e) {
      toast.error(
        isApiError(e, 'secrets_key_missing')
          ? 'Authenticator apps need an encryption key on the server (SPOOR_SECRETS_KEY). Ask an instance admin.'
          : e,
      )
    }
  }

  const confirmRemoval = async () => {
    const what = removal
    setRemoval(null)
    if (!what) return
    try {
      if (what.kind === 'totp') {
        const r = await gate.run(() => removeTotp.mutateAsync())
        if (r) {
          toast.success('Authenticator app removed.')
          void afterChange()
        }
      } else if (what.kind === 'passkey') {
        const r = await gate.run(() => removePasskey.mutateAsync(what.passkey.id))
        if (r) {
          toast.success(`Passkey "${what.passkey.name}" removed.`)
          void afterChange()
        }
      } else {
        const r = await gate.run(async () => {
          const out = await newCodes.mutateAsync()
          newCodes.reset()
          return out
        })
        if (r) setCodes(r.recovery_codes)
      }
    } catch (e) {
      toast.error(
        isApiError(e, 'last_factor')
          ? 'Your instance requires two-factor authentication, so your last method cannot be removed.'
          : e,
      )
    }
  }

  return (
    <div className="space-y-5">
      <div className="space-y-2">
        <p className="flex items-center gap-2 text-sm">
          <Badge tone={status.enabled ? 'success' : 'neutral'}>{status.enabled ? 'On' : 'Off'}</Badge>
          {status.enabled
            ? 'Logging in with your password also needs a second step.'
            : 'Logging in needs only your password.'}
        </p>
        <p className="text-sm text-muted">
          Changing any of this asks for your password again and signs out your other sessions.
        </p>
        {status.required && !status.enabled && (
          <Alert tone="warning" title="Your instance requires two-factor authentication">
            Set up an authenticator app or a passkey below. Until then you can reach nothing else.
          </Alert>
        )}
      </div>

      <SubSection title="Authenticator app">
        <p className="text-sm text-muted">
          An app such as your phone's authenticator makes a 6-digit code every 30 seconds.
        </p>
        {status.totp.state === 'unreadable' && (
          <Alert tone="warning" title="Your authenticator app cannot be read">
            The server does not have the key that protects its secret, so it does not work here.{' '}
            {status.totp.available
              ? 'Replace it with a new setup.'
              : `Ask an instance admin to restore the key${status.passkeys.available ? ', or add a passkey' : ''}.`}
            {status.passkeys.items.length > 0 &&
              ' You can also remove it: your passkeys and recovery codes stay.'}
          </Alert>
        )}
        {status.totp.state !== 'off' && (
          <p className="text-sm">Set up {dateTime(status.totp.confirmed_at)}.</p>
        )}
        {!status.totp.available ? (
          <p className="text-sm text-muted">
            Authenticator apps are not available: the server has no encryption key for their secrets
            (SPOOR_SECRETS_KEY). Ask an instance admin to set one. Passkeys work without it.
          </p>
        ) : (
          <Button variant={replacing ? 'secondary' : 'primary'} onClick={startTotp}>
            {replacing ? 'Replace the app' : 'Set up an authenticator app'}
          </Button>
        )}
        {status.totp.state !== 'off' &&
          (lastRequired ? (
            <p className="text-sm text-muted">
              It cannot be removed: your instance requires two-factor authentication and this is your only
              method. Add a passkey first.
            </p>
          ) : (
            <Button variant="ghost" onClick={() => setRemoval({ kind: 'totp' })}>
              Remove the app
            </Button>
          ))}
      </SubSection>

      <SubSection title="Passkeys">
        <p className="text-sm text-muted">
          A passkey signs you in with your fingerprint, face or device PIN, with or without a password. It
          cannot be tricked by a fake login page.
        </p>
        {!status.passkeys.available && (
          <p className="text-sm text-muted">
            Passkeys do not work at this address. They need https with a domain name, or localhost. An
            instance admin can fix the public address of this instance.
          </p>
        )}
        {status.passkeys.available && !browserSupportsWebAuthn() && (
          <p className="text-sm text-muted">This browser does not support passkeys.</p>
        )}
        {status.passkeys.items.length > 0 && (
          <ul className="divide-y divide-border rounded-md border border-border" aria-label="Your passkeys">
            {status.passkeys.items.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
                    <span className="break-all">{p.name}</span>
                    {p.backed_up && <Badge>synced</Badge>}
                    {!p.usable && <Badge tone="warning">registered for another address</Badge>}
                  </p>
                  <p className="text-xs text-muted">
                    Added {dateTime(p.created_at)} ·{' '}
                    {p.last_used_at ? `last used ${fromNow(p.last_used_at)}` : 'never used'}
                  </p>
                  {!p.usable && (
                    <p className="text-xs text-muted">
                      It was made for an earlier address of this instance, so your browser does not offer it.
                    </p>
                  )}
                </div>
                {lastRequired ? (
                  <span className="text-xs text-muted">Your only method, required by your instance</span>
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`Remove passkey ${p.name}`}
                    onClick={() => setRemoval({ kind: 'passkey', passkey: p })}
                  >
                    Remove
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
        {status.passkeys.available && browserSupportsWebAuthn() && (
          <Button
            variant={status.passkeys.items.length === 0 && !status.enabled ? 'primary' : 'secondary'}
            icon={<Plus className="size-4" aria-hidden="true" />}
            disabled={status.passkeys.items.length >= PASSKEY_LIMIT}
            onClick={() => setAdding(true)}
          >
            Add a passkey
          </Button>
        )}
      </SubSection>

      {status.enabled && (
        <SubSection title="Recovery codes">
          <p className="text-sm">
            {status.recovery_codes.left} of {status.recovery_codes.total} left.
          </p>
          {status.recovery_codes.left <= 2 && (
            <Alert tone="warning">
              {status.recovery_codes.left === 0
                ? 'You have no recovery codes left. Make new ones so you can still sign in if you lose a device.'
                : 'You are running low on recovery codes. Make new ones.'}
            </Alert>
          )}
          <p className="text-sm text-muted">
            Each code signs you in once if you lose your authenticator app or passkey.
          </p>
          <Button onClick={() => setRemoval({ kind: 'codes' })}>New recovery codes</Button>
        </SubSection>
      )}

      <TotpSetupDialog
        setup={setup}
        replacing={replacing}
        run={gate.run}
        onClose={() => setSetup(null)}
        onAdded={(r) => {
          setSetup(null)
          added(replacing ? 'Authenticator app replaced.' : 'Authenticator app turned on.', r.recovery_codes)
        }}
      />
      <AddPasskeyDialog
        open={adding}
        run={gate.run}
        onClose={() => setAdding(false)}
        onAdded={(r) => {
          setAdding(false)
          added(`Passkey "${r.passkey.name}" added.`, r.recovery_codes)
        }}
      />
      <RecoveryCodesDialog codes={codes} onClose={closeCodes} />
      <ConfirmDialog
        open={removal !== null}
        onClose={() => setRemoval(null)}
        onConfirm={confirmRemoval}
        title={
          removal?.kind === 'totp'
            ? 'Remove the authenticator app?'
            : removal?.kind === 'passkey'
              ? 'Remove this passkey?'
              : 'Make new recovery codes?'
        }
        confirmLabel={removal?.kind === 'codes' ? 'Make new codes' : 'Remove'}
        danger={removal?.kind !== 'codes'}
      >
        {removal?.kind === 'codes' ? (
          <p>Your current recovery codes stop working. The new ones are shown once.</p>
        ) : (
          <>
            {removal?.kind === 'passkey' && (
              <p>
                <strong>{removal.passkey.name}</strong> can no longer be used to sign in.
              </p>
            )}
            {removal?.kind === 'totp' && <p>You will no longer be asked for a code from the app.</p>}
            {factors === 1 ? (
              <p className="mt-2">
                This is your last method. Removing it turns two-factor authentication off and deletes your
                recovery codes.
              </p>
            ) : (
              noneLeftWorks && (
                <p className="mt-2">
                  Two-factor authentication stays on, but nothing that would be left works here:{' '}
                  {status.recovery_codes.left > 0
                    ? 'you could log in only with a recovery code.'
                    : 'you could not log in any more.'}{' '}
                  Add another method first.
                </p>
              )
            )}
          </>
        )}
      </ConfirmDialog>
      {gate.dialog}
    </div>
  )
}
