/**
 * One-click update on `/admin/status` (0.9; api.md §10.4, operations.md section 7), in two dialogs:
 *
 *   UpdateConfirmDialog    what is about to happen, then `POST /status/update/start`
 *   UpdateProgressDialog   the run: Downloading, Backing up, Restarting, Checking, then the outcome. It cannot
 *                          be dismissed while the update runs, and the page opens it again for a run that is
 *                          still open when it loads.
 *
 * The server is replaced during the run: `GET /status/update/run` is polled every 2 s and `/healthz` once the
 * server may be going down. A poll without an answer is not an error, it reads as "Restarting"
 * (updateProgress.ts has the whole state machine). The run that was last read stays on screen, so the name of
 * the pre-update backup is still there when nothing answers any more.
 */
import { Check } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { ApiError, isApiError } from '../../api/client'
import { useHealth, useStartUpdate, useUpdateRun } from '../../api/hooks'
import type { UpdateRunJson } from '../../api/types'
import { useNow } from '../../lib/useNow'
import { versionUrl } from '../../lib/version'
import { Alert, Button, cx, Dialog, ExternalLink, Spinner } from '../../ui'
import {
  DEFAULT_LIMITS,
  type ProgressLimits,
  type ProgressView,
  progressView,
  type RunPoll,
  UPDATE_GUIDE_URL,
  UPDATE_STEPS,
  updateReasonText,
  updateWarningText,
  wantsHealth,
} from './updateProgress'

/** "operations guide, section 7", linked; the one place every text that needs a shell points to. */
export function UpdateGuideLink({ children = 'operations guide, section 7' }: { children?: ReactNode }) {
  return (
    <ExternalLink href={UPDATE_GUIDE_URL} className="text-accent underline">
      {children}
    </ExternalLink>
  )
}

// ---- confirm ---------------------------------------------------------------------------------------------

export interface UpdateTarget {
  /** The version this instance runs. */
  from: string
  to: string
  /** Release notes of `to`. */
  url: string
}

export interface UpdateConfirmDialogProps {
  /** The update to confirm; null = closed. */
  target: UpdateTarget | null
  onClose: () => void
  /** The update was accepted (202): the caller opens the progress dialog with this run. */
  onStarted: (run: UpdateRunJson) => void
}

export function UpdateConfirmDialog({ target, onClose, onStarted }: UpdateConfirmDialogProps) {
  return (
    <Dialog
      open={target !== null}
      onClose={onClose}
      title={target ? `Update Spoor to ${target.to}` : 'Update Spoor'}
      size="md"
    >
      {target && <ConfirmBody target={target} onClose={onClose} onStarted={onStarted} />}
    </Dialog>
  )
}

function ConfirmBody({ target, onClose, onStarted }: UpdateConfirmDialogProps & { target: UpdateTarget }) {
  const start = useStartUpdate()
  const err = start.error
  const reason = isApiError(err, 'updater_refused') ? err.details?.reason : undefined
  return (
    <div className="space-y-4 text-sm">
      <p>
        This instance runs <span className="font-mono">{target.from}</span>. It will be replaced by{' '}
        <span className="font-mono">{target.to}</span> (
        <ExternalLink href={target.url} className="text-accent underline">
          release notes
        </ExternalLink>
        ).
      </p>
      <ul className="list-disc space-y-1 pl-5">
        <li>A full backup is made first. If it fails, the update is cancelled and nothing changes.</li>
        <li>
          Spoor is unavailable for a few minutes. Agents and other MCP clients are disconnected until it is
          back.
        </li>
        <li>
          If the new version does not start, the previous one is started again. Database migrations are not
          undone automatically.
        </li>
      </ul>
      {err && (
        <Alert tone="danger" title={typeof reason === 'string' ? updateReasonText(reason) : err.message}>
          {isApiError(err) && err.hint && <p>{err.hint}</p>}
        </Alert>
      )}
      <div className="flex justify-end gap-2">
        <Button onClick={onClose} autoFocus>
          Cancel
        </Button>
        <Button
          variant="primary"
          loading={start.isPending}
          onClick={() => start.mutate(target.to, { onSuccess: (r) => onStarted(r.run) })}
        >
          Update now
        </Button>
      </div>
    </div>
  )
}

// ---- progress --------------------------------------------------------------------------------------------

