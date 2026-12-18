# Two-factor authentication and passkeys

Status: implemented, 0.13.0 (2026-12-18). Brief agreed 2026-12-17 between the owner (Ladislav Soukup) and Claude.

## 1. Brief

**Goal.** A stolen or guessed password alone must not open a Spoor account, and a user can sign in without a password.

**In scope**
- Password login of a user with 2FA needs a second step: a one-time code (TOTP), a passkey or a recovery code. The
  session is created only after it. The state between the steps lives 5 minutes and unlocks nothing else.
- "Sign in with a passkey" without a password, always with user verification (biometrics or PIN).
- Attempts at the second step are limited; a TOTP code works once.
- Account page: TOTP with a QR code, several named passkeys, 10 single-use recovery codes (only hashes are stored).
- A change of 2FA needs the password and, when 2FA is on, a second factor. It signs out the other sessions and is audited.
- Instance policy: `off`, `admins` or `all`. A user the policy covers who has no 2FA reaches only its setup after login.
  An instance admin can turn the policy on only with 2FA on their own account.
- Lost device: an instance admin removes a user's 2FA; for the last admin there is a command in the server container.
- A password reset invite does not bypass 2FA.
- A full restore does not bring back removed passkeys or 2FA that was turned off.

**Constraints**
- TOTP needs `SPOOR_SECRETS_KEY`: the secret is encrypted at rest (ADR-0067). Passkeys work without it.
- Passkeys need https with a domain name, or `localhost`. They are bound to the host of `SPOOR_PUBLIC_URL`.

**Out of scope.** API tokens, MCP and the CLI (unchanged), SMS and e-mail codes, "trust this device", SSO.

**Done when** unit, integration and e2e tests are green, every new route has abuse tests, the migration is tested, and the
docs (this file, auth-and-security.md, api.md, data-model.md, operations, user guide, changelog, ADR) match the code.

The sections below are the design. The wire format is [`packages/shared/src/api/two-factor.ts`](../../packages/shared/src/api/two-factor.ts)
(schemas, types, limits) and `errors.ts` (codes); where this text and those files differ, the files win and this text is
corrected. "Code" below means a TOTP code or a recovery code.

## 2. Data model (migration 0025)

| table | holds | in dumps |
|---|---|---|
| `user_totp` | one row per user: `secret_enc`, `confirmed_at`, `last_step`; `pending_secret_enc`, `pending_expires_at` | yes |
| `user_passkeys` | `credential_id` (unique, base64url), `rp_id`, `public_key` (COSE), `counter`, `transports`, `device_type`, `backed_up`, `name`, `created_at`, `last_used_at` | yes |
| `user_recovery_codes` | `code_hash` = sha256 of the normalised code, `used_at` | yes |
| `auth_challenges` | `id_hash` = sha256 of the cookie value, `purpose`, `user_id`, `session_id_hash`, `webauthn_challenge`, `password_changed_at`, `attempts`, `expires_at` | no |
| `second_factor_locks` | `failures` in a row, `locked_until` | no |
| `sessions.reauth_at` | when this session last re-authenticated | no (sessions are not dumped) |

Every row with a user goes with the user (cascade). The last two tables join `DUMP_EXCLUDED_TABLE_DATA`
(`modules/backup/bundle.ts`).

- **2FA is on** = `user_totp.confirmed_at` is set, or the user has a row in `user_passkeys`. A TOTP that cannot be decrypted
  and a passkey of another host still count: 2FA is then on and that method does not work (it fails closed). A pending TOTP
  and recovery codes alone do not count. One SQL expression, used everywhere.
- **Pending TOTP.** A setup writes only the `pending_` pair, confirming moves it into `secret_enc`. So a user can change
  phones while the policy forbids removing the last factor: the old TOTP works until a code of the new one is right.
- **`rp_id`** is stored because a passkey works only for the host it was made for. After a change of `SPOOR_PUBLIC_URL` the
  server knows which passkeys are dead and does not offer them.
- **`auth_challenges.session_id_hash` has no foreign key.** The restore epilogue runs `TRUNCATE sessions, device_codes`, and
  Postgres refuses that for a referenced table. The value must equal the request's own session, so a dead session is no risk.

