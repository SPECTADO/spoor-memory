# Deployment

Status: implemented (phase 5, 2026-10-19); the workflow files and `docker-compose.yml` are the source of truth where they differ. One app image plus Postgres. Everything pinned below was checked on 2026-10-19 and was
published on or before 2026-10-16 (3-day release-age rule); the Docker and GitHub pins are recorded in §9.
Search/embedding details: [search-and-digest.md](search-and-digest.md); jobs: [cleanup-and-jobs.md](cleanup-and-jobs.md);
secrets: [auth-and-security.md](auth-and-security.md) §12.

## 1. Shape

```
browser / agents ──HTTP──▶ [caddy]? ──▶ app (Node 26, Hono, SPA, MCP, jobs, local embeddings) ──▶ db (pgvector pg17)
                          profile "caddy"                 :3000                                      :5432, volume
```
- Single tenant per deployment (BRIEF). The app container is stateless except the embedding model it carries and, since 0.8, the
  backup directory (the `spoor-backups` volume, `SPOOR_BACKUP_DIR`); it can be replaced freely as long as that volume is kept, and all knowledge is in Postgres.
- Plain HTTP on one port by default. The `caddy` profile adds automatic HTTPS.
- Only `app` (or `caddy`) publishes a port. `db` is reachable on the compose network only.
- Since 0.9 the same image also runs the optional `updater` service (profile `updater`, off by default; §3.1): the only
  container that holds the Docker socket, on an internal network of its own with `app`. It publishes nothing.

## 2. Dockerfile (repo root)

Multi-stage, pnpm 10.34.7 (2026-10-12; scaffold decision, the 12.x majors are too young, revisit later), `node:26.13-bookworm-slim` (Node 26 LTS, ADR-0076; glibc: `onnxruntime-node` has no musl build), run as the
non-root `node` user. Build stages run on the target platform (QEMU for arm64 in CI, 10 to 20 minutes with cache);
splitting the web build onto `$BUILDPLATFORM` is a later optimisation.