export interface UpdateProgressDialogProps {
  /** The open run: the answer of the start, or the run the page found open when it loaded. */
  run: UpdateRunJson
  /** After a failure only; while the update runs the dialog cannot be closed. */
  onClose: () => void
  /** After success; default: a full page load, which also fetches the new web build. */
  onReload?: () => void
  /** Poll interval of the run and of `/healthz` in ms (tests); default 2000. */
  pollMs?: number
  /** When to stop waiting for an answer (tests). */
  limits?: ProgressLimits
}

function pollOf(q: { error: unknown; data: unknown }): RunPoll {
  const e = q.error
  if (e) {
    if (!(e instanceof ApiError)) return 'unreachable'
    if (e.status === 401 || e.status === 403) return 'session_ended'
    return e.code === 'schema_newer' ? 'schema_newer' : 'unreachable'
  }
  return q.data === undefined ? 'pending' : 'ok'
}

/** The run as last read, kept across the restart, and what the dialog shows for it now. */
function useProgress(initial: UpdateRunJson, pollMs: number, limits: ProgressLimits) {
  const [run, setRun] = useState(initial)
  const [lastAnswerAt, setLastAnswerAt] = useState(() => Date.now())
  // a failed run is final; a succeeded one is still asked, because a rollback can come after the new start
  const runQ = useUpdateRun(run.state !== 'failed', pollMs)
  const poll = pollOf(runQ)
  const asksHealth = wantsHealth(run, poll)
  const healthQ = useHealth(asksHealth, pollMs)
  const health = asksHealth ? (healthQ.data ?? null) : null
  const now = useNow(Math.min(pollMs, 5_000))

  const polled = runQ.data
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per answer of the poll
  useEffect(() => {
    if (!polled) return
    setLastAnswerAt(Date.now())
    const next = polled.run
    // our run, or one started after it (another admin's); never an older one from a restored state file
    if (next && (next.id === run.id || next.started_at > run.started_at)) setRun(next)
  }, [runQ.dataUpdatedAt])

  const alive = healthQ.data?.status === 'ok' || healthQ.data?.status === 'starting'
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per answer of the poll
  useEffect(() => {
    if (alive) setLastAnswerAt(Date.now())
  }, [healthQ.dataUpdatedAt])

  const view = progressView({ run, poll, health, lastAnswerAt, now: Math.max(now, lastAnswerAt) }, limits)
  return { run, view }
}

const TITLES: Record<ProgressView['kind'], (run: UpdateRunJson) => string> = {
  running: (r) => `Updating Spoor to ${r.to}`,
  succeeded: (r) => `Updated to ${r.to}`,
  failed: (r) => `Update to ${r.to}`,
  schema_newer: (r) => `Update to ${r.to}`,
  no_answer: (r) => `Update to ${r.to}`,
  session_ended: (r) => `Updating Spoor to ${r.to}`,
}

export function UpdateProgressDialog({
  run: initial,
  onClose,
  onReload,
  pollMs = 2_000,
  limits = DEFAULT_LIMITS,
}: UpdateProgressDialogProps) {
  const { run, view } = useProgress(initial, pollMs, limits)
  const closable = view.kind === 'failed' || view.kind === 'session_ended'
  const reload = onReload ?? (() => window.location.reload())
  return (
    <Dialog
      open
      onClose={onClose}
      title={TITLES[view.kind](run)}
      description={`From ${run.from}, started by ${run.by}.`}
      size="md"
      dismissible={closable}
    >
      <ProgressBody run={run} view={view} onClose={onClose} onReload={reload} />
    </Dialog>
  )
}

/** "The backup made before the update: <id>", or nothing when none was written (or reported) yet. */
function BackupLine({ run }: { run: UpdateRunJson }) {
  if (!run.backup_id) return null
  return (
    <p className="mt-1">
      The backup made before the update: <code className="font-mono break-all">{run.backup_id}</code>
    </p>
  )
}

/** The updater's warnings of a finished run, after a success and after a failure alike. */
function Warnings({ run, title }: { run: UpdateRunJson; title: string }) {
  if (run.warnings.length === 0) return null
  return (
    <Alert tone="warning" title={title}>
      <ul className="list-disc space-y-1 pl-5">
        {run.warnings.map((w) => (
          <li key={w}>{updateWarningText(w)}</li>
        ))}
      </ul>
      <p className="mt-1">
        The commands are in the <UpdateGuideLink />.
      </p>
    </Alert>
  )
}