**Lock order.** Every transaction that changes factors, codes or the password of a user, and the one that creates a session
after a login, first locks the user row: changes `FOR UPDATE`, login `FOR SHARE`. This makes the checks "is 2FA on", "is this
the last factor", "fewer than 20 passkeys" and "the password is still the same" hold until the commit. Logins of one user share
that lock, so after it they take their rows in one order: challenge, factor, `second_factor_locks`, session. Two requests of the
same login would deadlock otherwise.

**Challenge rows.** The cookie is `__Host-spoor_challenge` over https, else `spoor_challenge`: 32 random bytes as base64url,
`HttpOnly; SameSite=Strict; Path=/; Max-Age=300`, `Secure` over https. Issuing a challenge deletes the row of the cookie the
request carried, so one browser has one flow at a time. The cookie is cleared when its flow ends, well or not.

| `purpose` | made by | bound to |
|---|---|---|
| `login_second_factor` | `POST /auth/login` | user, password state |
| `passkey_login` | `POST /auth/passkey/options` | nobody (`user_id` is null) |
| `passkey_register` | `POST /me/two-factor/passkeys/options` | user and session |
| `reauth` | `POST /me/two-factor/reauth/passkey/options` | user and session |

Every read names the purpose (and the user and session) in its `WHERE`, so a challenge of one flow is unknown in another.
Bounds: at most 10,000 `passkey_login` rows on the instance and 10 rows per user and purpose. An insert at the bound evicts the
oldest rows **of the same kind**, under an advisory lock as in the device flow; a flood of the public route can therefore push
out other logins without a password, never a pending second step.

`purge-ephemeral` also deletes expired `auth_challenges`, clears expired `pending_` pairs (and deletes the row when nothing
else is in it), and deletes `second_factor_locks` not updated for 30 days.

## 3. Login

```
password right, 2FA off ───────────────────────────────► session
password right, 2FA on ──► login_second_factor (5 min) ─► code or passkey right ─► session
                              │ wrong: attempts + 1          (at 5: challenge gone, start again)
passkey_login (5 min) ──────► passkey right ────────────► session
```

**Step one.** Unknown email, wrong password and disabled user stay exactly as they are today, dummy hash included. Only after
a right password does the server look at 2FA, so nothing about 2FA can be learned without it.

- 2FA off: the session is created in a transaction that holds the user row and checks again that the user is enabled, the
  password hash is the one just verified and 2FA is still off.
- 2FA on: the challenge is written by one statement, `INSERT … SELECT … FROM users WHERE id = $1 AND password_hash =
  $verified AND disabled_at IS NULL`, which copies `password_changed_at` in SQL. (A `Date` in between would cut it to
  milliseconds and the later comparison would fail; comparing with the challenge's `created_at` would miss a change that
  happens while the hash is computed.) An existing session of the browser is left alone until the second step succeeds.

`methods` in the answer lists what works now: `totp` when the secret decrypts, `passkey` when passkeys are available and one
has the current `rp_id`, `recovery_code` when one is unused. It can be empty.

**Step two**, for codes:

1. *Count first.* In its own transaction, which commits whatever happens next: `attempts + 1` on the challenge where it is
   live and `attempts < 5`, joined with the user (enabled, same `password_changed_at`), and one more failure in
   `second_factor_locks`. No challenge row: `challenge_expired`. User locked: `second_factor_locked`, nothing counted and the
   code not looked at. Counting before checking is what keeps parallel requests inside the limit.
2. *Check* the code (§4).
3. *Finish* in one transaction: lock the user row, `DELETE` the challenge `RETURNING`, which checks again enabled and
   `password_changed_at` (no row = the login is over, or somebody was faster), spend the code (the conditional update of §4),
   delete the lock row, delete the old session of the browser, create the new one. A code that cannot be spent rolls all of it
   back, so the challenge stays for the next try.

A wrong code is `invalid_second_factor`. After the fifth attempt the challenge is deleted and the next call is
`challenge_expired`. A user who was disabled, or whose password changed after step one, also gets `challenge_expired`.