```dockerfile
# syntax=docker/dockerfile:1.7
ARG NODE_IMAGE=node:26.13-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9

# ---- build: install, compile shared + server + web, produce a pruned server tree -------------
FROM ${NODE_IMAGE} AS build
ENV CI=true
RUN npm install -g pnpm@10.34.7
WORKDIR /repo
COPY .npmrc pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json   packages/web/
COPY packages/cli/package.json   packages/cli/
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile
COPY . .
RUN pnpm -r build
# pnpm 10 deploy relies on injectWorkspacePackages: true (set in pnpm-workspace.yaml); pnpm >= 12.2 would not need it
RUN pnpm --filter @spoor/server deploy --prod /out \
 && cp -r packages/server/drizzle /out/drizzle \
 && cp -r packages/server/scripts /out/scripts \
 && test -f /out/dist/index.js \
 && test -f /out/dist/updater.js \
 && test -f /out/dist/reset-two-factor.js

# ---- model: bake the embedding weights, then prove they load offline --------------------------
FROM build AS model
ARG MODEL_REVISION=761b726dd34fb83930e26aab4e9ac3899aa1fa78
ENV SPOOR_MODEL_DIR=/opt/spoor/models MODEL_REVISION=${MODEL_REVISION}
RUN mkdir -p "$SPOOR_MODEL_DIR" && cd /out && node scripts/fetch-model.mjs

# ---- runtime ---------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
# Backups (ADR-0038): pg_dump / pg_restore / psql of the database's major version (17) from the PGDG apt repo.
ADD --chmod=644 --checksum=sha256:0144068502a1eddd2a0280ede10ef607d1ec592ce819940991203941564e8e76 \
    https://www.postgresql.org/media/keys/ACCC4CF8.asc /usr/share/keyrings/pgdg.asc
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && . /etc/os-release \
 && echo "deb [signed-by=/usr/share/keyrings/pgdg.asc] https://apt.postgresql.org/pub/repos/apt ${VERSION_CODENAME}-pgdg main" \
      > /etc/apt/sources.list.d/pgdg.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends postgresql-client-17 \
 && rm -rf /var/lib/apt/lists/* \
 && /usr/lib/postgresql/17/bin/pg_dump --version \
 && mkdir -p /var/lib/spoor/backups \
 && chown node:node /var/lib/spoor/backups \
 && chmod 700 /var/lib/spoor/backups
ENV NODE_ENV=production SPOOR_PORT=3000 SPOOR_WEB_DIR=/app/web \
    SPOOR_MIGRATIONS_DIR=/app/drizzle SPOOR_MODEL_DIR=/opt/spoor/models \
    SPOOR_PG_BIN_DIR=/usr/lib/postgresql/17/bin
WORKDIR /app
COPY --from=build --chown=node:node /out /app
COPY --from=build --chown=node:node /repo/packages/web/dist /app/web
COPY --from=model --chown=node:node /opt/spoor/models /opt/spoor/models
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=120s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.SPOOR_PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]
```
Notes:
- **`scripts/fetch-model.mjs`** (`packages/server/scripts/`, uses the server's `@huggingface/transformers` 4.3.1 dependency):
  sets `env.cacheDir = <SPOOR_MODEL_DIR>/.download`, loads
  `pipeline('feature-extraction','Xenova/multilingual-e5-small',{ dtype:'q8', revision: MODEL_REVISION })` once (downloads
  `config.json`, tokenizer files and `onnx/model_quantized.onnx`). transformers.js caches a non-`main` revision under
  `<cacheDir>/<model>/<revision>/`, so the script moves that folder to `<dir>/Xenova/multilingual-e5-small/` and deletes the
  staging cache. It then re-loads the model with `allowRemoteModels=false, localModelPath=SPOOR_MODEL_DIR, cacheDir=null`
  and embeds one test string (asserting 384 dims). The build fails
  if either step fails, so an image that exists can start offline (research: embeddings-node.md; deviation D4). The revision is
  the Hugging Face commit `761b726d…` (last modified 2025-07-22). The build needs network access to huggingface.co; nothing at run time does.
- **Native scripts**: pnpm blocks dependency build scripts by default. `pnpm-workspace.yaml` carries an `onlyBuiltDependencies`
  allow-list of exactly the packages whose install scripts are needed (`onnxruntime-node`, `esbuild` for the vitest/vite toolchain and the CLI bundle);
  everything else stays blocked. `sharp` 0.35.x (pulled in by `@huggingface/transformers`) has no install script and is not
  listed. `ignoredBuiltDependencies` names the scripts reviewed and deliberately not run (`protobufjs`, whose postinstall only
  prints a warning), so installs stay warning-free without turning the check off.
- **Size**: roughly 0.7 to 1 GB (node_modules, 118 MB model). **Memory**: the embedder needs about 1.5 GB with batches of 8;
  compose sets `mem_limit: 2g`. CPU: 2 vCPU recommended; embedding is serialised (one inference at a time) and runs in a worker thread, so requests are served while it runs (ADR-0029). Measured on macOS, the worker adds about 50 MB once the model is loaded (0.69 GB against 0.64 GB) and about 160 to 460 MB after embedding 32 full chunks (1.16 GB against 0.7 to 1.0 GB). Memory in the container is not verified: neither these figures nor the 1.5 GB one were measured there against `mem_limit: 2g`.
- `.dockerignore`: `.git`, `node_modules`, `**/dist`, `.env*` (except `.env.example`), `docs`, `.spoor`, `.claude`, `playwright-report`, `test-results`.
- The CLI package is built in the same workspace but not shipped in the image; it is published to npm separately.
- Init and signals: compose `init: true`; the app handles SIGTERM (close the HTTP server and stop the scheduler together, the
  scheduler waiting up to 25 s for a running job; then let an import's background chunk rebuild finish; then end the pool; a hard exit
  after 35 s) and compose gives it `stop_grace_period: 40s`.
- Pin `NODE_IMAGE` by digest as above and bump deliberately (the digest is of the multi-arch index).

## 3. `docker-compose.yml`

```yaml
name: spoor

services:
  db:
    image: pgvector/pgvector:0.8.7-pg17@sha256:ac08538c6f8b9904c33c8224c5e5706dbe760aca29db1d096972b4052c22a75d
    restart: unless-stopped
    environment:
      POSTGRES_USER: spoor
      POSTGRES_DB: spoor
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD in .env}
      POSTGRES_APP_PASSWORD: ${POSTGRES_APP_PASSWORD:?set POSTGRES_APP_PASSWORD in .env}
    volumes:
      - spoor-pgdata:/var/lib/postgresql/data
      - ./deploy/initdb:/docker-entrypoint-initdb.d:ro   # creates the runtime role spoor_app on first init
    shm_size: 256mb                      # HNSW index builds during re-embed
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U spoor -d spoor"]
      interval: 5s
      timeout: 3s
      retries: 20

  app:
    image: ${SPOOR_IMAGE:-spoor-memory:local}
    build: { context: ., target: runtime }
    restart: unless-stopped
    init: true
    stop_grace_period: 40s
    mem_limit: 2g
    depends_on:
      db: { condition: service_healthy }
    environment:
      DATABASE_URL: postgres://spoor_app:${POSTGRES_APP_PASSWORD}@db:5432/spoor
      DATABASE_MIGRATE_URL: postgres://spoor:${POSTGRES_PASSWORD}@db:5432/spoor   # superuser, startup only
      SPOOR_PUBLIC_URL: ${SPOOR_PUBLIC_URL:-http://localhost:3000}
      SPOOR_ADMIN_EMAIL: ${SPOOR_ADMIN_EMAIL:?set SPOOR_ADMIN_EMAIL in .env}
      SPOOR_ADMIN_PASSWORD: ${SPOOR_ADMIN_PASSWORD:?set SPOOR_ADMIN_PASSWORD in .env}
      SPOOR_ADMIN_NAME: ${SPOOR_ADMIN_NAME:-Admin}
      LOG_LEVEL: ${LOG_LEVEL:-info}
      SPOOR_EMBEDDING_DEFAULT: ${SPOOR_EMBEDDING_DEFAULT:-}   # empty: the admin UI decides, else local
      SPOOR_EMBED_THREADS: ${SPOOR_EMBED_THREADS:-2}
      SPOOR_OPENAI_API_KEY: ${SPOOR_OPENAI_API_KEY:-}
      SPOOR_OPENAI_EMBED_MODEL: ${SPOOR_OPENAI_EMBED_MODEL:-}
      SPOOR_OPENAI_EMBED_DIMS: ${SPOOR_OPENAI_EMBED_DIMS:-}
      SPOOR_VOYAGE_API_KEY: ${SPOOR_VOYAGE_API_KEY:-}
      SPOOR_VOYAGE_EMBED_MODEL: ${SPOOR_VOYAGE_EMBED_MODEL:-}
      SPOOR_VOYAGE_EMBED_DIMS: ${SPOOR_VOYAGE_EMBED_DIMS:-}
      SPOOR_OLLAMA_URL: ${SPOOR_OLLAMA_URL:-}
      SPOOR_OLLAMA_EMBED_MODEL: ${SPOOR_OLLAMA_EMBED_MODEL:-}
      SPOOR_OLLAMA_EMBED_DIMS: ${SPOOR_OLLAMA_EMBED_DIMS:-}
      SPOOR_OLLAMA_AUTO_PULL: ${SPOOR_OLLAMA_AUTO_PULL:-}
      SPOOR_TRUST_PROXY: ${SPOOR_TRUST_PROXY:-}
      SPOOR_BACKUP_DIR: ${SPOOR_BACKUP_DIR:-/var/lib/spoor/backups}   # backups (ADR-0038)
      SPOOR_PG_BIN_DIR: ${SPOOR_PG_BIN_DIR:-/usr/lib/postgresql/17/bin}
      SPOOR_UPDATER_SECRET: ${SPOOR_UPDATER_SECRET:-}   # one-click update: empty = off; the same value reaches the updater
      SPOOR_SECRETS_KEY: ${SPOOR_SECRETS_KEY:-}         # encrypts provider keys (embedding, and the 0.11 AI judge) stored in the DB (ADR-0067); empty = env keys only
      SPOOR_SECRETS_KEY_FILE: ${SPOOR_SECRETS_KEY_FILE:-}
      SPOOR_SECRETS_KEY_PREVIOUS: ${SPOOR_SECRETS_KEY_PREVIOUS:-}   # the key before a rotation (§5)
      SPOOR_SECRETS_KEY_PREVIOUS_FILE: ${SPOOR_SECRETS_KEY_PREVIOUS_FILE:-}
    networks: [default, updater]
    volumes:
      - spoor-backups:/var/lib/spoor/backups   # or a bind mount writable by uid 1000
    ports:
      - "${SPOOR_HTTP_BIND:-0.0.0.0}:${SPOOR_HTTP_PORT:-3000}:3000"

  caddy:                                 # optional: docker compose --profile caddy up -d
    profiles: ["caddy"]
    image: caddy:2.11.7-alpine
    restart: unless-stopped
    depends_on: [app]
    environment:
      SPOOR_DOMAIN: ${SPOOR_DOMAIN:-localhost}   # set a real host name when using this profile (a `:?` here would break plain `docker compose up`)
    ports:
      - "80:80"
      - "443:443"
      - "443:443/udp"
    volumes:
      - ./deploy/Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy-data:/data
      - caddy-config:/config

  updater:                               # optional: COMPOSE_PROFILES=updater plus SPOOR_UPDATER_SECRET (§3.1)
    profiles: ["updater"]
    image: ${SPOOR_IMAGE:-spoor-memory:local}
    command: ["node", "dist/updater.js"]
    restart: unless-stopped
    init: true
    user: "0:0"                          # owner of the socket; all capabilities dropped
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    mem_limit: 128m
    pids_limit: 64
    environment:
      SPOOR_UPDATER_SECRET: ${SPOOR_UPDATER_SECRET:-}
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - spoor-updater-state:/state
    networks: [updater]
    healthcheck: { disable: true }

networks:
  updater: { internal: true }            # app <-> updater only: no route out, nothing published

volumes:
  spoor-pgdata:
  spoor-backups:
  spoor-updater-state:
  caddy-data:
  caddy-config:
```
`deploy/initdb/01-app-role.sh` (runs once, when the volume is first initialised):
```sh
#!/bin/sh
set -eu
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" <<SQL
CREATE ROLE spoor_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '$POSTGRES_APP_PASSWORD';
GRANT CONNECT, TEMPORARY ON DATABASE $POSTGRES_DB TO spoor_app;
GRANT USAGE, CREATE ON SCHEMA public TO spoor_app;
SQL
```
`spoor_app` is not a member of `pg_execute_server_program`, `pg_read_server_files` or `pg_write_server_files` (nothing grants
them). It owns every table, which the re-embed job needs for `CREATE INDEX CONCURRENTLY`; the superuser `spoor` is used only at
startup for `CREATE EXTENSION`.

`deploy/Caddyfile`:
```
{$SPOOR_DOMAIN} {
	encode zstd gzip
	reverse_proxy app:3000
}
```
Using the caddy profile: in `.env` set `SPOOR_DOMAIN=spoor.example.com`, `SPOOR_PUBLIC_URL=https://spoor.example.com`
and `SPOOR_HTTP_BIND=127.0.0.1` so the plain-HTTP port is not exposed, and `SPOOR_TRUST_PROXY=private` so the device approval
page shows the user's address instead of Caddy's (Caddy reaches the app from the compose network's private range and sets
`X-Forwarded-For`). Connections through the published port 3000 arrive from the Docker gateway, also a private address, so
keep `SPOOR_HTTP_BIND=127.0.0.1`: then only processes on the host itself could bypass Caddy and claim an address. DNS must point at the host and ports 80/443 must be open
for the ACME challenge. `SPOOR_PUBLIC_URL` drives the cookie name (`__Host-` and `Secure` over https), the origin check and every link in
install.md, so it must be exactly the URL users type.

First run:
```
cp .env.example .env     # set POSTGRES_PASSWORD and POSTGRES_APP_PASSWORD (openssl rand -hex 24 each), SPOOR_ADMIN_EMAIL, SPOOR_ADMIN_PASSWORD
docker compose up -d
curl -s localhost:3000/healthz
```
Use only URL-safe characters in `POSTGRES_PASSWORD` and `POSTGRES_APP_PASSWORD` (they are embedded in the URLs); hex is fine. To
keep secrets off the environment use `DATABASE_URL_FILE`, `DATABASE_MIGRATE_URL_FILE` and `SPOOR_ADMIN_PASSWORD_FILE` with Docker
secrets (§5).
`SPOOR_ADMIN_*` are read only while the `users` table is empty.

### 3.1 The `updater` service (one-click update, 0.9)

An instance admin installs a newer release from `/admin/status` ([api.md](api.md) §10.4, [web-ui.md](web-ui.md) §8). The
operator's view, with the manual recovery commands, is [operations.md](../operations.md) §7; the trust boundary is
[auth-and-security.md](auth-and-security.md) §15. This section is the shape.

**Why a second service.** Replacing a container needs the Docker socket, and the socket is root on the host. Mounted into
`app` it would hand the host to anything that compromises the web server. So `app` never gets it. `updater` is the same
image started as `node dist/updater.js` (`packages/server/src/updater/`, entry `src/updater.ts`): it imports neither
`config.ts` nor the logger nor any module of the server, only Node builtins, zod and the shared version compare, and talks to
the Engine over `node:http` with `socketPath` (API path prefix `/v1.44`, so Docker Engine 25.0 or newer). It runs as uid 0
(the socket's owner) with all capabilities dropped, a read-only root, `no-new-privileges`, 128 MB and 64 pids, no
healthcheck and no published port. The `updater` network is `internal`; `app` joins it for everyone (also with the profile
off), because adding a network later would recreate `app` anyway. No `:?` interpolation is used, so `docker compose`
commands work without the profile and without the secret.

**Allowlist.** The compose project is the updater's own (read from its own container's `com.docker.compose.project`
label, found by `os.hostname()`), the service is `SPOOR_UPDATER_SERVICE` (default `app`), the image repository is
`SPOOR_UPDATER_IMAGE_REPO` (default `ghcr.io/spectado/spoor-memory`). Port 8765, `/state` and the timeouts are constants.
It touches exactly one container (that service's, re-checked by label on every step), its own container and the workers it
starts (labels `spoor.updater.worker`, `spoor.updater.project`), and pulls exactly `<repo>:<x.y.z>`.

**HTTP API** (`Authorization: Bearer <SPOOR_UPDATER_SECRET>`, compared in constant time; bodies up to 1 KiB; the only
inputs are `version`, `^\d+\.\d+\.\d+$`, and `update_id`, a UUID):

| route | behaviour |
|---|---|
| `GET /v1/status` | `{protocol: 1, updater_version, run}`; `run` is null or `{update_id, from, to, phase, error_code?, message?, warnings?, started_at, deadline_at?, finished_at?}` |
| `POST /v1/preflight` `{version}` | every check, no side effects: `{ok: true}` or `{ok: false, reason}` |
| `POST /v1/pull` `{version, update_id}` | 202 `{run}`. Runs preflight (409 `refused` with `reason`). A new `update_id` supersedes a run in `pulling` or `pulled`; 409 `busy` in a later open phase or while a worker runs; the same id and version again returns the run |
| `POST /v1/apply` `{update_id}` | 202 `{run}`. Needs that run in `pulled` (404 `unknown_update`, 409 `wrong_phase`); runs preflight again (409 `refused`, the run becomes `failed`); 500 `worker_failed` |

Other answers: 401 `unauthorized`, 400 `invalid_json`, `invalid_body` or `invalid_version`, 413 `too_large`, 404 `not_found`.
Phases: `pulling → pulled → launching → stopping → starting → waiting → succeeded | rolled_back | failed | stuck`.

**Preflight refusals**, first failing check wins: `docker_unreachable`; `docker_too_old` (API below 1.44);
`self_not_found`; `leftover_previous` (a `…_spoor_prev` container of the service exists); `not_found`;
`multiple_instances`; `repo_not_allowed` (the container's image reference is not `<repo>:…` or the image has no registry
digest in the repository: a local build, `build:`); `tag_not_latest` (a version tag or a digest); `version_unknown` or
`not_newer` (the running version is the `org.opencontainers.image.version` label of the container's image, read through
the Engine, never the server's own claim); `anonymous_volume`; `no_shared_network` (the health wait reaches the new
container over a network the worker shares with it).

**Pull** (the long-lived updater): `POST /images/create?fromImage=<repo>&tag=<x.y.z>`, anonymous, every NDJSON line
parsed (an `error` line inside a 200 is a failure), 30-minute limit. The pulled image must have a `RepoDigests` entry in
the repository and the version label equal to the target (`image_mismatch` otherwise). No progress percentage.

**Apply** runs in a one-shot **worker container started from the new image** (`node dist/updater.js worker <update_id>`),
so a bug in the swap can be fixed by the release being installed; the long-lived updater only pulls, launches and
supervises. The worker gets the updater's own mounts (socket, state volume) and network, the same hardening, restart
policy `no`, no compose labels and no secret. It:

1. Looks before touching: the container must still be the one preflight saw (same id, name, image), else `failed` /
   `target_changed` with nothing changed.
2. Builds the create body from the old container's inspect output (`recreate.ts`): `Config` minus whatever the old
   image put there (Env, Cmd, Entrypoint, Labels, WorkingDir, User, Healthcheck, ExposedPorts, Volumes, StopSignal,
   Shell), `Hostname` dropped when it is the short id, `MacAddress` dropped, `HostConfig` verbatim, every network with
   its aliases (minus the short id), links, driver options and `IPAMConfig`, and the compose labels verbatim except
   `com.docker.compose.image`, set to the new image id. `Image` is `<repo>:latest`, so `Config.Image` matches a
   compose-created container.
3. Swaps: tag the new image as `<repo>:latest`, stop the container (`t` = its `StopTimeout`, else 40), rename it to
   `<name>_spoor_prev`, create the new one, check that it resolved to the pulled image id, start it. Any failure rolls
   back: remove the new container, rename the old one back, start it, then move the tag back. The tag comes last because
   a running instance matters more; a tag that cannot be moved back is the warning `tag_not_restored`.
4. Health wait, every 2 s. Success: `/healthz` answers `ok` with the target version and Docker's health is `healthy`
   (or the container has no healthcheck). Fail fast: `RestartCount >= 2` (`crash_loop`), state `exited` or `dead`
   (`exited`), `ok` with another version (`wrong_version`), the container gone (`container_gone`). Deadline 10 minutes
   (`health_timeout`), moved on by 5 minutes at a time, to 60 at most, while the container runs with no restart and
   `/healthz` says `starting` (a long migration); `deadline_at` is in the state file. A failure rolls back: phase
   `rolled_back` with the code. A rollback that itself fails ends as `stuck` / `rollback_failed`.
5. On success, best effort, replaces the updater container the same way when it runs the same `<repo>:latest`, so the
   old image becomes prunable. The old updater is the only supervisor of this worker, so it is **not stopped first**: it
   is renamed while it runs, the new one is created and started under the service's name, and only when that one
   answers is the old one stopped and removed. A failure puts the old updater back and gives `updater_not_refreshed`.
   Then the worker deletes `_spoor_prev` (`previous_not_removed` if it cannot) and writes `succeeded` **last, with every
   warning**, so the server reads the complete outcome once. Until then the run is `waiting`, and a worker that dies
   there is resumed and repeats these steps (each is a no-op when done).

A rollback first copies the last 40 log lines of the new container into the worker's log (and so into the updater's):
the container is removed with its log, and those lines are what says why the release did not start.

**Images.** A release that is pulled and then not applied does not stay on disk: when a run is replaced by one for
another release, refused at `apply`, fails its checks, or ends `failed` or `rolled_back`, the updater untags
`<repo>:<x.y.z>` (never forced: the Engine keeps an image a container uses). After a successful update the previous
image stays, untagged, until the operator prunes it.

**Known limit of the create body.** Inspect shows the merged `Config`, so a value the compose file sets to exactly the
old image's default (the repository's file does that for `SPOOR_PG_BIN_DIR`) cannot be told from that default and is
dropped with it: the new container gets the new image's default. Keeping such values would pin every default of the old
image (PATH, the Node version) onto the new one. `docker compose up -d` sees no difference (the config hash is copied);
a later recreate applies the compose file's value again.

