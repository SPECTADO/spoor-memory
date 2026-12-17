/**
 * The `link-scan` job (docs/design/project-links.md section 10, cleanup-and-jobs.md section 4): for every ACTIVE link
 * whose two projects use the same embedding model tag, it probes the items changed since the link's cursor with the
 * related-items nearest-neighbour code, scoped to the other project, and files pairs at or above the consumer's
 * related floor and below its duplicate band as open `link_suggestions`. Embeddings only: no provider is called and
 * no item text leaves the server.
 *
 * - Direction (review defect 12): the source of a suggestion is always the consumer's item, the target the
 *   provider's, so accepting it needs only the link that exists. Items of BOTH projects are probed (a new provider
 *   item finds old consumer items too); the pair is oriented by the link, not by who was probed.
 * - One cursor per link (`link_scan_cursors`: project = consumer, peer = provider). Both projects' items changed
 *   since it are probed up to a point a minute in the past; the cursor moves to the lesser of the two sides'
 *   progress, so an unfinished side is picked up again (the inserts are idempotent: one row per unordered pair).
 *   Items whose vectors are not there yet hold their side back for an hour, then they are skipped.
 * - Never library, skills or `_shared`, nor archived, expired, superseded or deprecated items, nor a pair that
 *   already has an edge. Projects on different models are skipped (the Links panel says so).
 */
import { relatedMinCos } from '@spoor/shared'
import { and, eq, sql } from 'drizzle-orm'
import { projectLinks, projects } from '../../db/schema.js'
import { type Tx, withTx } from '../../lib/db.js'
import type { ServerDeps } from '../../lib/deps.js'
import type { JobContext } from '../jobs/types.js'
import { throwIfAborted } from '../jobs/types.js'
import { resolveSettings } from '../projects/service.js'

/** Items probed per page, and suggestions kept per probe item. */
export const SCAN_PAGE = 50
export const SCAN_PER_ITEM = 3
/** The scan stays this far behind the clock, so a transaction that commits late is not skipped. */
export const SCAN_LAG_MS = 60_000
/** An item with no vector yet holds its side back until it is this old; then it is skipped. */
export const SCAN_PENDING_GRACE_MS = 60 * 60_000

interface LinkToScan {
  linkId: string
  consumerId: string
  providerId: string
  consumerSettings: unknown
  model: string
}

export interface ScanStats {
  links: number
  probed: number
  suggested: number
  models_differ: number
  disabled: number
  pending: number
  [k: string]: number
}

export interface ScanOptions {
  /** Tests: the clock the horizon and the embedding grace read (default `Date.now`). */
  now?: () => number
}

export async function runLinkScan(
  deps: ServerDeps,
  ctx: JobContext,
  opts: ScanOptions = {},
): Promise<ScanStats> {
  const now = opts.now ?? Date.now
  const stats: ScanStats = { links: 0, probed: 0, suggested: 0, models_differ: 0, disabled: 0, pending: 0 }
  const { db } = deps
  const consumerP = projects
  const rows = await db
    .select({
      linkId: projectLinks.id,
      consumerId: projectLinks.consumerId,
      providerId: projectLinks.providerId,
      consumerSettings: consumerP.settings,
      consumerModel: consumerP.embeddingModel,
      providerModel: sql<string>`(SELECT p.embedding_model FROM projects p WHERE p.id = ${projectLinks.providerId})`,
      providerKind: sql<string>`(SELECT p.kind FROM projects p WHERE p.id = ${projectLinks.providerId})`,
    })
    .from(projectLinks)
    .innerJoin(consumerP, eq(consumerP.id, projectLinks.consumerId))
    .where(and(eq(projectLinks.status, 'active'), eq(consumerP.kind, 'project')))
    .orderBy(projectLinks.id)
  const links: LinkToScan[] = []
  for (const r of rows) {
    if (r.providerKind !== 'project') continue
    if (r.consumerModel !== r.providerModel) {
      stats.models_differ++
      continue
    }
    const settings = resolveSettings(r.consumerSettings, r.consumerModel, deps.ports.embeddings)
    if (!settings.links.scan.enabled) {
      stats.disabled++
      continue
    }
    links.push({
      linkId: r.linkId,
      consumerId: r.consumerId,
      providerId: r.providerId,
      consumerSettings: r.consumerSettings,
      model: r.consumerModel,
    })
  }
  for (const link of links) {
    throwIfAborted(ctx.signal)
    if (Date.now() > ctx.deadline) break
    stats.links++
    const before = stats.suggested
    await scanLink(deps, ctx, link, stats, now)
    if (stats.suggested > before)
      await ctx.recordProjectRun(link.consumerId, { suggested: stats.suggested - before })
  }
  if (stats.probed > 0 || stats.suggested > 0) await ctx.markWork()
  return stats
}

/** A timestamp kept as Postgres wrote it (microseconds survive) next to its milliseconds, for ordering in JS. */
interface Ts {
  text: string
  ms: number
}
const EPOCH: Ts = { text: '1970-01-01 00:00:00+00', ms: 0 }
const tsOf = (d: Date): Ts => ({ text: d.toISOString(), ms: d.getTime() })

