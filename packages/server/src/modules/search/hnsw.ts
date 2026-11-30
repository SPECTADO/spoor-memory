/**
 * The partial expression HNSW index per model tag (search-and-digest.md section 3): created for a project's
 * model on project create and before a re-embed, dropped when no project uses the tag any more. Its own file so
 * the projects module can call it without importing the job functions.
 */
import { sql } from 'drizzle-orm'
import type { ServerDeps } from '../../lib/deps.js'
import { assertSafeDims, assertSafeTag } from './providers/util.js'
import { tagLiteral, vectorType } from './sql.js'

/** Create the tag's partial expression HNSW index if missing; an invalid leftover is dropped and recreated. */
export async function ensureHnswIndex(deps: ServerDeps, tag: string, dims: number): Promise<string> {
  assertSafeTag(tag)
  assertSafeDims(dims)
  const nameRes = await deps.db.execute<{ name: string }>(
    sql`SELECT 'chunks_hnsw_' || left(md5(${tag}), 12) AS name`,
  )
  const name = nameRes.rows[0]?.name as string
  const state = await deps.db.execute<{ valid: boolean }>(sql`
    SELECT ix.indisvalid AS valid FROM pg_class c JOIN pg_index ix ON ix.indexrelid = c.oid
    WHERE c.relname = ${name} AND c.relkind = 'i'`)
  const existing = state.rows[0]
  if (existing?.valid) return name
  if (existing && !existing.valid)
    await deps.db.execute(sql.raw(`DROP INDEX CONCURRENTLY IF EXISTS "${name}"`))
  // CONCURRENTLY cannot run inside a transaction: a single autocommit statement on the pool
  await deps.db.execute(
    sql`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${sql.raw(`"${name}"`)} ON chunks USING hnsw ((embedding::${vectorType(dims)}) vector_cosine_ops) WITH (m = 16, ef_construction = 64) WHERE model = ${tagLiteral(tag)}`,
  )
  return name
}

export async function dropHnswIndexIfUnused(deps: ServerDeps, tag: string): Promise<boolean> {
  assertSafeTag(tag)
  const used = await deps.db.execute(
    sql`SELECT 1 FROM projects WHERE embedding_model = ${tag} OR embedding_target = ${tag} LIMIT 1`,
  )
  if (used.rows.length > 0) return false
  const nameRes = await deps.db.execute<{ name: string }>(
    sql`SELECT 'chunks_hnsw_' || left(md5(${tag}), 12) AS name`,
  )
  const name = nameRes.rows[0]?.name as string
  await deps.db.execute(sql.raw(`DROP INDEX CONCURRENTLY IF EXISTS "${name}"`))
  return true
}