**State and recovery.** `/state/update-state.json` (volume `spoor-updater-state`) is written atomically before every
step, by one writer at a time (the updater up to `launching`, then the worker). What is written is closed: fixed codes,
our own messages, container and image ids; never the app's environment, a create body or an Engine error text. The Engine
client discards error bodies, and logs (JSON lines on stdout) carry only our call names and HTTP statuses.

Two versions share the file in every update (the updater runs the old image, the worker the new one), and the reader
that meets a newer file is always code already deployed. So reading is tolerant, and these rules bind every later
release (`format: 1` while they hold): a field may be added (optional), never removed, renamed or retyped, and unknown
fields are kept on the next write (short scalars only); a phase may be added only as an open one, because any word that
is not one of the four outcomes or the three phases before the swap reads as "the swap is under way". A file that is
present but unusable is never "no run": `/v1/status` serves what identifies the run (or fails with 500
`state_unreadable`), and nothing is acted on.

When a worker exits, or the updater starts, with the run open: `pulling`, `pulled`, `launching` are closed as `failed` /
`interrupted` (nothing was changed); any phase of the swap gets a resume worker. A resume worker that ran and died counts,
and after two the run is `stuck` / `resume_exhausted`. Recovery is not tried once: every 15 seconds the updater looks
again at an open run that has no worker, so an Engine that failed one call (after a host reboot, say) does not leave a
stopped instance unattended; a resume worker the Engine refuses to create or start is tried again and does not count,
until it was refused ten times in a row (`stuck` / `worker_failed`). A worker whose start the Engine did not confirm is
looked at before anything is concluded: one that runs is kept and watched, and the state is never overwritten with
"nothing was changed" once a worker has written to it. The same tick tidies up after an interrupted refresh of the
updater: the one holding the service's name removes its predecessor; a predecessor whose successor never started takes
the name back. A
resume looks first: the old container still has its name → start it, `failed`; a started new container holds the name →
carry on with the health wait and the remaining deadline; otherwise roll back. A `succeeded` run with a leftover
`_spoor_prev` only gets it deleted. The updater copies a worker's last log lines into its own log and removes the worker.

