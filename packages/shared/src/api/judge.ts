/**
 * The AI judge (0.11, docs/design/project-links.md section 11, ADR-0008 amended): an optional model that looks at
 * a candidate pair of items and says whether they are related. Instance admins configure the provider (web only,
 * `judge.manage`); each project switches it on with `links.scan.judge`. Secrets are write-only: a request may
 * carry one, a response never does (only `secret_set`).
 */
import { z } from 'zod'

export const JUDGE_KINDS = ['openai_compatible', 'anthropic', 'ollama'] as const
export type JudgeKind = (typeof JUDGE_KINDS)[number]

export const JUDGE_VERDICTS = ['related', 'unrelated'] as const
/** The edge kinds a judge may propose: `conflicts_with` never crosses projects. */
export const JUDGE_EDGE_KINDS = ['refines', 'supports', 'depends_on'] as const

export const JUDGE_REASON_MAX = 200
export const JUDGE_MODEL_MAX = 200
export const JUDGE_SECRET_MAX = 4096

/**
 * What the judge model must return. Validated with this schema on every reply; anything that does not match is
 * dropped. `unrelated` carries no kind.
 */
export const judgeVerdictSchema = z
  .strictObject({
    verdict: z.enum(JUDGE_VERDICTS),
    kind: z.enum(JUDGE_EDGE_KINDS).nullable(),
    reason: z.string().max(JUDGE_REASON_MAX),
  })
  .refine((v) => v.verdict === 'related' || v.kind === null, {
    message: 'an unrelated pair has no kind',
    path: ['kind'],
  })
export type JudgeVerdict = z.output<typeof judgeVerdictSchema>

/**
 * The same shape as a JSON Schema for the providers' structured-output options. It leaves out `maxLength` (not every
 * provider accepts it); the zod schema above enforces it.
 */
export const JUDGE_JSON_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: [...JUDGE_VERDICTS] },
    kind: { anyOf: [{ type: 'string', enum: [...JUDGE_EDGE_KINDS] }, { type: 'null' }] },
    reason: { type: 'string' },
  },
  required: ['verdict', 'kind', 'reason'],
  additionalProperties: false,
} as const

// ---- instance settings (`instance_settings` key `judge`) ------------------------------------------------------

export const JUDGE_SETTINGS_KEY = 'judge'

const settingFields = {
  /** Hard cap of judge calls per UTC day for the whole instance; 0 stops the judge. */
  max_calls_per_day: z.number().int().min(0).max(100_000),
  /** Item text is cut to this many characters before it is sent (title and body each count). */
  max_input_chars: z.number().int().min(200).max(20_000),
  /** At most this many candidates are judged per item. */
  top_k_per_item: z.number().int().min(1).max(10),
  /** A pair is judged only at or above this cosine (on top of the project's related floor). */
  min_cos: z.number().min(0.4).max(0.99),
}

export const JUDGE_SETTINGS_DEFAULTS = {
  max_calls_per_day: 200,
  max_input_chars: 1500,
  top_k_per_item: 3,
  min_cos: 0.7,
} as const

export const judgeSettingsSchema = z.strictObject({
  max_calls_per_day: settingFields.max_calls_per_day.default(JUDGE_SETTINGS_DEFAULTS.max_calls_per_day),
  max_input_chars: settingFields.max_input_chars.default(JUDGE_SETTINGS_DEFAULTS.max_input_chars),
  top_k_per_item: settingFields.top_k_per_item.default(JUDGE_SETTINGS_DEFAULTS.top_k_per_item),
  min_cos: settingFields.min_cos.default(JUDGE_SETTINGS_DEFAULTS.min_cos),
})
export type JudgeSettings = z.output<typeof judgeSettingsSchema>

/** `PUT /judge/settings`: the whole object; missing fields take the defaults. */
export const judgeSettingsPutRequest = judgeSettingsSchema

/** A stored value read leniently: an invalid field falls back to its default. */
export function resolveJudgeSettings(stored: unknown): JudgeSettings {
  const whole = judgeSettingsSchema.safeParse(stored ?? {})
  if (whole.success) return whole.data
  const src = (stored && typeof stored === 'object' ? stored : {}) as Record<string, unknown>
  const out: JudgeSettings = { ...JUDGE_SETTINGS_DEFAULTS }
  for (const k of Object.keys(settingFields) as (keyof typeof settingFields)[]) {
    const r = settingFields[k].safeParse(src[k])
    if (r.success) out[k] = r.data
  }
  return out
}

// ---- the provider -----------------------------------------------------------------------------------------------

