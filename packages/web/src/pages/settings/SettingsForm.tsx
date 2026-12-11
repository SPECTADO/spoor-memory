/**
 * The project settings forms (web-ui.md §8): General, Cleanup, Digest, Duplicates, Memory and (not on the shared
 * space) Live sessions, each with its own Save
 * that sends only the changed keys. Values are validated in the browser with the shared patch schema and the
 * server's `invalid_input` issues (`settings.cleanup.stale_days`) are mapped back to the same fields.
 */
import { descriptionSchema, nameSchema, type ProjectJson, projectSettingsPatch } from '@spoor/shared'
import { type FormEvent, type ReactNode, useId, useState } from 'react'
import { isApiError } from '../../api/client'
import { usePatchProject } from '../../api/hooks'
import type { ProjectPatchRequest } from '../../api/types'
import { Alert, Button, Input, issuesByField, Select, Textarea, useToast } from '../../ui'

type Group = 'cleanup' | 'digest' | 'dedupe'

interface NumberField {
  key: string
  label: string
  hint: string
  step?: string
  /** Allowed range, mirrored from the shared schema for the message (the schema still decides). */
  range: [number, number]
  /** An empty input saves `null` (the setting is off). */
  nullable?: boolean
}

const GROUPS: {
  group: Group
  title: string
  note?: string
  fields: NumberField[]
}[] = [
  {
    group: 'cleanup',
    title: 'Cleanup',
    note: 'Applies at the next hourly run.',
    fields: [
      {
        key: 'stale_days',
        label: 'Stale after (days)',
        hint: 'Unverified memories turn stale. 1 to 3650.',
        range: [1, 3650],
      },
      {
        key: 'archive_days',
        label: 'Archive after (days)',
        hint: 'Stale and unused items are archived. 1 to 3650.',
        range: [1, 3650],
      },
      {
        key: 'observation_days',
        label: 'Observation lifetime (days)',
        hint: 'Observations expire after this. 1 to 365.',
        range: [1, 365],
      },
    ],
  },
  {
    group: 'digest',
    title: 'Digest',
    fields: [
      {
        key: 'default_budget',
        label: 'Default budget (tokens)',
        hint: 'Size of the session digest. 200 to 8000.',
        range: [200, 8000],
      },
      {
        key: 'decision_window_days',
        label: 'Decision window (days)',
        hint: 'Recent decisions included. 1 to 365.',
        range: [1, 365],
      },
    ],
  },
  {
    group: 'dedupe',
    title: 'Duplicates',
    fields: [
      {
        key: 'threshold',
        label: 'Duplicate threshold (cosine)',
        hint: 'A new item at least this similar to an existing one is flagged. 0.60 to 0.99; the default depends on the embedding model.',
        step: '0.01',
        range: [0.6, 0.99],
      },
      {
        key: 'related_min_cos',
        label: 'Related items minimum similarity',
        hint: 'Suggestions below this cosine are hidden; always kept below the duplicate threshold. 0.40 to 0.90; the default depends on the embedding model.',
        step: '0.01',
        range: [0.4, 0.9],
      },
      {
        key: 'refuse_threshold',
        label: 'Refuse near-copies from (cosine)',
        hint: 'Agents cannot save a reworded copy this similar, with the same values. Empty = off. 0.80 to 1.0, not below the duplicate threshold; on (0.90) by default only for embeddinggemma.',
        step: '0.01',
        range: [0.8, 1],
        nullable: true,
      },
    ],
  },
]

export function SettingsForm({ project }: { project: ProjectJson }) {
  return (
    <div className="space-y-10">
      <GeneralForm project={project} />
      {GROUPS.map((g) => (
        <NumbersForm
          key={`${g.group}:${JSON.stringify(project.settings[g.group])}`}
          project={project}
          spec={g}
        />
      ))}
      <MemoryForm project={project} />
      {project.kind !== 'shared' && <LiveForm project={project} />}
      <SecretGuardForm project={project} />
    </div>
  )
}

function FormSection({
  title,
  note,
  onSubmit,
  dirty,
  saving,
  error,
  children,
}: {
  title: string
  note?: string
  onSubmit: (e: FormEvent) => void
  dirty: boolean
  saving: boolean
  error: ReactNode
  children: ReactNode
}) {
  return (
    <section aria-label={title}>
      <h2 className="text-base font-semibold">{title}</h2>
      {note && <p className="mt-0.5 text-sm text-muted">{note}</p>}
      <form onSubmit={onSubmit} noValidate className="mt-4 max-w-md space-y-4">
        {error && <Alert tone="danger">{error}</Alert>}
        {children}
        <Button type="submit" variant="primary" disabled={!dirty} loading={saving}>
          Save {title.toLowerCase()}
        </Button>
      </form>
    </section>
  )
}

