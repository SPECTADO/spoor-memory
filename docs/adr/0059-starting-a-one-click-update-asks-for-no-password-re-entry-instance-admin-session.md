---
spoor_id: 437e1f60-0d79-4de9-89d6-e9a29302ffb8
adr: 59
title: "Starting a one-click update asks for no password re-entry: instance-admin session cookie and Origin check only"
status: proposed
date: 2026-11-29
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m108]
tags: [one-click-update, auth, security]
anchors: [packages/server/src/modules/update/index.ts, docs/design/auth-and-security.md]
---
# Starting a one-click update asks for no password re-entry: instance-admin session cookie and Origin check only

## Context
A full restore asks for the admin's password and a typed phrase because it destroys data. An update is also disruptive, since it causes downtime and runs a forward-only migration. The question was whether starting an update needs the same re-authentication.

## Decision
We will start updates with an instance-admin session cookie behind the existing Origin check, with no new permission and no password re-entry. The request body carries only the version the admin saw, and it must match the newest release the server's update check knows, or the server returns `stale_version`. The updater independently refuses anything other than a newer official release of its repository.

## Consequences
- Updates stay low-friction for the admin, with no password or typed phrase.
- Trade-off: a stolen instance-admin session can cause an update's downtime and a migration that is not undone automatically. Nothing else is reachable this way, and the note accepts this for an opt-in feature.
- Bearer tokens and MCP clients cannot reach the update route.
- Every update start is audited as `instance.update_start` with the admin's identity.

## Alternatives considered
- Password plus typed phrase, as for restore. Rejected because it adds friction to an action whose target the caller cannot choose.
