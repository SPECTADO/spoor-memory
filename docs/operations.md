# Operations guide

For whoever deploys and runs a Spoor instance. The design behind it is [design/deployment.md](design/deployment.md).

## 1. What you run

Two containers from `docker-compose.yml`: `db` (`pgvector/pgvector:0.8.7-pg17`, pinned by digest, volume `spoor-pgdata`) and `app`
(the Spoor image: Node 26, the API, the MCP endpoint and the web UI on port 3000). An optional third, `caddy`, terminates TLS.
An optional fourth, `updater` (profile `updater`, the same image started as `node dist/updater.js`, volume `spoor-updater-state`),
installs a newer release when an instance admin asks for it; it is the only container that holds the Docker socket and it is
off unless you switch it on (section 7, "One-click update").
Postgres is the only state of the knowledge; the app keeps nothing else on disk that matters (the embedding model is baked into the image) except in-memory MCP
sessions of 2025-era clients, which those clients re-create after a restart (clients on MCP revision 2026-07-28 have no session), and, since 0.8, the backup directory `SPOOR_BACKUP_DIR` (volume `spoor-backups`, section 5). Losing that directory loses backups and pending Markdown zips, not data.

Two database roles exist on purpose. `spoor` (superuser) is used once at startup for `CREATE EXTENSION`; `spoor_app`
(`NOSUPERUSER`, created by `deploy/initdb/01-app-role.sh` when the volume is first initialised) owns every table and serves all
requests. `01-app-role.sh` runs only on an empty volume: changing `POSTGRES_APP_PASSWORD` later does not change the role's password.

## 2. Deployment

```sh
cp .env.example .env     # fill in the required values, section 3
docker compose up -d --build
docker compose ps        # app should become "healthy" (start period up to 2 minutes: migrations, model load)
```

- Compose builds the image from the repository (`build:` in the app service). To use a published image instead set `SPOOR_IMAGE`
  to a version tag (`ghcr.io/spectado/spoor-memory:0.1.0`, owner in lowercase: Docker refuses upper-case repository names) and
  run `docker compose pull && docker compose up -d`. The default `spoor-memory:local` is the tag of the local build. Version tags
  are pushed to GHCR by `.github/workflows/release.yml` when a `v*` tag is pushed (section 10). `latest` is the highest release;
  `develop` and `sha-<short>` follow every green push to `main` (ADR-0019). In production pin a version tag, or use
  `ghcr.io/spectado/spoor-memory:latest` if you enable one-click update, which works with that tag only (section 7).
- Startup order: the server listens at once and answers 503 `starting` to everything except `/healthz`, then runs migrations
  (forward-only, under a Postgres advisory lock, so two containers never migrate at once), seeds the `_shared` space, creates the
  bootstrap admin if the user table is empty, loads the embedding model (about 5 s) and starts the job scheduler 30 s later.
- The bootstrap admin (`SPOOR_ADMIN_EMAIL`, `SPOOR_ADMIN_PASSWORD`) is created only while there are no users. Changing these
  variables afterwards does nothing; change the password in the web UI (Account).
- Multiple app containers against one database are safe: migrations and jobs use database locks. There is no rate limiting in the
  app except the push limit (`SPOOR_PUSH_CONCURRENCY`); put the rest in your proxy (section 5).

## 3. Environment variables

`.env.example` is the annotated template. Every secret also accepts a `<NAME>_FILE` variant (Docker secrets): the value is read from
that path with the trailing newline trimmed; setting both is a startup error. The app prints every configuration problem (never a
secret value) and exits 1.

### Read by compose (not by the app)

| variable | default | meaning |
|---|---|---|
| `POSTGRES_PASSWORD` | required | password of the `spoor` superuser (startup only). URL-safe characters only |
| `POSTGRES_APP_PASSWORD` | required | password of the `spoor_app` runtime role, set when the volume is first created |
| `SPOOR_IMAGE` | `spoor-memory:local` | image of `app` and `updater`; the default is the local build, set `ghcr.io/spectado/spoor-memory:<version>` to pull a published one, or `ghcr.io/spectado/spoor-memory:latest` for one-click update (section 7) |
| `COMPOSE_PROFILES` | unset | Docker Compose's own variable: `updater` starts the updater service, `caddy` the proxy; several are separated by commas (`caddy,updater`) |
| `SPOOR_HTTP_PORT` | `3000` | host port |
| `SPOOR_HTTP_BIND` | `0.0.0.0` | host address; use `127.0.0.1` behind caddy or another proxy |
| `SPOOR_DOMAIN` | `localhost` | host name for the caddy profile |

### Read by the app

