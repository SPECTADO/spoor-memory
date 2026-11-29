---
spoor_id: ecd0480d-5720-4f4e-b525-d45e82b8f440
adr: 57
title: "One-click update: the Docker socket lives only in an optional `updater` sidecar, never in the app"
status: proposed
date: 2026-11-29
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m106]
tags: [one-click-update, updater, security, docker]
anchors: [docker-compose.yml, packages/server/src/updater/, packages/server/src/modules/update/, docs/operations.md]
---
# One-click update: the Docker socket lives only in an optional `updater` sidecar, never in the app

## Context
Installing a new release means replacing the app container, which requires the Docker socket. Whoever can write to the socket is root on the host. The app serves the network, parses uploads, and carries every dependency, so it is the most exposed component. One-click update was requested for 0.9.

## Decision
We will keep the Docker socket out of `app`. An optional `updater` service (compose profile `updater`, off by default, in `packages/server/src/updater/`) holds it, imports no server module, publishes no port, and accepts only requests authenticated with `SPOOR_UPDATER_SECRET`. Its permitted actions are fixed by its own configuration: pull one `<repo>:<x.y.z>` image, verify the digest and version label, and replace the single container of one service, never downgrading. The server takes a `pre-update` backup first and cancels the update if that fails.

## Consequences
- A compromised `app` can only trigger an update to a newer official release.
- The updater does not edit `docker-compose.yml` or `.env`, and its outcome survives restarts through `update-state.json`.
- Trade-off: a compromised `updater`, or a malicious image under the official name, means a compromised host for operators who enable the profile. Pulls are anonymous and no signature is checked.
- Trade-off: Docker Engine 25+ is required. Podman and rootless Docker are unsupported.
- Trade-off: old images stay on disk after updates.

## Alternatives considered
- Mounting the socket into `app`: any app bug becomes root on the host.
- A socket proxy with an API filter: still exposes container creation with arbitrary mounts.
- Watchtower-style automatic updates: no backup first, no version control by the admin; a non-goal.
- A host-side script or systemd unit: not one click, and nothing ships in the image.
