/**
 * The review queue's "Suggested links (other projects)" tab (0.11, web-ui.md §7, project-links.md section 10): pairs
 * of items in two linked projects that the link scan found by embedding similarity. Both items with their prefixed
 * handles and titles, the cosine, the AI judge's verdict as a labelled machine suggestion (when the judge ran), Link
 * (with an edge kind, pre-selected from the judge) and Dismiss. Nothing is linked until an editor of the
 * source project (the consumer, where the edge starts) presses Link; agents never see this list.
 */
import {
  LINK_SUGGESTION_KINDS,
  type LinkSuggestionJson,
  type LinkSuggestionKind,
  parseLinkedHandle,
} from '@spoor/shared'
import { useState } from 'react'
import { Link } from 'react-router'
import { useDecideLinkSuggestion, useLinkSuggestions } from '../../api/hooks'
import { useCan } from '../../components/RequireRole'
import { dateTime, fromNow } from '../../lib/format'
import { itemPath } from '../../lib/paths'
import {
  Button,
  EmptyState,
  ErrorState,
  Select,
  SkeletonRows,
  Table,
  TBody,
  Td,
  THead,
  Th,
  Tr,
  useToast,
} from '../../ui'

const KIND_LABEL: Record<LinkSuggestionKind, string> = {
  refines: 'refines',
  supports: 'supports',
  depends_on: 'depends on',
}

/** The item's own handle in its own project (`billing:m42` gives `m42`), for the link to its page. */
const ownHandle = (handle: string) => parseLinkedHandle(handle)?.handle ?? handle

function ItemCell({ item }: { item: LinkSuggestionJson['src'] }) {
  return (
    <div className="min-w-40 break-words">
      <Link to={itemPath(item.project, ownHandle(item.handle))} className="font-mono text-accent underline">
        {item.handle}
      </Link>
      <div className="text-sm">{item.title}</div>
    </div>
  )
}

function Row({ slug, s, canDismiss }: { slug: string; s: LinkSuggestionJson; canDismiss: boolean }) {
  const decide = useDecideLinkSuggestion(slug)
  const toast = useToast()
  // the judge's proposed kind is only the starting value: the human still chooses
  const [kind, setKind] = useState<LinkSuggestionKind>(s.judge?.kind ?? 'refines')
  const busy = decide.isPending
  return (
    <Tr>
      <Td>
        <ItemCell item={s.src} />
        <div className="text-xs text-muted">in {s.src_project}</div>
      </Td>
      <Td>
        <ItemCell item={s.dst} />
        <div className="text-xs text-muted">in {s.dst_project}</div>
      </Td>
      <Td className="whitespace-nowrap font-mono" title={dateTime(s.created_at)}>
        {s.cos.toFixed(2)}
        <div className="font-sans text-xs text-muted">{fromNow(s.created_at)}</div>
        {s.judge && (
          // plain text only: the reason is machine output from item text, rendered escaped and labelled as such
          <div className="mt-1 max-w-72 whitespace-normal break-words font-sans text-xs text-muted">
            <span className="font-medium">Machine suggestion:</span>{' '}
            {s.judge.verdict === 'related'
              ? `related${s.judge.kind ? `, ${KIND_LABEL[s.judge.kind]}` : ''}`
              : 'judged unrelated'}
            {s.judge.reason ? `: ${s.judge.reason}` : null}
          </div>
        )}
      </Td>
      <Td>
        <div className="flex flex-wrap items-center gap-2">
          {s.can_accept ? (
            <>
              <Select
                label={`Kind of link for ${s.src.handle} and ${s.dst.handle}`}
                hideLabel
                value={kind}
                onChange={(e) => setKind(e.target.value as LinkSuggestionKind)}
                options={LINK_SUGGESTION_KINDS.map((k) => ({ value: k, label: KIND_LABEL[k] }))}
              />
              <Button
                size="sm"
                variant="primary"
                loading={busy}
                onClick={() =>
                  decide.mutate(
                    { id: s.id, how: 'accept', kind },
                    {
                      onSuccess: () => toast.success(`${s.src.handle} ${KIND_LABEL[kind]} ${s.dst.handle}`),
                      onError: (e) => toast.error(e),
                    },
                  )
                }
              >
                Link
                <span className="sr-only">
                  {' '}
                  {s.src.handle} to {s.dst.handle}
                </span>
              </Button>
            </>
          ) : (
            <span className="text-xs text-muted">An editor of {s.src_project} can link these.</span>
          )}
          {canDismiss && (
            <Button
              size="sm"
              loading={busy}
              onClick={() =>
                decide.mutate(
                  { id: s.id, how: 'dismiss' },
                  {
                    onSuccess: () => toast.success('Dismissed. This pair is not suggested again.'),
                    onError: (e) => toast.error(e),
                  },
                )
              }
            >
              Dismiss
              <span className="sr-only">
                {' '}
                {s.src.handle} and {s.dst.handle}
              </span>
            </Button>
          )}
        </div>
      </Td>
    </Tr>
  )
}

export function LinkSuggestionsView({ slug }: { slug: string }) {
  const query = useLinkSuggestions(slug)
  const editor = useCan('editor').allowed
  if (query.isPending) return <SkeletonRows rows={3} />
  if (query.isError) return <ErrorState error={query.error} onRetry={() => query.refetch()} />
  const rows = query.data.suggestions
  return (
    <>
      <p className="mb-3 text-sm text-muted">
        Pairs of items in two linked projects that look related, found by comparing embeddings (nothing is
        sent anywhere). You see a pair only if you can read both projects. Linking adds an edge from the first
        item, in the project that reads the other, to the second; dismissing hides the pair for good.
      </p>
      {rows.length === 0 ? (
        <EmptyState title="No suggested links.">
          The scan runs every 15 minutes for projects on the same embedding model.
        </EmptyState>
      ) : (
        <Table caption="Suggested links between linked projects">
          <THead>
            <tr>
              <Th>From (reads)</Th>
              <Th>To (read)</Th>
              <Th>Cosine</Th>
              <Th>
                <span className="sr-only">Actions</span>
              </Th>
            </tr>
          </THead>
          <TBody>
            {rows.map((s) => (
              <Row key={s.id} slug={slug} s={s} canDismiss={editor} />
            ))}
          </TBody>
        </Table>
      )}
    </>
  )
}
