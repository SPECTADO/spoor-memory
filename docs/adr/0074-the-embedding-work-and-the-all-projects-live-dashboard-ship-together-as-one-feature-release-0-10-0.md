---
spoor_id: 14b7c02c-784f-4392-8c6c-e598649b06e3
adr: 74
title: The embedding work and the all-projects live dashboard ship together as one feature release, 0.10.0
status: accepted
date: 2026-11-30
deciders: [ladislav.soukup@gmail.com]
tags: [release, embedding, live, upgrade]
anchors: [CHANGELOG.md, package.json, docs/operations.md, docs/design/embedding-providers.md]
supersedes: ADR-0064
---
# The embedding work and the all-projects live dashboard ship together as one feature release, 0.10.0

## Context
Users reported that Ollama embeddings stay pending forever. The cause was a head-of-line block in `embed-pending`
(embedding-providers.md §2), and it could have gone out alone as a 0.9.2 patch. The same work also makes embedding
providers configurable in the database (ADR-0066 to ADR-0073), adds an embedding queue with per-chunk state
(ADR-0075, ADR-0065), and adds an all-projects live dashboard (§21). Together that is two migrations (0014 adds the
chunk queue columns and indexes, 0015 adds the provider tables), a new optional secret (`SPOOR_SECRETS_KEY`), a
changed compose default (`SPOOR_EMBEDDING_DEFAULT` without `:-local`), and new outbound effects (Ollama auto-pull).
The queue fix needs migration 0014 too, so a patch release would still carry a one-way migration.

ADR-0064 drafted this decision from memory m125 as "proposed"; this ADR supersedes that draft. The owner, Ladislav Soukup, settled it on 2026-11-30
(embedding-providers.md §20 Q1). This ADR is the accepted record. The same answers also settled the scope questions
listed under Decision.

## Decision
We will ship everything in one minor release, **0.10.0**. There is no 0.9.2 and no separate fix release ahead of it.

- **Contents.** The release has the queue fix, the providers and models in the database with the admin page, secrets
  at rest, Spoor-managed Ollama, the new providers (Cloudflare Workers AI, Gemini, OpenAI-compatible), the
  observability (Status page, project list, Failures), and the all-projects live dashboard (`/live`, `GET /api/v1/live`).
- **Versions.** The five package.json files (root, server, web, shared, cli) all go to 0.10.0, so the image and the npm
  CLI stay on one version (ADR-0013).
- **Upgrades from 0.9.1 need no action** (embedding-providers.md §14). The seed step recreates the env providers and
  models with the same tags and prompts, so no project re-embeds. The only new outbound effect is the Ollama auto-pull
  of an enabled model that is missing, and the upgrade notes say how to turn it off.
- **Scope answers (§20):**
  - Cloudflare and Gemini have no env variables in this release; they are configured in the admin UI only.
  - A changed Ollama digest stops embedding that tag until an admin accepts the new weights or moves the projects.
  - Every enabled model is offered to project admins. There is no per-model "offered to projects" flag.

## Consequences
- The queue fix reaches users only with the full release. Operators who only wanted the fix also get the new
  migrations and the new admin page. The upgrade itself needs no action, and env-configured instances keep their
  vectors.
- A minor version marks the one-way migrations. Rolling back to 0.9.1 means restoring the `pre-update` or manual
  backup. The schema-newer guard (ADR-0061) refuses writes from a 0.9.1 image on a 0.10 database.
- Archives exported from 0.10.0 with a pinned model are refused by a 0.9.1 importer. Archives without a pinned model
  still import there.
- The CHANGELOG has a single `[0.10.0] - 2026-11-30` section with upgrade notes, and operations.md §7 has "Upgrading
  to 0.10".
- One release means one gate: the full test suites, e2e, and the manual provider checks of embedding-providers.md §15
  all run once, for everything together.

## Alternatives considered
- **A 0.9.2 patch with the queue fix only, then 0.10.0 later.** Rejected by the owner. The fix needs migration 0014
  either way. It would also have meant writing and testing the queue twice: once against the env-only registry, then
  again against the database registry.
- **Hold the live dashboard for a later release.** Rejected. It is small, needs no migration, and the owner wanted it
  in this release.
- **Call it 1.0.0.** Not considered seriously. The API stays `/api/v1`, and nothing breaks for clients.
