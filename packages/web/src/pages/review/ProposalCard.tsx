/**
 * One proposal from a linked project (0.11, web-ui.md §7): who filed it, the payload as it would be saved, the
 * relations it would create (read in this project), and Accept / Reject for editors. A near-copy found at accept time
 * is shown with the item it matches and an "Accept anyway" button (the proposal stays pending until then).
 * Used by the queue's "Proposals from linked projects" tab and by the page behind the link the agent hands out.
 */
import type { ProposalJson, ProposalStatus } from '@spoor/shared'
import { useState } from 'react'
import { Link } from 'react-router'
import { ApiError } from '../../api/client'
import { useDecideProposal } from '../../api/hooks'
import { dateTime, fromNow } from '../../lib/format'
import { itemPath } from '../../lib/paths'
import { Alert, Badge, type BadgeTone, Button, ConfirmDialog, useToast } from '../../ui'

const TONE: Record<ProposalStatus, BadgeTone> = {
  pending: 'warning',
  accepted: 'success',
  rejected: 'neutral',
  expired: 'neutral',
}

const STATUS_TEXT: Record<ProposalStatus, string> = {
  pending: 'Waiting for a human here',
  accepted: 'Accepted',
  rejected: 'Rejected',
  expired: 'Expired (not decided, or the link ended)',
}

export function ProposalCard({
  slug,
  proposal: p,
  canDecide,
  onDecided,
}: {
  slug: string
  proposal: ProposalJson
  canDecide: boolean
  onDecided?: () => void
}) {
  const decide = useDecideProposal(slug)
  const toast = useToast()
  const [duplicate, setDuplicate] = useState<{ handle: string; title: string; match: string } | null>(null)
  const [rejecting, setRejecting] = useState(false)
  const kind = p.op === 'decide' ? 'decision' : (p.payload.type ?? 'memory')
  const pending = p.status === 'pending'

  const accept = (allow_duplicate: boolean) =>
    decide.mutate(
      { n: p.number, how: 'accept', allow_duplicate },
      {
        onSuccess: (r) => {
          setDuplicate(null)
          toast.success(r.item ? `Accepted as ${r.item.handle}` : 'Accepted')
          onDecided?.()
        },
        onError: (e) => {
          const d = e instanceof ApiError && e.code === 'proposal_duplicate' ? e.details : undefined
          if (d) setDuplicate({ handle: String(d.handle), title: String(d.title), match: String(d.match) })
          else toast.error(e)
        },
      },
    )

  return (
    <article
      aria-label={`Proposal P${p.number}`}
      className="mb-4 rounded-md border border-border bg-surface p-4"
    >
      <header className="flex flex-wrap items-center gap-2">
        <h2 className="min-w-0 break-words text-base font-semibold">{p.payload.title}</h2>
        <Badge>{kind}</Badge>
        <Badge tone={TONE[p.status]}>{p.status}</Badge>
      </header>
      <p className="mt-1 text-sm text-muted">
        <span className="font-mono">P{p.number}</span> from <strong>{p.consumer}</strong>, token{' '}
        <span className="font-mono">{p.token_name}</span>
        {' · '}
        <span title={dateTime(p.created_at)}>{fromNow(p.created_at)}</span>
        {pending && (
          <>
            {' '}
            {' · '}expires {fromNow(p.expires_at)}
          </>
        )}
      </p>
      <p className="mt-1 text-xs text-muted">{STATUS_TEXT[p.status]}</p>

      {p.payload.body ? (
        <pre className="mt-3 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-surface-2 p-3 text-sm">
          {p.payload.body}
        </pre>
      ) : null}
      <dl className="mt-3 grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 text-sm">
        {p.payload.confidence && (
          <>
            <dt className="text-muted">Confidence</dt>
            <dd>{p.payload.confidence}</dd>
          </>
        )}
        {p.payload.tags && p.payload.tags.length > 0 && (
          <>
            <dt className="text-muted">Tags</dt>
            <dd>{p.payload.tags.join(', ')}</dd>
          </>
        )}
        {p.payload.anchors && p.payload.anchors.length > 0 && (
          <>
            <dt className="text-muted">Anchors</dt>
            <dd className="font-mono text-xs">{p.payload.anchors.join(', ')}</dd>
          </>
        )}
        {p.relations.length > 0 && (
          <>
            <dt className="text-muted">Relations</dt>
            <dd>
              <ul>
                {p.relations.map((r) => (
                  <li key={`${r.kind}:${r.to}`}>
                    {r.kind}{' '}
                    {r.handle ? (
                      <Link to={itemPath(slug, r.handle)} className="font-mono text-accent underline">
                        {r.handle}
                      </Link>
                    ) : (
                      <span className="text-muted">(item no longer exists, dropped on accept)</span>
                    )}
                    {r.title ? ` ${r.title}` : ''}
                  </li>
                ))}
              </ul>
            </dd>
          </>
        )}
        {p.item && (
          <>
            <dt className="text-muted">Item</dt>
            <dd>
              <Link to={itemPath(slug, p.item)} className="font-mono text-accent underline">
                {p.item}
              </Link>
            </dd>
          </>
        )}
        {p.decided_at && (
          <>
            <dt className="text-muted">Decided</dt>
            <dd>
              {p.decided_by ? `by ${p.decided_by}, ` : ''}
              <span title={dateTime(p.decided_at)}>{fromNow(p.decided_at)}</span>
            </dd>
          </>
        )}
      </dl>

      {duplicate && (
        <Alert tone="warning" title="This looks like an item you already have" className="mt-3">
          <p>
            <Link to={itemPath(slug, duplicate.handle)} className="font-mono text-accent underline">
              {duplicate.handle}
            </Link>{' '}
            {duplicate.title} ({duplicate.match === 'same_text' ? 'same text' : 'near-copy'}). Reject the
            proposal, or accept it anyway to keep both.
          </p>
          <div className="mt-2">
            <Button onClick={() => accept(true)} loading={decide.isPending}>
              Accept anyway
            </Button>
          </div>
        </Alert>
      )}

      {pending && canDecide && (
        <div className="mt-4 flex flex-wrap gap-2">
          <Button variant="primary" onClick={() => accept(false)} loading={decide.isPending && !duplicate}>
            Accept
          </Button>
          <Button onClick={() => setRejecting(true)} disabled={decide.isPending}>
            Reject
          </Button>
        </div>
      )}
      {pending && !canDecide && (
        <p className="mt-3 text-xs text-muted">An editor of this project decides on proposals.</p>
      )}
      <ConfirmDialog
        open={rejecting}
        onClose={() => setRejecting(false)}
        title={`Reject P${p.number}?`}
        confirmLabel="Reject"
        danger
        pending={decide.isPending}
        onConfirm={() =>
          decide.mutate(
            { n: p.number, how: 'reject' },
            {
              onSuccess: () => {
                setRejecting(false)
                toast.success(`Rejected P${p.number}`)
                onDecided?.()
              },
              onError: (e) => toast.error(e),
            },
          )
        }
      >
        Nothing is saved in this project. The agent is not told; the proposal stays in the history.
      </ConfirmDialog>
    </article>
  )
}