**The lock over all logins.** After 10 wrong codes in a row entering codes is locked for 15 minutes, and after every further 10
for twice as long, up to 24 hours. A right code resets the count; so do a password reset by invite and an admin's removal of
2FA, which need a second person. A password change does **not**: it needs only the password, so whoever has a session and the
password could change it (even to the same one) after every ninth guess and never meet the lock. Only requests that already knew
the password count, so a stranger cannot lock anyone out. Somebody who **does** know the password can: the user then signs in
with a passkey, or changes the password in a session that is still open, which stops the guessing, and waits for the lock to run
out, or asks for a reset.
Each lock writes an audit row, because it means that somebody has the password. Re-authentication (§5) uses the same count.
Three valid codes out of a million, 10 tries a day: about 1 % in a year of constant guessing.

```sql
INSERT INTO second_factor_locks AS l (user_id, failures) VALUES ($1, 1)
ON CONFLICT (user_id) DO UPDATE SET failures = l.failures + 1, updated_at = now(),
  locked_until = CASE WHEN (l.failures + 1) % 10 = 0
    THEN now() + make_interval(secs => least(86400, 900 * 2 ^ least(7, (l.failures + 1) / 10 - 1))) END
WHERE l.locked_until IS NULL OR l.locked_until <= now()
RETURNING failures, locked_until;   -- no row = locked
```

**A passkey as step two** is not subject to the lock (it cannot be guessed) but counts as an attempt on the challenge. Asking
for options stores a new WebAuthn challenge in the login's row; an answer takes it out in the same transaction that counts the
attempt, so each is good for one answer and the user may ask again.

**Login without a password.** The options route is public and answers the same to everybody: no `allowCredentials`. The answer
deletes the challenge row (`DELETE … RETURNING`), then the server finds the credential and verifies it. Every failure (unknown
credential, bad signature, missing or foreign `userHandle`, counter, disabled user) is `invalid_passkey` without a reason;
the log has the reason, not the payload.

## 4. The factors

**TOTP** (`modules/auth/totp.ts`, `node:crypto` only). RFC 6238 with SHA-1, 6 digits, 30 s, a 20-byte secret; the steps now − 1,
now and now + 1 are always all compared, each with `timingSafeEqual`. Spending a code is one statement, and no row means a
replay (`invalid_second_factor`):

```sql
UPDATE user_totp SET last_step = $step WHERE user_id = $1 AND secret_enc = $opened AND last_step < $step RETURNING user_id
```

Confirming sets `last_step` to the confirming code's step, so that code does not also open a login. `otpauth_uri` is
`otpauth://totp/<issuer>:<email>?secret=…&issuer=<issuer>&algorithm=SHA1&digits=6&period=30`, percent-encoded, with the issuer
`Spoor (<host of SPOOR_PUBLIC_URL>)`.

The secret (its base32 text) is sealed by `lib/secrets.ts`. `SecretBinding.table` gains `'user_totp'`, and the binding is
`{table: 'user_totp', providerId: <user id>, kind: 'totp', origin: 'login'}` for both columns. The AAD text of existing rows
does not change. A secret that does not open makes TOTP `unreadable`: it is left out of `methods`, a TOTP code answers
`totp_unavailable` before anything is counted, and 2FA stays on.

**Recovery codes.** 10 codes of 16 letters of Crockford base32 (80 random bits, so a plain sha256 is enough), shown as
`XXXX-XXXX-XXXX-XXXX`. They are made when 2FA goes from off to on, replaced as a whole by "new codes", deleted with the last
factor. Spending one is `UPDATE … SET used_at = now() WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL RETURNING`.

**Passkeys** (`@simplewebauthn/server`). Available when `passkeyRpId(publicOrigin)` of `@spoor/shared` is not null. Values, for
the options **and** again for the verification where the library takes them:

- `rpID` from that function, `expectedOrigin` = `publicOrigin`, `rpName` `Spoor`, timeout 300,000 ms;
- `residentKey` and `userVerification` `required`, `requireUserVerification: true`, attestation `none`;
- `supportedAlgorithmIDs` exactly `[-8, -7, -257]` (EdDSA, ES256, RS256) in both calls: the library's default depends on the
  runtime, and a passkey made on one Node version must work on the next;
