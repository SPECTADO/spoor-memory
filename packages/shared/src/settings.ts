/**
 * Project settings (docs/design/data-model.md section 2.1). `projects.settings` stores only the keys an admin
 * set; missing keys take the defaults below on read, so a changed default reaches every project that never
 * overrode it. Unknown keys are rejected on write.
 */
import { z } from 'zod'
import { dimsOfEmbeddingTag, embeddingTagSchema, providerOfTag } from './embedding-catalog.js'
import { skillNameSchema } from './frontmatter.js'
import { compareStrings } from './sort.js'

/** At most this many optional shared skills switched on per project. */
export const SKILLS_OPTIONAL_MAX = 200

/** `write_guard.secrets` (auth-and-security.md section 19). */
export const SECRET_GUARD_MODES = ['off', 'warn', 'block'] as const
export type SecretGuardMode = (typeof SECRET_GUARD_MODES)[number]

/** One schema per field, shared by the full schema (with defaults) and the patch schema (all optional). */
const fields = {
  cleanup: {
    stale_days: z.number().int().min(1).max(3650),
    archive_days: z.number().int().min(1).max(3650),
    observation_days: z.number().int().min(1).max(365),
  },
  digest: {
    default_budget: z.number().int().min(200).max(8000),
    decision_window_days: z.number().int().min(1).max(365),
  },
  dedupe: {
    /** The ranges span every supported model's cosine scale; the defaults are per model (`dedupeDefaults`). */
    threshold: z.number().min(0.6).max(0.99),
    /** Minimum cosine of a related-item suggestion; read through `relatedMinCos` (kept below `threshold`). */
    related_min_cos: z.number().min(0.4).max(0.9),
    /**
     * MCP creates refuse a near-copy at or above this cosine (values agree, same space and type); `null` = off.
     * Read through `refuseThreshold` (never below `threshold`).
     */
    refuse_threshold: z.number().min(0.8).max(1).nullable(),
  },
  embedding: {
    /** A configured provider id (`local` always); the server checks it against its registry. */
    provider: z.string().min(1).max(32),
    /**
     * A pinned model tag of `provider` (docs/design/embedding-providers.md section 10.3). Absent: the project
     * follows the provider's default model. Stored only when someone chose a model; `null` in a patch unpins.
     */
    model: embeddingTagSchema,
  },
  memory: {
    /** Spoor is the agents' only memory (ADR-0015): MCP instructions, the AGENTS.md block, auto-memory off. */
    exclusive: z.boolean(),
  },
  skills: {
    /**
     * Names of the optional `_shared` skills this project switched on (ADR-0044). A required shared skill
     * needs no entry; a name no live shared skill carries is inert.
     */
    optional: z.array(skillNameSchema).max(SKILLS_OPTIONAL_MAX),
  },
  live: {
    /**
     * Agents report what they do right now (the Live page). Off: the server refuses the events, deletes the
     * project's stored sessions, and the CLI reporter stops sending for an hour at a time.
     */
    enabled: z.boolean(),
  },
  links: {
    /**
     * `link-scan` (0.11, project-links.md section 10) looks for related items between this project and the providers
     * it links to, and files them as suggestions in the review queue. Embeddings only: no item text leaves the server.
     */
    scan: z.strictObject({
      enabled: z.boolean(),
      /**
       * The AI judge (project-links.md section 11): item text of this project may be sent to the instance's judge
       * provider, which an instance admin configures. Off by default; the server sends nothing while no provider is on.
       */
      judge: z.boolean(),
    }),
  },
  write_guard: {
    /**
     * The write-time secret guard (auth-and-security.md section 19). Unset: `block` for MCP writes, `warn` for the
     * web, push and import. `block` refuses MCP and web writes; push and import always only warn.
     */
    secrets: z.enum(SECRET_GUARD_MODES),
  },
} as const

