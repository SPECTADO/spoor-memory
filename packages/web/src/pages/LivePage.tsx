/**
 * `/projects/:slug/live`: the agent sessions working on the project right now (api.md §7.4, web-ui.md §8).
 * Every member may open it; the shared space has no such page, because no agent works there.
 *
 * The page shows every live session (working, quiet, idle) and the newest finished one; a toggle reveals the
 * other finished sessions the server still keeps. It refetches every 5 s while the tab is visible and keeps
 * the last answer when a refetch fails. Times are measured against the server's clock (`now` of the answer),
 * moved forward by the time passed in the browser since the answer arrived.
 *
 * Only the summary line is a live region: its text changes when the counts change, not on every refetch.
 */
import { isLiveStatus } from '@spoor/shared'
import { useId, useState } from 'react'
import { Link } from 'react-router'
import { LIVE_REFRESH_MS, useLive } from '../api/hooks'
import type { LiveResponse } from '../api/types'
import { SessionCard, useServerNow } from '../components/live/SessionCard'
import { useCan } from '../components/RequireRole'
import { plural } from '../lib/format'
import { isShared, projectPath, useProjectSlug } from '../lib/paths'
import { Alert, Button, EmptyState, ErrorState, NotFound, PageHeader, Skeleton } from '../ui'

export function LivePage() {
  const slug = useProjectSlug()
  if (isShared(slug)) return <NotFound backTo={projectPath(slug)} backLabel="Back to shared knowledge" />
  return <Live slug={slug} />
}

function Live({ slug }: { slug: string }) {
  const live = useLive(slug)
  return (
    <section>
      <PageHeader
        title="Live"
        description={`What agents are doing in this project right now. Refreshes every ${LIVE_REFRESH_MS / 1000} seconds.`}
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
          {live.data.enabled ? (
            <Sessions slug={slug} data={live.data} updatedAt={live.dataUpdatedAt} />
          ) : (
            <Disabled slug={slug} />
          )}
        </>
      )}
    </section>
  )
}

function Disabled({ slug }: { slug: string }) {
  const isAdmin = useCan('admin').allowed
  return (
    <Alert tone="info" title="Live reporting is switched off for this project.">
      {isAdmin ? (
        <p>
          Agents report nothing and no session is stored. Switch it on under{' '}
          <Link className="text-accent underline" to={projectPath(slug, 'settings')}>
            Settings
          </Link>
          .
        </p>
      ) : (
        <p>Agents report nothing and no session is stored. A project admin can switch it on in Settings.</p>
      )}
    </Alert>
  )
}

/** "2 sessions · 1 working · 3 subagents": the page's only announced text. */
export function liveSummary(data: Pick<LiveResponse, 'live_count' | 'working_count' | 'sessions'>): string {
  const subagents = data.sessions
    .filter((s) => isLiveStatus(s.status))
    .reduce((n, s) => n + s.agents.length, 0)
  return `${plural(data.live_count, 'session')} · ${data.working_count} working · ${plural(subagents, 'subagent')}`
}

function Sessions({ slug, data, updatedAt }: { slug: string; data: LiveResponse; updatedAt: number }) {
  const now = useServerNow(data.now, updatedAt)
  const [showEarlier, setShowEarlier] = useState(false)
  const earlierId = useId()
  const running = data.sessions.filter((s) => isLiveStatus(s.status))
  const finished = data.sessions.filter((s) => !isLiveStatus(s.status))
  const [newest, ...earlier] = finished
  const installPath = `/p/${encodeURIComponent(slug)}/install.md`
  return (
    <div className="space-y-8">
      <section aria-labelledby="live-running-h">
        <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <h2 id="live-running-h" className="text-base font-semibold">
            Running now
          </h2>
          <p role="status" className="text-sm text-muted tabular-nums">
            {liveSummary(data)}
          </p>
        </div>
        {running.length === 0 ? (
          <EmptyState title="No agent is running">
            <p>
              A session appears here when an agent starts working in a repository connected to this project.
            </p>
            <p className="mt-1">
              Claude Code reports through the hooks that <code className="font-mono">spoor init</code>{' '}
              installs. In a repository set up before Spoor 0.9, run it again and commit{' '}
              <code className="font-mono break-all">.claude/settings.json</code> (
              <a
                className="text-accent underline"
                href={installPath}
                target="_blank"
                rel="noreferrer noopener"
              >
                install guide
              </a>
              ).
            </p>
          </EmptyState>
        ) : (
          <ul aria-labelledby="live-running-h" className="space-y-3">
            {running.map((s) => (
              <SessionCard key={s.id} s={s} now={now} slug={slug} />
            ))}
          </ul>
        )}
      </section>
      {newest && (
        <section aria-labelledby="live-finished-h">
          <h2 id="live-finished-h" className="mb-2 text-base font-semibold">
            Last finished
          </h2>
          <ul aria-labelledby="live-finished-h" className="space-y-3">
            <SessionCard s={newest} now={now} slug={slug} />
          </ul>
          {earlier.length > 0 && (
            <>
              <Button
                size="sm"
                variant="secondary"
                className="mt-3"
                aria-expanded={showEarlier}
                aria-controls={earlierId}
                onClick={() => setShowEarlier((v) => !v)}
              >
                {showEarlier
                  ? `Hide ${plural(earlier.length, 'earlier session')}`
                  : `Show ${plural(earlier.length, 'earlier session')}`}
              </Button>
              <ul
                id={earlierId}
                aria-label="Earlier sessions"
                hidden={!showEarlier}
                className="mt-3 space-y-3"
              >
                {showEarlier && earlier.map((s) => <SessionCard key={s.id} s={s} now={now} slug={slug} />)}
              </ul>
            </>
          )}
        </section>
      )}
    </div>
  )
}
