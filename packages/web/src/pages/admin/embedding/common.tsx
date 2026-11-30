/**
 * Small pieces shared by the tabs of `/admin/embedding` (embedding-providers.md section 11.1): provider text
 * cleaning, state tones and labels, the health dot, the pull progress bar and the 409 blocker list.
 */
import { stripControl } from '@spoor/shared'
import { ApiError } from '../../../api/client'
import type {
  EmbeddingHealthJson,
  ModelJson,
  ProviderHostClass,
  ProviderJson,
  PullJson,
} from '../../../api/types'
import { bytes, dateTime, fromNow } from '../../../lib/format'
import { Badge, type BadgeTone, cx } from '../../../ui'

/**
 * Text that came from a provider (error text, Ollama status, model names): control characters stripped and the
 * length capped (section 11). Rendered as React text only.
 */
export function providerText(s: string | null | undefined, max = 300): string {
  if (!s) return ''
  const t = stripControl(s).trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

export const HOST_CLASS_LABEL: Record<ProviderHostClass, string> = {
  builtin: 'built-in',
  self_hosted: 'self-hosted',
  vendor: 'vendor',
}

/** "a vendor service" / "a self-hosted server", for the egress confirms. */
export const HOST_CLASS_PHRASE: Record<ProviderHostClass, string> = {
  builtin: 'this server',
  self_hosted: 'a self-hosted server',
  vendor: 'a vendor service',
}

export const KIND_LABEL: Record<ProviderJson['kind'], string> = {
  local: 'Built-in',
  openai: 'OpenAI',
  voyage: 'Voyage AI',
  ollama: 'Ollama',
  cloudflare: 'Cloudflare Workers AI',
  gemini: 'Google Gemini',
  openai_compatible: 'OpenAI-compatible',
}

/** True when the provider has a value set by env (a field, the key, or the enabled switch). */
export function providerFromEnv(p: ProviderJson): boolean {
  return !!p.enabled_locked_by || !!p.secret?.locked_by || Object.values(p.config).some((f) => !!f?.locked_by)
}

export interface Health {
  tone: BadgeTone
  label: string
  /** One line of explanation (the error text, the backoff time); provider text already cleaned. */
  detail?: string
}

/** The provider's health: its state, then the last connection check. */
export function providerHealth(p: ProviderJson): Health {
  if (!p.enabled) return { tone: 'neutral', label: 'disabled' }
  if (p.state === 'secret_unavailable')
    return {
      tone: 'danger',
      label: 'key unreadable',
      detail: 'The stored key cannot be read: enter it again.',
    }
  if (p.state === 'env_conflict')
    return {
      tone: 'danger',
      label: 'env conflict',
      detail: 'Another provider owns the model this env configuration names.',
    }
  if (p.status && !p.status.reachable)
    return { tone: 'danger', label: 'unreachable', detail: providerText(p.status.error) || undefined }
  if (p.status?.reachable) return { tone: 'success', label: 'reachable' }
  return { tone: 'success', label: 'ok' }
}

const MODEL_STATE: Record<ModelJson['state'], Health> = {
  ok: { tone: 'success', label: 'ok' },
  pulling: { tone: 'accent', label: 'pulling' },
  secret_unavailable: { tone: 'danger', label: 'key unreadable' },
  provider_disabled: { tone: 'neutral', label: 'provider disabled' },
  model_changed: {
    tone: 'warning',
    label: 'model changed',
    detail: 'Ollama now serves other weights under this name. Embedding is stopped until you accept them.',
  },
  error: { tone: 'danger', label: 'error' },
}

export function backingOff(h: EmbeddingHealthJson | null, now = Date.now()): boolean {
  return !!h?.backoff_until && Date.parse(h.backoff_until) > now
}

/** The model's health: its state, then its disabled switch, backoff and failures. */
export function modelHealth(m: ModelJson, now = Date.now()): Health {
  const h = m.health
  if (m.state !== 'ok') return MODEL_STATE[m.state]
  if (!m.enabled) return { tone: 'neutral', label: 'disabled' }
  if (backingOff(h, now))
    return { tone: 'warning', label: 'backing off', detail: `until ${dateTime(h?.backoff_until)}` }
  if (h && h.consecutive_failures > 0) return { tone: 'danger', label: 'failing' }
  return MODEL_STATE.ok
}

/** `kind: message` of the model's last error, when it is newer than its last success. */
export function lastErrorText(h: EmbeddingHealthJson | null): string | null {
  if (!h?.last_error_at) return null
  if (h.last_ok_at && Date.parse(h.last_ok_at) > Date.parse(h.last_error_at)) return null
  const msg = providerText(h.last_error)
  return msg || h.last_error_kind || null
}

const DOT: Record<BadgeTone, string> = {
  neutral: 'bg-muted',
  accent: 'bg-accent',
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-danger',
}

/** A coloured dot plus the state as text (colour is never the only signal). */
export function HealthBadge({ health, className }: { health: Health; className?: string }) {
  return (
    <Badge tone={health.tone} className={className}>
      <span aria-hidden="true" className={cx('inline-block size-1.5 rounded-full', DOT[health.tone])} />
      {health.label}
    </Badge>
  )
}

/** A pull's progress bar (`completed / total`, `status_text`), or its outcome once it ended. */
export function PullProgress({ pull }: { pull: PullJson }) {
  const text = providerText(pull.status_text, 120)
  if (pull.status === 'failed')
    return (
      <p className="text-xs text-danger">
        Pull of <span className="font-mono">{providerText(pull.model, 160)}</span> failed
        {pull.error ? `: ${providerText(pull.error)}` : '.'}
      </p>
    )
  if (pull.status === 'done')
    return (
      <p className="text-xs text-muted">
        Pulled <span className="font-mono">{providerText(pull.model, 160)}</span> {fromNow(pull.finished_at)}.
      </p>
    )
  const pct =
    pull.total && pull.total > 0 && pull.completed !== null
      ? Math.min(100, Math.round((pull.completed / pull.total) * 100))
      : null
  return (
    <div className="space-y-1">
      <div className="flex justify-between gap-2 text-xs">
        <span>
          {pull.status === 'queued' ? 'Pull queued' : 'Pulling'}{' '}
          <span className="font-mono">{providerText(pull.model, 160)}</span>
          {text && <span className="text-muted"> · {text}</span>}
        </span>
        {pct !== null && (
          <span className="tabular-nums text-muted">
            {bytes(pull.completed)} / {bytes(pull.total)}
          </span>
        )}
      </div>
      <div
        role="progressbar"
        aria-label={`Pull of ${pull.model}`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct ?? undefined}
        aria-valuetext={pct === null ? text || pull.status : `${pct}%`}
        className="h-1.5 overflow-hidden rounded bg-surface-2"
      >
        <div
          className={cx('h-full bg-accent', pct === null && 'w-1/3 animate-pulse')}
          style={pct === null ? undefined : { width: `${pct}%` }}
        />
      </div>
    </div>
  )
}

/** The message of an action error, plus the blockers a 409 lists (`details.projects`, `details.refs`). */
export function ActionError({ error }: { error: unknown }) {
  if (!error) return null
  const api = error instanceof ApiError ? error : null
  const projects = Array.isArray(api?.details?.projects)
    ? (api.details.projects as { slug: string; name: string; role?: string }[])
    : []
  const refs = Array.isArray(api?.details?.refs) ? (api.details.refs as string[]) : []
  const testDetail =
    api?.code === 'test_failed' && api.details
      ? (api.details as { kind?: string; message?: string; dims?: number })
      : null
  return (
    <div role="alert" className="space-y-1 text-sm text-danger">
      <p>{api?.message ?? (error instanceof Error ? error.message : 'Something went wrong.')}</p>
      {api?.hint && <p className="text-muted">{api.hint}</p>}
      {testDetail && (
        <p>
          <span className="font-mono">{testDetail.kind}</span>: {providerText(testDetail.message)}
          {testDetail.dims !== undefined && ` (the model answers ${testDetail.dims} dims)`}
        </p>
      )}
      {api && api.issues.length > 0 && (
        <ul className="list-disc pl-5">
          {api.issues.map((i) => (
            <li key={`${i.path}-${i.message}`}>
              <span className="font-mono">{i.path}</span>: {i.message}
            </li>
          ))}
        </ul>
      )}
      {refs.length > 0 && <p>It is the {refs.map((r) => r.replace('_', ' ')).join(' and the ')}.</p>}
      {projects.length > 0 && (
        <ul className="list-disc pl-5 text-fg">
          {projects.map((p) => (
            <li key={`${p.slug}-${p.role ?? ''}`}>
              {p.name} <span className="font-mono text-xs text-muted">{p.slug}</span>
              {p.role && <span className="text-muted"> ({p.role})</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/**
 * A pulls list with the live versions of the open ones laid over it (matched by id), and the open pulls the list
 * does not have yet (queued after it loaded, say by the probe job) added in front, newest first.
 */
export function mergePulls(own: readonly PullJson[], open: readonly PullJson[]): PullJson[] {
  const live = new Map(open.map((p) => [p.id, p]))
  const known = new Set(own.map((p) => p.id))
  const added = open.filter((p) => !known.has(p.id)).sort((a, b) => b.created_at.localeCompare(a.created_at))
  return [...added, ...own.map((p) => live.get(p.id) ?? p)]
}

/** The newest pull of an Ollama model name (`embeddinggemma` and `embeddinggemma:latest` are one model). */
export function pullOf(pulls: readonly PullJson[], model: string): PullJson | undefined {
  const n = (s: string) => (s.includes(':') ? s : `${s}:latest`)
  return pulls
    .filter((p) => n(p.model) === n(model))
    .sort((a, b) => b.created_at.localeCompare(a.created_at))[0]
}
