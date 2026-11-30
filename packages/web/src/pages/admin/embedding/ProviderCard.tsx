/**
 * One provider on the Providers tab (embedding-providers.md section 11.1): the header with badges and health,
 * the config form (env-locked fields read-only), the write-only key, Test connection, Save, Disable and Delete,
 * the Ollama server status with "Check now", the default model and the models table.
 */
import { type FormEvent, useState } from 'react'
import {
  useDeleteEmbeddingProvider,
  usePatchEmbeddingProvider,
  useProbeEmbeddingProvider,
  useSetProviderDefaultModel,
  useTestEmbeddingProvider,
} from '../../../api/hooks'
import type {
  CatalogModel,
  ModelJson,
  ProviderConfigField,
  ProviderDefaultModelResponse,
  ProviderJson,
  ProviderPatchRequest,
  ProviderTestResponse,
  PullJson,
} from '../../../api/types'
import { bytes, dateTime, fromNow, plural } from '../../../lib/format'
import { Alert, Badge, Button, ConfirmDialog, Input, Select, useToast } from '../../../ui'
import { AddModelDialog } from './AddModelDialog'
import { ConfigFields, type ConfigValues, configBody } from './ConfigFields'
import {
  ActionError,
  HealthBadge,
  HOST_CLASS_LABEL,
  KIND_LABEL,
  PullProgress,
  providerFromEnv,
  providerHealth,
  providerText,
} from './common'
import { ModelsTable } from './ModelsTable'

/** The form values of a provider's saved config: text fields as strings, flags as booleans. */
export function configValues(p: ProviderJson): ConfigValues {
  const out: ConfigValues = {}
  for (const [f, v] of Object.entries(p.config) as [ProviderConfigField, { value: unknown }][]) {
    out[f] = typeof v.value === 'boolean' ? v.value : typeof v.value === 'string' ? v.value : ''
  }
  return out
}

function lockedFields(p: ProviderJson): Partial<Record<ProviderConfigField, string | null>> {
  const out: Partial<Record<ProviderConfigField, string | null>> = {}
  for (const [f, v] of Object.entries(p.config) as [ProviderConfigField, { locked_by: string | null }][])
    out[f] = v.locked_by
  return out
}

