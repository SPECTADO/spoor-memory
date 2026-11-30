/**
 * The models table of a provider card (embedding-providers.md section 11.1): label, state with the last error,
 * the projects that use it, pending and parked chunks, and the enabled switch. A row expander shows the rest of
 * the model and its health, and for Ollama whether the server has it, the pull progress and "Pull again".
 */
import { ChevronDown, ChevronRight } from 'lucide-react'
import { Fragment, useState } from 'react'
import { Link } from 'react-router'
import {
  useAcceptEmbeddingModelDigest,
  useDeleteEmbeddingModel,
  usePatchEmbeddingModel,
  useStartEmbeddingPull,
} from '../../../api/hooks'
import type { ModelJson, ProviderJson, PullJson } from '../../../api/types'
import { dateTime, fromNow, plural } from '../../../lib/format'
import {
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  IconButton,
  Table,
  TBody,
  Td,
  THead,
  Th,
  Tr,
  useToast,
} from '../../../ui'
import {
  ActionError,
  HealthBadge,
  lastErrorText,
  modelHealth,
  PullProgress,
  providerText,
  pullOf,
} from './common'

const SOURCE: Record<ModelJson['origin'], string> = { builtin: 'built-in', env: 'env', admin: 'admin' }

function sourceText(m: ModelJson): string {
  if (m.origin !== 'admin') return SOURCE[m.origin]
  return m.catalog_key ? `catalog (${m.catalog_key})` : 'custom'
}

/** Whether the Ollama server lists the model (`ollama.models[].present_for` carries its tag). */
function ollamaPresence(p: ProviderJson, m: ModelJson): boolean | null {
  if (!p.ollama || !p.status) return null
  return p.ollama.models.some((o) => o.present_for.includes(m.tag))
}

/** Projects that use the model, `_shared` included. */
const usersOf = (m: ModelJson) =>
  m.projects.active + m.projects.target + m.projects.pinned + (m.projects.shared ? 1 : 0)

