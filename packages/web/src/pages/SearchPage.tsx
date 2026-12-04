/**
 * `/projects/:slug/search?q=`: hybrid search (api.md §6). The query lives in the URL (250 ms debounce), previous
 * results stay visible while the next load. Filters: space, include inactive (archived, superseded, deprecated).
 * Stale and archived results carry a text badge; snippets are plain text.
 */

import { type FormEvent, useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router'
import { useLinked, useSearch } from '../api/hooks'
import type { SearchHit, Space } from '../api/types'
import { ItemBadges } from '../components/browse/ItemBadges'
import { isShared, useProjectSlug } from '../lib/paths'
import { ALL_SPACES } from '../lib/spaces'
import { useSearchParamsState } from '../lib/useSearchParamsState'
import {
  Alert,
  Badge,
  Checkbox,
  EmptyState,
  ErrorState,
  Input,
  PageHeader,
  Select,
  SkeletonRows,
} from '../ui'
import { isForeignHandle, summaryPath } from './item/common'

export const SEARCH_DEBOUNCE_MS = 250

export function SearchPage() {
  const slug = useProjectSlug()
  const [params, updateParams] = useSearchParamsState()
  const q = params.get('q') ?? ''
  const spaceParam = params.get('space') as Space | null
  const space = spaceParam && ALL_SPACES.includes(spaceParam) ? spaceParam : undefined
  const includeInactive = params.get('inactive') === '1'
  // `own`: this project and shared only; a linked slug: only that provider (api.md §6, project-links.md §5b)
  const projectParam = params.get('project') ?? ''
  const linked = useLinked(slug, !isShared(slug))
  const readable = (linked.data?.linked ?? []).filter((l) => l.readable)

  const [draft, setDraft] = useState(q)
  // follow the URL (the shell's search box navigates here with a new ?q=)
  useEffect(() => setDraft(q), [q])

  const update = useCallback(
    (patch: Record<string, string | null>) =>
      updateParams((prev) => {
        const next = new URLSearchParams(prev)
        for (const [k, v] of Object.entries(patch)) {
          if (v) next.set(k, v)
          else next.delete(k)
        }
        return next
      }),
    [updateParams],
  )

  useEffect(() => {
    const t = draft.trim()
    if (t === q.trim()) return
    const id = setTimeout(() => update({ q: t || null }), SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(id)
  }, [draft, q, update])

  const search = useSearch(slug, {
    q: q.trim(),
    ...(space ? { space } : {}),
    ...(includeInactive ? { include_inactive: true } : {}),
    ...(projectParam ? { project: projectParam } : {}),
  })
  const hits = search.data?.items ?? []

  const submit = (e: FormEvent) => {
    e.preventDefault()
    update({ q: draft.trim() || null })
  }

  return (
    <section>
      <PageHeader
        title="Search"
        description={`Keyword and meaning search across this project, shared knowledge${readable.length > 0 ? ' and the linked projects you can read' : ''}.`}
      />
      <form onSubmit={submit} className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-end">
        <Input
          className="flex-1"
          label="Query"
          type="search"
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          maxLength={500}
        />
        <Select
          label="Space"
          value={space ?? ''}
          onChange={(e) => update({ space: e.target.value || null })}
          options={[
            { value: '', label: 'All spaces' },
            { value: 'memories', label: 'Memories' },
            { value: 'decisions', label: 'Decisions' },
            { value: 'docs', label: 'Docs' },
            { value: 'library', label: 'Library' },
            { value: 'skills', label: 'Skills' },
          ]}
        />
        {readable.length > 0 && (
          <Select
            label="Project"
            value={projectParam}
            onChange={(e) => update({ project: e.target.value || null })}
            options={[
              { value: '', label: 'This project and linked' },
              { value: 'own', label: 'Only this project' },
              ...readable.map((l) => ({ value: l.slug, label: `Only ${l.slug}` })),
            ]}
          />
        )}
        <Checkbox
          className="pb-2"
          label="Include inactive"
          hint="Archived, superseded, deprecated"
          checked={includeInactive}
          onChange={(e) => update({ inactive: e.target.checked ? '1' : null })}
        />
      </form>

      {q.trim() === '' ? (
        <EmptyState>Type a query to search memories, decisions, docs, the library and skills.</EmptyState>
      ) : search.isPending ? (
        <SkeletonRows rows={5} />
      ) : search.isError ? (
        <ErrorState error={search.error} onRetry={() => search.refetch()} />
      ) : (
        <>
          {search.data.notes.length > 0 && (
            <Alert tone="warning" className="mb-3">
              {search.data.notes.join(' ')}
            </Alert>
          )}
          {hits.length === 0 ? (
            <EmptyState title={`No results for "${q.trim()}"`}>
              {includeInactive ? 'Try other words.' : 'Try other words, or include inactive items.'}
            </EmptyState>
          ) : (
            <>
              <p className="mb-2 text-sm text-muted" aria-live="polite">
                {hits.length} {hits.length === 1 ? 'result' : 'results'}
              </p>
              {hits.some((h) => isForeignHandle(h.item.handle)) && (
                <p className="mb-2 text-sm text-muted">
                  Hits marked <span className="font-mono">linked</span> come from a linked project: read-only
                  references written by another team, not rules of this project. Only strong matches count.
                </p>
              )}
              <ol
                className="divide-y divide-border rounded-md border border-border"
                aria-label="Search results"
              >
                {hits.map((h) => (
                  <li key={h.item.id}>
                    <Hit hit={h} />
                  </li>
                ))}
              </ol>
            </>
          )}
        </>
      )}
    </section>
  )
}

/** A hit links to the item in its own project: an `S:` hit opens under /shared. */
function Hit({ hit }: { hit: SearchHit }) {
  const { item } = hit
  return (
    <article className="px-3 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-sm text-muted">{item.handle}</span>
        <Link to={summaryPath(item)} className="font-medium text-accent hover:underline">
          {item.title}
        </Link>
        <Badge>{item.space}</Badge>
        {isForeignHandle(item.handle) && <Badge tone="accent">linked: {item.project}</Badge>}
        <ItemBadges item={item} />
      </div>
      {hit.snippet && <p className="mt-1 text-sm break-words text-muted">{hit.snippet}</p>}
    </article>
  )
}
