/**
 * `/live`: the agent sessions running right now in every project the user may see them in (web-ui.md §8,
 * design embedding-providers.md §21). Sessions are grouped by project, each group headed by the project's name
 * with a link to its own Live page; finished sessions are left to that page. It polls like `LivePage` (every 5 s
 * while the tab is visible) and keeps the last answer when a refetch fails.
 *
 * Only the summary line is a live region: its text changes when the counts change, not on every refetch.
 */
import { isLiveStatus } from '@spoor/shared'
import { Link } from 'react-router'
import { LIVE_REFRESH_MS, useLiveAll } from '../api/hooks'
import type { LiveAllProject, LiveAllResponse } from '../api/types'
import { SessionCard, useServerNow } from '../components/live/SessionCard'
import { plural } from '../lib/format'
import { projectPath } from '../lib/paths'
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

/** "3 sessions in 2 projects · 1 working": the page's only announced text. */
export function liveAllSummary(data: LiveAllResponse): string {
  const shown = data.projects.filter((p) => p.live.live_count > 0)
  const sessions = shown.reduce((n, p) => n + p.live.live_count, 0)
  const working = shown.reduce((n, p) => n + p.live.working_count, 0)
  return `${plural(sessions, 'session')} in ${plural(shown.length, 'project')} · ${working} working`
}

function Projects({ data, updatedAt }: { data: LiveAllResponse; updatedAt: number }) {
  const now = useServerNow(data.projects[0]?.live.now ?? new Date(updatedAt).toISOString(), updatedAt)
  const shown = data.projects.filter((p) => p.live.sessions.some((s) => isLiveStatus(s.status)))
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
        shown.map((p) => <ProjectGroup key={p.slug} p={p} now={now} />)
      )}
    </div>
  )
}

function ProjectGroup({ p, now }: { p: LiveAllProject; now: number }) {
  const running = p.live.sessions.filter((s) => isLiveStatus(s.status))
  const headingId = `live-${p.slug}-h`
  return (
    <section aria-labelledby={headingId}>
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 id={headingId} className="min-w-0 text-base font-semibold break-words">
          <Link className="hover:underline" to={projectPath(p.slug, 'live')}>
            {p.name}
          </Link>
        </h2>
        <p className="text-sm text-muted tabular-nums">
          {plural(p.live.live_count, 'session')} · {p.live.working_count} working
        </p>
      </div>
      <ul aria-labelledby={headingId} className="space-y-3">
        {running.map((s) => (
          <SessionCard key={s.id} s={s} now={now} />
        ))}
      </ul>
    </section>
  )
}
