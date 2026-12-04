import { lazy, Suspense } from 'react'
import { SkeletonRows } from '../../ui'

const Impl = lazy(() => import('./ReviewPageImpl').then((m) => ({ default: m.ReviewPageImpl })))

const ProposalImpl = lazy(() => import('./ProposalPageImpl').then((m) => ({ default: m.ProposalPageImpl })))

/** Route element of `…/proposals/:n` (0.11), the link an agent gives its user; its own chunk. */
export function ProposalPage() {
  return (
    <Suspense fallback={<SkeletonRows rows={3} />}>
      <ProposalImpl />
    </Suspense>
  )
}

/** Route element of `…/review`; the page code is its own chunk. */
export function ReviewPage() {
  return (
    <Suspense fallback={<SkeletonRows rows={4} />}>
      <Impl />
    </Suspense>
  )
}
