---
spoor_id: c6e685b0-5525-4044-a21a-92773bfeaf77
adr: 86
title: SonarCloud findings are fixed in code; intended ones get an inline NOSONAR with rule and reason, never a project-wide exclusion
status: accepted
date: 2026-12-17
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m165]
tags: [sonarcloud, code-quality]
anchors: [packages/shared/src/sort.ts, packages/shared/src/strings.ts, .sonarcloud.properties]
---
# SonarCloud findings are fixed in code; intended ones get an inline NOSONAR with rule and reason, never a project-wide exclusion

## Context
The goal on main is an A rating for security and reliability in SonarCloud. Several sorted lists feed hashes, archives and committed files, so their order must not depend on the locale. Automatic analysis does not measure coverage, so the project has no coverage badge.

## Decision
We will fix SonarCloud findings in code, using `compareStrings` from `@spoor/shared` for sorting (`packages/shared/src/sort.ts`) and `trimEndChar`/`trimChar` for trimming (`packages/shared/src/strings.ts`). Where a finding is intended, we will add an inline `NOSONAR` comment that names the rule and the reason. We will not use project-wide exclusions.

## Consequences
- Sort order is defined by UTF-16 code units, so hashes, archives and committed files do not change with the locale.
- Raw bidi characters are written as `\u` escapes, so they are visible in source review.
- Trade-off: code-unit order is not the locale-aware order that `localeCompare` would give, which may surprise contributors.
- Trade-off: each intended finding needs its own inline suppression, so suppressions must be maintained at each site.

## Alternatives considered
- `localeCompare` for sorting: rejected because the sorted lists must not depend on the locale.
- Project-wide rule exclusions: rejected in favor of inline `NOSONAR` comments.
- Regex trims such as `/x+$/`: rejected in favor of `trimEndChar`/`trimChar` (rule S8786).
