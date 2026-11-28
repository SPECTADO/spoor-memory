/**
 * The state of the one update run, `/state/update-state.json`: written atomically before every step, by one
 * writer at a time (the long-lived updater up to `launching`, then the worker). It survives the restart of
 * every container involved, so it is how the outcome reaches the UI.
 *
 * Two versions share this file in every update: the long-lived updater runs the OLD image, the worker the NEW
 * one. The reader that meets a newer file is therefore always code that is already deployed, so reading is
 * tolerant and these rules hold for every later release (`format` stays 1 as long as they do):
 * - a field may be added, never removed, renamed or retyped; a new field is optional (the old updater writes
 *   the first state without it). Fields this version does not know are kept as they are on the next write.
 * - a phase may be added only as an open one. The four outcomes (`succeeded`, `rolled_back`, `failed`, `stuck`)
 *   and the three phases before the swap are fixed: any other word reads as "the swap is under way".
 *
 * Writing is closed: the fields below are validated, and of the unknown ones only short scalars written by the
 * other version survive. None of them can hold the app's environment, a create body or an Engine error.
 * `error_code` is one of our fixed codes, `message` our own text.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'

export const PROTOCOL = 1
/** The rules of the file as described above; a reader accepts any number. */
export const STATE_FORMAT = 1
export const STATE_FILE = 'update-state.json'

export const PHASES = [
  'pulling',
  'pulled',
  'launching',
  'stopping',
  'starting',
  'waiting',
  'succeeded',
  'rolled_back',
  'failed',
  'stuck',
] as const
export type Phase = (typeof PHASES)[number]

/** A phase as read: one of ours, or a word a newer worker wrote. */
export type AnyPhase = Phase | (string & {})

/** How a run ended. Every other phase, a newer version's too, is a run that is still going. */
export const OUTCOMES: readonly string[] = ['succeeded', 'rolled_back', 'failed', 'stuck']
/** Phases in which the service's container is untouched. */
export const BEFORE_SWAP: readonly string[] = ['pulling', 'pulled', 'launching']
export const isOpen = (phase: string): boolean => !OUTCOMES.includes(phase)
/** The worker has (or may have) started on the container: anything open that is not before the swap. */
export const inSwap = (phase: string): boolean => isOpen(phase) && !BEFORE_SWAP.includes(phase)

const iso = z.string().max(40)
const id = z.string().max(128)

const fields = {
  format: z.number().int().optional(),
  update_id: z.uuid(),
  from: z.string().max(64),
  to: z.string().max(32),
  phase: z
    .string()
    .max(64)
    .regex(/^[a-z0-9_]+$/),
  error_code: z.string().max(64).optional(),
  message: z.string().max(300).optional(),
  warnings: z.array(z.string().max(64)).max(8).optional(),
  started_at: iso,
  deadline_at: iso.optional(),
  finished_at: iso.optional(),
  // ---- not served by /v1/status: what the worker needs to finish or undo the swap ----
  project: z.string().max(128),
  service: z.string().max(128),
  /** the service's container before the update, its name, and the `repo:latest` it runs */
  container_id: id,
  container_name: z.string().max(256),
  image_ref: z.string().max(256),
  old_image_id: id,
  new_image_id: id.optional(),
  new_container_id: id.optional(),
  wait_started_at: iso.optional(),
  /** resume workers started so far (at most two, then `stuck`) */
  resumes: z.number().int().min(0).max(10),
}
/** What this version writes. */
export const runStateSchema = z.object(fields).strict()
/** What it reads: the same fields, and whatever else a newer version put there. */
const readSchema = z.looseObject(fields)
export type RunState = Omit<z.infer<typeof runStateSchema>, 'phase'> & { phase: AnyPhase }