async function scanLink(
  deps: ServerDeps,
  ctx: JobContext,
  link: LinkToScan,
  stats: ScanStats,
  now: () => number,
): Promise<void> {
  const { db } = deps
  const settings = resolveSettings(link.consumerSettings, link.model, deps.ports.embeddings)
  const floor = relatedMinCos(settings)
  const band = settings.dedupe.threshold
  const curRes = await db.execute<{ text: string; ms: number }>(sql`
    SELECT scanned_until::text AS text, (extract(epoch FROM scanned_until) * 1000)::float8 AS ms
    FROM link_scan_cursors WHERE project_id = ${link.consumerId} AND peer_project_id = ${link.providerId}`)
  const curRow = curRes.rows[0]
  const cursor: Ts = curRow ? { text: curRow.text, ms: Number(curRow.ms) } : EPOCH
  const horizon = tsOf(new Date(now() - SCAN_LAG_MS))
  if (horizon.ms <= cursor.ms) return

  // each side: the items of one project probed against the other; progress = how far it got
  const progress: Ts[] = []
  for (const side of [
    { probe: link.consumerId, peer: link.providerId, probeIsConsumer: true },
    { probe: link.providerId, peer: link.consumerId, probeIsConsumer: false },
  ]) {
    let upTo = cursor
    let done = false
    let after: { ts: string; id: string } | null = null
    while (!done) {
      throwIfAborted(ctx.signal)
      if (Date.now() > ctx.deadline) break
      const page: { rows: { id: string; ts: string; ms: number }[] } = await db.execute<{
        id: string
        ts: string
        ms: number
      }>(sql`
        SELECT i.id, i.updated_at::text AS ts, (extract(epoch FROM i.updated_at) * 1000)::float8 AS ms
        FROM items i
        WHERE i.project_id = ${side.probe} AND i.space IN ('memories','decisions','docs')
          AND i.lifecycle <> 'archived' AND i.status NOT IN ('superseded','deprecated')
          AND (i.expires_at IS NULL OR i.expires_at > now())
          AND i.updated_at >= ${cursor.text}::timestamptz AND i.updated_at <= ${horizon.text}::timestamptz
          ${after === null ? sql`` : sql`AND (i.updated_at, i.id) > (${after.ts}::timestamptz, ${after.id}::uuid)`}
        ORDER BY i.updated_at, i.id
        LIMIT ${SCAN_PAGE}`)
      let held = false
      for (const row of page.rows) {
        throwIfAborted(ctx.signal)
        const res = await deps.ports.search.relatedCandidates(db, {
          projectId: side.probe,
          itemId: row.id,
          includeShared: false,
          scanPeerId: side.peer,
          minCos: floor,
          maxCos: band,
          limit: SCAN_PER_ITEM,
        })
        if (res.pending && now() - Number(row.ms) < SCAN_PENDING_GRACE_MS) {
          // no vector yet: hold this side back so the item is looked at again once it is embedded
          stats.pending++
          held = true
          break
        }
        stats.probed++
        if (res.candidates.length > 0) {
          // under the link's row lock (revoke takes it FOR UPDATE), so nothing lands after a revoke deleted the rows
          stats.suggested += await withTx(db, async (tx) => {
            if (!(await lockActiveLink(tx, link.linkId))) return 0
            let n = 0
            for (const c of res.candidates) {
              const [src, dst] = side.probeIsConsumer ? [row.id, c.id] : [c.id, row.id]
              const ins = await tx.execute(sql`
                INSERT INTO link_suggestions (src_id, dst_id, src_project_id, dst_project_id, cos, model)
                VALUES (${src}::uuid, ${dst}::uuid, ${link.consumerId}::uuid, ${link.providerId}::uuid, ${c.cos}::real, ${link.model})
                ON CONFLICT DO NOTHING
                RETURNING id`)
              n += ins.rows.length
            }
            return n
          })
        }
        upTo = { text: row.ts, ms: Number(row.ms) }
        after = { ts: row.ts, id: row.id }
      }
      if (held) break
      if (page.rows.length < SCAN_PAGE) done = true
      await ctx.renewLease()
    }
    progress.push(done ? horizon : upTo)
  }
  const next = progress.reduce((a, b) => (b.ms < a.ms ? b : a), horizon)
  if (next.ms > cursor.ms) {
    await withTx(db, async (tx) => {
      if (!(await lockActiveLink(tx, link.linkId))) return
      await tx.execute(sql`
        INSERT INTO link_scan_cursors (project_id, peer_project_id, scanned_until)
        VALUES (${link.consumerId}::uuid, ${link.providerId}::uuid, ${next.text}::timestamptz)
        ON CONFLICT (project_id, peer_project_id) DO UPDATE SET scanned_until = EXCLUDED.scanned_until`)
    })
  }
}

/** Share-lock the link row while it is active; false when it is gone or no longer active (waits out a revoke). */
async function lockActiveLink(tx: Tx, linkId: string): Promise<boolean> {
  const r = await tx.execute(
    sql`SELECT 1 FROM project_links WHERE id = ${linkId} AND status = 'active' FOR SHARE`,
  )
  return r.rows.length > 0
}
