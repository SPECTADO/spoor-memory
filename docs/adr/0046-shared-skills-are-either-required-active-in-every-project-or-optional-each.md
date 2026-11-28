---
spoor_id: 5431c4da-da76-493a-9afa-1e296cea9393
adr: 46
title: Shared skills are either required (active in every project) or optional (each project admin switches them on)
status: proposed
date: 2026-11-28
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m73]
tags: [skills, v0-9]
anchors: [packages/shared/src/settings.ts, packages/shared/src/frontmatter.ts]
---
# Shared skills are either required (active in every project) or optional (each project admin switches them on)

## Context
Shared skills in `_shared` need a rule for which projects receive them. The note treats surprise injection of new skills into every project as undesirable. Project-owned skills are always active in their own project, so the required flag applies only to shared skills.

## Decision
We use a `required: true|false` frontmatter flag on shared skills. Required skills are delivered to every project, and optional skills are delivered only to projects that switch them on. New shared skills default to optional.

## Consequences
- Trade-off: optional skills are not delivered until a project opts in, so projects may miss them unless someone enables them.
- The opt-in is stored per project as `skills.optional`, a list of shared skill names, and a project admin changes it on the project's Skills page.
- Renaming a shared skill rewrites the stored names in project settings.
- An optional skill that is not switched on is left out of delivery but can still be read by handle.
- The `required` flag has no effect on a project's own skills, which are always active.
