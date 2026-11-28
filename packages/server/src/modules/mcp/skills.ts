/**
 * Skills over MCP (ADR-0044, docs/design/mcp.md section 9): the official extension `io.modelcontextprotocol/skills`
 * (SEP-2640) from the SDK, over a source that reads the database on every call. A client that knows the
 * extension lists the caller's project's ACTIVE skills (`skills/list`), gets one entry (`skills/get`) and reads
 * its one file (`resources/read` of `skill://<name>/SKILL.md`), checking it against the sha256 digest and size
 * the entry publishes. Every role may read them, viewers included; nothing here writes.
 *
 * - A skill is one document, so its manifest is the one `SKILL.md`: YAML frontmatter (`name`, `description`)
 *   and the body, rendered by `renderSkillMarkdown` the same way every time, so the digest changes only when a
 *   human changes the skill.
 * - The project comes from the request's `authInfo` (as for the tools), never from the server the extension is
 *   attached to: a 2025-era session keeps its server while skills, settings and the role change.
 * - A read of a skill file is recorded in the request log (ADR-0018) as `resources/read` with the skill's
 *   handle and its canonical URI. A URI that is not a well-formed `skill://<name>/SKILL.md` is not recorded, and
 *   listings and entry lookups are not either: hosts poll them.
 */
import type { Resource, ServerContext } from '@modelcontextprotocol/server'
import {
  type Skill,
  SkillCatalogError,
  type SkillSource,
  SkillsExtension,
  skillEntry,
} from '@modelcontextprotocol/server/ext/skills'
import type { Logger } from 'pino'
import { type ActiveSkill, itemHandle } from '../items/index.js'
import type { RequestLog } from '../requests/index.js'
import { authExtraOf, type McpAuthExtra, type ToolExtra } from './handlers.js'

export const SKILL_MIME_TYPE = 'text/markdown'
/** The request-log operation of a skill file read. */
export const SKILL_READ_OPERATION = 'resources/read'

/**
 * How long a 2026-07-28 client may reuse a listing, an entry or a file before asking again: one minute, so a
 * skill a human edited or switched on reaches a running session quickly, and `private`, because what is served
 * depends on the token's project.
 */
export const SKILLS_CACHE_HINT = { ttlMs: 60_000, cacheScope: 'private' } as const

/** Plain YAML scalars a parser may read as something other than a string (YAML 1.1 booleans included). */
const YAML_WORDS = new Set(['true', 'false', 'null', 'yes', 'no', 'on', 'off', 'y', 'n'])

