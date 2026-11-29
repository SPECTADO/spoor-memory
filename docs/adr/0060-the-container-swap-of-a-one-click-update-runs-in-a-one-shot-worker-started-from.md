---
spoor_id: 4e2da0b7-09bf-428c-ad66-0ed0548a77a5
adr: 60
title: The container swap of a one-click update runs in a one-shot worker started from the NEW image
status: proposed
date: 2026-11-29
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m109]
tags: [one-click-update, updater, docker]
anchors: [packages/server/src/updater/worker.ts, packages/server/src/updater/server.ts]
---
# The container swap of a one-click update runs in a one-shot worker started from the NEW image

## Context
The code that recreates the container (building the create body from inspect output, rollback, and the health wait) is the riskiest part of a one-click update. It runs in the installed, old updater, so a bug there would stay in every installation, and releasing a fix would not help because the release is installed by that same code. A version check in the server was rejected because the server that would perform it is also the old one.

## Decision
We will limit the long-lived updater to preflight, pull, and launch. `apply` starts a one-shot worker container from the pulled image (`node dist/updater.js worker <update_id>`), and the worker performs the swap, the health wait, the rollback, and, after success, the refresh of the updater container itself. Before every step, the state file `/state/update-state.json` is written by one writer at a time. The server refuses any updater whose `protocol` it does not speak (`updater_outdated`).

## Consequences
- A bug in swap or rollback logic is fixed by the next release.
- A dead worker is resumed by the updater at most twice, then marked `stuck`; it is never rolled back blindly.
- Trade-off: the worker is as trusted as the image that will serve the instance.
- Trade-off: if the worker dies while replacing the updater, no updater runs until `docker compose up -d` is run (see operations.md 7).

## Alternatives considered
- A `MIN_UPDATER_VERSION` check in the server. Rejected, because the server that would check it is the old one.
