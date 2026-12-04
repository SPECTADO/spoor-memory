/** The review queue's "Proposals from linked projects" tab (0.11): pending first, then what was decided or expired. */
import { useProposals } from '../../api/hooks'
import { useCan } from '../../components/RequireRole'
import { EmptyState, ErrorState, SkeletonRows } from '../../ui'
import { ProposalCard } from './ProposalCard'

export function ProposalsView({ slug }: { slug: string }) {
  const query = useProposals(slug)
  const editor = useCan('editor').allowed
  if (query.isPending) return <SkeletonRows rows={3} />
  if (query.isError) return <ErrorState error={query.error} onRetry={() => query.refetch()} />
  const all = query.data.items
  const waiting = all.filter((p) => p.status === 'pending')
  const done = all.filter((p) => p.status !== 'pending')
  return (
    <>
      <p className="mb-3 text-sm text-muted">
        Agents of projects linked to this one can propose a memory or a decision when an admin allowed it on
        the link. Nothing is saved here until an editor accepts it; an accepted item counts as reviewed.
      </p>
      {waiting.length === 0 ? (
        <EmptyState title="No proposals are waiting." />
      ) : (
        waiting.map((p) => <ProposalCard key={p.id} slug={slug} proposal={p} canDecide={editor} />)
      )}
      {done.length > 0 && (
        <section aria-label="Decided proposals" className="mt-6">
          <h2 className="mb-2 text-sm font-semibold text-muted">Decided or expired</h2>
          {done.map((p) => (
            <ProposalCard key={p.id} slug={slug} proposal={p} canDecide={false} />
          ))}
        </section>
      )}
    </>
  )
}
