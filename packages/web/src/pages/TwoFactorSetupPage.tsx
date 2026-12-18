/**
 * `/two-factor`: the setup screen of a user the instance policy covers but who has no 2FA yet (two-factor.md sections 7 and 9).
 * `AuthGuard` sends every other route here while `me.two_factor.setup_required` is true, because the server answers
 * nothing else; the page is therefore outside the app shell, whose queries would be refused. It leaves, to `?next=`,
 * only when a change was shown to the user (the recovery codes saved), never on its own, so a refetch of `me` cannot
 * pull the codes away. For everybody else (no policy, or 2FA is on) the page is harmless: the same settings and a way back.
 */
import { useNavigate, useSearchParams } from 'react-router'
import { useMe } from '../api/hooks'
import { useTwoFactor } from '../api/hooks.twoFactor'
import { CenteredPage } from '../components/CenteredPage'
import { useSignOut } from '../components/session'
import { TwoFactorPanel } from '../components/TwoFactorPanel'
import { safeNext } from '../lib/paths'
import { Alert, Button, ButtonLink } from '../ui'

export function TwoFactorSetupPage() {
  const me = useMe()
  const status = useTwoFactor()
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const { signOut, pending } = useSignOut()
  const next = safeNext(params.get('next'))
  // `setup_required` turns false with the first method, although the policy still applies: `required` says that
  const own = status.data
  const setupRequired = me.data?.two_factor?.setup_required === true || (own?.required && !own.enabled)

  return (
    <CenteredPage title="Set up two-factor authentication" wide>
      <div className="space-y-4">
        {setupRequired ? (
          <Alert tone="warning" title="Your instance requires two-factor authentication">
            Set up one method below to continue. Until then nothing else in Spoor opens for you.
          </Alert>
        ) : (
          !status.isPending && (
            <Alert tone="info">
              {own &&
                (own.required
                  ? 'Two-factor authentication is set up. '
                  : 'Two-factor authentication is not required for you right now. ')}
              <ButtonLink to={next} variant="ghost" size="sm">
                Continue to Spoor
              </ButtonLink>
            </Alert>
          )
        )}
        <TwoFactorPanel
          onChanged={(fresh) => {
            if (fresh && fresh.two_factor?.setup_required !== true) void navigate(next, { replace: true })
          }}
        />
        <div className="border-t border-border pt-4">
          <Button variant="ghost" onClick={signOut} loading={pending}>
            Log out
          </Button>
        </div>
      </div>
    </CenteredPage>
  )
}
