---
spoor_id: 9e2d0d07-6971-4e23-afe3-c3cd7caa7210
adr: 58
title: One-click update works only while the service runs the `:latest` image tag; a pin turns it off
status: proposed
date: 2026-11-29
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m107]
tags: [one-click-update, updater, deployment]
anchors: [packages/server/src/updater/checks.ts, docker-compose.yml, docs/operations.md]
---
# One-click update works only while the service runs the `:latest` image tag; a pin turns it off

## Context
The updater replaces the container but does not edit `docker-compose.yml` or `.env`, which is a stated non-goal. If `SPOOR_IMAGE` is pinned to a version tag, the compose file keeps naming the old version after an update, and the next `docker compose up -d` would silently restore the old image on a migrated database.

## Decision
We will have preflight refuse one-click update unless the container runs `<repo>:latest` of the configured repository. The updater moves the local `:latest` to the installed release and sets `com.docker.compose.image` to the new image id, so compose, tag, and container agree. Setting `SPOOR_IMAGE` back to a version tag is the supported way to turn one-click update off.

## Consequences
- The docs move from "pin a version tag in production" to "pin, or use `:latest` if you enable one-click update."
- The schema-newer guard covers the main risk of a floating tag, an older image starting on a newer schema.
- Trade-off: a manual `docker compose pull` on `:latest` installs the newest release without a backup from Spoor.
- Trade-off: operators who want version pinning cannot use one-click update.

## Alternatives considered
- Rewriting `.env` or the compose file from the updater: needs a host path mount and write access to operator files.
- Supporting `x.y` tags or digests: has the same drift problem.
