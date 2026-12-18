/**
 * The embedding config service (docs/design/embedding-providers.md sections 6.3, 6.4, 7, 9.3, 9.4 and 10.2,
 * ADR-0066, ADR-0067, ADR-0068): every write to `embedding_providers`, `embedding_models` and
 * `instance_settings.embedding`, and "Test connection". The HTTP routes (permissions, rate limits, `no-store`,
 * the JSON shapes) are a separate layer over this one; this service already throws the `ApiError`s of section
 * 10.2 and writes the audit rows in its transactions.
 *
 * Every write:
 * - runs in one transaction under the embedding-config advisory lock (`lockEmbeddingConfig`), takes `FOR UPDATE`
 *   on the rows it changes, checks the references there (a project write takes `FOR SHARE`, assignable.ts), and
 *   replaces the generation id in the same transaction (`bumpEmbeddingGeneration`);
 * - reloads this process's registry after the commit; the other processes follow within one generation check.
 *
 * Rules: env-set fields are locked (409 `env_locked`); the four built-in ids are reserved (409 `reserved_id`);
 * `local` is never deleted or disabled (409 `builtin`); a model a project, a target, a pin or a default uses is
 * never disabled or deleted (409 `model_in_use`, `default_model`); a model's identity never changes, and a tag that
 * still has chunks is never created again (409 `tag_has_data`); a secret is stored only encrypted and only with
 * `SPOOR_SECRETS_KEY` (409 `secrets_key_missing`), and a URL or account change needs it again (409
 * `secret_rebind_required`). A request-relevant provider change resets the parked and backing-off chunks of its
 * models and their backoff (section 6.4).
 */
import {
  catalogByKey,
  catalogFor,
  compareStrings,
  EMBEDDING_DIMS_MAX,
  type EmbeddingModelOptions,
  type embeddingDefaultRequest,
  embeddingTag,
  type modelCreateRequest,
  modelNameIssue,
  type modelPatchRequest,
  ollamaModelFamily,
  PROVIDER_REQUIRED_CONFIG,
  PROVIDER_SECRET,
  type ProviderConfig,
  type ProviderConfigField,
  type ProviderKind,
  type ProviderTestResponse,
  type providerCreateRequest,
  type providerDefaultModelRequest,
  providerIdAllowed,
  type providerPatchRequest,
  type providerTestRequest,
  resolveProjectSettings,
  unknownConfigFields,
} from '@spoor/shared'
import { sql } from 'drizzle-orm'
import type { z } from 'zod'
import { webActor, writeAudit } from '../../lib/audit.js'
import { type DbOrTx, type Tx, withTx } from '../../lib/db.js'
import type { ServerDeps } from '../../lib/deps.js'
import { ApiError } from '../../lib/errors.js'
import {
  rekeySecrets,
  type SecretBinding,
  type Secrets,
  SecretUnavailable,
  secretOrigin,
} from '../../lib/secrets.js'
import type { EmbeddingProvider } from '../../ports.js'
import { rekeyTotpSecrets } from '../auth/factors.js'
import type { UserContext } from '../auth/index.js'
import { rekeyJudgeSecret } from '../judge/service.js'
import { lockAssignable, modelByTagFresh } from './assignable.js'
import { ensureHnswIndex } from './hnsw.js'
import { syncEmbeddingTargets } from './jobs.js'
import type { EnvProvider } from './providers/env.js'
import { isProviderError, ProviderError } from './providers/errors.js'
import {
  assertOutboundUrl,
  LIST_BODY_CAP,
  type LookupFn,
  OutboundUrlError,
  readCappedJson,
} from './providers/http.js'
import {
  type BuildProvider,
  buildProvider,
  bumpEmbeddingGeneration,
  type DynamicEmbeddingRegistry,
  type EffectiveProvider,
  EMBEDDING_SETTINGS_KEY,
  type ModelRow,
  secretBinding,
} from './providers/registry.js'
import { ProviderConfigError } from './providers/row-provider.js'
import { lockEmbeddingConfig } from './providers/seed.js'
import type { FetchFn } from './providers/util.js'
import { textArray } from './sql.js'

/** The fixed text of every test embed (section 6.3). */
export const TEST_EMBED_TEXT = 'Spoor embedding test.'
/** The width a test embed asks for when dims are detected: the most Spoor stores (also sizes the response cap). */
const PROBE_DIMS = EMBEDDING_DIMS_MAX
/** How long "Test connection" waits for a model list. */
const LIST_TIMEOUT_MS = 10_000
/** At most this many model ids are returned from a list (section 9.5). */
const LIST_MAX = 500

/** The provider config fields whose change changes what is sent where (section 6.4). */
const REQUEST_RELEVANT: readonly ProviderConfigField[] = [
  'base_url',
  'account_id',
  'keep_alive',
  'send_encoding_format',
  'allow_plain_http',
]

export type ProviderCreateInput = z.output<typeof providerCreateRequest>
export type ProviderPatchInput = z.output<typeof providerPatchRequest>
export type ProviderTestInput = z.output<typeof providerTestRequest>
export type ModelCreateInput = z.output<typeof modelCreateRequest>
export type ModelPatchInput = z.output<typeof modelPatchRequest>
export type ProviderDefaultModelInput = z.output<typeof providerDefaultModelRequest>
export type EmbeddingDefaultInput = z.output<typeof embeddingDefaultRequest>

/** `patchModel`: the row, and whether enabling it queued (or found) a pull of an Ollama model. */
export interface ModelPatchResult {
  model: ModelRow
  pulling: boolean
}

/** A stored provider as the service returns it: never the ciphertext, only whether there is one. */
export interface StoredProvider {
  id: string
  kind: ProviderKind
  label: string
  enabled: boolean
  config: ProviderConfig
  secret_set: boolean
  secret_updated_at: string | null
  default_model_id: string | null
}

/** A project that uses a model, for 409 `model_in_use` (`details.projects`). */
export interface ModelUse {
  slug: string
  name: string
  role: 'active' | 'target' | 'pinned'
  tag: string
}

/** The result of `createModel`: the stored row and what its test embed measured. */
export interface ModelCreateResult {
  model: ModelRow
  /** `pulling`: an Ollama model the server has not pulled yet; stored without a test embed (section 6.3). */
  test: { latency_ms: number | null; load_duration_ms: number | null; pulling: boolean }
}

export interface EmbeddingConfigServiceOptions {
  secrets: Secrets
  registry: DynamicEmbeddingRegistry
  /** Provider HTTP for the test embeds and model lists (tests). */
  fetch?: FetchFn
  /** The DNS lookup of the destination check (tests). */
  lookup?: LookupFn
  /** Provider object factory (tests; default `buildProvider`). */
  build?: BuildProvider
  /** The process's inline health cache, dropped after a backoff reset (`SearchService.health`). */
  health?: { invalidate(): void }
  /** An Ollama model stored before it is pulled: the Ollama manager queues the pull (section 8). */
  onModelNeedsPull?: (providerId: string, model: string) => void
  /**
   * An Ollama model enabled again (section 6.4): the Ollama manager queues an `enable` pull when the last probe
   * does not list it, else runs `/api/show`. Resolves true when a pull of it is open.
   */
  onModelEnabled?: (providerId: string, model: string, tag: string) => Promise<boolean>
}

/** A model row as `execute` types it. */
type ModelDbRow = ModelRow & Record<string, unknown>

type ProviderDbRow = {
  id: string
  kind: ProviderKind
  label: string
  enabled: boolean
  config: ProviderConfig
  secret_enc: string | null
  secret_updated_at: Date | string | null
  default_model_id: string | null
}

const iso = (v: Date | string | null): string | null =>
  v === null ? null : v instanceof Date ? v.toISOString() : new Date(v).toISOString()

