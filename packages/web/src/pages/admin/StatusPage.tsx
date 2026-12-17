/**
 * `/admin/status` (instance admin): what this deployment runs and holds — version, embedding models with their
 * health, one card per Ollama server, record counts, database size, runtime stats (api.md §10.4,
 * embedding-providers.md section 11.2). Refreshes every 15 s; only the Ollama pull bars poll faster (2 s, while
 * a pull is open). Usage over time is on `/admin/usage` (UsagePage).
 *
 * The page is read-only except for the one-click update (0.9): when the `updater` service is set up and a
 * newer release exists, the notice at the top starts it (UpdateDialog.tsx), or says why it cannot run. A run
 * that is still open when the page loads opens the progress dialog again; the last run stays in the
 * Installation card.
 */

import { compareStrings } from '@spoor/shared'
import { useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { isApiError } from '../../api/client'
import {
  useBackups,
  useInstanceStatus,
  useOpenPulls,
  useOpenUpdateRun,
  useProbeEmbeddingProvider,
  useUpdateStatus,
} from '../../api/hooks'
import { qk } from '../../api/keys'
import type {
  InstanceStatusJson,
  ModelState,
  PullJson,
  StatusEmbeddingModelJson,
  StatusOllamaJson,
  UpdateRunJson,
  UpdateStatusJson,
} from '../../api/types'
import { providerText } from '../../components/EmbeddingBadge'
import { bytes, dateTime, duration, plural } from '../../lib/format'
import { ALL_SPACES } from '../../lib/spaces'
import { versionUrl } from '../../lib/version'
import {
  Alert,
  Badge,
  Button,
  ButtonLink,
  cx,
  ErrorState,
  ExternalLink,
  PageHeader,
  SkeletonRows,
  Table,
  TBody,
  Td,
  THead,
  Th,
  Tr,
} from '../../ui'
import { UpdateConfirmDialog, UpdateGuideLink, UpdateProgressDialog, type UpdateTarget } from './UpdateDialog'
import { updateReasonText, updateWarningText } from './updateProgress'

export { bytes }

const num = (n: number | null | undefined) => (n === null || n === undefined ? '—' : n.toLocaleString('en'))

/** Uptime: "3 d 4 h", "5 hours", "12 minutes". */
function uptime(s: number): string {
  if (s < 86_400) return duration(s)
  return `${Math.floor(s / 86_400)} d ${Math.floor((s % 86_400) / 3_600)} h`
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="rounded-lg border border-border bg-bg p-4">
      <h2 className="mb-3 text-sm font-semibold">{title}</h2>
      {children}
    </section>
  )
}

function Facts({ children }: { children: ReactNode }) {
  return <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1.5 text-sm">{children}</dl>
}

function Fact({ label, mono, children }: { label: string; mono?: boolean; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted">{label}</dt>
      <dd className={cx('min-w-0 break-words', mono && 'font-mono')}>{children}</dd>
    </>
  )
}

const SPACES: readonly string[] = ALL_SPACES

function ItemsTable({ items }: { items: InstanceStatusJson['records']['items'] }) {
  const lifecycles = [...new Set(Object.values(items).flatMap((l) => Object.keys(l)))].sort(compareStrings)
  const spaces = [...SPACES, ...Object.keys(items).filter((s) => !SPACES.includes(s))]
  if (lifecycles.length === 0) return <p className="text-sm text-muted">No items yet.</p>
  return (
    <Table caption="Items by space and lifecycle">
      <THead>
        <tr>
          <Th>Space</Th>
          {lifecycles.map((l) => (
            <Th key={l} className="text-right">
              {l}
            </Th>
          ))}
        </tr>
      </THead>
      <TBody>
        {spaces.map((s) => (
          <Tr key={s}>
            <Td>{s}</Td>
            {lifecycles.map((l) => (
              <Td key={l} className="text-right tabular-nums">
                {num(items[s]?.[l] ?? 0)}
              </Td>
            ))}
          </Tr>
        ))}
      </TBody>
    </Table>
  )
}

/** Scheduled backups are on but the last good one is older than twice the interval, or they cannot run. */
function BackupsWarning() {
  const b = useBackups().data
  if (!b?.settings.enabled) return null
  const problem = !b.status.available
    ? 'Scheduled backups are on, but backups are not available on this instance.'
    : b.status.overdue
      ? `Scheduled backups are on, but the last good backup is ${b.status.last_good_at ? `from ${dateTime(b.status.last_good_at)}` : 'missing'}, older than twice the interval.`
      : null
  if (!problem) return null
  return (
    <Alert tone="warning" title="Backups need attention" className="mb-4">
      {problem}{' '}
      <Link className="text-accent underline" to="/admin/backups">
        Open Backups
      </Link>
      .
    </Alert>
  )
}