export const SETTINGS_DEFAULTS = {
  cleanup: { stale_days: 30, archive_days: 90, observation_days: 7 },
  digest: { default_budget: 1500, decision_window_days: 30 },
  dedupe: { threshold: 0.87, related_min_cos: 0.7, refuse_threshold: null },
  embedding: { provider: 'local' },
  memory: { exclusive: true },
  skills: { optional: [] as readonly string[] },
  live: { enabled: true },
  links: { scan: { enabled: true, judge: false } },
} as const

const f = fields
const d = SETTINGS_DEFAULTS

type DedupeDefaults = {
  readonly threshold: number
  readonly related_min_cos: number
  readonly refuse_threshold: number | null
}

/**
 * The configurations whose cosine scale was measured, keyed `<kind>:<family>@<dims>` (ADR-0072, refines ADR-0028
 * and ADR-0037). Their values apply only to a model with that kind, family and width that also uses the prompts
 * they were measured with; every other model takes the general defaults (`SETTINGS_DEFAULTS.dedupe`, no recall
 * floor) and is "uncalibrated".
 *
 * - dedupe (ADR-0028): embeddinggemma scores a reworded duplicate 0.65 to 0.94 (median 0.85) and a different fact
 *   on the same topic at most 0.65 once the values guard has run, where e5-small puts both near 0.9; unrelated
 *   items sit below 0.53. The near-copy refusal (`refuse_threshold`) is on at 0.90 only for embeddinggemma: on
 *   e5-small different facts score as high as reworded duplicates (up to 0.957), so no value is safe there.
 * - recall (ADR-0037): measured 2026-11-16 on the spoor-bench corpus (256 items, 110 queries) with 25 prompts
 *   that have nothing to do with it: their best item scored at most 0.849 on e5-small and 0.42 on embeddinggemma,
 *   so these floors showed nothing for any of them and still kept the item for 59 and 62 of the 110 queries.
 */
interface MeasuredModel {
  readonly query_prefix: string
  readonly passage_prefix: string
  readonly dedupe?: DedupeDefaults
  readonly recall_min_cos?: number
}

const MEASURED_MODELS: Readonly<Record<string, MeasuredModel>> = {
  'local:multilingual-e5-small@384': {
    query_prefix: 'query: ',
    passage_prefix: 'passage: ',
    recall_min_cos: 0.86,
  },
  'ollama:embeddinggemma@768': {
    query_prefix: 'task: search result | query: ',
    passage_prefix: 'title: none | text: ',
    dedupe: { threshold: 0.75, related_min_cos: 0.5, refuse_threshold: 0.9 },
    recall_min_cos: 0.45,
  },
}

/** The fields of an `embedding_models` row that decide which measured defaults apply (section 6.2). */
export interface EmbeddingDefaultsRow {
  kind: string
  /** NULL for a custom model of a kind other than `ollama` and `local`: never calibrated. */
  family: string | null
  dims: number
  query_prefix: string
  passage_prefix: string
}

/**
 * The key of the measured dedupe and recall defaults of a model, or `null` when none apply (the general defaults,
 * "uncalibrated"). With a model row: `<kind>:<family>@<dims>` when that configuration was measured and the row's
 * prompts are the measured ones. Without a row (a tag left over in data, a restored project): 0.9.1's name-based
 * derivation, for the `ollama` and `local` providers only and whatever the width, so
 * `ollama:hf.co/org/EmbeddingGemma:300m/768` still gets embeddinggemma's values.
 */
export function defaultsKey(tag?: string | null, row?: EmbeddingDefaultsRow | null): string | null {
  if (row) {
    if (!row.family) return null
    const key = `${row.kind}:${row.family}@${row.dims}`
    const m = MEASURED_MODELS[key]
    return m && m.query_prefix === row.query_prefix && m.passage_prefix === row.passage_prefix ? key : null
  }
  if (!tag) return null
  const provider = providerOfTag(tag)
  if (provider !== 'ollama' && provider !== 'local') return null
  const legacy = embeddingModelKey(tag)
  if (legacy === null || dimsOfEmbeddingTag(tag) === null) return null
  // as 0.9.1: the name decides, whatever the width (0.9.1 had no Matryoshka widths on these providers)
  return Object.keys(MEASURED_MODELS).find((k) => k.slice(0, k.lastIndexOf('@')) === legacy) ?? null
}

