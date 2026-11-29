---
spoor_id: b48d1994-8164-47b5-afef-c6c4773d0413
adr: 61
title: "Schema-newer guard: a server on a database migrated by a newer Spoor writes nothing and stays up with a help page"
status: proposed
date: 2026-11-29
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m110]
tags: [one-click-update, migrations, startup]
anchors: [packages/server/src/db/migrate.ts, packages/server/src/app.ts, docs/operations.md]
---
# Schema-newer guard: a server on a database migrated by a newer Spoor writes nothing and stays up with a help page

## Context
Migrations are forward-only. Before 0.9, an older image started on a newer database ran silently, because the migrator applies nothing. One-click update can roll back to the old container after the new version has already migrated the database. A restart loop would hide the reason for the failure.

## Decision
We will make `runMigrations` in `packages/server/src/db/migrate.ts` throw `SchemaNewerError` before any write whenever the database holds a migration newer than the newest one the image ships. The process stays up but writes nothing. `/healthz` returns 503 `unhealthy` with `checks.schema: "newer"`, `/api/*` and `/p/*` return 503 `schema_newer`, and every other path serves a static help page.

## Consequences
- Rollbacks onto 0.9.0 or later are protected, which covers every one-click update.
- The help page gives two ways out: start the newer image again, or load the `pre-update` backup into an emptied database by hand (`docs/operations.md`, entry 7).
- `/healthz` reports `unhealthy` rather than `starting`, so the updater does not read the state as a running migration.
- Trade-off: the built-in restore is unavailable in this state, so recovery is manual.
- Automatic database restore after a failed migration is a non-goal.
