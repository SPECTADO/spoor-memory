/**
 * The Ollama manager (docs/design/embedding-providers.md section 8, ADR-0070). It works for every enabled
 * provider of kind `ollama` in the registry's snapshot:
 *
 * - **Probe** (`probe`, `probeAll`): `GET /api/version`, `/api/tags`, `/api/ps` (5 s each, 1 MiB cap), upserted
 *   into `embedding_provider_status`. Then the digest check of every stored model row of the provider: a row
 *   without `ollama_digest` adopts the listed one (its first sighting, which is also when `/api/show` checks the
 *   model), a row whose digest differs becomes `model_changed` (section 8.3).
 * - **Pulls** (`queuePull`, `requestPull`, `autoPull`, `runPulls`): rows in `ollama_pulls`, one open row per
 *   model (the unique index), one running pull per provider. The `ollama-pull` job streams `POST /api/pull`
 *   NDJSON, sums the per-layer progress, writes it at most every 2 s with a heartbeat, and fails after 120 s
 *   without a line. A stale `running` row (no heartbeat for 2 minutes) is queued again by the next run; process
 *   startup never touches pull rows.
 * - **Auto-pull** (reasons `startup`, `probe`, `not_found`): only on a provider with `auto_pull`, at most one per
 *   model per hour, and never after 3 failed auto pulls in a row (counted since the last manual or `enable` pull,
 *   request-relevant change of the provider, or creation of the model row). Every limit is read from the table,
 *   so it holds across replicas.
 * - **States**: `pulling` and `model_changed` are derived from these rows (ollama-state.ts). When what the rows
 *   say differs from this process's snapshot, the manager replaces the generation id and reloads, so every
 *   process applies the same state. A `model_changed` tag sends no request until an admin accepts the new
 *   weights (`acceptDigest`, audited `embedding.model.accept_digest`) or moves its projects to a new variant.
 *
 * Non-Ollama providers are never probed: a test call can cost money.
 */
import { trimEndChar } from '@spoor/shared'
import { sql } from 'drizzle-orm'
import type { Logger } from 'pino'
import { systemActor, webActor, writeAudit } from '../../lib/audit.js'
import { type Db, withTx } from '../../lib/db.js'
import { ApiError } from '../../lib/errors.js'
import { type Secrets, SecretUnavailable } from '../../lib/secrets.js'
import type { BatchContext, EmbeddingRegistry, JobStats, JobsPort } from '../../ports.js'
import type { UserContext } from '../auth/index.js'
import type { EmbeddingHealth } from './health.js'
import {
  digestsDiffer,
  modelChangedText,
  normalizeDigest,
  type OllamaTagEntry,
  presentEntry,
  readOllamaStates,
} from './ollama-state.js'
import {
  classifyNetwork,
  ERROR_TEXT_MAX,
  isProviderError,
  ProviderError,
  sanitizeProviderText,
} from './providers/errors.js'
import {
  assertOutboundUrl,
  LIST_BODY_CAP,
  type LookupFn,
  PULL_LINE_CAP,
  readCappedJson,
} from './providers/http.js'
import {
  bumpEmbeddingGeneration,
  type EffectiveProvider,
  isDynamicRegistry,
  type ModelRow,
  secretBinding,
} from './providers/registry.js'
import { lockEmbeddingConfig } from './providers/seed.js'
import { type FetchFn, httpError } from './providers/util.js'
import { textArray } from './sql.js'

/** The text of the test embed of a model that waited for its pull (the config service's test text). */
const PULLED_TEST_TEXT = 'Spoor embedding test.'

export type PullReason = 'startup' | 'probe' | 'enable' | 'manual' | 'not_found'
export type PullStatus = 'queued' | 'running' | 'done' | 'failed'

/** The reasons the auto-pull limits apply to. */
export const AUTO_PULL_REASONS: readonly PullReason[] = ['startup', 'probe', 'not_found']
/** After this many failed auto pulls of a model in a row, auto-pull stops for it. */
export const AUTO_PULL_FAILURES_MAX = 3

/** Design constants of section 8 (tests shorten them). */
export interface OllamaTimings {
  /** Per probe request (section 8.1). */
  probeMs: number
  /** A pull fails after this long without a stream line (section 8.2). */
  pullIdleMs: number
  /** Progress and heartbeat writes at most this often. */
  progressEveryMs: number
  /** `/api/show` and the post-pull test embed. */
  showMs: number
}

export const OLLAMA_TIMINGS: OllamaTimings = {
  probeMs: 5_000,
  pullIdleMs: 120_000,
  progressEveryMs: 2_000,
  showMs: 30_000,
}

/** A `running` pull without a heartbeat for this long is queued again (section 8.2). */
export const PULL_STALE_INTERVAL = '2 minutes'

/** A row of `ollama_pulls`. */
export type PullRow = {
  id: string
  provider_id: string
  model: string
  reason: PullReason
  status: PullStatus
  status_text: string | null
  total: number | null
  completed: number | null
  error: string | null
  holder: string | null
  created_at: string
  started_at: string | null
  finished_at: string | null
}

/** `PullJson` of api/embedding.ts. */
export function pullJson(r: PullRow) {
  return {
    id: r.id,
    provider: r.provider_id,
    model: r.model,
    reason: r.reason,
    status: r.status,
    status_text: r.status_text,
    total: r.total === null ? null : Number(r.total),
    completed: r.completed === null ? null : Number(r.completed),
    error: r.error,
    created_at: new Date(r.created_at).toISOString(),
    started_at: r.started_at === null ? null : new Date(r.started_at).toISOString(),
    finished_at: r.finished_at === null ? null : new Date(r.finished_at).toISOString(),
  }
}