export function ModelsTable({
  provider,
  models,
  pulls,
}: {
  provider: ProviderJson
  models: ModelJson[]
  pulls: PullJson[]
}) {
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [error, setError] = useState<unknown>(null)
  const patch = usePatchEmbeddingModel()
  const toggle = (id: string) =>
    setOpen((s) => {
      const n = new Set(s)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })

  if (models.length === 0)
    return <EmptyState className="py-4">No models yet. Add one to let projects use this provider.</EmptyState>

  const setEnabled = (m: ModelJson, enabled: boolean) => {
    setError(null)
    patch.mutate({ id: m.id, body: { enabled } }, { onError: setError })
  }

  return (
    <div className="space-y-2">
      {error !== null && <ActionError error={error} />}
      <Table caption={`Models of ${provider.label}`}>
        <THead>
          <tr>
            <Th>
              <span className="sr-only">Details</span>
            </Th>
            <Th>Model</Th>
            <Th>State</Th>
            <Th>Used by</Th>
            <Th className="text-right">Pending</Th>
            <Th className="text-right">Parked</Th>
            <Th>Enabled</Th>
          </tr>
        </THead>
        <TBody>
          {models.map((m) => {
            const health = modelHealth(m)
            const err = lastErrorText(m.health)
            const expanded = open.has(m.id)
            const lockedSwitch = m.origin === 'builtin' || m.locked_by !== null
            // `_shared` is not in the counts (the linked admin projects list does not show it), only flagged
            const used = m.projects.active + m.projects.target + m.projects.pinned
            return (
              <Fragment key={m.id}>
                <Tr>
                  <Td className="w-8 px-1">
                    <IconButton
                      label={`${expanded ? 'Hide' : 'Show'} details of ${m.label}`}
                      aria-expanded={expanded}
                      icon={
                        expanded ? (
                          <ChevronDown className="size-4" aria-hidden="true" />
                        ) : (
                          <ChevronRight className="size-4" aria-hidden="true" />
                        )
                      }
                      onClick={() => toggle(m.id)}
                    />
                  </Td>
                  <Td>
                    <span title={m.tag} className="font-medium">
                      {m.label}
                    </span>
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      <span className="text-xs text-muted">{m.dims} dims</span>
                      {provider.default_model === m.tag && <Badge tone="accent">default</Badge>}
                      {m.origin === 'env' && <Badge>env</Badge>}
                      {!m.calibrated && <Badge>uncalibrated</Badge>}
                    </div>
                  </Td>
                  <Td className="max-w-xs">
                    <HealthBadge health={health} />
                    {health.detail && <p className="mt-0.5 text-xs text-muted">{health.detail}</p>}
                    {err && (
                      <p className="mt-0.5 line-clamp-2 text-xs break-words text-danger" title={err}>
                        {err}
                      </p>
                    )}
                  </Td>
                  <Td className="whitespace-nowrap">
                    {used === 0 && !m.projects.shared && <span className="text-muted">no projects</span>}
                    {used > 0 && (
                      <Link
                        to={`/admin/projects?model=${encodeURIComponent(m.tag)}`}
                        className="text-accent underline"
                        aria-label={`Projects using ${m.label}`}
                      >
                        {m.projects.active} active
                        {m.projects.target > 0 && ` · ${m.projects.target} target`}
                        {m.projects.pinned > 0 && ` · ${m.projects.pinned} pinned`}
                      </Link>
                    )}
                    {m.projects.shared && (
                      <span className="text-muted" title="The shared memory (_shared) uses this model">
                        {used > 0 ? ' · ' : ''}
                        <span className="font-mono">_shared</span>
                      </span>
                    )}
                  </Td>
                  <Td className="text-right tabular-nums">{m.health?.pending ?? 0}</Td>
                  <Td
                    className={`text-right tabular-nums ${(m.health?.parked ?? 0) > 0 ? 'font-medium text-warning' : ''}`}
                  >
                    {m.health?.parked ?? 0}
                  </Td>
                  <Td>
                    <input
                      type="checkbox"
                      className="size-4 accent-[var(--c-accent)]"
                      aria-label={`Enabled: ${m.label}`}
                      title={
                        m.locked_by
                          ? `Set by ${m.locked_by}`
                          : m.origin === 'builtin'
                            ? 'The built-in model is always on'
                            : undefined
                      }
                      checked={m.enabled}
                      disabled={lockedSwitch || patch.isPending}
                      onChange={(e) => setEnabled(m, e.target.checked)}
                    />
                  </Td>
                </Tr>
                {expanded && (
                  <tr>
                    <td colSpan={7} className="bg-surface px-4 py-3">
                      <ModelDetails provider={provider} model={m} pulls={pulls} />
                    </td>
                  </tr>
                )}
              </Fragment>
            )
          })}
        </TBody>
      </Table>
    </div>
  )
}

