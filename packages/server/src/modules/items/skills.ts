/**
 * Skills (ADR-0044): the rules of the `skills` space that the library does not have.
 *
 * - A skill's `name`, `description` and (in `_shared`) `required` travel as extras (`extra` in the REST
 *   bodies, `items.frontmatter` in the database, plain frontmatter keys in an export). `cleanSkillExtras`
 *   validates them on every write; the database repeats the shape (`items_skills_shape_check`).
 * - One live (not archived) skill per name in a project: checked here for a clear answer, held by the
 *   unique index `items_skill_name_uq`.
 * - Which skills a project's agents are given (`activeSkills`): its own live skills, the required skills of
 *   `_shared`, and the optional ones named in the project's `skills.optional` setting; an own skill hides a
 *   shared one of the same name. Renaming a shared skill rewrites that name in every project's setting.
 */
import {
  compareStrings,
  resolveProjectSettings,
  type SkillCatalogEntry,
  type SkillMeta,
  type SkillsResponse,
  skillMetaOf,
  skillMetaShape,
} from '@spoor/shared'
import { and, eq, inArray, ne, type SQL, sql } from 'drizzle-orm'
import { z } from 'zod'
import { items, projects } from '../../db/schema.js'
import { type DbOrTx, isUniqueViolation, type Tx } from '../../lib/db.js'
import { ApiError } from '../../lib/errors.js'
import type { Space } from '../../ports.js'
import {
  handleOf,
  type LoadedItem,
  loadItems,
  type ProjectRef,
  summaryJson,
  type View,
  viewOf,
} from './rows.js'

export const SKILL_NAME_CONSTRAINT = 'items_skill_name_uq'

const skillMeta = z.object(skillMetaShape)

const invalidExtra = (key: string, message: string) =>
  new ApiError('invalid_input', {
    message: `Invalid extra.${key}: ${message}.`,
    details: { issues: [{ path: `extra.${key}`, message }] },
  })

/**
 * The extras of a skill write, validated: `name` and `description` by the agentskills.io rules, `required` a
 * boolean of `_shared` skills only. On a project's own skill `required: true` is refused (it is always active
 * there) and `required: false` is dropped. Other spaces pass through untouched: there these are ordinary
 * extras.
 */
export function cleanSkillExtras(
  space: Space,
  projectKind: 'project' | 'shared',
  extras: Record<string, unknown>,
): Record<string, unknown> {
  if (space !== 'skills') return extras
  const parsed = skillMeta.safeParse({
    name: extras.name,
    description: extras.description,
    ...(extras.required !== undefined ? { required: extras.required } : {}),
  })
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const key = String(issue?.path[0] ?? 'name')
    throw invalidExtra(
      key,
      extras[key] === undefined ? 'required for a skill' : (issue?.message ?? 'invalid'),
    )
  }
  if (projectKind === 'shared') return extras
  if (extras.required === true)
    throw invalidExtra(
      'required',
      'only shared skills are required or optional; a project skill is always active',
    )
  const { required: _dropped, ...rest } = extras
  return rest
}

/** The name of a stored skill row; a skill row always has one (`items_skills_shape_check`). */
export const skillNameOf = (extras: Record<string, unknown>): string | null =>
  typeof extras.name === 'string' ? extras.name : null

const nameTaken = (name: string, holder?: { handle: string; revision: number }) =>
  new ApiError('already_exists', {
    message: `A skill named "${name}" already exists here.`,
    hint: holder
      ? `Edit ${holder.handle} (revision ${holder.revision}), or archive it first.`
      : 'Skill names are unique among the skills that are not archived.',
    details: { name, ...(holder ?? {}) },
  })

/**
 * 409 `already_exists` when another live skill of the project carries `name`. Run inside the write
 * transaction; two writers that both pass are stopped by the unique index (`skillNameError`).
 */
