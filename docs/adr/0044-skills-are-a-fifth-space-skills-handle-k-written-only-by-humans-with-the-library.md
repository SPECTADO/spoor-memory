---
spoor_id: e7bdcb15-4ee0-43a5-b062-b5094c71739b
adr: 44
title: Skills are a fifth space `skills` (handle K), written only by humans with the library right, at project level and org-wide through _shared
status: proposed
date: 2026-11-28
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m71]
tags: [skills, v0-9]
anchors: [packages/shared/src/spaces.ts, packages/shared/src/frontmatter.ts, packages/server/src/db/schema.ts]
---
# Skills are a fifth space `skills` (handle K), written only by humans with the library right, at project level and org-wide through _shared

## Context
Skills use the agentskills.io format: a `name` (1 to 64 characters, a-z, 0-9, hyphens), a `description` (1 to 1024 characters), and a SKILL.md body. Each skill is a single document with no bundled files, as ADR-0020 still requires. Library already restricts writes to humans (ADR-0014), so skills need the same rule. A separate table or module would lose revisions, search, export, backup, and audit.

## Decision
We will add `skills` as a fifth space next to memories, decisions, docs, and library, with handle `K<n>` and shared form `S:K<n>`. Writes are human-only, gated by the same right as Library. At instance level, skills live in the existing `_shared` project and need no separate admin store.

## Consequences
- Skills reuse existing revisions, search, export, backup, and audit without new infrastructure.
- Skills are never stale, pinned, mirrored, or placed in the review queue, matching Library.
- A project skill hides a shared skill with the same name.
- Trade-off: skills cannot bundle scripts or other files, so any skill that needs them is out of scope.
- Trade-off: agents and tokens cannot create or edit skills, so every change needs a human session.
- Implementation touches `packages/shared/src/spaces.ts`, `packages/shared/src/frontmatter.ts`, and `packages/server/src/db/schema.ts`.

## Alternatives considered
- A `kind: skill` page type inside Library: cheapest, but skills and guides would share one list.
- A separate table or module: loses revisions, search, export, backup, and audit.
- A separate `skills_editor` right.
- Restricting skill writes to admins only.
