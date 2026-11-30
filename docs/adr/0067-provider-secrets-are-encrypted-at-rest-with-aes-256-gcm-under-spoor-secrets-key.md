---
spoor_id: acdbce55-3056-4b58-a43c-3981de17a874
adr: 67
title: Provider secrets are encrypted at rest with AES-256-GCM under `SPOOR_SECRETS_KEY` and bound to their destination
status: accepted
date: 2026-11-30
deciders: [ladislav.soukup@gmail.com]
tags: [embedding, security, secrets]
anchors: [packages/server/src/lib/secrets.ts, packages/server/src/config.ts, packages/server/src/logger.ts, docs/design/embedding-providers.md, docs/design/auth-and-security.md]
---
# Provider secrets are encrypted at rest with AES-256-GCM under `SPOOR_SECRETS_KEY` and bound to their destination

## Context
In 0.10.0 instance admins configure embedding providers in the web UI, and the configuration is stored in the database
(ADR-0066). Until now every provider key lived in env and the rule was "keys are never written to the database"
(auth-and-security.md §12). Storing keys there exposes them to anyone who reads a dump, a backup bundle or the table, and
an admin session that can change a provider's URL could otherwise send a stored key to a host of its choosing. Several
app containers may share one database, and backups are kept for weeks, so key rotation must not break a replica or make
old backups unreadable. The decision was made by the owner, Ladislav Soukup, on 2026-11-30 (embedding-providers.md §9,
§19.1 B1, M5, M6).

## Decision
We will encrypt every stored provider secret with AES-256-GCM in `lib/secrets.ts` (`node:crypto` only):

- The key is `SPOOR_SECRETS_KEY` (or `_FILE`): random bytes, given as base64, base64url or hex of at least 32 bytes. A
  passphrase or a shorter value is a startup configuration error, because HKDF does not stretch passwords.
- The encryption key is HKDF-SHA256 of it (salt `spoor-secrets`, info `v1 aes-256-gcm`); a key id is HKDF with info
  `v1 kid` (8 bytes, base64url, 11 characters). Each ciphertext is `v1.<kid>.<iv>.<ciphertext+tag>` with a random 12-byte
  IV.
- The AAD binds the ciphertext to its use: `v1.<kid>|spoor:embedding_providers:<provider id>:<kind>:<origin>:secret`,
  with the `scheme://host:port` origin of the effective base URL. A URL or account change needs the key again (409
  `secret_rebind_required`).
- `SPOOR_SECRETS_KEY_PREVIOUS` (or `_FILE`) is read for rotation and old backups. Re-encryption to the current key is an
  explicit instance-admin step (compare-and-swap, under an advisory lock, audited), never a startup side effect.
- Without a key no secret can be stored; clearing one and env keys still work. An unreadable secret makes the provider
  `secret_unavailable`; it never fails startup, and the ciphertext is kept so the right key heals it.
- The key is never logged, returned or written to the database or backups; startup logs only whether it is set, its key
  id and whether a previous key is set. pino redacts `*.secret`, `*.api_key`, `*.apiKey`, `*.secret_enc` and
  `*.config.secret`.

## Consequences
- Admins can add OpenAI, OpenAI-compatible, Voyage, Cloudflare and Gemini keys in the UI without restarting, and a dump or
  backup alone does not reveal them.
- A stolen admin session cannot redirect a stored key to another host: the AAD and the rebind rule both refuse it.
- Operators have one more secret to keep, and must keep it with the backups made under it; a lost key means entering the
  provider keys again.
- Only one previous key is read at a time: restoring a backup two rotations old needs that backup's key set as
  `SPOOR_SECRETS_KEY_PREVIOUS` for the restore.
- A changed `SPOOR_OLLAMA_URL` host or port under a stored key makes that key unreadable on purpose.

## Alternatives considered
- Keep keys in env only. Rejected: it defeats configuring providers in the UI, and every change needs a restart.
- Store keys in plain text, protected only by database access. Rejected: dumps and backups are copied off the host.
- Derive the key from a passphrase (scrypt or argon2). Rejected: it adds a cost parameter and a salt to manage, and a
  random key is as easy to generate (`openssl rand -base64 32`).
- Re-encrypt automatically at startup. Rejected: with several replicas, one on the new key would re-encrypt rows that the
  others, still on the old key, can no longer read.
- Bind the ciphertext only to the provider id. Rejected: a URL change would then send the stored key to a new host.
