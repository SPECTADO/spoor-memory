---
spoor_id: a6f7bfe8-0ee0-410e-9c34-bfdbfc83b24d
adr: 85
title: The same-text refusal of MCP creates runs in SQL inside the create transaction under the project row lock, with no vector
status: proposed
date: 2026-12-11
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m162]
tags: [dedupe, write-path]
anchors: [packages/server/src/modules/items/service.ts, packages/server/src/db/same-text.ts, docs/design/search-and-digest.md]
---
# The same-text refusal of MCP creates runs in SQL inside the create transaction under the project row lock, with no vector

## Context
`dedupe()` ran before, and outside, the insert transaction, and it judged "same text" from the nearest vectors. Two parallel creates of the same text could therefore both be saved. During an embedding outage, an exact copy was saved with "duplicate check skipped". Creates are already serialised per project by the lock that `allocate()` takes, and ADR-0012 fixes the lock order.

## Decision
We will check for same text in SQL inside the create transaction, after locking the project row, in block mode (MCP) and outside the decisions space. The vector check before the transaction stays as a fast path.

## Consequences
- Parallel creates of identical text can no longer both be saved, and exact duplicates are caught even when embeddings are unavailable.
- "Same" has one definition in `packages/server/src/db/same-text.ts`, and migration 0023 adds the expression index `items_same_text_idx` to back the lookup.
- Trade-off: the new index changed row order in the restore's bulk delete and exposed an order-dependent failure in the edge scope trigger. The restore now deletes the project's edges first.
- Follow-up: items saved during an outage are not re-checked later. A late near-duplicate pass needs a marker column and a bounded job step, and it is not yet built.
- Follow-up: deleting a whole project may carry the same latent ordering risk. This has not been checked.

## Alternatives considered
- `pg_advisory_xact_lock`: rejected because creates are already serialised per project.
- A stored hash column: rejected because it would need to be kept in sync with the item text.
