import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { qk } from '../api/keys'
import type { LiveResponse, LiveSessionJson } from '../api/types'
import { compactTokens, spoorLineText } from '../components/live/SessionCard'
import { projectFixture } from '../test/browseFixtures'
import { apiError, meFixture, mockApi, type Reply, renderApp } from '../test/utils'
import { liveSummary } from './LivePage'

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
  prompt: 'make the retries use jitter',
  detail: true,
  tool: { name: 'Bash', target: 'Run the tests' },
  agents: [],
  turns: 3,
  spoor_calls: 7,
  skills_spoor: 2,
  skills_other: 1,
  skill_names: ['spoor:K3', 'spoor:review', 'simplify'],
  spoor_line: null,
  started_at: ago(720),
  last_seen_at: ago(4),
  ended_at: null,
  ...over,
})
const ended = (over: Partial<LiveSessionJson> = {}) =>
  session({
    status: 'ended',
    user: { id: 'u2', name: 'Bob' },
    ended_at: ago(600),
    last_seen_at: ago(600),
    ...over,
  })

const answer = (sessions: LiveSessionJson[], over: Partial<LiveResponse> = {}): LiveResponse => ({
  enabled: true,
  now: NOW,
  timeout_s: 1800,
  live_count: sessions.filter((s) => ['working', 'quiet', 'idle'].includes(s.status)).length,
  working_count: sessions.filter((s) => s.status === 'working').length,
  sessions,
  ...over,
})

const LIVE = 'GET /api/v1/projects/acme/live'
const setup = (live: Reply | Reply[], role: 'viewer' | 'admin' = 'viewer') =>
  mockApi({
    'GET /api/v1/me': [200, meFixture({}, [{ project: { id: 'p-acme', slug: 'acme', name: 'Acme' }, role }])],
    'GET /api/v1/projects/acme': [200, projectFixture('acme', role)],
    'GET /api/v1/projects/_shared': [200, projectFixture('_shared', 'viewer')],
    [LIVE]: live,
  })

const card = async (name: string) =>
  (await screen.findByRole('heading', { level: 3, name })).closest('li') as HTMLElement

describe('liveSummary', () => {
  it('counts the subagents of live sessions only and uses singular forms', () => {
    const agent = {
      id: 'a',
      type: 'Explore',
      tool: null,
      target: null,
      at: NOW,
      model: null,
      model_source: null,
    }
    expect(
      liveSummary(answer([session({ agents: [agent] }), ended({ agents: [agent, { ...agent, id: 'b' }] })])),
    ).toBe('1 session · 1 working · 1 subagent')
    expect(liveSummary(answer([]))).toBe('0 sessions · 0 working · 0 subagents')
  })
})