function stored(r: ProviderDbRow): StoredProvider {
  return {
    id: r.id,
    kind: r.kind,
    label: r.label,
    enabled: r.enabled,
    config: r.config ?? {},
    secret_set: r.secret_enc !== null,
    secret_updated_at: iso(r.secret_updated_at),
    default_model_id: r.default_model_id,
  }
}

function invalid(path: string, message: string, text = 'Invalid input.'): ApiError {
  return new ApiError('invalid_input', { message: text, details: { issues: [{ path, message }] } })
}

function notFound(what: string): ApiError {
  return new ApiError('not_found', { message: `No such embedding ${what}.` })
}

/** An outbound URL refused on save: 400 with the reason's code (section 9.5). */
function urlError(err: OutboundUrlError, path = 'config.base_url'): ApiError {
  if (err.reason === 'blocked_destination') {
    return new ApiError('blocked_destination', {
      message: 'Link-local and metadata addresses are not allowed as provider URLs.',
      details: { issues: [{ path, message: 'blocked destination' }] },
    })
  }
  if (err.reason === 'plain_http_with_key') {
    return new ApiError('plain_http_secret', {
      message: 'A key is not sent over plain http to a public host.',
      hint: 'Use https, or allow plain http for this provider.',
      details: { issues: [{ path, message: 'plain http with a key' }] },
    })
  }
  return invalid(path, 'not a valid provider URL')
}

const hostOf = (url: string | undefined): string | null => {
  if (!url) return null
  try {
    return new URL(url).host
  } catch {
    return null
  }
}

const originOf = (url: string | undefined): string | null => {
  if (!url) return null
  try {
    return secretOrigin(url)
  } catch {
    return null
  }
}

/** `config` with a patch applied: `undefined` keeps a field, `null` removes it (`keep_alive`). */
function mergeConfig(cur: ProviderConfig, patch: ProviderConfig | undefined): ProviderConfig {
  const out: Record<string, unknown> = { ...cur }
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (v === undefined) continue
    if (v === null) delete out[k]
    else out[k] = v
  }
  return out as ProviderConfig
}

/** The width a `dims_mismatch` error reports (`the model returned width N, ...`). */
function returnedWidth(err: ProviderError): number | null {
  const m = /returned width (\d+)/.exec(err.message)
  return m ? Number(m[1]) : null
}

export class EmbeddingConfigService {
  readonly #deps: ServerDeps
  readonly #opts: EmbeddingConfigServiceOptions
  readonly #build: BuildProvider

  constructor(deps: ServerDeps, opts: EmbeddingConfigServiceOptions) {
    this.#deps = deps
    this.#opts = opts
    this.#build = opts.build ?? buildProvider
  }

