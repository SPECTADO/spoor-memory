import { formatRecoveryCode, normalizeRecoveryCode } from '@spoor/shared'
import { Check, Copy, Download } from 'lucide-react'
import { useState } from 'react'
import { Alert, Button, Checkbox, Dialog } from '../ui'

/** The codes as they are shown, copied and saved: `XXXX-XXXX-XXXX-XXXX`, whatever form the server used. */
const shown = (codes: string[]) => codes.map((c) => formatRecoveryCode(normalizeRecoveryCode(c)))

/**
 * Recovery codes, shown once (docs/design/two-factor.md section 9). The dialog cannot be closed before the user ticks
 * "I saved them". The codes live in the caller's component state only, never in a cache, the URL or storage.
 */
export function RecoveryCodesDialog({ codes, onClose }: { codes: string[] | null; onClose: () => void }) {
  return (
    <Dialog
      open={codes !== null}
      onClose={onClose}
      dismissible={false}
      title="Save your recovery codes"
      description="Each code signs you in once if you lose your authenticator app or passkey. They are shown only now."
    >
      {codes && <Codes codes={shown(codes)} onClose={onClose} />}
    </Dialog>
  )
}

function Codes({ codes, onClose }: { codes: string[]; onClose: () => void }) {
  const [saved, setSaved] = useState(false)
  const [copied, setCopied] = useState(false)
  const [failed, setFailed] = useState(false)
  const text = codes.join('\n')

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setFailed(false)
      setTimeout(() => setCopied(false), 2_000)
    } catch {
      setFailed(true)
    }
  }
  const download = () => {
    const url = URL.createObjectURL(
      new Blob([`Spoor recovery codes. Each works once.\n\n${text}\n`], { type: 'text/plain' }),
    )
    const a = document.createElement('a')
    a.href = url
    a.download = 'spoor-recovery-codes.txt'
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1_000)
  }

  return (
    <div className="space-y-4">
      <ul
        aria-label="Recovery codes"
        className="grid grid-cols-1 gap-1 rounded-md bg-surface p-3 font-mono text-sm sm:grid-cols-2"
      >
        {codes.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ul>
      <p className="text-sm text-muted">
        Keep them somewhere safe. Anyone who has one can use it to sign in.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          onClick={copy}
          icon={
            copied ? (
              <Check className="size-4" aria-hidden="true" />
            ) : (
              <Copy className="size-4" aria-hidden="true" />
            )
          }
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
        <Button onClick={download} icon={<Download className="size-4" aria-hidden="true" />}>
          Download as text
        </Button>
      </div>
      {failed && (
        <Alert tone="warning">
          Copying was not allowed here. Select the codes and copy them, or download them.
        </Alert>
      )}
      <Checkbox label="I saved these codes" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
      <div className="flex justify-end">
        <Button variant="primary" disabled={!saved} onClick={onClose}>
          Done
        </Button>
      </div>
    </div>
  )
}
