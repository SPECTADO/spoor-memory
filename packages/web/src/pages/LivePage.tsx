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
import type { LiveAgentJson, LiveResponse, LiveSessionJson, LiveStatus } from '../api/types'
import { useCan } from '../components/RequireRole'
import { duration, fromNow, plural } from '../lib/format'
import { isShared, projectPath, useProjectSlug } from '../lib/paths'
import { useNow } from '../lib/useNow'
import {
  Alert,
  Badge,
  type BadgeTone,
  Button,
  cx,
  EmptyState,
  ErrorState,
  NotFound,
  PageHeader,
  Skeleton,
} from '../ui'

const STATUS: Record<LiveStatus, { label: string; tone: BadgeTone }> = {
  working: { label: 'Working', tone: 'success' },
  quiet: { label: 'Quiet', tone: 'warning' },
  idle: { label: 'Idle', tone: 'accent' },
  ended: { label: 'Ended', tone: 'neutral' },
  lost: { label: 'Lost contact', tone: 'neutral' },
}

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

/** The server's clock now: `now` of the answer plus the time passed here since it arrived. */
function useServerNow(serverNow: string, updatedAt: number): number {
  const tick = useNow(LIVE_REFRESH_MS)
  return Date.parse(serverNow) + Math.max(0, tick - updatedAt)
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
              <SessionCard key={s.id} s={s} now={now} />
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
            <SessionCard s={newest} now={now} />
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
                {showEarlier && earlier.map((s) => <SessionCard key={s.id} s={s} now={now} />)}
              </ul>
            </>
          )}
        </section>
      )}
    </div>
  )
}

/** Who runs the session: the user (or the token for a service token), then the token and the client. */
function who(s: LiveSessionJson): { name: string; via: string } {
  const name = s.user?.name ?? s.token_name ?? 'Unknown token'
  const via = [s.user && s.token_name ? `token ${s.token_name}` : null, s.client].filter(Boolean).join(', ')
  return { name, via }
}

function SessionCard({ s, now }: { s: LiveSessionJson; now: number }) {
  const st = STATUS[s.status]
  const finished = !isLiveStatus(s.status)
  const { name, via } = who(s)
  const headingId = useId()
  return (
    <li
      aria-labelledby={headingId}
      className={cx(
        'min-w-0 rounded-md border p-4',
        finished ? 'border-dashed border-border-strong text-muted' : 'border-border bg-surface',
      )}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Badge tone={st.tone}>{st.label}</Badge>
        <h3 id={headingId} className={cx('min-w-0 font-medium break-words', !finished && 'text-fg')}>
          {name}
        </h3>
        {via && <span className="min-w-0 text-sm break-all text-muted">{via}</span>}
        <span className="ml-auto flex max-w-full min-w-0 flex-wrap gap-1">
          {s.kind === 'hooks' ? (
            <>
              {/* a model id can be 80 characters (a cloud inference profile): it is cut, never wider than the card */}
              <Badge className="max-w-full min-w-0">
                <span className="sr-only">Model </span>
                <span className="truncate" title={s.model ?? undefined}>
                  {s.model ?? 'model unknown'}
                </span>
              </Badge>
              <Badge>effort {s.effort ?? '—'}</Badge>
            </>
          ) : (
            <Badge>MCP only</Badge>
          )}
        </span>
      </div>
      {s.title && <p className="mt-2 font-medium break-words">{s.title}</p>}
      {s.prompt && (
        <p className="mt-1 text-sm break-words text-muted">
          <span className="sr-only">Last prompt: </span>“{s.prompt}”
        </p>
      )}
      <p className="mt-2 text-sm break-words">
        <Activity s={s} now={now} />
      </p>
      {s.agents.length > 0 && !finished && (
        <ul aria-label="Subagents" className="mt-2 space-y-1 border-l-2 border-border pl-3 text-sm">
          {s.agents.map((a) => (
            <AgentRow key={a.id} a={a} now={now} />
          ))}
        </ul>
      )}
      <Counters s={s} />
      <p className="mt-2 text-xs text-muted">
        {finished ? (
          <>
            Ran for {duration((Date.parse(s.ended_at ?? s.last_seen_at) - Date.parse(s.started_at)) / 1000)}
          </>
        ) : (
          <>Running for {duration((now - Date.parse(s.started_at)) / 1000)}</>
        )}
        {' · last seen '}
        <Ago at={s.last_seen_at} now={now} />
      </p>
    </li>
  )
}

