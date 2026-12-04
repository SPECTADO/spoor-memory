---
spoor_id: 38177a92-edbd-4778-988b-0e07bf9fe1f4
adr: 78
title: 0.11 live reporter sends wire v:2 only when .claude/settings.json has the 0.11 SubagentStart and PostToolUse reporter groups
status: proposed
date: 2026-12-05
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m147]
tags: [live, v0-11]
anchors: [packages/cli/src/cmd/live.ts, packages/server/src/modules/live/service.ts]
---
# 0.11 live reporter sends wire v:2 only when .claude/settings.json has the 0.11 SubagentStart and PostToolUse reporter groups

## Context
The CLI and the committed hook block are upgraded separately. An upgraded CLI running under 0.10 hooks would send v:2 PreToolUse and prompt events, so the server's `timeline` marker would be true and the page would draw a partial timeline instead of asking for `spoor init`.

## Decision
We will have `liveWireVersion` also check `timelineHooksInstalled(root)`, so v:2 is sent only when `.claude/settings.json` has the 0.11 SubagentStart and PostToolUse reporter groups.

## Consequences
- The server's `timeline` marker matches what the hooks actually report, so the page no longer draws a partial timeline on upgraded CLIs with old hooks.
- Projects that have not run `spoor init` since upgrading fall back to the prior wire format and get the `spoor init` prompt.
- Trade-off: `liveWireVersion` now reads project settings on each check, adding a small amount of work to that path.
- Follow-up: the same fix branch also covers three related changes: a nested Agent call's `tool_end` stores the caller's `agent.parent_id` as the row's `agent_id`, stats counters are summed as bigint, and `stats.errors` counts only failed Spoor calls.
