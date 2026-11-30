/**
 * The Failures tab (embedding-providers.md section 11.1): chunks whose embedding failed, most attempts first,
 * with model and project filters, the parked toggle and the error text; "Retry selected" and "Retry all of this
 * model" reset their attempts and the model's backoff (`POST /embedding/retry`).
 */
import { type FormEvent, useState } from 'react'
import { Link } from 'react-router'
import { useEmbeddingFailures, useRetryEmbedding } from '../../../api/hooks'
import type { EmbeddingFailureFilters, ModelJson } from '../../../api/types'
import { dateTime, fromNow, plural } from '../../../lib/format'
import { itemPath } from '../../../lib/paths'
import {
  Badge,
  Button,
  EmptyState,
  ErrorState,
  Input,
  Select,
  SkeletonRows,
  Table,
  TBody,
  Td,
  THead,
  Th,
  Tr,
  useToast,
} from '../../../ui'
import { providerText } from './common'

function nextAt(v: string): string {
  if (v === 'infinity') return 'on hold'
  if (v === '-infinity') return 'now'
  return fromNow(v)
}

export function FailuresTab({ models }: { models: ModelJson[] }) {
  const toast = useToast()
  const [model, setModel] = useState('')
  const [projectDraft, setProjectDraft] = useState('')
  const [project, setProject] = useState('')
  const [parked, setParked] = useState<'' | 'true' | 'false'>('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const filters: Omit<EmbeddingFailureFilters, 'cursor'> = {
    ...(model ? { model } : {}),
    ...(project ? { project } : {}),
    ...(parked ? { parked: parked === 'true' } : {}),
  }
  const failures = useEmbeddingFailures(filters)
  const retry = useRetryEmbedding()
  const items = failures.data?.pages.flatMap((p) => p.items) ?? []
  const modelLabel = models.find((m) => m.tag === model)?.label ?? model

  const applyProject = (e: FormEvent) => {
    e.preventDefault()
    setProject(projectDraft.trim())
    setSelected(new Set())
  }
  const toggle = (id: string) =>
    setSelected((s) => {
      const n = new Set(s)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })
  const done = (r: { reset: number }) => {
    setSelected(new Set())
    toast.success(`${plural(r.reset, 'chunk')} queued again.`)
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <Select
          label="Model"
          value={model}
          onChange={(e) => {
            setModel(e.target.value)
            setSelected(new Set())
          }}
          options={[
            { value: '', label: 'All models' },
            ...models.map((m) => ({ value: m.tag, label: m.label })),
          ]}
        />
        <form onSubmit={applyProject} className="flex items-end gap-2">
          <Input
            label="Project slug"
            value={projectDraft}
            onChange={(e) => setProjectDraft(e.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
          <Button type="submit">Filter</Button>
        </form>
        <Select
          label="Chunks"
          value={parked}
          onChange={(e) => {
            setParked(e.target.value as '' | 'true' | 'false')
            setSelected(new Set())
          }}
          options={[
            { value: '', label: 'All failing' },
            { value: 'true', label: 'Parked only' },
            { value: 'false', label: 'Retrying only' },
          ]}
        />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          disabled={selected.size === 0}
          loading={retry.isPending && retry.variables?.chunk_ids !== undefined}
          onClick={() =>
            retry.mutate({ chunk_ids: [...selected] }, { onSuccess: done, onError: (e) => toast.error(e) })
          }
        >
          Retry selected{selected.size > 0 ? ` (${selected.size})` : ''}
        </Button>
        {model && (
          <Button
            loading={retry.isPending && retry.variables?.model !== undefined}
            onClick={() =>
              retry.mutate(
                { model, ...(project ? { project } : {}) },
                { onSuccess: done, onError: (e) => toast.error(e) },
              )
            }
          >
            Retry all of {modelLabel}
          </Button>
        )}
      </div>
      {failures.isPending ? (
        <SkeletonRows rows={4} />
      ) : failures.isError ? (
        <ErrorState error={failures.error} onRetry={() => failures.refetch()} />
      ) : items.length === 0 ? (
        <EmptyState title="Nothing is failing">Chunks show here when their embedding fails.</EmptyState>
      ) : (
        <>
          <Table caption="Failing chunks">
            <THead>
              <tr>
                <Th>
                  <span className="sr-only">Select</span>
                </Th>
                <Th>Project</Th>
                <Th>Item</Th>
                <Th className="text-right">Attempts</Th>
                <Th>Next try</Th>
                <Th>Error</Th>
              </tr>
            </THead>
            <TBody>
              {items.map((f) => {
                const err = providerText(f.error)
                return (
                  <Tr key={f.chunk_id}>
                    <Td>
                      <input
                        type="checkbox"
                        className="size-4 accent-[var(--c-accent)]"
                        aria-label={`Select chunk ${f.ordinal + 1} of ${f.item.handle}`}
                        checked={selected.has(f.chunk_id)}
                        onChange={() => toggle(f.chunk_id)}
                      />
                    </Td>
                    <Td>{f.project.name}</Td>
                    <Td>
                      <Link to={itemPath(f.project.slug, f.item.handle)} className="text-accent underline">
                        {f.item.title || f.item.handle}
                      </Link>
                      <div className="text-xs text-muted">
                        <span className="font-mono">{f.item.handle}</span> · chunk {f.ordinal + 1} · {f.chars}{' '}
                        characters
                      </div>
                    </Td>
                    <Td className="text-right tabular-nums">{f.attempts}</Td>
                    <Td className="whitespace-nowrap">
                      {f.parked ? (
                        <Badge tone="warning">parked</Badge>
                      ) : (
                        <span title={dateTime(f.next_at)}>{nextAt(f.next_at)}</span>
                      )}
                    </Td>
                    <Td className="max-w-md text-xs break-words">{err || '—'}</Td>
                  </Tr>
                )
              })}
            </TBody>
          </Table>
          {failures.hasNextPage && (
            <Button onClick={() => failures.fetchNextPage()} loading={failures.isFetchingNextPage}>
              Load more
            </Button>
          )}
        </>
      )}
    </div>
  )
}
