/**
 * The session timeline page in a real browser (web-ui.md section 8), `/api/v1` mocked in the page: the swimlane draws
 * a lane per agent with its model, a spawn connector for the linked subagent and "origin unknown" for the other,
 * Spoor markers are keyboard focusable and describe themselves, the statistics panel and the hidden tables are
 * there, and a session of an older init asks for `spoor init`.
 */
import { expect, type Page, test } from '@playwright/test'

const NOW = Date.parse('2026-12-04T10:00:00Z')
const at = (s: number) => new Date(NOW - 600_000 + s * 1000).toISOString()

const ev = (id: number, over: Record<string, unknown>) => ({
  id,
  ts: at(0),
  kind: 'tool',
  agent_id: null,
  parent_agent_id: null,
  tool_use_id: null,
  name: null,
  target: null,
  model: null,
  model_source: null,
  duration_ms: null,
  outcome: null,
  data: {},
  ...over,
})

const agent = (id: string, over: Record<string, unknown>) => ({
  id,
  type: 'Explore',
  model: null,
  model_source: null,
  parent: null,
  linked: null,
  started_at: at(11),
  stopped_at: null,
  at: at(30),
  tool: null,
  target: null,
  running: false,
  ...over,
})

const session = {
  id: 's1',
  kind: 'hooks',
  status: 'ended',
  user: { id: 'u1', name: 'Ann' },
  token_name: 'laptop',
  client: 'claude-code',
  model: 'claude-opus-4-8',
  effort: 'high',
  title: 'Fix the retry bug',
  prompt: null,
  detail: true,
  tool: null,
  agents: [
    agent('a1', { model: 'haiku', model_source: 'requested', linked: 'exact', stopped_at: at(30) }),
    agent('a2', { type: 'Plan', started_at: at(33) }),
  ],
  turns: 1,
  spoor_calls: 2,
  skills_spoor: 0,
  skills_other: 0,
  skill_names: [],
  started_at: at(0),
  last_seen_at: at(100),
  ended_at: at(100),
  stats: {
    ops: { search: 1, remember: 1 },
    errors: 1,
    writes: 0,
    tokens_injected: { tool: 100, digest: 900, recall: 0 },
    hits: 2,
    handles_used: 0,
    dropped: 0,
    events: 7,
  },
  lanes: [],
}

const events = [
  ev(1, { kind: 'session_start', ts: at(0) }),
  ev(2, { kind: 'prompt', ts: at(1) }),
  ev(3, {
    kind: 'spoor',
    ts: at(5),
    name: 'search',
    duration_ms: 300,
    outcome: 'ok',
    data: { hits: 2, handles: ['m1', 'm2'] },
  }),
  ev(4, { kind: 'tool', ts: at(10), name: 'Agent', target: 'Explore', tool_use_id: 'tu1' }),
  ev(5, {
    kind: 'agent_start',
    ts: at(11),
    agent_id: 'a1',
    name: 'Explore',
    tool_use_id: 'tu1',
    data: { link: 'exact' },
  }),
  ev(6, { kind: 'spoor', ts: at(14), agent_id: 'a1', name: 'remember', duration_ms: 90, outcome: 'error' }),
  ev(7, {
    kind: 'tool_end',
    ts: at(30),
    name: 'Agent',
    tool_use_id: 'tu1',
    duration_ms: 20_000,
    outcome: 'ok',
    data: { spawned_agent_id: 'a1' },
  }),
]

async function mock(page: Page, timeline: boolean) {
  await page.route('**/api/v1/**', async (route) => {
    const url = new URL(route.request().url())
    const json = (status: number, body?: unknown) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body ?? {}) })
    switch (url.pathname) {
      case '/api/v1/me':
        return json(200, {
          user: { id: 'u1', email: 'ann@example.com', name: 'Ann', is_admin: true, shared_editor: false },
          memberships: [],
        })
      case '/api/v1/projects/acme':
        return json(200, {
          id: 'p-acme',
          slug: 'acme',
          name: 'Acme',
          description: '',
          kind: 'project',
          role: 'admin',
          can_edit_library: true,
          settings: { live: { enabled: true } },
          created_at: '2026-11-01T00:00:00Z',
        })
      case '/api/v1/projects/acme/live/s1/events':
        return json(200, {
          enabled: true,
          now: new Date(NOW).toISOString(),
          session,
          timeline,
          events: timeline ? events : [],
          next_after: timeline ? 7 : null,
          truncated: false,
        })
      default:
        return json(404, { error: 'not_found', request_id: 'r' })
    }
  })
}

test('the timeline draws lanes, a connector, focusable Spoor markers and the statistics', async ({
  page,
}) => {
  await mock(page, true)
  await page.goto('/projects/acme/live/s1')
  await expect(page.getByRole('heading', { level: 1, name: 'Fix the retry bug' })).toBeVisible()
  const labels = page.getByTestId('lane-label')
  await expect(labels).toHaveCount(3)
  await expect(labels.nth(1)).toContainText('Explore')
  await expect(labels.nth(1)).toContainText('haiku')
  await expect(labels.nth(2)).toContainText('origin unknown')
  await expect(page.getByTestId('connector')).toHaveCount(1)
  const markers = page.getByTestId('spoor-marker')
  await expect(markers).toHaveCount(2)
  await markers.nth(1).focus()
  await expect(page.getByTestId('marker-detail')).toContainText('Spoor remember')
  await expect(page.getByTestId('marker-detail')).toContainText('failed')
  await expect(page.getByTestId('stats-panel')).toContainText('Search hit rate')
  await expect(page.getByTestId('events-table').getByRole('row')).toHaveCount(events.length + 1)
})

test('a session of an older init asks for spoor init', async ({ page }) => {
  await mock(page, false)
  await page.goto('/projects/acme/live/s1')
  await expect(page.getByText('The timeline needs spoor init (0.11).')).toBeVisible()
})
