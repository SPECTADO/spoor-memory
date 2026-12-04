/**
 * The AI judge's configuration and its guarded call (docs/design/project-links.md section 11).
 *
 * - One provider row (`judge_providers`, id `default`), set by an instance admin; the key is sealed like an embedding
 *   provider's (lib/secrets.ts, ADR-0067) and bound to the row, the kind and the origin it is sent to, so a changed
 *   URL needs the key again (409 `secret_rebind_required`). Database only: no env override.
 * - Instance settings (`instance_settings` key `judge`): the daily call cap, the text cut, the per-item top k and the
 *   cosine floor.
 * - `judge()` is what the later `link-judge` job calls: it needs an enabled provider with a readable key, the judge
 *   switch on in BOTH projects, and a call left in today's cap; the call is counted before it is made. A reply that
 *   fails the schema is dropped (`invalid`), a transport failure is `error` with the sanitised excerpt stored as the
 *   last error. Item text is never logged or stored here.
 * - The API never returns the key; audit rows hold no key.
 */
import {
  JUDGE_ANTHROPIC_BASE_URL,
  JUDGE_KIND_NEEDS_SECRET,
  JUDGE_SETTINGS_KEY,
  type JudgeConfigResponse,
  type JudgeDestinationJson,
  type JudgeKind,
  type JudgeProviderJson,
  type JudgeProviderPutRequest,
  type JudgeSettings,
  type JudgeStatusResponse,
  type JudgeTestRequest,
  type JudgeTestResponse,
  type JudgeVerdict,
  resolveJudgeSettings,
  resolveProjectSettings,
} from '@spoor/shared'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { instanceSettings, judgeProviders, projects } from '../../db/schema.js'
import { webActor, writeAudit } from '../../lib/audit.js'
import type { DbOrTx } from '../../lib/db.js'
import type { ServerDeps } from '../../lib/deps.js'
import { ApiError } from '../../lib/errors.js'
import {
  rekeySecrets,
  type SecretBinding,
  type Secrets,
  SecretsKeyMissingError,
  SecretUnavailable,
  secretOrigin,
} from '../../lib/secrets.js'
import type { UserContext } from '../auth/index.js'
import { isProviderError, ProviderError } from '../search/providers/errors.js'
import {
  assertOutboundUrl,
  bareHost,
  isLocalHost,
  type LookupFn,
  OutboundUrlError,
} from '../search/providers/http.js'
import type { FetchFn } from '../search/providers/util.js'
import { createJudgeClient, type JudgeClient, type JudgeClientInput, type JudgeUsage } from './clients.js'
import type { JudgePair } from './prompt.js'

/** The one provider row. */
export const JUDGE_PROVIDER_ID = 'default'

/** A fixed harmless pair for the test button: no instance data leaves the server. */
export const JUDGE_TEST_PAIR: JudgePair = {
  a: {
    type: 'fact',
    title: 'The test environment uses PostgreSQL 16',
    text: 'The shared test environment runs PostgreSQL 16 with the pgvector extension.',
  },
  b: {
    type: 'decision',
    title: 'Use PostgreSQL with pgvector for storage',
    text: 'We store notes and their embeddings in PostgreSQL with the pgvector extension.',
  },
}

export interface JudgeServiceOptions {
  secrets: Secrets
  fetch?: FetchFn
  lookup?: LookupFn
  /** For tests: a clock, and a client factory that replaces the real ones. */
  now?: () => Date
  clientFactory?: (input: JudgeClientInput) => JudgeClient
  /** Per-request timeout of the real clients (tests only). */
  timeoutMs?: number
}

type ProviderRow = typeof judgeProviders.$inferSelect

export function judgeBinding(kind: JudgeKind, baseUrl: string | null): SecretBinding | null {
  try {
    const origin =
      kind === 'anthropic' ? secretOrigin(JUDGE_ANTHROPIC_BASE_URL) : baseUrl ? secretOrigin(baseUrl) : null
    return origin ? { providerId: JUDGE_PROVIDER_ID, kind, origin, table: 'judge_providers' } : null
  } catch {
    return null
  }
}

export function judgeDestination(kind: JudgeKind, baseUrl: string | null): JudgeDestinationJson {
  if (kind === 'anthropic') return { kind, host: new URL(JUDGE_ANTHROPIC_BASE_URL).host, local: false }
  try {
    const u = new URL(baseUrl ?? '')
    return { kind, host: u.host, local: isLocalHost(bareHost(u.hostname)) }
  } catch {
    return { kind, host: '', local: false }
  }
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null)
const utcDay = (d: Date): string => d.toISOString().slice(0, 10)