function Steps({ current }: { current: string }) {
  const at = UPDATE_STEPS.findIndex((s) => s.id === current)
  return (
    <ol className="space-y-2">
      {UPDATE_STEPS.map((s, n) => {
        const state = n < at ? 'done' : n === at ? 'current' : 'pending'
        return (
          <li
            key={s.id}
            data-state={state}
            aria-current={state === 'current' ? 'step' : undefined}
            className={cx(
              'flex items-center gap-2 text-sm',
              state === 'current' && 'font-medium',
              state === 'pending' && 'text-muted',
            )}
          >
            <span className="flex size-4 items-center justify-center" aria-hidden="true">
              {state === 'done' ? (
                <Check className="size-4 text-success" />
              ) : state === 'current' ? (
                <Spinner label="" className="size-4" />
              ) : (
                <span className="size-1.5 rounded-full bg-border" />
              )}
            </span>
            {s.label}
            {state === 'done' && <span className="sr-only"> (done)</span>}
          </li>
        )
      })}
    </ol>
  )
}

function ProgressBody({
  run,
  view,
  onClose,
  onReload,
}: {
  run: UpdateRunJson
  view: ProgressView
  onClose: () => void
  onReload: () => void
}) {
  if (view.kind === 'succeeded') {
    return (
      <div className="space-y-4">
        <Alert tone="success" title={`Now running ${run.to}`}>
          <p>
            Reload the page to get the web interface of this version (
            <ExternalLink href={versionUrl(run.to)} className="text-accent underline">
              release notes
            </ExternalLink>
            ).
          </p>
          <BackupLine run={run} />
        </Alert>
        <Warnings run={run} title="The update finished, with a note" />
        <div className="flex justify-end">
          <Button variant="primary" onClick={onReload} autoFocus>
            Reload
          </Button>
        </div>
      </div>
    )
  }

  if (view.kind === 'failed') {
    return (
      <div className="space-y-4">
        <Alert tone="danger" title="The update failed">
          <p>
            {run.state === 'failed'
              ? (run.error ?? 'No details were recorded.')
              : `Spoor answers as the previous version again: ${run.to} started, then was rolled back.`}
          </p>
          <BackupLine run={run} />
          <p className="mt-1">
            More in the <UpdateGuideLink />.
          </p>
        </Alert>
        <Warnings run={run} title="Before the next start on the host" />
        <div className="flex justify-end">
          <Button onClick={onClose} autoFocus>
            Close
          </Button>
        </div>
      </div>
    )
  }

  if (view.kind === 'schema_newer') {
    return (
      <Alert tone="danger" title="The update failed after the database was migrated">
        <p>
          The previous version ({run.from}) was started again, but the database already has the schema of{' '}
          {run.to}, so Spoor does not serve requests. There are two ways out, both in the <UpdateGuideLink />:
        </p>
        <ol className="mt-1 list-decimal space-y-1 pl-5">
          <li>Start the new image again; it matches the database.</li>
          <li>
            Restore offline: stop the app, copy <code className="font-mono">database.dump</code> from the
            backup{' '}
            {run.backup_id ? (
              <code className="font-mono break-all">{run.backup_id}</code>
            ) : (
              'made before the update'
            )}{' '}
            and load it with <code className="font-mono">pg_restore</code> into an emptied database.
          </li>
        </ol>
        <p className="mt-1">The restore on the Backups page is not available in this state.</p>
      </Alert>
    )
  }

  if (view.kind === 'no_answer') {
    return (
      <div className="space-y-3">
        <Alert tone="danger" title="Spoor has not come back">
          <p>
            Neither the new version nor the previous one answered in time, so this page cannot tell how the
            update ended. Look at the logs on the host:
          </p>
          <pre className="mt-1 overflow-x-auto font-mono">docker compose logs app updater</pre>
          <BackupLine run={run} />
          <p className="mt-1">
            The <UpdateGuideLink /> has the commands for an update that stopped halfway.
          </p>
        </Alert>
        <p className="text-sm text-muted">This page keeps asking and shows the outcome if Spoor answers.</p>
      </div>
    )
  }

  if (view.kind === 'session_ended') {
    return (
      <div className="space-y-4">
        <Alert tone="warning" title="Your session ended">
          <p>Log in again to see how the update went: the Status page shows the last update.</p>
          <BackupLine run={run} />
        </Alert>
        <div className="flex justify-end">
          <Button onClick={onClose} autoFocus>
            Close
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-4" aria-live="polite">
      <Steps current={view.step} />
      {view.unreachable && (
        <p className="text-sm text-muted">
          Spoor is not answering at the moment. That is expected while it restarts.
        </p>
      )}
      <p className="text-sm text-muted">Do not close this page. The update takes a few minutes.</p>
    </div>
  )
}