- `userID` = the 16 raw bytes of the user's uuid. The answer's `userHandle` must be equal to the owner's. It must be present
  without a password; after one (`allowCredentials` was sent) an authenticator may leave it out;
- `excludeCredentials` / `allowCredentials` = the user's passkeys with the current `rp_id`.

The library throws for most failures, also for malformed input: every throw is a failed check, never a 500. It also refuses a
counter that did not grow, unless both are 0. Two parallel answers are caught by the update, `SET counter = $new … WHERE id =
$1 AND (counter < $new OR (counter = 0 AND $new = 0)) RETURNING`, which also writes `last_used_at` and `backed_up`.

## 5. Changing 2FA

**Re-authentication.** `POST /me/two-factor/reauth` takes the password and, when 2FA is on, a second factor, and sets
`sessions.reauth_at` of this session. For 10 minutes, not extended by use, the session may change 2FA. A login does not set it: a
session stolen right after a login must not be able to change anything. The password is checked first; a wrong one is
`invalid_credentials` and spends neither a code nor the passkey challenge.

**Every change** (a factor added, replaced or removed, new recovery codes), in one transaction: lock the user row, check
`reauth_at` (else `reauth_required`), change, delete the user's other sessions **and all challenges**, write the audit row. Setup
and options calls need the re-authentication too, but change nothing yet.

- Removing the last factor deletes the recovery codes. While the policy covers the user it is refused: `last_factor`.
- A password change, as today, needs only the current password. It also deletes the user's challenges, not
  the lock row (§3).
- Disabling a user also deletes the user's challenges.

**Password reset** of a user with 2FA: sets the password, deletes sessions, challenges and the lock row, creates no session and
answers `login_required: true`. The same flag is now sent for a disabled user, who never got a session. Every other invite answers
`login_required: false`.

**An instance admin removes another user's 2FA:** all factors, recovery codes, the lock row, challenges and sessions of that
user. The admin's session must have re-authenticated (§1: a change of 2FA needs the password). Tokens stay. The own account is
refused: that is what the account page is for, and the policy check would be bypassed.

**Container command** for the last admin: `docker compose exec app node dist/reset-two-factor.js ann@example.com`
(`packages/server/src/reset-two-factor.ts`). One argument, the email. Does the same as the route in one transaction, with a
`system` audit row, while the server runs. It does not migrate. Exit 0 done (also when 2FA was off, then without an audit
row), 1 no such user or no database, 2 wrong usage.

| audit action | when | `data` beside `user_id` |
|---|---|---|
| `user.totp_enable` | confirmed | `replaced`, `first_factor` |
| `user.totp_disable` | removed | `two_factor` (still on?) |
| `user.passkey_add`, `user.passkey_remove` | | `passkey_id`, `name`, `first_factor` / `two_factor` |
| `user.recovery_codes` | new codes asked for | |
| `user.recovery_code_used` | login or re-authentication | `left` |
| `user.second_factor_locked` | a lock begins | `failures`, `locked_until` |
| `user.two_factor_reset` | admin (via web) or command (via system) | `totp`, `passkeys` (count) |
| `instance.two_factor_policy` | policy changed | `old`, `new` |

## 6. Routes

All under `/api/v1`, all `Cache-Control: no-store`, errors included. The origin check, the refusal of an `Authorization` header
and strict bodies apply as everywhere; the two public passkey routes cap the body at 64 KB. "Session" = logged in, reachable
while the policy blocks the rest (§7). "Re-auth" = also `reauth_required` without a recent one.

**Login (public)**