/**
 * `<provider>:<model family>` of a model tag: `ollama:hf.co/org/EmbeddingGemma:300m/768` gives
 * `ollama:embeddinggemma`, `local:Xenova/multilingual-e5-small@q8/384` gives `local:multilingual-e5-small`.
 * `null` for a string that is not a model tag.
 *
 * @deprecated since 0.10.0: use `defaultsKey`, which also checks kind, width and prompts. Kept for one release.
 */
export function embeddingModelKey(tag: string): string | null {
  const m = /^([^:/]+):(.+)\/\d+$/.exec(tag)
  if (!m) return null
  const model = m[2] as string
  const family = (model.slice(model.lastIndexOf('/') + 1).split(/[:@]/)[0] as string).toLowerCase()
  return family === '' ? null : `${m[1]}:${family}`
}

/**
 * Prompt recall (ADR-0037): the lowest query-to-item cosine at which an item is shown for a user's prompt, or
 * `null` for a model nobody measured (recall then shows nothing by default). Pass the model row when there is one.
 */
export function recallMinCos(modelTag?: string | null, row?: EmbeddingDefaultsRow | null): number | null {
  const key = defaultsKey(modelTag, row)
  return (key !== null ? MEASURED_MODELS[key]?.recall_min_cos : undefined) ?? null
}

/** The dedupe defaults for a project whose active embedding model has this tag (and this row, when there is one). */
export function dedupeDefaults(modelTag?: string | null, row?: EmbeddingDefaultsRow | null): DedupeDefaults {
  const key = defaultsKey(modelTag, row)
  return (key !== null ? MEASURED_MODELS[key]?.dedupe : undefined) ?? d.dedupe
}

/** The resolved settings: missing keys take defaults, unknown keys are rejected. */
export const projectSettings = z.strictObject({
  cleanup: z
    .strictObject({
      stale_days: f.cleanup.stale_days.default(d.cleanup.stale_days),
      archive_days: f.cleanup.archive_days.default(d.cleanup.archive_days),
      observation_days: f.cleanup.observation_days.default(d.cleanup.observation_days),
    })
    .prefault({}),
  digest: z
    .strictObject({
      default_budget: f.digest.default_budget.default(d.digest.default_budget),
      decision_window_days: f.digest.decision_window_days.default(d.digest.decision_window_days),
    })
    .prefault({}),
  dedupe: z
    .strictObject({
      threshold: f.dedupe.threshold.default(d.dedupe.threshold),
      related_min_cos: f.dedupe.related_min_cos.default(d.dedupe.related_min_cos),
      refuse_threshold: f.dedupe.refuse_threshold.default(d.dedupe.refuse_threshold),
    })
    .prefault({}),
  embedding: z
    .strictObject({
      provider: f.embedding.provider.default(d.embedding.provider),
      model: f.embedding.model.optional(),
    })
    .prefault({}),
  memory: z.strictObject({ exclusive: f.memory.exclusive.default(d.memory.exclusive) }).prefault({}),
  skills: z.strictObject({ optional: f.skills.optional.default([...d.skills.optional]) }).prefault({}),
  live: z.strictObject({ enabled: f.live.enabled.default(d.live.enabled) }).prefault({}),
  links: z
    .strictObject({
      scan: z
        .strictObject({
          enabled: f.links.scan.shape.enabled.default(d.links.scan.enabled),
          judge: f.links.scan.shape.judge.default(d.links.scan.judge),
        })
        .prefault({}),
    })
    .prefault({}),
  /** `secrets` stays unset unless an admin chose a mode: the default depends on the write path (`secretGuardMode`). */
  write_guard: z.strictObject({ secrets: f.write_guard.secrets.optional() }).prefault({}),
})
export type ProjectSettings = z.infer<typeof projectSettings>

