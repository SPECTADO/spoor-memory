---
spoor_id: fc811504-7020-457f-8086-3c1bafd1b6a5
adr: 84
title: "Writes are scanned for credentials: MCP writes are refused by default, web, push and import writes are saved with a warning (write_guard.secrets)"
status: proposed
date: 2026-12-11
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m161]
tags: [security, write-path]
anchors: [packages/shared/src/secrets.ts, packages/server/src/modules/items/secret-guard.ts, docs/design/auth-and-security.md]
---
# Writes are scanned for credentials: MCP writes are refused by default, web, push and import writes are saved with a warning (write_guard.secrets)

## Context
Team memory flows into the repo mirror, exports, and other agents' context, so a stored credential spreads to all of them. Hindsight has a regex "Memory Defense" and Spoor had no equivalent. The scan must avoid false positives, so it only matches high-precision, full-shape credential patterns.

## Decision
We will scan writes with a pure secret scanner in `packages/shared/src/secrets.ts`, enforced at the `insertNew` and `writeContent` write primitives. The project setting `write_guard.secrets` takes `off`, `warn`, or `block`. With the setting unset, MCP writes are refused and every other path warns.

## Consequences
- Trade-off: Only full-shape patterns are matched, so credentials in other formats pass unchecked.
- Trade-off: Under `block`, push and import still only warn, so a credential in those paths is saved.
- Blocked writes are checked before the embedding call, so they cost no embedding work.
- The audit row `item.secret_guard` records labels and field names, never the matched value.
- Follow-up: The owner must confirm the proposed defaults. Open questions cover whether `block` should also refuse pushed files, whether a proposal should obey the stricter of its two projects' settings, and whether URLs with passwords on localhost should be flagged.

## Alternatives considered
- Redaction mode, deferred to later.
- Retro-scan of already stored items, deferred to later.
- Entropy, Luhn, SSN, and e-mail checks, rejected because of false positives.
- Blocking push and import, rejected because a refused file would leave the mirror out of step.
