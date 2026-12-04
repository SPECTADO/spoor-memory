/**
 * The statistics block of the request log page (api.md 10.3): 14 days of the project's agent traffic by
 * operation, outcome, surface and day, and the share of searches that found something. Built on the request
 * log, so it has no session identity (the live session page has that). Charts are `ui/Charts.tsx`.
 */
import type { RequestStatsGroup, RequestStatsJson } from '@spoor/shared'
import { useProjectRequestStats } from '../api/hooks'
import { dayLabel } from '../lib/format'
import {
  Badge,
  EmptyState,
  ErrorState,
  SkeletonRows,
  StackedBarChart,
  Table,
  TBody,
  Td,
  THead,
  Th,
  Tr,
} from '../ui'

const n = (v: number) => v.toLocaleString('en')
const SURFACE_NAME: Record<string, string> = { mcp: 'MCP tools', cli: 'Hooks and CLI (REST)' }

const GROUPS: { id: RequestStatsGroup; name: string; fill: string; swatch: string }[] = [
  { id: 'search', name: 'search', fill: 'fill-accent', swatch: 'bg-accent' },
  { id: 'get', name: 'get', fill: 'fill-success', swatch: 'bg-success' },
  { id: 'context', name: 'context and recall', fill: 'fill-warning', swatch: 'bg-warning' },
  { id: 'other', name: 'writes and other', fill: 'fill-muted', swatch: 'bg-muted' },
]

/** The stats of the request-log page; `slug` is a project the viewer administers. */
export function RequestStats({ slug }: { slug: string }) {
  const q = useProjectRequestStats(slug)
  return (
    <section aria-labelledby="request-stats-h" className="mb-6">
      <h2 id="request-stats-h" className="text-base font-semibold">
        Statistics
      </h2>
      {q.isPending ? (
        <SkeletonRows rows={3} />
      ) : q.isError ? (
        <ErrorState error={q.error} onRetry={() => q.refetch()} />
      ) : (
        <Stats s={q.data} />
      )}
    </section>
  )
}

function Stats({ s }: { s: RequestStatsJson }) {
  if (s.totals.requests === 0) {
    return (
      <EmptyState title={`No agent requests in the last ${s.window.days} days`}>
        Statistics appear once an agent uses the MCP tools or the CLI on this project.
      </EmptyState>
    )
  }
  // the server counted the groups over every operation: nothing is folded into "writes and other" by the top-8 cut
  const days = s.per_day.map((d) => ({ ...d, label: dayLabel(d.day), g: d.groups }))
  const range = `${dayLabel(s.window.from)} to ${dayLabel(s.window.to)}`
  const rate = s.searches.hit_rate
  return (
    <div className="mt-2 space-y-4">
      <p className="text-sm text-muted">
        Agent requests from the request log, {s.window.days} UTC days ({range}). The log holds no session, so
        for one session see Live.
      </p>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Tile
          label="Requests"
          value={n(s.totals.requests)}
          hint={`${n(s.totals.reads)} reads, ${n(s.totals.writes)} writes`}
        />
        <Tile label="Failed" value={n(s.totals.errors)} hint="outcome other than ok" />
        <Tile
          label="Searches with a hit"
          value={rate === null ? '—' : `${Math.round(rate * 100)} %`}
          hint={
            rate === null ? 'no searches' : `${n(s.searches.with_hits)} of ${n(s.searches.total)} searches`
          }
        />
        {s.by_surface.map((x) => (
          <Tile
            key={x.surface}
            label={SURFACE_NAME[x.surface] ?? x.surface}
            value={n(x.requests)}
            hint={`${n(x.errors)} failed`}
          />
        ))}
      </dl>
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="min-w-0">
          <h3 className="mb-2 text-sm font-semibold">Requests per day by operation</h3>
          <StackedBarChart
            title="Requests per day by operation"
            description={`Agent requests per UTC day, ${range}, grouped as search, get, context and recall, and writes and other. ${n(s.totals.requests)} in total.`}
            series={GROUPS.map(({ name, fill, swatch }) => ({ name, fill, swatch }))}
            data={days.map((d) => ({ label: d.label, values: GROUPS.map((g) => d.g[g.id]) }))}
          />
        </div>
        <div className="min-w-0">
          <h3 className="mb-2 text-sm font-semibold">Requests per day by outcome</h3>
          <StackedBarChart
            title="Requests per day by outcome"
            description={`Agent requests per UTC day, ${range}, succeeded or failed. ${n(s.totals.errors)} failed in total.`}
            series={[
              { name: 'ok', fill: 'fill-success', swatch: 'bg-success' },
              { name: 'failed', fill: 'fill-danger', swatch: 'bg-danger' },
            ]}
            data={days.map((d) => ({ label: d.label, values: [d.requests - d.errors, d.errors] }))}
          />
        </div>
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Table caption="Requests by operation" hideCaption={false}>
          <THead>
            <tr>
              <Th>Operation</Th>
              <Th>Via</Th>
              <Th className="text-right">Requests</Th>
              <Th className="text-right">Failed</Th>
            </tr>
          </THead>
          <TBody>
            {s.by_operation.map((o) => (
              <Tr key={`${o.surface}:${o.operation}`}>
                <Td className="font-mono text-xs">{o.operation}</Td>
                <Td>
                  <Badge>{o.surface}</Badge>
                </Td>
                <Td className="text-right tabular-nums">{n(o.requests)}</Td>
                <Td className="text-right tabular-nums">{n(o.errors)}</Td>
              </Tr>
            ))}
          </TBody>
        </Table>
        <Table caption="Requests by outcome" hideCaption={false}>
          <THead>
            <tr>
              <Th>Outcome</Th>
              <Th className="text-right">Requests</Th>
            </tr>
          </THead>
          <TBody>
            {s.by_outcome.map((o) => (
              <Tr key={o.outcome}>
                <Td>
                  <Badge tone={o.outcome === 'ok' ? 'neutral' : 'danger'}>{o.outcome}</Badge>
                </Td>
                <Td className="text-right tabular-nums">{n(o.requests)}</Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      </div>
    </div>
  )
}

function Tile({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="min-w-0 rounded-lg border border-border bg-bg p-3">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="mt-1 text-xl font-semibold tabular-nums">{value}</dd>
      {hint && <dd className="text-xs text-muted">{hint}</dd>}
    </div>
  )
}