/**
 * Stored settings resolved for a project whose active embedding model is `modelTag`: a `dedupe` key the
 * admin never set takes that model's default, every other missing key the schema default. A stored value the
 * schema no longer accepts falls back to the defaults as a whole.
 */
export function resolveProjectSettings(
  stored: unknown,
  modelTag?: string | null,
  modelRow?: EmbeddingDefaultsRow | null,
): ProjectSettings {
  const model = dedupeDefaults(modelTag, modelRow)
  const withModel = (s: Record<string, unknown>) => ({
    ...s,
    dedupe: isRecord(s.dedupe) ? { ...model, ...s.dedupe } : (s.dedupe ?? { ...model }),
  })
  const parsed = projectSettings.safeParse(isRecord(stored) ? withModel(stored) : (stored ?? withModel({})))
  return parsed.success ? parsed.data : projectSettings.parse(withModel({}))
}

/** A partial settings object (`PATCH /api/v1/projects/:slug`, `POST /api/v1/projects`): deep-merged. */
export const projectSettingsPatch = z.strictObject({
  cleanup: z
    .strictObject({
      stale_days: f.cleanup.stale_days.optional(),
      archive_days: f.cleanup.archive_days.optional(),
      observation_days: f.cleanup.observation_days.optional(),
    })
    .optional(),
  digest: z
    .strictObject({
      default_budget: f.digest.default_budget.optional(),
      decision_window_days: f.digest.decision_window_days.optional(),
    })
    .optional(),
  dedupe: z
    .strictObject({
      threshold: f.dedupe.threshold.optional(),
      related_min_cos: f.dedupe.related_min_cos.optional(),
      refuse_threshold: f.dedupe.refuse_threshold.optional(),
    })
    .optional(),
  /** `model: null` unpins (the key is removed); `provider` alone keeps a pinned model only if the server allows it. */
  embedding: z
    .strictObject({
      provider: f.embedding.provider.optional(),
      model: f.embedding.model.nullable().optional(),
    })
    .optional(),
  memory: z.strictObject({ exclusive: f.memory.exclusive.optional() }).optional(),
  /** The whole list is replaced; the server stores it sorted and without repeats. */
  skills: z.strictObject({ optional: f.skills.optional.optional() }).optional(),
  live: z.strictObject({ enabled: f.live.enabled.optional() }).optional(),
  /** `links.scan.enabled` and `links.scan.judge`: the keys of `scan` merge one by one. */
  links: z
    .strictObject({
      scan: z
        .strictObject({
          enabled: f.links.scan.shape.enabled.optional(),
          judge: f.links.scan.shape.judge.optional(),
        })
        .optional(),
    })
    .optional(),
  /** `secrets: null` goes back to the default (unset). */
  write_guard: z.strictObject({ secrets: f.write_guard.secrets.nullable().optional() }).optional(),
})
export type ProjectSettingsPatch = z.infer<typeof projectSettingsPatch>

/**
 * What the secret guard does with a write through `via` (auth-and-security.md section 19). Unset: `block` for MCP,
 * `warn` for every other path. `block` holds for MCP and the web only: a push or an import, whose author is a human
 * or a repo file, is never refused, only flagged. `off` turns the guard off everywhere.
 */
export function secretGuardMode(
  settings: Pick<ProjectSettings, 'write_guard'>,
  via: 'mcp' | 'web' | 'cli' | 'import',
): SecretGuardMode {
  const set = settings.write_guard.secrets
  if (set === 'off') return 'off'
  if (set === undefined) return via === 'mcp' ? 'block' : 'warn'
  return set === 'block' && (via === 'mcp' || via === 'web') ? 'block' : 'warn'
}

/**
 * The stricter of two guard modes, `block` over `warn` over `off`. A proposal into a linked project obeys the stricter
 * of the two projects' effective modes (auth-and-security.md section 19).
 */