const secretsKeyMissing = () =>
  new ApiError('secrets_key_missing', {
    message: 'Set SPOOR_SECRETS_KEY to store keys in the database.',
    hint: 'Generate one with `openssl rand -base64 32`.',
  })

const invalid = (path: string, message: string) =>
  new ApiError('invalid_input', { message: 'Invalid input.', details: { issues: [{ path, message }] } })

function urlError(err: OutboundUrlError): ApiError {
  if (err.reason === 'blocked_destination') {
    return new ApiError('blocked_destination', {
      message: 'Link-local and metadata addresses are not allowed as provider URLs.',
      details: { issues: [{ path: 'base_url', message: 'blocked destination' }] },
    })
  }
  if (err.reason === 'plain_http_with_key') {
    return new ApiError('plain_http_secret', {
      message: 'A key is not sent over plain http to a public host.',
      hint: 'Use https.',
      details: { issues: [{ path: 'base_url', message: 'plain http with a key' }] },
    })
  }
  return invalid('base_url', 'not a valid provider URL')
}

export type JudgeCallOutcome =
  | { ok: true; verdict: JudgeVerdict; usage: JudgeUsage; model: string }
  | {
      ok: false
      /** `disabled`: no usable provider; `project_off`: a project's switch is off; `budget`: today's cap is used;
       *  `invalid`: the reply failed the schema (dropped); `error`: the provider failed. */
      reason: 'disabled' | 'project_off' | 'budget' | 'invalid' | 'error'
      error?: { kind: string; message: string }
    }

/** After a provider failure the job leaves the provider alone for this long (the embedding providers' approach: health stays visible, no hammering). */
export const JUDGE_BACKOFF_MS = 30 * 60_000

export class JudgeService {
  readonly #deps: ServerDeps
  readonly #opts: JudgeServiceOptions

  constructor(deps: ServerDeps, opts: JudgeServiceOptions) {
    this.#deps = deps
    this.#opts = opts
  }

