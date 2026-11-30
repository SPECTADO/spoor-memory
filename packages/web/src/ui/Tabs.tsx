import type { ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router'
import { cx } from './cx'

export interface TabItem<K extends string = string> {
  key: K
  label: ReactNode
  /** Shown as a small count after the label (e.g. failing chunks); hidden when undefined. */
  count?: number
}

/**
 * Link tabs chosen by a search parameter (`?tab=<key>` by default), so a tab is a URL that can be shared and the
 * back button works; a tab change replaces the history entry and drops the other parameters of the page. The
 * current tab carries `aria-current="page"`. Read the chosen key with `useTabParam`.
 */
export function Tabs<K extends string>({
  label,
  tabs,
  current,
  param = 'tab',
  className,
}: {
  /** The accessible name of the tab navigation, e.g. "Settings sections". */
  label: string
  tabs: readonly TabItem<K>[]
  current: K
  param?: string
  className?: string
}) {
  return (
    <nav aria-label={label} className={cx('mb-6', className)}>
      <ul className="flex flex-wrap gap-1 border-b border-border">
        {tabs.map((t) => (
          <li key={t.key}>
            <Link
              to={`?${new URLSearchParams({ [param]: t.key })}`}
              replace
              aria-current={t.key === current ? 'page' : undefined}
              className={cx(
                '-mb-px flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm hover:bg-surface-2',
                t.key === current ? 'border-accent font-medium text-accent' : 'border-transparent',
              )}
            >
              {t.label}
              {t.count !== undefined && (
                <span className="rounded bg-surface-2 px-1.5 text-xs font-medium text-muted tabular-nums">
                  {t.count}
                </span>
              )}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  )
}

/** The tab the URL asks for (`?tab=`) when it is one of `keys`, else `fallback` (a tab not offered to this user). */
export function useTabParam<K extends string>(keys: readonly K[], fallback: K, param = 'tab'): K {
  const [params] = useSearchParams()
  const asked = params.get(param)
  return keys.find((k) => k === asked) ?? fallback
}
