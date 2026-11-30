/**
 * The non-secret config fields of a provider kind (`PROVIDER_CONFIG_FIELDS`, embedding-providers.md section 7.1),
 * shared by the provider card and "Add provider". An env-locked field is read-only with the variable name.
 */
import { PROVIDER_CONFIG_FIELDS } from '@spoor/shared'
import { useState } from 'react'
import type { ProviderConfig, ProviderConfigField, ProviderKind } from '../../../api/types'
import { Checkbox, ConfirmDialog, Input } from '../../../ui'

export type ConfigValues = Partial<Record<ProviderConfigField, string | boolean | null>>

const TEXT: Partial<Record<ProviderConfigField, { label: string; hint: (k: ProviderKind) => string }>> = {
  base_url: {
    label: 'Base URL',
    hint: (k) =>
      k === 'ollama' ? 'Such as http://ollama:11434.' : 'The API root, such as http://lmstudio:1234/v1.',
  },
  keep_alive: {
    label: 'Keep alive',
    hint: () =>
      'How long Ollama keeps the model loaded: -1 (always), 0, or such as 30m. Empty: the Ollama default.',
  },
  account_id: { label: 'Account id', hint: () => 'The 32 hex digits of your Cloudflare account.' },
}

const FLAGS: Partial<Record<ProviderConfigField, { label: string; hint: string }>> = {
  auto_pull: {
    label: 'Pull missing models automatically',
    hint: 'Spoor pulls an enabled model the Ollama server does not have.',
  },
  allow_plain_http: {
    label: 'Allow plain http with a key',
    hint: 'Only on a network you trust: the key is sent unencrypted.',
  },
  send_encoding_format: {
    label: 'Send encoding_format',
    hint: 'Turn off for servers that refuse the field.',
  },
}

export const CONFIG_FIELD_LABEL: Record<ProviderConfigField, string> = {
  base_url: 'Base URL',
  keep_alive: 'Keep alive',
  auto_pull: 'Auto-pull',
  allow_plain_http: 'Allow plain http',
  account_id: 'Account id',
  send_encoding_format: 'Send encoding_format',
}

export function ConfigFields({
  kind,
  values,
  locked = {},
  errors = {},
  onChange,
}: {
  kind: ProviderKind
  values: ConfigValues
  locked?: Partial<Record<ProviderConfigField, string | null>>
  errors?: Record<string, string>
  onChange: (field: ProviderConfigField, value: string | boolean) => void
}) {
  const fields = PROVIDER_CONFIG_FIELDS[kind]
  // "Allow plain http" is only switched on after a confirm (section 9.5)
  const [confirmPlain, setConfirmPlain] = useState(false)
  if (fields.length === 0) return null
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <ConfirmDialog
        open={confirmPlain}
        onClose={() => setConfirmPlain(false)}
        onConfirm={() => {
          setConfirmPlain(false)
          onChange('allow_plain_http', true)
        }}
        title="Allow plain http with a key?"
        confirmLabel="Allow"
        danger
      >
        The key is sent unencrypted over the network. Allow this only on a network you trust.
      </ConfirmDialog>
      {fields.map((f) => {
        const by = locked[f] ?? null
        const lockHint = by ? `Set by ${by}. Remove the variable to change it here.` : undefined
        const flag = FLAGS[f]
        if (flag)
          return (
            <Checkbox
              key={f}
              className="sm:col-span-2"
              label={flag.label}
              hint={lockHint ?? flag.hint}
              checked={values[f] === true}
              disabled={!!by}
              onChange={(e) =>
                f === 'allow_plain_http' && e.target.checked
                  ? setConfirmPlain(true)
                  : onChange(f, e.target.checked)
              }
            />
          )
        const text = TEXT[f]
        return (
          <Input
            key={f}
            label={text?.label ?? f}
            hint={lockHint ?? text?.hint(kind)}
            error={errors[`config.${f}`]}
            value={typeof values[f] === 'string' ? (values[f] as string) : ''}
            readOnly={!!by}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => onChange(f, e.target.value)}
          />
        )
      })}
    </div>
  )
}

/**
 * The config a request sends: the fields of the kind that changed from `saved` (all of them when `saved` is
 * undefined), without the locked ones. Empty text is left out, except `keep_alive`, which an empty value clears.
 */
export function configBody(
  kind: ProviderKind,
  values: ConfigValues,
  saved?: ConfigValues,
  locked: Partial<Record<ProviderConfigField, string | null>> = {},
): ProviderConfig {
  const out: Record<string, unknown> = {}
  for (const f of PROVIDER_CONFIG_FIELDS[kind]) {
    if (locked[f]) continue
    const v = values[f]
    if (saved && (saved[f] ?? null) === (v ?? null)) continue
    if (FLAGS[f]) {
      if (typeof v === 'boolean') out[f] = v
      continue
    }
    const s = typeof v === 'string' ? v.trim() : ''
    if (s) out[f] = s
    else if (f === 'keep_alive' && saved) out[f] = null
  }
  return out as ProviderConfig
}
