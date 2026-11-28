/**
 * "Shared skills" on a project's Skills page (ADR-0044): the live skills of `_shared` and whether this project's
 * agents are given each. A required one is always on; an optional one has a switch that a project admin
 * flips (`settings.skills.optional`, sent as the whole list), read-only for everyone else. A shared skill
 * that a project skill of the same name replaces says so.
 */
import { Link } from 'react-router'
import { usePatchProject, useSkills } from '../../api/hooks'
import type { SkillCatalogEntry } from '../../api/types'
import { itemPath } from '../../lib/paths'
import { Badge, Checkbox, ErrorState, SkeletonRows, useToast } from '../../ui'
import { summaryPath } from '../item/common'

export function SharedSkillsPanel({ slug }: { slug: string }) {
  const catalog = useSkills(slug)
  const patch = usePatchProject(slug)
  const toast = useToast()

  const shared = catalog.data?.skills.filter((s) => s.origin === 'shared') ?? []
  const canConfigure = catalog.data?.can_configure === true

  const toggle = (name: string, on: boolean) => {
    if (!catalog.data) return
    // the stored list, not the visible rows: a name no live shared skill carries stays as it is
    const rest = catalog.data.optional.filter((n) => n !== name)
    patch.mutate(
      { settings: { skills: { optional: on ? [...rest, name] : rest } } },
      {
        onSuccess: () =>
          toast.success(on ? `${name} is on in this project` : `${name} is off in this project`),
        onError: (e) => toast.error(e),
      },
    )
  }

  return (
    <section aria-labelledby="shared-skills-h" className="mt-8">
      <h2 id="shared-skills-h" className="text-base font-semibold">
        Shared skills
      </h2>
      <p className="mt-1 text-sm text-muted">
        Skills from{' '}
        <Link to="/shared/skills" className="text-accent underline">
          Shared → Skills
        </Link>
        . Required ones are given to this project’s agents always, optional ones only when switched on here.
        {catalog.data && !canConfigure && shared.some((s) => !s.required) && (
          <> A project admin switches optional skills on or off.</>
        )}
      </p>
      <div className="mt-3">
        {catalog.isPending ? (
          <SkeletonRows rows={2} />
        ) : catalog.isError ? (
          <ErrorState error={catalog.error} onRetry={() => catalog.refetch()} />
        ) : shared.length === 0 ? (
          <p className="text-sm text-muted">No shared skills yet.</p>
        ) : (
          <ul className="divide-y divide-border rounded-md border border-border">
            {shared.map((s) => (
              <SharedSkillRow
                key={s.item.id}
                slug={slug}
                skill={s}
                canConfigure={canConfigure}
                busy={patch.isPending}
                onToggle={(on) => toggle(s.name, on)}
              />
            ))}
          </ul>
        )}
      </div>
    </section>
  )
}

function SharedSkillRow({
  slug,
  skill: s,
  canConfigure,
  busy,
  onToggle,
}: {
  slug: string
  skill: SkillCatalogEntry
  canConfigure: boolean
  busy: boolean
  onToggle: (on: boolean) => void
}) {
  const on = s.required || s.enabled
  return (
    <li className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 px-4 py-3">
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-2">
          <Link
            to={summaryPath(s.item)}
            className="font-mono text-sm font-medium text-accent hover:underline"
          >
            {s.name}
          </Link>
          <span className="font-mono text-xs text-muted">{s.item.handle}</span>
          {s.required ? <Badge tone="accent">required</Badge> : <Badge>optional</Badge>}
        </p>
        <p className="mt-1 text-sm break-words text-muted">{s.description}</p>
        {s.hidden_by && (
          <p className="mt-1 text-sm">
            Not used here: this project’s own skill{' '}
            <Link to={itemPath(slug, s.hidden_by)} className="text-accent underline">
              {s.hidden_by}
            </Link>{' '}
            has the same name and replaces it.
          </p>
        )}
      </div>
      <Checkbox
        role="switch"
        className="shrink-0"
        label={s.required ? 'Always on' : on ? 'On' : 'Off'}
        aria-label={`Use ${s.name} in this project`}
        checked={on}
        disabled={s.required || !canConfigure || busy}
        title={
          s.required
            ? 'Required in every project'
            : canConfigure
              ? undefined
              : 'Only a project admin can change this'
        }
        onChange={(e) => onToggle(e.target.checked)}
      />
    </li>
  )
}
