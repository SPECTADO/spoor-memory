/**
 * The Providers tab (embedding-providers.md section 11.1): the secrets-key and jobs banners, the instance default
 * model, one card per provider and "Add provider".
 */
import { useState } from 'react'
import { useOpenPulls, useRekeyEmbeddingSecrets, useSetEmbeddingDefault } from '../../../api/hooks'
import type { EmbeddingConfigResponse, ModelJson, ProviderJson } from '../../../api/types'
import { plural } from '../../../lib/format'
import { Alert, Button, ConfirmDialog, Select, useToast } from '../../../ui'
import { AddProviderDialog } from './AddProviderDialog'
import { HOST_CLASS_PHRASE, mergePulls } from './common'
import { ProviderCard } from './ProviderCard'

export function ProvidersTab({ config }: { config: EmbeddingConfigResponse }) {
  const toast = useToast()
  const rekey = useRekeyEmbeddingSecrets()
  const open = useOpenPulls()
  const [adding, setAdding] = useState(false)
  const s = config.secrets
  const openPulls = open.data?.items ?? []

  return (
    <div className="space-y-6">
      {!s.key_set && (
        <Alert tone="warning" title="Keys cannot be stored">
          API keys can only come from env until <code className="font-mono">SPOOR_SECRETS_KEY</code> is set.
        </Alert>
      )}
      {s.unreadable > 0 && (
        <Alert tone="danger" title={`${plural(s.unreadable, 'stored key')} cannot be read`}>
          They were stored with another secrets key or another URL. Enter them again on their providers.
        </Alert>
      )}
      {s.on_previous_key > 0 && (
        <Alert tone="info" title={`${plural(s.on_previous_key, 'key')} use the previous secrets key`}>
          <p>
            Re-encrypt them with the current key before you remove SPOOR_SECRETS_KEY_PREVIOUS. The count
            includes the authenticator-app secrets of users, whose codes would stop working.
          </p>
          <Button
            size="sm"
            className="mt-2"
            loading={rekey.isPending}
            onClick={() =>
              rekey.mutate(undefined, {
                onSuccess: (r) => toast.success(`${plural(r.rekeyed, 'key')} re-encrypted.`),
                onError: (e) => toast.error(e),
              })
            }
          >
            Re-encrypt
          </Button>
        </Alert>
      )}
      {!config.jobs_enabled && (
        <Alert tone="warning">Background jobs are off: embeddings, probes and pulls do not run.</Alert>
      )}

      <div className="flex flex-wrap items-end justify-between gap-3">
        <InstanceDefault config={config} />
        <Button variant="primary" onClick={() => setAdding(true)}>
          Add provider
        </Button>
      </div>

      {config.providers.map((p) => (
        <ProviderCard
          key={p.id}
          provider={p}
          models={config.models.filter((m) => m.provider === p.id)}
          catalog={config.catalog}
          keySet={s.key_set}
          pulls={mergePulls(
            p.ollama?.pulls ?? [],
            openPulls.filter((x) => x.provider === p.id),
          )}
        />
      ))}

      <AddProviderDialog
        open={adding}
        onClose={() => setAdding(false)}
        providers={config.providers}
        keySet={s.key_set}
      />
    </div>
  )
}

/** The models a project can be given: enabled, on an enabled provider. */
function assignable(config: EmbeddingConfigResponse): { provider: ProviderJson; models: ModelJson[] }[] {
  return config.providers
    .filter((p) => p.enabled)
    .map((p) => ({
      provider: p,
      models: config.models.filter(
        (m) => m.provider === p.id && m.enabled && m.state !== 'provider_disabled',
      ),
    }))
    .filter((g) => g.models.length > 0)
}

function InstanceDefault({ config }: { config: EmbeddingConfigResponse }) {
  const toast = useToast()
  const set = useSetEmbeddingDefault()
  const [confirm, setConfirm] = useState<{ model: ModelJson; provider: ProviderJson } | null>(null)
  const current = config.models.find((m) => m.tag === config.default.model)
  const groups = assignable(config)

  if (config.default.locked_by)
    return (
      <div className="space-y-1">
        <p className="text-sm font-medium">Instance default model</p>
        <p className="text-sm">
          {current?.label ?? config.default.model}{' '}
          <span className="font-mono text-xs text-muted">{config.default.model}</span>
        </p>
        <p className="text-xs text-muted">
          Set by <code className="font-mono">{config.default.locked_by}</code>. Remove the variable to choose
          here.
        </p>
      </div>
    )

  const apply = (tag: string) =>
    set.mutate(tag, {
      onSuccess: () => {
        setConfirm(null)
        toast.success('Instance default model changed.')
      },
      onError: (e) => toast.error(e),
    })
  const pick = (tag: string) => {
    if (tag === config.default.model) return
    const model = config.models.find((m) => m.tag === tag)
    const provider = config.providers.find((p) => p.id === model?.provider)
    if (model && provider?.remote) setConfirm({ model, provider })
    else apply(tag)
  }

  return (
    <>
      <Select
        className="min-w-72"
        label="Instance default model"
        hint="New projects and the shared space use it."
        value={config.default.model}
        disabled={set.isPending}
        onChange={(e) => pick(e.target.value)}
      >
        {!groups.some((g) => g.models.some((m) => m.tag === config.default.model)) && (
          <option value={config.default.model}>{current?.label ?? config.default.model} (not usable)</option>
        )}
        {groups.map((g) => (
          <optgroup key={g.provider.id} label={g.provider.label}>
            {g.models.map((m) => (
              <option key={m.tag} value={m.tag}>
                {m.label} ({m.dims} dims)
              </option>
            ))}
          </optgroup>
        ))}
      </Select>
      <ConfirmDialog
        open={confirm !== null}
        onClose={() => setConfirm(null)}
        onConfirm={() => confirm && apply(confirm.model.tag)}
        pending={set.isPending}
        title={`Make ${confirm?.model.label ?? ''} the instance default?`}
        confirmLabel="Change the default"
      >
        {confirm && (
          <>
            New projects and <code className="font-mono">_shared</code> will send their text to{' '}
            {confirm.provider.label} ({HOST_CLASS_PHRASE[confirm.provider.host_class]}).
          </>
        )}
      </ConfirmDialog>
    </>
  )
}
