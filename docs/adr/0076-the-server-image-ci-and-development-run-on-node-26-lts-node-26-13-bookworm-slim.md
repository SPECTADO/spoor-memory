---
spoor_id: 9a2252ce-41d6-4ef6-91e8-5e3456f1b2d2
adr: 76
title: The server image, CI and development run on Node 26 LTS (node:26.13-bookworm-slim); the published CLI keeps engines >=22
status: accepted
date: 2026-12-02
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m143]
tags: [node, docker, deployment, dependencies]
anchors: [Dockerfile, .nvmrc, docs/design/deployment.md]
---
# The server image, CI and development run on Node 26 LTS (node:26.13-bookworm-slim); the published CLI keeps engines >=22

## Context
Node 22 is in maintenance only and reaches end of life in April 2027. Node 26 has been Active LTS since October 2026 (EOL April 2029), and Node 24 is in maintenance (EOL April 2028). Node 26 is the last line under the two-majors-a-year schedule; from Node 27 onward, every annual major becomes LTS.

## Decision
We use `node:26.13-bookworm-slim`, pinned by digest to 26.13.1, for the server image, and set `.nvmrc` to 26 so CI and release jobs run on Node 26. The CLI published to npm keeps `engines: >=22`.

## Consequences
- Operators get Node 26 with the next image build.
- The image build runs `fetch-model.mjs`, so `docker build` checks that onnxruntime-node loads offline under N-API.
- Trade-off: Debian stays on bookworm. Moving to the default `26-slim` tag (trixie) is a separate change, because the PGDG apt repo for pg_dump 17 follows the codename.
- Users on Node 22 can keep installing and running the CLI until Node 22 reaches end of life.

## Alternatives considered
- Node 24: already in maintenance, so it would need another major bump within a year.
- Staying on Node 22 until April 2027: rejected.
- Digest 26.14.0 instead of 26.13.1: rejected. It was one day old with no security fixes, and the release-age rule in dependency-safety favours 26.13.1, which is the 2026-11-11 security release.