  get #registry(): DynamicEmbeddingRegistry {
    return this.#opts.registry
  }

  // ---- reading ------------------------------------------------------------------------------------------

  /** A stored provider (without its ciphertext). */
  async provider(id: string): Promise<StoredProvider | null> {
    const r = await this.#deps.db.execute<ProviderDbRow>(sql`
      SELECT id, kind, label, enabled, config, secret_enc, secret_updated_at,
             default_model_id::text AS default_model_id
      FROM embedding_providers WHERE id = ${id}`)
    const row = r.rows[0]
    return row ? stored(row) : null
  }

  /** A stored model row by id. */
  async model(id: string): Promise<ModelRow | null> {
    const r = await this.#deps.db.execute<ModelDbRow>(sql`
      SELECT id::text AS id, provider_id, kind, tag, model, variant, dims, family, catalog_key, label,
             max_input_tokens, query_prefix, passage_prefix, options, ollama_digest, origin, enabled
      FROM embedding_models WHERE id::text = ${id}`)
    const row = r.rows[0]
    return row ? { ...row, dims: Number(row.dims) } : null
  }

  /**
   * Which projects would get a new target if `tag` became the default model of `providerId`: the projects that
   * follow that provider's default (no pinned model) and are not on it or headed to it (`dry_run`, section 6.4).
   */
  async retargetPreview(providerId: string, tag: string): Promise<{ slug: string; name: string }[]> {
    const rows = await this.#deps.db.execute<{
      slug: string
      name: string
      embedding_model: string
      embedding_target: string | null
      settings: unknown
    }>(
      sql`SELECT slug, name, embedding_model, embedding_target, settings FROM projects ORDER BY slug COLLATE "C"`,
    )
    return rows.rows
      .filter((r) => {
        const e = resolveProjectSettings(r.settings).embedding
        return (
          e.provider === providerId &&
          e.model === undefined &&
          r.embedding_model !== tag &&
          r.embedding_target !== tag
        )
      })
      .map((r) => ({ slug: r.slug, name: r.name }))
  }

  // ---- providers ----------------------------------------------------------------------------------------

  /** `POST /embedding/providers`. */
  async createProvider(ctx: UserContext, req: ProviderCreateInput): Promise<StoredProvider> {
    if (req.kind === 'local') throw invalid('kind', 'the built-in provider exists already')
    if (!providerIdAllowed(req.id, req.kind)) {
      throw new ApiError('reserved_id', {
        message: `The provider id "${req.id}" is reserved for the provider kind of the same name.`,
        details: { issues: [{ path: 'id', message: 'reserved' }] },
      })
    }
    const [unknownPath] = unknownConfigFields(req.kind, req.config)
    if (unknownPath !== undefined) throw invalid(unknownPath, `not a ${req.kind} field`)
    for (const f of PROVIDER_REQUIRED_CONFIG[req.kind])
      if (req.config[f] === undefined) throw invalid(`config.${f}`, 'required')
    if (PROVIDER_SECRET[req.kind] === 'none' && req.secret !== undefined)
      throw invalid('secret', 'this kind takes no secret')
    const config: ProviderConfig = { ...req.config }
    if (config.keep_alive === null) delete config.keep_alive
    // Ollama with a bearer key: auto-pull is off unless the admin turns it on (section 7.1)
    if (req.kind === 'ollama' && req.secret !== undefined && config.auto_pull === undefined)
      config.auto_pull = false
    await this.#checkUrl(config, req.secret !== undefined)
    const sealed =
      req.secret !== undefined ? this.#seal({ id: req.id, kind: req.kind, config }, req.secret) : null

    const row = await this.#write(async (tx) => {
      const exists = await tx.execute(sql`SELECT 1 FROM embedding_providers WHERE id = ${req.id}`)
      if (exists.rows.length > 0) {
        throw new ApiError('already_exists', { message: `An embedding provider "${req.id}" exists already.` })
      }
      const r = await tx.execute<ProviderDbRow>(sql`
        INSERT INTO embedding_providers (id, kind, label, enabled, config, secret_enc, secret_updated_at, updated_by)
        VALUES (${req.id}, ${req.kind}, ${req.label ?? ''}, ${req.enabled ?? true}, ${JSON.stringify(config)}::jsonb,
                ${sealed}, ${sealed ? sql`now()` : null}, ${ctx.user.id})
        RETURNING id, kind, label, enabled, config, secret_enc, secret_updated_at,
                  default_model_id::text AS default_model_id`)
      await writeAudit(tx, webActor(ctx), {
        action: 'embedding.provider.create',
        summary: `${ctx.user.email} added embedding provider ${req.id} (${req.kind})`,
        data: {
          provider: req.id,
          kind: req.kind,
          enabled: req.enabled ?? true,
          fields: Object.keys(config).sort(compareStrings),
          host: hostOf(config.base_url),
          ...(config.account_id ? { account_id: config.account_id } : {}),
          secret: sealed ? 'set' : 'unchanged',
        },
      })
      return r.rows[0] as ProviderDbRow
    })
    return stored(row)
  }

  /** `PATCH /embedding/providers/:id`. */
  async patchProvider(ctx: UserContext, id: string, req: ProviderPatchInput): Promise<StoredProvider> {
    let resetTags: string[] = []
    const row = await this.#write(async (tx) => {
      const cur = await this.#lockProvider(tx, id)
      const env = this.#envOf(cur)
      const locked: Record<string, string | undefined> = { ...(env?.locked ?? {}) }
      const [unknownPath] = unknownConfigFields(cur.kind, req.config ?? {})
      if (unknownPath !== undefined) throw invalid(unknownPath, `not a ${cur.kind} field`)
      const effectiveBefore = { ...(cur.config ?? {}), ...(env?.config ?? {}) }
      // env-set fields cannot change here
      for (const [field, value] of Object.entries(req.config ?? {})) {
        const by = locked[field]
        if (value !== undefined && by && (effectiveBefore as Record<string, unknown>)[field] !== value)
          throw envLocked(`config.${field}`, by)
      }
      if (req.enabled === false && cur.enabled !== false) {
        if (cur.id === 'local') throw builtin('The built-in provider cannot be disabled.')
        const by =
          locked.enabled ??
          (this.#registry.env.defaultProvider === cur.id ? 'SPOOR_EMBEDDING_DEFAULT' : undefined)
        if (by) throw envLocked('enabled', by)
      }
      if (typeof req.secret === 'string') {
        if (locked.secret) throw envLocked('secret', locked.secret)
        if (PROVIDER_SECRET[cur.kind] === 'none') throw invalid('secret', 'this kind takes no secret')
      }
      const config = mergeConfig(cur.config ?? {}, req.config)
      const effective = { ...config, ...(env?.config ?? {}) }
      for (const f of PROVIDER_REQUIRED_CONFIG[cur.kind])
        if (effective[f] === undefined) throw invalid(`config.${f}`, 'required')

      // the stored secret is bound to where it is sent (section 9.4)
      const moved =
        originOf(effective.base_url) !== originOf(effectiveBefore.base_url) ||
        (effective.account_id ?? null) !== (effectiveBefore.account_id ?? null)
      if (moved && cur.secret_enc !== null && req.secret === undefined) {
        throw new ApiError('secret_rebind_required', {
          message: 'The provider URL or account changed: enter the key again, or clear it.',
          hint: 'Send the key as `secret`, or `secret: null` to remove the stored one.',
          details: { issues: [{ path: 'secret', message: 'required with the new URL or account' }] },
        })
      }
      const willHaveSecret =
        typeof req.secret === 'string' ||
        (req.secret === undefined && cur.secret_enc !== null) ||
        !!env?.secret()
      if (
        req.config?.base_url !== undefined ||
        typeof req.secret === 'string' ||
        req.config?.allow_plain_http === false
      )
        await this.#checkUrl(effective, willHaveSecret)
      let sealed: string | null | undefined
      if (typeof req.secret === 'string')
        sealed = this.#seal({ id: cur.id, kind: cur.kind, config: effective }, req.secret)
      else if (req.secret === null) sealed = null

      // disabling: no model of it may be in use
      if (req.enabled === false && cur.enabled) {
        const tags = await this.#providerTags(tx, cur.id, true)
        await this.#assertUnused(tx, tags, { providerDefaultOk: true })
      }

      const fields = [
        ...(req.label !== undefined && req.label !== cur.label ? ['label'] : []),
        ...(req.enabled !== undefined && req.enabled !== cur.enabled ? ['enabled'] : []),
        ...Object.keys(req.config ?? {}).filter(
          (k) =>
            JSON.stringify((cur.config as Record<string, unknown>)[k]) !==
            JSON.stringify((config as Record<string, unknown>)[k]),
        ),
      ]
      const secretChange =
        sealed === undefined
          ? 'unchanged'
          : sealed === null
            ? cur.secret_enc
              ? 'cleared'
              : 'unchanged'
            : 'set'
      if (fields.length === 0 && secretChange === 'unchanged') return cur
      const relevant =
        secretChange !== 'unchanged' ||
        fields.some((f) => REQUEST_RELEVANT.includes(f as ProviderConfigField))

      // `config_changed_at` only for a request-relevant change: auto-pull's failure count starts there (§8.2)
      const r = await tx.execute<ProviderDbRow>(sql`
        UPDATE embedding_providers SET
          label = ${req.label ?? cur.label},
          enabled = ${req.enabled ?? cur.enabled},
          config = ${JSON.stringify(config)}::jsonb,
          ${sealed === undefined ? sql`` : sql`secret_enc = ${sealed}, secret_updated_at = now(),`}
          ${relevant ? sql`config_changed_at = now(),` : sql``}
          updated_at = now(), updated_by = ${ctx.user.id}
        WHERE id = ${cur.id}
        RETURNING id, kind, label, enabled, config, secret_enc, secret_updated_at,
                  default_model_id::text AS default_model_id`)
      if (relevant) {
        resetTags = await this.#providerTags(tx, cur.id, false)
        await this.#resetQueue(tx, resetTags)
      }
      await writeAudit(tx, webActor(ctx), {
        action: 'embedding.provider.update',
        summary: `${ctx.user.email} changed embedding provider ${cur.id}: ${[...fields, ...(secretChange !== 'unchanged' ? ['secret'] : [])].join(', ')}`,
        data: {
          provider: cur.id,
          fields,
          secret: secretChange,
          ...(fields.includes('base_url')
            ? { old_host: hostOf(effectiveBefore.base_url), new_host: hostOf(effective.base_url) }
            : {}),
          ...(fields.includes('account_id')
            ? {
                old_account_id: effectiveBefore.account_id ?? null,
                new_account_id: effective.account_id ?? null,
              }
            : {}),
        },
      })
      return r.rows[0] as ProviderDbRow
    })
    this.#afterReset(resetTags)
    return stored(row)
  }

  /** `DELETE /embedding/providers/:id`: with its models, none of which may be in use. */
  async deleteProvider(ctx: UserContext, id: string): Promise<void> {
    await this.#write(async (tx) => {
      const cur = await this.#lockProvider(tx, id)
      if (cur.id === 'local') throw builtin('The built-in provider cannot be deleted.')
      const env = this.#envOf(cur)
      if (env) throw envLocked('id', env.locked.enabled ?? 'env')
      if (this.#registry.env.defaultProvider === cur.id) throw envLocked('id', 'SPOOR_EMBEDDING_DEFAULT')
      const tags = await this.#providerTags(tx, cur.id, false)
      await this.#assertUnused(tx, tags, { providerDefaultOk: true })
      await tx.execute(sql`UPDATE embedding_providers SET default_model_id = NULL WHERE id = ${cur.id}`)
      await tx.execute(sql`DELETE FROM embedding_models WHERE provider_id = ${cur.id}`)
      await tx.execute(sql`DELETE FROM embedding_providers WHERE id = ${cur.id}`)
      await writeAudit(tx, webActor(ctx), {
        action: 'embedding.provider.delete',
        summary: `${ctx.user.email} deleted embedding provider ${cur.id} and its ${tags.length} model(s)`,
        data: { provider: cur.id, kind: cur.kind, models: tags },
      })
    })
  }

  /**
   * `POST /embedding/providers/:id/test` ("Test connection", section 9.4): unsaved config and secret allowed.
   * An unsaved URL or account never uses the stored secret (409 `secret_rebind_required` unless the request
   * sends one or `secret: null`). Returns what happened; a provider failure is a result, not an error.
   */
  async testProvider(ctx: UserContext, id: string, req: ProviderTestInput): Promise<ProviderTestResponse> {
    const cur = await this.#readProvider(id)
    const env = this.#envOf(cur)
    const [unknownPath] = unknownConfigFields(cur.kind, req.config ?? {})
    if (unknownPath !== undefined) throw invalid(unknownPath, `not a ${cur.kind} field`)
    const savedConfig = { ...(cur.config ?? {}), ...(env?.config ?? {}) }
    // env-set fields win over submitted ones, as they will when saved
    const config = { ...mergeConfig(cur.config ?? {}, req.config), ...(env?.config ?? {}) }
    const unsaved =
      originOf(config.base_url) !== originOf(savedConfig.base_url) ||
      (config.account_id ?? null) !== (savedConfig.account_id ?? null)
    let secret: string | null
    let usedStored = false
    if (req.secret !== undefined) secret = req.secret
    else if (env?.secret()) secret = env.secret()
    else if (cur.secret_enc !== null) {
      if (unsaved) {
        throw new ApiError('secret_rebind_required', {
          message:
            'The stored key is never sent to an unsaved URL or account: enter it again, or test without a key.',
          details: { issues: [{ path: 'secret', message: 'required with an unsaved URL or account' }] },
        })
      }
      const opened = this.#open(cur, savedConfig)
      if (opened instanceof SecretUnavailable) {
        return testResult({
          error: new ProviderError(
            'secret_unavailable',
            'the stored key cannot be decrypted; enter it again',
          ),
        })
      }
      secret = opened
      usedStored = true
    } else secret = null
    for (const f of PROVIDER_REQUIRED_CONFIG[cur.kind])
      if (config[f] === undefined) throw invalid(`config.${f}`, 'required')
    await this.#checkUrl(config, secret !== null)

    const eff = this.#effective(cur, config, secret)
    const list = await this.#listModels(eff, secret)
    const modelName = req.model ?? this.#testModelName(cur.id, list.models)
    let result: ProviderTestResponse
    if (modelName === null) {
      result = testResult({ ...(list.error ? { error: list.error } : {}), models: list.models })
    } else {
      const known = [...this.#registry.snapshot.models.values()].find(
        (m) => m.provider_id === cur.id && m.model === modelName && m.enabled,
      )
      const row = known ?? this.#draftRow(cur.id, cur.kind, modelName)
      let run = await this.#testEmbed(eff, row, secret, known === undefined)
      // a server that refuses `encoding_format`: try once without, and tell the admin to turn it off
      if (
        !run.ok &&
        cur.kind === 'openai_compatible' &&
        config.send_encoding_format !== false &&
        run.error?.status === 400
      ) {
        const retry = await this.#testEmbed(
          this.#effective(cur, { ...config, send_encoding_format: false }, secret),
          row,
          secret,
          known === undefined,
        )
        if (retry.ok) {
          run = {
            ...retry,
            ok: false,
            error: new ProviderError(
              'bad_input',
              'the server accepts the request only without encoding_format; turn off "Send encoding_format" for this provider',
            ),
          }
        }
      }
      result = testResult({ ...run, models: list.models })
    }
    if (!unsaved && req.secret === undefined) await this.#recordStatus(cur.id, result)
    if (usedStored || unsaved) {
      await writeAudit(this.#deps.db, webActor(ctx), {
        action: 'embedding.provider.test',
        summary: `${ctx.user.email} tested embedding provider ${cur.id}`,
        data: {
          provider: cur.id,
          host: hostOf(config.base_url),
          unsaved,
          stored_secret: usedStored,
          ok: result.ok,
        },
      })
    }
    return result
  }

  /**
   * `PUT /embedding/providers/:id/default-model`. With `dry_run`, only the projects that would be re-targeted.
   * Else the projects that follow the provider default get the new model as target (`syncEmbeddingTargets`).
   */
  async setProviderDefault(
    ctx: UserContext,
    id: string,
    req: ProviderDefaultModelInput,
  ): Promise<{ retargeted: { slug: string; name: string }[] }> {
    const preview = async () => {
      const cur = await this.#readProvider(id)
      const env = this.#envOf(cur)
      if (env?.locked.default_model) throw envLocked('model', env.locked.default_model)
      await this.#defaultCandidate(this.#deps.db, cur, req.model, false)
      return this.retargetPreview(id, req.model)
    }
    if (req.dry_run) return { retargeted: await preview() }
    let oldTag: string | null = null
    await this.#write(async (tx) => {
      const cur = await this.#lockProvider(tx, id)
      const env = this.#envOf(cur)
      if (env?.locked.default_model) throw envLocked('model', env.locked.default_model)
      const modelId = await this.#defaultCandidate(tx, cur, req.model, true)
      oldTag = this.#registry.snapshot.providers.get(cur.id)?.defaultModelTag ?? null
      await tx.execute(
        sql`UPDATE embedding_providers SET default_model_id = ${modelId}::uuid, updated_at = now(), updated_by = ${ctx.user.id} WHERE id = ${cur.id}`,
      )
      await writeAudit(tx, webActor(ctx), {
        action: 'embedding.provider.default_model',
        summary: `${ctx.user.email} set the default model of embedding provider ${cur.id} to ${req.model}`,
        data: { provider: cur.id, old: oldTag, new: req.model },
      })
    })
    // followers already on the new default drop a target they no longer need
    const followers = await this.#deps.db.execute<{ id: string; settings: unknown }>(sql`
      SELECT id, settings FROM projects WHERE embedding_model = ${req.model} AND embedding_target IS NOT NULL`)
    for (const f of followers.rows) {
      const e = resolveProjectSettings(f.settings).embedding
      if (e.provider === id && e.model === undefined)
        await this.#deps.db.execute(sql`UPDATE projects SET embedding_target = NULL WHERE id = ${f.id}`)
    }
    const changed = await syncEmbeddingTargets(this.#deps)
    if (changed.length > 0) this.#deps.ports.jobs.enqueue('reembed')
    return { retargeted: await this.#projectNames(changed) }
  }

  /** `PUT /embedding/default`: the instance default model (new projects, a later `_shared`). */
  async setInstanceDefault(ctx: UserContext, req: EmbeddingDefaultInput): Promise<{ model: string }> {
    if (this.#registry.env.defaultProvider !== null) throw envLocked('model', 'SPOOR_EMBEDDING_DEFAULT')
    const model = await modelByTagFresh(this.#registry, req.model)
    if (!model)
      throw invalid('model', 'not an enabled model', `Embedding model "${req.model}" is not enabled.`)
    await this.#write(async (tx) => {
      if (!(await lockAssignable(tx, this.#registry, req.model)))
        throw invalid('model', 'not an enabled model', `Embedding model "${req.model}" is not enabled.`)
      const old = await tx.execute<{ tag: string | null }>(
        sql`SELECT value->>'default_model' AS tag FROM instance_settings WHERE key = ${EMBEDDING_SETTINGS_KEY}`,
      )
      await tx.execute(sql`
        INSERT INTO instance_settings (key, value)
        VALUES (${EMBEDDING_SETTINGS_KEY}, jsonb_build_object('default_model', ${req.model}::text))
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`)
      await writeAudit(tx, webActor(ctx), {
        action: 'embedding.default',
        summary: `${ctx.user.email} set the default embedding model to ${req.model}`,
        data: { old: old.rows[0]?.tag ?? null, new: req.model },
      })
    })
    return { model: req.model }
  }

  /**
   * `POST /embedding/secrets/rekey` (section 9.3): every stored secret on the previous key id is re-encrypted with
   * the current key, by compare-and-swap, under the lock, with the generation replaced in the same transaction.
   */
  async rekey(ctx: UserContext): Promise<{ rekeyed: number }> {
    if (!this.#opts.secrets.keySet) throw secretsKeyMissing()
    return this.#write(async (tx) => {
      const rows = await tx.execute<ProviderDbRow>(sql`
        SELECT id, kind, label, enabled, config, secret_enc, secret_updated_at, NULL AS default_model_id
        FROM embedding_providers WHERE secret_enc IS NOT NULL ORDER BY id`)
      const result = await rekeySecrets(this.#opts.secrets, {
        list: async () =>
          rows.rows.flatMap((r) => {
            const binding = secretBinding({
              id: r.id,
              kind: r.kind,
              config: { ...(r.config ?? {}), ...(this.#envOf(r)?.config ?? {}) },
            })
            return binding && r.secret_enc ? [{ id: r.id, binding, sealed: r.secret_enc }] : []
          }),
        swap: async (pid, prev, next) => {
          const u = await tx.execute(sql`
            UPDATE embedding_providers SET secret_enc = ${next}, updated_at = now()
            WHERE id = ${pid} AND secret_enc = ${prev} RETURNING id`)
          return u.rows.length > 0
        },
      })
      // the AI judge's key is sealed with the same key and rotates with it (project-links.md section 11)
      const judgeRekeyed = await rekeyJudgeSecret(tx, this.#opts.secrets)
      // and so do the TOTP secrets of users (two-factor.md section 8)
      const totpRekeyed = await rekeyTotpSecrets(tx, this.#opts.secrets)
      const others = [
        ...(judgeRekeyed ? ['the AI judge key'] : []),
        ...(totpRekeyed ? [`${totpRekeyed} TOTP secret(s)`] : []),
      ]
      await writeAudit(tx, webActor(ctx), {
        action: 'embedding.secrets_rekeyed',
        summary: [
          `${ctx.user.email} re-encrypted ${result.rekeyed} embedding provider key(s)`,
          ...others,
        ].join(' and '),
        data: {
          count: result.rekeyed,
          ...(judgeRekeyed ? { judge: judgeRekeyed } : {}),
          ...(totpRekeyed ? { totp: totpRekeyed } : {}),
        },
      })
      return { rekeyed: result.rekeyed + judgeRekeyed + totpRekeyed }
    })
  }

  // ---- models -------------------------------------------------------------------------------------------

  /**
   * `POST /embedding/models` (section 6.3): from the catalog or custom; a test embed of `TEST_EMBED_TEXT`
   * through the new provider object within its `testTimeoutMs` (dims detected when not given), then the row,
   * the generation and the tag's HNSW index. An Ollama model the server does not have yet is stored without the
   * test (`pulling`) when its width is known.
   */
  async createModel(ctx: UserContext, req: ModelCreateInput): Promise<ModelCreateResult> {
    const cur = await this.#readProvider(req.provider, 'provider')
    if (cur.kind === 'local') throw invalid('provider', 'the built-in provider has its one model')
    const draft = this.#modelDraft(cur, req)
    const env = this.#envOf(cur)
    const config = { ...(cur.config ?? {}), ...(env?.config ?? {}) }
    let secret: string | null = env?.secret() ?? null
    if (secret === null && cur.secret_enc !== null) {
      const opened = this.#open(cur, config)
      if (opened instanceof SecretUnavailable)
        throw testFailed('secret_unavailable', 'the stored key cannot be decrypted; enter it again')
      secret = opened
    }
    if (draft.dims !== null)
      await this.#assertNewTag(this.#deps.db, embeddingTag(cur.id, draft.model, draft.variant, draft.dims))

    // the test embed, outside any transaction
    const eff = this.#effective(cur, config, secret)
    const run = await this.#testEmbed(
      eff,
      this.#row(cur.id, cur.kind, draft, draft.dims ?? PROBE_DIMS),
      secret,
      draft.dims === null,
    )
    let dims = draft.dims
    let pulling = false
    if (!run.ok) {
      const err = run.error as ProviderError
      if (cur.kind === 'ollama' && err.kind === 'not_found' && dims !== null) pulling = true
      else throw testFailed(err.kind, err.message, run.dims ?? undefined)
    } else if (dims === null) dims = run.dims
    if (dims === null || dims < 1 || dims > EMBEDDING_DIMS_MAX) {
      throw testFailed(
        'dims_mismatch',
        `dims_mismatch: the model returns ${run.dims} dimensions; Spoor stores at most ${EMBEDDING_DIMS_MAX}: give dims with send_dimensions, or choose another model`,
        run.dims ?? undefined,
      )
    }
    const row = this.#row(cur.id, cur.kind, draft, dims)
    const created = await this.#write(async (tx) => {
      const p = await this.#lockProvider(tx, cur.id)
      if (p.kind !== cur.kind) throw notFound('provider')
      await this.#assertNewTag(tx, row.tag)
      const r = await tx.execute<ModelDbRow>(sql`
        INSERT INTO embedding_models (provider_id, kind, tag, model, variant, dims, family, catalog_key, label,
                                      max_input_tokens, query_prefix, passage_prefix, options, origin, updated_by)
        VALUES (${row.provider_id}, ${row.kind}, ${row.tag}, ${row.model}, ${row.variant}, ${row.dims}, ${row.family},
                ${row.catalog_key}, ${row.label}, ${row.max_input_tokens}, ${row.query_prefix}, ${row.passage_prefix},
                ${JSON.stringify(row.options)}::jsonb, 'admin', ${ctx.user.id})
        RETURNING id::text AS id, provider_id, kind, tag, model, variant, dims, family, catalog_key, label,
                  max_input_tokens, query_prefix, passage_prefix, options, ollama_digest, origin, enabled`)
      await writeAudit(tx, webActor(ctx), {
        action: 'embedding.model.create',
        summary: `${ctx.user.email} added embedding model ${row.tag}`,
        data: {
          provider: row.provider_id,
          tag: row.tag,
          catalog_key: row.catalog_key,
          dims: row.dims,
          pulling,
          ...(run.latency_ms !== null ? { latency_ms: run.latency_ms } : {}),
        },
      })
      const out = r.rows[0] as ModelRow
      return { ...out, dims: Number(out.dims) }
    })
    await this.#ensureIndex(created.tag, created.dims)
    if (pulling) this.#opts.onModelNeedsPull?.(created.provider_id, created.model)
    return {
      model: created,
      test: { latency_ms: run.latency_ms, load_duration_ms: run.load_duration_ms, pulling },
    }
  }

  /**
   * `PATCH /embedding/models/:id`: only `label` and `enabled` change (the identity is immutable, ADR-0068).
   * Enabling an Ollama model pulls it when the last probe does not list it (`pulling`, section 6.4).
   */
  async patchModel(ctx: UserContext, id: string, req: ModelPatchInput): Promise<ModelPatchResult> {
    let enabledNow = false
    const row = await this.#write(async (tx) => {
      const cur = await this.#lockModel(tx, id)
      const fields: string[] = []
      if (req.label !== undefined && req.label !== cur.label) fields.push('label')
      if (req.enabled !== undefined && req.enabled !== cur.enabled) fields.push('enabled')
      if (fields.length === 0) return cur
      if (req.enabled === false) await this.#assertRemovable(tx, cur, 'disabled')
      enabledNow = req.enabled === true
      const r = await tx.execute<ModelDbRow>(sql`
        UPDATE embedding_models SET label = ${req.label ?? cur.label}, enabled = ${req.enabled ?? cur.enabled},
               updated_at = now(), updated_by = ${ctx.user.id}
        WHERE id = ${cur.id}::uuid
        RETURNING id::text AS id, provider_id, kind, tag, model, variant, dims, family, catalog_key, label,
                  max_input_tokens, query_prefix, passage_prefix, options, ollama_digest, origin, enabled`)
      await writeAudit(tx, webActor(ctx), {
        action: 'embedding.model.update',
        summary: `${ctx.user.email} changed embedding model ${cur.tag}: ${fields.join(', ')}`,
        data: {
          provider: cur.provider_id,
          tag: cur.tag,
          fields,
          ...(req.enabled !== undefined ? { enabled: req.enabled } : {}),
        },
      })
      const out = r.rows[0] as ModelRow
      return { ...out, dims: Number(out.dims) }
    })
    let pulling = false
    if (enabledNow) {
      await this.#ensureIndex(row.tag, row.dims)
      if (row.kind === 'ollama')
        pulling = (await this.#opts.onModelEnabled?.(row.provider_id, row.model, row.tag)) ?? false
    }
    return { model: row, pulling }
  }

  /** `DELETE /embedding/models/:id`: only an unused model; its leftover chunks go with the re-embed job's sweep. */
  async deleteModel(ctx: UserContext, id: string): Promise<void> {
    await this.#write(async (tx) => {
      const cur = await this.#lockModel(tx, id)
      await this.#assertRemovable(tx, cur, 'deleted')
      await tx.execute(sql`DELETE FROM embedding_models WHERE id = ${cur.id}::uuid`)
      await writeAudit(tx, webActor(ctx), {
        action: 'embedding.model.delete',
        summary: `${ctx.user.email} deleted embedding model ${cur.tag}`,
        data: { provider: cur.provider_id, tag: cur.tag },
      })
    })
  }

  // ---- internals: transactions, locks, references ---------------------------------------------------------

  /**
   * One config write: the advisory lock, `fn`, a fresh generation id, commit, then this process's reload (a
   * failed reload is logged; the 15 s check retries it).
   */
  async #write<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const out = await withTx(this.#deps.db, async (tx) => {
      await lockEmbeddingConfig(tx)
      const r = await fn(tx)
      await bumpEmbeddingGeneration(tx)
      return r
    })
    await this.#registry.reload().catch((err: unknown) => {
      this.#deps.logger.warn({ err: (err as Error).message }, 'embedding config reload failed after a write')
    })
    return out
  }

  async #readProvider(id: string, path?: string): Promise<ProviderDbRow> {
    const r = await this.#deps.db.execute<ProviderDbRow>(sql`
      SELECT id, kind, label, enabled, config, secret_enc, secret_updated_at,
             default_model_id::text AS default_model_id
      FROM embedding_providers WHERE id = ${id}`)
    const row = r.rows[0]
    if (!row) throw path ? invalid(path, 'no such provider') : notFound('provider')
    return row
  }

  async #lockProvider(tx: Tx, id: string): Promise<ProviderDbRow> {
    const r = await tx.execute<ProviderDbRow>(sql`
      SELECT id, kind, label, enabled, config, secret_enc, secret_updated_at,
             default_model_id::text AS default_model_id
      FROM embedding_providers WHERE id = ${id} FOR UPDATE`)
    const row = r.rows[0]
    if (!row) throw notFound('provider')
    return row
  }

  async #lockModel(tx: Tx, id: string): Promise<ModelRow> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('model')
    const r = await tx.execute<ModelDbRow>(sql`
      SELECT id::text AS id, provider_id, kind, tag, model, variant, dims, family, catalog_key, label,
             max_input_tokens, query_prefix, passage_prefix, options, ollama_digest, origin, enabled
      FROM embedding_models WHERE id = ${id}::uuid FOR UPDATE`)
    const row = r.rows[0]
    if (!row) throw notFound('model')
    return { ...row, dims: Number(row.dims) }
  }

  /** The tags of a provider's models (enabled ones only, or all), locked `FOR UPDATE`. */
  async #providerTags(tx: Tx, providerId: string, enabledOnly: boolean): Promise<string[]> {
    const r = await tx.execute<{ tag: string }>(sql`
      SELECT tag FROM embedding_models
      WHERE provider_id = ${providerId} ${enabledOnly ? sql`AND enabled` : sql``}
      ORDER BY tag FOR UPDATE`)
    return r.rows.map((x) => x.tag)
  }

  /** The env provider of a stored row (same id and kind), or undefined. */
  #envOf(row: { id: string; kind: ProviderKind }): EnvProvider | undefined {
    return this.#registry.env.providers.find((e) => e.id === row.id && e.kind === row.kind)
  }

  /** Projects that use any of `tags`: active, target or pinned. */
  async #uses(tx: Tx, tags: readonly string[]): Promise<ModelUse[]> {
    if (tags.length === 0) return []
    const r = await tx.execute<{
      slug: string
      name: string
      embedding_model: string
      embedding_target: string | null
      pinned: string | null
    }>(sql`
      SELECT slug, name, embedding_model, embedding_target, settings->'embedding'->>'model' AS pinned
      FROM projects
      WHERE embedding_model = ANY(${textArray(tags)}) OR embedding_target = ANY(${textArray(tags)})
         OR settings->'embedding'->>'model' = ANY(${textArray(tags)})
      ORDER BY slug COLLATE "C"`)
    const set = new Set(tags)
    const out: ModelUse[] = []
    for (const p of r.rows) {
      if (set.has(p.embedding_model))
        out.push({ slug: p.slug, name: p.name, role: 'active', tag: p.embedding_model })
      if (p.embedding_target && set.has(p.embedding_target))
        out.push({ slug: p.slug, name: p.name, role: 'target', tag: p.embedding_target })
      if (p.pinned && set.has(p.pinned))
        out.push({ slug: p.slug, name: p.name, role: 'pinned', tag: p.pinned })
    }
    return out
  }

  /**
   * 409 when any of `tags` is in use (section 6.3): a default (409 `default_model`: the instance default, the
   * default of the provider `SPOOR_EMBEDDING_DEFAULT` names, and, unless `providerDefaultOk`, a provider's
   * default) or a project (409 `model_in_use`, `details.projects`).
   */
  async #assertUnused(tx: Tx, tags: readonly string[], opts: { providerDefaultOk: boolean }): Promise<void> {
    if (tags.length === 0) return
    const set = new Set(tags)
    const refs: string[] = []
    const stored = await tx.execute<{ tag: string | null }>(
      sql`SELECT value->>'default_model' AS tag FROM instance_settings WHERE key = ${EMBEDDING_SETTINGS_KEY}`,
    )
    const instanceStored = stored.rows[0]?.tag ?? null
    if ((instanceStored && set.has(instanceStored)) || set.has(this.#registry.defaultProvider.tag))
      refs.push('instance_default')
    if (!opts.providerDefaultOk) {
      const defaults = await tx.execute<{ tag: string }>(sql`
        SELECT m.tag FROM embedding_providers p JOIN embedding_models m ON m.id = p.default_model_id
        WHERE m.tag = ANY(${textArray(tags)})`)
      const effective = [...this.#registry.snapshot.providers.values()].map((p) => p.defaultModelTag)
      if (defaults.rows.length > 0 || effective.some((t) => t !== null && set.has(t)))
        refs.push('provider_default')
    }
    if (refs.length > 0) {
      throw new ApiError('default_model', {
        message: 'This model is a default model: choose another default first.',
        details: { refs, tags },
      })
    }
    const uses = await this.#uses(tx, tags)
    if (uses.length > 0) {
      throw new ApiError('model_in_use', {
        message: `This model is used by ${new Set(uses.map((u) => u.slug)).size} project(s).`,
        hint: 'Move those projects to another model first.',
        details: { projects: uses, refs: [] },
      })
    }
  }

  /** A model may be disabled or deleted: not built in, not named by env, not a default, not used. */
  async #assertRemovable(tx: Tx, m: ModelRow, what: 'disabled' | 'deleted'): Promise<void> {
    if (m.origin === 'builtin' || m.provider_id === 'local')
      throw builtin(`The built-in model cannot be ${what}.`)
    const env = this.#registry.env.providers.find((e) => e.id === m.provider_id && e.model.tag === m.tag)
    if (env?.modelLocked) throw envLocked('model', env.locked.default_model ?? 'env')
    await this.#assertUnused(tx, [m.tag], { providerDefaultOk: false })
  }

  /** 409 `already_exists` for a configured tag, 409 `tag_has_data` for a tag with chunks (section 6.3). */
  async #assertNewTag(tx: DbOrTx, tag: string): Promise<void> {
    const exists = await tx.execute(sql`SELECT 1 FROM embedding_models WHERE tag = ${tag}`)
    if (exists.rows.length > 0) {
      throw new ApiError('already_exists', {
        message: `The embedding model ${tag} exists already.`,
        details: { tag },
      })
    }
    const data = await tx.execute(sql`SELECT 1 FROM chunks WHERE model = ${tag} LIMIT 1`)
    if (data.rows.length > 0) {
      throw new ApiError('tag_has_data', {
        message: `Chunks with the tag ${tag} exist already (made with another configuration).`,
        hint: 'Give the model a variant, which makes another tag.',
        details: { tag },
      })
    }
  }

  /** The id of an enabled model `tag` of provider `p` (400 otherwise); `lock` takes `FOR SHARE` on it. */
  async #defaultCandidate(tx: DbOrTx, p: ProviderDbRow, tag: string, lock: boolean): Promise<string> {
    const r = await tx.execute<{ id: string; enabled: boolean }>(sql`
      SELECT id::text AS id, enabled FROM embedding_models
      WHERE tag = ${tag} AND provider_id = ${p.id} ${lock ? sql`FOR SHARE` : sql``}`)
    const row = r.rows[0]
    const forced = this.#envOf(p)?.model.tag === tag
    if (!row || (!row.enabled && !forced)) {
      throw invalid(
        'model',
        'not an enabled model of this provider',
        `Embedding model "${tag}" is not an enabled model of provider "${p.id}".`,
      )
    }
    return row.id
  }

  /**
   * Section 6.4: the parked and backing-off chunks of `tags` start again (`embed_attempts = 0`,
   * `embed_next_at = '-infinity'`) and their backoff is cleared.
   */
  async #resetQueue(tx: Tx, tags: string[]): Promise<void> {
    if (tags.length === 0) return
    await tx.execute(sql`
      UPDATE chunks SET embed_attempts = 0, embed_next_at = '-infinity', embed_error = NULL
      WHERE embedding IS NULL AND model = ANY(${textArray(tags)})
        AND (embed_attempts > 0 OR embed_next_at = 'infinity')`)
    await tx.execute(sql`
      UPDATE embedding_model_health SET backoff_until = NULL, updated_at = now()
      WHERE tag = ANY(${textArray(tags)})`)
  }

  /** After the commit of a reset: drop the inline backoff cache and nudge embed-pending. */
  #afterReset(tags: string[]): void {
    if (tags.length === 0) return
    this.#opts.health?.invalidate()
    this.#deps.ports.jobs.enqueue('embed-pending')
  }

  async #projectNames(ids: string[]): Promise<{ slug: string; name: string }[]> {
    if (ids.length === 0) return []
    const r = await this.#deps.db.execute<{ slug: string; name: string }>(sql`
      SELECT slug, name FROM projects WHERE id::text = ANY(${textArray(ids)}) ORDER BY slug COLLATE "C"`)
    return r.rows
  }

  async #ensureIndex(tag: string, dims: number): Promise<void> {
    try {
      await ensureHnswIndex(this.#deps, tag, dims)
    } catch (err) {
      this.#deps.logger.warn(
        { tag, err: (err as Error).message },
        'could not create the HNSW index of a model',
      )
    }
  }

  // ---- internals: secrets and URLs ----------------------------------------------------------------------

  #seal(p: { id: string; kind: ProviderKind; config: ProviderConfig }, secret: string): string {
    if (!this.#opts.secrets.keySet) throw secretsKeyMissing()
    const binding = secretBinding(p)
    if (!binding) throw invalid('config.base_url', 'a key needs a valid provider URL')
    return this.#opts.secrets.seal(binding, secret)
  }

  #open(row: ProviderDbRow, config: ProviderConfig): string | SecretUnavailable {
    const binding: SecretBinding | null = secretBinding({ id: row.id, kind: row.kind, config })
    if (!binding || !row.secret_enc || !this.#opts.secrets.keySet)
      return new SecretUnavailable('unknown_kid', null)
    return this.#opts.secrets.open(binding, row.secret_enc)
  }

  /** The literal URL check on save (section 9.5): no DNS lookup here; each request checks again with one. */
  async #checkUrl(config: ProviderConfig, withSecret: boolean): Promise<void> {
    if (!config.base_url) return
    try {
      await assertOutboundUrl(config.base_url, {
        withSecret,
        allowPlainHttp: config.allow_plain_http === true,
      })
    } catch (err) {
      if (err instanceof OutboundUrlError) throw urlError(err)
      throw err
    }
  }

  // ---- internals: test embeds and model lists -------------------------------------------------------------

  #effective(row: ProviderDbRow, config: ProviderConfig, secret: string | null): EffectiveProvider {
    const env = this.#envOf(row)
    return {
      id: row.id,
      kind: row.kind,
      label: row.label,
      enabled: true,
      config,
      secretSource: secret === null ? null : env?.secret() ? 'env' : 'db',
      secretEnc: null,
      locked: { ...(env?.locked ?? {}) },
      fromEnv: env !== undefined,
      unusable: null,
      defaultModelTag: null,
    }
  }

  /** The identity of a new model from the request (section 6.3); `dims` null = detect it by the test embed. */
  #modelDraft(p: ProviderDbRow, req: ModelCreateInput): ModelDraft {
    if (req.catalog_key !== undefined) {
      const entry = catalogByKey(req.catalog_key)
      if (!entry || entry.kind !== p.kind) throw invalid('catalog_key', `not a ${p.kind} catalog model`)
      const dims = req.dims ?? entry.dims
      if (!(entry.dims_options ?? [entry.dims]).includes(dims))
        throw invalid('dims', `one of ${(entry.dims_options ?? [entry.dims]).join(', ')}`)
      const options: EmbeddingModelOptions = { ...(entry.options ?? {}), ...(req.options ?? {}) }
      // another width than the catalog's default is asked for explicitly (Matryoshka)
      if (dims !== entry.dims) options.send_dimensions = true
      return {
        model: entry.model,
        variant: req.variant ?? entry.variant ?? '',
        dims,
        family: entry.family,
        catalog_key: entry.key,
        label: req.label ?? entry.label,
        max_input_tokens: req.max_input_tokens ?? entry.max_input_tokens,
        query_prefix: req.query_prefix ?? entry.query_prefix,
        passage_prefix: req.passage_prefix ?? entry.passage_prefix,
        options,
      }
    }
    const model = req.model as string
    const issue = modelNameIssue(p.kind, model)
    if (issue) throw invalid('model', issue)
    const options: EmbeddingModelOptions = { ...(req.options ?? {}) }
    // these APIs always get a width (Voyage `output_dimension`, Gemini `outputDimensionality`), or the model is
    // asked for one: the width cannot be detected
    if (req.dims === undefined && (options.send_dimensions || p.kind === 'voyage' || p.kind === 'gemini'))
      throw invalid('dims', 'required for this model (the width is sent to the API)')
    const entry = p.kind === 'ollama' ? catalogFor('ollama', model) : undefined
    return {
      model,
      variant: req.variant ?? '',
      dims: req.dims ?? null,
      family: p.kind === 'ollama' ? ollamaModelFamily(model) : null,
      catalog_key: null,
      label: req.label ?? '',
      max_input_tokens: req.max_input_tokens ?? entry?.max_input_tokens ?? 512,
      query_prefix: req.query_prefix ?? '',
      passage_prefix: req.passage_prefix ?? '',
      options,
    }
  }

  #row(providerId: string, kind: ProviderKind, d: ModelDraft, dims: number): ModelRow {
    return {
      id: 'draft',
      provider_id: providerId,
      kind,
      tag: embeddingTag(providerId, d.model, d.variant, dims),
      model: d.model,
      variant: d.variant,
      dims,
      family: d.family,
      catalog_key: d.catalog_key,
      label: d.label,
      max_input_tokens: d.max_input_tokens,
      query_prefix: d.query_prefix,
      passage_prefix: d.passage_prefix,
      options: d.options,
      ollama_digest: null,
      origin: 'admin',
      enabled: true,
    }
  }

  /** A row for "Test connection" with a model that is not configured: the catalog's values, else none. */
  #draftRow(providerId: string, kind: ProviderKind, model: string): ModelRow {
    const entry = catalogFor(kind, model)
    return this.#row(
      providerId,
      kind,
      {
        model,
        variant: entry?.variant ?? '',
        dims: null,
        family: entry?.family ?? null,
        catalog_key: entry?.key ?? null,
        label: '',
        max_input_tokens: entry?.max_input_tokens ?? 512,
        query_prefix: entry?.query_prefix ?? '',
        passage_prefix: entry?.passage_prefix ?? '',
        options: { ...(entry?.options ?? {}) },
      },
      entry?.dims ?? PROBE_DIMS,
    )
  }

  /** The model "Test connection" embeds with: the provider's default, else its first enabled model, else a listed one. */
  #testModelName(providerId: string, listed: string[] | null): string | null {
    const snap = this.#registry.snapshot
    const def = snap.providers.get(providerId)?.defaultModelTag
    const row =
      (def ? snap.models.get(def) : undefined) ??
      [...snap.models.values()].find((m) => m.provider_id === providerId && m.enabled)
    if (row) return row.model
    return listed?.[0] ?? null
  }

  /**
   * One embed of `TEST_EMBED_TEXT` through a provider object built from `row`, within its `testTimeoutMs`.
   * With `detect`, a `dims_mismatch` answer is a success that reports the width.
   */
  async #testEmbed(
    eff: EffectiveProvider,
    row: ModelRow,
    secret: string | null,
    detect: boolean,
  ): Promise<TestRun> {
    let obj: EmbeddingProvider | null
    try {
      obj = this.#build({
        provider: eff,
        model: row,
        secret,
        local: {
          modelDir: this.#deps.config.SPOOR_MODEL_DIR,
          threads: this.#deps.config.SPOOR_EMBED_THREADS,
        },
        fetch: this.#opts.fetch,
        lookup: this.#opts.lookup,
      })
    } catch (err) {
      if (err instanceof ProviderConfigError) throw invalid('model', err.message)
      throw err
    }
    if (!obj)
      throw invalid(
        'provider',
        `this server cannot build a model of kind ${eff.kind} with this configuration`,
      )
    const started = Date.now()
    try {
      await obj.ready()
      const [v] = await obj.embedPassages([TEST_EMBED_TEXT], {
        signal: AbortSignal.timeout(obj.testTimeoutMs),
      })
      return {
        ok: true,
        latency_ms: Date.now() - started,
        load_duration_ms: loadMs(obj),
        dims: v?.length ?? row.dims,
        error: null,
      }
    } catch (err) {
      const e = isProviderError(err) ? err : new ProviderError('bad_response', 'the test embed failed')
      const width = e.kind === 'dims_mismatch' ? returnedWidth(e) : null
      if (detect && width !== null) {
        return {
          ok: true,
          latency_ms: Date.now() - started,
          load_duration_ms: loadMs(obj),
          dims: width,
          error: null,
        }
      }
      return { ok: false, latency_ms: Date.now() - started, load_duration_ms: null, dims: width, error: e }
    }
  }

  /** The model ids an Ollama (`/api/tags`) or OpenAI-compatible (`/models`) server lists; best effort. */
  async #listModels(
    eff: EffectiveProvider,
    secret: string | null,
  ): Promise<{ models: string[] | null; error?: ProviderError }> {
    const base = eff.config.base_url
    if (!base || (eff.kind !== 'ollama' && eff.kind !== 'openai_compatible')) return { models: null }
    const url = eff.kind === 'ollama' ? `${base}/api/tags` : `${base}/models`
    try {
      await assertOutboundUrl(url, {
        resolve: true,
        withSecret: secret !== null,
        allowPlainHttp: eff.config.allow_plain_http === true,
        ...(this.#opts.lookup ? { lookup: this.#opts.lookup } : {}),
      })
      const fetchFn = this.#opts.fetch ?? ((u: string, init: RequestInit) => fetch(u, init))
      const res = await fetchFn(url, {
        method: 'GET',
        headers: secret ? { authorization: `Bearer ${secret}` } : {},
        signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
        redirect: 'error',
      })
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        return {
          models: null,
          error: new ProviderError(
            res.status === 401 || res.status === 403 ? 'auth' : 'unreachable',
            `the model list answered HTTP ${res.status}`,
          ),
        }
      }
      const body = (await readCappedJson(res, LIST_BODY_CAP)) as { models?: unknown; data?: unknown } | null
      const entries = eff.kind === 'ollama' ? body?.models : body?.data
      if (!Array.isArray(entries)) return { models: null }
      const key = eff.kind === 'ollama' ? 'name' : 'id'
      return {
        models: entries
          .map((e) => (e as Record<string, unknown> | null)?.[key])
          .filter((n): n is string => typeof n === 'string' && n.length <= 200)
          .slice(0, LIST_MAX),
      }
    } catch (err) {
      return {
        models: null,
        error: isProviderError(err) ? err : new ProviderError('unreachable', 'the server did not answer'),
      }
    }
  }

  /** "Test connection" of the saved config is the provider's last status (section 5, `embedding_provider_status`). */
  async #recordStatus(providerId: string, r: ProviderTestResponse): Promise<void> {
    const reachable =
      r.error === null || !['unreachable', 'timeout', 'secret_unavailable'].includes(r.error.kind)
    try {
      await this.#deps.db.execute(sql`
        INSERT INTO embedding_provider_status (provider_id, checked_at, reachable, error)
        VALUES (${providerId}, now(), ${reachable}, ${r.error ? r.error.message.slice(0, 300) : null})
        ON CONFLICT (provider_id) DO UPDATE
          SET checked_at = EXCLUDED.checked_at, reachable = EXCLUDED.reachable, error = EXCLUDED.error`)
    } catch (err) {
      this.#deps.logger.warn(
        { provider: providerId, err: (err as Error).message },
        'could not record the provider status',
      )
    }
  }
}

interface ModelDraft {
  model: string
  variant: string
  dims: number | null
  family: string | null
  catalog_key: string | null
  label: string
  max_input_tokens: number
  query_prefix: string
  passage_prefix: string
  options: EmbeddingModelOptions
}

interface TestRun {
  ok: boolean
  latency_ms: number | null
  load_duration_ms: number | null
  dims: number | null
  error: ProviderError | null
}

const loadMs = (obj: EmbeddingProvider): number | null => {
  const v = (obj as { lastLoadMs?: unknown }).lastLoadMs
  return typeof v === 'number' ? v : null
}

function testResult(r: Partial<TestRun> & { models?: string[] | null }): ProviderTestResponse {
  const error = r.error ?? null
  return {
    ok: r.ok ?? false,
    latency_ms: r.latency_ms ?? null,
    load_duration_ms: r.load_duration_ms ?? null,
    dims: r.dims ?? null,
    models: r.models ?? null,
    error: error ? { kind: error.kind, message: error.message } : null,
  }
}

function envLocked(path: string, by: string): ApiError {
  return new ApiError('env_locked', {
    message: `Set by ${by}. Remove the variable to change it here.`,
    details: { field: path, locked_by: by },
  })
}

function builtin(message: string): ApiError {
  return new ApiError('builtin', { message })
}

function secretsKeyMissing(): ApiError {
  return new ApiError('secrets_key_missing', {
    message: 'Set SPOOR_SECRETS_KEY to store keys in the database.',
    hint: 'Generate one with `openssl rand -base64 32`.',
  })
}

function testFailed(kind: string, message: string, dims?: number): ApiError {
  return new ApiError('test_failed', {
    message: 'The test embed failed.',
    details: { kind, message, ...(dims !== undefined ? { dims } : {}) },
  })
}

export function createEmbeddingConfigService(
  deps: ServerDeps,
  opts: EmbeddingConfigServiceOptions,
): EmbeddingConfigService {
  return new EmbeddingConfigService(deps, opts)
}
