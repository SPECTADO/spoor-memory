/**
 * `/api/v1/embedding/*` (docs/design/embedding-providers.md section 10, api.md section 14): the HTTP layer over the
 * embedding config service (config-service.ts), the observability queries (observability.ts) and the Ollama manager.
 *
 * - Every route needs `embedding.manage` (instance admins) except `GET /embedding/models/enabled`
 *   (`embedding.models.read`, any signed-in user). Cookie only: the `/api/v1` guards refuse an Authorization header,
 *   and the global `originCheck` refuses a cross-origin write. No MCP tool, nothing under `/p/:slug/api`.
 * - Every response is `Cache-Control: no-store`. No GET has a side effect: polling never probes or pulls.
 * - The service writes the audit rows of its writes; this layer writes those of retry, pull and accept-digest.
 * - "Test connection", the test embed of `POST /embedding/models`, "Check now" and "Pull again" share one limiter
 *   (`ProbeLimiter`): one at a time and 10 a minute per admin, 30 a minute for the instance; over it is 429
 *   `rate_limited` with `Retry-After`.
 * - Without the database registry (a static test registry) the admin routes answer 501 `not_implemented`; without
 *   the Ollama manager, so do probe, pull and accept-digest.
 *
 * The JSON shapes (`ProviderJson`, `ModelJson`, section 10.1) are built here from the registry snapshot (the env
 * overlay, locks, states) and the stored rows (secret metadata, status, pulls), never from a provider object's
 * internals: no URL with credentials, no key, no ciphertext.
 */
import {
  type CatalogModel,
  type ConfigFieldJson,
  defaultsKey,
  EMBEDDING_CATALOG,
  type EmbeddingConfigResponse,
  type EnabledModelJson,
  type EnabledModelsResponse,
  embeddingDefaultRequest,
  embeddingFailuresQuery,
  embeddingPullsQuery,
  embeddingRetryRequest,
  type ModelJson,
  type ModelState,
  modelCreateRequest,
  modelPatchRequest,
  PROVIDER_CONFIG_FIELDS,
  PROVIDER_ID_RE,
  PROVIDER_SECRET,
  type ProviderConfig,
  type ProviderHostClass,
  type ProviderJson,
  type ProviderKind,
  type ProviderState,
  type PullJson,
  type PullReason,
  providerCreateRequest,
  providerDefaultModelRequest,
  providerPatchRequest,
  providerTestRequest,
  pullCreateRequest,
  type SecretJson,
} from '@spoor/shared'
import { sql } from 'drizzle-orm'
import { type Context, Hono } from 'hono'
import type { DbOrTx } from '../../lib/db.js'
import type { ServerDeps } from '../../lib/deps.js'
import { ApiError } from '../../lib/errors.js'
import { createSecrets, kidOf, type Secrets, SecretUnavailable } from '../../lib/secrets.js'
import { readJson, readQuery, uuidOr404 } from '../../lib/validate.js'
import type { EmbeddingProvider, EmbeddingRegistry } from '../../ports.js'
import type { AppEnv } from '../../types.js'
import { countTotpOnKey } from '../auth/factors.js'
import {
  assertCan,
  requireInstanceAdmin,
  requireUser,
  type UserContext,
  webPrincipal,
} from '../auth/index.js'
import { EmbeddingConfigService } from './config-service.js'
import {
  embeddingFailures,
  healthJson,
  type ModelHealthSource,
  type ModelProjectCounts,
  modelProjectCounts,
  modelState,
  type ProviderStatusRow,
  providerStatusRows,
  readModelHealth,
  retryEmbeddings,
} from './observability.js'
import { bareHost, isLocalHost, type LookupFn } from './providers/http.js'
import {
  type BuildProvider,
  type DynamicEmbeddingRegistry,
  type EffectiveProvider,
  isDynamicRegistry,
  type ModelRow,
  secretBinding,
} from './providers/registry.js'
import type { FetchFn } from './providers/util.js'

// ---- the Ollama manager, as these routes call it (S5, ADR-0070) ----------------------------------------------

/**
 * What these routes need of the Ollama manager (ollama-manager.ts; `OllamaManager` satisfies it). Until it is
 * bound (`setOllama`) the probe, pull and accept-digest routes answer 501 `not_implemented`. The manager checks the
 * provider and model itself and writes the `embedding.pull` and `embedding.model.accept_digest` audit rows.
 */
