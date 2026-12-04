/**
 * `/projects/:slug/live/:sessionId`: one live session's timeline (web-ui.md §8, api.md §7.4 `GET …/live/:sessionId/events`).
 * A swimlane of the agents (`ui/Timeline.tsx`) and a statistics panel. The page polls every 5 s while the session
 * runs (incremental, `useLiveEvents`) and stops when it has ended. States: live reporting off, session not found,
 * a session of an older `spoor init` (no timeline), and a history the event ring has trimmed.
 */
import { isLiveStatus } from '@spoor/shared'
import { useMemo } from 'react'
import { Link, useParams } from 'react-router'
import { ApiError } from '../api/client'
import { useLiveEvents } from '../api/hooks'
import type { LiveSessionDetailJson } from '../api/types'
import { useServerNow } from '../components/live/SessionCard'
import { useCan } from '../components/RequireRole'
import { duration, plural } from '../lib/format'
import { buildTimeline, deriveStats, formatMs, type TimelineStats } from '../lib/liveTimeline'
import { isShared, projectPath, useProjectSlug } from '../lib/paths'
import { Alert, Badge, type BadgeTone, ErrorState, NotFound, PageHeader, Skeleton } from '../ui'
import { Timeline } from '../ui/Timeline'

const STATUS: Record<string, { label: string; tone: BadgeTone }> = {
  working: { label: 'Working', tone: 'success' },
  quiet: { label: 'Quiet', tone: 'warning' },
  idle: { label: 'Idle', tone: 'accent' },
  ended: { label: 'Ended', tone: 'neutral' },
  lost: { label: 'Lost contact', tone: 'neutral' },
}

export function LiveSessionPage() {
  const slug = useProjectSlug()
  const { sessionId = '' } = useParams()
  if (isShared(slug)) return <NotFound backTo={projectPath(slug)} backLabel="Back to shared knowledge" />
  return <Detail slug={slug} sessionId={sessionId} />
}

function BackLink({ slug }: { slug: string }) {
  return (
    <p className="mb-3 text-sm">
      <Link className="text-accent underline" to={projectPath(slug, 'live')}>
        Back to Live
      </Link>
    </p>
  )
}

function Detail({ slug, sessionId }: { slug: string; sessionId: string }) {
  const q = useLiveEvents(slug, sessionId)
  const isAdmin = useCan('admin').allowed
  const data = q.data
  const now = useServerNow(data?.now ?? new Date(0).toISOString(), q.dataUpdatedAt)

  if (q.isPending)
    return (
      <section>
        <PageHeader title="Session details" />
        <div className="space-y-3" role="status">
          <span className="sr-only">Loading the session</span>
          <Skeleton className="h-48" />
          <Skeleton className="h-32" />
        </div>
      </section>
    )
  if (data === undefined) {
    if (q.error instanceof ApiError && q.error.status === 404)
      return (
        <section>
          <PageHeader title="Session not found" />
          <BackLink slug={slug} />
          <Alert tone="info" title="This session is not stored (any more).">
            <p>
              Spoor keeps the running sessions and a few finished ones, and deletes a session that was lost
              for a day. Open the session from the Live page while it is listed.
            </p>
          </Alert>
        </section>
      )
    return <ErrorState error={q.error} onRetry={() => q.refetch()} />
  }
  if (!data.enabled || data.session === null)
    return (
      <section>
        <PageHeader title="Session details" />
        <BackLink slug={slug} />
        <Alert tone="info" title="Live reporting is switched off for this project.">
          <p>
            Agents report nothing and no session or timeline is stored.{' '}
            {isAdmin ? (
              <>
                Switch it on under{' '}
                <Link className="text-accent underline" to={projectPath(slug, 'settings')}>
                  Settings
                </Link>
                .
              </>
            ) : (
              'A project admin can switch it on in Settings.'
            )}
          </p>
        </Alert>
      </section>
    )
  return (
    <Loaded
      slug={slug}
      session={data.session}
      events={data.events}
      timeline={data.timeline}
      now={now}
      failed={q.isError}
      refetch={() => q.refetch()}
    />
  )
}

