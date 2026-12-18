import {
  AUTH_CHALLENGE_ATTEMPTS,
  AUTH_CHALLENGE_TTL_S,
  isMfaRequired,
  type SecondFactorMethod,
} from '@spoor/shared'
import { KeyRound } from 'lucide-react'
import { type FormEvent, useRef, useState } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router'
import { isApiError } from '../api/client'
import { useInstance, useLogin } from '../api/hooks'
import { useLoginPasskey, useLoginRecovery, useLoginTotp, usePasskeySignIn } from '../api/hooks.twoFactor'
import { CenteredPage } from '../components/CenteredPage'
import { RecoveryCodeInput, TotpCodeInput } from '../components/CodeFields'
import { plural } from '../lib/format'
import { safeNext } from '../lib/paths'
import {
  isRecoveryCode,
  isTotpCode,
  lockedText,
  METHOD_LABEL,
  METHOD_ORDER,
  TOTP_UNAVAILABLE_TEXT,
  WRONG_RECOVERY_CODE_TEXT,
  WRONG_TOTP_TEXT,
} from '../lib/twoFactor'
import { browserSupportsWebAuthn, PASSKEY_UNSUPPORTED_TEXT, promptFailure } from '../lib/webauthn'
import { Alert, Button, Input, useToast } from '../ui'

/** Set on the way here, for the one thing the login page has to say: a password was just set (invite page). */
export interface LoginLocationState {
  notice?: 'password_set'
}

const EXPIRED_TEXT =
  'Your sign-in took too long, had too many wrong tries or was already used. Enter your password to start again.'
const TOO_MANY_TRIES_TEXT = 'Too many wrong tries. Enter your password to start again.'

/** `/login?next=` (web-ui.md §2). `next` is honoured only for in-app paths. The second step of 2FA is the same page. */
export function LoginPage() {
  const location = useLocation()
  const [params] = useSearchParams()
  const next = safeNext(params.get('next'))
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  // after the password: what the user can use as the second step; null while still at the password
  const [methods, setMethods] = useState<SecondFactorMethod[] | null>(null)
  const [note, setNote] = useState<string | null>(
    (location.state as LoginLocationState | null)?.notice === 'password_set'
      ? 'Password set. Log in to continue.'
      : null,
  )

  if (methods) {
    return (
      <CenteredPage title="Two-factor authentication">
        <SecondStep
          methods={methods}
          next={next}
          onRestart={(message) => {
            setMethods(null)
            setPassword('')
            setNote(message ?? null)
          }}
        />
      </CenteredPage>
    )
  }
  return (
    <CenteredPage title="Log in">
      <PasswordStep
        {...{ email, password, setEmail, setPassword, note, next }}
        onSecondStep={(m) => {
          setNote(null)
          setMethods(m)
        }}
      />
    </CenteredPage>
  )
}