describe('LivePage', () => {
  it('shows a working session: who, client, model, effort, title, prompt, the tool and the counters', async () => {
    setup([200, answer([session()])])
    renderApp('/projects/acme/live')
    const c = within(await card('Ann'))
    expect(c.getByText('Working')).toBeInTheDocument()
    expect(c.getByText('token laptop, claude-code')).toBeInTheDocument()
    expect(c.getByText('claude-opus-4-8')).toBeInTheDocument()
    expect(c.getByText('effort high')).toBeInTheDocument()
    expect(c.getByText('Fix the retry bug')).toBeInTheDocument()
    expect(c.getByText(/make the retries use jitter/)).toBeInTheDocument()
    expect(c.getByText('Now:').parentElement).toHaveTextContent('Now: Bash Run the tests')
    expect(c.getByText('Spoor calls').nextElementSibling).toHaveTextContent('7')
    const skills = c.getByText('Skills used')
    expect(skills.nextElementSibling).toHaveTextContent('2 from Spoor / 1 other')
    expect(skills.parentElement).toHaveAttribute('title', 'spoor:K3, spoor:review, simplify')
    expect(c.getByText('Turns').nextElementSibling).toHaveTextContent('3')
    expect(c.getByText(/Running for 12 minutes/)).toBeInTheDocument()
    expect(screen.getByText('1 session · 1 working · 0 subagents')).toHaveAttribute('role', 'status')
  })

  it('cuts a long model name inside its badge and keeps the whole name as a tooltip', async () => {
    // a cloud inference profile: the longest the server stores
    const model = 'arn:aws:bedrock:eu-central-1:123456789012:inference-profile/eu.claude-opus-4-8-v1'
    setup([200, answer([session({ model })])])
    renderApp('/projects/acme/live')
    const name = within(await card('Ann')).getByText(model)
    expect(name).toHaveAttribute('title', model)
    expect(name).toHaveClass('truncate')
    // the badge and its row may shrink below the name's width
    expect(name.parentElement).toHaveClass('min-w-0', 'max-w-full')
    expect(name.parentElement?.parentElement).toHaveClass('min-w-0', 'max-w-full')
  })

  it('lists the subagents of a session with what each does', async () => {
    const agents = [
      {
        id: 'a1',
        type: 'Explore',
        tool: 'Grep',
        target: 'liveStatus',
        at: ago(5),
        model: null,
        model_source: null,
      },
      { id: 'a2', type: null, tool: null, target: null, at: ago(9), model: null, model_source: null },
    ]
    setup([200, answer([session({ agents, tool: null })])])
    renderApp('/projects/acme/live')
    const c = within(await card('Ann'))
    const rows = within(c.getByRole('list', { name: 'Subagents' })).getAllByRole('listitem')
    expect(rows[0]).toHaveTextContent('Explore: Grep liveStatus')
    expect(rows[1]).toHaveTextContent('subagent: started')
    expect(c.getByText('Now:').parentElement).toHaveTextContent('Now: waiting for its subagents')
    expect(screen.getByText('1 session · 1 working · 2 subagents')).toBeInTheDocument()
  })

  describe('0.11 card: subagent models, the Spoor line, the detail link', () => {
    const agent = (id: string, over: Partial<LiveSessionJson['agents'][number]> = {}) => ({
      id,
      type: 'Explore',
      tool: null,
      target: null,
      at: ago(5),
      model: null,
      model_source: null,
      ...over,
    })
    const line = { search: 4, get: 7, writes: 2, tokens: 3140 }

    it('formats the Spoor line compactly', () => {
      expect(spoorLineText(line)).toBe('search 4 · get 7 · writes 2 · ~3.1k tok injected')
      expect(spoorLineText({ ...line, tokens: 850 })).toBe('search 4 · get 7 · writes 2 · ~850 tok injected')
      expect(compactTokens(0)).toBe('0')
      expect(compactTokens(12_000)).toBe('12k')
    })

    it('shows type and model per subagent, degrading: as reported, inherited (muted, approximate), unknown', async () => {
      const agents = [
        agent('a1', { model: 'claude-haiku-4-5', model_source: 'resolved' }),
        agent('a2', { type: 'Plan', model: 'claude-opus-4-8', model_source: 'inherited' }),
        agent('a3', { type: 'general-purpose' }),
        agent('a4', { type: 'Review', model: 'claude-sonnet-4-6', model_source: 'transcript' }),
      ]
      setup([200, answer([session({ agents, spoor_line: line })])])
      renderApp('/projects/acme/live')
      const c = within(await card('Ann'))
      const rows = within(c.getByRole('list', { name: 'Subagents' })).getAllByRole('listitem')
      expect(rows[0]).toHaveTextContent('Explore · claude-haiku-4-5: started')
      expect(rows[1]).toHaveTextContent('Plan · ≈ claude-opus-4-8')
      expect(rows[1]).toHaveTextContent('inherited from the session, approximate')
      expect(
        within(rows[1] as HTMLElement)
          .getByText('claude-opus-4-8', { exact: false })
          .closest('span'),
      ).toHaveClass('text-muted')
      expect(rows[2]).toHaveTextContent('general-purpose · model not reported: started')
      expect(rows[3]).toHaveTextContent('Review · claude-sonnet-4-6')
    })

    it('uses the session model for an inherited subagent that carries none', async () => {
      const agents = [agent('a1', { model: null, model_source: 'inherited' })]
      setup([200, answer([session({ agents, spoor_line: line })])])
      renderApp('/projects/acme/live')
      const rows = within(await card('Ann')).getAllByRole('listitem')
      expect(rows.some((r) => r.textContent?.includes('Explore · ≈ claude-opus-4-8'))).toBe(true)
    })

    it('shows the Spoor line and a link to the session detail route', async () => {
      setup([200, answer([session({ id: 'sess-1', spoor_line: line })])])
      renderApp('/projects/acme/live')
      const c = within(await card('Ann'))
      expect(c.getByText('search 4 · get 7 · writes 2 · ~3.1k tok injected')).toBeInTheDocument()
      expect(c.getByRole('link', { name: /Session details/ })).toHaveAttribute(
        'href',
        '/projects/acme/live/sess-1',
      )
    })

    it('the detail route opens the session page (not a placeholder)', async () => {
      mockApi({
        'GET /api/v1/me': [
          200,
          meFixture({}, [{ project: { id: 'p-acme', slug: 'acme', name: 'Acme' }, role: 'viewer' }]),
        ],
        'GET /api/v1/projects/acme': [200, projectFixture('acme', 'viewer')],
        'GET /api/v1/projects/acme/live/sess-1/events': apiError(404, 'not_found'),
      })
      renderApp('/projects/acme/live/sess-1')
      expect(await screen.findByRole('heading', { level: 1, name: 'Session not found' })).toBeInTheDocument()
    })

    it("a session of an older init keeps today's card: no model text, no Spoor line", async () => {
      const agents = [agent('a1', { tool: 'Grep', target: 'x' })]
      setup([200, answer([session({ agents, spoor_line: null })])])
      renderApp('/projects/acme/live')
      const c = within(await card('Ann'))
      expect(c.getByRole('list', { name: 'Subagents' })).not.toHaveTextContent('model')
      expect(c.queryByText(/tok injected/)).not.toBeInTheDocument()
    })

    it('an MCP-only card has neither the line nor a detail link', async () => {
      setup([200, answer([session({ kind: 'mcp', id: 'mcp:t:c', user: { id: 'u', name: 'Mia' } })])])
      renderApp('/projects/acme/live')
      const c = within(await card('Mia'))
      expect(c.queryByRole('link', { name: /Session details/ })).not.toBeInTheDocument()
    })
  })

  it('says what is known for idle, quiet, undetailed and unknown-model sessions', async () => {
    setup([
      200,
      answer([
        session({ status: 'quiet', user: { id: 'q', name: 'Quinn' }, last_seen_at: ago(240) }),
        session({ status: 'idle', user: { id: 'i', name: 'Ida' }, model: null, effort: null }),
        session({ status: 'idle', user: null, token_name: 'ci-bot', detail: false, tool: null }),
      ]),
    ])
    renderApp('/projects/acme/live')
    const quiet = within(await card('Quinn'))
    expect(quiet.getByText('Quiet')).toBeInTheDocument()
    expect(quiet.getByText(/No recent activity since/)).toHaveTextContent(
      'No recent activity since 4 minutes ago; last tool Bash Run the tests.',
    )
    const idle = within(await card('Ida'))
    expect(idle.getByText('Waiting for input.')).toBeInTheDocument()
    expect(idle.getByText('model unknown')).toBeInTheDocument()
    expect(idle.getByText('effort —')).toBeInTheDocument()
    // a service token has no user: the token name stands for it, and is not repeated
    const bot = within(await card('ci-bot'))
    expect(bot.getByText(/Activity not reported/)).toHaveTextContent('run spoor init')
    expect(bot.getByText('claude-code')).toBeInTheDocument()
  })

  it('shows a client without hooks with its Spoor calls only', async () => {
    setup([
      200,
      answer([
        session({
          kind: 'mcp',
          status: 'idle',
          client: 'cursor/2.0',
          model: null,
          effort: null,
          title: null,
          prompt: null,
          detail: false,
          tool: { name: 'spoor_search', target: null },
          turns: 0,
          skills_other: 0,
          skill_names: [],
        }),
      ]),
    ])
    renderApp('/projects/acme/live')
    const c = within(await card('Ann'))
    expect(c.getByText('MCP only')).toBeInTheDocument()
    expect(c.getByText(/Last call:/)).toHaveTextContent('Last call: spoor_search.')
    expect(c.getByText(/no hooks/)).toBeInTheDocument()
    expect(c.getByText('Spoor skills read').nextElementSibling).toHaveTextContent('2')
    expect(c.queryByText('Turns')).not.toBeInTheDocument()
    expect(c.queryByText('model unknown')).not.toBeInTheDocument()
  })

  it('shows every live session and one finished; a toggle reveals the earlier ones', async () => {
    setup([
      200,
      answer([
        session(),
        session({ status: 'idle', user: { id: 'i', name: 'Ida' } }),
        ended(),
        ended({ user: { id: 'c', name: 'Cy' }, ended_at: ago(900) }),
        session({ status: 'lost', user: { id: 'd', name: 'Di' }, last_seen_at: ago(4000) }),
      ]),
    ])
    renderApp('/projects/acme/live')
    const running = await screen.findByRole('list', { name: 'Running now' })
    expect(
      within(running)
        .getAllByRole('heading', { level: 3 })
        .map((h) => h.textContent),
    ).toEqual(['Ann', 'Ida'])
    const finished = screen.getByRole('list', { name: 'Last finished' })
    expect(within(finished).getByRole('heading', { level: 3 })).toHaveTextContent('Bob')
    expect(within(finished).getByText(/^Finished/)).toHaveTextContent('Finished 10 minutes ago.')
    expect(within(finished).getByText(/Ran for 2 minutes/)).toBeInTheDocument()
    expect(screen.queryByRole('heading', { level: 3, name: 'Cy' })).not.toBeInTheDocument()

    const toggle = screen.getByRole('button', { name: 'Show 2 earlier sessions' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await userEvent.click(toggle)
    const earlier = screen.getByRole('list', { name: 'Earlier sessions' })
    expect(
      within(earlier)
        .getAllByRole('heading', { level: 3 })
        .map((h) => h.textContent),
    ).toEqual(['Cy', 'Di'])
    expect(within(earlier).getByText('Lost contact')).toBeInTheDocument()
    expect(within(earlier).getByText(/No end was reported/)).toBeInTheDocument()
    const hide = screen.getByRole('button', { name: 'Hide 2 earlier sessions' })
    expect(hide).toHaveAttribute('aria-expanded', 'true')
    await userEvent.click(hide)
    expect(screen.queryByRole('heading', { level: 3, name: 'Cy' })).not.toBeInTheDocument()
  })

  it('has no toggle with a single finished session', async () => {
    setup([200, answer([session(), ended()])])
    renderApp('/projects/acme/live')
    expect(await screen.findByRole('list', { name: 'Last finished' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /earlier session/ })).not.toBeInTheDocument()
  })

  it('says that no agent is running, with the spoor init hint, and still shows the last finished session', async () => {
    setup([200, answer([ended()])])
    renderApp('/projects/acme/live')
    expect(await screen.findByText('No agent is running')).toBeInTheDocument()
    expect(screen.getByText('spoor init')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'install guide' })).toHaveAttribute('href', '/p/acme/install.md')
    expect(screen.getByText('0 sessions · 0 working · 0 subagents')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 3, name: 'Bob' })).toBeInTheDocument()
  })

  it('with nothing at all shows only the empty state', async () => {
    setup([200, answer([])])
    renderApp('/projects/acme/live')
    expect(await screen.findByText('No agent is running')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Last finished' })).not.toBeInTheDocument()
  })

  it('says that live reporting is off; an admin gets the link to Settings', async () => {
    setup([200, answer([], { enabled: false })], 'admin')
    renderApp('/projects/acme/live')
    expect(await screen.findByText('Live reporting is switched off for this project.')).toBeInTheDocument()
    expect(within(screen.getByRole('main')).getByRole('link', { name: 'Settings' })).toHaveAttribute(
      'href',
      '/projects/acme/settings',
    )
    expect(screen.queryByText('No agent is running')).not.toBeInTheDocument()
  })

  it('tells a member who is not an admin to ask one', async () => {
    setup([200, answer([], { enabled: false })], 'viewer')
    renderApp('/projects/acme/live')
    expect(await screen.findByText(/A project admin can switch it on/)).toBeInTheDocument()
    expect(within(screen.getByRole('main')).queryByRole('link', { name: 'Settings' })).not.toBeInTheDocument()
  })

  it('shows a failed first load as an error with a retry', async () => {
    const m = setup([apiError(403, 'forbidden'), [200, answer([session()])]])
    renderApp('/projects/acme/live')
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    expect(await card('Ann')).toBeInTheDocument()
    expect(m.find('GET', '/api/v1/projects/acme/live')).toHaveLength(2)
  })

  it('keeps the last answer on screen when a refresh fails', async () => {
    setup([[200, answer([session()])], apiError(403, 'forbidden')])
    const { qc } = renderApp('/projects/acme/live')
    await card('Ann')
    await act(async () => {
      await qc.refetchQueries({ queryKey: qk.live('acme') })
    })
    expect(await screen.findByText('Could not refresh. Showing the last answer.')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 3, name: 'Ann' })).toBeInTheDocument()
  })

  it('polls every 5 seconds', async () => {
    setup([200, answer([session()])])
    const { qc } = renderApp('/projects/acme/live')
    await card('Ann')
    const observers = qc.getQueryCache().find({ queryKey: qk.live('acme') })?.observers ?? []
    expect(observers[0]?.options.refetchInterval).toBe(5000)
    expect(observers[0]?.options.refetchIntervalInBackground).toBe(false)
  })

  it('does not exist on the shared space', async () => {
    const m = setup([200, answer([])])
    renderApp('/shared/live')
    expect(await screen.findByRole('heading', { name: 'Not found' })).toBeInTheDocument()
    expect(m.find('GET', '/api/v1/projects/_shared/live')).toHaveLength(0)
  })

  it('is in the project navigation after Dashboard, and not in the shared one', async () => {
    setup([200, answer([])])
    const { router } = renderApp('/projects/acme/live')
    const nav = await screen.findByRole('navigation', { name: 'Project' })
    await waitFor(() => expect(within(nav).getByRole('link', { name: 'Live' })).toBeInTheDocument())
    const labels = within(nav)
      .getAllByRole('link')
      .map((a) => a.textContent)
    expect(labels.slice(0, 2)).toEqual(['Dashboard', 'Live'])
    expect(within(nav).getByRole('link', { name: 'Live' })).toHaveAttribute('aria-current', 'page')
    await act(() => router.navigate('/shared'))
    await waitFor(() =>
      expect(
        within(screen.getByRole('navigation', { name: 'Project' })).getByText('Shared knowledge'),
      ).toBeInTheDocument(),
    )
    expect(
      within(screen.getByRole('navigation', { name: 'Project' })).queryByRole('link', { name: 'Live' }),
    ).not.toBeInTheDocument()
  })
})
