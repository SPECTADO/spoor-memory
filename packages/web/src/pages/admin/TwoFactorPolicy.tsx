import { policyLowers, TWO_FACTOR_POLICIES, type TwoFactorPolicy } from '@spoor/shared'
import { useState } from 'react'
import { Link } from 'react-router'
import { isApiError } from '../../api/client'
import { usePutTwoFactorPolicy, useTwoFactor, useTwoFactorPolicy } from '../../api/hooks.twoFactor'
import { useReauthGate } from '../../components/ReauthDialog'
import { Alert, Button, ErrorState, SkeletonRows, useToast } from '../../ui'

const OPTIONS: Record<TwoFactorPolicy, { label: string; hint: string }> = {
  off: {
    label: 'Optional',
    hint: 'Everyone decides for themselves whether to turn on two-factor authentication.',
  },
  admins: {
    label: 'Required for instance admins',
    hint: 'Admins without it can reach only its setup after they log in.',
  },
  all: {
    label: 'Required for everyone',
    hint: 'Anyone without it can reach only its setup after they log in.',
  },
}

/** The instance policy (docs/design/two-factor.md sections 7 and 9): off, admins or everyone. */
export function TwoFactorPolicyCard() {
  const policy = useTwoFactorPolicy()
  const own = useTwoFactor()
  const put = usePutTwoFactorPolicy()
  const toast = useToast()
  const gate = useReauthGate()
  const [choice, setChoice] = useState<TwoFactorPolicy | null>(null)

  const current = policy.data?.policy
  const selected = choice ?? current
  // turning it on needs 2FA on the admin's own account (the server refuses otherwise), so offer only "optional" until then
  const ownOn = own.data?.enabled === true

  const saved = () => {
    setChoice(null)
    toast.success('Two-factor policy saved.')
  }

  // Lowering it needs the password and second factor again (two-factor.md section 7); raising it does not.
  const save = async () => {
    if (!selected || !current || selected === current) return
    if (!policyLowers(current, selected)) {
      put.mutate({ policy: selected }, { onSuccess: saved })
      return
    }
    try {
      if (await gate.run(() => put.mutateAsync({ policy: selected }))) saved()
    } catch {
      // put.error shows it
    }
  }

  return (
    <section aria-labelledby="two-factor-policy" className="mb-8 max-w-3xl">
      <h2 id="two-factor-policy" className="text-base font-semibold">
        Two-factor authentication
      </h2>
      <p className="mt-0.5 text-sm text-muted">
        Whether users must protect their login with a second step. The change counts at their next request.
      </p>
      <div className="mt-3">
        {policy.isPending ? (
          <SkeletonRows rows={3} />
        ) : policy.isError ? (
          <ErrorState error={policy.error} onRetry={() => policy.refetch()} />
        ) : (
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault()
              void save()
            }}
          >
            {put.error && (
              <Alert tone="danger">
                {isApiError(put.error, 'two_factor_off')
                  ? 'Turn on two-factor authentication for your own account first.'
                  : put.error.message}
              </Alert>
            )}
            <fieldset className="space-y-2">
              <legend className="sr-only">Two-factor policy</legend>
              {TWO_FACTOR_POLICIES.map((p) => {
                const disabled = p !== 'off' && !ownOn && p !== current
                const id = `two-factor-policy-${p}`
                return (
                  <div key={p} className="flex items-start gap-2">
                    <input
                      id={id}
                      type="radio"
                      name="two-factor-policy"
                      className="mt-0.5 size-4 accent-[var(--c-accent)]"
                      value={p}
                      checked={selected === p}
                      disabled={disabled}
                      aria-describedby={`${id}-hint`}
                      onChange={() => setChoice(p)}
                    />
                    <div>
                      <label htmlFor={id} className="text-sm font-medium">
                        {OPTIONS[p].label}
                      </label>
                      <p id={`${id}-hint`} className="text-xs text-muted">
                        {OPTIONS[p].hint}
                      </p>
                    </div>
                  </div>
                )
              })}
            </fieldset>
            {!ownOn && !own.isPending && (
              <p className="text-sm text-muted">
                To require it you need two-factor authentication on your own account first.{' '}
                <Link to="/account" className="text-accent underline">
                  Set it up on your account page
                </Link>
                .
              </p>
            )}
            <Button
              type="submit"
              variant="primary"
              loading={put.isPending}
              disabled={!selected || selected === current}
            >
              Save policy
            </Button>
          </form>
        )}
      </div>
      {gate.dialog}
    </section>
  )
}