const hostOf = (url: unknown): string => {
  if (typeof url !== 'string' || !url) return ''
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

type SecretMode = 'keep' | 'replace' | 'clear'

export function ProviderCard({
  provider: p,
  models,
  catalog,
  keySet,
  pulls,
}: {
  provider: ProviderJson
  models: ModelJson[]
  catalog: readonly CatalogModel[]
  /** `SPOOR_SECRETS_KEY` is set, so keys can be stored. */
  keySet: boolean
  pulls: PullJson[]
}) {
  const toast = useToast()
  const patch = usePatchEmbeddingProvider()
  const test = useTestEmbeddingProvider()
  const del = useDeleteEmbeddingProvider()
  const saved = configValues(p)
  const locked = lockedFields(p)
  const [label, setLabel] = useState(p.label)
  const [values, setValues] = useState<ConfigValues>(saved)
  const [secretMode, setSecretMode] = useState<SecretMode>('keep')
  const [secret, setSecret] = useState('')
  const [confirmUrl, setConfirmUrl] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [addModel, setAddModel] = useState(false)
  const [testResult, setTestResult] = useState<ProviderTestResponse | null>(null)

  const health = providerHealth(p)
  const fromEnv = providerFromEnv(p)
  const builtin = p.kind === 'local'
  const config = configBody(p.kind, values, saved, locked)
  const moved = config.base_url !== undefined || config.account_id !== undefined
  const storedSecret = !!p.secret?.set && !p.secret.locked_by
  const needsRebind = moved && storedSecret && secretMode === 'keep'
  const secretBody: ProviderPatchRequest['secret'] =
    secretMode === 'clear' ? null : secretMode === 'replace' && secret.trim() ? secret.trim() : undefined
  const dirty =
    label.trim() !== p.label ||
    Object.keys(config).length > 0 ||
    secretBody !== undefined ||
    secretMode === 'clear'
  // `_shared` is flagged, not counted, in `projects`; its text goes to the provider too
  const users =
    models.reduce((n, m) => n + m.projects.active + m.projects.target, 0) +
    (models.some((m) => m.projects.shared) ? 1 : 0)
  const pending = models.reduce((n, m) => n + (m.health?.pending ?? 0), 0)
  const parked = models.reduce((n, m) => n + (m.health?.parked ?? 0), 0)
  const openPulls = pulls.filter((x) => x.status === 'queued' || x.status === 'running')

  const reset = () => {
    setSecretMode('keep')
    setSecret('')
  }

  const save = () => {
    const body: ProviderPatchRequest = {}
    if (label.trim() !== p.label) body.label = label.trim()
    if (Object.keys(config).length > 0) body.config = config
    if (secretBody !== undefined) body.secret = secretBody
    patch.mutate(
      { id: p.id, body },
      {
        onSuccess: (next) => {
          setConfirmUrl(false)
          reset()
          setValues(configValues(next))
          setLabel(next.label)
          toast.success(`${next.label} saved.`)
        },
        onError: () => setConfirmUrl(false),
      },
    )
  }

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!dirty || needsRebind) return
    if (config.base_url !== undefined && users > 0) setConfirmUrl(true)
    else save()
  }

  const runTest = () => {
    setTestResult(null)
    test.mutate(
      {
        id: p.id,
        body: {
          ...(Object.keys(config).length > 0 ? { config } : {}),
          ...(secretBody !== undefined ? { secret: secretBody } : {}),
        },
      },
      { onSuccess: setTestResult },
    )
  }

  const setEnabled = (enabled: boolean) =>
    patch.mutate(
      { id: p.id, body: { enabled } },
      {
        onSuccess: (next) => toast.success(`${next.label} ${enabled ? 'enabled' : 'disabled'}.`),
        onError: (e) => toast.error(e),
      },
    )

  return (
    <article
      aria-labelledby={`provider-${p.id}`}
      className="space-y-4 rounded-lg border border-border bg-bg p-4"
    >
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 id={`provider-${p.id}`} className="flex flex-wrap items-center gap-2 text-base font-semibold">
            {p.label}
            <span className="font-mono text-xs font-normal text-muted">{p.id}</span>
            <span className="text-xs font-normal text-muted">{KIND_LABEL[p.kind]}</span>
          </h2>
          <div className="flex flex-wrap gap-1">
            <HealthBadge health={health} />
            {p.remote && <Badge>remote</Badge>}
            {p.host_class !== 'builtin' && <Badge>{HOST_CLASS_LABEL[p.host_class]}</Badge>}
            {fromEnv && <Badge>env</Badge>}
            {!p.enabled && <Badge tone="warning">disabled</Badge>}
            {pending > 0 && <Badge>{pending} pending</Badge>}
            {parked > 0 && <Badge tone="warning">{parked} parked</Badge>}
          </div>
          {health.detail && <p className="text-xs break-words text-danger">{health.detail}</p>}
          {p.status && (
            <p className="text-xs text-muted">
              {p.status.reachable ? 'Reachable' : 'Not reachable'}
              {p.status.version && ` · version ${providerText(p.status.version, 40)}`} · checked{' '}
              <span title={dateTime(p.status.checked_at)}>{fromNow(p.status.checked_at)}</span>
            </p>
          )}
        </div>
        {!builtin && (
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              onClick={() => setEnabled(!p.enabled)}
              disabled={!!p.enabled_locked_by}
              title={p.enabled_locked_by ? `Set by ${p.enabled_locked_by}` : undefined}
              loading={patch.isPending && patch.variables?.body.enabled !== undefined}
            >
              {p.enabled ? 'Disable' : 'Enable'}
            </Button>
            {!fromEnv && (
              <Button size="sm" variant="danger" onClick={() => setConfirmDelete(true)}>
                Delete
              </Button>
            )}
          </div>
        )}
      </header>

      {!builtin && (
        <form onSubmit={submit} className="space-y-3" aria-label={`Settings of ${p.label}`}>
          <Input label="Label" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={80} />
          <ConfigFields
            kind={p.kind}
            values={values}
            locked={locked}
            onChange={(f, v) => setValues((s) => ({ ...s, [f]: v }))}
          />
          {p.secret && (
            <SecretControl
              provider={p}
              keySet={keySet}
              mode={secretMode}
              value={secret}
              onMode={setSecretMode}
              onValue={setSecret}
            />
          )}
          {needsRebind && (
            <Alert tone="warning">
              The URL or account changed. The stored key is only sent where it was saved: enter the key again,
              or clear it.
            </Alert>
          )}
          {patch.error && patch.variables?.body.enabled === undefined && <ActionError error={patch.error} />}
          {test.error && <ActionError error={test.error} />}
          {testResult && <TestResult result={testResult} />}
          <div className="flex flex-wrap gap-2">
            <Button onClick={runTest} loading={test.isPending}>
              Test connection
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={!dirty || needsRebind}
              loading={patch.isPending && patch.variables?.body.enabled === undefined}
            >
              Save
            </Button>
          </div>
        </form>
      )}

      {p.ollama && <OllamaStatus provider={p} openPulls={openPulls} />}

      <section aria-label={`Models of ${p.label}`} className="space-y-2">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <DefaultModelSelect provider={p} models={models} />
          {!builtin && (
            <Button size="sm" onClick={() => setAddModel(true)}>
              Add model
            </Button>
          )}
        </div>
        <ModelsTable provider={p} models={models} pulls={pulls} />
      </section>

      <AddModelDialog provider={p} catalog={catalog} open={addModel} onClose={() => setAddModel(false)} />

      <ConfirmDialog
        open={confirmUrl}
        onClose={() => setConfirmUrl(false)}
        onConfirm={save}
        pending={patch.isPending}
        title={`Change the URL of ${p.label}?`}
        confirmLabel="Save"
      >
        {plural(users, 'project')} use this provider. Their text will be sent to{' '}
        <span className="font-mono">{hostOf(values.base_url)}</span>.
      </ConfirmDialog>

      <ConfirmDialog
        open={confirmDelete}
        onClose={() => {
          setConfirmDelete(false)
          del.reset()
        }}
        onConfirm={() =>
          del.mutate(p.id, {
            onSuccess: () => {
              setConfirmDelete(false)
              toast.success(`${p.label} deleted.`)
            },
          })
        }
        pending={del.isPending}
        danger
        title={`Delete ${p.label}?`}
        confirmLabel="Delete"
        error={del.error ? <ActionError error={del.error} /> : undefined}
      >
        Its unused models are deleted with it. A provider whose models projects still use cannot be deleted.
      </ConfirmDialog>
    </article>
  )
}