function Ago({ at, now }: { at: string; now: number }) {
  return (
    <time dateTime={at} title={at}>
      {fromNow(at, Math.max(now, Date.parse(at)))}
    </time>
  )
}

function Tool({ name, target }: { name: string; target: string | null }) {
  return (
    <>
      <span className="font-mono text-xs">{name}</span>
      {target && <> {target}</>}
    </>
  )
}

/** The one line that says what the session does: its tool, that it waits, or why nothing is known. */
function Activity({ s, now }: { s: LiveSessionJson; now: number }) {
  if (s.status === 'ended')
    return (
      <>
        Finished <Ago at={s.ended_at ?? s.last_seen_at} now={now} />.
      </>
    )
  if (s.status === 'lost')
    return (
      <>
        No end was reported; last heard of <Ago at={s.last_seen_at} now={now} />.
      </>
    )
  if (s.kind === 'mcp')
    return (
      <>
        {s.tool && (
          <>
            Last call: <Tool name={s.tool.name} target={null} />.{' '}
          </>
        )}
        <span className="text-muted">This client has no hooks, so only its Spoor calls are known.</span>
      </>
    )
  if (!s.detail)
    return (
      <span className="text-muted">
        Activity not reported (run <code className="font-mono">spoor init</code> in the repository).
      </span>
    )
  if (s.status === 'quiet')
    return (
      <>
        No recent activity since <Ago at={s.last_seen_at} now={now} />
        {s.tool && (
          <>
            ; last tool <Tool {...s.tool} />
          </>
        )}
        .
      </>
    )
  if (s.status === 'idle') return <>Waiting for input.</>
  if (s.tool)
    return (
      <>
        <span className="font-medium">Now:</span> <Tool {...s.tool} />
      </>
    )
  return (
    <>
      <span className="font-medium">Now:</span>{' '}
      {s.agents.length > 0 ? 'waiting for its subagents' : 'working on the prompt'}
    </>
  )
}

function AgentRow({ a, now }: { a: LiveAgentJson; now: number }) {
  return (
    <li className="break-words">
      <span className="font-medium">{a.type ?? 'subagent'}</span>
      {a.tool ? (
        <>
          {': '}
          <Tool name={a.tool} target={a.target} />
        </>
      ) : (
        ': started'
      )}
      <span className="text-muted">
        {' · '}
        <Ago at={a.at} now={now} />
      </span>
    </li>
  )
}

function Counter({ label, children, title }: { label: string; children: React.ReactNode; title?: string }) {
  return (
    <div className="min-w-0" title={title}>
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="font-semibold tabular-nums">{children}</dd>
    </div>
  )
}

/** Spoor calls, skills (from Spoor and other) and turns; an MCP-only card knows only the first two. */
function Counters({ s }: { s: LiveSessionJson }) {
  const names = s.skill_names.join(', ')
  return (
    <dl className="mt-3 flex flex-wrap gap-x-6 gap-y-2 text-sm">
      <Counter label="Spoor calls">{s.spoor_calls}</Counter>
      {s.kind === 'mcp' ? (
        <Counter label="Spoor skills read">{s.skills_spoor}</Counter>
      ) : (
        <>
          <Counter label="Skills used" title={names || undefined}>
            {s.skills_spoor} from Spoor / {s.skills_other} other
            {names && <span className="sr-only"> ({names})</span>}
          </Counter>
          <Counter label="Turns">{s.turns}</Counter>
        </>
      )}
    </dl>
  )
}
