/**
 * The running sessions of a `GET /api/v1/live` answer grouped by project: used by `/live` and by "Live now" on
 * `/projects` (web-ui.md §8).
 */
import { isLiveStatus } from '@spoor/shared'
import { Link } from 'react-router'
import type { LiveAllProject, LiveAllResponse } from '../../api/types'
import { plural } from '../../lib/format'
import { projectPath } from '../../lib/paths'
import { SessionCard, useServerNow } from './SessionCard'

/** "3 sessions in 2 projects · 1 working": the page's only announced text. */
export function liveAllSummary(data: LiveAllResponse): string {
  const shown = data.projects.filter((p) => p.live.live_count > 0)
  const sessions = shown.reduce((n, p) => n + p.live.live_count, 0)
  const working = shown.reduce((n, p) => n + p.live.working_count, 0)
  return `${plural(sessions, 'session')} in ${plural(shown.length, 'project')} · ${working} working`
}

/** The projects of a `/live` answer with at least one running session. */
export function runningProjects(data: LiveAllResponse): LiveAllProject[] {
  return data.projects.filter((p) => p.live.sessions.some((s) => isLiveStatus(s.status)))
}

/**
 * The running sessions grouped by project, each group headed (at `level`) by the project name linking to its
 * Live page; session cards take the next level. Shared by `/live` (level 2) and the `/projects` live section (3).
 */
export function LiveGroups({
  data,
  updatedAt,
  level,
}: {
  data: LiveAllResponse
  updatedAt: number
  level: 2 | 3
}) {
  const now = useServerNow(data.projects[0]?.live.now ?? new Date(updatedAt).toISOString(), updatedAt)
  return (
    <div className={level === 2 ? 'space-y-8' : 'space-y-6'}>
      {runningProjects(data).map((p) => (
        <ProjectGroup key={p.slug} p={p} now={now} level={level} />
      ))}
    </div>
  )
}

function ProjectGroup({ p, now, level }: { p: LiveAllProject; now: number; level: 2 | 3 }) {
  const running = p.live.sessions.filter((s) => isLiveStatus(s.status))
  const headingId = `live-${p.slug}-h`
  const Heading = level === 2 ? 'h2' : 'h3'
  return (
    <section aria-labelledby={headingId}>
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <Heading id={headingId} className="min-w-0 text-base font-semibold break-words">
          <Link className="hover:underline" to={projectPath(p.slug, 'live')}>
            {p.name}
          </Link>
        </Heading>
        <p className="text-sm text-muted tabular-nums">
          {plural(p.live.live_count, 'session')} · {p.live.working_count} working
        </p>
      </div>
      <ul aria-labelledby={headingId} className="space-y-3">
        {running.map((s) => (
          <SessionCard key={s.id} s={s} now={now} level={level === 2 ? 3 : 4} slug={p.slug} />
        ))}
      </ul>
    </section>
  )
}