const KNOWN = new Set(Object.keys(fields))
const MAX_EXTRAS = 16
/** An unknown field is carried over only as a short scalar or a short list of short strings. */
const carried = (v: unknown): boolean =>
  v === null ||
  typeof v === 'number' ||
  typeof v === 'boolean' ||
  (typeof v === 'string' && v.length <= 300) ||
  (Array.isArray(v) && v.length <= 16 && v.every((x) => typeof x === 'string' && x.length <= 64))

/** The least that identifies a run: enough for `/v1/status` when the rest of a newer file cannot be read. */
const envelopeSchema = z.looseObject({
  update_id: z.uuid(),
  from: z.string().max(64),
  to: z.string().max(32),
  phase: z
    .string()
    .max(64)
    .regex(/^[a-z0-9_]+$/),
  started_at: iso,
})

/** `run` of `GET /v1/status`. */
export interface PublicRun {
  update_id: string
  from: string
  to: string
  phase: AnyPhase
  error_code?: string
  message?: string
  warnings?: string[]
  started_at: string
  deadline_at?: string
  finished_at?: string
}

const PUBLIC_KEYS = [
  'update_id',
  'from',
  'to',
  'phase',
  'error_code',
  'message',
  'warnings',
  'started_at',
  'deadline_at',
  'finished_at',
] as const

export function publicRun(s: RunState | null): PublicRun | null {
  if (!s) return null
  const out: Record<string, unknown> = {}
  for (const k of PUBLIC_KEYS) if (s[k] !== undefined) out[k] = s[k]
  return out as unknown as PublicRun
}

/** `none`: no file. `unreadable`: a file is there, but not one this version can work with. */
export type Peek =
  | { kind: 'none' }
  | { kind: 'ok'; state: RunState }
  | { kind: 'unreadable'; run: PublicRun | null }

export class StateStore {
  readonly path: string
  constructor(private readonly dir: string) {
    this.path = join(dir, STATE_FILE)
  }

  /**
   * The file as it is. A file that is present but does not parse is not "no run": a newer worker may be in the
   * middle of the swap, so the caller stays busy and reports what little can be read (`run`).
   */
  peek(): Peek {
    let text: string
    try {
      text = readFileSync(this.path, 'utf8')
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code === 'ENOENT'
        ? { kind: 'none' }
        : { kind: 'unreadable', run: null }
    }
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      return { kind: 'unreadable', run: null }
    }
    const parsed = readSchema.safeParse(json)
    if (parsed.success) return { kind: 'ok', state: parsed.data as RunState }
    const env = envelopeSchema.safeParse(json)
    if (!env.success) return { kind: 'unreadable', run: null }
    const { update_id, from, to, phase, started_at } = env.data
    return { kind: 'unreadable', run: { update_id, from, to, phase, started_at } }
  }

  /** The last run, or null when there is none or the file is unreadable (a broken file is never acted on). */
  read(): RunState | null {
    const p = this.peek()
    return p.kind === 'ok' ? p.state : null
  }

  /** Validate, write to a temporary file, flush, rename: a reader sees the old state or the new one. */
  write(state: RunState): RunState {
    const known: Record<string, unknown> = {}
    const extras: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(state)) {
      if (KNOWN.has(k)) known[k] = v
      else if (Object.keys(extras).length < MAX_EXTRAS && /^[a-z0-9_]{1,64}$/.test(k) && carried(v))
        extras[k] = v
    }
    const checked = runStateSchema.parse({ ...known, format: known.format ?? STATE_FORMAT })
    mkdirSync(this.dir, { recursive: true })
    const tmp = `${this.path}.tmp`
    writeFileSync(tmp, `${JSON.stringify({ ...extras, ...checked }, null, 2)}\n`, {
      mode: 0o600,
      flush: true,
    })
    renameSync(tmp, this.path)
    return { ...extras, ...checked } as RunState
  }

  /** Read, change, write. Returns null when there is no run. */
  update(change: (s: RunState) => RunState): RunState | null {
    const s = this.read()
    return s ? this.write(change(s)) : null
  }
}
