/**
 * The `link-judge` job (docs/design/project-links.md section 11, cleanup-and-jobs.md section 4): an optional LLM looks
 * at the stored `link-scan` suggestions and says whether they are related. It does nothing unless an instance admin
 * enabled a judge provider.
 *
 * - Which pairs: OPEN suggestions with no judgement yet, whose link is still active and whose two projects BOTH have
 *   `links.scan.judge` on (the consent of both projects' admins, re-read by `JudgeService.judge()` at use), highest
 *   cosine first, at or above the judge's `min_cos`, at most `top_k_per_item` per source item (rows already judged
 *   count). Never library, skills or `_shared` (both projects are `kind = 'project'`), nor archived, expired,
 *   superseded or deprecated items, nor a pair that already has an edge.
 * - What leaves the server: for one pair only the two items' type, title and body, each cut to `max_input_chars`, as a
 *   JSON data block (judge/prompt.ts). No project name, no other item, no tools.
 * - What is stored: `link_suggestions.judge` = `{verdict, kind, reason, provider_model, at}`, the reason as plain text
 *   (control characters stripped, at most 200). A reply that fails the schema stores NO verdict; it leaves the marker
 *   `{status: 'invalid', at}` so that the pair is not sent again (a pair is never judged twice) and it
 *   counts as a call. A provider error leaves the row untouched and stops the run (the provider's health shows it
 *   and the next run waits out `JUDGE_BACKOFF_MS`).
 * - Nothing here creates an edge. A human accepts a suggestion; agents never see any of it.
 */
import { JUDGE_REASON_MAX } from '@spoor/shared'
import { sql } from 'drizzle-orm'
import { withTx } from '../../lib/db.js'
import type { ServerDeps } from '../../lib/deps.js'
import type { JobContext } from '../jobs/types.js'
import { throwIfAborted } from '../jobs/types.js'
import type { JudgeItem } from './prompt.js'
import type { JudgeService } from './service.js'

/** Candidates read per run; the daily cap is the real bound. */
export const JUDGE_BATCH = 500

export interface JudgeJobStats {
  considered: number
  judged: number
  related: number
  unrelated: number
  invalid: number
  errors: number
  skipped: number
  budget_exhausted?: boolean
  skipped_run?: 'disabled' | 'backoff'
  [k: string]: unknown
}

/** Plain text for display: control and format characters (newlines, bidi marks, zero-width) become spaces, cut to 200. */
export function cleanReason(text: string): string {
  const flat = text
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return [...flat].slice(0, JUDGE_REASON_MAX).join('')
}

type Candidate = {
  id: string
  src_id: string
  dst_id: string
  src_project_id: string
  dst_project_id: string
  link_id: string
}

type ItemRow = {
  id: string
  space: string
  type: string | null
  title: string
  body: string
}

const toJudgeItem = (r: ItemRow): JudgeItem => ({
  type: r.type ?? (r.space === 'decisions' ? 'decision' : 'doc'),
  title: r.title,
  text: r.body,
})

