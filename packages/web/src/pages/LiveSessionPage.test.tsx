import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { projectFixture } from '../test/browseFixtures'
import { at, detail, ev, resetIds, response, sample } from '../test/liveFixtures'
import { apiError, meFixture, mockApi, type Reply, renderApp } from '../test/utils'

const EVENTS = 'GET /api/v1/projects/acme/live/s1/events'
const setup = (events: Reply | Reply[]) =>
  mockApi({
    'GET /api/v1/me': [
      200,
      meFixture({}, [{ project: { id: 'p-acme', slug: 'acme', name: 'Acme' }, role: 'viewer' }]),
    ],
    'GET /api/v1/projects/acme': [200, projectFixture('acme', 'viewer')],
    'GET /api/v1/projects/_shared': [200, projectFixture('_shared', 'viewer')],
    [EVENTS]: events,
  })

describe('LiveSessionPage', () => {
  it('draws the lanes, the Spoor markers and the statistics', async () => {
    const { session, events } = sample()
    setup([200, response(session, events)])
    renderApp('/projects/acme/live/s1')
    expect(await screen.findByRole('heading', { level: 1, name: 'Fix the retry bug' })).toBeInTheDocument()
    const labels = screen.getAllByTestId('lane-label').map((l) => l.textContent)
    expect(labels[0]).toContain('main agent')
    expect(labels[0]).toContain('claude-opus-4-8')
    expect(labels[1]).toContain('Explore')
    expect(labels[1]).toContain('haiku')
    expect(labels[2]).toContain('model not reported')
    expect(labels[2]).toContain('origin unknown')
    expect(screen.getAllByTestId('spoor-marker')).toHaveLength(4)
    expect(screen.getAllByTestId('connector')).toHaveLength(1)
    expect(screen.getAllByTestId('turn')).toHaveLength(2)
    expect(screen.getAllByTestId('coarse-lane')).toHaveLength(1)
    expect(screen.getByText(/Claude Code reports them only at the end of a turn/)).toBeInTheDocument()
    // the turn separators carry no prompt text
    expect(screen.getAllByTestId('turn')[0]?.textContent).toBe('turn 1')
    const stats = within(screen.getByTestId('stats-panel'))
    expect(stats.getAllByText('Search hit rate')[0]?.closest('div')).toHaveTextContent('100%')
    expect(stats.getByText(/Counted over 1 of 1 search matched/)).toBeInTheDocument()
    expect(stats.getAllByText('Handles fetched after a search')[0]?.closest('div')).toHaveTextContent('1')
  })

  it('has a visually hidden table of the events and of the statistics', async () => {
    const { session, events } = sample()
    setup([200, response(session, events)])
    renderApp('/projects/acme/live/s1')
    const table = await screen.findByTestId('events-table')
    expect(within(table).getAllByRole('row')).toHaveLength(events.length + 1)
    expect(within(table).getAllByText('turn started')).toHaveLength(2)
    const stats = screen.getByRole('table', { name: 'Statistics of this session' })
    expect(within(stats).getByRole('rowheader', { name: 'Search hit rate' })).toBeInTheDocument()
    expect(within(stats).getByRole('rowheader', { name: 'Injected: digest' })).toBeInTheDocument()
  })

  it('gives every Spoor marker a name and shows its details on focus', async () => {
    const { session, events } = sample()
    setup([200, response(session, events)])
    renderApp('/projects/acme/live/s1')
    const markers = await screen.findAllByTestId('spoor-marker')
    for (const m of markers) expect(m).toHaveAttribute('tabindex', '0')
    const failed = markers.find((m) => m.dataset.outcome === 'error')
    expect(failed).toHaveAttribute('aria-label', expect.stringContaining('failed'))
    expect(failed?.querySelector('path:last-of-type')).not.toBeNull()
    act(() => failed?.focus())
    expect(screen.getByTestId('marker-detail')).toHaveTextContent('Spoor remember')
    expect(screen.getByTestId('marker-detail')).toHaveTextContent('hits not matched to the request log')
  })

  it('zooms with the buttons and keys, and fits again', async () => {
    const { session, events } = sample()
    setup([200, response(session, events)])
    const { container } = renderApp('/projects/acme/live/s1')
    await screen.findAllByTestId('spoor-marker')
    const width = () =>
      Number(container.querySelector('svg[width="100%"]')?.getAttribute('viewBox')?.split(' ')[2])
    const w0 = width()
    await userEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(width()).toBeCloseTo(w0 * 0.8)
    await userEvent.click(screen.getByRole('button', { name: 'Fit to screen' }))
    expect(width()).toBeCloseTo(w0)
  })

  it('says live reporting is off', async () => {
    setup([200, response(null, [], { enabled: false })])
    renderApp('/projects/acme/live/s1')
    expect(await screen.findByText('Live reporting is switched off for this project.')).toBeInTheDocument()
  })

  it('says the session is not found', async () => {
    setup(apiError(404, 'not_found'))
    renderApp('/projects/acme/live/s1')
    expect(await screen.findByRole('heading', { level: 1, name: 'Session not found' })).toBeInTheDocument()
  })

  it('asks for spoor init when the session has no 0.11 events', async () => {
    setup([200, response(detail(), [], { timeline: false })])
    renderApp('/projects/acme/live/s1')
    expect(await screen.findByText('The timeline needs spoor init (0.11).')).toBeInTheDocument()
    expect(screen.queryByTestId('stats-panel')).not.toBeInTheDocument()
  })

  it('tells the history was truncated by the ring', async () => {
    const { session, events } = sample()
    setup([200, response({ ...session, stats: { ...session.stats, dropped: 12 } }, events)])
    renderApp('/projects/acme/live/s1')
    expect(await screen.findByText('The history is truncated.')).toBeInTheDocument()
    expect(screen.getByText(/12 tool events of the oldest part were dropped/)).toBeInTheDocument()
  })

  it('says protected events are missing when some were refused at the cap, not that they are kept', async () => {
    const { session, events } = sample()
    setup([200, response({ ...session, stats: { ...session.stats, dropped: 3, refused: 5 } }, events)])
    renderApp('/projects/acme/live/s1')
    expect(await screen.findByText('The history is incomplete.')).toBeInTheDocument()
    expect(
      screen.getByText(/5 events of Spoor calls, subagent starts or turns could not be stored/),
    ).toBeInTheDocument()
    expect(screen.queryByText(/the lanes and the statistics stay complete/)).not.toBeInTheDocument()
  })

  it('polls with the last id, re-places a late event, and stops with a full read once the session has ended', async () => {
    resetIds()
    const first = [ev({ kind: 'session_start', ts: at(0) }), ev({ kind: 'prompt', ts: at(10) })]
    const late = ev({ kind: 'prompt', ts: at(5) })
    const calls: URL[] = []
    const reply: Reply = (req) => {
      calls.push(req.url)
      const after = req.url.searchParams.get('after')
      if (calls.length === 1) return Response.json(response(detail(), first))
      if (after === '2')
        return Response.json(
          response({ ...detail(), status: 'ended', ended_at: at(100) }, [late], { next_after: late.id }),
        )
      return Response.json(response({ ...detail(), status: 'ended', ended_at: at(100) }, [...first, late]))
    }
    setup(reply)
    const { qc } = renderApp('/projects/acme/live/s1')
    await screen.findAllByTestId('turn')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.searchParams.get('after')).toBeNull()
    expect(screen.getAllByTestId('turn')).toHaveLength(1)
    const key = ['live', 'acme', 'events', 's1']
    await act(async () => {
      await qc.refetchQueries({ queryKey: key })
    })
    // the poll asked after the last id, the session turned ended, so the whole history was read once more
    expect(calls.map((c) => c.searchParams.get('after'))).toEqual([null, '2', null])
    await waitFor(() => expect(screen.getAllByTestId('turn')).toHaveLength(2))
    const query = qc.getQueryCache().find({ queryKey: key })
    const opts = query?.options as { refetchInterval?: (q: unknown) => number | false } | undefined
    expect(opts?.refetchInterval?.(query)).toBe(false)
  })
})