| method | path | request | 200 | errors |
|---|---|---|---|---|
| POST | `/auth/login` | `loginRequest` | `LoginResponse`: `{user}` with the session cookie, or `{mfa_required: true, methods, expires_at}` with the challenge cookie | `invalid_credentials`, `busy` |
| POST | `/auth/login/totp` | `totpCodeRequest` | `{user}` + session | `challenge_expired`, `invalid_second_factor`, `second_factor_locked`, `totp_unavailable` |
| POST | `/auth/login/recovery` | `recoveryCodeRequest` | `{user, recovery_codes_left}` + session | `challenge_expired`, `invalid_second_factor`, `second_factor_locked` |
| POST | `/auth/login/passkey/options` | none | `{options}` | `challenge_expired`, `passkeys_unavailable` (also: no usable passkey) |
| POST | `/auth/login/passkey` | `passkeyAssertionRequest` | `{user}` + session | `challenge_expired` (also: no options asked for), `invalid_second_factor` |
| POST | `/auth/passkey/options` | none | `{options}` + challenge cookie | `passkeys_unavailable` |
| POST | `/auth/passkey` | `passkeyAssertionRequest` | `{user}` + session | `challenge_expired`, `invalid_passkey` |

A malformed code is `invalid_input` and is not counted. `GET /instance` gains `passkeys: boolean`, so the login page knows
whether to show the button. `second_factor_locked` carries `Retry-After` and `details.retry_after_s`.

**Own account**