export function stricterSecretGuardMode(a: SecretGuardMode, b: SecretGuardMode): SecretGuardMode {
  const rank: Record<SecretGuardMode, number> = { off: 0, warn: 1, block: 2 }
  return rank[a] >= rank[b] ? a : b
}

/**
 * The cosine floor related-item suggestions use: `dedupe.related_min_cos`, clamped to 0.01 below the duplicate
 * threshold so a suggestion is never a near-duplicate's score band.
 */
export function relatedMinCos(settings: Pick<ProjectSettings, 'dedupe'>): number {
  const { threshold, related_min_cos } = settings.dedupe
  return Math.min(related_min_cos, Math.round((threshold - 0.01) * 100) / 100)
}

/**
 * The cosine at or above which an MCP create is refused as a near-copy, or `null` when the refusal is off.
 * Never below the duplicate threshold: a stored `threshold` above the model's default `refuse_threshold` raises it.
 */
export function refuseThreshold(settings: Pick<ProjectSettings, 'dedupe'>): number | null {
  const { threshold, refuse_threshold } = settings.dedupe
  return refuse_threshold === null ? null : Math.max(refuse_threshold, threshold)
}

/**
 * The cross-field rule of stored settings: when an admin stored both `dedupe.threshold` and
 * `dedupe.refuse_threshold` (not null), the refusal cut-off is not below the threshold. `null` when it holds.
 */
export function dedupeOrderIssue(stored: unknown): { path: string; message: string } | null {
  const dd = isRecord(stored) && isRecord(stored.dedupe) ? stored.dedupe : null
  if (!dd || typeof dd.threshold !== 'number' || typeof dd.refuse_threshold !== 'number') return null
  return dd.refuse_threshold < dd.threshold
    ? { path: 'dedupe.refuse_threshold', message: 'must be at least dedupe.threshold' }
    : null
}

type StoredSettings = Record<string, Record<string, unknown>>

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

function stripUndefined(v: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined))
}

/** Keys whose `null` in a patch removes the stored key instead of storing null (a pinned model is unpinned). */
const CLEARED_BY_NULL: ReadonlySet<string> = new Set(['embedding.model', 'write_guard.secrets'])

/**
 * Deep-merge a patch into the stored (explicit-keys-only) settings. Returns what to store; validate the
 * result with `projectSettings` before writing. `undefined` values in the patch are skipped; `null` is stored,
 * except for the keys of `CLEARED_BY_NULL`, which it removes.
 */
export function mergeSettings(stored: unknown, patch: ProjectSettingsPatch): StoredSettings {
  const out: StoredSettings = {}
  if (isRecord(stored)) {
    for (const [k, v] of Object.entries(stored)) if (isRecord(v)) out[k] = { ...v }
  }
  for (const [section, values] of Object.entries(patch)) {
    if (!isRecord(values)) continue
    const target = out[section] ?? {}
    for (const [k, v] of Object.entries(values)) {
      if (v === undefined) continue
      if (v === null && CLEARED_BY_NULL.has(`${section}.${k}`)) delete target[k]
      else if (isRecord(v) && isRecord(target[k])) target[k] = { ...target[k], ...stripUndefined(v) }
      else target[k] = isRecord(v) ? stripUndefined(v) : v
    }
    if (Object.keys(target).length > 0) out[section] = target
    else delete out[section]
  }
  return out
}

/** Dotted paths of the keys a patch sets, e.g. `['cleanup.stale_days', 'embedding.provider']` (audit data). */
export function settingsPatchPaths(patch: ProjectSettingsPatch): string[] {
  const out: string[] = []
  for (const [section, values] of Object.entries(patch)) {
    if (!isRecord(values)) continue
    for (const [k, v] of Object.entries(values)) if (v !== undefined) out.push(`${section}.${k}`)
  }
  return out.sort(compareStrings)
}