/**
 * The one-click update at the top of the page. Nothing when no updater is set up (the version line links the
 * release, as before) or no newer release exists; the button when the updater can install it; otherwise why not.
 */
function UpdateNotice({ u, onUpdate }: { u: UpdateStatusJson | undefined; onUpdate: (to: string) => void }) {
  const update = u?.update
  const updater = u?.updater
  if (!update?.available || !updater?.configured) return null
  const notes = (
    <ExternalLink href={update.url} className="text-accent underline">
      Release notes
    </ExternalLink>
  )
  if (updater.can_update) {
    return (
      <Alert tone="info" title={`Spoor ${update.latest} is available`} className="mb-4">
        <p>This instance can update itself. A full backup is made first. {notes}.</p>
        <div className="mt-2">
          <Button variant="primary" size="sm" onClick={() => onUpdate(update.latest)}>
            Update to {update.latest}
          </Button>
        </div>
      </Alert>
    )
  }
  // an open run has its own dialog; no reason = the updater was not asked (yet)
  if (!updater.reason || updater.reason === 'update_running') return null
  return (
    <Alert
      tone="warning"
      title={`Spoor ${update.latest} is available, but it cannot be installed from here`}
      className="mb-4"
    >
      <p>{updateReasonText(updater.reason)}</p>
      <p className="mt-1">
        {notes}. One-click update is described in the <UpdateGuideLink />.
      </p>
    </Alert>
  )
}

/** The last one-click update, as update-state.json has it: it is still there after the restart. */
function LastUpdate({ run }: { run: UpdateRunJson }) {
  const versions = `${run.from} → ${run.to}`
  if (run.state === 'running') return <>{versions}, running</>
  const when = dateTime(run.finished_at ?? run.started_at)
  if (run.state === 'succeeded') {
    return (
      <>
        {versions} on {when}, by {run.by}
        {run.warnings.map((w) => (
          <span key={w} className="block text-muted">
            {updateWarningText(w)}
          </span>
        ))}
      </>
    )
  }
  return (
    <>
      <Badge tone="danger">failed</Badge> {versions} on {when}, by {run.by}
      <span className="block">{run.error ?? 'No details were recorded.'}</span>
      {run.backup_id && (
        <span className="block text-muted">
          Backup made before it: <span className="font-mono break-all">{run.backup_id}</span>
        </span>
      )}
      {run.warnings.map((w) => (
        <span key={w} className="block text-warning">
          {updateWarningText(w)}
        </span>
      ))}
    </>
  )
}

export function StatusPage() {
  const q = useInstanceStatus()
  const upd = useUpdateStatus()
  const qc = useQueryClient()
  const [target, setTarget] = useState<UpdateTarget | null>(null)
  const [active, setActive] = useState<UpdateRunJson | null>(null)

  // a run that is open when the page loads (a reload in the middle of an update, or another admin's run):
  // the progress dialog again, once per run. Under the update's maintenance gate only the run route answers.
  const shown = useRef<string | null>(null)
  const gated = isApiError(upd.error, 'maintenance')
  const onLoad = useOpenUpdateRun(gated && !active)
  const last = (gated ? onLoad.data?.run : undefined) ?? upd.data?.run ?? null
  useEffect(() => {
    if (last?.state !== 'running' || shown.current === last.id) return
    shown.current = last.id
    setTarget(null)
    setActive(last)
  }, [last])

  const from = q.data?.instance.version
  const url = upd.data?.update?.url
  return (
    <section>
      <PageHeader
        title="Status"
        description="What this deployment runs and holds. Refreshes every 15 seconds."
        actions={
          <>
            <ButtonLink to="/admin/usage">Usage over time</ButtonLink>
            <Button onClick={() => q.refetch()} loading={q.isFetching && !q.isPending}>
              Refresh
            </Button>
          </>
        }
      />
      {from && url && !active && (
        <UpdateNotice u={upd.data} onUpdate={(to) => setTarget({ from, to, url })} />
      )}
      <BackupsWarning />
      {q.isPending ? (
        <SkeletonRows rows={6} />
      ) : q.isError ? (
        <ErrorState error={q.error} onRetry={() => q.refetch()} />
      ) : (
        <StatusView s={q.data} lastRun={last} />
      )}
      <UpdateConfirmDialog
        target={target}
        onClose={() => setTarget(null)}
        onStarted={(run) => {
          shown.current = run.id
          setTarget(null)
          setActive(run)
        }}
      />
      {active && (
        <UpdateProgressDialog
          run={active}
          onClose={() => {
            setActive(null)
            // the run ended: the notice, the last update and the new pre-update backup
            void qc.invalidateQueries({ queryKey: qk.adminUpdate() })
            void qc.invalidateQueries({ queryKey: qk.adminStatus() })
            void qc.invalidateQueries({ queryKey: qk.backups() })
          }}
        />
      )}
    </section>
  )
}