export async function runLinkJudge(
  deps: ServerDeps,
  judge: JudgeService,
  ctx: JobContext,
): Promise<JudgeJobStats> {
  const stats: JudgeJobStats = {
    considered: 0,
    judged: 0,
    related: 0,
    unrelated: 0,
    invalid: 0,
    errors: 0,
    skipped: 0,
  }
  const ready = await judge.readiness()
  if (ready !== 'ready') return { ...stats, skipped_run: ready }
  const { db } = deps
  const settings = await judge.readSettings()
  if (settings.max_calls_per_day <= 0) {
    await ctx.markWork()
    return { ...stats, budget_exhausted: true }
  }

  const cands = await db.execute<Candidate>(sql`
    SELECT s.id, s.src_id, s.dst_id, s.src_project_id, s.dst_project_id, l.id AS link_id
    FROM (
      SELECT ls.*, row_number() OVER (PARTITION BY ls.src_id ORDER BY ls.cos DESC, ls.id) AS rk,
        row_number() OVER (PARTITION BY ls.dst_id ORDER BY ls.cos DESC, ls.id) AS rk_dst
      FROM link_suggestions ls
      JOIN project_links l0 ON l0.consumer_id = ls.src_project_id AND l0.provider_id = ls.dst_project_id AND l0.status = 'active'
      JOIN projects ps0 ON ps0.id = ls.src_project_id AND ps0.kind = 'project'
        AND coalesce(ps0.settings #>> '{links,scan,judge}', 'false') = 'true'
      JOIN projects pd0 ON pd0.id = ls.dst_project_id AND pd0.kind = 'project'
        AND coalesce(pd0.settings #>> '{links,scan,judge}', 'false') = 'true'
      WHERE ls.state = 'open'
        AND (ls.judge IS NOT NULL OR ls.cos >= ${settings.min_cos})
        AND NOT EXISTS (SELECT 1 FROM edges e WHERE (e.src_id = ls.src_id AND e.dst_id = ls.dst_id)
          OR (e.src_id = ls.dst_id AND e.dst_id = ls.src_id))
        AND NOT EXISTS (SELECT 1 FROM items i WHERE i.id IN (ls.src_id, ls.dst_id)
          AND (i.lifecycle = 'archived' OR i.status IN ('superseded','deprecated')
               OR (i.expires_at IS NOT NULL AND i.expires_at <= now())
               OR i.space NOT IN ('memories','decisions','docs')))
    ) s
    JOIN project_links l ON l.consumer_id = s.src_project_id AND l.provider_id = s.dst_project_id AND l.status = 'active'
    WHERE s.judge IS NULL AND s.rk <= ${settings.top_k_per_item} AND s.rk_dst <= ${settings.top_k_per_item}
    ORDER BY s.cos DESC, s.id
    LIMIT ${JUDGE_BATCH}`)

  const perProject = new Map<string, number>()
  for (const c of cands.rows) {
    throwIfAborted(ctx.signal)
    if (Date.now() > ctx.deadline) break
    stats.considered++
    // re-read at use: the suggestion is still open and unjudged, its link still active, both items still eligible
    const loaded = await db.execute<ItemRow>(sql`
      SELECT i.id, i.space, i.type, i.title, i.body FROM items i
      WHERE i.id IN (${c.src_id}::uuid, ${c.dst_id}::uuid)
        AND i.lifecycle <> 'archived' AND i.status NOT IN ('superseded','deprecated')
        AND (i.expires_at IS NULL OR i.expires_at > now())
        AND i.space IN ('memories','decisions','docs')
        AND EXISTS (SELECT 1 FROM link_suggestions ls
          JOIN project_links l ON l.consumer_id = ls.src_project_id AND l.provider_id = ls.dst_project_id AND l.status = 'active'
          WHERE ls.id = ${c.id}::uuid AND ls.state = 'open' AND ls.judge IS NULL)`)
    const src = loaded.rows.find((r) => r.id === c.src_id)
    const dst = loaded.rows.find((r) => r.id === c.dst_id)
    if (!src || !dst) {
      stats.skipped++
      continue
    }
    await ctx.markWork()
    const out = await judge.judge({
      srcProjectId: c.src_project_id,
      dstProjectId: c.dst_project_id,
      pair: { a: toJudgeItem(src), b: toJudgeItem(dst) },
      signal: ctx.signal,
    })
    await ctx.renewLease()
    if (out.ok) {
      const v = out.verdict
      const judgement = {
        verdict: v.verdict,
        kind: v.verdict === 'related' ? v.kind : null,
        reason: cleanReason(v.reason),
        provider_model: out.model,
        at: new Date().toISOString(),
      }
      if (await store(deps, c, judgement)) {
        stats.judged++
        stats[v.verdict]++
        perProject.set(c.src_project_id, (perProject.get(c.src_project_id) ?? 0) + 1)
      } else stats.skipped++
      continue
    }
    if (out.reason === 'budget') {
      stats.budget_exhausted = true
      break
    }
    if (out.reason === 'disabled') {
      stats.skipped_run = 'disabled'
      break
    }
    if (out.reason === 'project_off') {
      stats.skipped++
      continue
    }
    throwIfAborted(ctx.signal)
    if (out.reason === 'invalid') {
      stats.invalid++
      await store(deps, c, { status: 'invalid', at: new Date().toISOString() })
      continue
    }
    // a provider failure: stop here, the next run waits out the backoff
    stats.errors++
    break
  }
  for (const [projectId, n] of perProject) await ctx.recordProjectRun(projectId, { judged: n })
  return stats
}

/** Write the judgement once: only while the row is open and unjudged and its link is still active. */
async function store(deps: ServerDeps, c: Candidate, judgement: Record<string, unknown>): Promise<boolean> {
  return withTx(deps.db, async (tx) => {
    const lock = await tx.execute(
      sql`SELECT 1 FROM project_links WHERE id = ${c.link_id} AND status = 'active' FOR SHARE`,
    )
    if (lock.rows.length === 0) return false
    const r = await tx.execute(sql`
      UPDATE link_suggestions SET judge = ${JSON.stringify(judgement)}::jsonb
      WHERE id = ${c.id} AND judge IS NULL AND state = 'open'
      RETURNING id`)
    return r.rows.length > 0
  })
}