function Loaded({
  slug,
  session,
  events,
  timeline,
  now,
  failed,
  refetch,
}: {
  slug: string
  session: LiveSessionDetailJson
  events: import('../api/types').LiveEventJson[]
  timeline: boolean
  now: number
  failed: boolean
  refetch: () => void
}) {
  const live = isLiveStatus(session.status)
  const model = useMemo(() => buildTimeline(session, events, now), [session, events, now])
  const stats = useMemo(() => deriveStats(session.stats, events), [session.stats, events])
  const st = STATUS[session.status] ?? { label: session.status, tone: 'neutral' as BadgeTone }
  const who = session.user?.name ?? session.token_name ?? 'Unknown token'
  const subagents = session.agents.length
  const running = session.agents.filter((a) => a.running).length
  const summary = `${plural(subagents, 'subagent')} · ${running} running · ${plural(stats.calls, 'Spoor call')}`
  const span = duration(
    (Date.parse(session.ended_at ?? session.last_seen_at) - Date.parse(session.started_at)) / 1000,
  )
  const title = `Timeline of ${who}'s session`
  const description = `${plural(model.lanes.length, 'agent lane')}, ${plural(model.turns.length, 'turn')}, ${plural(
    model.lanes.reduce((n, l) => n + l.spoor.length, 0),
    'Spoor marker',
  )}. Time runs from left to right.`
  return (
    <section>
      <PageHeader
        title={session.title ?? `Session of ${who}`}
        description={`${who}${session.client ? `, ${session.client}` : ''}. ${live ? 'Refreshes every 5 seconds while it runs.' : `Ran for ${span}.`}`}
      />
      <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <Link className="text-accent underline" to={projectPath(slug, 'live')}>
          Back to Live
        </Link>
        <Badge tone={st.tone}>{st.label}</Badge>
        {session.model && <Badge>{session.model}</Badge>}
        <p role="status" className="text-muted tabular-nums">
          {summary}
        </p>
        {failed && (
          <span className="text-danger">
            Could not refresh. Showing the last answer.{' '}
            <button type="button" className="underline" onClick={refetch}>
              Try again
            </button>
          </span>
        )}
      </div>
      {!timeline ? (
        <Alert tone="info" title="The timeline needs spoor init (0.11).">
          <p>
            This session was reported by the hooks of an older <code className="font-mono">spoor init</code>,
            which send neither subagent starts, tool durations nor Spoor calls. Run{' '}
            <code className="font-mono">spoor init</code> in the repository and commit{' '}
            <code className="font-mono break-all">.claude/settings.json</code>; the next session shows its
            timeline. The card on the Live page keeps working.
          </p>
        </Alert>
      ) : (
        <div className="space-y-6">
          {stats.refused > 0 ? (
            <Alert tone="warning" title="The history is incomplete.">
              <p>
                Spoor keeps at most 2,000 events per session. {plural(stats.refused, 'event')} of Spoor calls,
                subagent starts or turns could not be stored because the history held only such events, so
                lanes, connectors and statistics (hit rate, handles fetched after a search, writes, durations)
                can be missing parts.
                {stats.dropped > 0 && ` ${plural(stats.dropped, 'older tool event')} were also dropped.`}
              </p>
            </Alert>
          ) : (
            stats.dropped > 0 && (
              <Alert tone="info" title="The history is truncated.">
                <p>
                  Spoor keeps at most 2,000 events per session. {plural(stats.dropped, 'tool event')} of the
                  oldest part were dropped; subagents, Spoor calls and turn boundaries are kept, so the lanes
                  and the statistics stay complete.
                </p>
              </Alert>
            )
          )}
          <Timeline
            model={model}
            events={events}
            sessionModel={session.model}
            title={title}
            description={description}
          />
          <p className="text-xs text-muted">
            Times are the clock of the reporting machine, capped at the server's. Events can arrive late; each
            is placed by its time.
            {model.coarse.length > 0 &&
              ' The dotted lanes are workflow and background tasks: Claude Code reports them only at the end of a turn, so they show no model and no exact times, only the first and last turn that listed them.'}
          </p>
          <StatsPanel stats={stats} />
        </div>
      )}
    </section>
  )
}

const pct = (r: number) => `${Math.round(r * 100)}%`
const tok = (n: number) => `~${n.toLocaleString('en')} tokens`