/** Server issues of a settings patch mapped to `group.key`; anything else becomes the banner text. */
function serverErrors(err: unknown): { fields: Record<string, string>; banner: string | null } {
  if (!err) return { fields: {}, banner: null }
  if (isApiError(err, 'invalid_input') && err.issues.length) {
    const stripped = err.issues.map((i) => ({ path: i.path.replace(/^settings\./, ''), message: i.message }))
    return { fields: issuesByField(stripped), banner: null }
  }
  return { fields: {}, banner: err instanceof Error ? err.message : 'Saving failed.' }
}

function GeneralForm({ project }: { project: ProjectJson }) {
  const patch = usePatchProject(project.slug)
  const toast = useToast()
  const [name, setName] = useState(project.name)
  const [description, setDescription] = useState(project.description)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const dirty = name !== project.name || description !== project.description

  const submit = (e: FormEvent) => {
    e.preventDefault()
    const errs: Record<string, string> = {}
    if (!nameSchema.safeParse(name).success) errs.name = 'Enter a name (1 to 100 characters).'
    if (!descriptionSchema.safeParse(description).success) errs.description = 'At most 2,000 characters.'
    setErrors(errs)
    if (Object.keys(errs).length) return
    const body: ProjectPatchRequest = {}
    if (name !== project.name) body.name = name.trim()
    if (description !== project.description) body.description = description
    patch.mutate(body, { onSuccess: () => toast.success('General settings saved.') })
  }
  const { fields, banner } = serverErrors(patch.error)
  return (
    <FormSection title="General" onSubmit={submit} dirty={dirty} saving={patch.isPending} error={banner}>
      <Input
        label="Name"
        value={name}
        onChange={(e) => setName(e.target.value)}
        error={errors.name ?? fields.name}
      />
      <Input
        label="Slug"
        value={project.slug}
        readOnly
        hint="The slug cannot be changed."
        inputClassName="font-mono"
      />
      <Textarea
        label="Description"
        rows={3}
        value={description}
        onChange={(e) => setDescription(e.target.value)}
        error={errors.description ?? fields.description}
      />
    </FormSection>
  )
}

function NumbersForm({ project, spec }: { project: ProjectJson; spec: (typeof GROUPS)[number] }) {
  const patch = usePatchProject(project.slug)
  const toast = useToast()
  const current = project.settings[spec.group] as Record<string, number | null | undefined>
  const shown = (k: string) => {
    const v = current[k]
    return v === null || v === undefined ? '' : String(v)
  }
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(spec.fields.map((f) => [f.key, shown(f.key)])),
  )
  const [errors, setErrors] = useState<Record<string, string>>({})
  const changed = spec.fields.filter((f) => values[f.key] !== shown(f.key))

  const submit = (e: FormEvent) => {
    e.preventDefault()
    const group: Record<string, number | null> = {}
    const errs: Record<string, string> = {}
    for (const f of changed) {
      const raw = values[f.key] ?? ''
      if (f.nullable && raw.trim() === '') {
        group[f.key] = null
        continue
      }
      const n = raw.trim() === '' ? Number.NaN : Number(raw)
      if (Number.isNaN(n)) errs[`${spec.group}.${f.key}`] = 'Enter a number.'
      else group[f.key] = n
    }
    if (Object.keys(errs).length === 0) {
      const parsed = projectSettingsPatch.safeParse({ [spec.group]: group })
      if (!parsed.success) {
        for (const i of parsed.error.issues) {
          const path = i.path.join('.')
          const field = spec.fields.find((f) => `${spec.group}.${f.key}` === path)
          if (!(path in errs))
            errs[path] = field ? `Enter a value from ${field.range[0]} to ${field.range[1]}.` : i.message
        }
      }
    }
    setErrors(errs)
    if (Object.keys(errs).length) return
    patch.mutate(
      { settings: { [spec.group]: group } },
      { onSuccess: () => toast.success(`${spec.title} settings saved.`, spec.note) },
    )
  }

  const { fields, banner } = serverErrors(patch.error)
  return (
    <FormSection
      title={spec.title}
      note={spec.note}
      onSubmit={submit}
      dirty={changed.length > 0}
      saving={patch.isPending}
      error={banner}
    >
      {spec.fields.map((f) => (
        <Input
          key={f.key}
          label={f.label}
          type="number"
          step={f.step ?? '1'}
          min={f.range[0]}
          max={f.range[1]}
          inputMode="decimal"
          value={values[f.key]}
          onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
          hint={f.hint}
          error={errors[`${spec.group}.${f.key}`] ?? fields[`${spec.group}.${f.key}`]}
        />
      ))}
    </FormSection>
  )
}

