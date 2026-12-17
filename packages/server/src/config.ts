import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { parseTrustProxy, type TrustedProxies } from './lib/client-ip.js'
import { decodeSecretsKey } from './lib/secrets.js'

/**
 * Typed environment loading (docs/design/deployment.md section 5, .env.example).
 * Every secret also accepts `<NAME>_FILE` (Docker secrets); setting both is an error.
 * Compose-only variables (POSTGRES_*, SPOOR_IMAGE, SPOOR_HTTP_*, SPOOR_DOMAIN) are not read by the app.
 */

export const SECRET_VARS = [
  'DATABASE_URL',
  'DATABASE_MIGRATE_URL',
  'SPOOR_ADMIN_PASSWORD',
  'SPOOR_OPENAI_API_KEY',
  'SPOOR_VOYAGE_API_KEY',
  'SPOOR_UPDATER_SECRET',
  'SPOOR_SECRETS_KEY',
  'SPOOR_SECRETS_KEY_PREVIOUS',
] as const

type Env = Record<string, string | undefined>

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`invalid configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`)
    this.name = 'ConfigError'
  }
}

/** Resolve `<NAME>_FILE` into `<NAME>`; collects problems instead of throwing. Never echoes secret values. */
function resolveSecrets(env: Env, problems: string[]): Env {
  const out: Env = { ...env }
  for (const name of SECRET_VARS) {
    const file = env[`${name}_FILE`]
    if (file === undefined || file === '') continue
    if (env[name] !== undefined && env[name] !== '') {
      problems.push(`${name} and ${name}_FILE are both set; set only one`)
      continue
    }
    try {
      out[name] = readFileSync(file, 'utf8').replace(/\r?\n$/, '')
    } catch {
      problems.push(`${name}_FILE: cannot read file ${file}`)
    }
  }
  return out
}

/** Empty string means unset (compose passes `${VAR:-}`). */
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v === '' ? undefined : v), schema.optional())
const withDefault = <T extends z.ZodType>(schema: T, def: z.output<T>) =>
  z.preprocess((v) => (v === '' ? undefined : v), schema.default(def as never))

/** The release file the update check reads (operations.md "Update check"); written by the release workflow. */
export const DEFAULT_UPDATE_URL =
  'https://raw.githubusercontent.com/SPECTADO/spoor-memory/main/deploy/latest-release.json'

/** Where the optional `updater` compose service listens, on the internal `updater` network. */
export const DEFAULT_UPDATER_URL = 'http://updater:8765' // NOSONAR typescript:S5332: plain http on the internal docker network, no TLS endpoint there

/** A secrets key (embedding-providers.md section 9.1): random bytes, never a passphrase. The value is not echoed. */
const secretsKey = z
  .string()
  .refine(
    (k) => decodeSecretsKey(k) !== null,
    'must be base64, base64url or hex of at least 32 random bytes (openssl rand -base64 32)',
  )