function StatusView({ s, lastRun }: { s: InstanceStatusJson; lastRun: UpdateRunJson | null }) {
  const { instance: i, embedding: e, records: r, database: d, runtime: rt } = s
  const pending = r.chunks_pending
  const reembedding = e.projects_by_model.reduce((a, m) => a + m.reembedding, 0)
  // only the pull bars poll, every 2 s while a pull is open; the page itself stays at 15 s
  const openPulls = useOpenPulls(e.pull_active === true).data?.items
  return (
    <div className="space-y-6">
      {!i.jobs_enabled && (
        <Alert tone="warning">
          The scheduler is disabled on this instance (SPOOR_JOBS=off): pending embeddings and cleanup do not
          run.
        </Alert>
      )}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Installation">
          <Facts>
            <Fact label="Version" mono>
              <ExternalLink href={versionUrl(i.version)}>{i.version}</ExternalLink>
              {s.update && (
                <span className="font-sans">
                  {' · '}
                  {s.update.available ? (
                    <ExternalLink href={s.update.url} className="font-medium text-accent">
                      Update available: {s.update.latest}
                    </ExternalLink>
                  ) : (
                    <>latest {s.update.latest}</>
                  )}
                </span>
              )}
            </Fact>
            {lastRun && (
              <Fact label="Last update">
                <LastUpdate run={lastRun} />
              </Fact>
            )}
            <Fact label="Public URL" mono>
              {i.public_url}
            </Fact>
            <Fact label="Started">
              {dateTime(i.started_at)} (up {uptime(i.uptime_s)})
            </Fact>
            <Fact label="Node.js" mono>
              {i.node}
            </Fact>
            <Fact label="Platform" mono>
              {i.platform}
            </Fact>
            <Fact label="Host" mono>
              {i.hostname}
            </Fact>
            <Fact label="Jobs">{i.jobs_enabled ? 'on' : 'off'}</Fact>
          </Facts>
        </Card>
        <EmbeddingCard e={e} pending={pending} reembedding={reembedding} />
        {(e.ollama ?? []).map((o) => (
          <OllamaCard key={o.provider} o={o} openPulls={openPulls} />
        ))}
        <Card title="Records">
          <Facts>
            <Fact label="Projects">{num(r.projects)}</Fact>
            <Fact label="Users">{`${num(r.users_active)} active of ${num(r.users)}`}</Fact>
            <Fact label="Memberships">{num(r.memberships)}</Fact>
            <Fact label="API tokens (valid)">{num(r.tokens_active)}</Fact>
            <Fact label="Web sessions">{num(r.web_sessions)}</Fact>
            <Fact label="Items">{num(r.items_total)}</Fact>
            <Fact label="Revisions">{num(r.revisions)}</Fact>
            <Fact label="Links">{num(r.edges)}</Fact>
            <Fact label="Chunks">{num(r.chunks)}</Fact>
            <Fact label="Audit rows">{num(r.audit_rows)}</Fact>
            <Fact label="Request log rows">{num(r.request_log_rows)}</Fact>
            <Fact label="Job runs">{num(r.job_runs)}</Fact>
          </Facts>
        </Card>
        <Card title="Database">
          <Facts>
            <Fact label="PostgreSQL" mono>
              {d.version ?? '—'}
            </Fact>
            <Fact label="Database" mono>
              {d.name ?? '—'}
            </Fact>
            <Fact label="Size">{bytes(d.size_bytes)}</Fact>
            <Fact label="Connections">{num(d.connections)}</Fact>
            <Fact label="App pool">
              {`${num(d.pool.total)} open, ${num(d.pool.idle)} idle, ${num(d.pool.waiting)} waiting (max ${d.pool.max})`}
            </Fact>
            <Fact label="Extensions" mono>
              {d.extensions.map((x) => `${x.name} ${x.version}`).join(', ') || '—'}
            </Fact>
          </Facts>
        </Card>
        <Card title="Runtime">
          <Facts>
            <Fact label="Memory (RSS)">{bytes(rt.rss_bytes)}</Fact>
            <Fact label="Heap">{`${bytes(rt.heap_used_bytes)} of ${bytes(rt.heap_total_bytes)}`}</Fact>
            <Fact label="External">{bytes(rt.external_bytes)}</Fact>
            <Fact label="Load average">{rt.load_avg.map((l) => l.toFixed(2)).join(' / ')}</Fact>
            <Fact label="CPUs">{rt.cpus}</Fact>
            <Fact label="System memory">
              {`${bytes(rt.system_free_bytes)} free of ${bytes(rt.system_memory_bytes)}`}
            </Fact>
            <Fact label="MCP sessions (2025 clients)">{num(rt.mcp_sessions)}</Fact>
          </Facts>
        </Card>
        <Card title="Items">
          <ItemsTable items={r.items} />
        </Card>
      </div>

      <Table caption="Chunks per embedding model" hideCaption={false}>
        <THead>
          <tr>
            <Th>Model tag</Th>
            <Th className="text-right">Dims</Th>
            <Th className="text-right">Chunks</Th>
            <Th className="text-right">Pending</Th>
            <Th className="text-right">Parked</Th>
            <Th className="text-right">Projects</Th>
          </tr>
        </THead>
        <TBody>
          {e.chunks.length === 0 ? (
            <Tr>
              <Td colSpan={6} className="text-muted">
                No chunks yet.
              </Td>
            </Tr>
          ) : (
            e.chunks.map((c) => (
              <Tr key={c.model}>
                <Td className="font-mono break-all">{c.model}</Td>
                <Td className="text-right tabular-nums">{c.dims}</Td>
                <Td className="text-right tabular-nums">{num(c.chunks)}</Td>
                <Td className="text-right tabular-nums">{num(c.pending)}</Td>
                <Td className="text-right tabular-nums">{num(c.parked)}</Td>
                <Td className="text-right tabular-nums">
                  {num(e.projects_by_model.find((m) => m.model === c.model)?.projects ?? 0)}
                </Td>
              </Tr>
            ))
          )}
        </TBody>
      </Table>

      <Table caption="Table sizes" hideCaption={false}>
        <THead>
          <tr>
            <Th>Table</Th>
            <Th className="text-right">Rows (estimate)</Th>
            <Th className="text-right">Size (incl. indexes)</Th>
          </tr>
        </THead>
        <TBody>
          {d.tables.map((t) => (
            <Tr key={t.name}>
              <Td className="font-mono">{t.name}</Td>
              <Td className="text-right tabular-nums">{num(t.rows_estimate)}</Td>
              <Td className="text-right tabular-nums">{bytes(t.bytes)}</Td>
            </Tr>
          ))}
        </TBody>
      </Table>
    </div>
  )
}

