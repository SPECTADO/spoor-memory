---
spoor_id: 22bbd00b-7c1f-4c67-ae54-3b2580dbe56d
adr: 45
title: Skills reach agents through the MCP skills extension, with a digest listing plus spoor_get as the fallback; the AGENTS.md block stays and no skill files are written to repos
status: proposed
date: 2026-11-28
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m72]
tags: [skills, mcp, v0-9]
anchors: [packages/server/src/modules/search/digest.ts, packages/server/src/modules/mcp/server.ts, packages/shared/src/agents-md.ts]
---
# Skills reach agents through the MCP skills extension, with a digest listing plus spoor_get as the fallback; the AGENTS.md block stays and no skill files are written to repos

## Context
Capable clients that support the MCP skills extension can fetch skills from a DB-backed source that covers project skills and `_shared` skills. Other clients, including API-key logins, `claude -p`, the Agent SDK, Codex, Cursor, and Gemini CLI, do not get MCP skills, and MCP skills cannot yet replace the AGENTS.md block, hooks, or server instructions. Skills are human-approved instructions with the same trust tier as Library, while all other team data stays framed as data, not instructions.

## Decision
We will serve skills through the MCP skills extension to capable clients, and through a skills tier in the digest to all other clients, which read skill bodies by handle. We keep the AGENTS.md block, hooks, and server instructions, and we will not write skill files into repositories. No new MCP tool is added, so the tools/list budget (ADR-0024) is unchanged.

## Consequences
- Capable clients receive skills natively through `skills/list`, `skills/get`, and `skill://<name>/SKILL.md` resources.
- Other clients see skill names and descriptions in the digest and load bodies on demand, without a new tool.
- Trade-off: the AGENTS.md block, hooks, and server instructions stay, so skill guidance is delivered through overlapping mechanisms until MCP skills can replace them.
- Trade-off: non-capable clients need an extra read to get each skill body.
- Committed repository files contain no server-authored text.

## Alternatives considered
- The CLI writes `.claude/skills/<name>/SKILL.md` into repositories. Rejected: it commits server-authored text to repos, conflicts with review rule S4, and is much more work.
- No fallback for non-capable clients. Rejected.
