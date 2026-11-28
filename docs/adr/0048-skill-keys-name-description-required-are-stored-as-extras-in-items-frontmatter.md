---
spoor_id: 082c9761-d867-45bc-af97-7a92891ce813
adr: 48
title: Skill keys (name, description, required) are stored as extras in items.frontmatter and travel in the REST `extra` field; DB check and unique index read the jsonb
status: proposed
date: 2026-11-28
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m78]
tags: [skills, v0-9]
anchors: [packages/server/src/modules/items/skills.ts, packages/shared/src/frontmatter.ts, packages/server/src/db/schema.ts]
---
# Skill keys (name, description, required) are stored as extras in items.frontmatter and travel in the REST `extra` field; DB check and unique index read the jsonb

## Context
Skill metadata must be validated and preserved through revisions, export, import, and REST responses. Dedicated columns would need a migration and changes to every snapshot and export path. Other extra keys, such as `deciders`, already live in `items.frontmatter`, so skill keys can follow the same route. Database checks and a unique index read the same jsonb, so the rules also hold at the storage layer.

## Decision
We will store `name`, `description`, and `required` as extra keys in `items.frontmatter` and send them inside the REST `extra` field. A new skill's slug is derived from its name, and slugs do not change on rename.

## Consequences
- Revisions, export, import, and `ItemJson.extra` carry skill keys with no new column. The shape check and unique index are enforced in the database (`packages/server/src/db/schema.ts`).
- Validation is shared: `skillFrontmatter` (`packages/shared/src/frontmatter.ts`) and `cleanSkillExtras` (`packages/server/src/modules/items/skills.ts`).
- Trade-off: a restore returns 409 `already_exists` while another live skill holds the name, and PATCH `extra` replaces the whole key set.
- Trade-off: REST refuses `required: true` on a project's own skill. Import keeps the key as written, so a restored `_shared` copy loses nothing.
- The library and skills form one human-only side for wikilink edge rules (SPL01/SPL02, migration 0012).

## Alternatives considered
- Dedicated columns such as `skill_name`: needs a migration and changes to every snapshot and export path, for no gain.
- Top-level REST fields `name` and `description`: adds a second input path next to `extra`.
