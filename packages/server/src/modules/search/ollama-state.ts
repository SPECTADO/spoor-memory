/**
 * The two model states the Ollama manager sets (docs/design/embedding-providers.md sections 8.2 and 8.3,
 * ADR-0070), derived from stored rows so that every process sees the same state:
 *
 * - `model_changed`: the model row's `ollama_digest` differs from the digest the last probe of its provider
 *   listed for that name in `/api/tags` (an unreachable probe keeps the last list, so the state holds while
 *   Ollama is down). Embedding of the tag stops (no request is sent) until an admin accepts
 *   the new weights (`accept-digest` stores the new digest) or moves the projects to a new variant.
 * - `pulling`: the last probe reached the provider and did not list the model, and a pull of it is open
 *   (`queued` or `running`). Its chunks wait as pending instead of failing with `not_found`.
 *
 * The registry applies these in `readConfigRows` / `buildSnapshot`; the manager bumps the generation id when the
 * stored rows change what this function returns, so every process reloads.
 */
import { sql } from 'drizzle-orm'
import type { DbOrTx } from '../../lib/db.js'
import type { ModelRow, Unusable } from './providers/registry.js'

/** One `/api/tags` entry as `embedding_provider_status.models` stores it. */
export interface OllamaTagEntry {
  name: string
  size?: number | null
  digest?: string | null
  family?: string | null
  quantization?: string | null
}

/** What the states are derived from: each provider's last probe and the open pulls. */
export interface OllamaStateInput {
  /** provider id → the last probe (`reachable` and the tags it listed). */
  status: ReadonlyMap<string, { reachable: boolean; models: readonly OllamaTagEntry[] }>
  /** `pullKey(provider, model)` of every `queued` or `running` pull. */
  openPulls: ReadonlySet<string>
}

export const pullKey = (providerId: string, model: string): string => `${providerId}\n${model}`

/** The `/api/tags` entry of a model: its name, or the name with `:latest` when the model has no `:tag`. */
export function presentEntry(models: readonly OllamaTagEntry[], model: string): OllamaTagEntry | undefined {
  const latest = model.includes(':') ? null : `${model}:latest`
  return models.find((m) => m.name === model || (latest !== null && m.name === latest))
}

const DIGEST_RE = /^(sha256:)?[0-9a-f]{12,64}$/

/** A digest in the stored form (lower case, the `ollama_digest` CHECK), or null when it is not one. */
export function normalizeDigest(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const d = raw.trim().toLowerCase()
  return DIGEST_RE.test(d) ? d : null
}

/** Two digests name other weights. A short form (`/api/tags` may abbreviate) matches its full form's prefix. */
export function digestsDiffer(a: string, b: string): boolean {
  const x = a.replace(/^sha256:/, '')
  const y = b.replace(/^sha256:/, '')
  return x.length <= y.length ? !y.startsWith(x) : !x.startsWith(y)
}

/** The text of a `model_changed` state and health error (section 8.3). */
export function modelChangedText(model: string, providerId: string): string {
  return `The weights of ${model} changed on ${providerId}. Re-embed under a new variant, or accept the new weights.`
}

type StateModel = Pick<ModelRow, 'tag' | 'kind' | 'provider_id' | 'model' | 'ollama_digest' | 'enabled'>

/** Tag → `pulling` or `model_changed` for the enabled Ollama models the input says so for (pure). */
export function ollamaModelStates(
  models: Iterable<StateModel>,
  input: OllamaStateInput,
): Map<string, Unusable> {
  const out = new Map<string, Unusable>()
  for (const m of models) {
    if (m.kind !== 'ollama' || !m.enabled) continue
    const status = input.status.get(m.provider_id)
    if (!status) continue // never probed: nothing is known about the weights
    // the last listed digest, also while unreachable (an unreachable probe keeps the last list): a stop for
    // changed weights lasts until an admin accepts them, not until Ollama restarts
    const entry = presentEntry(status.models, m.model)
    const listed = normalizeDigest(entry?.digest)
    if (entry && m.ollama_digest && listed && digestsDiffer(m.ollama_digest, listed)) {
      out.set(m.tag, { kind: 'model_changed', message: modelChangedText(m.model, m.provider_id) })
    } else if (status.reachable && !entry && input.openPulls.has(pullKey(m.provider_id, m.model))) {
      out.set(m.tag, { kind: 'pulling', message: `${m.model} is being pulled on ${m.provider_id}` })
    }
  }
  return out
}

/** Read the probe rows and the open pulls, and derive the states of `models` (no query without Ollama models). */
export async function readOllamaStates(
  db: DbOrTx,
  models: readonly StateModel[],
): Promise<Map<string, Unusable>> {
  if (!models.some((m) => m.kind === 'ollama' && m.enabled)) return new Map()
  const status = await db.execute<{ provider_id: string; reachable: boolean; models: OllamaTagEntry[] }>(
    sql`SELECT s.provider_id, s.reachable, s.models FROM embedding_provider_status s
        JOIN embedding_providers p ON p.id = s.provider_id WHERE p.kind = 'ollama'`,
  )
  const pulls = await db.execute<{ provider_id: string; model: string }>(
    sql`SELECT provider_id, model FROM ollama_pulls WHERE status IN ('queued', 'running')`,
  )
  return ollamaModelStates(models, {
    status: new Map(
      status.rows.map((r) => [
        r.provider_id,
        { reachable: r.reachable, models: Array.isArray(r.models) ? r.models : [] },
      ]),
    ),
    openPulls: new Set(pulls.rows.map((r) => pullKey(r.provider_id, r.model))),
  })
}
