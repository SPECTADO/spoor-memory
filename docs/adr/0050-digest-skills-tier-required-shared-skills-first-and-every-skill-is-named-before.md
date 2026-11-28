---
spoor_id: e6e35074-b432-45da-baaf-f2fcf50db072
adr: 50
title: "Digest Skills tier: required shared skills first, and every skill is named before any is described"
status: proposed
date: 2026-11-28
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m82]
tags: [skills, digest, v0-9]
anchors: [packages/server/src/modules/search/digest.ts, packages/server/src/modules/search/context.ts]
---
# Digest Skills tier: required shared skills first, and every skill is named before any is described

## Context
The 0.9 review found that required shared skills were the first cut from the digest Skills tier. That tier used own-first order, a 15 % cap, and full lines only. The digest is the only skill channel for clients without the MCP skills extension, so required skills were missing for those clients.

## Decision
We will order the Skills tier as required shared skills, then the project's own skills, then optional shared skills that were switched on, each listed by name (`skillPriority` in `packages/server/src/modules/search/context.ts`). When the full lines do not all fit, we will first give every skill a name-only line `K3 [skill] <name>` in order (`skillNameOnly` in `packages/server/src/modules/search/digest.ts`), then spend the remaining space on descriptions from the front.

## Consequences
- Required shared skills stay visible to clients that rely on the digest for skills.
- Every skill is named before any description is added, so more skills fit under tight budgets. Measured at budget 1500, about nine skills were named, with 22-character names.
- The roll-up counts only skills whose name did not fit.
- Trade-off: skills that receive only a name line have no description in the digest.
- The 15 % share (m81) is unchanged, so the change does not take space from other tiers.

## Alternatives considered
- Raising the Skills share: rejected because it starves other tiers.
- Own-first order with a reserved slot for required skills: rejected because it adds more rules for the same effect.