type EmbeddingBlock = InstanceStatusJson['embedding']

const DOT: Record<'ok' | 'warn' | 'bad', string> = {
  ok: 'bg-success',
  warn: 'bg-warning',
  bad: 'bg-danger',
}

/**
 * A coloured dot with its meaning as text, so colour is never the only signal. `spoken: false` when a badge
 * next to it already says the same.
 */
function StateDot({
  tone,
  label,
  spoken = true,
}: {
  tone: keyof typeof DOT
  label: string
  spoken?: boolean
}) {
  return (
    <span className="inline-flex items-center" title={label}>
      <span className={cx('inline-block size-2 rounded-full', DOT[tone])} aria-hidden="true" />
      {spoken && <span className="sr-only">{label}</span>}
    </span>
  )
}

const inBackoff = (m: StatusEmbeddingModelJson, now = Date.now()) =>
  m.health?.backoff_until != null && new Date(m.health.backoff_until).getTime() > now

function modelTone(m: StatusEmbeddingModelJson): keyof typeof DOT {
  if (m.state === 'ok') return (m.health?.consecutive_failures ?? 0) > 0 || inBackoff(m) ? 'warn' : 'ok'
  return m.state === 'pulling' ? 'warn' : 'bad'
}

const STATE_LABEL: Record<ModelState, string> = {
  ok: 'ok',
  pulling: 'pulling',
  secret_unavailable: 'key unavailable',
  provider_disabled: 'provider disabled',
  model_changed: 'model changed',
  error: 'error',
}