const int = (min: number, max: number) => z.coerce.number().int().min(min).max(max)
const pgUrl = z.string().regex(/^postgres(ql)?:\/\//, 'must be a postgres:// URL')
const absPath = z
  .string()
  .max(1000)
  .refine((p) => isAbsolute(p), 'must be an absolute path')
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
  .refine((p) => !/[\u0000-\u001f]/.test(p), 'must not contain control characters')

const schema = z
  .object({
    NODE_ENV: withDefault(z.enum(['development', 'production', 'test']), 'development'),
    DATABASE_URL: pgUrl,
    DATABASE_MIGRATE_URL: optional(pgUrl),
    SPOOR_PUBLIC_URL: withDefault(
      z
        .string()
        .url()
        .refine((u) => /^https?:$/.test(new URL(u).protocol), 'must be http or https')
        .refine(
          (u) => new URL(u).pathname === '/' && !u.endsWith('?') && !u.includes('#'),
          'origin only, no path',
        ),
      'http://localhost:3000',
    ),
    SPOOR_PORT: withDefault(int(1, 65535), 3000),
    SPOOR_HOST: withDefault(z.string().min(1), '0.0.0.0'),
    SPOOR_ADMIN_EMAIL: optional(z.string().email()),
    SPOOR_ADMIN_PASSWORD: optional(z.string().min(12).max(256)),
    SPOOR_ADMIN_NAME: withDefault(z.string().min(1).max(100), 'Admin'),
    LOG_LEVEL: withDefault(z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']), 'info'),
    SPOOR_DB_POOL_MAX: withDefault(int(1, 500), 10),
    /** Pushes / ADR imports in flight per project (admission control of the push routes). */
    SPOOR_PUSH_CONCURRENCY: withDefault(int(1, 64), 3),
    SPOOR_JOBS: withDefault(z.enum(['on', 'off']), 'on'),
    /** The only outbound call the server makes on its own: a daily-ish read of the latest-release file. */
    SPOOR_UPDATE_CHECK: withDefault(z.enum(['on', 'off']), 'on'),
    SPOOR_UPDATE_URL: withDefault(
      z
        .string()
        .url()
        .refine((u) => /^https?:$/.test(new URL(u).protocol), 'must be http or https'),
      DEFAULT_UPDATE_URL,
    ),
    /**
     * One-click update (operations.md section 7): the secret shared with the optional `updater` service. Set
     * = the feature is on; unset = no call is ever made. The updater wants the same 32 characters or more.
     */
    SPOOR_UPDATER_SECRET: optional(z.string().min(32, 'must be at least 32 characters').max(512)),
    SPOOR_UPDATER_URL: withDefault(
      z
        .string()
        .url()
        .refine((u) => /^https?:$/.test(new URL(u).protocol), 'must be http or https'),
      DEFAULT_UPDATER_URL,
    ),
    /** Encrypts provider API keys stored in the database (ADR-0067). Unset = keys come from env only. */
    SPOOR_SECRETS_KEY: optional(secretsKey),
    /** The key before the last rotation: still read, re-encrypted by an explicit step (section 9.3). */
    SPOOR_SECRETS_KEY_PREVIOUS: optional(secretsKey),
    SPOOR_TRUST_PROXY: optional(z.string().max(4000)),
    SPOOR_WEB_DIR: optional(z.string().min(1)),
    SPOOR_MIGRATIONS_DIR: optional(z.string().min(1)),
    SPOOR_MODEL_DIR: withDefault(z.string().min(1), '/opt/spoor/models'),
    /**
     * The instance default: the named provider's default model (embedding-providers.md section 7.2). No default
     * value: unset or empty means the admin UI decides, else `local`. Any provider id; an id that is configured
     * neither by env nor in the database stops startup (runtime.ts).
     */
    SPOOR_EMBEDDING_DEFAULT: optional(
      z
        .string()
        .regex(/^[a-z][a-z0-9-]{0,31}$/, 'a provider id: a lower-case letter, then letters, digits or -'),
    ),
    SPOOR_EMBED_THREADS: withDefault(int(1, 64), 2),
    SPOOR_OPENAI_API_KEY: optional(z.string().min(1)),
    SPOOR_OPENAI_EMBED_MODEL: withDefault(z.string().min(1), 'text-embedding-3-small'),
    SPOOR_OPENAI_EMBED_DIMS: withDefault(int(1, 2000), 1536),
    SPOOR_VOYAGE_API_KEY: optional(z.string().min(1)),
    SPOOR_VOYAGE_EMBED_MODEL: optional(z.string().min(1)),
    SPOOR_VOYAGE_EMBED_DIMS: optional(int(1, 2000)),
    SPOOR_OLLAMA_URL: optional(
      z
        .string()
        .url()
        .refine((u) => /^https?:$/.test(new URL(u).protocol), 'must be http or https'),
    ),
    /** Goes into the model tag, which is inlined into vector SQL: the tag's character set only. */
    SPOOR_OLLAMA_EMBED_MODEL: withDefault(
      z
        .string()
        .min(1)
        .max(120)
        .regex(/^[A-Za-z0-9:/@._-]+$/, 'letters, digits and : / @ . _ - only'),
      'embeddinggemma',
    ),
    SPOOR_OLLAMA_EMBED_DIMS: withDefault(int(1, 2000), 768),
    /** Ollama auto-pull (ADR-0070): `true` or `false` locks the provider's `auto_pull`; unset = the database decides. */
    SPOOR_OLLAMA_AUTO_PULL: optional(z.enum(['true', 'false']).transform((v) => v === 'true')),
    /**
     * Backups (ADR-0038): the directory that holds `backups/`, `exports/` and `.tmp/`. Unset = backups are
     * unavailable (the app still runs). Absolute path; the image uses /var/lib/spoor/backups.
     */
    SPOOR_BACKUP_DIR: optional(absPath),
    /** Where pg_dump, pg_restore and psql live; unset = looked up on PATH. The image sets the PG 17 bin dir. */
    SPOOR_PG_BIN_DIR: optional(absPath),
  })
  .superRefine((c, ctx) => {
    const need = (ok: boolean, path: string, message: string) => {
      if (!ok) ctx.addIssue({ code: 'custom', path: [path], message })
    }
    if (c.SPOOR_SECRETS_KEY_PREVIOUS) {
      need(
        !!c.SPOOR_SECRETS_KEY,
        'SPOOR_SECRETS_KEY_PREVIOUS',
        'set without SPOOR_SECRETS_KEY; set the new key as SPOOR_SECRETS_KEY',
      )
      const cur = c.SPOOR_SECRETS_KEY ? decodeSecretsKey(c.SPOOR_SECRETS_KEY) : null
      const prev = decodeSecretsKey(c.SPOOR_SECRETS_KEY_PREVIOUS)
      need(
        !cur || !prev || !cur.equals(prev),
        'SPOOR_SECRETS_KEY_PREVIOUS',
        'is the same key as SPOOR_SECRETS_KEY',
      )
    }
    if (c.SPOOR_VOYAGE_API_KEY) {
      need(
        !!c.SPOOR_VOYAGE_EMBED_MODEL,
        'SPOOR_VOYAGE_EMBED_MODEL',
        'required when SPOOR_VOYAGE_API_KEY is set',
      )
      need(
        c.SPOOR_VOYAGE_EMBED_DIMS !== undefined,
        'SPOOR_VOYAGE_EMBED_DIMS',
        'required when SPOOR_VOYAGE_API_KEY is set',
      )
    }
    need(
      c.SPOOR_EMBEDDING_DEFAULT !== 'openai' || !!c.SPOOR_OPENAI_API_KEY,
      'SPOOR_EMBEDDING_DEFAULT',
      'openai needs SPOOR_OPENAI_API_KEY',
    )
    need(
      c.SPOOR_EMBEDDING_DEFAULT !== 'voyage' || !!c.SPOOR_VOYAGE_API_KEY,
      'SPOOR_EMBEDDING_DEFAULT',
      'voyage needs SPOOR_VOYAGE_API_KEY',
    )
    need(
      c.SPOOR_EMBEDDING_DEFAULT !== 'ollama' || !!c.SPOOR_OLLAMA_URL,
      'SPOOR_EMBEDDING_DEFAULT',
      'ollama needs SPOOR_OLLAMA_URL',
    )
  })

export type Config = z.output<typeof schema> & {
  /** `SPOOR_PUBLIC_URL` without a trailing slash; the only trusted origin. */
  publicOrigin: string
  /** Secure cookies / `__Host-` prefix only over https. */
  cookieSecure: boolean
  /** Parsed `SPOOR_TRUST_PROXY`; null = forwarded headers are ignored (the default). */
  trustedProxies: TrustedProxies | null
}

/** Parse and validate; throws ConfigError listing every problem (secret values are never included). */
export function loadConfig(env: Env = process.env): Config {
  const problems: string[] = []
  const resolved = resolveSecrets(env, problems)
  const parsed = schema.safeParse(resolved)
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      problems.push(`${issue.path.join('.') || '(root)'}: ${issue.message}`)
    }
  }
  let trustedProxies: TrustedProxies | null = null
  try {
    trustedProxies = parseTrustProxy(parsed.data?.SPOOR_TRUST_PROXY)
  } catch (err) {
    problems.push(`SPOOR_TRUST_PROXY: ${(err as Error).message}`)
  }
  if (problems.length > 0 || !parsed.success) throw new ConfigError(problems)
  const publicOrigin = new URL(parsed.data.SPOOR_PUBLIC_URL).origin
  return { ...parsed.data, publicOrigin, cookieSecure: publicOrigin.startsWith('https:'), trustedProxies }
}
