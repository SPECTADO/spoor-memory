---
spoor_id: d7ed4466-a9ec-4bb8-afcb-6bf0e7175ac2
adr: 52
title: 'Library pages and skills never form a "possible duplicate" pair: the create keeps the near_duplicate warning but writes no duplicate_pairs row, and readers filter human-only spaces'
status: proposed
date: 2026-11-28
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m84]
tags: [skills, library, review, v0-9]
anchors: [packages/server/src/modules/items/service.ts, packages/server/src/modules/jobs/review.ts]
---
# Library pages and skills never form a "possible duplicate" pair: the create keeps the near_duplicate warning but writes no duplicate_pairs row, and readers filter human-only spaces

## Context
Library pages and skills are human-only spaces, which ADR-0014 and ADR-0044 keep out of the review queue. The web UI already hides the skip-check box for skills. Creating an item in these spaces still raises a `near_duplicate` warning, but previously library page pairs were recorded and listed for review.

## Decision
We will skip the `duplicate_pairs` insert for items in human-only spaces in `ItemService.create` (`packages/server/src/modules/items/service.ts`), and the review queue and projects `review_total` will filter those spaces out (`packages/server/src/modules/jobs/review.ts`).

## Consequences
- Trade-off: Library pairs recorded before 0.9 are no longer listed or counted in review, which changes library behaviour.
- Duplicate checks in human-only spaces still warn at creation through `near_duplicate`, but no pair is stored for later review.
- The review queue and its counts cover only the spaces that ADR-0014 and ADR-0044 allow.
- Trade-off: The note does not say whether existing pre-0.9 library pair rows should be cleaned up or left in place.
