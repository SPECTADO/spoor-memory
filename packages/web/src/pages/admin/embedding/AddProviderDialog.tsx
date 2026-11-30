/**
 * "Add provider" (embedding-providers.md section 11.1): kind, id (suggested from the kind; required and unique for
 * `openai_compatible`), label, config and key. The test route needs a stored provider, so the dialog saves first
 * and then runs "Test connection" on it, showing the result before it closes.
 */
import {
  PROVIDER_CONFIG_FIELDS,
  PROVIDER_ID_RE,
  PROVIDER_KINDS,
  PROVIDER_SECRET,
  providerIdAllowed,
} from '@spoor/shared'
import { type FormEvent, useState } from 'react'
import { ApiError } from '../../../api/client'
import { useCreateEmbeddingProvider, useTestEmbeddingProvider } from '../../../api/hooks'
import type { ProviderJson, ProviderKind, ProviderTestResponse } from '../../../api/types'
import { Alert, Button, Dialog, Input, issuesByField, Select } from '../../../ui'
import { ConfigFields, type ConfigValues, configBody } from './ConfigFields'
import { ActionError, KIND_LABEL, providerText } from './common'

const KINDS = PROVIDER_KINDS.filter((k) => k !== 'local')

/** A free id for the kind: the kind itself when it is free and allowed, else `<kind>-2`, `<kind>-3`, … */
export function suggestProviderId(kind: ProviderKind, taken: ReadonlySet<string>): string {
  if (kind === 'openai_compatible') return ''
  const base = kind
  if (!taken.has(base) && providerIdAllowed(base, kind)) return base
  for (let i = 2; i < 100; i++) {
    const id = `${base}-${i}`
    if (!taken.has(id) && providerIdAllowed(id, kind)) return id
  }
  return ''
}

function defaults(kind: ProviderKind): ConfigValues {
  const out: ConfigValues = {}
  for (const f of PROVIDER_CONFIG_FIELDS[kind]) {
    if (f === 'auto_pull' || f === 'send_encoding_format') out[f] = true
    else if (f === 'allow_plain_http') out[f] = false
    else out[f] = ''
  }
  return out
}

export function AddProviderDialog({
  open,
  onClose,
  providers,
  keySet,
}: {
  open: boolean
  onClose: () => void
  providers: readonly ProviderJson[]
  keySet: boolean
}) {
  return (
    <Dialog open={open} onClose={onClose} title="Add an embedding provider" size="lg">
      <AddProviderForm providers={providers} keySet={keySet} onClose={onClose} />
    </Dialog>
  )
}

function AddProviderForm({
  providers,
  keySet,
  onClose,
}: {
  providers: readonly ProviderJson[]
  keySet: boolean
  onClose: () => void
}) {
  const taken = new Set(providers.map((p) => p.id))
  const create = useCreateEmbeddingProvider()
  const test = useTestEmbeddingProvider()
  const [kind, setKind] = useState<ProviderKind>('ollama')
  const [id, setId] = useState(() => suggestProviderId('ollama', taken))
  const [label, setLabel] = useState('')
  const [values, setValues] = useState<ConfigValues>(() => defaults('ollama'))
  const [secret, setSecret] = useState('')
  const [idError, setIdError] = useState<string | null>(null)
  const [created, setCreated] = useState<ProviderJson | null>(null)
  const [result, setResult] = useState<ProviderTestResponse | null>(null)

  const secretRule = PROVIDER_SECRET[kind]
  const issues = create.error instanceof ApiError ? issuesByField(create.error.issues) : {}

  const pickKind = (k: ProviderKind) => {
    setKind(k)
    setId(suggestProviderId(k, taken))
    setValues(defaults(k))
    setIdError(null)
    create.reset()
  }

  const submit = (e: FormEvent) => {
    e.preventDefault()
    const clean = id.trim()
    if (!PROVIDER_ID_RE.test(clean))
      return setIdError('Lower-case letters, digits and -, starting with a letter (at most 32).')
    if (taken.has(clean)) return setIdError('A provider with this id exists already.')
    if (!providerIdAllowed(clean, kind))
      return setIdError('This id is reserved for the provider kind of that name.')
    setIdError(null)
    create.mutate(
      {
        id: clean,
        kind,
        ...(label.trim() ? { label: label.trim() } : {}),
        config: configBody(kind, values),
        ...(secretRule !== 'none' && secret.trim() ? { secret: secret.trim() } : {}),
      },
      {
        onSuccess: (p) => {
          setCreated(p)
          test.mutate({ id: p.id }, { onSuccess: setResult })
        },
      },
    )
  }

  if (created)
    return (
      <div className="space-y-4">
        <Alert tone="success" title={`${created.label} added`}>
          Add a model to it next, so projects can use it.
        </Alert>
        {test.isPending && <p className="text-sm text-muted">Testing the connection…</p>}
        {test.error && <ActionError error={test.error} />}
        {result &&
          (result.ok ? (
            <Alert tone="success" title="Connection test passed">
              {result.latency_ms !== null && `${result.latency_ms} ms`}
              {result.models && result.models.length > 0 && ` · ${result.models.length} models on the server`}
            </Alert>
          ) : (
            <Alert tone="danger" title="Connection test failed">
              {result.error && (
                <>
                  <span className="font-mono">{result.error.kind}</span>: {providerText(result.error.message)}
                </>
              )}
            </Alert>
          ))}
        <div className="flex justify-end">
          <Button variant="primary" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
    )

  return (
    <form onSubmit={submit} className="space-y-4">
      <Select
        label="Kind"
        value={kind}
        onChange={(e) => pickKind(e.target.value as ProviderKind)}
        options={KINDS.map((k) => ({ value: k, label: KIND_LABEL[k] }))}
      />
      <div className="grid gap-3 sm:grid-cols-2">
        <Input
          label="Id"
          hint={
            kind === 'openai_compatible'
              ? 'Required, such as lmstudio. It is part of every model tag and cannot change.'
              : 'Part of every model tag; it cannot change.'
          }
          error={idError ?? issues.id}
          value={id}
          onChange={(e) => setId(e.target.value)}
          required
          spellCheck={false}
          autoComplete="off"
        />
        <Input
          label="Label"
          hint="What admins and project admins see."
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          maxLength={80}
        />
      </div>
      <ConfigFields
        kind={kind}
        values={values}
        errors={issues}
        onChange={(f, v) => setValues((s) => ({ ...s, [f]: v }))}
      />
      {secretRule !== 'none' && (
        <Input
          label={secretRule === 'required' ? 'API key' : 'API key (optional)'}
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          value={secret}
          disabled={!keySet}
          required={secretRule === 'required' && keySet}
          error={issues.secret}
          hint={
            keySet
              ? 'Stored encrypted; never shown again.'
              : 'API keys can only come from env until SPOOR_SECRETS_KEY is set.'
          }
          onChange={(e) => setSecret(e.target.value)}
        />
      )}
      {create.error && <ActionError error={create.error} />}
      <div className="flex justify-end gap-2">
        <Button onClick={onClose}>Cancel</Button>
        <Button type="submit" variant="primary" loading={create.isPending}>
          Save and test
        </Button>
      </div>
    </form>
  )
}
