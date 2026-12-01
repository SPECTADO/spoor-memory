/**
 * `/live`: the agent sessions running right now in every project the user may see them in (web-ui.md §8,
 * design embedding-providers.md §21). Sessions are grouped by project, each group headed by the project's name
 * with a link to its own Live page; finished sessions are left to that page. It polls like `LivePage` (every 5 s
 * while the tab is visible) and keeps the last answer when a refetch fails.
 *
 * Only the summary line is a live region: its text changes when the counts change, not on every refetch.
 */
import { LIVE_REFRESH_MS, useLiveAll } from '../api/hooks'
import type { LiveAllResponse } from '../api/types'
import { LiveGroups, liveAllSummary, runningProjects } from '../components/live/LiveGroups'
import { Button, EmptyState, ErrorState, PageHeader, Skeleton } from '../ui'

export function LiveAllPage() {
  const live = useLiveAll()
  return (
    <section>
      <PageHeader
        title="Live sessions, all projects"
        description={`What agents are doing in your projects right now. Refreshes every ${LIVE_REFRESH_MS / 1000} seconds.`}
      />
      {live.isPending ? (
        <div className="space-y-3" role="status">
          <span className="sr-only">Loading live sessions</span>
          {[0, 1].map((i) => (
            <Skeleton key={i} className="h-32" />
          ))}
        </div>
      ) : live.data === undefined ? (
        <ErrorState error={live.error} onRetry={() => live.refetch()} />
      ) : (
        <>
          {live.isError && (
            <p className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
              <span className="text-danger">Could not refresh. Showing the last answer.</span>
              <Button size="sm" variant="secondary" onClick={() => live.refetch()} loading={live.isFetching}>
                Try again
              </Button>
            </p>
          )}
          <Projects data={live.data} updatedAt={live.dataUpdatedAt} />
        </>
      )}
    </section>
  )
}

function Projects({ data, updatedAt }: { data: LiveAllResponse; updatedAt: number }) {
  const shown = runningProjects(data)
  return (
    <div className="space-y-8">
      <p role="status" className="text-sm text-muted tabular-nums">
        {liveAllSummary(data)}
      </p>
      {shown.length === 0 ? (
        <EmptyState title="No live sessions in your projects.">
          <p>A session appears here when an agent starts working in a repository connected to one of them.</p>
        </EmptyState>
      ) : (
        <LiveGroups data={data} updatedAt={updatedAt} level={2} />
      )}
    </div>
  )
}

export { liveAllSummary }
