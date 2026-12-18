---
spoor_id: 42eb3be8-c25c-46e9-b5f9-6dfb1f14303d
adr: 87
title: "2FA: TOTP and passkeys; passkeys sign in without a password or as second factor; instance policy off/admins/all; TOTP needs SPOOR_SECRETS_KEY"
status: accepted
date: 2026-12-17
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m168]
tags: [security, auth, 2fa, passkey]
anchors: [packages/server/src/modules/auth/**, docs/design/two-factor.md]
---
# 2FA: TOTP and passkeys; passkeys sign in without a password or as second factor; instance policy off/admins/all; TOTP needs SPOOR_SECRETS_KEY

## Context
The owner agreed to add two-factor authentication for sign-in. TOTP secrets are sealed under `SPOOR_SECRETS_KEY`, so TOTP cannot be enabled without that key. Passkeys work without the key but need https with a domain, or localhost. Password reset does not bypass 2FA.

## Decision
We will support TOTP and passkeys as second factors and as sign-in methods. 2FA is voluntary for users, and an instance admin can set the policy to off, admins, or all. A passkey with user verification completes sign-in by itself. Otherwise, after a password, the second step is TOTP, a passkey, or a recovery code. WebAuthn uses @simplewebauthn 14.2.0, and TOTP uses node:crypto.

## Consequences
- Users can sign in with a passkey and no password, and an admin can require 2FA for everyone or only for admins.
- Trade-off: TOTP is unavailable unless `SPOOR_SECRETS_KEY` is set, and passkeys need https with a domain or localhost.
- Trade-off: a full restore does not bring back removed factors.
- An instance admin can remove a user's 2FA, and a container command covers the case of the last admin.
- Raising the policy needs 2FA on the admin's own account; lowering it needs the admin's password and second factor again (decided by the owner on 2026-12-18), so a stolen admin session alone cannot switch the requirement off.
- API tokens, MCP, and the CLI are unchanged.

## Alternatives considered
- Passkey only as a second factor
- Passkey only as passwordless sign-in
- No instance policy
- Mandatory 2FA for admins
- Plain-text TOTP secrets
- An auto-generated key file, which would need its own backup
