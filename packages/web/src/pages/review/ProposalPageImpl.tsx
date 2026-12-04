/**
 * `/projects/:slug/proposals/:n` (0.11): the page behind the link an agent hands to its user after filing a proposal.
 * One proposal with Accept / Reject for editors; a member of the project only (the API answers 404 to anyone else).
 */
import { Link, useParams } from 'react-router'
import { useProposal } from '../../api/hooks'
import { useCan } from '../../components/RequireRole'
import { projectPath, useProjectSlug } from '../../lib/paths'
import { ErrorState, NotFound, PageHeader, SkeletonRows } from '../../ui'
import { ProposalCard } from './ProposalCard'

export function ProposalPageImpl() {
  const slug = useProjectSlug()
  const { n } = useParams()
  const number = /^[1-9][0-9]{0,8}$/.test(n ?? '') ? Number(n) : 0
  const query = useProposal(slug, number)
  const editor = useCan('editor').allowed
  if (number === 0) return <NotFound />
  return (
    <section>
      <PageHeader
        title={`Proposal P${number}`}
        description={
          <>
            Filed by an agent of a linked project.{' '}
            <Link to={`${projectPath(slug, 'review')}?section=proposals`} className="text-accent underline">
              All proposals
            </Link>
          </>
        }
      />
      {query.isPending ? (
        <SkeletonRows rows={3} />
      ) : query.isError ? (
        <ErrorState error={query.error} onRetry={() => query.refetch()} />
      ) : (
        <ProposalCard slug={slug} proposal={query.data} canDecide={editor} />
      )}
    </section>
  )
}
