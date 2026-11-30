/**
 * Embedding model of a project (web-ui.md §8, embedding-providers.md section 11.3). The picker lists every
 * enabled model of an enabled provider (`GET /embedding/models/enabled`), grouped by provider; each group starts
 * with "Provider default", which follows the provider's default model, and then offers each model to pin.
 * Picking a remote model warns that item text and queries leave the instance, naming the provider and its host
 * class. Saving sends `settings.embedding` with `model` to pin or `model: null` to follow the default.
 *
 * After a change a re-embed runs in the background: the panel polls the project's jobs until
 * `embedding.target` is null; search keeps using the old model until the switch. Progress is counted in target
 * chunks (`target_pending` of `target_total`, section 3.8); a server before 0.10 sends items only. Below it the
 * queue state: chunks waiting, chunks on hold (parked), and the last error with a fixed text per kind (the
 * message itself only for instance admins).
 */
import { dimsOfEmbeddingTag } from '@spoor/shared'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { useEnabledModels, useMe, usePatchProject, useProject, useProjectJobs } from '../../api/hooks'
import type { EnabledModelJson, ProjectJson } from '../../api/types'
import { embeddingErrorText, modelStateText, providerText } from '../../components/EmbeddingBadge'
import { plural } from '../../lib/format'
import { Alert, Button, ErrorState, Select, Skeleton, useToast } from '../../ui'

/** A picker value: `p:<provider>` follows the provider's default model, `m:<tag>` pins a model. */
type Choice = `p:${string}` | `m:${string}`

const choiceOf = (s: ProjectJson['settings']['embedding']): Choice =>
  s.model ? `m:${s.model}` : `p:${s.provider}`

interface ProviderGroup {
  id: string
  label: string
  models: EnabledModelJson[]
  defaultModel: EnabledModelJson | undefined
}

/** The enabled models by provider, in the server's order. */
function groupByProvider(models: readonly EnabledModelJson[]): ProviderGroup[] {
  const groups = new Map<string, ProviderGroup>()
  for (const m of models) {
    let g = groups.get(m.provider)
    if (!g) {
      g = { id: m.provider, label: m.provider_label, models: [], defaultModel: undefined }
      groups.set(m.provider, g)
    }
    g.models.push(m)
    if (m.is_provider_default) g.defaultModel = m
  }
  return [...groups.values()]
}

const HOST_CLASS: Record<EnabledModelJson['host_class'], string | null> = {
  builtin: null,
  self_hosted: 'self-hosted',
  vendor: 'vendor',
}

function optionLabel(m: EnabledModelJson): string {
  const bits = [`${m.label} · ${m.dims} dims`]
  if (m.remote) bits.push(HOST_CLASS[m.host_class] ?? 'remote')
  if (m.multilingual) bits.push('multilingual')
  if (m.deprecated) bits.push('deprecated')
  if (m.state !== 'ok') bits.push(m.state.replaceAll('_', ' '))
  return bits.join(' · ')
}

/** The model a choice resolves to today, if it is among the enabled ones. */
function resolveChoice(choice: Choice, groups: ProviderGroup[], models: readonly EnabledModelJson[]) {
  if (choice.startsWith('m:')) return models.find((m) => m.tag === choice.slice(2))
  return groups.find((g) => g.id === choice.slice(2))?.defaultModel
}

/** The provider of a choice: the group of `p:` or the model's provider of `m:`. */
function providerOf(choice: Choice, models: readonly EnabledModelJson[]): string | undefined {
  if (choice.startsWith('p:')) return choice.slice(2)
  return models.find((m) => m.tag === choice.slice(2))?.provider
}

