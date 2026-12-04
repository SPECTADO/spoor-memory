/**
 * One live agent session as the Live pages show it (`/projects/:slug/live` and `/live`, web-ui.md §8): status,
 * who runs it, model and effort, what it does now, its subagents and counters. `useServerNow` gives the clock the
 * times are measured against: `now` of the server's answer, moved forward by the time passed here since.
 *
 * 0.11: a card whose session reported through the 0.11 hooks (it has a Spoor line, or a subagent with a model) also
 * shows each running subagent's `type · model` and the compact Spoor line, and links to the session's detail page
 * (given the project `slug`). A session of an older `spoor init` keeps the card as it was.
 */
import { isLiveStatus } from '@spoor/shared'
import { useId } from 'react'
import { Link } from 'react-router'
import { LIVE_REFRESH_MS } from '../../api/hooks'
import type { LiveAgentJson, LiveSessionJson, LiveSpoorLineJson, LiveStatus } from '../../api/types'
import { duration, fromNow } from '../../lib/format'
import { projectPath } from '../../lib/paths'
import { useNow } from '../../lib/useNow'
import { Badge, type BadgeTone, cx } from '../../ui'

const STATUS: Record<LiveStatus, { label: string; tone: BadgeTone }> = {
  working: { label: 'Working', tone: 'success' },
  quiet: { label: 'Quiet', tone: 'warning' },
  idle: { label: 'Idle', tone: 'accent' },
  ended: { label: 'Ended', tone: 'neutral' },
  lost: { label: 'Lost contact', tone: 'neutral' },
}

/** The server's clock now: `now` of the answer plus the time passed here since it arrived. */
export function useServerNow(serverNow: string, updatedAt: number): number {
  const tick = useNow(LIVE_REFRESH_MS)
  return Date.parse(serverNow) + Math.max(0, tick - updatedAt)
}

/** Who runs the session: the user (or the token for a service token), then the token and the client. */
function who(s: LiveSessionJson): { name: string; via: string } {
  const name = s.user?.name ?? s.token_name ?? 'Unknown token'
  const via = [s.user && s.token_name ? `token ${s.token_name}` : null, s.client].filter(Boolean).join(', ')
  return { name, via }
}

/** `level` is the card heading's level: 3 under a page's h2, 4 under a group's h3 (the `/projects` live section). */
export function SessionCard({
  s,
  now,
  level = 3,
  slug,
}: {
  s: LiveSessionJson
  now: number
  level?: 3 | 4
  /** The project the session belongs to: with it a hooks card links to the session's detail page. */
  slug?: string
}) {
  const Heading = level === 4 ? 'h4' : 'h3'
  const st = STATUS[s.status]
  const finished = !isLiveStatus(s.status)
  const { name, via } = who(s)
  const headingId = useId()
  const timeline = hasTimeline(s)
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
        <Heading id={headingId} className={cx('min-w-0 font-medium break-words', !finished && 'text-fg')}>
          {name}
        </Heading>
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
            <AgentRow key={a.id} a={a} now={now} timeline={timeline} sessionModel={s.model} />
          ))}
        </ul>
      )}
      <Counters s={s} />
      {timeline && s.spoor_line && <SpoorLine line={s.spoor_line} />}
      {slug !== undefined && s.kind === 'hooks' && (
        <p className="mt-2 text-sm">
          <Link className="text-accent underline" to={projectPath(slug, `live/${encodeURIComponent(s.id)}`)}>
            Session details
            <span className="sr-only"> of {who(s).name}</span>
          </Link>
        </p>
      )}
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

/** Whether the session reported through the 0.11 hooks: a Spoor line, or a subagent whose model is known. */
export function hasTimeline(s: LiveSessionJson): boolean {
  return s.kind === 'hooks' && (s.spoor_line !== null || s.agents.some((a) => a.model !== null))
}

/** `type · model` of a subagent: the model as reported; an inherited one muted with `≈`; "model not reported". */
function AgentModel({ a, sessionModel }: { a: LiveAgentJson; sessionModel: string | null }) {
  const model = a.model ?? (a.model_source === 'inherited' ? sessionModel : null)
  if (model === null) return <span className="text-muted">model not reported</span>
  if (a.model_source === 'inherited') {
    return (
      <span className="text-muted" title={`${model}: not reported by the subagent, the model of the session`}>
        <span aria-hidden="true">≈ </span>
        {model}
        <span className="sr-only"> (inherited from the session, approximate)</span>
      </span>
    )
  }
  return (
    <span className="inline-block max-w-full truncate align-bottom" title={model}>
      {model}
    </span>
  )
}

function AgentRow({
  a,
  now,
  timeline,
  sessionModel,
}: {
  a: LiveAgentJson
  now: number
  timeline: boolean
  sessionModel: string | null
}) {
  return (
    <li className="break-words">
      <span className="font-medium">{a.type ?? 'subagent'}</span>
      {timeline && (
        <>
          {' · '}
          <AgentModel a={a} sessionModel={sessionModel} />
        </>
      )}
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

/** 3100 → "3.1k", 850 → "850". */
export function compactTokens(n: number): string {
  return n < 1000 ? String(n) : `${(Math.round(n / 100) / 10).toString()}k`
}

/** "search 4 · get 7 · writes 2 · ~3.1k tok injected" */
export function spoorLineText(l: LiveSpoorLineJson): string {
  return `search ${l.search} · get ${l.get} · writes ${l.writes} · ~${compactTokens(l.tokens)} tok injected`
}

function SpoorLine({ line }: { line: LiveSpoorLineJson }) {
  return (
    <p className="mt-2 text-sm tabular-nums">
      <span className="sr-only">Spoor: </span>
      {spoorLineText(line)}
    </p>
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
