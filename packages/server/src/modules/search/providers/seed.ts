/**
 * `seedEmbeddingConfig`: the rows env needs, inserted at every startup (docs/design/embedding-providers.md
 * section 7.3, ADR-0066). Under the embedding-config advisory lock, in one transaction:
 *
 * 1. the built-in `local` provider and model (migration 0015 seeds them; a manual delete or an odd restore must
 *    not leave the instance without its default), and its `default_model_id` when it has none;
 * 2. each env-enabled provider (`openai`, `voyage`, `ollama`): `INSERT … ON CONFLICT DO NOTHING`; the reserved ids
 *    make a row of another kind under these ids impossible;
 * 3. each env model, when no row has its tag (`origin = 'env'`, values of `envModelProfile`): exactly 0.9.1's tag
 *    and prompts, so the upgrade re-embeds nothing and recall does not change;
 * 4. a fresh generation id when anything was inserted (and the generation row when it is missing).
 *
 * It never writes `default_model_id` of an env provider, never changes or demotes an existing row, and does not
 * depend on which replica runs it, so replicas with different env during a rolling deploy do not fight (the env
 * default is the registry's overlay). A step that cannot be done is a warning, never a startup failure; the
 * registry then marks the env provider `env_conflict` or serves the env model from memory.
 */
import { EMBEDDING_TAG_MAX, EMBEDDING_TAG_RE, modelNameIssue } from '@spoor/shared'
import { sql } from 'drizzle-orm'
import type { Logger } from 'pino'
import { type Db, type Tx, withTx } from '../../../lib/db.js'
import type { EmbeddingEnv } from './env.js'
import {
  bumpEmbeddingGeneration,
  EMBEDDING_CONFIG_LOCK,
  EMBEDDING_GENERATION_KEY,
  envModelRow,
  localModelRow,
  type ModelRow,
} from './registry.js'

export interface SeedResult {
  /** What was inserted: `provider:<id>`, `model:<tag>`, `generation`. */
  inserted: string[]
  /** Warnings: an env model whose tag another provider owns, or whose name a model row cannot hold. */
  conflicts: string[]
}

/** Take the embedding-config advisory lock for the rest of the transaction. */
export async function lockEmbeddingConfig(tx: Tx): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${EMBEDDING_CONFIG_LOCK}))`)
}

async function insertModel(tx: Tx, m: ModelRow): Promise<boolean> {
  const r = await tx.execute(sql`
    INSERT INTO embedding_models (provider_id, kind, tag, model, variant, dims, family, catalog_key, label,
                                  max_input_tokens, query_prefix, passage_prefix, options, origin)
    VALUES (${m.provider_id}, ${m.kind}, ${m.tag}, ${m.model}, ${m.variant}, ${m.dims}, ${m.family},
            ${m.catalog_key}, ${m.label}, ${m.max_input_tokens}, ${m.query_prefix}, ${m.passage_prefix},
            ${JSON.stringify(m.options)}::jsonb, ${m.origin})
    ON CONFLICT (tag) DO NOTHING
    RETURNING id`)
  return r.rows.length > 0
}

/** Why a model row cannot hold this env model (the CHECKs of migration 0015), or null. */
function rowIssue(m: ModelRow): string | null {
  const name = modelNameIssue(m.kind, m.model)
  if (name) return `model name: ${name}`
  if (!EMBEDDING_TAG_RE.test(m.tag) || m.tag.length > EMBEDDING_TAG_MAX) return 'the tag is not a valid tag'
  if (m.dims < 1 || m.dims > 2000) return 'dims must be 1 to 2000'
  return null
}

export async function seedEmbeddingConfig(
  db: Db,
  env: EmbeddingEnv,
  logger: Pick<Logger, 'info' | 'warn'>,
): Promise<SeedResult> {
  const conflicts: string[] = []
  try {
    const inserted = await withTx(db, async (tx) => {
      await lockEmbeddingConfig(tx)
      const done: string[] = []

      // 1. the built-in provider and model
      const local = localModelRow()
      const lp = await tx.execute(sql`
        INSERT INTO embedding_providers (id, kind, label) VALUES ('local', 'local', 'Built-in')
        ON CONFLICT DO NOTHING RETURNING id`)
      if (lp.rows.length > 0) done.push('provider:local')
      if (await insertModel(tx, local)) done.push(`model:${local.tag}`)
      const ld = await tx.execute(sql`
        UPDATE embedding_providers
        SET default_model_id = (SELECT id FROM embedding_models WHERE tag = ${local.tag} AND provider_id = 'local')
        WHERE id = 'local' AND default_model_id IS NULL
          AND EXISTS (SELECT 1 FROM embedding_models WHERE tag = ${local.tag} AND provider_id = 'local')
        RETURNING id`)
      if (ld.rows.length > 0) done.push('default:local')

      // 2 and 3. env providers and their env models
      for (const e of env.providers) {
        const p = await tx.execute(sql`
          INSERT INTO embedding_providers (id, kind) VALUES (${e.id}, ${e.kind})
          ON CONFLICT DO NOTHING RETURNING id`)
        if (p.rows.length > 0) done.push(`provider:${e.id}`)
        const row = envModelRow(e.id, e.model.model, e.model.dims)
        const issue = rowIssue(row)
        if (issue) {
          conflicts.push(
            `env model ${row.tag} of provider ${e.id} is not stored (${issue}); it is served from env`,
          )
          continue
        }
        const owner = await tx.execute<{ provider_id: string }>(
          sql`SELECT provider_id FROM embedding_models WHERE tag = ${row.tag}`,
        )
        const ownedBy = owner.rows[0]?.provider_id
        if (ownedBy !== undefined) {
          if (ownedBy !== e.id) {
            conflicts.push(`env model ${row.tag} of provider ${e.id}: the tag belongs to provider ${ownedBy}`)
          }
          continue
        }
        if (await insertModel(tx, row)) done.push(`model:${row.tag}`)
      }

      // 4. the generation id: created when missing, replaced when anything was inserted
      const g = await tx.execute(sql`
        INSERT INTO instance_settings (key, value)
        VALUES (${EMBEDDING_GENERATION_KEY}, jsonb_build_object('id', gen_random_uuid()::text))
        ON CONFLICT (key) DO NOTHING RETURNING key`)
      if (g.rows.length > 0) done.push('generation')
      else if (done.length > 0) await bumpEmbeddingGeneration(tx)
      return done
    })
    for (const c of conflicts) logger.warn({ code: 'env_conflict' }, c)
    if (inserted.length > 0) logger.info({ inserted }, 'embedding config seeded from env')
    return { inserted, conflicts }
  } catch (err) {
    // never a startup failure: the registry serves env models from memory when their rows are missing
    logger.warn(
      { err: (err as Error).message },
      'embedding config seed failed; env models are served from env',
    )
    return { inserted: [], conflicts: [...conflicts, 'seed failed'] }
  }
}
