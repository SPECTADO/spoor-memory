/**
 * The Pulls tab (embedding-providers.md section 11.1): the newest 50 Ollama pulls with their provider. Open ones show
 * their live progress from the open-pulls poll (`useOpenPulls`, every 2 s while one runs), which also adds the pulls
 * queued after the list loaded; when a pull ends the list is fetched again for its outcome.
 */
import { useEmbeddingPulls, useOpenPulls } from '../../../api/hooks'
import type { ProviderJson } from '../../../api/types'
import { dateTime, fromNow } from '../../../lib/format'
import {
  Badge,
  type BadgeTone,
  Button,
  EmptyState,
  ErrorState,
  SkeletonRows,
  Table,
  TBody,
  Td,
  THead,
  Th,
  Tr,
} from '../../../ui'
import { mergePulls, PullProgress, providerText } from './common'

const TONE: Record<string, BadgeTone> = {
  queued: 'neutral',
  running: 'accent',
  done: 'success',
  failed: 'danger',
}

export function PullsTab({ providers }: { providers: ProviderJson[] }) {
  const pulls = useEmbeddingPulls()
  const open = useOpenPulls()
  const hasOllama = providers.some((p) => p.kind === 'ollama')
  const labels = new Map(providers.map((p) => [p.id, p.label]))

  if (pulls.isPending) return <SkeletonRows rows={4} />
  if (pulls.isError) return <ErrorState error={pulls.error} onRetry={() => pulls.refetch()} />
  const items = mergePulls(pulls.data.items, open.data?.items ?? [])
  if (items.length === 0)
    return (
      <EmptyState title="No pulls yet">
        {hasOllama
          ? 'Spoor pulls an Ollama model when it is enabled and the server does not have it.'
          : 'Pulls happen only for Ollama providers.'}
      </EmptyState>
    )
  return (
    <div className="space-y-3">
      <div className="flex justify-end">
        <Button size="sm" onClick={() => pulls.refetch()} loading={pulls.isFetching}>
          Refresh
        </Button>
      </div>
      <Table caption="Ollama pulls">
        <THead>
          <tr>
            <Th>Model</Th>
            <Th>Provider</Th>
            <Th>Reason</Th>
            <Th>Status</Th>
            <Th>Started</Th>
            <Th>Progress or error</Th>
          </tr>
        </THead>
        <TBody>
          {items.map((p) => (
            <Tr key={p.id}>
              <Td className="font-mono">{providerText(p.model, 160)}</Td>
              <Td title={p.provider}>
                {labels.get(p.provider) ?? <span className="font-mono">{p.provider}</span>}
              </Td>
              <Td>{p.reason.replace('_', ' ')}</Td>
              <Td>
                <Badge tone={TONE[p.status] ?? 'neutral'}>{p.status}</Badge>
              </Td>
              <Td className="whitespace-nowrap" title={dateTime(p.started_at ?? p.created_at)}>
                {fromNow(p.started_at ?? p.created_at)}
              </Td>
              <Td className="min-w-56">
                {p.status === 'queued' || p.status === 'running' ? (
                  <PullProgress pull={p} />
                ) : p.status === 'failed' ? (
                  <span className="text-xs break-words text-danger">{providerText(p.error) || 'failed'}</span>
                ) : (
                  <span className="text-xs text-muted">finished {fromNow(p.finished_at)}</span>
                )}
              </Td>
            </Tr>
          ))}
        </TBody>
      </Table>
    </div>
  )
}