  #now(): Date {
    return this.#opts.now?.() ?? new Date()
  }

  // ---- reads -----------------------------------------------------------------------------------------------

  async #row(): Promise<ProviderRow | null> {
    const rows = await this.#deps.db
      .select()
      .from(judgeProviders)
      .where(eq(judgeProviders.id, JUDGE_PROVIDER_ID))
    return rows[0] ?? null
  }

  async readSettings(): Promise<JudgeSettings> {
    const rows = await this.#deps.db
      .select({ value: instanceSettings.value })
      .from(instanceSettings)
      .where(eq(instanceSettings.key, JUDGE_SETTINGS_KEY))
    return resolveJudgeSettings(rows[0]?.value ?? null)
  }

  /** The stored key opened, `null` when there is none, or the reason it cannot be read. */
  #openSecret(row: ProviderRow): string | null | SecretUnavailable {
    if (row.secretEnc === null) return null
    const binding = judgeBinding(row.kind, row.baseUrl)
    if (!binding) return new SecretUnavailable('malformed', null)
    if (!this.#opts.secrets.keySet) return new SecretUnavailable('unknown_kid', null)
    return this.#opts.secrets.open(binding, row.secretEnc)
  }

  #providerJson(row: ProviderRow): JudgeProviderJson {
    const opened = this.#openSecret(row)
    return {
      kind: row.kind,
      base_url: row.baseUrl,
      model: row.model,
      enabled: row.enabled,
      secret_set: row.secretEnc !== null,
      secret_readable: !(opened instanceof SecretUnavailable),
      secret_updated_at: iso(row.secretUpdatedAt),
      last_error: row.lastError,
      last_error_at: iso(row.lastErrorAt),
      last_ok_at: iso(row.lastOkAt),
      updated_at: row.updatedAt.toISOString(),
      destination: judgeDestination(row.kind, row.baseUrl),
    }
  }

  /** `GET /judge`. */
  async getConfig(): Promise<JudgeConfigResponse> {
    const { db } = this.#deps
    const row = await this.#row()
    const settings = await this.readSettings()
    const today = utcDay(this.#now())
    const since = utcDay(new Date(this.#now().getTime() - 13 * 86_400_000))
    const days = await db.execute<{
      day: string
      calls: string
      input_tokens: string
      output_tokens: string
    }>(sql`
      SELECT day::text AS day, sum(calls)::bigint AS calls, sum(input_tokens)::bigint AS input_tokens,
             sum(output_tokens)::bigint AS output_tokens
      FROM judge_usage WHERE day >= ${since}::date GROUP BY day ORDER BY day DESC`)
    const dayList = days.rows.map((r) => ({
      day: r.day,
      calls: Number(r.calls),
      input_tokens: Number(r.input_tokens),
      output_tokens: Number(r.output_tokens),
    }))
    const todayRow = dayList.find((d) => d.day === today) ?? {
      day: today,
      calls: 0,
      input_tokens: 0,
      output_tokens: 0,
    }
    const byProject = await db.execute<{
      slug: string
      calls: number
      input_tokens: string
      output_tokens: string
    }>(sql`
      SELECT p.slug, u.calls, u.input_tokens::text AS input_tokens, u.output_tokens::text AS output_tokens
      FROM (SELECT project_id, sum(calls)::int AS calls, sum(input_tokens) AS input_tokens,
                   sum(output_tokens) AS output_tokens
            FROM judge_usage WHERE day = ${today}::date GROUP BY project_id) u
      JOIN projects p ON p.id = u.project_id ORDER BY u.calls DESC, p.slug LIMIT 50`)
    return {
      provider: row ? this.#providerJson(row) : null,
      settings,
      secrets_key_set: this.#opts.secrets.keySet,
      usage: {
        today: todayRow,
        remaining_today: Math.max(0, settings.max_calls_per_day - todayRow.calls),
        days: dayList,
        projects_today: byProject.rows.map((r) => ({
          slug: r.slug,
          calls: Number(r.calls),
          input_tokens: Number(r.input_tokens),
          output_tokens: Number(r.output_tokens),
        })),
      },
    }
  }

  /** `GET /judge/status`: usable by any signed-in user; the destination is a host, never a URL or a key. */
  async status(): Promise<JudgeStatusResponse> {
    const row = await this.#row()
    if (!row) return { available: false, destination: null }
    const opened = this.#openSecret(row)
    const usable = row.enabled && !(opened instanceof SecretUnavailable) && this.#keyPresent(row, opened)
    return { available: usable, destination: judgeDestination(row.kind, row.baseUrl) }
  }

  #keyPresent(row: ProviderRow, opened: string | null | SecretUnavailable): boolean {
    return !JUDGE_KIND_NEEDS_SECRET[row.kind] || typeof opened === 'string'
  }

  // ---- writes ----------------------------------------------------------------------------------------------

  /** `PUT /judge/provider`. */
  async putProvider(
    ctx: UserContext,
    req: JudgeProviderPutRequest & { kind: JudgeKind; model: string; enabled: boolean },
  ): Promise<JudgeProviderJson> {
    const baseUrl = req.kind === 'anthropic' ? null : (req.base_url ?? null)
    const cur = await this.#row()
    const binding = judgeBinding(req.kind, baseUrl)
    if (!binding) throw invalid('base_url', 'not a valid provider URL')
    const hasNewSecret = typeof req.secret === 'string'
    const keepsSecret = req.secret === undefined && cur?.secretEnc != null
    // the stored key is bound to where it is sent: another kind or URL needs it entered again
    const curBinding = cur ? judgeBinding(cur.kind, cur.baseUrl) : null
    if (
      keepsSecret &&
      (!curBinding || curBinding.origin !== binding.origin || curBinding.kind !== binding.kind)
    ) {
      throw new ApiError('secret_rebind_required', {
        message: 'The stored key is bound to the old URL: enter it again, or remove it.',
        hint: 'Send the key as `secret`, or `secret: null` to remove the stored one.',
        details: { issues: [{ path: 'secret', message: 'required with the new URL' }] },
      })
    }
    const willHaveSecret = hasNewSecret || keepsSecret
    if (req.enabled && JUDGE_KIND_NEEDS_SECRET[req.kind] && !willHaveSecret) {
      throw invalid('secret', 'an API key is required to enable this kind')
    }
    await this.#checkUrl(req.kind, baseUrl, willHaveSecret)
    let sealed: string | null | undefined
    if (hasNewSecret) {
      try {
        sealed = this.#opts.secrets.seal(binding, req.secret as string)
      } catch (err) {
        if (err instanceof SecretsKeyMissingError) throw secretsKeyMissing()
        throw err
      }
    } else if (req.secret === null) sealed = null
    const now = this.#now()
    const secretChange = hasNewSecret ? 'set' : req.secret === null ? 'removed' : 'unchanged'
    const row = await this.#deps.db.transaction(async (tx) => {
      const values = {
        kind: req.kind,
        baseUrl,
        model: req.model,
        enabled: req.enabled,
        updatedAt: now,
        updatedBy: ctx.user.id,
        lastError: null,
        lastErrorAt: null,
        ...(sealed === undefined ? {} : { secretEnc: sealed, secretUpdatedAt: now }),
      }
      const out = await tx
        .insert(judgeProviders)
        .values({ id: JUDGE_PROVIDER_ID, ...values })
        .onConflictDoUpdate({ target: judgeProviders.id, set: values })
        .returning()
      // a project's judge switch is consent to the destination it was shown: another kind or host (or a first
      // provider) switches every project's judge off, audited in each, so item text never follows a new destination
      const before = cur ? judgeDestination(cur.kind, cur.baseUrl) : null
      const after = judgeDestination(req.kind, baseUrl)
      if (!before || before.kind !== after.kind || before.host !== after.host) {
        await this.#resetProjectSwitches(tx, ctx, after)
      }
      await writeAudit(tx, webActor(ctx), {
        action: 'judge.provider',
        summary: `${ctx.user.email} set the AI judge to ${req.kind} ${req.model} (${req.enabled ? 'on' : 'off'})`,
        data: {
          kind: req.kind,
          host: judgeDestination(req.kind, baseUrl).host,
          model: req.model,
          enabled: req.enabled,
          secret: secretChange,
        },
      })
      return out[0] as ProviderRow
    })
    return this.#providerJson(row)
  }

  async #resetProjectSwitches(tx: DbOrTx, ctx: UserContext, to: JudgeDestinationJson): Promise<void> {
    const off = await tx.execute<{ id: string; slug: string }>(sql`
      UPDATE projects SET settings = jsonb_set(settings, '{links,scan,judge}', 'false'::jsonb)
      WHERE settings #>> '{links,scan,judge}' = 'true'
      RETURNING id, slug`)
    for (const p of off.rows) {
      await writeAudit(tx, webActor(ctx), {
        projectId: p.id,
        action: 'project.settings',
        summary: `${ctx.user.email} changed the AI judge to ${to.kind} ${to.host || '(no host)'}: the judge of ${p.slug} is off until its admin switches it on again`,
        data: {
          changed: ['links.scan.judge'],
          settings: { links: { scan: { judge: false } } },
          reason: 'judge_destination',
        },
      })
    }
  }

  async #checkUrl(kind: JudgeKind, baseUrl: string | null, withSecret: boolean): Promise<void> {
    if (kind === 'anthropic' || !baseUrl) return
    try {
      await assertOutboundUrl(baseUrl, { withSecret })
    } catch (err) {
      if (err instanceof OutboundUrlError) throw urlError(err)
      throw err
    }
  }

  /** `PUT /judge/settings`. */
  async putSettings(ctx: UserContext, value: JudgeSettings): Promise<JudgeSettings> {
    const now = this.#now()
    await this.#deps.db.transaction(async (tx) => {
      await tx
        .insert(instanceSettings)
        .values({ key: JUDGE_SETTINGS_KEY, value, updatedAt: now, updatedBy: ctx.user.id })
        .onConflictDoUpdate({
          target: instanceSettings.key,
          set: { value, updatedAt: now, updatedBy: ctx.user.id },
        })
      await writeAudit(tx, webActor(ctx), {
        action: 'judge.settings',
        summary: `${ctx.user.email} changed the AI judge budget (${value.max_calls_per_day} calls a day)`,
        data: { ...value },
      })
    })
    return value
  }

  // ---- the test call ---------------------------------------------------------------------------------------

  /**
   * `POST /judge/test`: the fixed sample pair through the saved provider, or through the values of the request
   * (nothing is stored). The stored key is never sent to an unsaved URL. A provider failure is a result, not an error.
   * It is not counted against the daily cap.
   */
  async test(req: JudgeTestRequest): Promise<JudgeTestResponse> {
    const cur = await this.#row()
    const kind = req.kind ?? cur?.kind
    if (!kind) throw invalid('kind', 'no provider is saved; send the values to test')
    const baseUrl =
      kind === 'anthropic'
        ? null
        : req.base_url !== undefined
          ? req.base_url
          : cur?.kind === kind
            ? cur.baseUrl
            : null
    const model = req.model ?? cur?.model
    if (!model) throw invalid('model', 'required')
    if (kind !== 'anthropic' && !baseUrl) throw invalid('base_url', 'required for this kind')
    let secret: string | null
    if (req.secret !== undefined) secret = req.secret
    else if (cur?.secretEnc != null) {
      const curBinding = judgeBinding(cur.kind, cur.baseUrl)
      const here = judgeBinding(kind, baseUrl)
      if (!curBinding || !here || curBinding.origin !== here.origin || curBinding.kind !== here.kind) {
        throw new ApiError('secret_rebind_required', {
          message: 'The stored key is never sent to an unsaved URL: enter it again, or test without a key.',
          details: { issues: [{ path: 'secret', message: 'required with an unsaved URL' }] },
        })
      }
      const opened = this.#openSecret(cur)
      if (opened instanceof SecretUnavailable) {
        return {
          ok: false,
          error: {
            kind: 'secret_unavailable',
            message: 'the stored key cannot be decrypted; enter it again',
          },
          duration_ms: 0,
        }
      }
      secret = opened
    } else secret = null
    await this.#checkUrl(kind, baseUrl, secret !== null)
    const settings = await this.readSettings()
    const started = Date.now()
    try {
      const client = this.#client({ kind, baseUrl, model, secret })
      const r = await client.judge(JUDGE_TEST_PAIR, { maxInputChars: settings.max_input_chars })
      return { ok: true, verdict: r.verdict, duration_ms: Date.now() - started }
    } catch (err) {
      const e = this.#asProviderError(err)
      return { ok: false, error: { kind: e.kind, message: e.message }, duration_ms: Date.now() - started }
    }
  }

  #client(input: JudgeClientInput): JudgeClient {
    const full: JudgeClientInput = {
      ...input,
      ...(this.#opts.fetch ? { fetch: this.#opts.fetch } : {}),
      ...(this.#opts.lookup ? { lookup: this.#opts.lookup } : {}),
      ...(this.#opts.timeoutMs ? { timeoutMs: this.#opts.timeoutMs } : {}),
    }
    return (this.#opts.clientFactory ?? createJudgeClient)(full)
  }

  #asProviderError(err: unknown): ProviderError {
    if (isProviderError(err)) return err
    return new ProviderError('unreachable', 'the judge call failed')
  }

  // ---- the guarded call (the later link-judge job) -----------------------------------------------------------

  /**
   * Judge one pair. `srcProjectId` is the consumer project (its usage row), `dstProjectId` the provider; the judge switch
   * must be on in both. The call is counted in `judge_usage` before it is made, under an advisory lock, so a daily cap
   * of N never lets N+1 calls start. Never throws on a provider failure.
   */
  async judge(input: {
    srcProjectId: string
    dstProjectId: string
    pair: JudgePair
    signal?: AbortSignal
  }): Promise<JudgeCallOutcome> {
    const { db } = this.#deps
    const row = await this.#row()
    if (!row?.enabled) return { ok: false, reason: 'disabled' }
    const opened = this.#openSecret(row)
    if (opened instanceof SecretUnavailable || !this.#keyPresent(row, opened)) {
      return { ok: false, reason: 'disabled' }
    }
    if (!(await this.#projectsOn([input.srcProjectId, input.dstProjectId]))) {
      return { ok: false, reason: 'project_off' }
    }
    const settings = await this.readSettings()
    const day = utcDay(this.#now())
    // every HTTP request that carries item text is one call (a client's JSON-mode retry reserves again)
    const reserve = () =>
      db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('spoor:judge_budget'))`)
        const used = await tx.execute<{ n: string }>(
          sql`SELECT coalesce(sum(calls), 0)::text AS n FROM judge_usage WHERE day = ${day}::date`,
        )
        if (Number(used.rows[0]?.n ?? 0) >= settings.max_calls_per_day) return false
        await tx.execute(sql`
          INSERT INTO judge_usage (day, provider_id, project_id, calls)
          VALUES (${day}::date, ${JUDGE_PROVIDER_ID}, ${input.srcProjectId}, 1)
          ON CONFLICT (day, provider_id, project_id) DO UPDATE SET calls = judge_usage.calls + 1`)
        return true
      })
    const reserved = await reserve()
    if (!reserved) return { ok: false, reason: 'budget' }
    try {
      const client = this.#client({ kind: row.kind, baseUrl: row.baseUrl, model: row.model, secret: opened })
      const r = await client.judge(input.pair, {
        maxInputChars: settings.max_input_chars,
        reserveExtraCall: reserve,
        ...(input.signal ? { signal: input.signal } : {}),
      })
      await db.execute(sql`
        UPDATE judge_usage SET input_tokens = input_tokens + ${r.usage.inputTokens},
                               output_tokens = output_tokens + ${r.usage.outputTokens}
        WHERE day = ${day}::date AND provider_id = ${JUDGE_PROVIDER_ID} AND project_id = ${input.srcProjectId}`)
      await db
        .update(judgeProviders)
        .set({ lastOkAt: this.#now() })
        .where(eq(judgeProviders.id, JUDGE_PROVIDER_ID))
      return { ok: true, verdict: r.verdict, usage: r.usage, model: row.model }
    } catch (err) {
      const e = this.#asProviderError(err)
      // the caller's own stop (shutdown, lost lease) is no provider failure: no last error, no backoff
      if (input.signal?.aborted) {
        return { ok: false, reason: 'error', error: { kind: 'aborted', message: 'the job was stopped' } }
      }
      // a malformed reply means the provider answered: it is no health failure and starts no backoff
      await db
        .update(judgeProviders)
        .set(
          e.kind === 'bad_response'
            ? { lastOkAt: this.#now() }
            : { lastError: e.message.slice(0, 300), lastErrorAt: this.#now() },
        )
        .where(eq(judgeProviders.id, JUDGE_PROVIDER_ID))
      return {
        ok: false,
        reason: e.kind === 'bad_response' ? 'invalid' : 'error',
        error: { kind: e.kind, message: e.message },
      }
    }
  }

  /**
   * What the `link-judge` job checks before it picks any pair: `disabled` (no enabled provider with a readable key),
   * `backoff` (the last call failed less than `JUDGE_BACKOFF_MS` ago and nothing succeeded since) or `ready`.
   */
  async readiness(): Promise<'disabled' | 'backoff' | 'ready'> {
    const row = await this.#row()
    if (!row?.enabled) return 'disabled'
    const opened = this.#openSecret(row)
    if (opened instanceof SecretUnavailable || !this.#keyPresent(row, opened)) return 'disabled'
    if (
      row.lastErrorAt &&
      (!row.lastOkAt || row.lastOkAt < row.lastErrorAt) &&
      this.#now().getTime() - row.lastErrorAt.getTime() < JUDGE_BACKOFF_MS
    ) {
      return 'backoff'
    }
    return 'ready'
  }

  async #projectsOn(ids: string[]): Promise<boolean> {
    const unique = [...new Set(ids)]
    const rows = await this.#deps.db
      .select({ id: projects.id, settings: projects.settings })
      .from(projects)
      .where(inArray(projects.id, unique))
    return (
      rows.length === unique.length && rows.every((r) => resolveProjectSettings(r.settings).links.scan.judge)
    )
  }
}

/**
 * The judge key in the "re-encrypt" step of a key rotation (`POST /embedding/secrets/rekey`): the same
 * compare-and-swap as the embedding providers', in the caller's transaction. Returns the number of rows changed.
 */
export async function rekeyJudgeSecret(db: DbOrTx, secrets: Secrets): Promise<number> {
  const rows = await db.select().from(judgeProviders).where(eq(judgeProviders.id, JUDGE_PROVIDER_ID))
  const row = rows[0]
  if (!row?.secretEnc) return 0
  const binding = judgeBinding(row.kind, row.baseUrl)
  if (!binding) return 0
  const { rekeyed } = await rekeySecrets(secrets, {
    list: async () => [{ id: row.id, binding, sealed: row.secretEnc as string }],
    swap: async (_id, prev, next) => {
      const u = await db
        .update(judgeProviders)
        .set({ secretEnc: next, updatedAt: new Date() })
        .where(and(eq(judgeProviders.id, JUDGE_PROVIDER_ID), eq(judgeProviders.secretEnc, prev)))
        .returning({ id: judgeProviders.id })
      return u.length > 0
    },
  })
  return rekeyed
}