function SecretControl({
  provider: p,
  keySet,
  mode,
  value,
  onMode,
  onValue,
}: {
  provider: ProviderJson
  keySet: boolean
  mode: SecretMode
  value: string
  onMode: (m: SecretMode) => void
  onValue: (v: string) => void
}) {
  const s = p.secret
  if (!s) return null
  let state: string
  let tone: 'neutral' | 'success' | 'warning' | 'danger' = 'neutral'
  if (s.locked_by && !s.overridden_by_env) {
    state = `Set by ${s.locked_by}`
    tone = 'success'
  } else if (s.overridden_by_env) {
    state = `Ignored while ${s.locked_by ?? 'an env variable'} is set`
    tone = 'warning'
  } else if (s.set && !s.readable) {
    state = 'Unreadable: enter it again'
    tone = 'danger'
  } else if (s.set) {
    state = 'Set'
    tone = 'success'
  } else state = s.required ? 'Not set (required)' : 'Not set'
  const canStore = keySet && !s.locked_by
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-medium">API key</span>
        <Badge tone={tone}>{state}</Badge>
        {s.updated_at && s.set && !s.locked_by && (
          <span className="text-xs text-muted">changed {fromNow(s.updated_at)}</span>
        )}
        {mode === 'clear' && <Badge tone="warning">will be cleared on Save</Badge>}
      </div>
      {mode === 'replace' ? (
        <div className="flex flex-wrap items-end gap-2">
          <Input
            className="min-w-64 flex-1"
            label={`New key for ${p.label}`}
            type="password"
            autoComplete="new-password"
            spellCheck={false}
            value={value}
            onChange={(e) => onValue(e.target.value)}
            autoFocus
          />
          <Button size="sm" onClick={() => onMode('keep')}>
            Cancel
          </Button>
        </div>
      ) : (
        !s.locked_by && (
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={!canStore}
              title={keySet ? undefined : 'Set SPOOR_SECRETS_KEY to store keys in the database'}
              onClick={() => onMode('replace')}
            >
              {s.set ? 'Replace' : 'Set key'}
            </Button>
            {s.set && mode !== 'clear' && (
              <Button size="sm" onClick={() => onMode('clear')}>
                Clear
              </Button>
            )}
            {mode === 'clear' && (
              <Button size="sm" onClick={() => onMode('keep')}>
                Keep the key
              </Button>
            )}
          </div>
        )
      )}
    </div>
  )
}

function TestResult({ result: r }: { result: ProviderTestResponse }) {
  if (!r.ok)
    return (
      <Alert tone="danger" title="The test failed">
        {r.error ? (
          <>
            <span className="font-mono">{r.error.kind}</span>: {providerText(r.error.message)}
          </>
        ) : (
          'No answer.'
        )}
      </Alert>
    )
  const bits = [
    r.latency_ms !== null ? `${r.latency_ms} ms` : null,
    r.load_duration_ms ? `model load ${r.load_duration_ms} ms` : null,
    r.dims !== null ? `${r.dims} dims` : null,
  ].filter(Boolean)
  return (
    <Alert tone="success" title="Connected">
      {bits.join(' · ')}
      {r.models && r.models.length > 0 && (
        <p className="mt-1 text-xs">
          Models on the server:{' '}
          {r.models
            .slice(0, 20)
            .map((m) => providerText(m, 80))
            .join(', ')}
          {r.models.length > 20 && ` and ${r.models.length - 20} more`}
        </p>
      )}
    </Alert>
  )
}

