---
spoor_id: 171fca2c-f78a-45ae-94ce-d8891407182c
adr: 49
title: "Skills delivery: digest Skills tier takes at most 15 % off the top; MCP skills extension serves one deterministic SKILL.md per active skill"
status: proposed
date: 2026-11-28
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m81]
tags: [skills, mcp, digest]
anchors: [packages/server/src/modules/mcp/skills.ts, packages/server/src/modules/search/digest.ts, packages/server/src/modules/mcp/tools.ts]
---
# Skills delivery: digest Skills tier takes at most 15 % off the top; MCP skills extension serves one deterministic SKILL.md per active skill

## Context
Skills must reach agents through the session digest and through MCP clients. The digest has fixed tier shares, and projects without skills must keep byte-identical digests, so a skills section cannot change existing shares. Counting skills inside the 65 % early-tier limit would drop decisions to roughly 5–10 % in the worst case. MCP hosts poll the skill listing calls, so logging them would add noise.

## Decision
We will render a `skills` digest tier after the Library and before Pinned, capped at 15 % of available space and taken off the top before the other tiers are capped. We will attach a DB-backed `SkillsExtension` (`packages/server/src/modules/mcp/skills.ts`) to every MCP server in both lanes, serving one deterministic `SKILL.md` per active skill.

## Consequences
- Projects without skills keep a byte-identical digest.
- `listResources` lets clients without the extension see skills as plain resources.
- `spoor_get` tells the agent to follow active skills and to treat shared skills that are inactive in the project as reference only. The follow sentence now starts within the first 512 characters of the instructions.
- Trade-off: when skills are present, the space left for the other digest tiers shrinks by up to 15 %.
- Trade-off: only `resources/read` of a skill file is written to the request log. `skills/list`, `skills/get` and `resources/list` are not logged, so listing activity is not audited.

## Alternatives considered
- Count skills inside the 65 % early-tier limit. Rejected because decisions would drop to about 5–10 % in the worst case.
- Lower the pinned and decisions shares. Rejected because it changes the digests of projects without skills.
