import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { renderInRouter } from '../test/utils'
import { type TabItem, Tabs, useTabParam } from './Tabs'

type Key = 'providers' | 'failures' | 'pulls'
const TABS: TabItem<Key>[] = [
  { key: 'providers', label: 'Providers' },
  { key: 'failures', label: 'Failures', count: 3 },
  { key: 'pulls', label: 'Pulls' },
]

function Page({ tabs = TABS }: { tabs?: TabItem<Key>[] }) {
  const tab = useTabParam(
    tabs.map((t) => t.key),
    'providers',
  )
  return (
    <>
      <Tabs label="Embedding sections" tabs={tabs} current={tab} />
      <p>showing {tab}</p>
    </>
  )
}

describe('Tabs', () => {
  it('marks the tab of ?tab= as current and links each tab by the parameter', () => {
    renderInRouter(<Page />, '/admin/embedding?tab=failures')
    const nav = screen.getByRole('navigation', { name: 'Embedding sections' })
    const current = within(nav).getByRole('link', { current: 'page' })
    expect(current).toHaveTextContent('Failures')
    expect(current).toHaveTextContent('3')
    expect(within(nav).getByRole('link', { name: 'Pulls' })).toHaveAttribute(
      'href',
      '/admin/embedding?tab=pulls',
    )
    expect(screen.getByText('showing failures')).toBeInTheDocument()
  })

  it('falls back when the URL names no tab, or one that is not offered', () => {
    const { unmount } = renderInRouter(<Page />, '/admin/embedding')
    expect(screen.getByText('showing providers')).toBeInTheDocument()
    unmount()
    renderInRouter(<Page tabs={TABS.filter((t) => t.key !== 'pulls')} />, '/admin/embedding?tab=pulls')
    expect(screen.getByText('showing providers')).toBeInTheDocument()
    expect(screen.getByRole('link', { current: 'page' })).toHaveTextContent('Providers')
  })

  it('switches tab on click, replacing the history entry and dropping other parameters', async () => {
    const { router } = renderInRouter(<Page />, '/admin/embedding?tab=providers&model=x')
    await userEvent.click(screen.getByRole('link', { name: 'Pulls' }))
    expect(screen.getByText('showing pulls')).toBeInTheDocument()
    expect(router.state.location.search).toBe('?tab=pulls')
    expect(router.state.historyAction).toBe('REPLACE')
  })
})
