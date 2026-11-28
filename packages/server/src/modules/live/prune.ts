/**
 * Retention of live sessions (data-model.md section 4), one statement for one project or for all of them:
 * a project keeps every live row and the newest `max(1, LIVE_KEEP - live)` finished ones (ended or lost); a lost
 * row outside that rank stays for a day more, so a returning session finds its counters. Everything else is
 * deleted, and so is every row of a project that has live sessions switched off. It runs after a new session's
 * first event and in the `purge-ephemeral` job.
 *
 * The delete repeats its conditions on the row itself (`d`), not only on the ranking read before it: when the
 * statement waits for a session that is being reopened at that moment, Postgres re-checks the row as it is then,
 * and a row that became live again is kept.
 */
import { LIVE_KEEP, LIVE_LOST_KEEP_HOURS, LIVE_TIMEOUT_S } from '@spoor/shared'
import { type SQL, sql } from 'drizzle-orm'

export function livePruneStatement(projectId?: string): SQL {
  const scope = projectId === undefined ? sql`` : sql`WHERE project_id = ${projectId}`
  return sql`
    WITH s AS (
      SELECT id, project_id, ended_at, last_seen_at,
        (ended_at IS NULL AND last_seen_at > now() - make_interval(secs => ${LIVE_TIMEOUT_S}::int)) AS live
      FROM live_sessions ${scope}
    ), r AS (
      SELECT s.*,
        (SELECT coalesce(p.settings->'live'->>'enabled', 'true') <> 'false'
           FROM projects p WHERE p.id = s.project_id) AS enabled,
        count(*) FILTER (WHERE live) OVER (PARTITION BY project_id) AS live_n,
        row_number() OVER (
          PARTITION BY project_id, live ORDER BY coalesce(ended_at, last_seen_at) DESC, id
        ) AS rn
      FROM s
    )
    DELETE FROM live_sessions d USING r
    WHERE d.id = r.id AND (
      NOT r.enabled
      OR (
        NOT r.live
        AND (d.ended_at IS NOT NULL OR d.last_seen_at <= now() - make_interval(secs => ${LIVE_TIMEOUT_S}::int))
        AND d.ended_at IS NOT DISTINCT FROM r.ended_at
        AND r.rn > greatest(1, ${LIVE_KEEP}::int - r.live_n)
        AND (r.ended_at IS NOT NULL
          OR d.last_seen_at < now() - make_interval(hours => ${LIVE_LOST_KEEP_HOURS}::int))
      )
    )`
}
