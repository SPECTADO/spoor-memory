/**
 * `/projects/:slug/{memories,decisions,docs,library,skills}` (and `/shared/…`): one component for the five
 * spaces (the space is the last path segment). Filters live in the URL (lib/listFilters.ts), cursor
 * pagination through a "Load more" button, quick actions for editors. Library and skills are written by
 * holders of the library right; a project's Skills page also lists the shared skills (SharedSkillsPanel).
 */

import { trimEndChar } from '@spoor/shared'
import { Plus } from 'lucide-react'
import { useCallback } from 'react'
import { Link, useLocation } from 'react-router'
import { flattenPages, useItems, useSkills } from '../api/hooks'
import type { ItemSummary, Space } from '../api/types'
import { FilterBar } from '../components/browse/FilterBar'
import { ItemTable } from '../components/browse/ItemTable'
import { useCan } from '../components/RequireRole'
import { type ListFilters, parseFilters, toApiFilters, toSearchParams, withTag } from '../lib/listFilters'
import { isShared, projectPath, useProjectSlug } from '../lib/paths'
import { ALL_SPACES, writeGate } from '../lib/spaces'
import { useSearchParamsState } from '../lib/useSearchParamsState'
import { Badge, Button, ButtonLink, EmptyState, ErrorState, NotFound, PageHeader, SkeletonRows } from '../ui'
import { SharedSkillsPanel } from './skills/SharedSkillsPanel'

const TITLES: Record<Space, string> = {
  memories: 'Memories',
  decisions: 'Decisions',
  docs: 'Docs',
  library: 'Library',
  skills: 'Skills',
}
const NEW_LABEL: Record<Space, string> = {
  memories: 'New memory',
  decisions: 'New decision',
  docs: 'New doc',
  library: 'New page',
  skills: 'New skill',
}
const HOW_ITEMS_GET_HERE: Record<Space, string> = {
  memories: 'Agents add memories with spoor_remember. You can add one yourself.',
  decisions: 'Decisions come from spoor_decide, ADR files in the repo, or here.',
  docs: 'Docs are pushed from the repo or written here.',
  library:
    'Write the guides agents must follow, such as a graphics guide, architecture guide or conventions. Agents see every page in their digest and can read it, never change it.',
  skills:
    'Write the skills agents should use: a name, a line saying when to use it, and the instructions. Agents are given every skill of the project and can read it, never change it.',
}

/** The human-only spaces: subtitle and empty-state wording. */
const HUMAN_ONLY: Partial<Record<Space, { subtitle: string; none: string; askWhom: string }>> = {
  library: {
    subtitle:
      'Guides and conventions that agents read and follow. Only people with the library right can change them.',
    none: 'No library pages yet',
    askWhom: 'A project admin or a library editor can add pages here.',
  },
  skills: {
    subtitle:
      'Instructions agents load when a task calls for them. Only people with the library right can change them.',
    none: 'No skills yet',
    askWhom: 'A project admin or a library editor can add skills here.',
  },
}

export function SpaceListPage() {
  const { pathname } = useLocation()
  const last = trimEndChar(pathname, '/').split('/').pop() as Space
  if (!ALL_SPACES.includes(last)) return <NotFound />
  return <SpaceList key={last} space={last} />
}

function SpaceList({ space }: { space: Space }) {
  const slug = useProjectSlug()
  const [params, updateParams] = useSearchParamsState()
  const filters = parseFilters(space, params)
  const items = useItems(slug, space, toApiFilters(filters))
  const canWrite = useCan(writeGate(space)).allowed
  const human = HUMAN_ONLY[space]
  const shared = isShared(slug)
  // in `_shared` each skill is required or optional: shown beside its title
  const catalog = useSkills(slug, space === 'skills' && shared)
  const required = new Map(catalog.data?.skills.map((s) => [s.item.id, s.required]))
  const rowBadge = (item: ItemSummary) => {
    const r = required.get(item.id)
    return r === undefined ? null : r ? <Badge tone="accent">required</Badge> : <Badge>optional</Badge>
  }

  // changes are applied to the newest filters, not the rendered ones (see useSearchParamsState)
  const apply = useCallback(
    (change: (current: ListFilters) => ListFilters) =>
      updateParams((prev) => toSearchParams(change(parseFilters(space, prev)))),
    [space, updateParams],
  )

  const rows = flattenPages(items.data)
  const filtered = params.size > 0

  return (
    <section>
      <PageHeader
        title={TITLES[space]}
        description={human?.subtitle}
        actions={
          canWrite && (
            <ButtonLink variant="primary" to={projectPath(slug, `${space}/new`)}>
              <Plus className="size-4" aria-hidden="true" />
              {NEW_LABEL[space]}
            </ButtonLink>
          )
        }
      />
      <FilterBar space={space} filters={filters} onChange={apply} />
      {items.isPending ? (
        <SkeletonRows rows={6} />
      ) : items.isError ? (
        <ErrorState error={items.error} onRetry={() => items.refetch()} />
      ) : rows.length === 0 ? (
        <EmptyState
          title={filtered ? 'No items match these filters' : (human?.none ?? `No ${space} yet`)}
          action={
            !filtered && human && canWrite ? (
              <ButtonLink variant="primary" to={projectPath(slug, `${space}/new`)}>
                <Plus className="size-4" aria-hidden="true" />
                {NEW_LABEL[space]}
              </ButtonLink>
            ) : undefined
          }
        >
          {filtered
            ? 'Change or clear the filters.'
            : human && !canWrite
              ? human.askWhom
              : HOW_ITEMS_GET_HERE[space]}
        </EmptyState>
      ) : (
        <>
          <ItemTable
            slug={slug}
            space={space}
            items={rows}
            canWrite={canWrite}
            rowBadge={space === 'skills' && shared ? rowBadge : undefined}
            onTagClick={(t) => apply((f) => withTag(f, t))}
          />
          {items.hasNextPage && (
            <div className="mt-4 flex justify-center">
              <Button loading={items.isFetchingNextPage} onClick={() => items.fetchNextPage()}>
                Load more
              </Button>
            </div>
          )}
        </>
      )}
      {space === 'skills' && !shared && <SharedSkillsPanel slug={slug} />}
      {space === 'library' && !shared && (
        <p className="mt-6 text-sm text-muted">
          Org-wide library pages live in{' '}
          <Link to="/shared/library" className="text-accent underline">
            Shared → Library
          </Link>{' '}
          and appear to agents as S:L…
        </p>
      )}
      {space === 'skills' && shared && (
        <p className="mt-6 text-sm text-muted">
          A required skill is given to the agents of every project. An optional one is given only in projects
          whose admin switched it on, on the project’s Skills page. Agents see shared skills as S:K…
        </p>
      )}
    </section>
  )
}