function MemoryForm({ project }: { project: ProjectJson }) {
  const patch = usePatchProject(project.slug)
  const toast = useToast()
  const current = project.settings.memory.exclusive
  const [exclusive, setExclusive] = useState(current)
  const id = useId()
  const hintId = `${id}-hint`

  const submit = (e: FormEvent) => {
    e.preventDefault()
    patch.mutate(
      { settings: { memory: { exclusive } } },
      { onSuccess: () => toast.success('Memory settings saved.') },
    )
  }
  const { banner } = serverErrors(patch.error)
  return (
    <FormSection
      title="Memory"
      onSubmit={submit}
      dirty={exclusive !== current}
      saving={patch.isPending}
      error={banner}
    >
      <div className="space-y-1">
        <label htmlFor={id} className="flex items-center gap-2 text-sm font-medium">
          <input
            id={id}
            type="checkbox"
            checked={exclusive}
            onChange={(e) => setExclusive(e.target.checked)}
            aria-describedby={hintId}
            className="size-4"
          />
          Spoor is the agents' only memory
        </label>
        <p id={hintId} className="text-xs text-muted">
          Agents are told not to use other memory stores (Claude Code auto-memory, other memory servers).
          Repos pick up a change at the next spoor init.
        </p>
      </div>
    </FormSection>
  )
}

/** `live.enabled`: whether agents report what they do to the Live page. Not offered on the shared space. */
function LiveForm({ project }: { project: ProjectJson }) {
  const patch = usePatchProject(project.slug)
  const toast = useToast()
  const current = project.settings.live?.enabled ?? true
  const [enabled, setEnabled] = useState(current)
  const id = useId()
  const hintId = `${id}-hint`

  const submit = (e: FormEvent) => {
    e.preventDefault()
    patch.mutate(
      { settings: { live: { enabled } } },
      { onSuccess: () => toast.success('Live sessions settings saved.') },
    )
  }
  const { banner } = serverErrors(patch.error)
  return (
    <FormSection
      title="Live sessions"
      onSubmit={submit}
      dirty={enabled !== current}
      saving={patch.isPending}
      error={banner}
    >
      <div className="space-y-1">
        <label htmlFor={id} className="flex items-center gap-2 text-sm font-medium">
          <input
            id={id}
            type="checkbox"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
            aria-describedby={hintId}
            className="size-4"
          />
          Agents report what they are doing
        </label>
        <p id={hintId} className="text-xs text-muted">
          The Live page shows each running session: the start of the last prompt, the tool in use, the model
          and the skills used. Switching this off deletes the stored sessions; agents stop reporting within an
          hour.
        </p>
      </div>
    </FormSection>
  )
}

type GuardChoice = 'default' | 'off' | 'warn' | 'block'

/** `write_guard.secrets`: what a write that looks like it holds a credential does. `default` stores nothing (null). */
function SecretGuardForm({ project }: { project: ProjectJson }) {
  const patch = usePatchProject(project.slug)
  const toast = useToast()
  const current: GuardChoice = project.settings.write_guard?.secrets ?? 'default'
  const [choice, setChoice] = useState<GuardChoice>(current)

  const submit = (e: FormEvent) => {
    e.preventDefault()
    patch.mutate(
      { settings: { write_guard: { secrets: choice === 'default' ? null : choice } } },
      { onSuccess: () => toast.success('Secret guard saved.') },
    )
  }
  const { fields, banner } = serverErrors(patch.error)
  return (
    <FormSection
      title="Secret guard"
      onSubmit={submit}
      dirty={choice !== current}
      saving={patch.isPending}
      error={banner}
    >
      <Select
        label="Writes that look like they hold a credential"
        value={choice}
        onChange={(e) => setChoice(e.target.value as GuardChoice)}
        error={fields['write_guard.secrets']}
        hint="Spoor looks for tokens, keys, private keys and URLs with a password in titles and bodies. Block refuses agent and web writes; a push or an import is only flagged. The value is never shown or logged."
        options={[
          { value: 'default', label: 'Default: block agents, flag everything else' },
          { value: 'block', label: 'Block agent and web writes' },
          { value: 'warn', label: 'Save and flag' },
          { value: 'off', label: 'Off' },
        ]}
      />
    </FormSection>
  )
}
