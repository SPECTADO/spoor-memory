/**
 * Target picker for "Add relation" and "Supersede" (web-ui.md §4.2): a title filter over one space's list
 * (`q_title`), optionally over the shared space (`S:` targets) or a linked project the viewer can read
 * (`billing:m42` targets, `allowLinked`), as a radio group. A handle typed into the filter (`m42`, `ADR-0007`,
 * `S:d3`, `billing:m42`) can be used directly.
 */
import { HANDLE_KIND_SPACE, parseHandle, parseLinkedHandle } from '@spoor/shared'
import { useId, useState } from 'react'
import { flattenPages, useItems, useLinked } from '../../api/hooks'
import type { ItemSummary, Space } from '../../api/types'
import { SHARED_SLUG } from '../../lib/paths'
import { Checkbox, Input, Select, Skeleton } from '../../ui'
import { handleText, SPACE_TITLE, useDebounced } from './common'

export interface PickedTarget {
  /** What to send as `to` / `new_id`: a handle, `S:`-prefixed for a shared item. */
  ref: string
  label: string
  /** Space of the target when known (a picked row, or a typed handle). */
  space?: Space
}

export function ItemPicker({
  slug,
  spaces,
  allowShared,
  allowLinked = false,
  excludeId,
  value,
  onChange,
  legend = 'Target',
}: {
  slug: string
  spaces: readonly Space[]
  allowShared: boolean
  /** Offer the linked projects this viewer can read as a source of targets (relations only). */
  allowLinked?: boolean
  excludeId?: string
  value: PickedTarget | null
  onChange: (t: PickedTarget | null) => void
  legend?: string
}) {
  const name = useId()
  const [space, setSpace] = useState<Space>(spaces[0] ?? 'memories')
  const [shared, setShared] = useState(false)
  // a linked provider whose items are listed instead of this project's (its slug), '' for this project
  const [source, setSource] = useState('')
  const [q, setQ] = useState('')
  const term = useDebounced(q.trim(), 250)
  const handle = parseHandle(q.trim()) ?? parseLinkedHandle(q.trim())?.parsed ?? null
  const linkedList = useLinked(slug, allowLinked && slug !== SHARED_SLUG)
  const readable = (linkedList.data?.linked ?? []).filter((l) => l.readable)
  const listSlug = source !== '' ? source : shared ? SHARED_SLUG : slug
  // a linked project exposes memories, decisions and docs; its library pages and skills are read by handle only
  const shownSpaces = source !== '' ? spaces.filter((sp) => sp !== 'library' && sp !== 'skills') : spaces
  const shownSpace = shownSpaces.includes(space) ? space : (shownSpaces[0] ?? 'memories')
  const list = useItems(listSlug, shownSpace, term && !handle ? { q_title: term, limit: 20 } : { limit: 20 })
  const rows = flattenPages(list.data).filter((r) => r.id !== excludeId)

  const refOf = (r: ItemSummary) =>
    source !== '' ? `${source}:${r.handle}` : shared ? `S:${r.handle.replace(/^S:/, '')}` : r.handle

  return (
    <fieldset className="space-y-3">
      <legend className="text-sm font-medium">{legend}</legend>
      <div className="grid gap-3 sm:grid-cols-2">
        {shownSpaces.length > 1 && (
          <Select
            label="Space"
            value={shownSpace}
            options={shownSpaces.map((s) => ({ value: s, label: SPACE_TITLE[s] }))}
            onChange={(e) => {
              setSpace(e.target.value as Space)
              onChange(null)
            }}
          />
        )}
        <Input
          label="Find by title or type a handle"
          type="search"
          value={q}
          onChange={(e) => {
            setQ(e.target.value)
            const typed = e.target.value.trim()
            const h = parseHandle(typed) ?? parseLinkedHandle(typed)?.parsed ?? null
            onChange(h ? { ref: typed, label: typed, space: HANDLE_KIND_SPACE[h.kind] } : null)
          }}
          autoComplete="off"
          spellCheck={false}
        />
      </div>
      {readable.length > 0 && (
        <Select
          label="Project"
          hint="Relations to a linked project are read-only references there"
          value={source}
          options={[
            { value: '', label: 'This project' },
            ...readable.map((l) => ({ value: l.slug, label: `${l.slug} (${l.name})` })),
          ]}
          onChange={(e) => {
            setSource(e.target.value)
            setShared(false)
            onChange(null)
          }}
        />
      )}
      {allowShared && source === '' && (
        <Checkbox
          label="Shared knowledge (S:)"
          checked={shared}
          onChange={(e) => {
            setShared(e.target.checked)
            onChange(null)
          }}
        />
      )}
      {handle ? (
        <p className="text-sm text-muted">
          Uses <code className="font-mono">{q.trim()}</code> as typed.
        </p>
      ) : list.isPending ? (
        <Skeleton className="h-24 w-full" />
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted">No matching items.</p>
      ) : (
        <ul className="max-h-60 divide-y divide-border overflow-y-auto rounded-md border border-border">
          {rows.map((r) => {
            const ref = refOf(r)
            const id = `${name}-${r.id}`
            return (
              <li key={r.id} className="flex items-start gap-2 px-3 py-2 text-sm">
                <input
                  id={id}
                  type="radio"
                  name={name}
                  className="mt-1 accent-[var(--c-accent)]"
                  checked={value?.ref === ref}
                  onChange={() => onChange({ ref, label: `${ref} ${r.title}`, space: r.space })}
                />
                <label htmlFor={id} className="min-w-0 flex-1">
                  <span className="font-mono text-xs">
                    {source !== ''
                      ? `${source}:${handleText(r)}`
                      : shared
                        ? `S:${handleText(r)}`
                        : handleText(r)}
                  </span>{' '}
                  {r.title}
                </label>
              </li>
            )
          })}
        </ul>
      )}
    </fieldset>
  )
}