/** The warning lines of section 11.2; none when all is well. */
export function embeddingWarnings(e: EmbeddingBlock): string[] {
  const out: string[] = []
  const models = e.models ?? []
  if (e.default_unusable) out.push('The instance default model cannot embed right now.')
  const stray = e.projects_on_disabled_model ?? []
  if (stray.length > 0) {
    out.push(
      `${plural(stray.length, 'project')} name${stray.length === 1 ? 's' : ''} a model this instance does not enable: ${stray
        .slice(0, 5)
        .map((p) => p.name)
        .join(', ')}${stray.length > 5 ? ', …' : ''}.`,
    )
  }
  const backoff = models.filter((m) => inBackoff(m))
  if (backoff.length > 0) out.push(`In backoff: ${backoff.map((m) => m.label).join(', ')}.`)
  const changed = models.filter((m) => m.state === 'model_changed')
  if (changed.length > 0) {
    out.push(`Changed on the Ollama server, embedding stopped: ${changed.map((m) => m.label).join(', ')}.`)
  }
  const conflict = e.providers.filter((p) => p.state === 'env_conflict')
  if (conflict.length > 0) {
    out.push(`Env settings conflict with a stored provider: ${conflict.map((p) => p.id).join(', ')}.`)
  }
  return out
}

function EmbeddingCard({
  e,
  pending,
  reembedding,
}: {
  e: EmbeddingBlock
  pending: number
  reembedding: number
}) {
  const models = e.models
  const def = models?.find((m) => m.tag === e.default.tag)
  const warnings = embeddingWarnings(e)
  return (
    <Card title="Embedding">
      <Facts>
        <Fact label="Default model">
          {def ? `${def.label} (${def.provider})` : e.default.name}
          {e.default_unusable && (
            <Badge tone="danger" className="ml-1.5">
              cannot embed
            </Badge>
          )}
        </Fact>
        <Fact label="Model" mono>
          {e.default.model}
        </Fact>
        <Fact label="Variant">{e.default.variant || '—'}</Fact>
        <Fact label="Dimensions">{e.default.dims}</Fact>
        <Fact label="Max input tokens">{e.default.max_input_tokens}</Fact>
        <Fact label="Tag" mono>
          <span className="break-all">{e.default.tag}</span>
        </Fact>
        {e.default.name === 'local' && <Fact label="Worker threads">{e.local_threads}</Fact>}
        {!models && (
          <Fact label="Enabled providers">
            <span className="flex flex-wrap gap-1">
              {e.providers
                .filter((p) => p.enabled)
                .map((p) => (
                  <Badge key={p.id} tone={p.id === e.default.name ? 'accent' : 'neutral'}>
                    {p.id}
                  </Badge>
                ))}
            </span>
          </Fact>
        )}
        <Fact label="Pending">
          {pending > 0 ? <Badge tone="warning">{num(pending)} chunks</Badge> : 'none'}
        </Fact>
        {reembedding > 0 && (
          <Fact label="Re-embedding">
            {reembedding} project{reembedding === 1 ? '' : 's'}
          </Fact>
        )}
      </Facts>
      {warnings.length > 0 && (
        <Alert tone="warning" className="mt-3">
          <ul className="space-y-0.5">
            {warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </Alert>
      )}
      {models && models.length > 0 && (
        <ul className="mt-3 divide-y divide-border text-sm" aria-label="Enabled models">
          {models.map((m) => (
            <ModelRow key={m.tag} m={m} />
          ))}
        </ul>
      )}
      {models && (
        <p className="mt-3 text-sm">
          <Link className="text-accent underline" to="/admin/embedding">
            Manage embedding providers and models
          </Link>
        </p>
      )}
    </Card>
  )
}

/** One enabled model: state, label, pending / due / parked, the last error kind (message on hover), backoff. */
function ModelRow({ m }: { m: StatusEmbeddingModelJson }) {
  const h = m.health
  const tone = modelTone(m)
  const failing = h !== null && h.consecutive_failures > 0 && h.last_error_kind
  return (
    <li className="flex flex-wrap items-center gap-x-2 gap-y-0.5 py-1.5">
      <StateDot tone={tone} label={STATE_LABEL[m.state]} spoken={m.state === 'ok'} />
      <span className="font-medium" title={m.tag}>
        {m.label}
      </span>
      <span className="text-xs text-muted">{m.provider}</span>
      {m.state !== 'ok' && <Badge tone={tone === 'bad' ? 'danger' : 'warning'}>{STATE_LABEL[m.state]}</Badge>}
      <span className="ml-auto text-xs text-muted tabular-nums">
        {h ? `${num(h.pending)} pending · ${num(h.due)} due · ${num(h.parked)} parked` : 'no activity yet'}
      </span>
      {failing && (
        <span className="w-full text-xs text-danger" title={providerText(h.last_error)}>
          {h.last_error_kind}
          {h.last_error_at && ` at ${dateTime(h.last_error_at)}`}
          {inBackoff(m) && h.backoff_until && `, backing off until ${dateTime(h.backoff_until)}`}
        </span>
      )}
    </li>
  )
}

/** The newest progress of a pull: the 2 s poll's row when it has one, else the status answer's. */
function freshPull(p: PullJson, open: readonly PullJson[] | undefined): PullJson {
  return open?.find((x) => x.id === p.id) ?? p
}

function PullBar({ p }: { p: PullJson }) {
  const total = p.total ?? 0
  const done = Math.min(p.completed ?? 0, total)
  return (
    <div>
      <p className="flex flex-wrap justify-between gap-x-2 text-xs">
        <span className="font-mono">{providerText(p.model, 120)}</span>
        <span className="text-muted">
          {p.status === 'queued' ? 'queued' : providerText(p.status_text, 120) || p.status}
          {total > 0 && ` · ${bytes(done)} of ${bytes(total)}`}
        </span>
      </p>
      <progress
        className="mt-0.5 h-1.5 w-full accent-[var(--c-accent)]"
        max={total > 0 ? total : 1}
        value={total > 0 ? done : 0}
        aria-label={`Pulling ${providerText(p.model, 120)}`}
      />
    </div>
  )
}

/** One Ollama server (section 11.2): reachable, version, last check, models, loaded models and pulls. */
function OllamaCard({ o, openPulls }: { o: StatusOllamaJson; openPulls: readonly PullJson[] | undefined }) {
  const probe = useProbeEmbeddingProvider()
  const enabled = o.models.filter((m) => m.enabled)
  const extra = o.models.filter((m) => !m.enabled)
  const pulls = o.pulls.map((p) => freshPull(p, openPulls))
  return (
    <Card title={`Ollama: ${o.provider}`}>
      <Facts>
        <Fact label="Reachable">
          {o.reachable === null ? (
            'not checked yet'
          ) : o.reachable ? (
            <Badge tone="success">yes</Badge>
          ) : (
            <>
              <Badge tone="danger">no</Badge>
              {o.error && <span className="ml-1.5 text-danger">{providerText(o.error)}</span>}
            </>
          )}
        </Fact>
        <Fact label="Version" mono>
          {o.version ? providerText(o.version, 40) : '—'}
        </Fact>
        <Fact label="Checked at">{o.checked_at ? dateTime(o.checked_at) : '—'}</Fact>
        <Fact label="Models">
          {o.models.length === 0 ? (
            '—'
          ) : (
            <span className="flex flex-wrap gap-1">
              {enabled.map((m) => (
                <Badge key={m.name} tone={m.present ? 'success' : 'warning'}>
                  {providerText(m.name, 120)} {m.present ? 'present' : 'missing'}
                </Badge>
              ))}
              {extra.map((m) => (
                <span key={m.name} className="text-xs text-muted">
                  {providerText(m.name, 120)}
                </span>
              ))}
            </span>
          )}
        </Fact>
        <Fact label="Loaded">
          {o.loaded.length === 0
            ? 'none'
            : o.loaded.map((l) => (
                <span key={l.name} className="block">
                  <span className="font-mono">{providerText(l.name, 120)}</span>, {bytes(l.size_vram)} VRAM
                  {l.expires_at && `, unloads ${dateTime(l.expires_at)}`}
                </span>
              ))}
        </Fact>
      </Facts>
      {pulls.length > 0 && (
        <div className="mt-3 space-y-2">
          {pulls.map((p) => (
            <PullBar key={p.id} p={p} />
          ))}
        </div>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={() => probe.mutate(o.provider)} loading={probe.isPending}>
          Check now
        </Button>
        {probe.error && <span className="text-sm text-danger">{probe.error.message}</span>}
      </div>
    </Card>
  )
}