function PasswordStep({
  email,
  password,
  setEmail,
  setPassword,
  note,
  next,
  onSecondStep,
}: {
  email: string
  password: string
  setEmail: (v: string) => void
  setPassword: (v: string) => void
  note: string | null
  next: string
  onSecondStep: (methods: SecondFactorMethod[]) => void
}) {
  const navigate = useNavigate()
  const instance = useInstance()
  const login = useLogin()
  const passkey = usePasskeySignIn()
  const [passkeyNote, setPasskeyNote] = useState<string | null>(null)
  const showPasskey = instance.data?.passkeys === true && browserSupportsWebAuthn()

  const submit = (e: FormEvent) => {
    e.preventDefault()
    setPasskeyNote(null)
    passkey.reset()
    login.mutate(
      { email, password },
      {
        onSuccess: (r) => {
          if (isMfaRequired(r)) onSecondStep(r.methods)
          else void navigate(next, { replace: true })
        },
      },
    )
  }

  const signInWithPasskey = () => {
    login.reset()
    setPasskeyNote(null)
    passkey.mutate(undefined, {
      onSuccess: () => navigate(next, { replace: true }),
      onError: (e) => {
        // a closed prompt is the user's choice: say so quietly and leave the form as it is
        if (promptFailure(e) === 'cancelled')
          setPasskeyNote('The passkey prompt was closed. Try again, or use your password.')
      },
    })
  }

  const err = login.error
  const message = !err
    ? null
    : isApiError(err, 'invalid_credentials')
      ? 'Wrong email or password.'
      : isApiError(err, 'busy')
        ? 'The server is busy. Try again in a moment.'
        : err.message
  const passkeyErr = passkey.error && promptFailure(passkey.error) !== 'cancelled' ? passkey.error : null
  const passkeyMessage = !passkeyErr
    ? null
    : isApiError(passkeyErr, 'invalid_passkey')
      ? 'That passkey was not recognised. Try again, or log in with your password.'
      : isApiError(passkeyErr, 'passkeys_unavailable')
        ? 'Passkeys do not work at this address. Log in with your password.'
        : promptFailure(passkeyErr)
          ? PASSKEY_UNSUPPORTED_TEXT
          : passkeyErr.message

  return (
    <div className="space-y-4">
      {note && <Alert tone="info">{note}</Alert>}
      <form onSubmit={submit} className="space-y-4" noValidate>
        {message && <Alert tone="danger">{message}</Alert>}
        <Input
          label="Email"
          type="email"
          name="email"
          autoComplete="username"
          required
          autoFocus={!email}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <Input
          label="Password"
          type="password"
          name="password"
          autoComplete="current-password"
          required
          autoFocus={!!email}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <Button
          type="submit"
          variant="primary"
          className="w-full"
          loading={login.isPending}
          disabled={!email || !password}
        >
          Log in
        </Button>
      </form>
      {showPasskey && (
        <div className="space-y-3 border-t border-border pt-4">
          {passkeyMessage && <Alert tone="danger">{passkeyMessage}</Alert>}
          {passkeyNote && <Alert tone="info">{passkeyNote}</Alert>}
          <Button
            className="w-full"
            icon={<KeyRound className="size-4" aria-hidden="true" />}
            loading={passkey.isPending}
            onClick={signInWithPasskey}
          >
            Sign in with a passkey
          </Button>
        </div>
      )}
      <p className="text-xs text-muted">
        No account? Accounts are created from invite links. Forgot your password? Ask an instance admin for a
        reset link.
      </p>
    </div>
  )
}

/** What the user reads for a failed second step, or a quiet note for a closed passkey prompt. */
function secondStepProblem(e: unknown, method: SecondFactorMethod): { text: string; quiet?: boolean } {
  const failure = promptFailure(e)
  if (failure === 'cancelled') {
    return { text: 'The passkey prompt was closed. Try again, or use another method.', quiet: true }
  }
  if (failure) return { text: PASSKEY_UNSUPPORTED_TEXT }
  if (isApiError(e, 'invalid_second_factor')) {
    return {
      text:
        method === 'passkey'
          ? 'That passkey did not work. Try again, or use another method.'
          : method === 'totp'
            ? WRONG_TOTP_TEXT
            : WRONG_RECOVERY_CODE_TEXT,
    }
  }
  if (isApiError(e, 'second_factor_locked')) return { text: lockedText(e) }
  if (isApiError(e, 'totp_unavailable')) return { text: TOTP_UNAVAILABLE_TEXT }
  if (isApiError(e, 'passkeys_unavailable')) {
    return { text: 'Passkeys do not work at this address. Use another method.' }
  }
  return { text: e instanceof Error ? e.message : 'The sign-in failed.' }
}