/** A double-quoted YAML scalar on one line: JSON's escapes, plus the line breaks and marks JSON leaves raw. */
const yamlQuoted = (s: string): string =>
  JSON.stringify(s).replace(
    /[\u007f-\u009f\u2028\u2029\ufeff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )

/** A skill name as a YAML value: plain, or quoted where a plain one would not read back as that string. */
const yamlName = (name: string): string =>
  /^[a-z][a-z0-9-]*$/.test(name) && !YAML_WORDS.has(name) ? name : yamlQuoted(name)

/**
 * The `SKILL.md` of a skill: frontmatter with `name` and `description` (always quoted, on one line), then the
 * body as stored, with one newline at the end. Deterministic: the same skill gives the same bytes, so the published
 * digest and size hold until the skill changes.
 */
export function renderSkillMarkdown(meta: { name: string; description: string }, body: string): string {
  const head = `---\nname: ${yamlName(meta.name)}\ndescription: ${yamlQuoted(meta.description)}\n---\n`
  if (body.trim() === '') return head
  return `${head}${body}${body.endsWith('\n') ? '' : '\n'}`
}

export const skillUri = (name: string): string => `skill://${name}/SKILL.md`

/** The skill name of a `skill://<name>/SKILL.md` URI, however it is spelled; null for anything else. */
export function skillNameOfUri(uri: string): string | null {
  let href: string
  try {
    href = new URL(uri).href
  } catch {
    return null
  }
  // at most the 64 characters a skill name may have: nothing longer can name a skill, and the name is logged
  return /^skill:\/\/([a-z0-9-]{1,64})\/SKILL\.md$/.exec(href)?.[1] ?? null
}

/** One active skill as it is served: its entry (URI, frontmatter, manifest) and the file the manifest describes. */
export interface ServedSkill {
  skill: ActiveSkill
  /** `K3`, or `S:K3` for a shared skill. */
  handle: string
  entry: Skill
  text: string
}

/** The entry of one active skill, built and checked by the SDK (`skillEntry`: digest, size, the spec's rules). */
export async function servedSkill(skill: ActiveSkill): Promise<ServedSkill> {
  const text = renderSkillMarkdown(skill.meta, skill.row.body)
  const entry = await skillEntry(skill.meta.name, { 'SKILL.md': text })
  return { skill, handle: itemHandle(skill.row, skill.origin === 'shared'), entry, text }
}

export interface SkillDeliveryDeps {
  /** The active skills of a project (`activeSkills` of the items module), read on every call. */
  activeSkills: (projectId: string) => Promise<ActiveSkill[]>
  logger: Logger
  requests?: RequestLog
}

/** The `SkillSource` the extension serves: the active skills of the project of the request's token. */
export function skillSource({ activeSkills, logger, requests }: SkillDeliveryDeps): SkillSource {
  const served = async (x: McpAuthExtra): Promise<ServedSkill[]> => {
    const out: ServedSkill[] = []
    for (const skill of await activeSkills(x.projectId)) {
      try {
        out.push(await servedSkill(skill))
      } catch (err) {
        // cannot happen for a stored skill (the write path and the database hold the same rules); never fail the list
        if (!SkillCatalogError.isInstance(err)) throw err
        logger.warn({ skill: skill.meta.name, problems: err.problems }, 'mcp skill not served')
      }
    }
    return out
  }
  const one = async (uri: string, x: McpAuthExtra): Promise<ServedSkill | undefined> => {
    const name = skillNameOfUri(uri)
    if (name === null) return undefined
    return (await served(x)).find((s) => s.skill.meta.name === name)
  }
  const extraOf = (ctx: ServerContext) => authExtraOf(ctx as ToolExtra)

  return {
    // one page: a project's active skills are a short list, and an entry must not be split across pages
    list: async (_params, ctx) => ({ skills: (await served(extraOf(ctx))).map((s) => s.entry) }),
    get: async (uri, ctx) => (await one(uri, extraOf(ctx)))?.entry,
    read: async (uri, ctx) => {
      const x = extraOf(ctx)
      // not a skill file's URI: nothing to read and nothing to log (the caller's text never reaches the log)
      const name = skillNameOfUri(uri)
      if (name === null) return undefined
      const start = performance.now()
      let found: ServedSkill | undefined
      let outcome = 'internal'
      try {
        found = (await served(x)).find((s) => s.skill.meta.name === name)
        outcome = found ? 'ok' : 'not_found'
        return found ? { text: found.text, mimeType: SKILL_MIME_TYPE } : undefined
      } finally {
        await requests?.record({
          auth: x.auth,
          kind: 'read',
          surface: 'mcp',
          operation: SKILL_READ_OPERATION,
          // the canonical URI of the parsed name (at most 64 characters), never the caller's spelling
          note: { space: 'skills', handles: found ? [found.handle] : [], data: { uri: skillUri(name) } },
          outcome,
          durationMs: performance.now() - start,
        })
      }
    },
    // for a client without the extension the skills are still ordinary resources it can list and read
    listResources: async (ctx): Promise<Resource[]> =>
      (await served(extraOf(ctx))).map((s) => ({
        uri: s.entry.uri,
        name: s.skill.meta.name,
        title: s.skill.row.title,
        description: s.skill.meta.description,
        mimeType: SKILL_MIME_TYPE,
        size: s.entry.resources === 'dynamic' ? undefined : s.entry.resources[0]?.size,
      })),
  }
}

/**
 * The extension, one instance for every McpServer of the module: `attach(mcp)` before the server connects
 * registers the `skill://` resources and the skills methods and declares the capabilities.
 */
export function createSkillsExtension(deps: SkillDeliveryDeps): SkillsExtension {
  return new SkillsExtension({
    source: skillSource(deps),
    cacheHint: SKILLS_CACHE_HINT,
    onWarning: (w) => deps.logger.warn({ path: w.path, problem: w.message }, 'mcp skills warning'),
  })
}
