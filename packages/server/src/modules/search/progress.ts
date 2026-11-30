/**
 * Re-embed progress of a project (docs/design/embedding-providers.md section 3.8, ADR-0065), counted in chunks:
 * `target_pending` (target chunks without a vector that are not parked) of `target_total`. `remaining` (items
 * without a target chunk at their revision) drops to 0 within a run or two of the re-embed job and stays for
 * compatibility. Used by `GET /projects/:slug` and `GET /projects/:slug/jobs`; no imports from other modules, so
 * either can call it.
 */
import { sql } from 'drizzle-orm'
import type { DbOrTx } from '../../lib/db.js'

export interface ReembedProgress {
  remaining: number
  target_pending: number
  target_total: number
}

export const NO_REEMBED: ReembedProgress = { remaining: 0, target_pending: 0, target_total: 0 }

export async function reembedProgress(
  db: DbOrTx,
  projectId: string,
  target: string | null,
): Promise<ReembedProgress> {
  if (target === null) return { ...NO_REEMBED }
  const res = await db.execute<{ remaining: number; target_pending: number; target_total: number }>(sql`
    SELECT
      (SELECT count(*)::int FROM items i WHERE i.project_id = ${projectId} AND NOT EXISTS (
         SELECT 1 FROM chunks c WHERE c.item_id = i.id AND c.model = ${target} AND c.item_revision = i.revision))
        AS remaining,
      (SELECT count(*)::int FROM chunks c WHERE c.project_id = ${projectId} AND c.model = ${target}
         AND c.embedding IS NULL AND c.embed_next_at <> 'infinity') AS target_pending,
      (SELECT count(*)::int FROM chunks c WHERE c.project_id = ${projectId} AND c.model = ${target})
        AS target_total`)
  const r = res.rows[0]
  return {
    remaining: r?.remaining ?? 0,
    target_pending: r?.target_pending ?? 0,
    target_total: r?.target_total ?? 0,
  }
}

/**
 * Parked chunks of the project's active and target models (the same count as `GET /projects/:slug`'s `parked`), for
 * `GET /projects/:slug/jobs`, which the settings panel polls during a re-embed: a target chunk parked mid-way shows
 * without a reload.
 */
export async function projectParked(db: DbOrTx, projectId: string): Promise<number> {
  const res = await db.execute<{ parked: number }>(sql`
    SELECT count(*)::int AS parked FROM chunks c JOIN projects p ON p.id = c.project_id
    WHERE c.project_id = ${projectId} AND c.embedding IS NULL AND c.embed_next_at = 'infinity'
      AND (c.model = p.embedding_model OR c.model = p.embedding_target)`)
  return res.rows[0]?.parked ?? 0
}