function OllamaStatus({ provider: p, openPulls }: { provider: ProviderJson; openPulls: PullJson[] }) {
  const toast = useToast()
  const probe = useProbeEmbeddingProvider()
  const o = p.ollama
  if (!o) return null
  return (
    <section aria-label={`Ollama server of ${p.label}`} className="space-y-2 rounded-md bg-surface p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Ollama server</h3>
        <Button
          size="sm"
          loading={probe.isPending}
          onClick={() => probe.mutate(p.id, { onError: (e) => toast.error(e) })}
        >
          Check now
        </Button>
      </div>
      {!p.status ? (
        <p className="text-sm text-muted">Not checked yet.</p>
      ) : !p.status.reachable ? (
        <p className="text-sm text-danger">
          Not reachable{p.status.error ? `: ${providerText(p.status.error)}` : '.'}
        </p>
      ) : null}
      {o.models.length > 0 && (
        <div className="text-sm">
          <p className="text-xs font-medium text-muted">Models on the server</p>
          <ul className="flex flex-wrap gap-1 pt-1">
            {o.models.map((m) => (
              <li key={m.name}>
                <Badge tone={m.present_for.length > 0 ? 'success' : 'neutral'}>
                  <span className={m.present_for.length > 0 ? '' : 'text-muted'}>
                    {providerText(m.name, 80)}
                  </span>
                  <span className="font-normal text-muted">{bytes(m.size)}</span>
                </Badge>
              </li>
            ))}
          </ul>
        </div>
      )}
      {o.loaded.length > 0 && (
        <div className="text-sm">
          <p className="text-xs font-medium text-muted">Loaded</p>
          <ul className="pt-1 text-xs">
            {o.loaded.map((l) => (
              <li key={l.name}>
                <span className="font-mono">{providerText(l.name, 80)}</span> · {bytes(l.size_vram)} VRAM
                {l.expires_at && ` · unloads ${fromNow(l.expires_at)}`}
              </li>
            ))}
          </ul>
        </div>
      )}
      {o.auto_pull_stopped.length > 0 && (
        <p className="text-xs text-warning">
          Auto-pull stopped after 3 failures for:{' '}
          {o.auto_pull_stopped.map((m) => providerText(m, 80)).join(', ')}
        </p>
      )}
      {openPulls.map((x) => (
        <PullProgress key={x.id} pull={x} />
      ))}
    </section>
  )
}

function DefaultModelSelect({ provider: p, models }: { provider: ProviderJson; models: ModelJson[] }) {
  const toast = useToast()
  const set = useSetProviderDefaultModel()
  const [pending, setPending] = useState<{ model: string; dry: ProviderDefaultModelResponse } | null>(null)
  const choices = models.filter((m) => m.enabled || m.tag === p.default_model)
  if (choices.length === 0) return <span />
  const pick = (model: string) => {
    if (model === p.default_model) return
    set.mutate(
      { id: p.id, body: { model, dry_run: true } },
      { onSuccess: (dry) => setPending({ model, dry }), onError: (e) => toast.error(e) },
    )
  }
  const label = (tag: string) => models.find((m) => m.tag === tag)?.label ?? tag
  return (
    <>
      <Select
        className="min-w-64"
        label="Default model"
        hint="Projects that follow the provider default use it."
        value={p.default_model ?? ''}
        disabled={set.isPending}
        onChange={(e) => pick(e.target.value)}
      >
        {p.default_model === null && <option value="">None</option>}
        {choices.map((m) => (
          <option key={m.tag} value={m.tag}>
            {m.label} ({m.dims} dims)
          </option>
        ))}
      </Select>
      <ConfirmDialog
        open={pending !== null}
        onClose={() => setPending(null)}
        pending={set.isPending}
        title={`Make ${pending ? label(pending.model) : ''} the default of ${p.label}?`}
        confirmLabel="Change the default"
        onConfirm={() => {
          if (!pending) return
          set.mutate(
            { id: p.id, body: { model: pending.model } },
            {
              onSuccess: () => {
                setPending(null)
                toast.success(`Default of ${p.label} changed.`)
              },
              onError: (e) => toast.error(e),
            },
          )
        }}
      >
        {pending && pending.dry.retargeted.length === 0 ? (
          'No project re-embeds.'
        ) : (
          <>
            <p>{plural(pending?.dry.retargeted.length ?? 0, 'project')} will re-embed:</p>
            <ul className="mt-1 list-disc pl-5">
              {pending?.dry.retargeted.map((r) => (
                <li key={r.slug}>
                  {r.name} <span className="font-mono text-xs text-muted">{r.slug}</span>
                </li>
              ))}
            </ul>
          </>
        )}
      </ConfirmDialog>
    </>
  )
}