export async function assertSkillNameFree(
  db: DbOrTx,
  projectId: string,
  name: string,
  exceptId: string | null,
  view: View,
): Promise<void> {
  const [holder] = await loadItems(
    db,
    and(
      eq(items.projectId, projectId),
      eq(items.space, 'skills'),
      ne(items.lifecycle, 'archived'),
      sql`${items.frontmatter}->>'name' = ${name}`,
      exceptId === null ? undefined : ne(items.id, exceptId),
    ),
  )
  if (holder) throw nameTaken(name, { handle: handleOf(holder, view), revision: holder.revision })
}

/** The unique-index refusal of a skill name as an API error; anything else is returned unchanged. */
export function skillNameError(err: unknown, name: string | null): unknown {
  return isUniqueViolation(err, SKILL_NAME_CONSTRAINT) ? nameTaken(name ?? '') : err
}

/**
 * A `_shared` skill was renamed: rewrite `from` to `to` in the `skills.optional` setting of every project
 * that names it, in the caller's transaction, so a project that switched the skill on keeps it. Lists stay
 * sorted and without repeats. Returns the number of projects changed.
 */
export async function renameOptionalSkill(tx: Tx, from: string, to: string): Promise<number> {
  if (from === to) return 0
  const res = await tx.execute(sql`
    UPDATE ${projects} p
       SET settings = jsonb_set(p.settings, '{skills,optional}', (
             SELECT coalesce(jsonb_agg(n ORDER BY n), '[]'::jsonb)
               FROM (SELECT DISTINCT CASE WHEN v = ${from} THEN ${to} ELSE v END AS n
                       FROM jsonb_array_elements_text(p.settings->'skills'->'optional') AS v) AS names))
     WHERE jsonb_typeof(p.settings->'skills'->'optional') = 'array'
       AND p.settings->'skills'->'optional' ? ${from}`)
  return res.rowCount ?? 0
}

/** `skills.optional` as stored: sorted, each name once. */
export const normaliseOptional = (names: readonly string[]): string[] =>
  [...new Set(names)].sort(compareStrings)

// ---- which skills a project sees -----------------------------------------------------------------------

/** A live skill row with its parsed keys. */
export interface SkillRow {
  row: LoadedItem
  meta: SkillMeta
}

/** One skill given to a project's agents. */
export interface ActiveSkill extends SkillRow {
  origin: 'project' | 'shared'
}

interface SkillScope {
  project: ProjectRef
  own: SkillRow[]
  shared: SkillRow[]
  /** The stored `skills.optional` names. */
  optional: string[]
}

const byName = (a: SkillRow, b: SkillRow) =>
  a.meta.name < b.meta.name ? -1 : a.meta.name > b.meta.name ? 1 : a.row.number - b.row.number

/** The live skills of a project and of `_shared`, and the project's opt-in list. Null: no such project. */
async function loadSkillScope(db: DbOrTx, projectId: string): Promise<SkillScope | null> {
  const scope = await db
    .select({ id: projects.id, slug: projects.slug, kind: projects.kind, settings: projects.settings })
    .from(projects)
    .where(sql`${projects.id} = ${projectId} OR ${projects.kind} = 'shared'`)
  const own = scope.find((p) => p.id === projectId)
  if (!own) return null
  const rows = await loadItems(
    db,
    and(
      inArray(
        items.projectId,
        scope.map((p) => p.id),
      ),
      eq(items.space, 'skills'),
      eq(items.lifecycle, 'active'),
    ),
  )
  const parsed: SkillRow[] = []
  for (const row of rows) {
    const meta = skillMetaOf(row.frontmatter)
    if (meta) parsed.push({ row, meta })
  }
  parsed.sort(byName)
  return {
    project: { id: own.id, slug: own.slug, kind: own.kind },
    own: parsed.filter((s) => s.row.projectId === projectId),
    shared: own.kind === 'shared' ? [] : parsed.filter((s) => s.row.projectId !== projectId),
    optional: own.kind === 'shared' ? [] : [...resolveProjectSettings(own.settings).skills.optional],
  }
}

/**
 * The active skills of a project (ADR-0044), by name: its own live skills, then the shared ones that are
 * required or switched on in `skills.optional`, without those an own skill of the same name hides. For
 * `_shared` itself: its own live skills. Read per call; nothing is cached, so a changed setting, role or
 * skill shows at once.
 */