| method | path | needs | request | response | errors |
|---|---|---|---|---|---|
| GET | `/me` | session | | as before, plus `two_factor: {enabled, setup_required}` | |
| GET | `/me/two-factor` | session | | `TwoFactorStatusJson` | |
| POST | `/me/two-factor/reauth/passkey/options` | session | none | `{options}` + challenge cookie | `passkeys_unavailable` |
| POST | `/me/two-factor/reauth` | session | `reauthRequest` | `{reauth_until}` | `invalid_credentials`, `invalid_second_factor`, `second_factor_locked`, `totp_unavailable`, `challenge_expired`; `invalid_input` on `second_factor` when it is missing with 2FA on, or sent with 2FA off |
| POST | `/me/two-factor/totp/setup` | re-auth | none | `TotpSetupResponse`; a second call replaces the pending secret | `secrets_key_missing` |
| POST | `/me/two-factor/totp/confirm` | re-auth | `totpCodeRequest` | `FactorAddedResponse` | `invalid_second_factor`, `challenge_expired` (no pending setup, or older than 10 minutes) |
| DELETE | `/me/two-factor/totp` | re-auth | | `{two_factor}` | `last_factor`, `not_found` |
| POST | `/me/two-factor/passkeys/options` | re-auth | none | `{options}` + challenge cookie | `passkeys_unavailable`, `passkey_limit` |
| POST | `/me/two-factor/passkeys` | re-auth | `passkeyAddRequest` | 201 `PasskeyAddedResponse` | `challenge_expired`, `invalid_input` on `response` (not verified), `already_exists`, `passkey_limit` |
| DELETE | `/me/two-factor/passkeys/:id` | re-auth | | `{two_factor}` | `last_factor`, `not_found` (also another user's) |
| POST | `/me/two-factor/recovery-codes` | re-auth | none | `RecoveryCodesResponse` | `two_factor_off` |

A failed check inside these routes is 401 with its own code, never `unauthenticated`: the SPA treats only that one as the end
of the session.

**Instance admin** (behind the policy guard like every other route)

| method | path | request | response | errors |
|---|---|---|---|---|
| GET | `/users`, `/users/:id` (and `PATCH`) | | `AdminUserJson`, now with `two_factor: boolean` | |
| DELETE | `/users/:id/two-factor` | | 200 `AdminUserJson`; no change and no audit row when it was off | `reauth_required`, `forbidden` (own account), `not_found` |
| GET | `/two-factor/policy` | | `{policy}` | |
| PUT | `/two-factor/policy` | `twoFactorPolicyRequest` | `{policy}` | `two_factor_off`: any policy but `off` needs 2FA on the admin's own account; `reauth_required`: a lower policy (`all` → `admins` → `off`) needs a fresh re-authentication of this session |

`POST /invites/accept` answers `InviteAcceptResponse` (201, §5).

## 7. The policy

`instance_settings` key `two_factor`, value `{policy}`. `admins` covers users with `is_admin`, `all` covers everyone. No row is
`off`; a value that cannot be read is `all`, so a damaged row does not switch the requirement off (`resolveTwoFactorPolicy`).

**Guard.** The last of `cookieApiGuards`, so no module can forget it. A request with a session whose user is covered and has no
2FA gets 403 `two_factor_setup_required` unless method and path are on this list, compared exactly:

- `GET /me`, `POST /auth/logout`
- `/me/two-factor` and everything below it
- the routes that work without a session: `/auth/login`, `/auth/passkey` and everything below them, `/invites/preview`,
  `/invites/accept`. (`GET /instance` is mounted before the guards.)

Everything else is refused, unknown paths, `PATCH /me` and `POST /me/password` included. Device lookup, approval and denial are
cookie routes and need nothing of their own. `sessionAuth` reads the policy and "2FA is on" in the query that loads the
session, so there is no cache: a policy change or a promotion to admin counts at the next request, for existing sessions too.
Bearer routes do not pass this guard.

## 8. Full restore, backups, key rotation

The rule of ADR-0042 applied to 2FA: a restore does not rewind it.

| restored user | 2FA after the restore |
|---|---|
| known live (same id) | exactly the live state: factors, `last_step`, counters, used and unused recovery codes; also "none" |
| not known live, backup of this instance | comes back disabled (as today); the rows of the backup stay |
| not known live, backup of another instance | the rows of the backup |

The policy keeps its live value, "no row" included, for a backup of this instance, and the backup's value for another one.

**How.** The epilogue cannot write these tables itself: in a dump from before 0025 they do not exist until the migrations have
run after the commit. If the live state were applied only later from memory, a crash in between would start a server on which
2FA is gone. So:

1. With the other live credentials (`readCredentials`) the restore reads the 2FA rows of all live users, the ids of all live
   users, and the policy. Timestamps as `to_json` text; everything is checked before it goes into SQL, as `credentialJson` does.
2. The epilogue stores them in the restore's own transaction, whatever the age of the dump:
   `CREATE TABLE public.spoor_restore_two_factor (data jsonb NOT NULL)` and one `INSERT`. It touches no table newer than 0001.
3. `applyCarriedTwoFactor(db)` runs directly after the migrations in **both** `startup` and `startupStepsAfterRestore`,
   before the server is ready. Table absent: nothing to do. Otherwise, in one transaction: for the live users found in the
   restored `users`, delete their rows in the three tables and insert the live ones; write the policy when the restored database
   has the live `_shared` id; empty `auth_challenges` and `second_factor_locks`; drop the table. An error stops the startup.

Before the insert it also deletes restored passkeys of **other** users that have a live `credential_id`: the unique constraint
would otherwise fail the whole restore. The table is not in `schema.ts`; the next restore's prelude drops it like any other.

A backup of another instance made under another secrets key brings TOTP secrets that do not open: those users need a passkey, a
recovery code or an admin. `secretsKeyWarning` says so. Project exports, project archives and the Markdown export contain nothing
of this.

**Key rotation.** `POST /embedding/secrets/rekey` also re-encrypts both columns of `user_totp` through `rekeySecrets`, in its
transaction, as `rekeyJudgeSecret` does (`rekeyTotpSecrets(tx, secrets)`; audit `data.totp`). `secrets.on_previous_key` of
`GET /embedding/config` counts them, because the web shows the "Re-encrypt" button only when it is above 0. Removing
`SPOOR_SECRETS_KEY_PREVIOUS` before that step makes TOTP unreadable for its users.

## 9. Web

- **Login page.** Email and password as before. "Sign in with a passkey" below, when `instance.passkeys` and the browser
  supports it (`browserSupportsWebAuthn()`); options are fetched on the click, not when the page opens. On `mfa_required` the same page shows the
  second step: the first of passkey, TOTP, recovery code that is in `methods`, links to the others, and "Start again". Empty
  `methods`: "None of your sign-in methods works here. Ask an instance admin to remove your two-factor authentication."
  `challenge_expired` goes back to the password with a note, and so does the fifth wrong try, at once. A finished login drops the query cache and honours `?next=` as
  today. After a recovery code: a toast with the number left.
- **Setup wall.** `me.two_factor.setup_required`: `AuthGuard` renders only the page `/two-factor` (outside the app shell, whose
  queries would be refused), with why, the setup of §9 "Account" and "Log out". A 403 `two_factor_setup_required` anywhere refetches
  `me`. A missing `two_factor` in `me` reads as off and not required.
- **Account page**, section "Two-factor authentication": state; TOTP (set up, replace, remove); passkeys (name, added, last used,
  "synced", "registered for another address" when not usable, remove, add); recovery codes (left of total, "New codes").
  `available: false` shows why instead of a button (no `SPOOR_SECRETS_KEY`; address without https or domain). Hide "remove" on the
  last factor when `required`, with the reason. Before a removal that leaves only factors that do not work here, say so.
- **Confirm dialog.** Before a change, when `reauth_until` is null or past, and after any `reauth_required`: password, and a
  second factor when 2FA is on. Then the change runs again by itself.
- **TOTP setup.** The QR code from `encode()` of `uqr`, drawn as SVG in React (no `dangerouslySetInnerHTML`), black on white in the
  dark theme too; the secret as text; the field for the code (`inputmode="numeric"`, `autocomplete="one-time-code"`).
- **Recovery codes** are shown once, with copy and download as text, and a checkbox "I saved them" before closing. They and the
  TOTP secret live in component state only, never in the query cache, the URL or storage.
- **Cancelled passkey prompt** (`NotAllowedError`): back to the form, not an error. Already registered (`InvalidStateError`): say so.
- **Invite page.** `login_required`: go to `/login` with "Password set. Log in to continue."
- **Admin.** Users: a "2FA" column and "Remove 2FA" (confirm dialog) for others. The policy, three radio buttons, on the same
  page; without own 2FA only "off" can be chosen, with a link to the account page. Saving a lower policy goes through the
  re-authentication dialog first.

## 10. Threat notes

- **Password known.** One login gives 5 tries, all logins together 10 before the lock. The answer shows which methods exist; that
  is the price of letting the user choose, and needs the password.
- **Session stolen.** It cannot change 2FA without the password and a second factor. It can do what a session could do before;
  an admin's cannot lower the policy either: that needs the re-authentication too (decided by the owner on 2026-12-18).
- **Phishing.** A TOTP or recovery code can be relayed by a fake page, a passkey cannot. The user guide recommends passkeys.
- **Covered, but not set up.** Whoever knows the password of such a user can set up their own factor. After removing the 2FA of a
  user whose password may be known, an admin also sends a reset invite.
- **Database leaked.** No usable session, code or challenge; the TOTP secrets need `SPOOR_SECRETS_KEY`. Keep the key out of the
  backup's storage.
- **Public routes.** `/auth/passkey/options` writes a row per call, within its bound. Rate-limit it at the proxy with the login.
- **Logs.** Bodies are never logged. `REDACT_PATHS` gains `*.recovery_codes`, `*.otpauth_uri`, `*.pending_secret_enc`,
  `*.webauthn_challenge`, `*.challenge`, `*.clientDataJSON`, `*.authenticatorData`, `*.attestationObject`, `*.signature`,
  `*.userHandle`, `body.code` and `body.second_factor`. Not `*.code`: that would hide error codes. Messages of the WebAuthn
  library contain the challenge, so log the purpose and the error name only.

## 11. Tests beyond the usual abuse tests

- RFC 6238 vectors (SHA-1) and RFC 4226; the window at −1, 0, +1, and −2 and +2 refused; the same code twice, also in parallel.
- 20 parallel wrong codes on one challenge count as at most 5; a lock survives a new login and a password change; a wrong
  password never counts. The same right code sent several times at once on one challenge: one session, no deadlock.
- Step two after a password change, a reset, a disable and a removal of 2FA in between; a challenge used for another purpose,
  by another session, and twice.
- Every `/api/v1` route of the app against the policy guard: the list of §7 and nothing else answers.
- Restore with a backup before 0025, before and after a change, of another instance, and a crash between commit and startup.
- A code is valid for one step only, so a test that confirms TOTP and logs in at once uses the next step's code (the window allows it).
- Browser tests use a virtual authenticator and need `http://localhost`, not `127.0.0.1`.
