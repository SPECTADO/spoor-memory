/**
 * Which embedding model a project may use, checked where it is written (docs/design/embedding-providers.md
 * sections 6.3, 6.5 and 10.3, ADR-0068). Used by project create and PATCH, `_shared`, the transfer import and the
 * project restore.
 *
 * - **Assignable:** an enabled model on an enabled provider. States that only delay embedding (pulling, an
 *   unreadable key, an error, a changed digest) stay assignable; the registry lists those models too.
 * - **Validation miss refreshes first:** a model the snapshot does not know is looked up again after a synchronous
 *   reload (`forSettingsFresh`, `byTagFresh` of the dynamic registry) before the caller answers 400.
 * - **The database is the authority:** the project write takes `FOR SHARE` on the model row and its provider row
 *   (`lockAssignable`) in its own transaction, so a model cannot be disabled while another process assigns it:
 *   the disable takes `FOR UPDATE` on the same rows and checks the references after it got them.
 *
 * This file reads the registry through the `EmbeddingRegistry` port and duck-typed extras, so it imports neither
 * registry.ts nor the projects module.
 */
import { resolveProjectSettings } from '@spoor/shared'
import { sql } from 'drizzle-orm'
import type { Tx } from '../../lib/db.js'
import type { EmbeddingProvider, EmbeddingRegistry } from '../../ports.js'

/** The extras the dynamic registry has (registry.ts); a static test registry has none of them. */
interface FreshRegistry extends EmbeddingRegistry {
  forSettingsFresh?(stored: unknown): Promise<EmbeddingProvider | undefined>
  byTagFresh?(tag: string): Promise<EmbeddingProvider | undefined>
  env?: {
    readonly providers: readonly { readonly id: string; readonly model: { readonly tag: string } }[]
  }
}

/** The model stored settings resolve to, reloading once when the snapshot does not know it (section 6.5). */
export async function resolveModelFresh(
  registry: EmbeddingRegistry,
  stored: unknown,
): Promise<EmbeddingProvider | undefined> {
  const r = registry as FreshRegistry
  return r.forSettingsFresh ? r.forSettingsFresh(stored) : r.forSettings(stored)
}

/** An enabled model by tag, reloading once when the snapshot does not know it. */
export async function modelByTagFresh(
  registry: EmbeddingRegistry,
  tag: string,
): Promise<EmbeddingProvider | undefined> {
  const r = registry as FreshRegistry
  return r.byTagFresh ? r.byTagFresh(tag) : r.byTag(tag)
}

/**
 * The `settings.embedding` a project on this model stores: the provider only when the model is the provider's
 * default ("follow the provider default", section 10.3), else the provider and the pinned model.
 */
export function embeddingSettingsFor(
  registry: Pick<EmbeddingRegistry, 'byName'>,
  model: Pick<EmbeddingProvider, 'name' | 'tag'>,
): { provider: string; model?: string } {
  return registry.byName(model.name)?.tag === model.tag
    ? { provider: model.name }
    : { provider: model.name, model: model.tag }
}

/**
 * Take `FOR SHARE` on the model row of `tag` and its provider row for the rest of the transaction, and say
 * whether a project may be written onto it. A tag without a stored row (an env model served from memory, a
 * static test registry) is the snapshot's to decide: true here. Env forces its provider and its model enabled
 * (the overlay of section 7.2), whatever the stored flags say.
 */
export async function lockAssignable(tx: Tx, registry: EmbeddingRegistry, tag: string): Promise<boolean> {
  const r = await tx.execute<{ provider_id: string; model_enabled: boolean; provider_enabled: boolean }>(sql`
    SELECT m.provider_id, m.enabled AS model_enabled, p.enabled AS provider_enabled
    FROM embedding_models m JOIN embedding_providers p ON p.id = m.provider_id
    WHERE m.tag = ${tag}
    FOR SHARE OF m, p`)
  const row = r.rows[0]
  if (!row) return true
  const env = (registry as FreshRegistry).env?.providers ?? []
  const providerOk =
    row.provider_enabled || row.provider_id === 'local' || env.some((e) => e.id === row.provider_id)
  const modelOk = row.model_enabled || env.some((e) => e.model.tag === tag)
  return providerOk && modelOk
}

/** The issue path of a settings object that names no assignable model. */
export function embeddingIssuePath(stored: unknown): string {
  return resolveProjectSettings(stored).embedding.model !== undefined
    ? 'settings.embedding.model'
    : 'settings.embedding.provider'
}