/** The fixed API origin of the kind that has one (Anthropic); the others take a `base_url`. */
export const JUDGE_ANTHROPIC_BASE_URL = 'https://api.anthropic.com'

/** Kinds that need a `base_url`. */
export const JUDGE_KIND_NEEDS_URL: Readonly<Record<JudgeKind, boolean>> = {
  openai_compatible: true,
  anthropic: false,
  ollama: true,
}

/** Kinds that need a secret. */
export const JUDGE_KIND_NEEDS_SECRET: Readonly<Record<JudgeKind, boolean>> = {
  openai_compatible: false,
  anthropic: true,
  ollama: false,
}

const baseUrlSchema = z.url({ protocol: /^https?$/ }).max(500)
const secretSchema = z.string().trim().min(8).max(JUDGE_SECRET_MAX)

/**
 * `PUT /judge/provider`. `secret`: absent keeps the stored one, `null` removes it, a string replaces it. `model` is
 * free text (the provider's own model id); no list of models is built in.
 */
export const judgeProviderPutRequest = z
  .strictObject({
    kind: z.enum(JUDGE_KINDS),
    base_url: baseUrlSchema.nullable().optional(),
    model: z.string().trim().min(1).max(JUDGE_MODEL_MAX),
    secret: secretSchema.nullable().optional(),
    enabled: z.boolean(),
  })
  .superRefine((v, ctx) => {
    if (JUDGE_KIND_NEEDS_URL[v.kind] && !v.base_url) {
      ctx.addIssue({ code: 'custom', path: ['base_url'], message: 'required for this kind' })
    }
    if (v.kind === 'anthropic' && v.base_url) {
      ctx.addIssue({ code: 'custom', path: ['base_url'], message: 'the Anthropic API has a fixed address' })
    }
  })
export type JudgeProviderPutRequest = z.input<typeof judgeProviderPutRequest>

/** `POST /judge/test`: unsaved values allowed; nothing is stored. Absent fields come from the saved provider. */
export const judgeTestRequest = z.strictObject({
  kind: z.enum(JUDGE_KINDS).optional(),
  base_url: baseUrlSchema.nullable().optional(),
  model: z.string().trim().min(1).max(JUDGE_MODEL_MAX).optional(),
  secret: secretSchema.nullable().optional(),
})
export type JudgeTestRequest = z.input<typeof judgeTestRequest>

// ---- responses --------------------------------------------------------------------------------------------------

/** Where item text goes when the judge is on, for the settings text of a project. */
export interface JudgeDestinationJson {
  kind: JudgeKind
  /** The host (`api.anthropic.com`, `gpu-box:11434`), never a URL with a path or credentials. */
  host: string
  /** The host is on this instance's own network (loopback, RFC 1918, a compose service): text stays here. */
  local: boolean
}

export interface JudgeProviderJson {
  kind: JudgeKind
  base_url: string | null
  model: string
  enabled: boolean
  secret_set: boolean
  /** False when a stored secret does not decrypt (another key or URL). */
  secret_readable: boolean
  secret_updated_at: string | null
  /** The sanitised excerpt of the last failed call, at most 300 characters. */
  last_error: string | null
  last_error_at: string | null
  last_ok_at: string | null
  updated_at: string
  destination: JudgeDestinationJson
}

export interface JudgeUsageDayJson {
  /** UTC day, `YYYY-MM-DD`. */
  day: string
  calls: number
  input_tokens: number
  output_tokens: number
}

export interface JudgeUsageProjectJson {
  slug: string
  calls: number
  input_tokens: number
  output_tokens: number
}

/** `GET /judge`. */
export interface JudgeConfigResponse {
  provider: JudgeProviderJson | null
  settings: JudgeSettings
  /** The secrets key is set: a key can be stored. */
  secrets_key_set: boolean
  usage: {
    today: JudgeUsageDayJson
    /** Calls left today under `max_calls_per_day`. */
    remaining_today: number
    /** The last 14 UTC days with any use, newest first. */
    days: JudgeUsageDayJson[]
    /** Today by project, most calls first (at most 50). */
    projects_today: JudgeUsageProjectJson[]
  }
}

/** `GET /judge/status`: what a project admin needs for the `links.scan.judge` switch. Any signed-in user. */
export interface JudgeStatusResponse {
  /** A provider is saved and enabled (and its key readable): a project may switch the judge on. */
  available: boolean
  destination: JudgeDestinationJson | null
}

export type JudgeTestResponse =
  | { ok: true; verdict: JudgeVerdict; duration_ms: number }
  | { ok: false; error: { kind: string; message: string }; duration_ms: number }