function SecondStep({
  methods,
  next,
  onRestart,
}: {
  methods: SecondFactorMethod[]
  next: string
  onRestart: (message?: string) => void
}) {
  const navigate = useNavigate()
  const toast = useToast()
  const totp = useLoginTotp()
  const recovery = useLoginRecovery()
  const passkey = useLoginPasskey()
  // a TOTP that answered `totp_unavailable` is not offered again in this step
  const [unavailable, setUnavailable] = useState<SecondFactorMethod[]>([])
  const offered = METHOD_ORDER.filter((m) => methods.includes(m) && !unavailable.includes(m))
  const [method, setMethod] = useState<SecondFactorMethod | null>(offered[0] ?? null)
  const [code, setCode] = useState('')
  const [problem, setProblem] = useState<{ text: string; quiet?: boolean } | null>(null)
  // the server counts exactly the answers `invalid_second_factor`, and the last one ends this login
  const wrongTries = useRef(0)

  const pick = (m: SecondFactorMethod) => {
    setMethod(m)
    setCode('')
    setProblem(null)
  }
  const done = () => {
    void navigate(next, { replace: true })
  }
  const failed = (m: SecondFactorMethod) => (e: unknown) => {
    if (isApiError(e, 'challenge_expired')) return onRestart(EXPIRED_TEXT)
    if (isApiError(e, 'invalid_second_factor') && ++wrongTries.current >= AUTH_CHALLENGE_ATTEMPTS) {
      return onRestart(TOO_MANY_TRIES_TEXT)
    }
    if (isApiError(e, 'totp_unavailable')) {
      const rest = offered.filter((x) => x !== m)
      setUnavailable((u) => [...u, m])
      setMethod(rest[0] ?? null)
      setCode('')
    }
    setProblem(secondStepProblem(e, m))
  }

  const submitCode = (e: FormEvent) => {
    e.preventDefault()
    setProblem(null)
    if (method === 'totp' && isTotpCode(code)) {
      totp.mutate(code.replace(/\s/g, ''), { onSuccess: done, onError: failed('totp') })
    } else if (method === 'recovery_code' && isRecoveryCode(code)) {
      recovery.mutate(code, {
        onSuccess: (r) => {
          toast.success(
            r.recovery_codes_left === 0
              ? 'Recovery code used. That was your last one: make new ones on the Account page.'
              : `Recovery code used. ${plural(r.recovery_codes_left, 'code')} left.`,
          )
          done()
        },
        onError: failed('recovery_code'),
      })
    }
  }
  const askPasskey = () => {
    setProblem(null)
    passkey.mutate(undefined, { onSuccess: done, onError: failed('passkey') })
  }

  const others = offered.filter((m) => m !== method)
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted">
        Your password was right. One more step to finish logging in.{' '}
        <span className="block">You have {AUTH_CHALLENGE_TTL_S / 60} minutes.</span>
      </p>
      {problem && <Alert tone={problem.quiet ? 'info' : 'danger'}>{problem.text}</Alert>}
      {method === null && (
        <Alert tone="warning">
          None of your sign-in methods works here. Ask an instance admin to remove your two-factor
          authentication.
        </Alert>
      )}
      {method === 'passkey' && (
        <div className="space-y-3">
          <p className="text-sm">Use the passkey on this device or a security key.</p>
          <Button
            key="passkey"
            variant="primary"
            className="w-full"
            icon={<KeyRound className="size-4" aria-hidden="true" />}
            loading={passkey.isPending}
            onClick={askPasskey}
            autoFocus
          >
            Use a passkey
          </Button>
        </div>
      )}
      {method === 'totp' && (
        <form key="totp" onSubmit={submitCode} className="space-y-4" noValidate>
          <TotpCodeInput value={code} onChange={setCode} required autoFocus />
          <Button
            type="submit"
            variant="primary"
            className="w-full"
            loading={totp.isPending}
            disabled={!isTotpCode(code)}
          >
            Log in
          </Button>
        </form>
      )}
      {method === 'recovery_code' && (
        <form key="recovery" onSubmit={submitCode} className="space-y-4" noValidate>
          <RecoveryCodeInput value={code} onChange={setCode} required autoFocus />
          <Button
            type="submit"
            variant="primary"
            className="w-full"
            loading={recovery.isPending}
            disabled={!isRecoveryCode(code)}
          >
            Log in
          </Button>
        </form>
      )}
      {others.length > 0 && (
        <p className="flex flex-wrap gap-x-3 gap-y-1 text-sm">
          {others.map((m) => (
            <button key={m} type="button" className="text-accent underline" onClick={() => pick(m)}>
              Use {METHOD_LABEL[m]} instead
            </button>
          ))}
        </p>
      )}
      <Button variant="ghost" onClick={() => onRestart()} autoFocus={method === null}>
        Start again
      </Button>
    </div>
  )
}