export interface OllamaManagerPort {
  /** Probe now (version, `/api/tags`, `/api/ps`, the digests) and write `embedding_provider_status`. */
  probe(providerId: string): Promise<unknown>
  /** "Pull again": a manual pull of a configured model, or the open one (`created: false`). */
  requestPull(
    ctx: UserContext,
    providerId: string,
    model: string,
  ): Promise<{ pull: { id: string }; created: boolean }>
  /** "Accept new weights" of a `model_changed` model. */
  acceptDigest(ctx: UserContext | null, modelId: string): Promise<{ tag: string; digest: string }>
  /** A model stored before it was pulled (the test embed got `not_found`): queue its pull. */
  onModelNeedsPull(providerId: string, model: string): void
  /** An Ollama model enabled again: an `enable` pull when the last probe does not list it (true: one is open). */
  onModelEnabled(providerId: string, model: string, tag: string): Promise<boolean>
  /** Model names whose auto-pull stopped after 3 failures in a row. */
  autoPullStopped(providerId: string): Promise<string[]>
}

// ---- the shared limiter of tests, probes and pulls (section 9.5) --------------------------------------------

export interface ProbeLimiterOptions {
  perUserPerMinute?: number
  instancePerMinute?: number
  now?: () => number
}

/**
 * One at a time and `perUserPerMinute` per admin, `instancePerMinute` for the instance (in memory, per process).
 * `acquire` throws 429 `rate_limited` (with `retryAfterS`) or returns the release function.
 */
export class ProbeLimiter {
  readonly #perUser: number
  readonly #instance: number
  readonly #now: () => number
  readonly #running = new Set<string>()
  readonly #byUser = new Map<string, number[]>()
  #all: number[] = []

  constructor(opts: ProbeLimiterOptions = {}) {
    this.#perUser = opts.perUserPerMinute ?? 10
    this.#instance = opts.instancePerMinute ?? 30
    this.#now = opts.now ?? Date.now
  }