| variable | default | meaning |
|---|---|---|
| `DATABASE_URL` | required | runtime role connection string (`NOSUPERUSER`). Compose builds it |
| `DATABASE_MIGRATE_URL` | unset | superuser URL used once for `CREATE EXTENSION vector, unaccent` and a `GRANT CREATE`. Unset: the extensions must already exist and the runtime role needs `CREATE` on the database |
| `SPOOR_PUBLIC_URL` | `http://localhost:3000` | the origin users type, no path. Drives the CSRF origin check, the MCP endpoint's `Origin` check (section 7, "Upgrading to 0.9"), cookie flags (`https` gives `Secure` and `__Host-` cookies), the host passkeys are bound to (section 4, "Passkeys need TLS"), invite and device links and install.md. Never derived from the `Host` header, so a mismatch breaks logins (section 8) |
| `SPOOR_PORT`, `SPOOR_HOST` | `3000`, `0.0.0.0` | listen port and address inside the container |
| `SPOOR_ADMIN_EMAIL`, `SPOOR_ADMIN_PASSWORD`, `SPOOR_ADMIN_NAME` | required on an empty database; name `Admin` | bootstrap instance admin; password 12 to 256 characters |
| `LOG_LEVEL` | `info` | `trace` `debug` `info` `warn` `error` `fatal`; JSON lines on stdout, secrets redacted, no request bodies |
| `SPOOR_DB_POOL_MAX` | `10` | maximum Postgres connections (1 to 500) |
| `SPOOR_PUSH_CONCURRENCY` | `3` | repo pushes and ADR/doc imports in flight per project (1 to 64); the next one gets `503 busy` and `Retry-After: 5`. All projects together are capped at the larger of this and `SPOOR_DB_POOL_MAX` minus 2. Counted per app process |
| `SPOOR_JOBS` | `on` | `off` disables the in-process scheduler (cleanup, embeddings, re-embed and the resource samples of `/admin/usage` stop) |
| `SPOOR_EMBEDDING_DEFAULT` | unset (the admin UI decides, else `local`) | provider whose default model new projects and `_shared` start with: `local`, `openai`, `voyage`, `ollama` (`openai` and `voyage` need their key, `ollama` its URL) or any provider id added in the admin UI. A value locks the instance default in the admin UI; an id that is configured neither by env nor in the admin UI stops startup. Compose passes `${SPOOR_EMBEDDING_DEFAULT:-}`, so an explicit `SPOOR_EMBEDDING_DEFAULT=local` in `.env` keeps the field locked until you remove the line |
| `SPOOR_EMBED_THREADS` | `2` | ONNX threads of the local model; at most the CPUs given to the container |
| `SPOOR_MODEL_DIR` | `/opt/spoor/models` | where the baked model lives; loaded offline |
| `SPOOR_OPENAI_API_KEY`, `SPOOR_OPENAI_EMBED_MODEL`, `SPOOR_OPENAI_EMBED_DIMS` | unset, `text-embedding-3-small`, `1536` | enables the `openai` provider. Item text then leaves your instance |
| `SPOOR_VOYAGE_API_KEY`, `SPOOR_VOYAGE_EMBED_MODEL`, `SPOOR_VOYAGE_EMBED_DIMS` | unset | enables `voyage`; model and dimensions are required with the key. The request shape is tested only against a fake; try it on a scratch project before relying on it (deviations.md G15) |
| `SPOOR_OLLAMA_URL`, `SPOOR_OLLAMA_EMBED_MODEL`, `SPOOR_OLLAMA_EMBED_DIMS` | unset, `embeddinggemma`, `768` | the URL enables the `ollama` provider (ADR-0026): embeddings from your own [Ollama](https://ollama.com) server. See "Ollama embeddings" in section 7 |
| `SPOOR_OLLAMA_AUTO_PULL` | unset (the admin UI decides; default on) | `true` or `false`, locks the `ollama` provider's auto-pull (ADR-0070) |
| `SPOOR_TRUST_PROXY` | unset | see section 5 |
| `SPOOR_UPDATE_CHECK` | `on` | `off` stops the update check, the only outbound call the server makes on its own. See "Update check" in section 7 |
| `SPOOR_UPDATE_URL` | `https://raw.githubusercontent.com/SPECTADO/spoor-memory/main/deploy/latest-release.json` | where the update check reads the latest release (http or https). Point it at a mirror of that file if the server cannot reach GitHub |
| `SPOOR_BACKUP_DIR` | compose: `/var/lib/spoor/backups` (named volume `spoor-backups`) | the backup directory (ADR-0038): `backups/<id>/` bundles, `exports/` (Markdown zips, safety archives), `.tmp/`. Unset = backups unavailable; the app still runs. A bind mount must be writable by uid 1000 (the image's `node` user). Scheduled backups stay off until an instance admin enables them on `/admin/backups` |
| `SPOOR_PG_BIN_DIR` | `/usr/lib/postgresql/17/bin` in the image | pg_dump, pg_restore and psql (major 17); unset = PATH. Tools older than the database server make backups unavailable |
| `SPOOR_UPDATER_SECRET` | unset | switches one-click update on (section 7): the secret the app shows the updater, at least 32 characters (`openssl rand -hex 32`); a shorter one is a configuration error. Compose gives the same value to both services. Unset: the app never calls an updater |
| `SPOOR_SECRETS_KEY` | unset | encrypts the embedding-provider API keys and the AI judge's API key (0.11) that instance admins store in the database (ADR-0067), and the authenticator-app secrets of users; unset, nobody can set up an authenticator app. At least 32 random bytes as base64, base64url or hex (`openssl rand -base64 32`); a passphrase or a shorter value is a configuration error. Unset: provider keys come from env only. See "Secrets key" below |
| `SPOOR_SECRETS_KEY_PREVIOUS` | unset | the key before the last rotation, still read until "Re-encrypt"; needs `SPOOR_SECRETS_KEY` and must differ from it. See "Secrets key" below |
| `SPOOR_UPDATER_URL` | `http://updater:8765` | where the updater listens (http or https); the default is the compose service on the internal `updater` network. Not passed through by the repository's compose file |
| `SPOOR_WEB_DIR`, `SPOOR_MIGRATIONS_DIR` | set by the image | only for runs outside the image |
| `NODE_ENV` | `production` in the image | do not change |

Embedding settings in env and in the admin UI (0.10.0, ADR-0066): the provider variables above are an overlay on the
providers and models configured in the database. A variable that is set and non-empty wins over the stored value and
locks that field in the admin UI; an unset or empty one leaves the field to the admin UI (the defaults listed here are
the fallback and lock nothing). At startup Spoor inserts the rows env needs (the `openai`, `voyage` and `ollama`
providers and their env models, with the same tags and prompts as 0.9.1), never changes existing rows, and logs
`embedding config seeded from env` when it inserted something. Each process re-reads the embedding config within 15
seconds of a change made by another process.

Fixed on purpose: cookie lifetimes (sessions last 30 days, 14 idle), password hashing cost, body caps (1 MB JSON, 50 MB import
upload), MCP session limits, scheduler cadence.

### Read by the updater

The `updater` service reads three variables of its own and nothing else (it does not know the database). The repository's
compose file passes only the first; set the other two under `environment:` of the service if you need them.

| variable | default | meaning |
|---|---|---|
| `SPOOR_UPDATER_SECRET` | required | the same value as the app's; `SPOOR_UPDATER_SECRET_FILE` works too. Missing or shorter than 32 characters: the updater prints why and exits 1 |
| `SPOOR_UPDATER_SERVICE` | `app` | the compose service it may replace, in its own compose project |
| `SPOOR_UPDATER_IMAGE_REPO` | `ghcr.io/spectado/spoor-memory` | the only image repository it pulls from (no tag, lower case) |

Fixed on purpose: port 8765, the state directory `/state`, the Docker socket path `/var/run/docker.sock` and every timeout.

### Secrets key

The key protects two things in the database: API keys of providers, and the authenticator-app secrets of users.

Spoor 0.10 lets instance admins store embedding-provider API keys in the database (Admin, Embedding). They are
encrypted with AES-256-GCM under `SPOOR_SECRETS_KEY` and bound to the provider and the host they are sent to
(auth-and-security.md §16). You need the key only to store keys in the database: Ollama, keyless OpenAI-compatible
servers and keys set in env work without it.

Since 0.11 the same key also seals the API key of the AI judge (Admin, AI judge; project-links.md section 11). It is stored in
`judge_providers`, bound to that row and the host it is sent to, set in the web UI only (there is no env variable for it), and
rotated with the others: **Re-encrypt** on Admin, Embedding re-encrypts the judge key as well. Without `SPOOR_SECRETS_KEY` the
judge works only with a provider that needs no key (Ollama, a keyless OpenAI-compatible server). The AI judge is off until an
admin enables a provider AND a project switches it on; it sends item text of such projects to the provider you configure
(auth-and-security.md §18), so a hosted provider means that text leaves your network.

**Authenticator apps need the key.** The server must be able to read a user's TOTP secret to check a code, so it is stored
encrypted under the same key. Without `SPOOR_SECRETS_KEY` nobody can set up an authenticator app; passkeys work without it.
If the key is lost or replaced without the rotation below, the apps already set up stop working: their users log in with a
passkey or a recovery code, or an admin removes their two-factor authentication ("Two-factor authentication" in section 8).

**Setup.**

```sh
openssl rand -base64 32          # put the output in .env as SPOOR_SECRETS_KEY=..., then:
docker compose up -d
```

Or mount it as a file and set `SPOOR_SECRETS_KEY_FILE` (deployment.md §5, "Secrets-file mount"). The start log has one
line `secrets key` with `secrets_key_set`, the `key_id` (11 characters, not secret) and `previous_key_set`. With several
app containers on one database, give every one the same key.

**Keep the key safe, and keep it with your backups.** Backups and dumps contain the encrypted keys but never the secrets
key. A backup restored on an instance with another key (or without one) works, but its stored provider keys are
unreadable: those providers show "re-enter the key" and their embeddings wait until you set the right key or enter the
provider keys again. Store the secrets key where you store backup credentials, **as long as you keep backups made with
it**. A lost key cannot be recovered; enter the provider keys again, and users set up their authenticator apps again.

**Rotation.**

1. On every app container set `SPOOR_SECRETS_KEY_PREVIOUS` to the old key and `SPOOR_SECRETS_KEY` to a new one, and
   restart them. Keys under the old key keep working (the key id says which key opens them). A `docker-compose.yml` that
   `install.sh` wrote before this version passes only `SPOOR_SECRETS_KEY` to the app, and the one-click update does not
   change that file: run `install.sh` again first (it keeps your `.env`), or add the line
   `SPOOR_SECRETS_KEY_PREVIOUS: ${SPOOR_SECRETS_KEY_PREVIOUS:-}` next to `SPOOR_SECRETS_KEY`.
2. When every container runs with the new key, press **Re-encrypt** on Admin, Embedding (or
   `POST /api/v1/embedding/secrets/rekey`). It re-encrypts only the keys still on the previous key; the page shows how
   many remain. Re-encryption never happens on its own at startup, so a container still on the old key is not broken.
   **Do not remove `SPOOR_SECRETS_KEY_PREVIOUS` before this step**: the authenticator apps of all users would stop working.
   The number on the page includes their secrets; the step re-encrypts them too.
3. Keep the old key with the backups made before the rotation. Only one previous key is read at a time: to restore a
   backup made two rotations ago, set that backup's key as `SPOOR_SECRETS_KEY_PREVIOUS` for the restore, then press
   Re-encrypt.

Startup refuses: a variable and its `_FILE` both set, `SPOOR_SECRETS_KEY_PREVIOUS` without `SPOOR_SECRETS_KEY`, or the
two equal. A changed `SPOOR_OLLAMA_URL` (another host or port) under a stored Ollama key makes that key unreadable on
purpose (it is bound to where it is sent): enter it again.

## 4. TLS

**Caddy profile** (automatic Let's Encrypt, needs ports 80 and 443 open and a DNS name pointing at the host):

```sh
# .env
SPOOR_DOMAIN=spoor.example.com
SPOOR_PUBLIC_URL=https://spoor.example.com
SPOOR_HTTP_BIND=127.0.0.1
SPOOR_TRUST_PROXY=private
docker compose --profile caddy up -d
```

`deploy/Caddyfile` is two lines: `encode zstd gzip` and `reverse_proxy app:3000`. Certificates persist in the `caddy-data` volume.

**Your own proxy** (nginx, Traefik, a cloud load balancer): forward everything to port 3000 and

- keep `SPOOR_PUBLIC_URL` identical to the public origin, including `https`;
- allow request bodies up to 50 MB (project import);
- do not buffer responses under `/p/*/mcp`, and keep idle timeouts above 60 s;
- append the client address to `X-Forwarded-For` and set `SPOOR_TRUST_PROXY` (below);
- rate-limit there, the app has no limiter. First `POST /p/*/device/code` (a few per minute per IP), then `POST /api/v1/auth/login`,
  `POST /api/v1/auth/passkey/options` (public, writes a row per call, at most 10,000 rows) and `POST /api/v1/invites/*`. Without a limit a flood of device codes only evicts older pending codes, but it slows legitimate logins.

**Passkeys need TLS and a domain name.** Browsers allow passkeys only on https with a domain name, or on `localhost`. With plain http
or an IP address in `SPOOR_PUBLIC_URL` the login page does not offer them and the account page says why; authenticator apps work
everywhere. A passkey belongs to the host of `SPOOR_PUBLIC_URL`. **Changing that host makes every existing passkey unusable** (a new
port or a path in front of it does not). Users who have only passkeys then need a recovery code or an admin, so before you move to
another domain, ask them to add an authenticator app or to have their recovery codes at hand, and check your own account first. Moving
back to the old host makes the old passkeys work again.

### SPOOR_TRUST_PROXY

The only thing this affects is the requester IP shown on the device approval page. Unset, that page shows the TCP peer, which behind
a proxy is the proxy. Set it to the proxies whose `X-Forwarded-For` you believe: comma-separated keywords `loopback` and `private`,
single addresses and CIDR ranges (`10.0.0.0/8,203.0.113.7`). The address shown is the right-most `X-Forwarded-For` hop that is not
itself a trusted proxy. With the caddy profile use `private`, and keep `SPOOR_HTTP_BIND=127.0.0.1` as in the example above:
`private` trusts every RFC 1918 peer, so if the app port is also published on `0.0.0.0`, any client on the LAN or VPN that reaches
port 3000 directly can forge the address the approval page shows. Never list a proxy that does not overwrite or append the header.

## 5. Backups

Spoor 0.8 makes, schedules, verifies and restores backups itself (instance admins, **Admin, Backups**, `/admin/backups`). Plan
for two layers: the built-in bundles, and a copy of them off the machine, which is your job (below).

**What a backup is.** A directory `backups/<id>/` in `SPOOR_BACKUP_DIR` (compose: the named volume `spoor-backups`, mounted at
`/var/lib/spoor/backups`), with an id such as `20261126T030000Z-auto`:

- `database.dump`: `pg_dump -Fc` of schemas `public` and `drizzle`, run by the app with the runtime role and the `postgresql-client-17`
  tools in the image (`SPOOR_PG_BIN_DIR`). It holds users (password hashes), token hashes, embeddings, history and the audit log;
  it also holds users' passkeys (public keys), recovery codes (hashes) and authenticator-app secrets (encrypted, as below);
  it leaves out the contents of sessions, device codes, unfinished two-factor logins, the request log, resource samples and live agent sessions, and (0.10) the
  ephemeral embedding state: model health, the last Ollama probe and the Ollama pulls. Provider and model settings are in it, with
  provider API keys only in their encrypted form (section 3, "Secrets key"). Treat it as a secret. The web UI
  has **no download** for it.
- `projects/<slug>.zip`: one project export (with history) per project, the shared space included. These make a single project
  restorable without touching the rest, and they are plain zips you can import elsewhere.
- `backup.json`: the manifest (files with size and sha256, projects, migration count, Postgres and Spoor versions, `pinned`,
  `verified_at`, and since 0.10 `secrets_key_id`: the id of the `SPOOR_SECRETS_KEY` in use, or null; the id is not secret).

A bundle is written to `.tmp/`, verified (sha256 and `pg_restore` reading the dump) and only then renamed into place; `.tmp/`
older than 24 hours is swept. The directory is the catalog (no database table), so restoring the database never changes the list.
Kinds: `auto` (the schedule), `manual` ("Back up now"), `pre-restore` (made before every full restore) and `pre-update`
(made before every one-click update, section 7).

**Schedule and retention.** Scheduled backups are **off** until an instance admin enables them on the page; the form is
prefilled with three daily and two weekly backups at 03:00 UTC. Each tier (`24h`, `48h` or `7d`, keep 1 to 90) keeps the newest
scheduled backup of each of its last N days, two-day periods or ISO weeks. Pruning runs only after a new scheduled backup was
made and verified; a failed run never deletes anything. Never deleted automatically: manual backups, pinned ones, the newest
verified one, and a `pre-restore` or `pre-update` younger than 14 days. The status card and the Status page warn when backups are on and the
last good one is older than twice the cadence. Every action is in the instance audit log (`backup.create`, `backup.prune`,
`backup.delete`, `backup.pin`, `backup.settings`). Disk use is up to roughly (backups kept) times (database size, compressed, plus
the project zips); the page shows free space, and a backup is refused when the disk looks too small.

**The directory.**

- With compose it is the named volume `spoor-backups`. A bind mount (`./backups:/var/lib/spoor/backups`) must be **writable by
  uid 1000** (the image's `node` user): `sudo chown -R 1000:1000 ./backups`. Bundles are written with mode 0700/0600.
- `SPOOR_BACKUP_DIR` unset, not writable, or `pg_dump` missing or older than the database server: the page shows backups as
  unavailable with the reason, and the app runs as before.
- Bundles sit on the same host as the database. **Copying them off the host is up to you** (rsync, restic, a cron job, a
  snapshot of the volume, S3 sync): `docker run --rm -v spoor_spoor-backups:/b -v "$PWD":/out alpine tar czf /out/spoor-backups.tgz -C /b backups`
  (the volume name has your compose project as prefix; `docker volume ls`). Copy only directories that contain a `backup.json`;
  never copy `.tmp/` while a backup runs.
- Several app containers on one database: a backup or restore runs once at a time (a Postgres advisory lock), but each
  container has its own `SPOOR_BACKUP_DIR`, so give them one shared directory, or turn backups on in one container only. Markdown
  zips (`exports/`) are stored in the container that built them; without `SPOOR_BACKUP_DIR` they fall back to
  `os.tmpdir()/spoor-exports-<hash of the database>`, which is for a single container only (and must belong to the app's
  user with mode 0700, or Markdown zips fail). Queued Markdown zips are picked up at every start; stale ones are failed by
  the `exports` job, so keep `SPOOR_JOBS` on in at least one container for the 24-hour expiry of ready files.

**Fallback: a manual `pg_dump`.** The built-in backup needs a working app. Keep this runbook for when it does not start, or if
you want a dump that never leaves your own tooling:

```sh
docker compose exec -T db pg_dump -U spoor -Fc spoor > spoor-$(date +%F).dump
```

Run it from cron or a systemd timer and keep copies off the machine. A file copy of the volume is consistent only with `db`
stopped. This dump is a whole-database file in the same format as `database.dump` and restores with the commands in section 6.

**Project export (portable).** In the web UI: project Settings, Export. A zip with `manifest.json`, one Markdown file per item
(frontmatter included), per-item revision history and the project audit log. It holds no users, memberships, tokens, sessions or
embeddings (embeddings are rebuilt after import), so it moves a project to another instance but does not restore an instance. The
shared space exports from `/shared/settings` (instance admin). Exports and imports run one at a time.

**Markdown zip.** Project Settings, Data, "Prepare Markdown zip" builds in the background a zip with a root `README.md` index and
one Markdown file per item (`memories/`, `decisions/`, `docs/`, `library/`, `skills/`), without history; it reads well in any editor and
imports again as a folder of Markdown files. The file is kept 24 hours; each user may have three open tasks. An instance admin
can make the same zip from a project inside a backup (Backups, Projects...).

## 6. Restore

**From a backup in `SPOOR_BACKUP_DIR` (0.8, web UI).** Admin, Backups, "Restore…" on a backup: the dialog checks the dump,
shows what will be lost, and asks for the phrase it shows (`RESTORE <date> <time>`) and your password. Spoor first writes a
`pre-restore` backup of the database as it is (kept at least 14 days), then answers 503 `maintenance` to everything but
`/healthz` (which stays green, so the orchestrator does not restart the container) while it replaces the database in one
transaction, migrates an older backup forward and starts again. Everyone logs in again afterwards. Stop every other Spoor
container on the same database first (the restore refuses with `other_instances`: every app process keeps one named
connection open, so an idle container is seen too). Credentials are not rewound: tokens revoked since the backup stay
revoked, users disabled since stay disabled, newer passwords are kept, used or revoked invites stay unusable; for a backup
of the same instance, tokens deleted since come back revoked and users deleted since come back disabled (re-enable or
delete them under Admin, Users). Two-factor authentication is not rewound either: every user the instance knows keeps exactly the
passkeys, authenticator app and recovery codes they have now, so a removed passkey does not come back and 2FA that was turned on
since stays on; for a backup of the same instance the 2FA policy stays as well. The live backup schedule is kept, also when the app dies after the commit (the next start
writes it back). If the restore fails, the transaction
rolls back and the database is as it was; if the process dies in the middle, `restore-state.json` in `SPOOR_BACKUP_DIR` and
the next start tell whether it finished (`done`) or not (`interrupted`, nothing changed). A failure after the commit (a
startup step) keeps the maintenance gate on until you restart the app. The restore needs no superuser: it drops and
recreates what `spoor_app` owns in schemas `public` and `drizzle`; an object of another role that depends on those tables
stops it (nothing changes).

**One project from a backup (instance admin).** Backups, Projects...: **Restore as copy** makes a new project (`<slug>-r<date>`,
new ids, you are its only member, with a "delete when done" banner) to look at or copy from; **Overwrite** replaces the items of the
live project of the same id with the backup's (password and typed slug; members, tokens, settings and audit stay; a safety
archive of the project as it was is kept 14 days in `exports/`, not downloadable from the UI; the shared space cannot be
overwritten). A project skipped at backup time (too large, busy) is "not restorable per project": use the full restore.

**From a dump** (a manual `pg_dump`, or a `database.dump` copied out of a bundle when the app does not start), into an empty database, with the app stopped:

```sh
docker compose stop app
docker compose exec -T db pg_restore -U spoor -d spoor --clean --if-exists --no-owner --role=spoor_app < spoor-2026-10-19.dump
docker compose start app
```

**Embedding state after a full restore (0.10).** The restored provider and model settings belong with the projects and chunks of
the same moment, so they are not written back like the live backup schedule. After the commit Spoor inserts the env-configured
providers and models again, writes a fresh configuration id so every process reloads, and starts every pending and parked chunk
over (the environment may differ from the backup's). Model health, probe results and pulls start empty.

**Provider API keys after a restore.** Keys stored in the database (0.10) are readable only with the `SPOOR_SECRETS_KEY` (or
`SPOOR_SECRETS_KEY_PREVIOUS`) they were stored under; see "Secrets key" in section 3. The restore dialog compares the backup's
`secrets_key_id` with the live keys and warns: when the backup used the previous key, press **Re-encrypt** on Admin, Embedding
after the restore; when it used a key this instance does not have, either enter the keys again on Admin, Embedding, or set that
key as `SPOOR_SECRETS_KEY_PREVIOUS` (and restart) before or after the restore. An instance without any `SPOOR_SECRETS_KEY`
sets that key as `SPOOR_SECRETS_KEY` instead (startup refuses `SPOOR_SECRETS_KEY_PREVIOUS` alone). The AI judge's key follows the same rules: unreadable after a restore it shows "cannot be decrypted" on Admin, AI judge, the judge stays off, and entering the key again fixes it. Until then the affected providers show
`secret_unavailable`: their projects search full-text only and new chunks wait as pending. The same holds for a dump restored by hand or on
another instance. Users who come only from the backup of another instance bring their authenticator-app secrets along; without that
key these apps do not work, and the users need a passkey (same host only), a recovery code or an admin. A dump restored by hand with
`pg_restore` is taken as it is: factors removed since come back, so check Admin, Users afterwards.

`--role=spoor_app` keeps the runtime role as owner of every restored object. After a restore of a dump taken on an older version the
app migrates forward at startup. Test a restore once on a scratch machine before you need it.

From a project zip: create an empty project, then project Settings, Import (project admin); the web UI has no "import as a new
project" screen. An instance admin can also import a zip as a brand-new project through the API (`POST /api/v1/projects/import`,
multipart, cookie session). Ids, numbers, revisions, edges and counters are kept (or remapped on an id collision);
history is marked as imported. An import cap of 200 MB uncompressed applies while exports may be larger (deviations.md G12): export a
large project without history (`history=0`) if its zip will not re-import. A plain folder of Markdown files can be imported too.

## 7. Upgrades

1. Back up (section 5): press "Back up now" and wait for it to show as verified, or take the manual dump.
2. Set the new version in `SPOOR_IMAGE` when it is pinned, then `docker compose pull && docker compose up -d` (or
   `git pull && docker compose up -d --build`).
3. Watch `docker compose logs -f app` until `/healthz` is `ok`.

With one-click update enabled (below) an instance admin does all three from Admin, Status instead.

Migrations are forward-only. To roll back, restore the dump taken in step 1 and start the older image. Since 0.9 an older
image started on a database that a newer version migrated refuses to work instead of running silently ("The database is newer
than this server", below). CLI users install the version
that matches the server (`npm i -g spoor-memory@<server version>`, as install.md says); the pinned `npx` fallback in the hooks follows
the server after `spoor init` is rerun and the changed `.claude/settings.json` is committed. Users do not have to watch for
releases: after the upgrade, every session start whose CLI differs from the server says so in the digest and names both commands,
and once the CLI matches, the session start in a repo whose committed `.claude/settings.json` or `.mcp.json` is from an older
`spoor init` runs `spoor init` itself (0.11.1) and names the files to commit; new hooks take effect in the session after that.
With `SPOOR_AUTO_INIT=0`, in CI, and with a CLI before 0.11.1 it asks for `spoor init` instead.

**Upgrading to 0.13 (two-factor login and passkeys; ADR-0087).** Back up first, as always (the one-click update makes a
`pre-update` backup itself). Nothing changes until somebody turns it on: everyone logs in as before, and the policy starts as "Optional".

- *Migration 0025* adds five tables and one column, runs at startup and is one-way: rolling back means restoring the backup taken before
  the upgrade, without the two-factor settings made since.
- *Secrets key.* Authenticator apps need `SPOOR_SECRETS_KEY` (section 3); passkeys need https with a domain name (section 4).
- *CLI.* Install the `spoor-memory` version of the server; it has no change of its own.
- *0.13.1* has no migration and no setting change: dependency updates for security advisories and reliability fixes.
- *0.13.2* has no migration and no setting change: only the README of the npm package changed.
- *Proxy.* When you rate-limit logins at the proxy, add `POST /api/v1/auth/passkey/options` (section 4).
- *Requiring it.* An instance admin turns on 2FA on their own account first, then chooses the policy on Admin, Users. It counts at
  the next request: a covered user without 2FA can then reach only its setup. Tokens, agents and the CLI keep working. Lowering
  the policy asks for the admin's password and second step again.

**Upgrading to 0.12 (secret guard on writes, same-text check, recall eval; ADR-0084, ADR-0085).** Back up first, as always
(the one-click update makes a `pre-update` backup itself). Nothing else is required.

- *Secret guard.* From this version an MCP write whose title, body or extras hold a credential is refused with
  `ERR secret_detected`, in every project and without a setting change; web, push and import writes are saved with a warning
  (auth-and-security.md section 19). The project setting `write_guard.secrets` (`off`, `warn`, `block`; Settings, Secret guard)
  changes it. Items stored before the upgrade are not scanned.
- *Migrations 0023 and 0024* run at startup. 0023 builds the index `items_same_text_idx` (one pass over `items`),
  0024 replaces the function of the edge scope trigger. Both are one-way: rolling back to 0.11
  means restoring the backup taken before the upgrade.
- *CLI.* Install the `spoor-memory` version of the server; the session start refreshes the committed hook files itself (0.11.1).
- *0.12.1* has no migration. It fixes backups that were dropped or reported as damaged although they were good (since 0.8):
  run Verify again on such a backup before you delete it.

**Upgrading to 0.11 (linked projects, proposals, link suggestions, the AI judge; ADR-0077 (0.11 scope)).** Back up first, as
always (the one-click update makes a `pre-update` backup itself). Nothing else is required, but check one thing before you start.

- *Reserved slugs.* `shared`, `s` and `adr` are now handle prefixes of linked projects (`shared:m1`, `s:d3`, `adr:...`) and cannot
  be project slugs. Migration 0017 **stops with an error that names the projects** when one of them holds such a slug; rename it
  in SQL first (`UPDATE projects SET slug = ... WHERE slug = 's'`) and re-point its tokens and the `.spoor` configs of its
  repositories (`spoor init` again), then restart. Slugs are immutable in the API, which is why the migration does not rename for you.
- *Migrations 0017 to 0022* add `project_links`, `project_link_tokens`, the cross-project edge column and its scope trigger, `proposals`
  (with `item_revisions.origin`), the link's embedding-egress provider, `link_suggestions` and `link_scan_cursors` (derived data, not
  in backups) and `judge_providers` and `judge_usage` (in backups; the sealed judge key needs the same `SPOOR_SECRETS_KEY`). They are
  one-way: going back to 0.10 means restoring the backup, and a 0.10 image on a 0.11 database refuses to write.
- *Nothing links until people ask.* No project has a link after the upgrade; every setting defaults off or to the old behaviour. The
  `link-scan` job (every 15 minutes) does nothing without an active link, and `link-judge` does nothing without a judge provider.
- *New project settings* `links.scan.enabled` (default on) and `links.scan.judge` (default off), changed by a project admin.
  Saving an AI judge provider of another kind or host switches `links.scan.judge` off in every project (audited in each).
- *New instance setting* `judge` (`max_calls_per_day` 200, `max_input_chars` 1500, `top_k_per_item` 3, `min_cos` 0.7), edited on Admin,
  AI judge; there is no env variable. **The judge is off until an instance admin configures a provider AND a project switches it on**;
  then item text of those projects is sent to the provider you chose (a hosted provider means outside your network). The call budget
  is a hard daily cap for the instance. A key for it is stored only with `SPOOR_SECRETS_KEY` set.
- *Outbound traffic.* Linked reads and the link scan make no outbound request. Searching across projects that use different
  embedding providers sends the query text to the provider's embedding service only after the consumer's admin acknowledged
  that provider on the link.

**Upgrading to 0.10 (embedding providers, queue fix, all-projects live dashboard; ADR-0074).** Back up first, as always; nothing
else is required (embedding-providers.md §14).

- *Migrations.* 0014 adds the chunk queue columns (`embed_attempts`, `embed_next_at`, `embed_error`), the table
  `embedding_model_health` and new partial indexes, and repairs the width of pending chunks; its index build holds chunk writes
  for about a second per million chunks. 0015 creates `embedding_providers`, `embedding_models`, `embedding_provider_status` and
  `ollama_pulls` with the built-in `local` rows. Both are one-way: going back to 0.9.1 means restoring the backup, and a 0.9.1
  image on a 0.10 database refuses to write (schema-newer guard).
- *Your env keeps working.* At every start Spoor inserts the `openai`, `voyage` and `ollama` providers and their env models with
  the same tags and prompts as 0.9.1. Projects keep `settings.embedding.provider` without a model, which resolves to the env model,
  so no project re-embeds. `SPOOR_EMBEDDING_DEFAULT`, when set, keeps choosing the same default; unset, the default is `local`
  as before. A variable that is set and non-empty locks its field on Admin, Embedding.
- *Compose.* The repository's `docker-compose.yml` passes `SPOOR_EMBEDDING_DEFAULT: ${SPOOR_EMBEDDING_DEFAULT:-}` (was `:-local`),
  `SPOOR_OLLAMA_AUTO_PULL` and the four `SPOOR_SECRETS_KEY*` variables. An explicit `SPOOR_EMBEDDING_DEFAULT=local` in `.env`
  keeps the instance default locked in the admin UI until you remove the line. With your own compose file, add
  `SPOOR_SECRETS_KEY` (or `SPOOR_SECRETS_KEY_FILE`) to the app service before storing provider keys in the database, or the key
  never reaches the container.
- *Ollama.* Chunks that the 0.9.1 head-of-line block kept pending start at `embed_attempts = 0` and move on the first
  `embed-pending` run, 8 at a time with a 27 s timeout (120 s for the first request after idle). When the configured model is
  not on the Ollama server and auto-pull applies (on by default), a background probe after startup queues a pull (embeddinggemma
  is about 620 MB); that is the only new outbound effect. Turn it off with `SPOOR_OLLAMA_AUTO_PULL=false` or on Admin,
  Embedding. The compose override's `ollama` service may start after Spoor: the probe repeats every 5 minutes.
- *Secrets key.* Not needed until an instance admin wants to store an API key in the database (section 3, "Secrets key").
  Cloudflare Workers AI, Gemini and OpenAI-compatible providers have no env variables in this release and need it when they use
  a key.
- *API changes for scripts.* `/api/v1/instance` lists only `local` and the env providers (every pickable model:
  `GET /api/v1/embedding/models/enabled`); `GET /api/v1/status` moves the per-model list to `embedding.models`. Archives exported
  from 0.10 with a pinned model are refused by a 0.9.1 importer.
- *Live dashboard.* `/live` (and `GET /api/v1/live`) shows the running sessions of every project you can see; no setting.
- *CLI.* Install the matching CLI (`npm i -g spoor-memory@0.10.0`), then run `spoor init` again and commit the updated
  `.claude/settings.json`: the `npx` fallback in the SessionStart hook pins the release, so the next session start in a repo set
  up with an older `spoor init` asks for it otherwise.

**Upgrading to 0.9 (MCP SDK 2.x, skills, one-click update).** Back up first, as always; the migrations run at startup.
Nothing new is required: the only new environment variables, service and volume belong to one-click update, which is
optional and off.

- *One-click update.* The repository's `docker-compose.yml` gains the `updater` service (it does not start without
  `COMPOSE_PROFILES=updater`), the internal network `updater`, which `app` now joins, and the volume
  `spoor-updater-state`. With your own compose file nothing changes until you copy those parts. To switch the feature
  on see "One-click update" below; an instance already on `:latest` needs only the profile and the secret. From 0.9 on,
  a server started on a database that a newer version migrated refuses to work instead of running silently.

- *MCP endpoint.* The server moves from `@modelcontextprotocol/sdk` 1.32.1 to `@modelcontextprotocol/server` 2.4.0 (pinned).
  `/p/<slug>/mcp` now serves two protocol eras on the same URL: revision 2026-07-28 (stateless: no `initialize`, no
  `Mcp-Session-Id`) and the 2025-era revisions with `initialize` and a session, as before. Existing `.mcp.json` files, tokens
  and clients keep working unchanged; nobody has to rerun `spoor init`. Two things to know when you run several app
  containers behind a load balancer: a 2026-07-28 request can land on any container, while a 2025-era session still lives in
  the memory of the container that created it (as in 0.8: the client re-initializes after a 404).
- *Live sessions.* Migration 0013 adds the table `live_sessions`. Agent sessions report what they do to the new Live page
  of each project through Claude Code hooks, so each repo needs one `spoor init` with the 0.9 CLI, committed
  (`.claude/settings.json` gains five hook entries that run `spoor hook report`); until then its sessions show "activity
  not reported". The reporter starts one short process per prompt and per tool call on the developer's machine and makes
  one small request (`POST /p/<slug>/api/live`, 204, not in the request log); it never blocks the agent and stays silent
  when the server is away. Teammates need the 0.9 CLI as well: an older CLI run by the new hook entries prints its help
  text to stderr and exits 0, so nothing breaks and nothing is reported. A teammate without the CLI on PATH (only the
  `npx` fallback of SessionStart runs) reports nothing either and shows up as an MCP client only. Retention needs no setting: the server keeps
  the running sessions and, of the finished ones, as many as fit into five per project, always at least the newest (a
  session beyond those that went silent without an end is dropped a day later); the hourly `purge-ephemeral` job and each new session enforce it. The server
  refuses more than 600 events a minute per token (429) and more than 20 live sessions per person and project, and leaves
  the table out of backups and exports. A project admin switches reporting off per project (`live.enabled` in the project
  settings). A 0.9 CLI against an older server gets 404 and stops reporting for an hour at a time.
- *Node.* The image stays on Node 22 and builds from source still need Node 22 or later (the SDK itself needs 20 or later).
  Nothing changes for CLI users.
- *Origin and Host validation.* The MCP endpoint now refuses a **browser** request from another site, as the MCP
  specification requires: a request that carries an `Origin` header must come from the host of `SPOOR_PUBLIC_URL` or from a
  loopback address (`localhost`, `127.0.0.1`, `[::1]`, for a local inspector), and the `Host` it addressed must be one of the
  same; otherwise it gets 403 before the token is looked at. The comparison is by host name, the port does not matter.
  Requests **without** `Origin`, which is every agent, CLI and server-side client, are not checked, so container DNS names
  (`http://spoor:3000`) and Host-rewriting proxies keep working for them. Only a browser-based MCP client is affected: keep
  `SPOOR_PUBLIC_URL` equal to the public origin and let the proxy pass `Host` through (the bundled Caddy profile does).
- *Stricter request checks.* A POST to the MCP endpoint whose `Content-Type` is not `application/json` now gets 415 before the
  body is read. A client that calls a tool it is not allowed to see (a viewer token calling a write tool) gets the JSON-RPC
  error `-32602` instead of an error result. No supported client depended on either.
- *"MCP sessions"* on Admin, Status and Usage now counts open sessions of 2025-era clients only. A falling number after
  clients update is expected, not a fault.
- *Migrations 0011 and 0012 (skills).* 0011 adds the `skills` space, its shape check and a unique index on the skill name;
  0012 extends the library guards (`SPL01`, `SPL02`) to skills and renames slugs shaped `k<n>` (now reserved for skill
  handles, `K5`) to `x-k<n>`. As with the Library release, the app log shows one line `migration notice: skills_guards: …`
  with three counts: items renamed, items not renamed because `x-k<n>` was taken (still reachable by handle or uuid), and
  items whose body contains `[[k<n>]]`. Open those and re-save them as `[[x-k<n>]]`; bodies are not rewritten.
- *Who may write skills.* No new right: whoever may write the library (project admins, instance admins, members with the
  library editor flag; in the shared space instance admins and shared editors) may write skills. Every project gets the new
  setting `skills.optional` (default empty), which only project admins change.
- *Export archives.* The format string stays `spoor-export/1`, but an archive, a Markdown zip or a backup's project zip of a
  project that has skills now contains `skills/<slug>.md` entries and `skills` rows in the manifest. A server older than 0.9
  rejects such an archive (`invalid_archive`), so upgrade the target instance before moving a project with skills to it.
  Archives without skills import everywhere as before, and 0.9 imports archives from older versions. An import never changes
  which optional shared skills a project has switched on.
- *Rolling back to 0.8.x*: restore the dump taken in step 1 (a 0.8 image does not know migrations 0011 and 0012 and is not
  supported on a 0.9 database).

**Upgrading to 0.8 (Backups).** Migration 0010 adds `instance_settings`, `export_tasks` and `projects.restored_from`; nothing to
do apart from the usual backup. The image now carries `postgresql-client-17` (the image is larger). With the repository's
`docker-compose.yml` the new volume `spoor-backups` and `SPOOR_BACKUP_DIR` come with it; with your own compose file add
`SPOOR_BACKUP_DIR: /var/lib/spoor/backups` and `volumes: - spoor-backups:/var/lib/spoor/backups` (a bind mount must be writable
by uid 1000) to the app service, or backups stay unavailable. Scheduled backups are off until an instance admin enables them on
Admin, Backups. Rolling back to 0.7.x: restore the dump taken in step 1 (the 0.7 app does not know migration 0010; a 0.7.x image started on a 0.8 database is not supported).

**Upgrading from 0.1.0 to the Library release.** Migrations 0003 and 0004 run at startup under the advisory lock, before any
library page can exist; no action is needed apart from the backup. 0003 adds the `library` space, the `memberships.library_editor`
column and a shape check; 0004 adds the edge and revision guards (`SPL01`, `SPL02`) and renames slugs shaped `l<n>` (reserved for
library handles) to `x-l<n>`. The app log shows one line `migration notice: library_guards: …` with three counts: items renamed, items not renamed because `x-l<n>`
was already taken (they stay reachable by handle or uuid), and items whose body contains `[[l<n>]]`. Open those items and re-save
them as `[[x-l<n>]]`; bodies are not rewritten, because revisions are append-only, and the next save would otherwise read the link
as a library handle. Exports stay `spoor-export/1`, but a server still on 0.1.0 rejects an archive that contains library pages
(`invalid_archive`), so upgrade the target before moving such a project. Rollback is a restore of the backup (see above): the
migrations are forward-only.

**Upgrading to a release with migration 0007 (one superseder per item).** No action is needed apart from the backup. Before 0007
builds a unique index on supersedes links, it repairs items that more than one item supersedes: the earliest successor stays,
and each later one becomes a `refines` link (or is dropped when that `refines` link already exists). Statuses do not change. When
it changed anything, the app log shows one line `migration notice: edges_one_superseder: N extra supersedes edge(s) turned into
refines, M deleted`. The later successors stay active; supersede them by hand if one of them should be the current version.

**Re-embed on model change.** Vectors are tagged with the model that made them (`local:Xenova/multilingual-e5-small@q8/384`).
Search only reads vectors of the project's active model, so a model change never mixes spaces.

- *A project admin switches the provider or pins a model* (project Settings, Embedding, or the instance default or the provider's
  default model changes): the project gets a target model and the `reembed` job (every minute) builds an index for it and
  re-chunks the items into pending chunks of the new model, which `embed-pending` embeds behind fresh writes (0.10, ADR-0065);
  meanwhile new writes are embedded for both models. Search keeps using the old model throughout. When nothing is missing, one transaction switches the
  active model; old vectors are deleted in batches and an unused index is dropped. Progress is on the project's Settings page and at
  Admin, Jobs. A job that stops (restart, outage) resumes on its own; an instance admin can press Run now.
- *You upgrade to an image whose default model differs*: the image carries only its own model, so affected projects search full-text
  only (results say `vector search unavailable (re-embedding)`) and skip the duplicate check until their re-embed cuts over. A few
  thousand items take minutes. Do such upgrades in a quiet hour.
- Switching to OpenAI or Voyage sends every item's text to that vendor.

**Ollama embeddings (optional, ADR-0026).** `embeddinggemma` served by Ollama finds reworded and non-English questions clearly
better than the built-in model (benchmark, vectors only, 256 items: paraphrase MRR 0.78 against 0.48, Czech questions 0.70
against 0.36). It needs a second service, so it is opt-in:

1. Run Ollama 0.11.10 or newer. Spoor pulls the configured model itself (below); `ollama pull embeddinggemma` (about
   620 MB) on the Ollama host does the same by hand.
2. Set `SPOOR_OLLAMA_URL` (from the compose stack, the host's Ollama is `http://host.docker.internal:11434`; on Linux add
   `extra_hosts: ["host.docker.internal:host-gateway"]` to the app service or run Ollama as a compose service) and restart.
   Ollama has no authentication: keep its port off the public network.
3. A project admin picks `ollama` under Settings, Embedding; the re-embed job does the rest. `SPOOR_EMBEDDING_DEFAULT=ollama`
   makes it the provider new projects start with.
4. Nothing to tune by default: the cosine scale differs (embeddinggemma scores reworded duplicates 0.65 to 0.94 where the
   built-in model scores them 0.88 to 0.96), so a project whose active model is embeddinggemma takes its own defaults,
   `dedupe.threshold` 0.75, `dedupe.related_min_cos` 0.50 and `dedupe.refuse_threshold` 0.90 (agents' near-copies at or
   above it are not saved), from the moment the re-embed cuts over (ADR-0028). Only keys nobody set follow the model: a
   project that had saved a value keeps it, on the old model's scale, so check the numbers under Settings, Duplicates after
   switching. Other Ollama models keep the built-in model's defaults (0.87, 0.70, refusal off) and need tuning by hand.
   Identical text is refused whatever the threshold. Saved near-duplicates are listed under Review, Possible duplicates.

Item text is sent to the Ollama host and nowhere else. Ollama unloads an idle model after 5 minutes, so the first search after
a pause waits for the model to load; set `OLLAMA_KEEP_ALIVE=-1` on the Ollama server to keep it
loaded. While Ollama is down, writes succeed with embeddings pending and search is full-text only; the model backs off (1, 2, 4 up to 30 minutes between attempts) and the backlog is embedded once it answers again ("Embeddings stay pending" in section 8).
**Spoor manages the Ollama server (0.10, ADR-0070).**

- *Probe.* After startup (in the background, so a slow Ollama never delays readiness), every 5 minutes (job
  `embedding-probe`) and on "Check now", Spoor reads `/api/version`, `/api/tags` and `/api/ps` of every enabled Ollama
  provider (5 s each). The Status and Embedding pages show the version, the models present and the loaded ones. No
  other provider is probed on a timer, because a test call can cost money.
- *Auto-pull.* A model that is enabled in Spoor but missing on the Ollama server is pulled in the background (job
  `ollama-pull`, one pull per Ollama at a time, progress on the Embedding page). It triggers after the startup probe,
  after every periodic probe (so an Ollama that starts after Spoor is handled), and when embedding gets "model not
  found"; enabling a model again pulls it at once when the last probe did not list it (also with auto-pull off). Limits:
  at most one automatic pull per model per hour; after 3 failed automatic pulls in a row it stops for that model
  ("Auto-pull stopped after 3 failures") until "Pull again", enabling the model again while it is missing, or a change
  of the provider's URL, key or another request setting (a label or default model edit does not count). Auto-pull is on
  by default, off for a provider with a bearer key; `SPOOR_OLLAMA_AUTO_PULL=true|false` sets and locks it for the env
  provider. While a pull of a missing model runs, the model is `pulling`: its chunks wait as pending, search is
  full-text only for projects on it. After the pull, its waiting chunks start again at once. A pull with no progress for
  120 s fails; a pull interrupted by a restart is picked up again by whichever replica runs the job 2 minutes later
  (Ollama resumes partial downloads). Finished pull rows are deleted after 30 days.
- *Model digests.* Ollama names such as `embeddinggemma` (`:latest`) can move to new weights, for example when the
  Ollama container is recreated. Spoor stores the digest it first sees for each model and compares it at every probe and
  pull. A different digest sets the model to `model_changed`: Spoor stops embedding that tag (no request is sent;
  queries of projects on it are full-text only) and the Status page says "The weights of <model> changed on <provider>".
  The stop stays while the Ollama server is unreachable (a restart does not lift it). Then either **Accept new weights** on the Embedding page (vectors made with the old weights stay; audited as
  `embedding.model.accept_digest`), or add the model again with a new variant and move the projects to it, which
  re-embeds them. A "Pull again" of a present model warns about exactly this.
- *Model check.* The first time Spoor sees a model (and after each pull) it asks `/api/show` whether the model can embed
  and whether its width matches the configured dims; a mismatch shows as `dims_mismatch` on the model.

Other models work by name (`SPOOR_OLLAMA_EMBED_MODEL`, `SPOOR_OLLAMA_EMBED_DIMS`); the prompts of `embeddinggemma` and
`nomic-embed-text` are built in, any other model is sent plain text. `nomic-embed-text` v1.5 is English only. Changing the
model or dimensions later is a model change like any other (re-embed). Speed on CPU-only hosts has not been measured; Docker
on macOS gives containers no GPU, so run Ollama natively there.

### One-click update

Since 0.9 an instance admin can install a newer release from Admin, Status: one button, a confirmation, and Spoor takes a
full backup, replaces its own container, checks that the new version is healthy and goes back to the old container when it
is not. It is **off by default** and you have to opt in on the host, because it needs something Spoor otherwise never has:
access to Docker.

**What you are trusting.** Whoever can talk to the Docker socket is root on the host: they can start any container with any
host directory mounted. So the socket is never given to `app`, the container that serves the network, parses uploads and
holds every dependency. It is mounted into one small extra service, `updater`, which

- runs the same image with another entry point (`node dist/updater.js`): Node's standard library, zod and the version
  compare, nothing of the web server, and it does not know the database;
- has no published port and sits only on the compose network `updater`, which is `internal` (not reachable from outside
  the host); the app is the only other service on it;
- answers only requests that carry `SPOOR_UPDATER_SECRET`, and takes exactly two inputs from them: a version `x.y.z` and
  a run id (a UUID). There is no way to hand it an image name, a container name or a command;
- can do one thing with the socket: pull `<repository>:<x.y.z>` of its configured repository (default
  `ghcr.io/spectado/spoor-memory`), and replace the single container of its configured service (default `app`) in its own
  compose project with one made from that image. It refuses unless the pulled image comes from that repository, carries
  that version in its `org.opencontainers.image.version` label and is newer than the running one. It never downgrades;
- runs as uid 0 inside its container because the socket belongs to root, with every capability dropped, a read-only root
  filesystem, `no-new-privileges`, 128 MB of memory and 64 processes.

A compromised app can therefore ask for a newer official release to be installed, and nothing else. A compromised updater
is a compromised host; that risk is the price of the feature, and the reason it is a separate, optional service. Pulls are
anonymous and the image is not signature-checked beyond the registry's own digest.

The updater reads the app container's definition (which includes its environment: database URL, admin password, API keys)
to copy it into the new container. None of it is written to its log, its state file or its answers; those hold fixed codes
and Spoor's own messages only.

**Requirements.**

- Docker Engine 25.0 or newer (API 1.44; tested on Engine 29) with the normal root daemon, and `docker compose`.
  **Podman and rootless Docker are not supported**: the socket path and its ownership differ, and nothing was tested
  there.
- `SPOOR_IMAGE=ghcr.io/spectado/spoor-memory:latest`. A version tag, a digest, a local build or another repository is
  refused (below).
- A working backup directory (section 5): the update does not start without it.
- One app container on the database. A second Spoor instance connected to it stops the update (`other_instances`).
- The service must not use anonymous volumes (the repository's compose file has none): they would not follow it into the
  new container.

**The `:latest` rule.** One-click update works only while the service runs the floating tag `:latest` of the official
repository. The updater moves the local `:latest` to the release it installed, so the compose file, the running container
and the image agree afterwards and a later `docker compose up -d` has nothing to do. With `SPOOR_IMAGE` pinned to `x.y.z`
that cannot work: the compose file would still name the old version, and the next `docker compose up -d` would quietly put
it back. So a pin turns one-click update off (the Status page says "not `:latest`"), and that is also how you switch it off
for a while without removing the updater: set `SPOOR_IMAGE` back to a version tag and run `docker compose up -d`.

The known cost of `:latest` is that `docker compose pull && docker compose up -d` installs whatever is newest, with no
backup taken by Spoor and no rollback; keep taking the backup first when you upgrade by hand (steps 1 to 3 above). What
used to make a floating tag dangerous, an older image started by accident on a migrated database, is caught since 0.9: such
a server writes nothing and says so (below, "The database is newer than this server").

**Enable.**

```sh
# .env
SPOOR_IMAGE=ghcr.io/spectado/spoor-memory:latest
COMPOSE_PROFILES=updater                  # with caddy: COMPOSE_PROFILES=caddy,updater
SPOOR_UPDATER_SECRET=<openssl rand -hex 32>
```

```sh
docker compose pull && docker compose up -d
docker compose ps        # app healthy, updater running
```

Back up first if this changes your image (from a pin or a local build to `:latest`): it is an ordinary manual upgrade to
the newest release. `app` is recreated once, because it gets the secret and joins the `updater` network. Then open Admin,
Status: when a newer release exists, the notice offers "Update to x.y.z", or says why it cannot (the reasons are in the
table further down). With your own compose file, copy the `updater` service, the `updater` network, the
`spoor-updater-state` volume and the two lines on `app` (`SPOOR_UPDATER_SECRET` and `networks: [default, updater]`) from
the repository's `docker-compose.yml`. The updater finds the app through the Compose labels of its own project, so both
must be services of one compose project.

If the profile is on and the secret is empty or shorter than 32 characters, the updater prints the reason and exits, and
Docker keeps restarting it; a secret shorter than 32 characters also stops the app with a configuration error.

**Disable.**

```sh
docker compose rm -sf updater     # stop and remove the container that holds the socket
# .env: remove `updater` from COMPOSE_PROFILES, empty SPOOR_UPDATER_SECRET, optionally pin SPOOR_IMAGE
docker compose up -d              # recreates app without the secret
docker volume rm spoor_spoor-updater-state   # optional: the updater's state file
```

Taking the profile out of `.env` alone is not enough: `docker compose up -d` leaves a container of a switched-off profile
running. The `updater` network stays (it is empty and internal).

**What happens when an admin presses "Update now".**

1. *Checks.* The server refuses unless the version is the newest release it knows, backups are available, no other Spoor
   instance is connected and no backup, restore or other update is running; then the updater runs its own checks
   (the table below). Nothing has changed so far. The run is written to `update-state.json` in `SPOOR_BACKUP_DIR` and to
   the audit log (`instance.update_start`).
2. *Download.* The updater pulls `ghcr.io/spectado/spoor-memory:<x.y.z>` and checks that it is that release. Spoor works
   as usual meanwhile. A failure here ends the run with nothing changed.
3. *Quiet.* The scheduler and the export runner stop, MCP sessions are closed, and every request gets 503 `maintenance`
   ("An update is running"), except `/healthz`, the web app's own files, `GET /api/v1/me` and the update's run: enough
   for the Status page to load and show the progress when someone reloads it or opens it on another device. Requests in
   flight get up to 30 seconds. This is where the downtime starts.
4. *Backup.* A full backup of the now quiet database, kind `pre-update` (kept at least 14 days, listed on Admin, Backups).
   **If it fails, the update is cancelled** and Spoor goes back to work.
5. *Swap.* The updater starts a short-lived worker container from the **new** image (so a bug in the swap can be fixed by
   the release that is being installed). The worker points the local `:latest` at the new image, stops the app container
   (with its stop grace period), renames it to `<name>_spoor_prev` (`spoor-app-1_spoor_prev`) and creates and starts a new
   container with the same name, environment, volumes, networks, ports, limits and Compose labels: what `docker compose up`
   would have made. If any of that fails, it removes the new container, renames the old one back and starts it.
6. *Health wait.* The worker watches the new container every 2 seconds until Docker reports it healthy and `/healthz`
   answers `ok` with the new version. It gives up and **rolls back** when the container
   restarts twice, exits, reports another version, or is not healthy after 10 minutes. The limit moves on, to 60 minutes at
   most, while the container runs without a restart and `/healthz` still says `starting`, which is what a long migration
   looks like.
7. *Afterwards.* The new server finds the open run at its start and records it as succeeded (audit `instance.update`).
   The worker meanwhile replaces the updater container itself, so it runs the new image too. The old updater is not
   stopped first: it is renamed and keeps running until the new one answers, so there is always an updater to supervise
   the worker. If that fails the old updater is put back and the run carries the warning `updater_not_refreshed`. Then
   the worker deletes the old app container and writes its outcome, with any warnings; the server picks those up within
   seconds (audit `instance.update_warning` when there are any) and the Status page shows them.

Signed-in people stay signed in. Agents are disconnected for the downtime and reconnect on their own. Expect a few
minutes: the backup, the stop, and a start of up to two minutes (migrations, model load). The Status page follows the run
through the restart and shows the outcome, the name of the backup and, on a failure, the reason; the last run stays there.
`docker compose logs updater` has the whole story, including the worker's lines.

One-click update replaces the image and nothing else. It does not touch `docker-compose.yml`, `.env`, the database
container or Caddy. When a release's upgrade notes ask for a compose or `.env` change, make it by hand (`git pull`, edit,
`docker compose up -d`).

**Why the button is not offered.** The Status page shows the reason; `GET /api/v1/status/update` has it as
`updater.reason`.

| reason | meaning and fix |
|---|---|
| `tag_not_latest` | `SPOOR_IMAGE` is a version tag or a digest. Use `:latest`, or keep the pin and upgrade by hand |
| `repo_not_allowed` | the container does not run an image pulled from the official repository (a local build, `build:`, a mirror). Set `SPOOR_IMAGE`, or `SPOOR_UPDATER_IMAGE_REPO` on the updater for your own mirror |
| `not_newer`, `version_unknown` | the running image is already that release or newer, or carries no usable version label (a `develop` or `sha-` build) |
| `leftover_previous` | a container `…_spoor_prev` of an earlier update still exists; see "When it fails" |
| `multiple_instances`, `not_found` | the updater's compose project has more than one container of the service (`--scale`), or none; `not_found` also when the service is not called `app` (`SPOOR_UPDATER_SERVICE`) |
| `self_not_found` | the updater cannot find its own container or its Compose project label: it was not started by `docker compose`, or runs with a custom `hostname:` |
| `no_shared_network` | updater and app share no network; restore `networks: [default, updater]` on `app` |
| `anonymous_volume` | the app container has an anonymous volume; give it a name or a bind mount |
| `docker_unreachable`, `docker_too_old` | the socket is not mounted or not answering, or the Engine is older than 25.0 |
| `updater_unreachable` | the secret is set but the updater does not answer: profile off, container down (`docker compose ps updater`, `docker compose logs updater`), or a secret that differs between the two |
| `updater_outdated` | the updater speaks another protocol than this server; `docker compose up -d` recreates it from the current image |
| `backups_unavailable` | no usable backup directory (section 5) |
| `update_running` | an update is running already |

**When it fails.** The Status page (and `run` in `GET /api/v1/status/update`) names the outcome; the code is in
`error_code`. Read `docker compose logs updater` first. The cases, from harmless to manual:

- **Nothing was changed** (`pull_failed`, `image_mismatch`, `pull_timeout`, `backup_failed`, `updater_unreachable`,
  `target_changed`, `worker_failed`, `interrupted`, or one of the reasons above): the old container never
  stopped, or was only made quiet and went back to work. The image that was downloaded for the attempt is removed again.
  Fix the cause (registry reachable, disk space for the image and the backup) and press the button again.
- **Not confirmed** (`apply_timeout`): the server asked the updater to start, then heard nothing useful from it for 5
  minutes and went back to work. Almost always nothing was changed. If the updater's worker did start after all, Spoor
  restarts shortly afterwards; the new version then finds the run, asks the updater and records the update as succeeded
  (or the old one comes back and records the rollback). Anything written in between is not in the `pre-update` backup.
- **Rolled back** (`crash_loop`, `exited`, `wrong_version`, `health_timeout`, `swap_failed`, `container_gone`): the new
  version did not come up and the old container runs again, with its data as the new version left it. The failed container
  was removed, and its log with it; before that, its last 40 log lines were copied into the updater's log (the lines
  starting with `  | ` in `docker compose logs updater`), which is where to read why it failed. The `pre-update` backup
  named in the run is there if you need it, and the image of the failed release is removed from the host. The local
  `:latest` points at the old image again (if the run carries the warning `tag_not_restored` it does not: see the table
  of warnings before you run any compose command), but the registry's does not: a
  `docker compose pull` would fetch the failed release, so do not pull until a fixed release is out (or pin `SPOOR_IMAGE`
  to the running version).
- **The database is newer than this server.** The new version ran its migrations, then failed, and was rolled back. The old
  version finds a database it does not know and refuses to touch it: it migrates nothing, writes nothing, runs no jobs,
  and answers only `/healthz` (503, `"status":"unhealthy"`, `"checks":{"schema":"newer"}`), 503 `schema_newer` on the API
  and a plain page with these two ways out on every other path. It does not exit, so there is no restart loop. The
  restore built into Spoor is not available in this state. Choose:

  1. *Go forward: start the newer version again.* Nothing is lost. Right when the failure was a slow start or something
     you have fixed since.

     ```sh
     docker compose pull app && docker compose up -d
     docker compose logs -f app
     ```

  2. *Go back: load the `pre-update` backup into an emptied database.* Everything written after that backup is lost (the
     backup was taken with Spoor already quiet, so that is normally nothing). The name is on the Status page before the
     restart, in `update-state.json` and in the directory listing below.

     ```sh
     docker compose exec app ls /var/lib/spoor/backups/backups          # find <id>, e.g. 20261128T101500Z-pre-update
     docker compose cp app:/var/lib/spoor/backups/backups/<id>/database.dump ./database.dump
     docker compose stop app

     # empty the database: drop everything the runtime role owns, give it its rights and the migration schema back
     docker compose exec -T db psql -v ON_ERROR_STOP=1 -U spoor -d spoor <<'SQL'
     DROP OWNED BY spoor_app;
     GRANT CONNECT, TEMPORARY ON DATABASE spoor TO spoor_app;
     GRANT USAGE, CREATE ON SCHEMA public TO spoor_app;
     CREATE SCHEMA drizzle AUTHORIZATION spoor_app;
     SQL

     # load the dump in one transaction: it succeeds as a whole or changes nothing
     docker compose exec -T db pg_restore -U spoor -d spoor --no-owner --role=spoor_app \
       -n public -n drizzle --single-transaction --exit-on-error < ./database.dump

     docker compose start app
     ```

     `DROP OWNED` removes the tables of both schemas, including the ones the newer version added; the extensions belong to
     the superuser and stay. The `--clean` restore of section 6 is not enough here, because it leaves the newer version's
     new tables in place. Everyone signs in again (sessions are not in a backup). Delete `./database.dump` afterwards: it
     holds password hashes and token hashes. As after any rollback, do not `docker compose pull` until a fixed release is out.

- **Outcome not known** (`unknown`, `deadline_passed`, `not_restarted`): the server that answers is the previous version
  and went back to work, but it could not learn from the updater how the run ended (after a restart the updater did not
  answer for two minutes, or it did not finish in time). Look at `docker compose ps` and the updater's log, then treat it
  as one of the cases here.
- **Stuck** (`rollback_failed`, `resume_exhausted`, `worker_failed` on a run that had started the swap): the swap stopped
  half-way and the updater could not put the old container back. A worker that dies is resumed by the updater twice
  before it gives up, and while a run is open without a worker the updater looks again every 15 seconds, so a Docker
  daemon that was restarting or briefly refused a call does not end here (it gives up when Docker refused to start a
  worker ten times in a row). After that it is your turn. Look first:

  ```sh
  docker ps -a --filter label=com.docker.compose.project=spoor --filter label=com.docker.compose.service=app
  docker compose exec updater cat /state/update-state.json     # phase, error_code, container and image ids
  ```

  (The names here assume the compose project `spoor`, as in the repository's file; with another project name the
  containers are `<project>-app-1` and so on.) `spoor-app-1_spoor_prev` is the old container, stopped and complete;
  `spoor-app-1`, if it exists, is the new one. **Do
  not run `docker compose up -d` while a `_spoor_prev` container exists**: Compose takes it for a second container of the
  service and starts it next to the other one. To go back to the old version:

  ```sh
  docker rm -f spoor-app-1                                # the new container, if there is one
  docker rename spoor-app-1_spoor_prev spoor-app-1
  docker start spoor-app-1
  # point the local tag at the image the old container runs, so the next `docker compose up -d` keeps it
  docker tag "$(docker inspect -f '{{.Image}}' spoor-app-1)" ghcr.io/spectado/spoor-memory:latest
  ```

  To keep the new version instead, when `spoor-app-1` is healthy and only the cleanup failed:

  ```sh
  docker rm spoor-app-1_spoor_prev
  ```

  Either way finish with `docker compose restart updater`, which removes leftover worker containers. If the old version
  then shows "The database is newer than this server", continue there.

Warnings on a finished run, none of which stops Spoor:

| warning | meaning and fix |
|---|---|
| `previous_not_removed` | the update succeeded but `spoor-app-1_spoor_prev` is still there. It blocks the next update (`leftover_previous`), and a `docker compose up -d` would start it next to the new container. Remove it first: `docker rm spoor-app-1_spoor_prev` (or `docker compose restart updater`, which removes it) |
| `tag_not_restored` | rolled back, but the local `:latest` still names the image of the release that failed, so the next `docker compose up -d` would install it, without a backup and without the health watch. Shown on the Status page with the failed run. Before any compose command, run the `docker tag` line above (it points `:latest` at the image the running container uses); do not `docker compose pull`, which fetches the failed release again |
| `updater_not_refreshed` | the app is updated, the updater still runs the old image. `docker compose up -d` recreates it |

The updater replaces itself without a gap: the old one keeps running (as `spoor-updater-1_spoor_prev`) until the new one
answers, and if the worker dies in the middle, whichever updater is left tidies up within 15 seconds (the new one removes
the old; an old one whose successor never started takes its name back). So a `spoor-updater-1_spoor_prev` container
should not stay. If one does, or no updater is running at all, remove what is left **before** `docker compose up -d`,
which would otherwise start the leftover as a second updater on the same state volume:
`docker rm -f spoor-updater-1_spoor_prev; docker compose up -d`. A worker container that was never cleaned up shows in
`docker ps -a --filter label=spoor.updater.worker` and can be removed.

**After an update.**

- *A one-time restart is possible.* The new container is built to be what Compose would have created, so
  `docker compose up -d` afterwards normally reports it as up to date. That was verified on Docker Engine 29 with Compose
  5.6; another Compose version may compare differently and recreate `app` once, and it will whenever `docker-compose.yml`
  or `.env` changed in the meantime. That restart is harmless: same image, same data.
- *Old images stay on disk.* Each successful update leaves the previous image behind, untagged, about as large as the new
  one. Nothing removes it for you: `docker image prune` deletes untagged images once no container uses them (all untagged
  images on the host, not only Spoor's). The image of an attempt that failed, was rolled back or was replaced by a newer
  request is removed by the updater itself.
- *A value you set to the image's own default follows the image.* The updater rebuilds the container from what Docker
  reports, and there a variable the compose file sets to exactly the old image's default looks like that default. The
  repository's compose file has one such line, `SPOOR_PG_BIN_DIR`. After a one-click update the container has the **new**
  image's default for it; a container Compose creates later has the compose file's value. They differ only when a release
  changes that default, and then the image's value is the one that fits the image. If you need a fixed value, set one
  that differs from the image default.
- *CLI users* still install the matching CLI (`npm i -g spoor-memory@<server version>`); every session start says so
  when the versions differ, as after any upgrade.

Not part of this: automatic or scheduled updates, downgrades, a pinned tag, several app containers, private registries,
image signature checks, updating Postgres or Caddy, and restoring the database for you after a failed migration.

### Update check

The server tells instance admins when a newer Spoor release exists. This is the only outbound call it makes on its own
(embedding providers you configure aside).

- What it does: a plain `GET` of `SPOOR_UPDATE_URL` (by default `deploy/latest-release.json` on the repository's `main` branch),
  shortly after start and then at most every 6 hours while the server is used. After a failure it waits 1 hour. Timeout 3 s;
  it reads at most 8 KiB of the reply and treats anything longer as a failure.
- What it sends: nothing about you. No version, host name, instance id, user or project data; the User-Agent is `spoor`.
- What it shows: "Update available: X.Y.Z" in the sidebar footer and on `/admin/status`, for instance admins only, linking to the
  release notes on GitHub. With one-click update enabled (above) the Status page can also install that release. The CLI's session digest prints one line a day ("Spoor X.Y.Z is available; this server runs A.B.C. Ask
  your instance admin to update."); it learns this from the server, never from GitHub itself.
- When it fails (no network, a proxy, a bad file) nothing is shown and nothing breaks. No request waits on it.
- Switch it off: `SPOOR_UPDATE_CHECK=off` in `.env`, then `docker compose up -d`. Air-gapped hosts can instead serve a copy of the
  file and set `SPOOR_UPDATE_URL`.

The file holds `{"schema":1, "version", "npm", "image", "released_at", "url"}`. The server accepts only a stable `x.y.z` whose npm
and image versions equal `version`, and a `url` on `https://github.com/SPECTADO/`. Pre-releases are never announced.

## 8. Troubleshooting

**Health.** `GET /healthz` returns `{"status":"ok","version":"…","checks":{"db","migrations","embedding"}}`. 503 `starting` means a
check is still `pending` or `loading` (normal for the first minute); `embedding: failed` means the default provider could not load
(wrong `SPOOR_MODEL_DIR`, a missing API key for the configured default); 503 `unhealthy` means the database is unreachable, or, with `"schema":"newer"` among the checks, that a newer Spoor migrated the
database (section 7, "When it fails"). The app
retries startup steps every 2 s up to 30 times, then exits and Docker restarts it.

**Logs.** `docker compose logs -f app` (JSON, pino). Each request line carries a request id; the same id appears in `internal` error
responses (`request_id`) and in the UI's error panels, so a user report maps to a log line. `LOG_LEVEL=debug` for more. Database:
`docker compose logs db`.

| symptom | likely cause and fix |
|---|---|
| a link request or a search into a linked project answers `not_found` | the link is not active, the user is not a member of the provider (user tokens read a provider only while their user is a member of it), or a service token was not approved on the link by the provider's admin; the answer is the same for an unknown project on purpose |
| Links panel says the scan skips a link ("different models") | the two projects use different embedding models, so their vectors cannot be compared; the scan does nothing for that link until both follow the same model |
| Admin, AI judge shows an error excerpt and `link-judge` waits | the last provider call failed (auth, a wrong model name, unreachable); the job backs off for 30 minutes after a failure and resumes after a call succeeds; use **Test** on the page. A reply the model made that is not a valid verdict is not an error: it counts as a call and stores no verdict |
| the judge used up its calls early | every HTTP request that carries item text is one call, an invalid reply and a JSON-mode retry of an OpenAI-compatible server included; raise `max_calls_per_day` on Admin, AI judge or lower `top_k_per_item` |
| `docker compose up` stops with "set POSTGRES_PASSWORD" | a required `.env` value is empty |
| app exits at once, log says `invalid configuration` | read the listed variables; common: admin password under 12 characters, `SPOOR_EMBEDDING_DEFAULT=openai` without a key, both `X` and `X_FILE` set |
| app exits: extension `vector` missing | external Postgres without pgvector, or `DATABASE_MIGRATE_URL` unset and the extensions not created by hand |
| `permission denied for database` / schema `drizzle` | the runtime role lacks `CREATE` on the database; set `DATABASE_MIGRATE_URL` or `GRANT CREATE ON DATABASE spoor TO spoor_app` |
| Admin, Backups says "unavailable" | the reason is on the status card: `no_backup_dir` (set `SPOOR_BACKUP_DIR`), `dir_not_writable` (a bind mount must be writable by uid 1000), `pg_tools_missing` (`SPOOR_PG_BIN_DIR` wrong or an image without `postgresql-client-17`) or `pg_version_mismatch` (the client tools are older than the Postgres server: use a client of the server's major version) |
| backup or restore answers 503 `busy` | another backup, verify or restore (possibly in another container) holds the lock, or an import or export is running; retry in a minute |
| restore refused: `other_instances` | another Spoor app container is connected to the database (its `application_name` starts with `spoor:`); stop it, then prepare again. `backup_too_new` means the backup has migrations this image does not know: run the newer image first |
| every page answers 503 `maintenance` | a full restore or a one-click update is running (the message says which; `/healthz` stays 200); the web UI shows its progress. An update that does not end: section 7, "When it fails". If it stays after a failed restore (the dialog says "Spoor could not finish the restore": the failure came after the commit), restart the app container; `restore-state.json` in `SPOOR_BACKUP_DIR` and the `instance.restore` audit row tell what happened |
| every page says "The database is newer than this server", `/healthz` has `"schema":"newer"` | an older image runs on a database a newer Spoor migrated, usually after a one-click update that was rolled back; nothing was written. Two ways out in section 7, "When it fails" |
| Admin, Status offers no "Update to x.y.z" | one-click update is not enabled, or the page names the reason (`tag_not_latest`, `updater_unreachable`, …): the table in section 7, "One-click update" |
| the `updater` container restarts in a loop | `SPOOR_UPDATER_SECRET` is empty or shorter than 32 characters while the `updater` profile is on; its log says which |
| login works in `curl` but the browser shows 403 `forbidden_origin` | `SPOOR_PUBLIC_URL` differs from the URL in the address bar (scheme, host or port), or a proxy rewrites `Origin` |
| cannot log in over plain http after setting an https `SPOOR_PUBLIC_URL` | cookies are `Secure` for https origins; use the https URL |
| device approval page shows the proxy's address | set `SPOOR_TRUST_PROXY` (section 4) |
| `spoor login` says the settings file is tracked by git | `.claude/settings.local.json` must never be committed; `git rm --cached` it or rerun with `--untrack` |
| agent sees 401 `invalid_token` | the token was revoked, has expired (device tokens last 90 days) or belongs to another server; run `spoor login` again |
| agent sees 403 `token_project_mismatch` | the token is for a different project than the URL |
| write fails with `read_only_space` | writes to the shared space, to library pages and to skills are human-only by design |
| a browser-based MCP client gets 403 `Forbidden: Origin not allowed` or `Host not allowed` from `/p/<slug>/mcp` | the page's origin, or the `Host` the request reached the app with, is neither the host of `SPOOR_PUBLIC_URL` nor loopback. Fix `SPOOR_PUBLIC_URL` or let the proxy pass `Host` through. Agents send no `Origin` and are never refused this way |
| an agent does not see the project's skills as `spoor:<name>` | the client needs MCP skills support and a 2026-07-28 connection; every other client finds them in the digest (`## Skills`) and reads them with `spoor_get K<n>`. An optional shared skill must be switched on in the project (Skills page) |
| `revision_conflict` | someone changed the item since it was read; re-read and retry (the web editor offers a compare dialog) |
| `pushed_over_spoor_edit` | a mirrored ADR or doc was edited in the web UI; align the file or push with `--force` (needs a terminal) |
| search says `vector search unavailable (re-embedding)` | expected during a model change (section 7); it ends at cut-over |
| memories stopped going stale, embeddings never fill in | scheduler off (`SPOOR_JOBS=off`) or a stuck lease; Admin, Jobs shows `locked_by` and the last runs; Run now starts one |
| `spoor adr import` or `spoor docs import` says `server busy` or the server answers `503 busy` | more repo pushes or imports ran at once than `SPOOR_PUSH_CONCURRENCY` allows (default 3 per project, `max(it, SPOOR_DB_POOL_MAX - 2)` in all). The CLI waits `Retry-After` and tries again up to 5 times in a row (300 s of waiting at most), then stops with the number of files remaining; run the same command again to resume. Two people importing the same project, or an import plus a busy hook sweep, is the usual cause; raise the variable only with a larger `SPOOR_DB_POOL_MAX` and enough CPU for the embedding model. An import from a checkout that is still running keeps `.spoor/import.lock`: one import per checkout |
| imported ADRs or docs are found by words but not by meaning yet | imports store items at once and embed later (`Spoor-Defer-Embedding`, also any `adr/import` of more than 10 files); the `embed-pending` job fills them every minute, in batches it sizes per model (16 with the local model). A few hundred files take several minutes. Check Admin, Jobs: it needs `SPOOR_JOBS=on` in at least one container; Run now starts it. Until then the results show `embedding_pending` |
| import is rejected `payload_too_large` or `zip_limits` | upload over 50 MB or archive over its caps; export with `history=0` |
| a user lost their phone or passkey | a recovery code logs them in; without one, an instance admin removes their 2FA; for the last admin there is a container command. See "Two-factor authentication" below |
| the login page offers no "Sign in with a passkey" | `SPOOR_PUBLIC_URL` is plain http or an IP address (section 4), or the browser has no passkey support |
| a passkey worked before and no longer does | the host of `SPOOR_PUBLIC_URL` changed; the account page marks such passkeys "registered for another address". Add a new one, remove the old |
| codes from an authenticator app are always wrong | the clock: a code is good for its 30 seconds and the one before and after. Check the time of the phone and of the server. A code also works only once |
| "Too many wrong codes" at login | 10 wrong codes in a row lock that user's code entry for 15 minutes, doubling up to 24 hours. Only somebody who knows the password can cause it, so look for `user.second_factor_locked` in Admin, Instance audit and change the password if it was not the user. A passkey still works; a reset invite ends the lock, a password change does not |
| "Your authenticator app cannot be used on this server" | `SPOOR_SECRETS_KEY` is missing or is not the key the secret was stored under (section 3). Set the right key again, as `SPOOR_SECRETS_KEY` or as `SPOOR_SECRETS_KEY_PREVIOUS` |
| lost admin password | another instance admin creates a reset invite for you (Admin, Users). With 2FA on you still need your second factor afterwards. If none exists: stop the app and set `users.is_admin` on a user with `psql`, or restore a backup |

**Two-factor authentication: a lost device.** In this order:

1. The user logs in with the password and a **recovery code**, then removes the lost passkey or app on their account page and makes
   new recovery codes. Another passkey or app works as well.
2. Without any of these, an instance admin opens Admin, Users and presses **Remove 2FA** for that user (the admin confirms with their
   own password and second factor). This removes the app, all passkeys and recovery codes and ends the user's sessions; API tokens
   stay. The password alone then logs in. If somebody else may know that password, also send a reset invite: while the policy
   requires 2FA, whoever logs in first can set up their own second factor. Make sure the request really comes from the user.
3. The **last instance admin** has nobody to ask. Whoever can reach the host runs, while the server is running:

   ```sh
   docker compose exec app node dist/reset-two-factor.js ann@example.com
   ```

   It does the same as the button for one email address, and writes an audit row (`user.two_factor_reset`, actor `system`). Exit code
   0 means done (also when 2FA was already off), 1 no such user or no usable database, 2 wrong usage. The password is not changed. If
   it is lost too and nobody can create a reset invite, see "lost admin password" above.

A password reset alone is not a way around a lost device: after a reset invite, a user with 2FA still needs the second step.

**Embeddings stay pending** (0.10, embedding-providers.md §3 and §12). Since 0.10 a failing or slow chunk never blocks
the chunks behind it: each request has its own timeout and batch size, a failing batch is split to find the chunk at
fault, and a chunk is charged only when the same model embedded something else in that run. Where to look:

1. Admin, Jobs: `embed-pending`. A run that embedded nothing because the provider failed is `error` with the
   message `embedding failed: <model tag>: <kind>: <text>`; its stats give `provider_errors`, `failed` (chunks
   charged), `parked`, `timeouts`, `systemic`, `remaining` and `backoff_tags`. A model that backs off writes one run
   per attempt, not one per minute. A run that only charged or parked chunks stays `ok`.
2. The model's health: Admin, Status has one row per enabled model (state, pending, due and parked chunks, the
   error kind and "backing off until …"), and Admin, Embedding shows the same per model with the last error. From SQL:
   `SELECT tag, last_error_kind, last_error_level, last_error, consecutive_failures, backoff_until, batch_size,
   last_ok_at FROM embedding_model_health;`
3. The chunks that failed: Admin, Embedding, Failures lists them per model and project with the error text. **Retry
   selected** or **Retry all of <model>** starts them over at once and clears the model's backoff
   (`POST /api/v1/embedding/retry`). From SQL: `SELECT model, embed_attempts, embed_next_at, embed_error FROM chunks WHERE embedding IS
   NULL AND embed_attempts > 0 ORDER BY embed_attempts DESC LIMIT 20;` A parked chunk has `embed_next_at =
   'infinity'` (8 charged failures, or at once an input over the model's window). Its item is still found by
   words. Retry on the Failures tab is the way to try parked and waiting chunks again; without the web UI:
   `UPDATE chunks SET embed_attempts = 0, embed_next_at = '-infinity', embed_error = NULL WHERE embedding IS NULL AND
   model = '<tag>';` (this leaves the model's backoff in place, which Retry also clears).

| kind | what to do |
|---|---|
| `unreachable` | the URL as seen from inside the container (`http://ollama:11434` or `http://host.docker.internal:11434`, not `localhost`); every model of the provider backs off, 1 minute doubling to 30 |
| `not_found` | the model is not on the Ollama server. With auto-pull on, Spoor pulls it (at most once an hour; watch the pull on the Embedding page or `SELECT model, reason, status, status_text, error FROM ollama_pulls ORDER BY created_at DESC LIMIT 5;`). A `not_found: pull failed: …` is the pull's own error (a misspelt name, no disk space, no network on the Ollama host). With auto-pull off or stopped: `ollama pull <model>` there, or "Pull again" |
| `model_changed` | the Ollama server now has other weights under the model's name (section 7, "Model digests"); embedding of that tag is stopped until an admin accepts the new weights or moves the projects to a new variant |
| `auth` | the key is wrong or lacks the permission |
| `dims_mismatch` | the model's vectors have another width than the configured dims (`SPOOR_OLLAMA_EMBED_DIMS`); the message gives both |
| `rate_limited` | wait; the model backs off for at least the provider's `Retry-After` and the batch size halves |
| `timeout` | usually nothing: the batch size halves after each timeout and grows again after fast answers; the first request after 10 idle minutes gets the longer cold timeout (120 s for Ollama). For Ollama on a CPU, set `OLLAMA_KEEP_ALIVE` so the model stays loaded |
| `bad_input` with level `systemic` | every request failed, nothing was embedded and the probe text failed too, so no chunk was charged: the request does not suit the server (a model or option it refuses); fix the configuration |
| `too_long` on a chunk | the input exceeds the model's window: the chunk is parked at once; choose a model with a larger window |
| `server`, `bad_response` on a chunk | the provider fails on that input; it waits 2, 4, 8 … minutes between attempts and is parked after 8 |

## 9. Resources

- App container: compose sets `mem_limit: 2g`; the local model and runtime use about 1.5 GB. Give it 2 CPUs (`SPOOR_EMBED_THREADS=2`).
  Embedding is bursty: a write embeds its chunks, a re-embed runs batches. The local model runs in a worker thread, so the
  server keeps answering while it embeds (ADR-0029). The worker costs about 50 MB more once the model is loaded and about 160 to
  460 MB more after a 32-chunk run (measured on macOS). Memory in the container against the 2 GB limit is not verified, so
  watch it after upgrading.
- Database: small. Items, history and 384-dimension vectors of a few thousand items fit in hundreds of megabytes; `shm_size: 256mb`
  is set for HNSW index builds during a re-embed. Disk grows with history and the audit log, which are never pruned automatically.
- Network: the app needs no outbound access with the local provider. Image build and first pull need Docker Hub and GHCR; the model
  weights are fetched at image build time, not at runtime.
- Scaling out is not a goal: one container per client is the intended shape. Backups add disk use in `SPOOR_BACKUP_DIR` and a short CPU and I/O burst while `pg_dump` runs (it takes a consistent snapshot without blocking writers); the job runs at the configured UTC time.
- Watch them on `/admin/usage` (instance admins). The `resource-sample` job records process CPU, load average, RSS, heap,
  event-loop delay, database size and connections, app pool use, open MCP sessions (2025-era clients) and pending embeddings every 5 minutes into
  `resource_samples`; `purge-ephemeral` deletes rows older than 14 days (about 4,000 small rows at most). The page draws them
  for 24 hours or 14 days, next to agent traffic from the request log. The job runs only with `SPOOR_JOBS=on`; with several
  containers the one that holds the job's lease takes the sample, and the page names its host. A failed sample shows on
  `/admin/jobs`; successful ones do not add rows to the job history.

## 10. Releasing

A release is one `v*` tag. `.github/workflows/release.yml` (ADR 0013) then:

1. checks that the tag, `packages/server/package.json` and `packages/cli/package.json` carry the same version (deviations.md I30:
   the server's install doc pins `spoor-memory@<server version>`), and stops otherwise;
2. runs all of `ci.yml`: lint, typecheck, unit tests, server integration tests and the server e2e walk (pgvector service), the
   Playwright browser tests, and the CLI package smoke test;
3. publishes the npm package `spoor-memory` with provenance: builds the bundle, packs it, installs that tarball with npm and runs
   `spoor --help` and `--version`, then `npm publish <tarball> --provenance --access public` (dist-tag `next` for a pre-release
   such as `v0.2.0-rc.1`, `latest` otherwise). A version already on npm is skipped, so a re-run after a failed image job is safe;
4. after npm, pushes the multi-arch image (`linux/amd64`, `linux/arm64`) to `ghcr.io/spectado/spoor-memory` with tags `x.y.z` and
   `x.y` (a pre-release gets only `x.y.z-…`), plus `latest` when this is the highest `vX.Y.Z` tag (a pre-release or a patch on an older line never moves it), and `develop`
   and `sha-<short>` when the tagged commit is still the head of `main`;
5. for a stable release that is the highest `vX.Y.Z` tag, job `latest` reads what is really published (`npm view spoor-memory
   dist-tags.latest` and `docker buildx imagetools inspect ghcr.io/spectado/spoor-memory:<version>`). When both carry the tag's
   version, `node deploy/latest-release.mjs` rewrites `deploy/latest-release.json` and the job commits it to `main` as
   `chore: latest-release.json says <version> [skip ci]`. Every server's update check reads that file (section 7). The job has
   `contents: write` (no other job does) and `continue-on-error`, so it never fails the release; if it did not run, re-run it, or
   run the script by hand and commit the file. If `main` is ever protected, give the job a token that may push to it.

Between releases, `ci.yml` pushes the image of every green push to `main` as `develop` and `sha-<short>` (ADR-0019). It skips that
push while the server's version is not on npm yet, so a bump commit gets `develop` from its release.

**Before the first release** (review-log-phase5 A1, D2): the npm name `spoor-memory` is unregistered today. Register it for the
project's npm account now (a placeholder `0.0.1` is enough), or switch the CLI to a scoped name the organisation controls, before any
repository uses a release server: the committed SessionStart hook falls back to `npx --yes spoor-memory@<server version>` when `spoor`
is not on the PATH, so whoever owns that name would run code at every session start. A source-built server reports `0.0.0`; for that
version the hook renders no `npx` fallback (`|| exit 0`) and install.md tells users to install the CLI from the source checkout
(`pnpm install && pnpm --filter "spoor-memory..." build && npm i -g ./packages/cli`).

Steps for a maintainer:

```sh
v=0.2.0
for p in server cli shared web; do (cd packages/$p && npm pkg set version=$v); done
# update CHANGELOG.md, commit "release v$v", then:
git tag "v$v" && git push origin main "v$v"
```

**Secrets and settings** (repository Settings, Secrets and variables, Actions):

| name | needed by | what |
|---|---|---|
| `NPM_TOKEN` | `release.yml` job `npm` | an npm granular access token with read and write on the `spoor-memory` package (for the first publish: on all packages of the account, then narrow it), no IP allow-list (GitHub runners). Exposed only to the publish step as `NODE_AUTH_TOKEN` |
| `GITHUB_TOKEN` | jobs `image` (GHCR push), `latest` (push to `main`) | automatic; the workflow asks for `packages: write` and, in `latest` only, `contents: write` itself. Nothing to create |

No other secret is used: provenance signs through the workflow's OIDC token (`id-token: write`); npm accepts provenance only
from a **public** source repository (a private repository fails with `E422 Unsupported GitHub Actions source repository visibility`;
re-run the failed job after making the repository public, or publish without `--provenance`), and `package.json` gets its
`repository` URL from the GitHub repository at publish time (npm rejects provenance when they differ). After the first image push,
set the GHCR package's visibility to public once (Packages, spoor-memory, Package settings); GHCR creates it private. If the
repository is renamed or forked, both the image name and the npm `repository` follow `github.repository`.

Check a package locally before tagging: `pnpm --filter "spoor-memory..." build && pnpm --filter spoor-memory test:pack` (the tarball
must hold only `package.json`, `README.md`, `LICENSE` and `dist/bin.js`; `npm pack --dry-run` in `packages/cli` shows the same).