export function EmbeddingPanel({ project }: { project: ProjectJson }) {
  const enabled = useEnabledModels()
  const me = useMe()
  const patch = usePatchProject(project.slug)
  const projectQuery = useProject(project.slug)
  const toast = useToast()
  const current = choiceOf(project.settings.embedding)
  const [choice, setChoice] = useState<Choice>(current)
  useEffect(() => setChoice(current), [current])
  const target = project.embedding.target
  const jobs = useProjectJobs(project.slug, target !== null)
  const live = jobs.data?.embedding ?? project.embedding
  const progress = reembedProgress(live)
  const maxRemaining = useRef(0)
  maxRemaining.current = Math.max(maxRemaining.current, progress.left)

  // the jobs poll sees the cut-over first; refresh the project so the panel leaves the "running" state
  const refetchProject = projectQuery.refetch
  const switched = target !== null && jobs.data !== undefined && jobs.data.embedding.target === null
  useEffect(() => {
    if (switched) void refetchProject()
  }, [switched, refetchProject])

  if (enabled.isPending) return <Skeleton className="h-24 max-w-md" />
  if (enabled.isError) return <ErrorState error={enabled.error} onRetry={() => enabled.refetch()} />

  const models = enabled.data.models
  const groups = groupByProvider(models)
  const picked = resolveChoice(choice, groups, models)
  const active = models.find((m) => m.tag === project.embedding.model)
  const known = new Set<string>([
    ...groups.map((g): Choice => `p:${g.id}`),
    ...models.map((m): Choice => `m:${m.tag}`),
  ])
  const warn = picked?.remote === true && choice !== current
  const isAdmin = me.data?.user.is_admin === true

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (choice === current) return
    const provider = providerOf(choice, models)
    if (provider === undefined) return
    const model = choice.startsWith('m:') ? choice.slice(2) : null
    patch.mutate(
      { settings: { embedding: { provider, model } } },
      {
        onSuccess: () => toast.success('Embedding model saved.', 'Items are re-embedded in the background.'),
      },
    )
  }
  const total = Math.max(progress.total ?? maxRemaining.current, 1)
  const done = total - progress.left
  const e = project.embedding
  const dims = active?.dims ?? dimsOfEmbeddingTag(e.model)
  const label = e.label ?? active?.label ?? e.model
  const stateText = modelStateText(e.provider_state)

  return (
    <section aria-label="Embedding">
      <h2 className="text-base font-semibold">Embedding</h2>
      <p className="mt-0.5 text-sm text-muted">
        Search uses:{' '}
        <span className="font-medium text-fg" title={e.model}>
          {label}
        </span>
        {` (${[
          active?.provider_label ?? project.settings.embedding.provider,
          dims === null ? null : `${dims} dims`,
        ]
          .filter(Boolean)
          .join(', ')})`}
        {e.pinned !== undefined && <>, {e.pinned ? 'pinned' : 'provider default'}</>}.
      </p>
      <form onSubmit={submit} className="mt-4 max-w-md space-y-4">
        <Select label="Model" value={choice} onChange={(ev) => setChoice(ev.target.value as Choice)}>
          {!known.has(current) && (
            <option value={current}>
              {current.startsWith('m:')
                ? `${label} (no longer enabled)`
                : `${current.slice(2)} (no longer enabled)`}
            </option>
          )}
          {groups.map((g) => (
            <optgroup key={g.id} label={g.label}>
              <option value={`p:${g.id}`}>
                Provider default{g.defaultModel ? ` (currently ${g.defaultModel.label})` : ''}
              </option>
              {g.models.map((m) => (
                <option key={m.tag} value={`m:${m.tag}`}>
                  {optionLabel(m)}
                </option>
              ))}
            </optgroup>
          ))}
        </Select>
        {warn && picked && (
          <Alert tone="warning">
            Item text and search queries of this project will be sent to {picked.provider_label} (
            {picked.host_class === 'vendor' ? 'a vendor service' : 'a self-hosted server'}). Keys stay on the
            server.
          </Alert>
        )}
        {patch.error && <Alert tone="danger">{patch.error.message}</Alert>}
        <Button type="submit" variant="primary" disabled={choice === current} loading={patch.isPending}>
          Save model
        </Button>
      </form>
      {target !== null && (
        <div className="mt-4 max-w-md" role="status">
          <p className="text-sm">
            Re-embedding to <code className="font-mono">{target}</code>: {progress.left} {progress.unit}
            {progress.left === 1 ? '' : 's'} remaining.
          </p>
          <progress
            className="mt-1 h-2 w-full accent-[var(--c-accent)]"
            max={total}
            value={Math.min(done, total)}
            aria-label="Re-embedding progress"
          />
          <p className="mt-1 text-xs text-muted">Search keeps using the old model until the switch.</p>
        </div>
      )}
      <QueueState
        project={project}
        isAdmin={isAdmin}
        stateText={stateText}
        parked={target !== null ? jobs.data?.embedding.parked : undefined}
      />
    </section>
  )
}

/**
 * Chunks waiting, chunks on hold and the last error of the active or target model (section 11.3). During a re-embed
 * `parked` comes from the polled jobs endpoint, so chunks parked mid-way show without a reload.
 */
function QueueState({
  project,
  isAdmin,
  stateText,
  parked: liveParked,
}: {
  project: ProjectJson
  isAdmin: boolean
  stateText: string | null
  parked?: number
}) {
  const e = project.embedding
  const pending = e.pending ?? 0
  const parked = liveParked ?? e.parked ?? 0
  const err = e.last_error ?? null
  if (pending === 0 && parked === 0 && err === null && stateText === null) return null
  return (
    <div className="mt-4 max-w-md space-y-2">
      {e.target === null && pending > 0 && (
        <p className="text-sm text-muted">{plural(pending, 'chunk')} waiting for embeddings.</p>
      )}
      {parked > 0 && (
        <Alert tone="warning">
          {plural(parked, 'chunk')} failed repeatedly and {parked === 1 ? 'is' : 'are'} on hold.
        </Alert>
      )}
      {stateText !== null && <Alert tone="warning">{stateText}</Alert>}
      {err !== null && (
        <Alert tone="danger" title={embeddingErrorText(err.kind)}>
          {isAdmin && err.message && (
            <p className="break-words font-mono text-xs">{providerText(err.message)}</p>
          )}
          <p>
            {isAdmin ? (
              <>
                Details are under{' '}
                <Link className="text-accent underline" to="/admin/embedding?tab=failures">
                  Admin, Embedding
                </Link>
                .
              </>
            ) : (
              'An instance admin can see details under Admin, Embedding.'
            )}
          </p>
        </Alert>
      )}
    </div>
  )
}

/**
 * What is left of a re-embed: target chunks without a vector (not parked) of all target chunks, plus the items
 * not yet re-chunked (they have no target chunk to count). A server before 0.10 reports items only.
 */
function reembedProgress(e: { remaining: number; target_pending?: number; target_total?: number }): {
  left: number
  total: number | null
  unit: 'item' | 'chunk'
} {
  if (e.target_pending === undefined || e.target_total === undefined) {
    return { left: e.remaining, total: null, unit: 'item' }
  }
  if (e.target_total === 0) return { left: e.remaining, total: null, unit: 'item' }
  return { left: e.target_pending + e.remaining, total: e.target_total + e.remaining, unit: 'chunk' }
}