**The server's side** (`modules/update`, [api.md](api.md) §10.4): refusals, the pull, then scheduler and export runner
stopped, MCP sessions closed and the maintenance gate on, a `pre-update` backup of the quiet database (the update is
cancelled when it fails), `apply`, and polling until the process is stopped. After `apply` only an outcome the updater
reports ends the run: an error answer, an answer without the run, or silence are waited for with maintenance on, up to
the 5-minute launch timeout. Its own `update-state.json` in `SPOOR_BACKUP_DIR` carries the run across the restart; the
next start resolves it, and a finished run is checked against the updater until the updater has an outcome too (its
warnings after a success, a rollback after the new version's start, a success after an abort that could not know). The backstop for a rollback after a
migration is the schema-newer guard of §4.

Verified on Docker Engine 29.9 with Compose 5.6 (arm64): after an update `docker compose up -d` recreates nothing and the
normalised inspect output equals a compose-created container. Not verified: the containerd image store, amd64, an older
Engine, Podman and rootless Docker (the last two are unsupported).

## 4. Startup sequence (migrations at startup)

1. Parse and validate the environment with zod; on any error print all problems (never values of secrets) and exit 1.
   (The `updater` service has an entry point of its own and none of these steps: §3.1.)
2. Start the HTTP server **immediately**: `/healthz` answers 503 `starting`; every other route answers 503 `starting` (`Retry-After: 5`).
3. Connect to Postgres with retries (30 attempts, 2 s apart); compose already waits for `pg_isready`.
4. **Extensions** (only when `DATABASE_MIGRATE_URL` is set): one short-lived superuser connection runs
   `CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS unaccent;` and closes. Without it the extensions must already
   exist (external Postgres: create them once by hand) and the server checks `pg_extension` and exits 1 with a clear message if not.
   **Schema-newer guard** (0.9), before anything is written, extensions and grants included: when
   `drizzle.__drizzle_migrations` holds a row newer than the newest migration this image ships (a newer Spoor migrated the
   database: an update rolled back after its migration, or an older image started by hand), startup stops for good. The
   process does **not** exit (a restart loop would hide the reason) and writes nothing: no migration, no seeding, no
   scheduler, no audit row. `/healthz` answers 503 `{"status":"unhealthy","checks":{…,"schema":"newer"}}` (never
   `starting`, which the updater would read as a migration still running), `/api/*` and `/p/*` answer 503 `schema_newer`,
   and every other path a static page with the two ways out ([operations.md](../operations.md) §7). drizzle's migrator
   compares the same two numbers and would silently apply nothing. A full restore's startup steps pass the same guard.
   Directly after the migrations the server applies the two-factor state a full restore carried over, if there is any
   ([two-factor.md](two-factor.md) §8): at a start this finishes a restore whose process died after its commit.
   **Migrations** run as the runtime role, so it owns every object: check out **one dedicated** `pg` client (not the pool), take
   `SELECT pg_advisory_lock(hashtext('spoor-migrate'))` on it, run drizzle `migrate()` with a drizzle instance bound to that same client,
   `pg_advisory_unlock` on it, and release the client in `finally`. A session-level lock taken through a pool could be unlocked on a
   different connection and leak, blocking a second container's startup.
   The superuser step also runs `GRANT CREATE ON DATABASE <db> TO <runtime role>` (role taken from `DATABASE_URL`): drizzle's migrator runs
   `CREATE SCHEMA IF NOT EXISTS drizzle`, which Postgres ACL-checks before looking for the schema, and `01-app-role.sh` grants only schema `public`.
   Without `DATABASE_MIGRATE_URL` (external Postgres) grant it once by hand. Migration SQL lives in `packages/server/src/db/migrations` (`drizzle-kit generate`,
   plus hand-written `0000_extensions` and `0002_triggers_and_hnsw`); `pnpm build` copies it to `packages/server/drizzle`, the folder the image ships. Migrations are forward-only; the extensions migration
   ([data-model.md](data-model.md) §1) keeps `CREATE EXTENSION IF NOT EXISTS`, a no-op once they exist.
5. Create the `_shared` project row if missing (idempotent) on the default provider (its name in `settings.embedding.provider`,
   its tag as `embedding_model`, like a project created in the UI), seed `job_locks`.
6. If `users` is empty: create the bootstrap admin from `SPOOR_ADMIN_*`; missing values exit 1 with a clear message.
7. Build the embedding providers; `ready()` of the default one loads the model (about 5 s). If a provider's tag differs from `projects.embedding_model`, set
   `embedding_target` (re-embed starts, [search-and-digest.md](search-and-digest.md) §3). After a default-model upgrade the old model's weights are not in the
   image, so affected projects run full-text-only search until their re-embed cuts over (search says `vector search unavailable (re-embedding)`); plan
   upgrades of the default model for a quiet hour. A project of a few thousand items re-embeds in minutes.
8. Start the scheduler (first tick after 30 s) and flip the server to ready: `/healthz` becomes 200. Then the first update check
   starts in the background (unless `SPOOR_UPDATE_CHECK=off`); nothing waits on it.

Steps 3 to 8 are `startup()` in `packages/server/src/runtime.ts`; `/healthz` reports `db`, `migrations` and `embedding`
(`loading` → `ok`, or `failed` when the default provider's `ready()` threw) and stays 503 until all three are `ok`.
A failed step is retried every 2 s, up to 30 attempts (a missing extension or `SPOOR_ADMIN_*` exits at once).

If steps 3 to 7 fail the process logs the error and exits non-zero; Docker restarts it (`restart: unless-stopped`).

## 5. Environment variables

`<NAME>_FILE` is accepted for every secret (`DATABASE_URL`, `DATABASE_MIGRATE_URL`, `SPOOR_ADMIN_PASSWORD`, `SPOOR_OPENAI_API_KEY`, `SPOOR_VOYAGE_API_KEY`, `SPOOR_UPDATER_SECRET`, `SPOOR_SECRETS_KEY`, `SPOOR_SECRETS_KEY_PREVIOUS`): the value is read
from that path (Docker secrets, `/run/secrets/...`), trailing newline trimmed; setting both is an error. `.env.example` lists all variables below
with placeholders and comments; `.env` is gitignored.

| variable | default | meaning |
|---|---|---|
| `DATABASE_URL` | none, **required** | Postgres connection string of the **runtime** role (`NOSUPERUSER`, owns the tables). In compose built from `POSTGRES_APP_PASSWORD` |
| `DATABASE_MIGRATE_URL` | unset | Superuser connection used once at startup for `CREATE EXTENSION`; never used for requests. Unset → the extensions must already exist |
| `SPOOR_PUBLIC_URL` | `http://localhost:3000` | Externally visible origin, no trailing path. Used for the origin check, cookie flags, invite and device links, install.md, and as the address passkeys are bound to: they need https with a domain name (or `localhost`), and changing the host makes existing ones unusable. Never derived from `Host` |
| `SPOOR_PORT` | `3000` | Listen port inside the container |
| `SPOOR_HOST` | `0.0.0.0` | Listen address |
| `SPOOR_ADMIN_EMAIL` | none, required on an empty database | Bootstrap instance admin email |
| `SPOOR_ADMIN_PASSWORD` | none, required on an empty database | Bootstrap password (12 to 256 characters) |
| `SPOOR_ADMIN_NAME` | `Admin` | Display name of the bootstrap admin |
| `LOG_LEVEL` | `info` | pino level: `trace` `debug` `info` `warn` `error` `fatal`. JSON to stdout, secrets redacted, no request bodies |
| `SPOOR_DB_POOL_MAX` | `10` | Maximum Postgres connections |
| `SPOOR_PUSH_CONCURRENCY` | `3` | Repo pushes and ADR imports (`push`, `adr/push`, `docs/push`, `adr/import`) in flight per project, 1 to 64. More are answered `503 busy` with `Retry-After: 5`. The instance-wide cap is `max(this, SPOOR_DB_POOL_MAX - 2)`, which leaves two connections for everything else. Per process |
| `SPOOR_JOBS` | `on` | `off` disables the in-process scheduler (tests, one-off maintenance) |
| `SPOOR_WEB_DIR` | image: `/app/web` (Dockerfile `ENV`); otherwise `packages/web/dist` (resolved from the server package) | Directory of the built SPA |
| `SPOOR_MIGRATIONS_DIR` | image: `/app/drizzle` (Dockerfile `ENV`); otherwise the server package's `drizzle/` folder | Drizzle migrations folder |
| `SPOOR_EMBEDDING_DEFAULT` | unset (the admin UI decides, else `local`) | Provider whose default model new projects and `_shared` start with: `local`, `openai`, `voyage`, `ollama` (`openai` and `voyage` need their key, `ollama` its URL) or any provider id (`^[a-z][a-z0-9-]{0,31}$`). Set = the instance default is locked in the admin UI. An id configured neither by env nor in the database is a startup error; a configured provider whose model cannot embed yet is not (embedding-providers.md §7.2) |
| `SPOOR_MODEL_DIR` | `/opt/spoor/models` | Directory with the baked local model; loaded offline |
| `SPOOR_EMBED_THREADS` | `2` | ONNX intra-op threads of the local model (use at most the CPUs given to the container) |
| `SPOOR_OPENAI_API_KEY` | unset | Enables the `openai` provider. Item text then leaves the instance |
| `SPOOR_OPENAI_EMBED_MODEL` | `text-embedding-3-small` | OpenAI embedding model |
| `SPOOR_OPENAI_EMBED_DIMS` | `1536` | Dimensions sent as `dimensions` |
| `SPOOR_VOYAGE_API_KEY` | unset | Enables the `voyage` provider |
| `SPOOR_VOYAGE_EMBED_MODEL` | none, required when the key is set | Voyage model name (check vendor docs at implementation) |
| `SPOOR_VOYAGE_EMBED_DIMS` | none, required when the key is set | Sent as `output_dimension` |
| `SPOOR_OLLAMA_URL` | unset | Base URL of an Ollama server (`http://ollama:11434`); enables the `ollama` provider (ADR-0026). Item text is sent to that host |
| `SPOOR_OLLAMA_EMBED_MODEL` | `embeddinggemma` | Ollama model name, pulled on that server beforehand. Letters, digits and `: / @ . _ -` |
| `SPOOR_OLLAMA_EMBED_DIMS` | `768` | The model's vector width; a response of another width is refused |
| `SPOOR_OLLAMA_AUTO_PULL` | unset | `true` or `false`: locks the `ollama` provider's auto-pull (ADR-0070); unset = the admin UI decides (default on, off when a bearer key is set) |
| `SPOOR_UPDATE_CHECK` | `on` | The update check: the only outbound call the server makes on its own (a plain GET of `SPOOR_UPDATE_URL`, no identifying data, 3 s timeout, cached 6 h, 1 h after a failure). `off` = no call and no notice. [operations.md](../operations.md) "Update check" |
| `SPOOR_UPDATE_URL` | `https://raw.githubusercontent.com/SPECTADO/spoor-memory/main/deploy/latest-release.json` | The release file the check reads (http or https); a mirror for hosts that cannot reach GitHub |
| `SPOOR_TRUST_PROXY` | unset (off) | Reverse proxies whose `X-Forwarded-For` is believed, for the requester IP the device approval page shows (the only use). Comma-separated keywords `loopback` (127.0.0.0/8, ::1) and `private` (10/8, 172.16/12, 192.168/16, fc00::/7), addresses and CIDR ranges, e.g. `private` for the compose `caddy` profile. When the TCP peer is trusted, the address is the right-most `X-Forwarded-For` hop that is not a trusted proxy (hops a client prepends do not count). Off, `off` or `false`: the TCP peer, forwarded headers ignored. Only list proxies that set or append `X-Forwarded-For` themselves; an invalid entry stops startup |
| `SPOOR_BACKUP_DIR` | unset; compose: `/var/lib/spoor/backups` (named volume `spoor-backups`) | Backup directory (ADR-0038): `backups/<id>/`, `exports/`, `.tmp/`. Unset = backups unavailable (the app still runs). Absolute path; a bind mount must be writable by uid 1000 |
| `SPOOR_PG_BIN_DIR` | unset (PATH); image: `/usr/lib/postgresql/17/bin` | Directory of pg_dump, pg_restore and psql. Missing tools, or tools older (major) than the server, make backups unavailable |
| `SPOOR_UPDATER_SECRET` | unset | One-click update (§3.1): the bearer secret the app sends the updater, 32 to 512 characters (shorter is a configuration error). Unset = the feature is off and no call is ever made |
| `SPOOR_SECRETS_KEY` | unset | Encrypts the provider API keys instance admins store in the database and the authenticator-app (TOTP) secrets of users (AES-256-GCM, ADR-0067; [embedding-providers.md](embedding-providers.md) §9, [two-factor.md](two-factor.md) §4). A random key that decodes as base64, base64url or hex to **at least 32 bytes**: `openssl rand -base64 32`. Anything else (a passphrase, a short string) stops startup, because HKDF does not stretch passwords. Unset = provider keys can only come from env and nobody can set up an authenticator app; providers without a key and passkeys keep working. Startup logs one line `secrets key` with `secrets_key_set`, the non-secret `key_id` and `previous_key_set`; the key itself is never logged, returned or stored |
| `SPOOR_SECRETS_KEY_PREVIOUS` | unset | The key before the last rotation, same format: still read, so keys stored under it keep working until an instance admin presses "Re-encrypt" (operations.md, "Secrets key"). Also how a backup made under an older key is read after a restore. A configuration error when set without `SPOOR_SECRETS_KEY` or equal to it (also in another encoding) |
| `SPOOR_UPDATER_URL` | `http://updater:8765` | Where the updater listens (http or https). Not passed through by `docker-compose.yml` |
| `NODE_ENV` | `production` in the image | Set by the image; do not change |

**Secrets-file mount.** To keep the secrets key out of `.env` and `docker inspect`, put it in a file readable by uid
1000 and mount it, then point the `_FILE` variable at it (leave `SPOOR_SECRETS_KEY` empty: setting both is an error):

```yaml
# docker-compose.override.yml
services:
  app:
    environment:
      SPOOR_SECRETS_KEY_FILE: /run/secrets/spoor_secrets_key
    secrets: [spoor_secrets_key]
secrets:
  spoor_secrets_key:
    file: ./secrets/spoor_secrets_key   # openssl rand -base64 32 > ./secrets/spoor_secrets_key
```

Read by the `updater` service only (its own parser, not `config.ts`): `SPOOR_UPDATER_SECRET` or
`SPOOR_UPDATER_SECRET_FILE` (required, at least 32 characters; it exits 1 with a clear message otherwise),
`SPOOR_UPDATER_SERVICE` (default `app`) and `SPOOR_UPDATER_IMAGE_REPO` (default `ghcr.io/spectado/spoor-memory`; a
repository without tag or digest). `docker-compose.yml` passes only the secret.

Compose-only (read by `docker-compose.yml`, not by the app):

| variable | default | meaning |
|---|---|---|
| `POSTGRES_PASSWORD` | none, **required** | Password of the `spoor` database superuser (extensions at startup only) |
| `POSTGRES_APP_PASSWORD` | none, **required** | Password of the `spoor_app` runtime role, created by `deploy/initdb/01-app-role.sh` |
| `SPOOR_IMAGE` | `spoor-memory:local` | Image of `app` and `updater`: the local build by default; `ghcr.io/spectado/spoor-memory:<version>` (lowercase) for a published one, pinned in production, or `:latest` when one-click update is enabled (it works with that tag only, §3.1) |
| `COMPOSE_PROFILES` | unset | Compose's own variable: `updater` and/or `caddy`, comma-separated |
| `SPOOR_HTTP_PORT` | `3000` | Host port for the app |
| `SPOOR_HTTP_BIND` | `0.0.0.0` | Host address to bind; `127.0.0.1` behind caddy or another proxy |
| `SPOOR_DOMAIN` | none, required with `--profile caddy` | Public host name for Caddy |

Not configurable on purpose (design constants): cookie lifetimes, scrypt cost, body and import caps, MCP session limits, scheduler cadence.

## 6. GitHub Actions

Actions are pinned by commit SHA (house rule); the comment names the release. Dates and SHAs in §9.

### 6.1 `.github/workflows/ci.yml` (push to `main`, pull requests, called by `release.yml`)

The file is the source of truth; this is its shape (phase 5, 2026-10-19). Every job: checkout, `pnpm/action-setup` (version from
`packageManager`), `setup-node` (`node-version-file: .nvmrc`, pnpm cache), `pnpm install --frozen-lockfile`. The other packages
import `@spoor/shared` from its `dist/`, so jobs that type-check or test build it first. The pgvector service is
`pgvector/pgvector:0.8.7-pg17` (user/password `spoor`, database `spoor_test`, `pg_isready` health check) and the workflow-level
`DATABASE_URL` is `postgres://spoor:spoor@localhost:5432/spoor_test`.

| job | needs | service | runs |
|---|---|---|---|
| `lint` | | | `pnpm lint` (Biome 2.5.15), build shared, `pnpm typecheck` |
| `unit` | | | build shared, `pnpm -r run test:unit` (shared, server unit project, web, cli); CLI package smoke test: `pnpm --filter "spoor-memory..." build && pnpm --filter spoor-memory test:pack` (ADR 0013) |
| `integration` | | pgvector | installs `postgresql-client-17` from PGDG (`SPOOR_PG_BIN_DIR=/usr/lib/postgresql/17/bin`, for the backup tests), build shared, `pnpm --filter @spoor/server test:integration` with `SPOOR_JOBS=off` (REST + MCP tools, fake EmbeddingProvider), then creates the database `spoor_eval_test` and runs the recall eval `pnpm eval:recall --provider fake` against it (search-and-digest.md section 9). Locally the backup tests use real tools on PATH, else a `docker exec` shim into `spoor-test-db` (`packages/server/test/pg-shim`), else they are skipped |
| `e2e-server` | lint, unit, integration | pgvector | `pnpm build`, `pnpm --filter @spoor/server test:e2e` (real server in process, the built CLI; database `<name>_e2e_test`) |
| `e2e-web` | lint, unit, integration | pgvector | `pnpm --filter @spoor/web exec playwright install --with-deps chromium`, then `pnpm e2e` (builds shared, server and web; Playwright starts the built server with the fake embedding model on database `<name>_web_e2e_test` and a random port, serving the built SPA, and a second one on `<name>_web_e2e_2fa_test` for the two-factor spec); `actions/upload-artifact` uploads `packages/web/playwright-report` and `test-results` on failure |
| `compose-smoke` | lint, unit, integration | | BRIEF DoD 1 as an operator runs it (deviations H13, review-log-phase5 D1): `.env` from `.env.example` with generated passwords and an admin, `docker compose up -d --build --wait --wait-timeout 600`, `curl /healthz`, the bootstrap admin logs in (`POST /api/v1/auth/login`), logs on failure, `docker compose down -v`. Runs also when `release.yml` calls the workflow |
| `image` | all of the above | | QEMU + buildx, multi-arch `linux/amd64,linux/arm64` build with the GHA cache. On a push to `main` it logs in to GHCR (`packages: write`) and pushes `develop` and `sha-<short>` (ADR-0019), but only when `spoor-memory@<server version>` is already on npm (I30); pull requests only build. Skipped when `release.yml` calls the workflow (`skip_image: true`) |

Playwright is a dependency of `packages/web` only, so the browser install runs through `pnpm --filter @spoor/web exec`; a root
`pnpm exec playwright` does not find the binary. Pull requests cancel superseded runs; pushes to `main` do not. The real-model test
(`pnpm --filter @spoor/server test:model`) is not a CI job: it needs the e5 weights (run it by hand, or later with `actions/cache` on
`SPOOR_MODEL_DIR` keyed by `MODEL_REVISION`).

### 6.2 `.github/workflows/release.yml` (tags `v*` only)

ADR 0013. Jobs in order; nothing is published unless every earlier job passed.

1. `version`: the tag must be `v<major>.<minor>.<patch>[-pre]` and equal the `version` of `packages/server/package.json` and
   `packages/cli/package.json` (deviations I30). Outputs the version and whether it is a pre-release.
2. `ci`: `uses: ./.github/workflows/ci.yml` with `skip_image: true`, i.e. every job of §6.1 except the image build. The call
   grants `packages: write` because GitHub checks the called image job's permissions even when it is skipped.
3. `npm` (`id-token: write`): build the CLI bundle; `npm pkg set repository.url=git+https://github.com/<repo>.git` (and
   `repository.directory`, `homepage`, `bugs`), because npm provenance rejects a mismatch; `node packages/cli/scripts/pack-smoke.mjs
   --install --out $RUNNER_TEMP/npm` packs, installs the tarball with npm and runs `spoor --help` and `--version`; then
   `npm publish <that tarball> --provenance --access public --tag latest|next` with `NODE_AUTH_TOKEN=${{ secrets.NPM_TOKEN }}`.
   An already published version is skipped, so re-running a release whose image job failed is safe.
4. `image` (`packages: write`), after `npm`: login to GHCR with `GITHUB_TOKEN`, `docker/metadata-action` on
   `ghcr.io/${{ github.repository }}` (lowercased by the action) with `flavor: latest=false` and tags
   `type=semver,pattern={{version}}`, `type=semver,pattern={{major}}.{{minor}}` (skipped for pre-releases) `latest` only when the tag is
   the highest `vX.Y.Z` tag on `origin` (`git ls-remote --tags`, `sort -V`), and `develop` plus `type=sha` only when `main` has
   not moved past the tag (`git ls-remote origin refs/heads/main`, ADR-0019); `build-push-action` multi-arch
   with `push: true`.
5. `latest` (`contents: write`, this job only; `continue-on-error: true`), after `npm` and `image`, only for a stable tag that is
   the highest `vX.Y.Z`: checks out `main`, reads `npm view spoor-memory dist-tags.latest` and whether
   `docker buildx imagetools inspect ghcr.io/<repo>:<version>` succeeds, and runs `node deploy/latest-release.mjs`. The script
   writes `deploy/latest-release.json` (`{schema:1, version, npm, image, released_at, url}`) only when npm and the image both carry
   the tag's version, keeps `released_at` on a re-run, and is unit-tested against the server's reader schema
   (`packages/server/src/modules/status/latest-release-file.test.ts`). A changed file is committed to `main` with
   `[skip ci]` (a `GITHUB_TOKEN` push starts no workflow anyway). The tag does not move. If `main` becomes protected, this job
   needs a token allowed to push there.

npm goes before the image so an image whose install doc pins `spoor-memory@X` is never pullable while `X` is missing on npm.
`main` publishes `develop` and `sha-<short>` from `ci.yml` (§6.1, ADR-0019). No GitHub release is created.
After the first push set the GHCR package visibility to public once, by hand (default is private). Secrets and the maintainer's
steps: [docs/operations.md](../operations.md) §10.

### 6.3 `.github/workflows/sonar.yml` (push to `main`, pull requests)

Unit and integration tests with coverage (`pnpm test:coverage`, one lcov report per package, its own pgvector service), then a
SonarQube Cloud scan with the settings of `sonar-project.properties`. It is CI-based because Automatic Analysis cannot import
coverage. It repeats the tests of `ci.yml` under coverage, and neither `ci.yml` nor a release waits for it. Set up once:

1. SonarQube Cloud, the project's Administration, Analysis Method: switch Automatic Analysis off (the scanner is refused while it is on).
2. The repository secret `SONAR_TOKEN` (SonarQube Cloud, My Account, Security). Without it, as in a pull request from a fork, the
   tests run and the scan is skipped.

How findings are handled: ADR-0086.

## 7. Operations

- **Logs**: `docker compose logs -f app`. Request lines carry a request id that also appears in `internal` error responses.
- **Upgrade**: back up (§8), `docker compose pull && docker compose up -d`. Migrations run at startup and are forward-only; roll back by restoring the dump
  and starting the older image. Pin `SPOOR_IMAGE` to a version tag in production, or use `:latest` if you enable one-click
  update (§3.1; [operations.md](../operations.md) §7), which does the backup, the swap, the health check and the rollback from `/admin/status`.
- **Re-embed**: automatic when the default model changes or a project switches provider; progress in the project's Settings page and `GET /api/v1/projects/:slug/jobs`.
- **Reset a lost admin password** without SMTP: another instance admin creates a reset invite; if none exists, stop the app, set `users.is_admin` on a
  user through `psql`, or wipe and restore from a backup. (A CLI command for this is out of the MVP.)
- **Reverse proxy of your own**: forward everything to port 3000, keep `SPOOR_PUBLIC_URL` equal to the public origin, allow bodies up to 50 MB for import, do not buffer
  responses to `/p/*/mcp`, append the client address to `X-Forwarded-For` and set `SPOOR_TRUST_PROXY` to the proxy's address (§5). Add rate limiting there, the app has none (BRIEF). Rate-limit first the unauthenticated `POST /p/*/device/code` (a few per minute per IP),
  then `POST /api/v1/auth/login` and `POST /api/v1/invites/*`. Without it a flood of device codes only evicts older pending codes
  ([auth-and-security.md](auth-and-security.md) §6), but a limit keeps legitimate logins fast.

## 8. Backup and restore

Two complementary things:

1. **Full backup (disaster recovery)**: `pg_dump` of the whole database. It holds users (scrypt hashes), sessions, token hashes, embeddings, history and the audit log, so
   treat the file as a secret.
```
docker compose exec -T db pg_dump -U spoor -Fc spoor > spoor-$(date +%F).dump
# restore into an empty database (stop the app first):
docker compose exec -T db pg_restore -U spoor -d spoor --clean --if-exists --no-owner --role=spoor_app < spoor-2026-10-19.dump
# --role=spoor_app keeps the runtime role as the owner of every restored object
```
   Schedule it from the host (cron or systemd timer) and keep copies off the machine. A file-level copy of the volume is consistent only with the database stopped.
2. **Portable per-project export**: the zip from the web UI ([api.md](api.md) §9, [data-model.md](data-model.md) §8): Markdown files, per-item revision history and the project audit log. It
   contains no users, memberships, tokens, sessions or embeddings (embeddings are rebuilt on import), so it moves a project to another instance but does not restore an instance.

3. **Backups from the web UI (0.8, ADR-0038 to ADR-0041)**: an instance admin makes, schedules (off by default) and
   restores backup bundles on `/admin/backups`: `database.dump` (pg_dump custom format, run by the app with the image's
   `postgresql-client-17`), one export zip per project and `backup.json`, in `SPOOR_BACKUP_DIR` (compose: the
   `spoor-backups` volume). Full restore and single-project restore run from the UI ([api.md](api.md) §13). The bundles
   sit next to the database on the same host: copy `backups/` off the machine like any dump. `database.dump` is not
   downloadable from the web UI.

Test a restore at least once before relying on it; the compose file makes it a five-minute exercise on a scratch machine.

## 9. Pins and release dates

| item | pin | released / pushed | note |
|---|---|---|---|
| node image | `node:26.13-bookworm-slim` (26.13.1) `sha256:0042e17d…4798c9` | 2026-11-24 | multi-arch index digest |
| pgvector image | `pgvector/pgvector:0.8.7-pg17` `sha256:ac08538c…2a75d` | 2026-10-01 | D3 |
| caddy image | `caddy:2.11.7-alpine` | 2026-10-06 (tag last pushed); 2.11.7 itself 2026-10-14 | from the Docker Hub tag list |
| pnpm | 10.34.7 | 2026-10-12 | chosen at scaffold; 12.14.0 (2026-10-15) is too young a major. Needs `injectWorkspacePackages: true` for `pnpm deploy` |
| model `Xenova/multilingual-e5-small` | revision `761b726dd34fb83930e26aab4e9ac3899aa1fa78` | 2025-07-22 | q8 file `onnx/model_quantized.onnx` |
| actions/checkout | v7.0.1 `3d3c42e5…ba90b1` | 2026-07-20 | |
| actions/setup-node | v7.1.0 `949feb24…c0b15c1` | 2026-10-08 | |
| pnpm/action-setup | v6.1.0 `ea17c68d…e413` (commit behind the annotated tag) | 2026-09-05 | |
| docker/setup-qemu-action | v4.4.0 `99012661…04e1` | 2026-09-15 | |
| docker/setup-buildx-action | v4.4.1 `f87e5991…f069` | 2026-09-16 | |
| docker/login-action | v4.6.0 `dbcb8138…9679f` | 2026-07-29 | |
| docker/metadata-action | v6.2.0 `dc802804…02e` | 2026-07-02 | |
| docker/build-push-action | v7.4.0 `c3c9e263…91b0dc` | 2026-09-15 | |
| actions/upload-artifact | v7.0.2 `cf430e03…6cd9` | 2026-10-07 | ci.yml `e2e-web`, report on failure |
| SonarSource/sonarqube-scan-action | v8.5.1 `70bad232…98c16` | 2026-11-23 | sonar.yml |
| @vitest/coverage-v8 (npm, devDependency of every package) | 4.1.12 | 2026-10-15 | always the version of `vitest` |
| esbuild (npm, devDependency of packages/cli) | 0.28.2 | 2026-08-08 | already in the lockfile via `tsx`; bundles the CLI (ADR 0013) |

The npm publish uses the `npm` that ships with Node 26 (`.nvmrc`) on the runner (no action); no other npm package is added by this document.

## 10. Local development

`docker compose up -d db` (publish 5432 with a local override file), `pnpm install`, `pnpm --filter @spoor/server dev` (port 3000), `pnpm --filter @spoor/web dev` (Vite on 5173, proxies `/api` and
`^/p/` to 3000). Set `SPOOR_PUBLIC_URL=http://localhost:5173` for the Vite dev server so cookies and the origin check match the browser origin. Agents and the CLI talk to port 3000 directly in dev.