function Stat({
  label,
  children,
  note,
}: {
  label: string
  children: React.ReactNode
  note?: React.ReactNode
}) {
  return (
    <div className="min-w-0 rounded-md border border-border bg-surface p-3">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="mt-1 text-lg font-semibold tabular-nums">{children}</dd>
      {note && <p className="mt-1 text-xs text-muted">{note}</p>}
    </div>
  )
}

/** The numbers of the session; a visually hidden table repeats every one of them. */
export function StatsPanel({ stats }: { stats: TimelineStats }) {
  const s = stats
  const rows: [string, string][] = [
    ...s.ops.map(([op, n]): [string, string] => [`Calls: ${op}`, String(n)]),
    ['Errors', String(s.errors)],
    [
      'Search hit rate',
      s.searches.rate === null
        ? `unknown (${s.searches.enriched} of ${s.searches.total} searches matched)`
        : `${pct(s.searches.rate)} (${s.searches.withHits} of ${s.searches.enriched} matched searches; ${s.searches.total} searches)`,
    ],
    [
      'Handles fetched after a search',
      `${s.fetched.afterSearch} of ${s.fetched.handles} handles fetched in ${plural(s.fetched.gets, 'matched get')}`,
    ],
    ['Writes', String(s.writes.total)],
    ...s.writes.byKind.map(([k, n]): [string, string] => [`Writes: ${k}`, String(n)]),
    ['Injected: digest', tok(s.tokens.digest)],
    ['Injected: recall', tok(s.tokens.recall)],
    ['Injected: tool results', tok(s.tokens.tool)],
    ['Call duration: median', s.duration ? formatMs(s.duration.median) : 'unknown'],
    ['Call duration: 95th percentile', s.duration ? formatMs(s.duration.p95) : 'unknown'],
    ['Events dropped by the ring', String(s.dropped)],
    ['Events refused at the cap', String(s.refused)],
  ]
  return (
    <section aria-labelledby="live-stats-h" data-testid="stats-panel">
      <h2 id="live-stats-h" className="mb-2 text-base font-semibold">
        Spoor in this session
      </h2>
      <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <Stat
          label="Spoor calls"
          note={s.ops.length > 0 ? s.ops.map(([op, n]) => `${op} ${n}`).join(' · ') : 'none yet'}
        >
          {s.calls}
        </Stat>
        <Stat label="Errors">{s.errors}</Stat>
        <Stat
          label="Search hit rate"
          note={
            s.searches.total === 0
              ? 'no search yet'
              : `Counted over ${s.searches.enriched} of ${plural(s.searches.total, 'search')} matched to the request log; the others say nothing about hits.`
          }
        >
          {s.searches.rate === null ? '—' : pct(s.searches.rate)}
        </Stat>
        <Stat
          label="Handles fetched after a search"
          note={`A get of a handle an earlier search of this session returned. Of ${plural(s.fetched.handles, 'handle')} fetched in ${plural(s.fetched.gets, 'matched get')}.`}
        >
          {s.fetched.afterSearch}
        </Stat>
        <Stat
          label="Writes"
          note={
            s.writes.byKind.length > 0 ? s.writes.byKind.map(([k, n]) => `${k} ${n}`).join(' · ') : 'none'
          }
        >
          {s.writes.total}
        </Stat>
        <Stat
          label="Injected tokens"
          note={`digest ${s.tokens.digest.toLocaleString('en')} · recall ${s.tokens.recall.toLocaleString('en')} · tool results ${s.tokens.tool.toLocaleString('en')} (characters / 4)`}
        >
          {`~${s.tokens.total.toLocaleString('en')}`}
        </Stat>
        <Stat
          label="Call duration"
          note={
            s.duration
              ? `Median and 95th percentile of ${plural(s.duration.n, 'Spoor call')}.`
              : 'No call reported a duration.'
          }
        >
          {s.duration ? `${formatMs(s.duration.median)} / ${formatMs(s.duration.p95)}` : '—'}
        </Stat>
        <Stat label="Events dropped by the ring">{s.dropped}</Stat>
        <Stat label="Events refused at the cap">{s.refused}</Stat>
      </dl>
      <table className="sr-only">
        <caption>Statistics of this session</caption>
        <thead>
          <tr>
            <th scope="col">Statistic</th>
            <th scope="col">Value</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([k, v]) => (
            <tr key={k}>
              <th scope="row">{k}</th>
              <td>{v}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  )
}