export interface ProbeResult {
  providerId: string
  reachable: boolean
  /** Reachability differs from the stored row before this probe (or there was none). */
  reachabilityChanged: boolean
  version: string | null
  models: OllamaTagEntry[]
  /** Enabled models of the provider that `/api/tags` does not list. */
  missing: string[]
  /** Tags whose digest differs from the stored one (newly or still). */
  changed: string[]
  error: string | null
}

export interface OllamaManagerOptions {
  db: Db
  logger: Pick<Logger, 'info' | 'warn' | 'debug'>
  registry: EmbeddingRegistry
  secrets: Secrets
  /** Model health (errors of pulls, `/api/show` and digests; the inline cache dropped after a reset). */
  health?: Pick<EmbeddingHealth, 'note' | 'invalidate'>
  /** Nudges `ollama-pull` and `embed-pending`. */
  jobs?: JobsPort
  /** The `holder` of a running pull (the scheduler's instance id). */
  holder?: string
  fetch?: FetchFn
  lookup?: LookupFn
  timings?: Partial<OllamaTimings>
}

/** The pull job's context: the batch contract plus the scheduler's `markWork`. */
export type PullJobContext = BatchContext & { markWork?: () => Promise<void> }

interface Target {
  provider: EffectiveProvider
  baseUrl: string
  secret: string | null
  autoPull: boolean
}

/** A stored model row of a provider (env models without a stored row have no digest to keep). */
type StoredModel = Pick<
  ModelRow,
  'id' | 'tag' | 'model' | 'dims' | 'options' | 'ollama_digest' | 'enabled' | 'provider_id'
>

/** Strip control characters and cut a stream `status` to the column's 120 characters. */
function statusText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
  const t = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim()
  return t ? t.slice(0, 120) : null
}

const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null

export class OllamaManager {
  readonly #db: Db
  readonly #log: OllamaManagerOptions['logger']
  readonly #registry: EmbeddingRegistry
  readonly #secrets: Secrets
  readonly #health: OllamaManagerOptions['health']
  readonly #jobs: JobsPort | undefined
  readonly #holder: string
  readonly #fetch: FetchFn
  readonly #lookup: LookupFn | undefined
  readonly #t: OllamaTimings

  constructor(opts: OllamaManagerOptions) {
    this.#db = opts.db
    this.#log = opts.logger
    this.#registry = opts.registry
    this.#secrets = opts.secrets
    this.#health = opts.health
    this.#jobs = opts.jobs
    this.#holder = opts.holder ?? `pid:${process.pid}`
    this.#fetch = opts.fetch ?? ((url, init) => fetch(url, init))
    this.#lookup = opts.lookup
    this.#t = { ...OLLAMA_TIMINGS, ...opts.timings }
  }

  // ---- targets ------------------------------------------------------------------------------------------

  /** The enabled Ollama providers of the current snapshot (none with a static registry). */
  #targets(): Target[] {
    if (!isDynamicRegistry(this.#registry)) return []
    const out: Target[] = []
    for (const p of this.#registry.snapshot.providers.values()) {
      if (p.kind !== 'ollama' || !p.enabled || !p.config.base_url) continue
      const secret = this.#secretOf(p)
      out.push({
        provider: p,
        baseUrl: trimEndChar(p.config.base_url, '/'),
        secret,
        // default on, off when a bearer key is set (section 8.2); env and the stored config win
        autoPull: p.config.auto_pull ?? p.secretSource === null,
      })
    }
    return out
  }

  #target(providerId: string): Target | undefined {
    return this.#targets().find((t) => t.provider.id === providerId)
  }

