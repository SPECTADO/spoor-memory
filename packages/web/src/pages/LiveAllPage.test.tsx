import { act, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { qk } from '../api/keys'
import type { LiveAllResponse, LiveResponse, LiveSessionJson } from '../api/types'
import { apiError, meFixture, mockApi, type Reply, renderApp } from '../test/utils'
import { liveAllSummary } from './LiveAllPage'

const NOW = '2026-11-28T10:00:00.000Z'
const ago = (s: number) => new Date(Date.parse(NOW) - s * 1000).toISOString()

let n = 0
const session = (over: Partial<LiveSessionJson> = {}): LiveSessionJson => ({
  id: `s${++n}`,
  kind: 'hooks',
  status: 'working',
  user: { id: 'u1', name: 'Ann' },
  token_name: 'laptop',
  client: 'claude-code',
  model: 'claude-opus-4-8',
  effort: 'high',
  title: 'Fix the retry bug',
  prompt: null,
  detail: true,
  tool: { name: 'Bash', target: 'Run the tests' },
  agents: [],
  turns: 3,
  spoor_calls: 7,
  skills_spoor: 0,
  skills_other: 0,
  skill_names: [],
  spoor_line: null,
  started_at: ago(720),
  last_seen_at: ago(4),
  ended_at: null,
  ...over,
})

const live = (sessions: LiveSessionJson[]): LiveResponse => ({
  enabled: true,
  now: NOW,
  timeout_s: 1800,
  live_count: sessions.filter((s) => ['working', 'quiet', 'idle'].includes(s.status)).length,
  working_count: sessions.filter((s) => s.status === 'working').length,
  sessions,
})

const answer = (
  ...projects: [slug: string, name: string, sessions: LiveSessionJson[]][]
): LiveAllResponse => ({
  projects: projects.map(([slug, name, sessions]) => ({ slug, name, live: live(sessions) })),
})

const ALL = 'GET /api/v1/live'
const setup = (reply: Reply | Reply[], admin = false) =>
  mockApi({
    'GET /api/v1/me': [200, meFixture({ is_admin: admin })],
    'GET /api/v1/projects': [200, { items: [] }],
    [ALL]: reply,
  })

const group = async (name: string) =>
  (await screen.findByRole('heading', { level: 2, name })).closest('section') as HTMLElement

describe('liveAllSummary', () => {
  it('adds up the live sessions over the projects', () => {
    const a = answer(
      ['acme', 'Acme', [session(), session({ status: 'idle' })]],
      ['beta', 'Beta', [session({ status: 'quiet' })]],
    )
    expect(liveAllSummary(a)).toBe('3 sessions in 2 projects · 1 working')
    expect(liveAllSummary(answer(['acme', 'Acme', [session()]]))).toBe('1 session in 1 project · 1 working')
    expect(liveAllSummary({ projects: [] })).toBe('0 sessions in 0 projects · 0 working')
  })
})

describe('LiveAllPage', () => {
  it('groups the running sessions by project, each headed by a link to its own Live page', async () => {
    setup([
      200,
      answer(
        ['acme', 'Acme', [session({ user: { id: 'u1', name: 'Ann' } })]],
        [
          'beta',
          'Beta',
          [
            session({ user: { id: 'u2', name: 'Bob' } }),
            session({ user: { id: 'u3', name: 'Cid' }, status: 'idle' }),
            session({ user: { id: 'u4', name: 'Dee' }, status: 'ended', ended_at: ago(60) }),
          ],
        ],
      ),
    ])
    renderApp('/live')
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Live sessions, all projects' }),
    ).toBeInTheDocument()
    const acme = within(await group('Acme'))
    expect(acme.getByRole('link', { name: 'Acme' })).toHaveAttribute('href', '/projects/acme/live')
    expect(acme.getByRole('heading', { level: 3, name: 'Ann' })).toBeInTheDocument()
    expect(acme.getByText('1 session · 1 working')).toBeInTheDocument()
    const beta = within(await group('Beta'))
    expect(beta.getByRole('link', { name: 'Beta' })).toHaveAttribute('href', '/projects/beta/live')
    // the session card of the project Live page: status, tool, counters
    const bob = within(beta.getByRole('heading', { level: 3, name: 'Bob' }).closest('li') as HTMLElement)
    expect(bob.getByText('Working')).toBeInTheDocument()
    expect(bob.getByText('Now:').parentElement).toHaveTextContent('Now: Bash Run the tests')
    expect(beta.getByRole('heading', { level: 3, name: 'Cid' })).toBeInTheDocument()
    // finished sessions are left to the project's own page
    expect(beta.queryByRole('heading', { level: 3, name: 'Dee' })).not.toBeInTheDocument()
    expect(screen.getByText('3 sessions in 2 projects · 2 working')).toHaveAttribute('role', 'status')
  })

  it('shows the 0.11 line, subagent models and the detail link under each project', async () => {
    const agent = {
      id: 'a1',
      type: 'Explore',
      tool: null,
      target: null,
      at: ago(3),
      model: 'claude-haiku-4-5',
      model_source: 'resolved' as const,
    }
    setup([
      200,
      answer([
        'beta',
        'Beta',
        [session({ id: 'x1', agents: [agent], spoor_line: { search: 1, get: 2, writes: 0, tokens: 900 } })],
      ]),
    ])
    renderApp('/live')
    const beta = within(await group('Beta'))
    expect(beta.getByText('search 1 · get 2 · writes 0 · ~900 tok injected')).toBeInTheDocument()
    expect(beta.getByText(/Explore/).closest('li')).toHaveTextContent('Explore · claude-haiku-4-5')
    expect(beta.getByRole('link', { name: /Session details/ })).toHaveAttribute(
      'href',
      '/projects/beta/live/x1',
    )
  })

  it('says when no project has a live session', async () => {
    setup([200, { projects: [] }])
    renderApp('/live')
    expect(await screen.findByText('No live sessions in your projects.')).toBeInTheDocument()
  })

  it('shows a failed first load as an error with a retry', async () => {
    setup([apiError(500, 'internal')])
    renderApp('/live')
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })

  it('keeps the last answer on screen when a refresh fails', async () => {
    setup([[200, answer(['acme', 'Acme', [session()]])], apiError(500, 'internal')])
    const { qc } = renderApp('/live')
    await group('Acme')
    await act(async () => {
      await qc.refetchQueries({ queryKey: qk.liveAll() })
    })
    expect(await screen.findByText('Could not refresh. Showing the last answer.')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 3, name: 'Ann' })).toBeInTheDocument()
  })

  it('polls every 5 seconds', async () => {
    setup([200, answer(['acme', 'Acme', [session()]])])
    const { qc } = renderApp('/live')
    await group('Acme')
    const observers = qc.getQueryCache().find({ queryKey: qk.liveAll() })?.observers ?? []
    expect(observers[0]?.options.refetchInterval).toBe(5000)
    expect(observers[0]?.options.refetchIntervalInBackground).toBe(false)
  })

  it('is linked from the sidebar outside a project, for members and instance admins', async () => {
    setup([200, { projects: [] }])
    renderApp('/projects')
    const nav = within(await screen.findByRole('navigation', { name: 'Main' }))
    expect(nav.getByRole('link', { name: 'Live sessions' })).toHaveAttribute('href', '/live')
    expect(nav.getByRole('link', { name: 'Projects' })).toHaveAttribute('href', '/projects')
  })

  it('is in the sidebar of an instance admin, next to the admin navigation', async () => {
    setup([200, { projects: [] }], true)
    renderApp('/live')
    const nav = within(await screen.findByRole('navigation', { name: 'Main' }))
    expect(nav.getByRole('link', { name: 'Live sessions' })).toHaveAttribute('href', '/live')
    expect(nav.queryByRole('link', { name: 'Projects' })).not.toBeInTheDocument()
  })
})