export async function activeSkills(db: DbOrTx, projectId: string): Promise<ActiveSkill[]> {
  const scope = await loadSkillScope(db, projectId)
  if (!scope) return []
  const ownNames = new Set(scope.own.map((s) => s.meta.name))
  const optional = new Set(scope.optional)
  const out: ActiveSkill[] = scope.own.map((s) => ({ ...s, origin: 'project' as const }))
  for (const s of scope.shared) {
    if (ownNames.has(s.meta.name)) continue
    if (s.meta.required || optional.has(s.meta.name)) out.push({ ...s, origin: 'shared' })
  }
  return out.sort(byName)
}

/**
 * SQL over an `items` row aliased `i` that lives in `_shared`: true when it is a skill that is NOT active in
 * `projectId` (hidden by an own live skill of the same name, or optional and not named in the project's
 * `skills.optional`). The one SQL copy of the rule `activeSkills` applies in code; default search uses it to
 * leave such skills out, and a test holds the two together. They stay readable by handle.
 */
export const inactiveSharedSkill = (projectId: string): SQL => sql`(i.space = 'skills' AND (
  EXISTS (SELECT 1 FROM items o
           WHERE o.project_id = ${projectId} AND o.space = 'skills' AND o.lifecycle <> 'archived'
             AND o.frontmatter->>'name' = i.frontmatter->>'name')
  OR NOT (coalesce(i.frontmatter->'required', 'false'::jsonb) = 'true'::jsonb
          OR coalesce((SELECT p.settings->'skills'->'optional' FROM projects p WHERE p.id = ${projectId}),
                      '[]'::jsonb) ? (i.frontmatter->>'name'))))`

/** The ids of the live `_shared` skills that are not active in `projectId` (none for `_shared` itself). */
export async function inactiveSharedSkillIds(db: DbOrTx, projectId: string): Promise<string[]> {
  const res = await db.execute<{ id: string }>(sql`
    SELECT i.id FROM items i JOIN projects sp ON sp.id = i.project_id
     WHERE sp.kind = 'shared' AND sp.id <> ${projectId} AND i.lifecycle = 'active'
       AND ${inactiveSharedSkill(projectId)}
     ORDER BY i.number`)
  return res.rows.map((r) => r.id)
}

/**
 * `GET /api/v1/projects/:slug/skills`: every live skill the project can see, own ones first, with what makes
 * a shared one active here. `canConfigure` is the caller's `settings.manage`.
 */
export async function skillCatalog(
  db: DbOrTx,
  projectId: string,
  canConfigure: boolean,
): Promise<SkillsResponse> {
  const scope = await loadSkillScope(db, projectId)
  if (!scope) throw new ApiError('not_found', { message: 'No such project.' })
  const view = viewOf(scope.project)
  const isShared = scope.project.kind === 'shared'
  const ownByName = new Map(scope.own.map((s) => [s.meta.name, s]))
  const optional = new Set(scope.optional)
  const entry = (s: SkillRow, origin: 'project' | 'shared'): SkillCatalogEntry => {
    const hider = origin === 'shared' ? ownByName.get(s.meta.name) : undefined
    // inside `_shared` the flag is the skill's own; a project's own skill never carries one
    const required = (origin === 'shared' || isShared) && s.meta.required
    const enabled = origin === 'shared' && !s.meta.required && optional.has(s.meta.name)
    return {
      item: summaryJson(s.row, view),
      name: s.meta.name,
      description: s.meta.description,
      origin,
      required,
      enabled,
      active: origin === 'project' || (!hider && (required || enabled)),
      hidden_by: hider ? handleOf(hider.row, view) : null,
    }
  }
  return {
    skills: [...scope.own.map((s) => entry(s, 'project')), ...scope.shared.map((s) => entry(s, 'shared'))],
    optional: normaliseOptional(scope.optional),
    can_configure: canConfigure && !isShared,
  }
}