  acquire(userId: string): () => void {
    const now = this.#now()
    const since = now - 60_000
    const mine = (this.#byUser.get(userId) ?? []).filter((t) => t > since)
    this.#all = this.#all.filter((t) => t > since)
    if (this.#running.has(userId)) throw limited(1, 'Another test or probe of yours is still running.')
    if (mine.length >= this.#perUser)
      throw limited(waitS(mine, now), 'Too many tests and probes this minute.')
    if (this.#all.length >= this.#instance)
      throw limited(waitS(this.#all, now), 'Too many tests and probes on this instance this minute.')
    mine.push(now)
    this.#all.push(now)
    this.#byUser.set(userId, mine)
    this.#running.add(userId)
    let done = false
    return () => {
      if (done) return
      done = true
      this.#running.delete(userId)
    }
  }
}

const waitS = (times: number[], now: number) =>
  Math.max(1, Math.ceil(((times[0] ?? now) + 60_000 - now) / 1000))

class RateLimited extends ApiError {
  readonly retryAfterS: number
  constructor(retryAfterS: number, message: string) {
    super('rate_limited', { message, hint: `Try again in ${retryAfterS} s.` })
    this.retryAfterS = retryAfterS
  }
}

function limited(retryAfterS: number, message: string): RateLimited {
  return new RateLimited(retryAfterS, message)
}

// ---- options ------------------------------------------------------------------------------------------------

export interface EmbeddingRoutesOptions {
  secrets: Secrets
  /** The config service; null without the database registry (the admin routes answer 501). */
  service: EmbeddingConfigService | null
  /** The process's inline health cache (`SearchService.health`), dropped after a retry. */
  health?: { invalidate(): void }
  /** The Ollama manager once it is wired (a getter: runtime.ts may bind it after the routes are built). */
  ollama?: () => OllamaManagerPort | null | undefined
  /** The scheduler runs jobs on this instance (`SPOOR_JOBS=on`). */
  jobsEnabled: () => boolean
  limiter?: ProbeLimiter
}

// ---- the JSON shapes ----------------------------------------------------------------------------------------

interface StoredProviderMeta {
  secret_enc: string | null
  secret_updated_at: string | null
}

type PullDbRow = {
  id: string
  provider_id: string
  model: string
  reason: PullReason
  status: PullJson['status']
  status_text: string | null
  total: string | number | null
  completed: string | number | null
  error: string | null
  created_at: Date | string
  started_at: Date | string | null
  finished_at: Date | string | null
}

const iso = (v: Date | string | null): string | null =>
  v === null ? null : v instanceof Date ? v.toISOString() : new Date(v).toISOString()

const num = (v: string | number | null): number | null => (v === null ? null : Number(v))

function pullJson(r: PullDbRow): PullJson {
  return {
    id: r.id,
    provider: r.provider_id,
    model: r.model,
    reason: r.reason,
    status: r.status,
    status_text: r.status_text,
    total: num(r.total),
    completed: num(r.completed),
    error: r.error,
    created_at: iso(r.created_at) as string,
    started_at: iso(r.started_at),
    finished_at: iso(r.finished_at),
  }
}

const PULL_COLUMNS = sql`id::text AS id, provider_id, model, reason, status, status_text, total, completed, error,
  created_at, started_at, finished_at`

/** The newest 50 pulls, optionally of one provider, one status, or only the open ones. */
export async function listPulls(
  db: DbOrTx,
  f: { provider?: string; status?: PullJson['status']; open?: boolean } = {},
): Promise<PullJson[]> {
  const r = await db.execute<PullDbRow>(sql`
    SELECT ${PULL_COLUMNS} FROM ollama_pulls
    WHERE true
      ${f.provider !== undefined ? sql`AND provider_id = ${f.provider}` : sql``}
      ${f.status !== undefined ? sql`AND status = ${f.status}` : sql``}
      ${f.open ? sql`AND status IN ('queued', 'running')` : sql``}
    ORDER BY created_at DESC, id LIMIT 50`)
  return r.rows.map(pullJson)
}

/** `name` and `name:latest` are the same Ollama model. */
const ollamaName = (n: string) => (n.endsWith(':latest') ? n.slice(0, -':latest'.length) : n)

const HOST_CLASS: Record<ProviderKind, ProviderHostClass> = {
  local: 'builtin',
  ollama: 'self_hosted',
  openai_compatible: 'self_hosted',
  openai: 'vendor',
  voyage: 'vendor',
  cloudflare: 'vendor',
  gemini: 'vendor',
}

/** The provider's host class; an OpenAI-compatible server on a public host is a vendor (as its class says). */
function providerHostClass(kind: ProviderKind, config: ProviderConfig): ProviderHostClass {
  if (kind !== 'openai_compatible' || !config.base_url) return HOST_CLASS[kind]
  try {
    return isLocalHost(bareHost(new URL(config.base_url).hostname)) ? 'self_hosted' : 'vendor'
  } catch {
    return 'self_hosted'
  }
}

/** Everything the config JSON is built from, read once per request. */
interface ConfigView {
  registry: DynamicEmbeddingRegistry
  stored: Map<string, StoredProviderMeta>
  status: Map<string, ProviderStatusRow>
  pulls: PullJson[]
  stopped: Map<string, string[]>
  health: ModelHealthSource
  projects: Map<string, ModelProjectCounts>
}

async function loadView(
  db: DbOrTx,
  registry: DynamicEmbeddingRegistry,
  ollama: OllamaManagerPort | null,
): Promise<ConfigView> {
  const stored = await db.execute<{ id: string; secret_enc: string | null; secret_updated_at: Date | null }>(
    sql`SELECT id, secret_enc, secret_updated_at FROM embedding_providers`,
  )
  const ollamaIds = [...registry.snapshot.providers.values()]
    .filter((p) => p.kind === 'ollama')
    .map((p) => p.id)
  const [status, pulls, stoppedList, health, projects] = await Promise.all([
    providerStatusRows(db),
    listPulls(db),
    Promise.all(
      ollamaIds.map(
        async (id) => [id, ollama ? await ollama.autoPullStopped(id).catch(() => []) : []] as const,
      ),
    ),
    readModelHealth(db),
    modelProjectCounts(db),
  ])
  const stopped = new Map<string, string[]>(stoppedList.map(([id, list]) => [id, [...list]]))
  return {
    registry,
    stored: new Map(
      stored.rows.map((r) => [
        r.id,
        { secret_enc: r.secret_enc, secret_updated_at: iso(r.secret_updated_at) },
      ]),
    ),
    status,
    pulls,
    stopped,
    health,
    projects,
  }
}

/** The stored secret of `p` decrypts with this server's keys and its binding. */
function opens(secrets: Secrets, p: EffectiveProvider, sealed: string): boolean {
  const binding = secretBinding(p)
  if (!binding || !secrets.keySet) return false
  return !(secrets.open(binding, sealed) instanceof SecretUnavailable)
}

function secretJson(secrets: Secrets, view: ConfigView, p: EffectiveProvider): SecretJson | null {
  const need = PROVIDER_SECRET[p.kind]
  if (need === 'none') return null
  const sealed = view.stored.get(p.id)?.secret_enc ?? null
  const fromEnv = p.secretSource === 'env'
  return {
    required: need === 'required',
    set: fromEnv || sealed !== null,
    readable: fromEnv || (sealed !== null && opens(secrets, p, sealed)),
    overridden_by_env: fromEnv && sealed !== null,
    locked_by: p.locked.secret ?? null,
    updated_at: fromEnv ? null : (view.stored.get(p.id)?.secret_updated_at ?? null),
  }
}

function providerState(p: EffectiveProvider, secret: SecretJson | null): ProviderState {
  if (!p.enabled) return 'disabled'
  if (p.unusable?.kind === 'env_conflict') return 'env_conflict'
  if (secret && ((secret.required && !secret.set) || (secret.set && !secret.readable)))
    return 'secret_unavailable'
  return 'ok'
}

function providerJson(secrets: Secrets, view: ConfigView, p: EffectiveProvider): ProviderJson {
  const secret = secretJson(secrets, view, p)
  const config: Partial<Record<keyof ProviderConfig, ConfigFieldJson>> = {}
  for (const f of PROVIDER_CONFIG_FIELDS[p.kind]) {
    const v = p.config[f]
    config[f] = { value: v === undefined ? null : v, locked_by: p.locked[f] ?? null }
  }
  const st = view.status.get(p.id)
  const out: ProviderJson = {
    id: p.id,
    kind: p.kind,
    label: p.label || p.id,
    enabled: p.enabled,
    enabled_locked_by: p.locked.enabled ?? null,
    remote: p.kind !== 'local',
    host_class: providerHostClass(p.kind, p.config),
    config,
    secret,
    default_model: p.defaultModelTag,
    state: providerState(p, secret),
    status: st
      ? { checked_at: st.checked_at, reachable: st.reachable, version: st.version, error: st.error }
      : null,
  }
  if (p.kind === 'ollama') {
    const mine = [...view.registry.snapshot.models.values()].filter((m) => m.provider_id === p.id)
    const pulls = view.pulls.filter((x) => x.provider === p.id)
    out.ollama = {
      models: (st?.models ?? []).map((m) => ({
        name: m.name,
        size: Number(m.size ?? 0),
        present_for: mine.filter((r) => ollamaName(r.model) === ollamaName(m.name)).map((r) => r.tag),
      })),
      loaded: (st?.loaded ?? []).map((l) => ({
        name: l.name,
        size_vram: Number(l.size_vram ?? 0),
        expires_at: l.expires_at ?? null,
      })),
      auto_pull_stopped: view.stopped.get(p.id) ?? [],
      // the open ones and the newest five finished ones
      pulls: [
        ...pulls.filter((x) => x.status === 'queued' || x.status === 'running'),
        ...pulls.filter((x) => x.status === 'done' || x.status === 'failed').slice(0, 5),
      ],
    }
  }
  return out
}

function modelJson(view: ConfigView, m: ModelRow, override?: { state?: ModelState }): ModelJson {
  const reg = view.registry
  const p = reg.snapshot.providers.get(m.provider_id)
  const env = reg.env.providers.find((e) => e.id === m.provider_id && e.model.tag === m.tag)
  let state: ModelState
  if (p && !p.enabled) state = 'provider_disabled'
  else if (!m.enabled) state = 'ok'
  else state = modelState(reg, m.tag)
  return {
    id: m.id,
    provider: m.provider_id,
    tag: m.tag,
    model: m.model,
    variant: m.variant,
    dims: m.dims,
    family: m.family,
    calibrated: defaultsKey(m.tag, m) !== null,
    label: m.label || m.model,
    catalog_key: m.catalog_key,
    max_input_tokens: m.max_input_tokens,
    query_prefix: m.query_prefix,
    passage_prefix: m.passage_prefix,
    options: m.options as ModelJson['options'],
    origin: m.origin,
    enabled: m.enabled,
    locked_by: env ? (env.locked.enabled ?? null) : null,
    state: override?.state ?? state,
    projects: view.projects.get(m.tag) ?? { active: 0, target: 0, pinned: 0, shared: false },
    health: healthJson(view.health, m.tag),
  }
}

/** The enabled-models list of the project settings picker (no URLs, config or health). */
export function enabledModels(registry: EmbeddingRegistry): EnabledModelsResponse {
  const dyn = isDynamicRegistry(registry) ? registry : null
  const catalog = new Map<string, CatalogModel>(EMBEDDING_CATALOG.map((c) => [c.key, c]))
  const models: EnabledModelJson[] = registry.list().map((obj) => {
    const row = dyn?.snapshot.models.get(obj.tag)
    const p = dyn?.snapshot.providers.get(obj.name)
    const c = row?.catalog_key ? catalog.get(row.catalog_key) : undefined
    return {
      tag: obj.tag,
      provider: obj.name,
      provider_label: p?.label || obj.name,
      kind: obj.kind,
      host_class: obj.hostClass,
      label: row?.label || obj.model,
      dims: obj.dims,
      remote: obj.remote,
      multilingual: c?.multilingual ?? false,
      deprecated: c?.deprecated ?? false,
      state: dyn ? modelState(dyn, obj.tag) : 'ok',
      is_provider_default: registry.byName(obj.name)?.tag === obj.tag,
    }
  })
  return { default: registry.defaultProvider.tag, models }
}

// ---- the routes ---------------------------------------------------------------------------------------------

function admin(c: Context<AppEnv>): UserContext {
  const ctx = requireInstanceAdmin(c)
  assertCan(webPrincipal(ctx.user, null), 'embedding.manage')
  c.header('Cache-Control', 'no-store')
  return ctx
}

function providerId(c: Context<AppEnv>): string {
  const id = c.req.param('id') ?? ''
  if (!PROVIDER_ID_RE.test(id)) throw new ApiError('not_found', { message: 'No such embedding provider.' })
  return id
}

/** A model id: a uuid; an env model served from memory (`env:<tag>`) cannot change here. */
function modelId(c: Context<AppEnv>, registry: DynamicEmbeddingRegistry): string {
  const id = c.req.param('id') ?? ''
  if (id.startsWith('env:')) {
    const tag = id.slice(4)
    const env = registry.env.providers.find((e) => e.model.tag === tag)
    throw new ApiError('env_locked', {
      message: 'This model is set by env variables. Change them to change it.',
      details: { field: 'model', locked_by: env?.locked.enabled ?? 'env' },
    })
  }
  return uuidOr404(id)
}

const notImplemented = (what: string) =>
  new ApiError('not_implemented', { message: `${what} is not available on this server.` })

export function embeddingRoutes(deps: ServerDeps, opts: EmbeddingRoutesOptions) {
  const { db } = deps
  const limiter = opts.limiter ?? new ProbeLimiter()

  const dynamic = (): { service: EmbeddingConfigService; registry: DynamicEmbeddingRegistry } => {
    const registry = deps.ports.embeddings
    if (!opts.service || !isDynamicRegistry(registry))
      throw notImplemented('Embedding configuration (it needs the database registry)')
    return { service: opts.service, registry }
  }
  const manager = (): OllamaManagerPort => {
    const m = opts.ollama?.()
    if (!m) throw notImplemented('The Ollama manager')
    return m
  }
  /** Run `fn` under the limiter; a 429 carries `Retry-After`. */
  const limitedRun = async <T>(c: Context<AppEnv>, ctx: UserContext, fn: () => Promise<T>): Promise<T> => {
    let release: () => void
    try {
      release = limiter.acquire(ctx.user.id)
    } catch (err) {
      if (err instanceof RateLimited) c.header('Retry-After', String(err.retryAfterS))
      throw err
    }
    try {
      return await fn()
    } finally {
      release()
    }
  }
  const view = (registry: DynamicEmbeddingRegistry) => loadView(db, registry, opts.ollama?.() ?? null)
  const fresh = async (registry: DynamicEmbeddingRegistry) => {
    await registry.refreshIfStale()
    return view(registry)
  }
  const providerOut = async (registry: DynamicEmbeddingRegistry, id: string): Promise<ProviderJson> => {
    const v = await view(registry)
    const p = registry.snapshot.providers.get(id)
    if (!p) throw new ApiError('not_found', { message: 'No such embedding provider.' })
    return providerJson(opts.secrets, v, p)
  }
  const modelOut = async (
    registry: DynamicEmbeddingRegistry,
    row: ModelRow,
    override?: { state?: ModelState },
  ): Promise<ModelJson> => {
    const v = await view(registry)
    return modelJson(v, registry.snapshot.models.get(row.tag) ?? row, override)
  }
  const ollamaProvider = (registry: DynamicEmbeddingRegistry, id: string): EffectiveProvider => {
    const p = registry.snapshot.providers.get(id)
    if (!p) throw new ApiError('not_found', { message: 'No such embedding provider.' })
    if (p.kind !== 'ollama')
      throw new ApiError('invalid_input', {
        message: 'Only Ollama providers are probed and pull models.',
        details: { issues: [{ path: 'id', message: 'not an Ollama provider' }] },
      })
    return p
  }

  return (
    new Hono<AppEnv>()
      // ---- the picker's list: every signed-in user --------------------------------------------------------
      .get('/embedding/models/enabled', async (c) => {
        const ctx = requireUser(c)
        assertCan(webPrincipal(ctx.user, null), 'embedding.models.read')
        c.header('Cache-Control', 'no-store')
        const registry = deps.ports.embeddings
        if (isDynamicRegistry(registry)) await registry.refreshIfStale()
        return c.json(enabledModels(registry))
      })

      // ---- config ------------------------------------------------------------------------------------------
      .get('/embedding/config', async (c) => {
        admin(c)
        const { registry } = dynamic()
        const v = await fresh(registry)
        const d = opts.secrets.describe()
        const prev = opts.secrets.previousKeyId()
        // TOTP secrets rotate with the provider keys, and this count is what shows the "Re-encrypt" button
        let onPrevious = prev === null ? 0 : await countTotpOnKey(deps.db, prev)
        let unreadable = 0
        for (const [id, s] of v.stored) {
          if (!s.secret_enc) continue
          if (prev !== null && kidOf(s.secret_enc) === prev) onPrevious++
          const p = registry.snapshot.providers.get(id)
          if (p && p.secretSource === 'db' && !opens(opts.secrets, p, s.secret_enc)) unreadable++
        }
        const body: EmbeddingConfigResponse = {
          secrets: {
            key_set: d.secrets_key_set,
            key_id: d.key_id,
            previous_key_set: d.previous_key_set,
            on_previous_key: onPrevious,
            unreadable,
          },
          default: {
            model: registry.defaultProvider.tag,
            locked_by: registry.env.defaultProvider !== null ? 'SPOOR_EMBEDDING_DEFAULT' : null,
          },
          jobs_enabled: opts.jobsEnabled(),
          providers: [...registry.snapshot.providers.values()].map((p) => providerJson(opts.secrets, v, p)),
          models: [...registry.snapshot.models.values()].map((m) => modelJson(v, m)),
          catalog: [...EMBEDDING_CATALOG],
        }
        return c.json(body)
      })

      // ---- providers ---------------------------------------------------------------------------------------
      .post('/embedding/providers', async (c) => {
        const ctx = admin(c)
        const { service, registry } = dynamic()
        const body = await readJson(c, providerCreateRequest).catch((err: unknown) => {
          throw reservedIdError(err) ?? err
        })
        const created = await service.createProvider(ctx, body)
        return c.json(await providerOut(registry, created.id), 201)
      })
      .patch('/embedding/providers/:id', async (c) => {
        const ctx = admin(c)
        const { service, registry } = dynamic()
        const id = providerId(c)
        const body = await readJson(c, providerPatchRequest)
        await service.patchProvider(ctx, id, body)
        return c.json(await providerOut(registry, id))
      })
      .delete('/embedding/providers/:id', async (c) => {
        const ctx = admin(c)
        const { service } = dynamic()
        await service.deleteProvider(ctx, providerId(c))
        return c.body(null, 204)
      })
      .post('/embedding/providers/:id/test', async (c) => {
        const ctx = admin(c)
        const { service } = dynamic()
        const id = providerId(c)
        const body = await readJson(c, providerTestRequest)
        return c.json(await limitedRun(c, ctx, () => service.testProvider(ctx, id, body)))
      })
      .post('/embedding/providers/:id/probe', async (c) => {
        const ctx = admin(c)
        const { registry } = dynamic()
        const id = providerId(c)
        ollamaProvider(registry, id)
        const m = manager()
        await limitedRun(c, ctx, () => m.probe(id))
        await registry.refreshIfStale()
        return c.json(await providerOut(registry, id))
      })
      .post('/embedding/providers/:id/pulls', async (c) => {
        const ctx = admin(c)
        const { registry } = dynamic()
        const id = providerId(c)
        ollamaProvider(registry, id)
        const body = await readJson(c, pullCreateRequest)
        const m = manager()
        const { pull } = await limitedRun(c, ctx, () => m.requestPull(ctx, id, body.model))
        const rows = await db.execute<PullDbRow>(
          sql`SELECT ${PULL_COLUMNS} FROM ollama_pulls WHERE id::text = ${pull.id}`,
        )
        const row = rows.rows[0]
        if (!row) throw new ApiError('not_found', { message: 'The pull is gone.' })
        return c.json(pullJson(row), 202)
      })
      .get('/embedding/pulls', async (c) => {
        admin(c)
        const q = readQuery(c, embeddingPullsQuery)
        const items = await listPulls(db, { provider: q.provider, status: q.status, open: q.open === 'true' })
        return c.json({ items })
      })
      .put('/embedding/providers/:id/default-model', async (c) => {
        const ctx = admin(c)
        const { service, registry } = dynamic()
        const id = providerId(c)
        const body = await readJson(c, providerDefaultModelRequest)
        const { retargeted } = await service.setProviderDefault(ctx, id, body)
        return c.json({ provider: await providerOut(registry, id), retargeted })
      })
      .put('/embedding/default', async (c) => {
        const ctx = admin(c)
        const { service } = dynamic()
        const body = await readJson(c, embeddingDefaultRequest)
        return c.json(await service.setInstanceDefault(ctx, body))
      })

      // ---- models ------------------------------------------------------------------------------------------
      .post('/embedding/models', async (c) => {
        const ctx = admin(c)
        const { service, registry } = dynamic()
        const body = await readJson(c, modelCreateRequest)
        const r = await limitedRun(c, ctx, () => service.createModel(ctx, body))
        return c.json(
          await modelOut(registry, r.model, r.test.pulling ? { state: 'pulling' } : undefined),
          201,
        )
      })
      .patch('/embedding/models/:id', async (c) => {
        const ctx = admin(c)
        const { service, registry } = dynamic()
        const id = modelId(c, registry)
        const body = await readJson(c, modelPatchRequest)
        const r = await service.patchModel(ctx, id, body)
        return c.json(await modelOut(registry, r.model, r.pulling ? { state: 'pulling' } : undefined))
      })
      .delete('/embedding/models/:id', async (c) => {
        const ctx = admin(c)
        const { service, registry } = dynamic()
        await service.deleteModel(ctx, modelId(c, registry))
        return c.body(null, 204)
      })
      .post('/embedding/models/:id/accept-digest', async (c) => {
        const ctx = admin(c)
        const { service, registry } = dynamic()
        const id = modelId(c, registry)
        const row = await service.model(id)
        if (!row) throw new ApiError('not_found', { message: 'No such embedding model.' })
        if (row.kind !== 'ollama')
          throw new ApiError('invalid_input', { message: 'Only Ollama models have a digest.' })
        await manager().acceptDigest(ctx, id)
        await registry.refreshIfStale()
        return c.json(await modelOut(registry, (await service.model(id)) ?? row))
      })

      // ---- failures, retry, rekey --------------------------------------------------------------------------
      .get('/embedding/failures', async (c) => {
        admin(c)
        const q = readQuery(c, embeddingFailuresQuery)
        return c.json(
          await embeddingFailures(db, {
            model: q.model,
            project: q.project,
            parked: q.parked === undefined ? undefined : q.parked === 'true',
            cursor: q.cursor,
            limit: q.limit,
          }),
        )
      })
      .post('/embedding/retry', async (c) => {
        const ctx = admin(c)
        const body = await readJson(c, embeddingRetryRequest)
        const r = await retryEmbeddings(deps, ctx, body)
        opts.health?.invalidate()
        if (r.reset > 0 || r.tags.length > 0) deps.ports.jobs.enqueue('embed-pending')
        return c.json({ reset: r.reset })
      })
      .post('/embedding/secrets/rekey', async (c) => {
        const ctx = admin(c)
        const { service } = dynamic()
        return c.json(await service.rekey(ctx))
      })
  )
}

/**
 * The create schema refuses a reserved id as 400 with the other field errors; the API answers that one alone as 409
 * `reserved_id` (section 10.2).
 */
function reservedIdError(err: unknown): ApiError | null {
  if (!(err instanceof ApiError) || err.code !== 'invalid_input') return null
  const issues = (err.details?.issues ?? []) as { path: string; message: string }[]
  if (issues.length !== 1 || issues[0]?.path !== 'id' || !/reserved/.test(issues[0].message)) return null
  return new ApiError('reserved_id', {
    message: 'This provider id is reserved for the provider kind of the same name.',
    details: { issues },
  })
}

// ---- the module ---------------------------------------------------------------------------------------------

/**
 * The providers `GET /api/v1/instance` (public) lists: the built-in and env-configured ones, each with its default
 * model. A static registry lists what it has.
 */
export function publicProviders(registry: EmbeddingRegistry): EmbeddingProvider[] {
  if (!isDynamicRegistry(registry)) return registry.list()
  const out: EmbeddingProvider[] = []
  for (const p of registry.snapshot.providers.values()) {
    if (p.id !== 'local' && !p.fromEnv) continue
    const def = registry.snapshot.defaultByProvider.get(p.id)
    if (def) out.push(def)
  }
  return out
}

export interface EmbeddingModuleOptions {
  /** Default: built from `SPOOR_SECRETS_KEY` / `_PREVIOUS` (the same keys as the registry's box). */
  secrets?: Secrets
  /** Provider HTTP, the destination check's lookup and the object factory of the service (tests). */
  fetch?: FetchFn
  lookup?: LookupFn
  build?: BuildProvider
  limiter?: ProbeLimiter
  /** The Ollama manager (S5); `setOllama` binds it later. */
  ollama?: OllamaManagerPort
}

/**
 * The embedding admin API: the config service over the database registry (null with a static one) and the routes.
 * app.ts mounts `routes` under `/api/v1`.
 */
export function createEmbeddingModule(
  deps: ServerDeps,
  opts: EmbeddingModuleOptions & { health?: { invalidate(): void }; jobsEnabled: () => boolean },
) {
  const secrets =
    opts.secrets ??
    createSecrets({
      current: deps.config.SPOOR_SECRETS_KEY,
      previous: deps.config.SPOOR_SECRETS_KEY_PREVIOUS,
    })
  let ollama: OllamaManagerPort | null = opts.ollama ?? null
  const registry = deps.ports.embeddings
  const service = isDynamicRegistry(registry)
    ? new EmbeddingConfigService(deps, {
        secrets,
        registry,
        fetch: opts.fetch,
        lookup: opts.lookup,
        build: opts.build,
        health: opts.health,
        // an Ollama model stored before it is pulled: the manager queues the pull (section 6.3)
        onModelNeedsPull: (providerId, model) => ollama?.onModelNeedsPull(providerId, model),
        // an Ollama model enabled again: pulled when it is missing (section 6.4)
        onModelEnabled: async (providerId, model, tag) =>
          (await ollama?.onModelEnabled(providerId, model, tag)) ?? false,
      })
    : null
  const routes = embeddingRoutes(deps, {
    secrets,
    service,
    health: opts.health,
    ollama: () => ollama,
    jobsEnabled: opts.jobsEnabled,
    limiter: opts.limiter,
  })
  return {
    name: 'embedding',
    service,
    routes,
    /** Bind the Ollama manager once it exists (the probe, pull and accept-digest routes answer 501 until then). */
    setOllama(m: OllamaManagerPort | null): void {
      ollama = m
    },
  }
}

export type EmbeddingModule = ReturnType<typeof createEmbeddingModule>
