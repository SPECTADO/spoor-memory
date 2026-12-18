/**
 * The browser half of passkeys (docs/design/two-factor.md section 9): a thin layer over @simplewebauthn/browser that
 * sorts what can go wrong. A prompt that was closed or timed out is not an error the user needs to read about; a
 * passkey that is already registered, and a browser or device that cannot do it, each get their own plain words.
 */
import { browserSupportsWebAuthn } from '@simplewebauthn/browser'
import { ApiError } from '../api/client'

export { browserSupportsWebAuthn }

export type PasskeyPromptFailure = 'cancelled' | 'already_registered' | 'unsupported'

/**
 * Sort an error thrown while the browser prompt ran. `null` when it is not a prompt failure at all (an `ApiError`, which
 * the caller reads by its code). The library keeps the DOMException name of the cause in `name`.
 */
export function promptFailure(e: unknown): PasskeyPromptFailure | null {
  if (e instanceof ApiError || !(e instanceof Error)) return null
  // the user closed the prompt, did not answer in time, or another prompt replaced this one
  if (e.name === 'NotAllowedError' || e.name === 'AbortError') return 'cancelled'
  if (e.name === 'InvalidStateError') return 'already_registered'
  return 'unsupported'
}

/** What to tell the user about a browser prompt that failed for a reason other than being closed. */
export const PASSKEY_UNSUPPORTED_TEXT =
  'This browser or device could not use a passkey. Use another sign-in method.'