function ModelDetails({
  provider,
  model: m,
  pulls,
}: {
  provider: ProviderJson
  model: ModelJson
  pulls: PullJson[]
}) {
  const toast = useToast()
  const accept = useAcceptEmbeddingModelDigest()
  const pull = useStartEmbeddingPull()
  const del = useDeleteEmbeddingModel()
  const [confirmDelete, setConfirmDelete] = useState(false)
  const h = m.health
  const present = ollamaPresence(provider, m)
  const lastPull = provider.kind === 'ollama' ? pullOf(pulls, m.model) : undefined
  const running = lastPull && (lastPull.status === 'queued' || lastPull.status === 'running')
  const stopped = provider.ollama?.auto_pull_stopped.includes(m.model)
  const removable = m.origin !== 'builtin' && m.locked_by === null

  const facts: [string, React.ReactNode][] = [
    [
      'Tag',
      <span key="tag" className="font-mono text-xs break-all">
        {m.tag}
      </span>,
    ],
    ['Dims', m.dims],
    ['Window', `${m.max_input_tokens} tokens`],
    ['Source', sourceText(m)],
    ['Defaults', m.calibrated ? 'calibrated' : 'uncalibrated (general dedupe and recall defaults)'],
    [
      'Last success',
      h?.last_ok_at ? (
        <span key="ok" title={dateTime(h.last_ok_at)}>
          {fromNow(h.last_ok_at)}
        </span>
      ) : (
        '—'
      ),
    ],
    [
      'Last error',
      h?.last_error_at ? (
        <span key="err" className="break-words">
          {providerText(h.last_error) || <span className="font-mono">{h.last_error_kind ?? 'error'}</span>}
          {h.last_error_level && <span className="text-muted"> ({h.last_error_level} level)</span>}{' '}
          <span className="text-muted" title={dateTime(h.last_error_at)}>
            {fromNow(h.last_error_at)}
          </span>
        </span>
      ) : (
        'none'
      ),
    ],
    ['Failures in a row', h?.consecutive_failures ?? 0],
    ['Due now', h?.due ?? 0],
    ['Backoff', h?.backoff_until ? dateTime(h.backoff_until) : 'none'],
    ['Batch size', h?.batch_size ?? '—'],
    [
      'Latency',
      h?.last_latency_ms !== null && h?.last_latency_ms !== undefined ? `${h.last_latency_ms} ms` : '—',
    ],
    ['Embedded in the last hour (job)', h?.embedded_last_hour_by_job ?? 0],
  ]
  if (m.query_prefix)
    facts.push([
      'Query prefix',
      <code key="qp" className="font-mono text-xs">
        {m.query_prefix}
      </code>,
    ])
  if (m.passage_prefix)
    facts.push([
      'Passage prefix',
      <code key="pp" className="font-mono text-xs">
        {m.passage_prefix}
      </code>,
    ])
  if (present !== null) facts.push(['On the Ollama server', present ? 'present' : 'missing'])

  return (
    <div className="space-y-3">
      {m.state === 'model_changed' && (
        <Alert tone="warning" title="The model changed on the Ollama server">
          <p>
            Ollama serves other weights under <span className="font-mono">{m.model}</span> now, so Spoor
            stopped embedding with it. Accept the new weights (the stored vectors may no longer match the
            queries), or move the projects to a new variant.
          </p>
          <Button
            size="sm"
            className="mt-2"
            loading={accept.isPending}
            onClick={() =>
              accept.mutate(m.id, {
                onSuccess: () => toast.success(`${m.label}: new weights accepted.`),
                onError: (e) => toast.error(e),
              })
            }
          >
            Accept the new weights
          </Button>
        </Alert>
      )}
      <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
        {facts.map(([k, v]) => (
          <div key={k} className="flex gap-2">
            <dt className="shrink-0 text-muted">{k}</dt>
            <dd className="min-w-0">{v}</dd>
          </div>
        ))}
      </dl>
      {lastPull && <PullProgress pull={lastPull} />}
      {stopped && (
        <p className="text-xs text-warning">
          Auto-pull stopped after 3 failed pulls in a row. Pull it by hand.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {provider.kind === 'ollama' && (
          <Button
            size="sm"
            loading={pull.isPending}
            disabled={!!running}
            onClick={() =>
              pull.mutate(
                { provider: provider.id, model: m.model },
                {
                  onSuccess: () => toast.success(`Pull of ${m.model} started.`),
                  onError: (e) => toast.error(e),
                },
              )
            }
          >
            {present === false ? 'Pull' : 'Pull again'}
          </Button>
        )}
        {removable && (
          <Button size="sm" variant="danger" onClick={() => setConfirmDelete(true)}>
            Delete model
          </Button>
        )}
      </div>
      <ConfirmDialog
        open={confirmDelete}
        onClose={() => {
          setConfirmDelete(false)
          del.reset()
        }}
        title={`Delete ${m.label}?`}
        confirmLabel="Delete"
        danger
        pending={del.isPending}
        error={del.error ? <ActionError error={del.error} /> : undefined}
        onConfirm={() =>
          del.mutate(m.id, {
            onSuccess: () => {
              setConfirmDelete(false)
              toast.success(`${m.label} deleted.`)
            },
          })
        }
      >
        {usersOf(m) > 0
          ? `${plural(usersOf(m), 'project')}${m.projects.shared ? ' (including _shared)' : ''} still use it, so the server will refuse.`
          : 'Projects can no longer choose it.'}
      </ConfirmDialog>
    </div>
  )
}
