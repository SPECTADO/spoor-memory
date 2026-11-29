---
spoor_id: e3896a31-6025-4476-a447-8df2542b23cd
adr: 62
title: "Updater state file is read tolerantly and its format rules are frozen from 0.9.0: fields only added, new phases only open ones"
status: proposed
date: 2026-11-29
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m112]
tags: [one-click-update, updater]
anchors: [packages/server/src/updater/state.ts]
---
# Updater state file is read tolerantly and its format rules are frozen from 0.9.0: fields only added, new phases only open ones

## Context
During every update, `/state/update-state.json` is shared by two versions: the long-lived updater (old image) and the worker (new image). The reader that meets a newer file is always already-deployed code. A strict schema would blind the old updater mid-swap the first time a release adds a field or phase. It could then read a null run, lift maintenance, and never resume the dead worker.

## Decision
We use `format: 1` and freeze the schema in `packages/server/src/updater/state.ts`: fields may be added only as optional, and never removed, renamed, or retyped. Unknown fields are kept on the next write, limited to short scalars and short string lists. New phases may be added only as open ones, so any unrecognized phase reads as "swap under way". A present but unusable file is never treated as "no run"; `/v1/status` returns the envelope or a 500 `state_unreadable`.

## Consequences
- Easier: the old updater tolerates fields and phases from newer releases without a protocol bump.
- Trade-off: the schema can only grow. Removing or renaming a field would break readers that are already deployed and cannot be updated.
- Trade-off: unknown phases count as busy, so a misread state holds the update in progress instead of reporting it finished.
- The server's own `update-state.json` in the backup directory follows the same rule for `phase`, where unknown values read as `applying`.
- Follow-up: the owner still needs to confirm this decision.

## Alternatives considered
- Keeping `.strict()` on read and bumping a protocol number. Rejected, because the old reader cannot learn what the new number means.
- Stripping unknown keys on write. Rejected, because the old updater's write of the resume count would drop the new worker's fields.
