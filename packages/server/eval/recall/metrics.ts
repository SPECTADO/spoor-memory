/**
 * Pure IR metrics of the recall eval (docs/design/search-and-digest.md, "Recall eval"). No database, no model.
 * A run is the ranked list of corpus keys a search returned for one query; labels are graded 1 to 3 (0 = not
 * listed). Hit@k, MRR and nDCG@10 are computed over positive queries only; negative queries have their own rate.
 */

export type Grade = 1 | 2 | 3

export interface QueryRun {
  id: string
  category: string
  /** Corpus keys, best first, without repeats. */
  ranked: readonly string[]
  /** Key to grade. Empty for a negative query. */
  relevant: Readonly<Record<string, Grade>>
}

export const HIT_KS = [1, 3, 5] as const
export const NDCG_K = 10

/** 1 when one of the first `k` results is relevant, else 0. */
export function hitAtK(
  ranked: readonly string[],
  relevant: Readonly<Record<string, number>>,
  k: number,
): number {
  return ranked.slice(0, k).some((key) => (relevant[key] ?? 0) > 0) ? 1 : 0
}

/** 1 / rank of the first relevant result; 0 when none is returned. */
export function reciprocalRank(
  ranked: readonly string[],
  relevant: Readonly<Record<string, number>>,
): number {
  const i = ranked.findIndex((key) => (relevant[key] ?? 0) > 0)
  return i < 0 ? 0 : 1 / (i + 1)
}

const gain = (grade: number) => 2 ** grade - 1
const discount = (i: number) => 1 / Math.log2(i + 2)

/** nDCG with gain 2^grade - 1 and discount 1 / log2(rank + 1); 0 when the query has no relevant item. */
export function ndcgAtK(
  ranked: readonly string[],
  relevant: Readonly<Record<string, number>>,
  k: number,
): number {
  const dcg = ranked.slice(0, k).reduce((sum, key, i) => sum + gain(relevant[key] ?? 0) * discount(i), 0)
  const ideal = Object.values(relevant)
    .filter((g) => g > 0)
    .sort((a, b) => b - a)
    .slice(0, k)
    .reduce((sum, g, i) => sum + gain(g) * discount(i), 0)
  return ideal === 0 ? 0 : dcg / ideal
}

/** The share of negative queries that returned at least one result (`returned` = how many results each gave). */
export function falsePositiveRate(returned: readonly number[]): number {
  return returned.length === 0 ? 0 : returned.filter((n) => n > 0).length / returned.length
}

export interface Scores {
  /** Positive queries counted. */
  n: number
  hit1: number
  hit3: number
  hit5: number
  mrr: number
  ndcg10: number
}

const mean = (xs: number[]) => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length)

/** Mean Hit@1/3/5, MRR and nDCG@10 of the positive runs (a run with no relevant item is skipped). */
export function scoreRuns(runs: readonly QueryRun[]): Scores {
  const pos = runs.filter((r) => Object.keys(r.relevant).length > 0)
  return {
    n: pos.length,
    hit1: mean(pos.map((r) => hitAtK(r.ranked, r.relevant, 1))),
    hit3: mean(pos.map((r) => hitAtK(r.ranked, r.relevant, 3))),
    hit5: mean(pos.map((r) => hitAtK(r.ranked, r.relevant, 5))),
    mrr: mean(pos.map((r) => reciprocalRank(r.ranked, r.relevant))),
    ndcg10: mean(pos.map((r) => ndcgAtK(r.ranked, r.relevant, NDCG_K))),
  }
}

/** `scoreRuns` per category (positive categories only), in first-seen order. */
export function scoreByCategory(runs: readonly QueryRun[]): Record<string, Scores> {
  const cats = [...new Set(runs.filter((r) => Object.keys(r.relevant).length > 0).map((r) => r.category))]
  return Object.fromEntries(cats.map((c) => [c, scoreRuns(runs.filter((r) => r.category === c))]))
}

/** Round to 4 places so results JSON diffs stay small. */
export const round4 = (n: number) => Math.round(n * 10_000) / 10_000