  /** The provider's bearer key: env first, else the stored one when it opens; null otherwise. */
  #secretOf(p: EffectiveProvider): string | null {
    if (!isDynamicRegistry(this.#registry)) return null
    if (p.secretSource === 'env')
      return this.#registry.env.providers.find((e) => e.id === p.id)?.secret() ?? null
    if (!p.secretEnc) return null
    const binding = secretBinding(p)
    if (!binding) return null
    const opened = this.#secrets.open(binding, p.secretEnc)
    return opened instanceof SecretUnavailable ? null : opened
  }

  /** The enabled model rows of a provider in the snapshot. */
  #enabledModels(providerId: string): ModelRow[] {
    if (!isDynamicRegistry(this.#registry)) return []
    return [...this.#registry.snapshot.models.values()].filter(
      (m) => m.provider_id === providerId && m.enabled,
    )
  }

  // ---- HTTP -----------------------------------------------------------------------------------------------

  #sanitize(t: Target, text: string): string {
    return sanitizeProviderText(text, {
      secrets: [t.secret],
      baseUrl: t.baseUrl,
      providerId: t.provider.id,
    })
  }

  async #send(
    t: Target,
    path: string,
    init: { method: 'GET' | 'POST'; body?: unknown; signal: AbortSignal },
  ): Promise<Response> {
    await assertOutboundUrl(t.baseUrl, {
      withSecret: t.secret !== null,
      allowPlainHttp: t.provider.config.allow_plain_http === true,
      resolve: true,
      lookup: this.#lookup,
    })
    const headers: Record<string, string> = {}
    if (init.body !== undefined) headers['content-type'] = 'application/json'
    if (t.secret !== null) headers.authorization = `Bearer ${t.secret}`
    let res: Response
    try {
      res = await this.#fetch(`${t.baseUrl}${path}`, {
        method: init.method,
        headers,
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        signal: init.signal,
        redirect: 'error',
      })
    } catch (err) {
      throw classifyNetwork(err)
    }
    if (!res.ok) {
      throw await httpError(res, { secrets: [t.secret], baseUrl: t.baseUrl, providerId: t.provider.id })
    }
    return res
  }

  async #getJson(t: Target, path: string, signal?: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.timeout(this.#t.probeMs)
    const s = signal ? AbortSignal.any([signal, timeout]) : timeout
    try {
      const res = await this.#send(t, path, { method: 'GET', signal: s })
      return await readCappedJson(res, LIST_BODY_CAP)
    } catch (err) {
      throw classifyNetwork(err, this.#t.probeMs)
    }
  }

  // ---- probe (section 8.1) --------------------------------------------------------------------------------

  /** Probe every enabled Ollama provider, then auto-pull missing models (`reason`) and sync the states. */
  async probeAll(
    reason: 'startup' | 'probe',
    signal?: AbortSignal,
  ): Promise<{ results: ProbeResult[]; queued: number }> {
    const results: ProbeResult[] = []
    let queued = 0
    for (const t of this.#targets()) {
      signal?.throwIfAborted()
      const r = await this.#probeTarget(t, signal)
      results.push(r)
      if (r.reachable && t.autoPull) {
        for (const model of r.missing) {
          if (await this.autoPull(t.provider.id, model, reason)) queued++
        }
      }
    }
    await this.syncStates()
    if (queued > 0) this.#jobs?.enqueue('ollama-pull')
    return { results, queued }
  }

  /** "Check now": probe one provider (kind `ollama`), then sync the states. */
  async probe(providerId: string, signal?: AbortSignal): Promise<ProbeResult> {
    const t = this.#target(providerId)
    if (!t) throw new ApiError('not_found', { message: 'No such enabled Ollama provider.' })
    const r = await this.#probeTarget(t, signal)
    await this.syncStates()
    return r
  }

  async #probeTarget(t: Target, signal?: AbortSignal): Promise<ProbeResult> {
    const id = t.provider.id
    const before = await this.#db.execute<{ reachable: boolean }>(
      sql`SELECT reachable FROM embedding_provider_status WHERE provider_id = ${id}`,
    )
    const wasReachable = before.rows[0]?.reachable
    let version: string | null = null
    let error: string | null = null
    let models: OllamaTagEntry[] | null = null
    let loaded: unknown[] = []
    try {
      const v = (await this.#getJson(t, '/api/version', signal)) as { version?: unknown } | null
      version = typeof v?.version === 'string' ? v.version.slice(0, 40) : null
    } catch (err) {
      error = this.#errorText(t, err)
    }
    const reachable = error === null
    if (reachable) {
      try {
        models = this.#tags(await this.#getJson(t, '/api/tags', signal))
      } catch (err) {
        error = this.#errorText(t, err)
      }
      try {
        loaded = this.#ps(await this.#getJson(t, '/api/ps', signal))
      } catch {
        loaded = [] // `/api/ps` is informational only
      }
    }
    await this.#writeStatus(id, { reachable, version, models, loaded, error })
    if (wasReachable !== reachable) {
      this.#log.info({ provider: id, reachable }, reachable ? 'ollama reachable' : 'ollama unreachable')
    }
    const listed = models ?? []
    const enabled = this.#enabledModels(id)
    const missing =
      reachable && models !== null
        ? [...new Set(enabled.filter((m) => !presentEntry(listed, m.model)).map((m) => m.model))]
        : []
    const changed = reachable && models !== null ? await this.#checkDigests(t, listed) : []
    return {
      providerId: id,
      reachable,
      reachabilityChanged: wasReachable !== reachable,
      version,
      models: listed,
      missing,
      changed,
      error,
    }
  }

  #errorText(t: Target, err: unknown): string {
    const e = isProviderError(err) ? err : classifyNetwork(err)
    return this.#sanitize(t, e.message).slice(0, ERROR_TEXT_MAX)
  }

  #tags(body: unknown): OllamaTagEntry[] {
    const list = (body as { models?: unknown } | null)?.models
    if (!Array.isArray(list)) throw new ProviderError('bad_response', '/api/tags has no model list')
    const out: OllamaTagEntry[] = []
    for (const raw of list.slice(0, 500)) {
      const m = raw as Record<string, unknown>
      if (typeof m?.name !== 'string') continue
      const details = (m.details ?? {}) as Record<string, unknown>
      out.push({
        name: m.name.slice(0, 200),
        size: num(m.size),
        digest: normalizeDigest(m.digest),
        family: typeof details.family === 'string' ? details.family.slice(0, 80) : null,
        quantization:
          typeof details.quantization_level === 'string' ? details.quantization_level.slice(0, 40) : null,
      })
    }
    return out
  }

  #ps(body: unknown): unknown[] {
    const list = (body as { models?: unknown } | null)?.models
    if (!Array.isArray(list)) return []
    return list.slice(0, 500).flatMap((raw) => {
      const m = raw as Record<string, unknown>
      if (typeof m?.name !== 'string') return []
      return [
        {
          name: m.name.slice(0, 200),
          size_vram: num(m.size_vram) ?? 0,
          expires_at: typeof m.expires_at === 'string' ? m.expires_at.slice(0, 40) : null,
          context_length: num(m.context_length),
        },
      ]
    })
  }

  /** Upsert the probe row; an unreachable probe keeps the last lists (the UI still shows them). */
  async #writeStatus(
    id: string,
    s: {
      reachable: boolean
      version: string | null
      models: OllamaTagEntry[] | null
      loaded: unknown[]
      error: string | null
    },
  ): Promise<void> {
    const models = s.models === null ? null : JSON.stringify(s.models)
    await this.#db.execute(sql`
      INSERT INTO embedding_provider_status (provider_id, checked_at, reachable, version, models, loaded, error)
      SELECT ${id}, now(), ${s.reachable}, ${s.version}, coalesce(${models}::jsonb, '[]'::jsonb),
             ${JSON.stringify(s.loaded)}::jsonb, ${s.error}
      WHERE EXISTS (SELECT 1 FROM embedding_providers WHERE id = ${id})
      ON CONFLICT (provider_id) DO UPDATE SET
        checked_at = now(), reachable = EXCLUDED.reachable,
        version = coalesce(EXCLUDED.version, embedding_provider_status.version),
        models = CASE WHEN ${models}::jsonb IS NULL THEN embedding_provider_status.models ELSE EXCLUDED.models END,
        loaded = CASE WHEN ${s.reachable} THEN EXCLUDED.loaded ELSE embedding_provider_status.loaded END,
        error = EXCLUDED.error`)
  }

  /** The stored model rows of a provider, read fresh (digests change outside the snapshot's view). */
  async #storedModels(providerId: string, model?: string): Promise<StoredModel[]> {
    const r = await this.#db.execute<StoredModel>(sql`
      SELECT id::text AS id, tag, model, dims, options, ollama_digest, enabled, provider_id
      FROM embedding_models
      WHERE provider_id = ${providerId} AND kind = 'ollama' AND enabled
        ${model === undefined ? sql`` : sql`AND model = ${model}`}
      ORDER BY tag`)
    return r.rows.map((m) => ({ ...m, dims: Number(m.dims) }))
  }

  /**
   * Section 8.3: a row without a digest adopts the listed one (then `/api/show` checks the model); a row whose
   * digest differs gets a `model_changed` health error. Returns the changed tags.
   */
  async #checkDigests(t: Target, listed: OllamaTagEntry[]): Promise<string[]> {
    const changed: string[] = []
    const adopted: StoredModel[] = []
    for (const m of await this.#storedModels(t.provider.id)) {
      const digest = normalizeDigest(presentEntry(listed, m.model)?.digest)
      if (!digest) continue
      if (m.ollama_digest === null) {
        adopted.push(m)
      } else if (digestsDiffer(m.ollama_digest, digest)) {
        changed.push(m.tag)
        const text = modelChangedText(m.model, t.provider.id)
        await this.#health?.note(m.tag, new ProviderError('model_changed', text), 'model')
        this.#log.warn(
          { provider: t.provider.id, tag: m.tag },
          'ollama model weights changed; embedding stopped',
        )
      }
    }
    if (adopted.length > 0) {
      await withTx(this.#db, async (tx) => {
        await lockEmbeddingConfig(tx)
        for (const m of adopted) {
          const digest = normalizeDigest(presentEntry(listed, m.model)?.digest)
          await tx.execute(sql`
            UPDATE embedding_models SET ollama_digest = ${digest}
            WHERE id = ${m.id}::uuid AND ollama_digest IS NULL`)
        }
        await bumpEmbeddingGeneration(tx)
      })
      await this.#reload()
      for (const m of adopted) await this.#show(t, m)
    }
    return changed
  }

  /**
   * `POST /api/show`: the model has the `embedding` capability, and `<arch>.embedding_length` equals its dims
   * unless the width is sent with each request. A mismatch is a health error on the model. Never throws.
   */
  async #show(t: Target, m: StoredModel): Promise<'ok' | 'mismatch' | 'unknown'> {
    try {
      const res = await this.#send(t, '/api/show', {
        method: 'POST',
        body: { model: m.model },
        signal: AbortSignal.timeout(this.#t.showMs),
      })
      const body = (await readCappedJson(res, LIST_BODY_CAP)) as {
        capabilities?: unknown
        model_info?: Record<string, unknown>
      } | null
      const caps = body?.capabilities
      if (Array.isArray(caps) && !caps.includes('embedding')) {
        const err = new ProviderError('bad_input', `Ollama says ${m.model} is not an embedding model`)
        await this.#health?.note(m.tag, err, 'model')
        return 'mismatch'
      }
      const info = body?.model_info ?? {}
      const arch = info['general.architecture']
      const width = typeof arch === 'string' ? info[`${arch}.embedding_length`] : undefined
      const sendsWidth = (m.options as { send_dimensions?: unknown }).send_dimensions === true
      if (typeof width === 'number' && width !== m.dims && !sendsWidth) {
        const err = new ProviderError(
          'dims_mismatch',
          `Ollama reports width ${width} for ${m.model}, the model is set to ${m.dims}`,
        )
        await this.#health?.note(m.tag, err, 'model')
        return 'mismatch'
      }
      return typeof width === 'number' ? 'ok' : 'unknown'
    } catch (err) {
      this.#log.debug({ provider: t.provider.id, err: this.#errorText(t, err) }, 'ollama /api/show failed')
      return 'unknown'
    }
  }

  // ---- states -----------------------------------------------------------------------------------------------

  /**
   * When the stored rows give a tag another `pulling` / `model_changed` state than this process's snapshot,
   * replace the generation id and reload (every other process reloads at its next check). A state of higher
   * precedence (secret unavailable, disabled) is left alone. Returns true when it bumped.
   */
  async syncStates(): Promise<boolean> {
    const registry = this.#registry
    if (!isDynamicRegistry(registry)) return false
    const snap = registry.snapshot
    const stored = await this.#db.execute<
      Pick<ModelRow, 'id' | 'tag' | 'kind' | 'provider_id' | 'model' | 'ollama_digest' | 'enabled'>
    >(sql`
      SELECT id::text AS id, tag, kind, provider_id, model, ollama_digest, enabled
      FROM embedding_models WHERE kind = 'ollama' AND enabled`)
    const want = await readOllamaStates(this.#db, stored.rows)
    const tags = new Set(stored.rows.map((m) => m.tag))
    let differs = false
    for (const tag of tags) {
      const have = snap.unusable.get(tag)?.kind
      const next = want.get(tag)?.kind
      const managed = have === 'pulling' || have === 'model_changed'
      if (managed ? have !== next : next !== undefined && have === undefined && snap.byTag.has(tag)) {
        differs = true
        break
      }
    }
    if (!differs) return false
    await bumpEmbeddingGeneration(this.#db)
    await this.#reload()
    return true
  }

  async #reload(): Promise<void> {
    if (!isDynamicRegistry(this.#registry)) return
    await this.#registry.reload().catch((err: unknown) => {
      this.#log.warn({ err: (err as Error).message }, 'embedding config reload failed after an Ollama change')
    })
  }

  // ---- pulls (section 8.2) ----------------------------------------------------------------------------------

  /**
   * Queue a pull of a model configured on the provider (an enabled model row). A second request for a model with
   * an open pull returns the open row (`created: false`). 404 for a provider that is not an enabled Ollama
   * provider, 400 for a model it does not configure.
   */
  async queuePull(
    providerId: string,
    model: string,
    reason: PullReason,
    opts: { requestedBy?: string | null } = {},
  ): Promise<{ pull: PullRow; created: boolean }> {
    const t = this.#target(providerId)
    if (!t) throw new ApiError('not_found', { message: 'No such enabled Ollama provider.' })
    if (!this.#enabledModels(providerId).some((m) => m.model === model)) {
      throw new ApiError('invalid_input', {
        message: 'Only a model configured on the provider can be pulled.',
        details: { issues: [{ path: 'model', message: 'not an enabled model of this provider' }] },
      })
    }
    const out = await this.#insertPull(providerId, model, reason, opts.requestedBy ?? null)
    if (out.created) {
      this.#log.info({ provider: providerId, model, reason }, 'ollama pull queued')
      this.#jobs?.enqueue('ollama-pull')
      await this.syncStates().catch(() => false)
    }
    return out
  }

  /** "Pull again" (`POST …/providers/:id/pulls`): a manual pull, audited `embedding.pull`. */
  async requestPull(
    ctx: UserContext,
    providerId: string,
    model: string,
  ): Promise<{ pull: PullRow; created: boolean }> {
    const out = await this.queuePull(providerId, model, 'manual', { requestedBy: ctx.user.id })
    if (out.created) {
      await writeAudit(this.#db, webActor(ctx), {
        action: 'embedding.pull',
        summary: `${ctx.user.email} asked provider ${providerId} to pull ${model}`,
        data: { provider: providerId, model },
      })
    }
    return out
  }

  async #insertPull(
    providerId: string,
    model: string,
    reason: PullReason,
    requestedBy: string | null,
  ): Promise<{ pull: PullRow; created: boolean }> {
    const ins = await this.#db.execute<PullRow>(sql`
      INSERT INTO ollama_pulls (provider_id, model, reason, requested_by)
      VALUES (${providerId}, ${model}, ${reason}, ${requestedBy}::uuid)
      ON CONFLICT (provider_id, model) WHERE status IN ('queued', 'running') DO NOTHING
      RETURNING *`)
    const created = ins.rows[0]
    if (created) return { pull: created, created: true }
    const open = await this.#db.execute<PullRow>(sql`
      SELECT * FROM ollama_pulls
      WHERE provider_id = ${providerId} AND model = ${model} AND status IN ('queued', 'running')`)
    const row = open.rows[0]
    if (row) return { pull: row, created: false }
    return this.#insertPull(providerId, model, reason, requestedBy) // it finished in between
  }

  /**
   * The auto-pull limits of a model (section 8.2), read from the table: an auto pull in the last hour, and
   * whether the last 3 auto pulls failed since the latest of: a manual or `enable` pull, a request-relevant
   * change of the provider (`config_changed_at`, not `updated_at`: a label or default edit does not count), the
   * model row's creation (its identity never changes, ADR-0068).
   */
  async autoPullLimits(
    providerId: string,
    model: string,
  ): Promise<{ recent: boolean; stopped: boolean; lastError: string | null }> {
    const auto = textArray([...AUTO_PULL_REASONS])
    const r = await this.#db.execute<{ recent: boolean; failed: number; last_error: string | null }>(sql`
      WITH since AS (
        SELECT greatest(
          coalesce((SELECT max(created_at) FROM ollama_pulls
                    WHERE provider_id = ${providerId} AND model = ${model} AND reason IN ('manual', 'enable')),
                   '-infinity'),
          coalesce((SELECT config_changed_at FROM embedding_providers WHERE id = ${providerId}), '-infinity'),
          coalesce((SELECT max(created_at) FROM embedding_models
                    WHERE provider_id = ${providerId} AND model = ${model}), '-infinity')) AS t),
      last AS (
        SELECT status, error FROM ollama_pulls, since
        WHERE provider_id = ${providerId} AND model = ${model} AND reason = ANY(${auto})
          AND created_at > since.t
        ORDER BY created_at DESC, id DESC LIMIT ${AUTO_PULL_FAILURES_MAX})
      SELECT
        EXISTS (SELECT 1 FROM ollama_pulls
                WHERE provider_id = ${providerId} AND model = ${model} AND reason = ANY(${auto})
                  AND created_at > now() - interval '1 hour') AS recent,
        (SELECT count(*) FROM last WHERE status = 'failed')::int AS failed,
        (SELECT error FROM last WHERE status = 'failed' LIMIT 1) AS last_error`)
    const row = r.rows[0]
    return {
      recent: row?.recent === true,
      stopped: Number(row?.failed ?? 0) >= AUTO_PULL_FAILURES_MAX,
      lastError: row?.last_error ?? null,
    }
  }

  /** Model names of the provider whose auto-pull stopped after 3 failures in a row (`OllamaProviderJson`). */
  async autoPullStopped(providerId: string): Promise<string[]> {
    const out: string[] = []
    for (const model of new Set(this.#enabledModels(providerId).map((m) => m.model))) {
      if ((await this.autoPullLimits(providerId, model)).stopped) out.push(model)
    }
    return out
  }

  /**
   * Queue an automatic pull when the provider has `auto_pull` and the limits allow it. Returns true when a new
   * row was queued. Never throws for a model that is not configured (false).
   */
  async autoPull(
    providerId: string,
    model: string,
    reason: 'startup' | 'probe' | 'not_found',
  ): Promise<boolean> {
    const t = this.#target(providerId)
    if (!t?.autoPull) return false
    if (!this.#enabledModels(providerId).some((m) => m.model === model)) return false
    const limits = await this.autoPullLimits(providerId, model)
    if (limits.recent) return false
    if (limits.stopped) {
      this.#log.debug({ provider: providerId, model }, 'ollama auto-pull stopped after 3 failures')
      return false
    }
    return (await this.queuePull(providerId, model, reason)).created
  }

  /** embed-pending got `not_found` from an Ollama model: an automatic pull (fire and forget). */
  onNotFound(providerId: string, model: string): void {
    void this.autoPull(providerId, model, 'not_found').catch((err: unknown) => {
      this.#log.warn({ provider: providerId, model, err: (err as Error).message }, 'ollama auto-pull failed')
    })
  }

  /** A model was stored before it was pulled (the config service's test embed got `not_found`). */
  onModelNeedsPull(providerId: string, model: string): void {
    void this.queuePull(providerId, model, 'enable').catch((err: unknown) => {
      this.#log.warn({ provider: providerId, model, err: (err as Error).message }, 'ollama pull not queued')
    })
  }

  /**
   * A model was enabled again (section 6.4): when the last probe of its provider does not list it (or there is
   * none yet), queue an `enable` pull, which also sets `pulling` (section 8.2); when it is listed, run the
   * `/api/show` check. Returns true when a pull of the model is open afterwards. Never throws.
   */
  async onModelEnabled(providerId: string, model: string, tag: string): Promise<boolean> {
    try {
      const t = this.#target(providerId)
      if (!t) return false
      const r = await this.#db.execute<{ models: OllamaTagEntry[] | null }>(
        sql`SELECT models FROM embedding_provider_status WHERE provider_id = ${providerId}`,
      )
      const listed = r.rows[0]?.models
      if (!Array.isArray(listed) || !presentEntry(listed, model)) {
        await this.queuePull(providerId, model, 'enable')
        return true
      }
      const stored = (await this.#storedModels(providerId, model)).find((m) => m.tag === tag)
      if (stored) await this.#show(t, stored)
      return false
    } catch (err) {
      this.#log.warn(
        { provider: providerId, model, err: (err as Error).message },
        'ollama enable check failed',
      )
      return false
    }
  }

  /** The newest 50 pulls (`GET /embedding/pulls`). */
  async listPulls(
    filter: { provider?: string; status?: PullStatus; open?: boolean } = {},
  ): Promise<PullRow[]> {
    const r = await this.#db.execute<PullRow>(sql`
      SELECT * FROM ollama_pulls
      WHERE true
        ${filter.provider === undefined ? sql`` : sql`AND provider_id = ${filter.provider}`}
        ${filter.status === undefined ? sql`` : sql`AND status = ${filter.status}`}
        ${openFilter(filter.open)}
      ORDER BY created_at DESC, id DESC LIMIT 50`)
    return r.rows
  }

  /**
   * The `ollama-pull` job: queue stale `running` rows again, then per provider run the oldest queued pull, one
   * at a time, until none is left or the job stops. Pulls of different providers run side by side.
   */
  async runPulls(ctx: PullJobContext): Promise<JobStats> {
    const stats = { requeued: 0, pulled: 0, failed: 0, stopped: 0 }
    const stale = await this.#db.execute(sql`
      UPDATE ollama_pulls SET status = 'queued', holder = NULL
      WHERE status = 'running'
        AND coalesce(progress_at, started_at, created_at) < now() - ${PULL_STALE_INTERVAL}::interval`)
    stats.requeued = stale.rowCount ?? 0
    if (stats.requeued > 0) {
      await ctx.markWork?.()
      this.#log.warn({ pulls: stats.requeued }, 'stale ollama pulls queued again')
    }
    let marked = stats.requeued > 0
    const mark = async () => {
      if (marked) return
      marked = true
      await ctx.markWork?.()
    }
    await Promise.all(
      this.#targets().map(async (t) => {
        while (!ctx.signal.aborted) {
          const row = await this.#claim(t.provider.id)
          if (!row) return
          await mark()
          const outcome = await this.#pull(ctx, t, row)
          stats[outcome]++
          if (outcome === 'stopped') return
        }
      }),
    )
    ctx.signal.throwIfAborted()
    return stats
  }

  /** Take the oldest queued pull of a provider that has no running one. */
  async #claim(providerId: string): Promise<PullRow | null> {
    const r = await this.#db.execute<PullRow>(sql`
      UPDATE ollama_pulls SET status = 'running', holder = ${this.#holder}, started_at = now(),
                              progress_at = now(), status_text = NULL, total = NULL, completed = NULL,
                              error = NULL
      WHERE id = (
        SELECT q.id FROM ollama_pulls q
        WHERE q.provider_id = ${providerId} AND q.status = 'queued'
          AND NOT EXISTS (SELECT 1 FROM ollama_pulls r WHERE r.provider_id = ${providerId} AND r.status = 'running')
        ORDER BY q.created_at, q.id LIMIT 1
        FOR UPDATE SKIP LOCKED)
      RETURNING *`)
    return r.rows[0] ?? null
  }

  /** Stream one pull. 'stopped' leaves the row `running` (a shutdown or a lost lease; it goes stale). */
  async #pull(ctx: PullJobContext, t: Target, row: PullRow): Promise<'pulled' | 'failed' | 'stopped'> {
    const idle = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const touch = () => {
      clearTimeout(timer)
      timer = setTimeout(() => idle.abort(), this.#t.pullIdleMs)
    }
    const signal = AbortSignal.any([ctx.signal, idle.signal])
    const layers = new Map<string, { total: number; completed: number }>()
    let text: string | null = null
    let lastWrite = Date.now()
    const sums = () => {
      if (layers.size === 0) return { total: null, completed: null }
      let total = 0
      let completed = 0
      for (const l of layers.values()) {
        total += l.total
        completed += Math.min(l.completed, l.total)
      }
      return { total, completed }
    }
    const progress = async () => {
      const s = sums()
      await this.#db.execute(sql`
        UPDATE ollama_pulls SET status_text = ${text}, total = ${s.total}, completed = ${s.completed},
                                progress_at = now()
        WHERE id = ${row.id}::uuid AND status = 'running'`)
      await ctx.renewLease()
    }
    touch()
    try {
      const res = await this.#send(t, '/api/pull', {
        method: 'POST',
        body: { model: row.model, stream: true },
        signal,
      })
      let success = false
      for await (const line of ndjsonLines(res, PULL_LINE_CAP)) {
        touch()
        let obj: Record<string, unknown>
        try {
          obj = JSON.parse(line) as Record<string, unknown>
        } catch {
          throw new ProviderError('bad_response', 'the pull stream has a line that is not JSON')
        }
        if (typeof obj.error === 'string') {
          throw new ProviderError('not_found', this.#sanitize(t, obj.error) || 'the pull failed')
        }
        text = statusText(obj.status) ?? text
        const digest = typeof obj.digest === 'string' ? obj.digest : null
        const total = num(obj.total)
        if (digest && total !== null) {
          layers.set(digest, { total, completed: num(obj.completed) ?? layers.get(digest)?.completed ?? 0 })
        }
        if (obj.status === 'success') success = true
        if (Date.now() - lastWrite >= this.#t.progressEveryMs) {
          lastWrite = Date.now()
          await progress()
        }
      }
      if (!success) throw new ProviderError('bad_response', 'the pull stream ended without success')
      clearTimeout(timer)
      const s = sums()
      await this.#db.execute(sql`
        UPDATE ollama_pulls SET status = 'done', status_text = ${text ?? 'success'}, total = ${s.total},
                                completed = ${s.total}, progress_at = now(), finished_at = now()
        WHERE id = ${row.id}::uuid`)
      this.#log.info({ provider: t.provider.id, model: row.model }, 'ollama pull finished')
      await this.#afterPull(t, row.model)
      return 'pulled'
    } catch (err) {
      clearTimeout(timer)
      if (ctx.signal.aborted && !idle.signal.aborted) return 'stopped'
      const e = idle.signal.aborted
        ? new ProviderError('timeout', `no progress for ${Math.round(this.#t.pullIdleMs / 1000)} s`)
        : isProviderError(err)
          ? err
          : classifyNetwork(err)
      await this.#failPull(t, row, e)
      return 'failed'
    } finally {
      clearTimeout(timer)
    }
  }

  async #failPull(t: Target, row: PullRow, err: ProviderError): Promise<void> {
    const message = this.#sanitize(t, err.message).slice(0, ERROR_TEXT_MAX)
    await this.#db.execute(sql`
      UPDATE ollama_pulls SET status = 'failed', error = ${message}, finished_at = now()
      WHERE id = ${row.id}::uuid`)
    this.#log.warn({ provider: t.provider.id, model: row.model, err: message }, 'ollama pull failed')
    const health = new ProviderError('not_found', `pull failed: ${message}`)
    for (const m of await this.#storedModels(t.provider.id, row.model)) {
      await this.#health?.note(m.tag, health, 'model')
    }
    await this.syncStates().catch(() => false)
  }

  /**
   * After a successful pull: a probe (which stores a first digest, or finds a changed one, and runs the
   * `/api/show` check of a first sighting), the model's backoff cleared and its chunks reset, embed-pending
   * nudged, and the test embed of a model that waited for its pull.
   */
  async #afterPull(t: Target, model: string): Promise<void> {
    const waiting = (await this.#storedModels(t.provider.id, model)).filter((m) => m.ollama_digest === null)
    await this.#probeTarget(t)
    await this.syncStates()
    const tags = (await this.#storedModels(t.provider.id, model)).map((m) => m.tag)
    await this.#resetQueue(tags)
    for (const m of waiting) await this.#testEmbed(m)
    this.#jobs?.enqueue('embed-pending')
  }

  async #resetQueue(tags: string[]): Promise<void> {
    if (tags.length === 0) return
    await this.#db.execute(sql`
      UPDATE chunks SET embed_attempts = 0, embed_next_at = '-infinity', embed_error = NULL
      WHERE embedding IS NULL AND model = ANY(${textArray(tags)})
        AND (embed_attempts > 0 OR embed_next_at = 'infinity')`)
    await this.#db.execute(sql`
      UPDATE embedding_model_health SET backoff_until = NULL, consecutive_failures = 0, updated_at = now()
      WHERE tag = ANY(${textArray(tags)})`)
    this.#health?.invalidate()
  }

  /** The test embed a model stored as `pulling` skipped (section 6.3); a failure is a health error. */
  async #testEmbed(m: StoredModel): Promise<void> {
    const p = this.#registry.byTag(m.tag)
    if (!p) return
    try {
      await p.embedQuery(PULLED_TEST_TEXT, { signal: AbortSignal.timeout(p.testTimeoutMs) })
    } catch (err) {
      const e = isProviderError(err) ? err : classifyNetwork(err)
      await this.#health?.note(m.tag, e, e.level === 'provider' ? 'provider' : 'model')
    }
  }

  // ---- digests (section 8.3) ----------------------------------------------------------------------------------

  /**
   * "Accept new weights": store the digest the last probe listed and resume embedding. Vectors made with the
   * old weights stay. Audited `embedding.model.accept_digest` with the old and new digest. 400 when the last
   * probe lists no other digest for the model.
   */
  async acceptDigest(ctx: UserContext | null, modelId: string): Promise<{ tag: string; digest: string }> {
    const r = await this.#db.execute<StoredModel & { kind: string }>(sql`
      SELECT id::text AS id, tag, kind, model, dims, options, ollama_digest, enabled, provider_id
      FROM embedding_models WHERE id::text = ${modelId}`)
    const m = r.rows[0]
    if (!m) throw new ApiError('not_found', { message: 'No such embedding model.' })
    if (m.kind !== 'ollama') {
      throw new ApiError('invalid_input', { message: 'Only an Ollama model has weights to accept.' })
    }
    const s = await this.#db.execute<{ models: OllamaTagEntry[] }>(
      sql`SELECT models FROM embedding_provider_status WHERE provider_id = ${m.provider_id} AND reachable`,
    )
    const digest = normalizeDigest(presentEntry(s.rows[0]?.models ?? [], m.model)?.digest)
    if (!digest || (m.ollama_digest !== null && !digestsDiffer(m.ollama_digest, digest))) {
      throw new ApiError('invalid_input', { message: 'There are no new weights to accept for this model.' })
    }
    await withTx(this.#db, async (tx) => {
      await lockEmbeddingConfig(tx)
      await tx.execute(sql`
        UPDATE embedding_models SET ollama_digest = ${digest}, updated_at = now(),
                                    updated_by = ${ctx?.user.id ?? null}::uuid
        WHERE id = ${m.id}::uuid`)
      await writeAudit(tx, ctx ? webActor(ctx) : systemActor, {
        action: 'embedding.model.accept_digest',
        summary: `${ctx?.user.email ?? 'system'} accepted new weights of ${m.model} on ${m.provider_id}`,
        data: { provider: m.provider_id, tag: m.tag, old_digest: m.ollama_digest, new_digest: digest },
      })
      await bumpEmbeddingGeneration(tx)
    })
    await this.#reload()
    await this.#resetQueue([m.tag])
    this.#jobs?.enqueue('embed-pending')
    return { tag: m.tag, digest }
  }

  // ---- job handlers and startup -------------------------------------------------------------------------------

  /** The `embedding-probe` job: work only when a provider's reachability changed or it queued a pull. */
  async probeJob(ctx: PullJobContext): Promise<JobStats> {
    const { results, queued } = await this.probeAll('probe', ctx.signal)
    const stats = {
      providers: results.length,
      unreachable: results.filter((r) => !r.reachable).length,
      reachability_changed: results.filter((r) => r.reachabilityChanged).length,
      pulls_queued: queued,
      model_changed: results.reduce((n, r) => n + r.changed.length, 0),
    }
    if (stats.reachability_changed > 0 || queued > 0) await ctx.markWork?.()
    return stats
  }

  /**
   * After the scheduler started (section 6.5): the startup probe and its pulls, in the background. Never
   * throws; a slow or absent Ollama only leaves its chunks pending.
   */
  async startupProbe(): Promise<void> {
    try {
      await this.probeAll('startup')
    } catch (err) {
      this.#log.warn({ err: (err as Error).message }, 'ollama startup probe failed')
    }
  }
}

function openFilter(open: boolean | undefined) {
  if (open === undefined) return sql``
  return open ? sql`AND status IN ('queued', 'running')` : sql`AND status IN ('done', 'failed')`
}

/** The lines of an NDJSON body, each at most `cap` bytes (a longer line fails the stream, `bad_response`). */
async function* ndjsonLines(res: Response, cap: number): AsyncGenerator<string> {
  if (!res.body) return
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let nl = buf.indexOf('\n')
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (Buffer.byteLength(line) > cap) throw tooLongLine(cap)
        if (line) yield line
        nl = buf.indexOf('\n')
      }
      if (Buffer.byteLength(buf) > cap) throw tooLongLine(cap)
    }
    const last = (buf + decoder.decode()).trim()
    if (Buffer.byteLength(last) > cap) throw tooLongLine(cap)
    if (last) yield last
  } finally {
    await reader.cancel().catch(() => {})
  }
}

function tooLongLine(cap: number): ProviderError {
  return new ProviderError('bad_response', `a pull stream line is longer than ${Math.round(cap / 1024)} KiB`)
}
