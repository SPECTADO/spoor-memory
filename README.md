# Spoor Memory

[![SonarQube Cloud](https://sonarcloud.io/images/project_badges/sonarcloud-light.svg)](https://sonarcloud.io/summary/overall?id=SPECTADO_spoor-memory&branch=main)
[![Security Rating](https://sonarcloud.io/api/project_badges/measure?project=SPECTADO_spoor-memory&metric=security_rating)](https://sonarcloud.io/summary/overall?id=SPECTADO_spoor-memory&branch=main)
[![Reliability Rating](https://sonarcloud.io/api/project_badges/measure?project=SPECTADO_spoor-memory&metric=reliability_rating)](https://sonarcloud.io/summary/overall?id=SPECTADO_spoor-memory&branch=main)
[![Maintainability Rating](https://sonarcloud.io/api/project_badges/measure?project=SPECTADO_spoor-memory&metric=sqale_rating)](https://sonarcloud.io/summary/overall?id=SPECTADO_spoor-memory&branch=main)
[![Coverage](https://sonarcloud.io/api/project_badges/measure?project=SPECTADO_spoor-memory&metric=coverage)](https://sonarcloud.io/summary/overall?id=SPECTADO_spoor-memory&branch=main)

**Self-hosted shared memory for AI coding agents and the team that works with them.**

Coding agents forget everything between sessions, and each developer's agent learns the same lessons separately. Spoor
gives a whole team one memory per project: agents read and write it over [MCP](https://modelcontextprotocol.io) at a cost
of about 1,500 tokens per session, and people browse, edit and review the same content in a web UI. What one agent learns
on Monday, every teammate's agent knows on Tuesday.

It runs as one Docker deployment (the app image plus Postgres with pgvector) on your own server. Nothing leaves it unless
you turn on an external embedding provider.

![Project dashboard](docs/screenshots/dashboard.png)

## Quick install

You only need Docker (with the Compose plugin 2.23.1 or later) -- no checkout of this repository. One command downloads
the install script, which asks a few questions, generates every secret and writes a ready-to-run `docker-compose.yml` +
`.env` into a directory of your choice:

**macOS / Linux**

```bash
curl -fsSL https://raw.githubusercontent.com/SPECTADO/spoor-memory/main/deploy/install.sh | sh
```

With options instead of questions (`sh -s -- --help` lists them all):

```bash
curl -fsSL https://raw.githubusercontent.com/SPECTADO/spoor-memory/main/deploy/install.sh \
  | sh -s -- --dir /opt/spoor --domain spoor.example.com --admin-email you@example.com --start
```

`--domain` adds Caddy with an automatic Let's Encrypt certificate; `--updater` turns on the one-click update;
`--single-file` inlines every value into the compose file for Portainer. Re-running the script in the same directory
upgrades the compose file and keeps every value in `.env`.

**Windows**

The script is a POSIX shell script, so run the same command inside **WSL 2** (which Docker Desktop uses anyway) or
**Git Bash** -- it does not run in PowerShell or `cmd`. Alternatively skip the script on any system: download
[`deploy/docker-compose.yml`](deploy/docker-compose.yml) and set the variables listed at its top.

Then `cd <dir> && docker compose up -d`, open the URL you chose and log in as the admin. Connecting repositories:
[Install the CLI](#install-the-cli-and-connect-a-repository); details, HTTPS and updates:
[Install the server](#install-the-server-docker-compose).

## Contents

- [Quick install](#quick-install)
- [What you get](#what-you-get)
- [AI tool integration](#ai-tool-integration)
- [The web UI](#the-web-ui)
- [Install the server (Docker Compose)](#install-the-server-docker-compose)
- [Install the CLI and connect a repository](#install-the-cli-and-connect-a-repository)
- [Environment variables](#environment-variables)
- [Architecture](#architecture)
- [Optional: better search with Ollama](#optional-better-search-with-ollama)
- [Other embedding providers](#other-embedding-providers)
- [Operating it](#operating-it)
- [Documentation](#documentation)
- [Development](#development)

## What you get

- **Five spaces per project.** `memories` (atomic claims: decision, fact, procedure, observation), `decisions` (numbered
  ADRs, `ADR-0001`), `docs` (long-form pages), `library` (guides written by people, which agents read but cannot
  change) and `skills` (see below). Every item is Markdown with YAML frontmatter, versioned in append-only revisions.
- **A shared space** for the whole organisation. Every project's agents read it; only people write it.
- **Skills for agents, managed in one place.** A skill is a named set of instructions for one kind of task
  ([Agent Skills](https://agentskills.io) format, one document). People write skills per project or for the whole
  organisation; an organisation skill is either **required** (on in every project) or **optional** (each project decides).
  Agents receive them over MCP; nothing is copied into repositories.
- **Cheap for agents.** A budgeted digest at session start (about 1,500 tokens by default), hybrid search (full text plus
  vectors, reciprocal rank fusion), short handles such as `m42` instead of ids, one short text block per tool result.
- **Links and a map.** Items link through `[[wikilinks]]` and typed relations (`refines`, `supports`, `depends_on`,
  `conflicts_with`). Each project has an interactive graph, and Spoor suggests links between related items.
- **Linked projects.** An admin of one project can link it to another so that its agents read that project's memory
  (read-only, ids like `billing:m42`, search and digest included); the other project's admin approves, sets whether agents
  may file **proposals** that one of its humans accepts, and can revoke at any time. Spoor suggests links between the two
  projects from embeddings alone, and an optional **AI judge** (off until an instance admin configures a model and both projects
  switch it on) adds a one-line second opinion to those suggestions. Nothing becomes an edge without a person.
- **Self-cleaning.** Memories nobody uses or verifies go stale after 30 days and are archived 90 days later. Observations
  expire. Near-duplicates are flagged. People work through a review queue.
- **ADRs kept in step with the repository.** Decisions an agent records are drafted into `docs/adr/` as proposed ADRs on
  the developer's machine. ADR and doc files edited in the repo are pushed to Spoor.
- **Local embeddings.** A multilingual model runs inside the app container, with no API key. OpenAI, Voyage or your own
  Ollama server are optional.
- **Two-factor login and passkeys.** An authenticator app or a passkey as the second step, sign-in with a passkey and no
  password, recovery codes, and an instance policy that can require it for admins or everyone.
- **Access control and audit.** Users, invites, three project roles (admin, editor, viewer), per-project tokens, an audit
  log and a 14-day log of agent requests.
- **Live agent sessions with a timeline.** See which agent sessions run on a project, with their sub-agents and the model
  each uses (and where Spoor learned it), a swimlane of the session branching into sub-agents, the track of the Spoor
  calls the agent made, and statistics of what Spoor gave the agent (hit rate, handles fetched, writes, injected tokens).
  Teammates re-run `spoor init` once to report it; prompts and tool results are never stored.
- **Export and import** of a project as a zip of Markdown files with full history.
- **Backups and one-click update.** Scheduled, verified backups with a full restore from the web UI. Optionally, an
  instance admin installs a newer release with one button: Spoor backs up first, replaces its own container and rolls
  back when the new version does not come up healthy. The Docker socket stays out of the app; a small separate service
  holds it, and only if you switch it on.

Spoor is single tenant by design: one deployment serves one organisation with many isolated projects.

## AI tool integration

Each project has one MCP endpoint, `https://<your-server>/p/<project>/mcp` (Streamable HTTP, bearer token). Any MCP client
that can send an `Authorization` header can use it. The endpoint serves both the current MCP revision (2026-07-28,
stateless) and older clients that open a session with `initialize`.

### Supported tools

| tool | memory tools (MCP) | digest at session start | ADR and doc mirror | setup |
|---|---|---|---|---|
| **Claude Code** | yes | automatic (hook) | automatic (hooks) | `spoor login`, which writes everything |
| **Cursor** | yes | the agent calls `spoor_context` | manual (`spoor adr draft`, `spoor adr push`) | `.cursor/mcp.json` |
| **Codex** | yes | the agent calls `spoor_context` | manual | `.codex/config.toml` |
| **Gemini CLI** | yes | the agent calls `spoor_context` | manual | `.gemini/settings.json` |
| other MCP clients | yes, with Streamable HTTP and a bearer header | the agent calls `spoor_context` | manual | endpoint and token |

Claude Code is the fully integrated client. The others get the same nine tools; they have no hooks, so a block in
`AGENTS.md` (written by `spoor init`) tells the agent when to read and write memory. A client that reads a different
rules file needs that block copied into it.

### The nine MCP tools

| tool | kind | what it does |
|---|---|---|
| `spoor_context` | read | the budgeted digest for the files being touched and an optional query |
| `spoor_search` | read | hybrid keyword and meaning search over memories, ADRs, docs, library pages and skills |
| `spoor_get` | read | up to five items in full, optionally with their linked neighbourhood |
| `spoor_remember` | write | record one durable fact, procedure or observation |
| `spoor_decide` | write | record a decision; an ADR is drafted from it later |
| `spoor_doc_write` | write | create or update a long-form doc |
| `spoor_supersede` | write | replace an outdated memory with a new claim |
| `spoor_relate` | write | add or remove a typed link between two items |
| `spoor_verify` | write | confirm memories are still true |

Tokens belong to one user and one project and follow that user's role: editors and admins get all nine tools, viewers and
read-only tokens get the three read tools.

### Skills

A project's active skills (its own, the organisation's required ones, and the optional ones it switched on) reach agents
in two ways, with no extra tool:

- A client that supports the MCP skills extension (`io.modelcontextprotocol/skills`, for example a recent Claude Code on
  a 2026-07-28 connection) lists them itself and loads one when its description fits the task.
- Every other client sees them in the digest, one line per skill with its handle, name and description, and reads the
  instructions with `spoor_get K<n>`.

Skills are read-only for agents, whatever the token's role. People write them in the web UI.

### Claude Code

`spoor login` (see [below](#install-the-cli-and-connect-a-repository)) sets up the MCP server and three hooks:

- **Session start**: the project digest is added to the context. It holds library pages, the project's skills, pinned items, recent accepted
  decisions, items anchored to the files you are changing, and recently verified items.
- **After a Write or Edit** of an ADR or a mirrored doc: the file is pushed to Spoor.
- **Turn end**: decisions recorded with `spoor_decide` are drafted into `docs/adr/` as `status: proposed`, by a small
  model on your machine. If the session changed files and recorded nothing, the agent is asked once to record its
  decisions.

The same setup adds a **live-session reporter** (`spoor hook report`) on five more hook events. It tells the project's
Live page what the session is doing and never prints into the agent's context.

An optional further hook, **prompt recall** (`spoor init --recall on`), looks at each prompt you send and adds the few
memory items that clearly match it, so the agent sees them without having to search. It is off by default and adds
nothing for prompts that match nothing.

Hooks never block a session: if the server is down they print one notice and exit.

### Other clients

Create a token in the web UI (Project, Tokens) and put it in an environment variable, one per project
(`SPOOR_TOKEN_ACME` for the project `acme`). Never commit the token.

Cursor, `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "spoor": {
      "url": "https://spoor.example.com/p/acme/mcp",
      "headers": { "Authorization": "Bearer ${env:SPOOR_TOKEN_ACME}" }
    }
  }
}
```

Codex, `.codex/config.toml` in the repo (trusted projects only) or `~/.codex/config.toml`:

```toml
[mcp_servers.spoor-acme]
url = "https://spoor.example.com/p/acme/mcp"
bearer_token_env_var = "SPOOR_TOKEN_ACME"
```

Gemini CLI, `.gemini/settings.json`:

```json
{
  "mcpServers": {
    "spoor": {
      "httpUrl": "https://spoor.example.com/p/acme/mcp",
      "headers": { "Authorization": "Bearer $SPOOR_TOKEN_ACME" }
    }
  }
}
```

Every project also serves a public, secret-free install page at `https://<your-server>/p/<project>/install.md` with these
snippets filled in. Details: [docs/agent-guide.md](docs/agent-guide.md).

## The web UI

The web UI is where people read, correct and administer what agents write. Open the server's URL in a browser and log in.

**Dashboard.** Counts per space, what waits for review, agent activity, and a preview of the digest agents receive.

**Items.** Each memory, decision, doc, library page and skill renders as Markdown with its tags, anchors (the repo paths it
applies to), links, backlinks and suggested links. Edit in a Markdown editor with live preview; every save is a revision
with a diff.

![A decision with its details and links](docs/screenshots/item.png)

**Search.** The same hybrid keyword and meaning search agents use, across the project and the shared space.

![Search results](docs/screenshots/search.png)

**Map.** The project as a graph of items and links, with filters by space, lifecycle and link kind, a focus mode for one
item's neighbourhood, and counts of unlinked items and dangling references.

![The map of items and links](docs/screenshots/map.png)

**Skills.** A project's own skills, and a "Shared skills" block where required organisation skills show as always on
and a project admin switches the optional ones on or off.

**Review queue.** Stale and archived items, expiring observations, conflicts and possible duplicates, with bulk verify and
archive.

**Account.** Your name, password, two-factor authentication with an authenticator app or passkeys, and your API tokens.

**Administration.** Members and roles, invites (a copyable link, no email server needed), tokens, device approval for
`spoor login`, project settings (digest budget, cleanup periods, embedding provider), export and import, the audit log, the
agent request log, and instance pages for status, usage and background jobs.

**Live.** Which agent sessions run on a project right now and what each is doing: model and effort, the current tool, its
subagents, how many calls it made into Spoor memory and how many skills it used (from Spoor or not). Reported by the Claude
Code hooks; only short excerpts leave the machine, and a project can switch it off.

Full tour: [docs/user-guide.md](docs/user-guide.md).

## Install the server (Docker Compose)

You need Docker with the compose plugin (Compose 2.23.1 or later), 2 CPUs and about 2 GB of memory for the app container.
Spoor is published as a ready-made image, `ghcr.io/spectado/spoor-memory`; you do not need this repository to run it.
[Quick install](#quick-install) does steps 1 and 2 for you (its compose file is
[`deploy/docker-compose.yml`](deploy/docker-compose.yml)); the steps below are the same by hand.

**1. Create a folder with a `docker-compose.yml`:**

```yaml
name: spoor

services:
  db:
    image: pgvector/pgvector:0.8.7-pg17
    restart: unless-stopped
    environment:
      POSTGRES_USER: spoor
      POSTGRES_DB: spoor
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD in .env}
      POSTGRES_APP_PASSWORD: ${POSTGRES_APP_PASSWORD:?set POSTGRES_APP_PASSWORD in .env}
    volumes:
      - spoor-pgdata:/var/lib/postgresql/data
    configs:
      - source: app-role
        target: /docker-entrypoint-initdb.d/01-app-role.sh
    shm_size: 256mb
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U spoor -d spoor"]
      interval: 5s
      timeout: 3s
      retries: 20

  app:
    image: ghcr.io/spectado/spoor-memory:latest # or pin a version such as :0.9.0; one-click update needs :latest
    restart: unless-stopped
    init: true
    stop_grace_period: 40s
    mem_limit: 2g
    depends_on:
      db: { condition: service_healthy }
    environment:
      DATABASE_URL: postgres://spoor_app:${POSTGRES_APP_PASSWORD}@db:5432/spoor
      DATABASE_MIGRATE_URL: postgres://spoor:${POSTGRES_PASSWORD}@db:5432/spoor
      SPOOR_PUBLIC_URL: ${SPOOR_PUBLIC_URL:-http://localhost:3000}
      SPOOR_ADMIN_EMAIL: ${SPOOR_ADMIN_EMAIL:?set SPOOR_ADMIN_EMAIL in .env}
      SPOOR_ADMIN_PASSWORD: ${SPOOR_ADMIN_PASSWORD:?set SPOOR_ADMIN_PASSWORD in .env}
      SPOOR_BACKUP_DIR: /var/lib/spoor/backups # backups from /admin/backups (0.8)
      SPOOR_UPDATER_SECRET: ${SPOOR_UPDATER_SECRET:-} # one-click update (0.9): empty = off
    networks: [default, updater]
    volumes:
      - spoor-backups:/var/lib/spoor/backups
    ports:
      - "3000:3000"

  # Optional, off by default: one-click update from /admin/status. Started only with COMPOSE_PROFILES=updater.
  # The only service that holds the Docker socket (root-equivalent on the host). See "One-click update" below.
  updater:
    profiles: ["updater"]
    image: ghcr.io/spectado/spoor-memory:latest # the same image as app
    command: ["node", "dist/updater.js"]
    restart: unless-stopped
    init: true
    user: "0:0" # owner of the socket; all capabilities dropped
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
  updater: { internal: true } # app <-> updater only

configs:
  app-role: # runs once, on an empty volume: creates the runtime database role (no superuser)
    content: |
      psql -v ON_ERROR_STOP=1 -U "$$POSTGRES_USER" -d "$$POSTGRES_DB" <<SQL
      CREATE ROLE spoor_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '$$POSTGRES_APP_PASSWORD';
      GRANT CONNECT, TEMPORARY ON DATABASE $$POSTGRES_DB TO spoor_app;
      GRANT USAGE, CREATE ON SCHEMA public TO spoor_app;
      SQL

volumes:
  spoor-pgdata:
  spoor-backups:
  spoor-updater-state:
```

**2. Put a `.env` next to it:**

```sh
POSTGRES_PASSWORD=          # openssl rand -hex 24
POSTGRES_APP_PASSWORD=      # openssl rand -hex 24 (a different one)
SPOOR_ADMIN_EMAIL=you@example.com
SPOOR_ADMIN_PASSWORD=       # at least 12 characters
SPOOR_PUBLIC_URL=http://localhost:3000   # the URL people will type
```

The two database passwords go into connection URLs, so use URL-safe characters only.

**3. Start it:**

```sh
docker compose up -d
curl -s localhost:3000/healthz   # {"status":"ok",...} once migrations ran and the model loaded (up to two minutes)
```

Compose starts two containers: `db` (Postgres 17 with pgvector, data in the `spoor-pgdata` volume) and `app` (API, MCP
endpoint and web UI on port 3000). Postgres is the only state. To set any other option from
[Environment variables](#environment-variables), add it under `environment:` of the `app` service. The `updater` service
in the file does not start unless you enable it (next).

**One-click update (optional).** Instance admins can install a newer release from Admin, Status. It is off by default,
because it needs a container with access to the Docker socket, which is as good as root on the host. Spoor keeps that
socket out of `app`: the separate `updater` service holds it, has no published port, accepts only a version number from
the app, and can only pull a newer release of `ghcr.io/spectado/spoor-memory` and replace the `app` container with it,
after a full backup and with a rollback to the old container. To enable it, add to `.env` and run `docker compose up -d`:

```sh
COMPOSE_PROFILES=updater
SPOOR_UPDATER_SECRET=       # openssl rand -hex 32 (at least 32 characters)
```

It works only while the image tag is `:latest`; pinning a version turns it off. Docker Engine 25 or newer; Podman and
rootless Docker are not supported. What it does step by step, what you are trusting and how to recover by hand:
[docs/operations.md](docs/operations.md), section 7.

**The full compose file.** The [`docker-compose.yml`](docker-compose.yml) in this repository is the same setup with every
option wired to `.env` (see [`.env.example`](.env.example)), a pinned Postgres image and the optional Caddy service for
HTTPS. To use it, or to build the image yourself:

```sh
git clone https://github.com/SPECTADO/spoor-memory.git && cd spoor-memory
cp .env.example .env             # fill it in; set SPOOR_IMAGE=ghcr.io/spectado/spoor-memory:0.9.0 to pull
docker compose pull && docker compose up -d
# or build from the checkout: leave SPOOR_IMAGE at its default and run
docker compose up -d --build
```

**Image tags** at `ghcr.io/spectado/spoor-memory`:

| tag | what it is |
|---|---|
| `x.y.z`, `x.y` (e.g. `0.9.0`, `0.9`) | a release. Pin this in production, unless you enable one-click update |
| `latest` | the highest release. The tag one-click update needs |
| `develop` | the newest commit on `main` that passed CI |
| `sha-<short>` | one specific `main` build, for pinning or rolling back |

**HTTPS.** Agents and browsers should reach Spoor over HTTPS. The repository's compose file includes an optional Caddy
service that gets a Let's Encrypt certificate (ports 80 and 443 open, DNS pointing at the host):

```sh
# .env
SPOOR_DOMAIN=spoor.example.com
SPOOR_PUBLIC_URL=https://spoor.example.com
SPOOR_HTTP_BIND=127.0.0.1
SPOOR_TRUST_PROXY=private
```

```sh
docker compose --profile caddy up -d
```

For nginx, Traefik or a load balancer of your own, see [docs/operations.md](docs/operations.md), section 4.

**First steps.**

1. Open `SPOOR_PUBLIC_URL` and log in with `SPOOR_ADMIN_EMAIL` and `SPOOR_ADMIN_PASSWORD`. This admin is created only
   while the user table is empty.
2. Create a project: Projects, New project, a name and a slug (`acme`; the slug is permanent).
3. Invite teammates under Admin, Invites, and give each a role on the project.

## Install the CLI and connect a repository

The `spoor` CLI connects a repository to a project. Every developer installs it once (Node 22 or later):

```sh
npm i -g spoor-memory@0.9.0        # use the version of your server
```

Then, in the root of the repository:

```sh
spoor login --server https://spoor.example.com --project acme
```

`spoor login` prints a URL and an 8-letter code. Open the URL, log in and approve the code. The command then:

- stores the token in `.claude/settings.local.json` (mode 0600, added to `.gitignore`);
- writes `spoor.config.json` (server and project), which marks the repository as set up for Spoor: the CLI and its
  hooks do nothing in any other directory, and never in your home directory;
- writes `.mcp.json` and the Claude Code hooks in `.claude/settings.json`, with no secret in either;
- adds a Spoor block to `AGENTS.md` and an `@AGENTS.md` import to `CLAUDE.md`;
- turns Claude Code's own auto-memory off for this repo, so Spoor is the one memory (a project setting);
- if the repository still has memory files from before Spoor (`MEMORY.md`, `.memory/`, `memory-bank/` and the like),
  asks once whether to keep them in sync with Spoor (both ways) or to import them and delete them.

Restart Claude Code and approve the `spoor` MCP server. Then bring in what the repository already has:

```sh
spoor adr import       # docs/adr/*.md become decisions
spoor docs import      # ARCHITECTURE.md, GLOSSARY.md, docs/*.md become docs
spoor status --remote  # project, role, token expiry
spoor context --git    # the digest an agent will get
```

Commit `spoor.config.json`, `.mcp.json`, `.claude/settings.json`, `AGENTS.md`, `CLAUDE.md` and the ADR files. A teammate on a repository that is already
set up only installs the CLI and runs `spoor login`.

**Or let the agent do it.** Tell Claude Code in the repository:

> Set up Spoor memory by following `https://spoor.example.com/p/acme/install.md`

**Updates.** The CLI does not update itself. After a server upgrade, the session digest names the new version: run
`npm i -g spoor-memory@<server version>`. That is all: at the next session start in each repo the hook sees that the
committed hook settings come from an older `spoor init`, runs it itself with the defaults, and tells you which files to
commit (new hooks take effect in the session after that). If init has a question, the agent asks you. Set
`SPOOR_AUTO_INIT=0` to be asked to run `spoor init` yourself instead; in CI it never runs by itself.

All commands and options: [packages/cli/README.md](packages/cli/README.md).

## Environment variables

### Server

`.env.example` is the annotated template. Compose reads `.env`; a variable left empty takes its default.

Read by Docker Compose only:

| variable | default | meaning |
|---|---|---|
| `POSTGRES_PASSWORD` | required | password of the `spoor` database superuser, used at startup only. URL-safe characters |
| `POSTGRES_APP_PASSWORD` | required | password of the `spoor_app` runtime role. Set when the volume is first created; changing it later has no effect |
| `SPOOR_IMAGE` | `spoor-memory:local` | image of `app` and `updater`. The default is the local build; set `ghcr.io/spectado/spoor-memory:<version>` to pull, or `:latest` for one-click update |
| `COMPOSE_PROFILES` | unset | Compose's own variable: `updater` starts the one-click update service, `caddy` the HTTPS proxy (`caddy,updater` for both) |
| `SPOOR_HTTP_PORT` | `3000` | host port of the app |
| `SPOOR_HTTP_BIND` | `0.0.0.0` | host address of the app. Use `127.0.0.1` behind a reverse proxy |
| `SPOOR_DOMAIN` | `localhost` | host name for the Caddy profile |

Read by the app:

| variable | default | meaning |
|---|---|---|
| `SPOOR_PUBLIC_URL` | `http://localhost:3000` | the origin users type, with no path. Drives the origin check, cookie flags and every link. A mismatch breaks logins |
| `SPOOR_ADMIN_EMAIL`, `SPOOR_ADMIN_PASSWORD` | required on an empty database | the first instance admin. Password 12 to 256 characters. Ignored once a user exists |
| `SPOOR_ADMIN_NAME` | `Admin` | display name of that admin |
| `LOG_LEVEL` | `info` | `trace`, `debug`, `info`, `warn`, `error` or `fatal`. JSON lines on stdout |
| `SPOOR_EMBEDDING_DEFAULT` | unset (the admin UI decides, else `local`) | embedding provider whose default model new projects start with: `local`, `openai`, `voyage`, `ollama` or the id of a provider added in the admin UI. A value locks the choice in the admin UI |
| `SPOOR_EMBED_THREADS` | `2` | CPU threads of the local model (1 to 64) |
| `SPOOR_OPENAI_API_KEY` | unset | enables the `openai` provider. Item text is then sent to OpenAI |
| `SPOOR_OPENAI_EMBED_MODEL`, `SPOOR_OPENAI_EMBED_DIMS` | `text-embedding-3-small`, `1536` | OpenAI model and vector size. Set = the provider's default model is locked in the admin UI |
| `SPOOR_VOYAGE_API_KEY` | unset | enables the `voyage` provider. Item text is then sent to Voyage |
| `SPOOR_VOYAGE_EMBED_MODEL`, `SPOOR_VOYAGE_EMBED_DIMS` | unset | required when the Voyage key is set |
| `SPOOR_OLLAMA_URL` | unset | enables the `ollama` provider. Item text is sent to that Ollama server |
| `SPOOR_OLLAMA_EMBED_MODEL`, `SPOOR_OLLAMA_EMBED_DIMS` | `embeddinggemma`, `768` | Ollama model and vector size. Set = the provider's default model is locked in the admin UI |
| `SPOOR_OLLAMA_AUTO_PULL` | unset (the admin UI decides, default on) | `true` or `false`: whether Spoor pulls a missing Ollama model in the background |
| `SPOOR_TRUST_PROXY` | unset | reverse proxies whose `X-Forwarded-For` is believed: `loopback`, `private`, addresses or CIDR ranges, comma-separated. Affects only the address shown on the device approval page |
| `SPOOR_UPDATE_CHECK` | `on` | every 6 hours the server reads one small file from GitHub and tells admins about a new release. It sends no instance data. `off` stops it |
| `SPOOR_UPDATE_URL` | the release file in this repository | where the update check reads from |
| `SPOOR_UPDATER_SECRET` | unset | switches one-click update on: the secret shared with the `updater` service, at least 32 characters. Unset = the app never calls an updater |
| `SPOOR_UPDATER_URL` | `http://updater:8765` | where the `updater` service listens |
| `SPOOR_SECRETS_KEY` | unset | encrypts the embedding-provider API keys admins store in the database and the authenticator-app secrets of users (without it nobody can set up an authenticator app; passkeys work): at least 32 random bytes as base64, base64url or hex (`openssl rand -base64 32`). Unset = provider keys come from env only. `SPOOR_SECRETS_KEY_FILE` reads it from a file |
| `SPOOR_SECRETS_KEY_PREVIOUS` | unset | the key before the last rotation, still read until the keys are re-encrypted. `_FILE` variant too |
| `SPOOR_PUSH_CONCURRENCY` | `3` | repo pushes and imports in flight per project (1 to 64). More get `503 busy` |
| `SPOOR_JOBS` | `on` | `off` disables the background scheduler (cleanup, embeddings, usage samples) |
| `SPOOR_DB_POOL_MAX` | `10` | maximum Postgres connections (1 to 500) |
| `SPOOR_BACKUP_DIR` | compose: `/var/lib/spoor/backups` (the `spoor-backups` volume) | where backups, Markdown zips and safety archives are written (0.8). Unset = backups unavailable. A bind mount must be writable by uid 1000 |

Set by Compose or the image. Change these only when you run the app without the compose file:

| variable | default | meaning |
|---|---|---|
| `DATABASE_URL` | required | Postgres URL of the runtime role (no superuser) |
| `DATABASE_MIGRATE_URL` | unset | superuser URL, used once at startup for `CREATE EXTENSION`. Unset: the `vector` and `unaccent` extensions must exist already |
| `SPOOR_PORT`, `SPOOR_HOST` | `3000`, `0.0.0.0` | listen port and address inside the container |
| `SPOOR_MODEL_DIR` | `/opt/spoor/models` | where the local embedding model lives |
| `SPOOR_PG_BIN_DIR` | `/usr/lib/postgresql/17/bin` in the image | where pg_dump, pg_restore and psql live (major 17, as the database); unset = PATH |
| `SPOOR_WEB_DIR`, `SPOOR_MIGRATIONS_DIR` | set by the image | paths of the built web UI and the migrations |
| `NODE_ENV` | `production` in the image | do not change |

Read by the optional `updater` service (and by nothing else in it): `SPOOR_UPDATER_SECRET` (the same value),
`SPOOR_UPDATER_SERVICE` (default `app`, the compose service it may replace) and `SPOOR_UPDATER_IMAGE_REPO` (default
`ghcr.io/spectado/spoor-memory`, the only repository it pulls from).

Docker secrets: `DATABASE_URL`, `DATABASE_MIGRATE_URL`, `SPOOR_ADMIN_PASSWORD`, `SPOOR_OPENAI_API_KEY`,
`SPOOR_VOYAGE_API_KEY` and `SPOOR_UPDATER_SECRET` also accept a `<NAME>_FILE` variant that names a file holding the value. Setting both is a
startup error.

### CLI

`spoor login` stores the first three in `.claude/settings.local.json`, so you rarely set them by hand.

| variable | meaning |
|---|---|
| `SPOOR_URL`, `SPOOR_PROJECT`, `SPOOR_TOKEN` | server URL, project slug and token. They override the stored values |
| `SPOOR_DISABLE=1` | every hook and `spoor adr draft` do nothing |
| `SPOOR_AUTO_INIT=0` | the session start asks you to run `spoor init` after an update and does not run it itself |
| `SPOOR_DRAFT_CMD` | shell command that drafts an ADR, in place of the default `claude -p --model haiku` |
| `SPOOR_IMPORT_TIMEOUT_MS` | fixed per-request timeout of `adr import` and `docs import` (100 to 600000) |
| `CI` | when set, ADR drafting is skipped unless `spoor.config.json` sets `draft.in_ci: true`, and the session start never runs `spoor init` itself |

## Architecture

```mermaid
flowchart TB
    subgraph dev["Developer machine"]
        agent["AI coding agent<br/>Claude Code, Cursor, Codex, Gemini CLI"]
        cli["spoor CLI and hooks<br/>login, digest, ADR and doc mirror"]
        repo[("Repository<br/>docs/adr, docs, AGENTS.md")]
        agent -. "runs hooks" .-> cli
        cli <--> repo
    end

    browser["Browser<br/>web UI"]

    subgraph server["Spoor server (Docker Compose)"]
        proxy["Caddy or your proxy<br/>TLS, optional"]
        subgraph app["app container: Node 26, port 3000"]
            mcp["MCP endpoint<br/>/p/:project/mcp, nine tools"]
            rest["REST API<br/>web UI and CLI"]
            core["Items, revisions, links<br/>search, digest, dedupe"]
            embed["Local embedding model<br/>multilingual-e5-small"]
            jobs["Background jobs<br/>cleanup, embeddings"]
        end
        db[("Postgres 17 + pgvector<br/>the only state")]
    end

    ext["Optional embedding provider<br/>Ollama, OpenAI, Voyage"]

    agent -- "MCP, bearer token" --> proxy
    cli -- "REST, bearer token" --> proxy
    browser -- "HTTPS, session cookie" --> proxy
    proxy --> mcp
    proxy --> rest
    mcp --> core
    rest --> core
    core --> embed
    core --> db
    jobs --> db
    core -.-> ext
```

- **One app container** serves the MCP endpoint, the REST API and the web UI. It keeps nothing on disk; the embedding
  model is baked into the image.
- **Postgres with pgvector** holds everything: items, revisions, links, full-text and vector indexes, users, tokens and
  the audit log. Back it up with `pg_dump`.
- **Agents** authenticate with per-project bearer tokens; **people** with a session cookie. Agents cannot write to the
  shared space, to library pages or to skills.
- **Search** fuses Postgres full-text search with vector search. The digest is assembled from the same data within a
  fixed token budget.
- **The CLI** runs on the developer's machine: it logs in through a device code, feeds the digest to Claude Code through
  hooks, and mirrors ADR and doc files to the server.

Components, flows and reasons: [ARCHITECTURE.md](ARCHITECTURE.md), [GLOSSARY.md](GLOSSARY.md) and the decision records in
[docs/adr/](docs/adr/README.md).

## Optional: better search with Ollama

The built-in model needs nothing. For better recall on reworded and non-English questions, Spoor can embed with
`embeddinggemma` on an [Ollama](https://ollama.com) server instead (paraphrase MRR 0.78 against 0.48 on our benchmark,
[ADR-0026](docs/adr/README.md)). Item text is then sent to that Ollama server and nowhere else.

1. **Add an Ollama service.** Create `docker-compose.override.yml` next to `docker-compose.yml` (compose merges it
   automatically):

   ```yaml
   services:
     ollama:
       image: ollama/ollama:0.40.15
       restart: unless-stopped
       environment:
         OLLAMA_KEEP_ALIVE: "-1" # keep the model loaded, so no search waits for a reload
       volumes:
         - ollama-models:/root/.ollama
       # no ports: only the app reaches it, on the compose network (Ollama has no authentication)

   volumes:
     ollama-models:
   ```

2. **Point Spoor at it.** In `.env`:

   ```sh
   SPOOR_OLLAMA_URL=http://ollama:11434
   ```

   `SPOOR_OLLAMA_EMBED_MODEL` (`embeddinggemma`) and `SPOOR_OLLAMA_EMBED_DIMS` (`768`) already have the right defaults.

3. **Start it.** Spoor pulls the model itself in the background (about 620 MB, once; it stays in the `ollama-models`
   volume) and shows the progress under Admin, Embedding. To pull it by hand instead (or with
   `SPOOR_OLLAMA_AUTO_PULL=false`):

   ```sh
   docker compose up -d
   docker compose exec ollama ollama pull embeddinggemma
   ```

4. **Switch a project.** In the web UI open the project's Settings, Embedding, choose `ollama` and save. Items are
   re-embedded in the background; search keeps using the old model until the switch. To start new projects on it, also set
   `SPOOR_EMBEDDING_DEFAULT=ollama` in `.env`.

5. **Check the duplicate settings only if you had changed them.** embeddinggemma scores similar texts lower than the
   built-in model, so a project on it defaults to a duplicate threshold of 0.75 and a related-items floor of 0.50 instead
   of 0.87 and 0.70. Values you saved earlier under Settings, Duplicates are kept as they are and belong to the old
   model's scale: set them again after the switch.

Notes:

- **GPU.** The service above runs on CPU, which is slower than the built-in model for bulk re-embedding; its speed has not
  been measured. With an NVIDIA GPU and the NVIDIA container toolkit, add
  `deploy: { resources: { reservations: { devices: [{ driver: nvidia, count: all, capabilities: [gpu] }] } } }` to the
  `ollama` service.
- **macOS.** Docker gives containers no GPU there. Skip step 1, run the Ollama app natively (`ollama pull embeddinggemma`)
  and set `SPOOR_OLLAMA_URL=http://host.docker.internal:11434`.
- **If Ollama is down**, writes still succeed and search falls back to full text. Their embeddings are retried with a
  backoff, 1 minute doubling to 30, so after a long outage they can take up to 30 minutes to resume; **Retry** under
  Admin, Embedding, Failures starts them again at once.
- **If the model's weights change** (for example after the Ollama container was recreated and fetched a newer
  `embeddinggemma`), Spoor stops embedding with it and says so on the Status page, so old and new vectors never mix.
  Accept the new weights under Admin, Embedding, or add the model again with a new variant and move the projects to it.

Details and other models: [docs/operations.md](docs/operations.md), section 7.

## Other embedding providers

Since 0.10 instance admins configure embedding providers and models in the web UI, under **Admin, Embedding**: OpenAI,
Voyage, Ollama, any OpenAI-compatible `/embeddings` server (LM Studio, vLLM, LocalAI, llama.cpp, a gateway), Cloudflare
Workers AI and Google Gemini. Cloudflare and Gemini are set up only there; OpenAI, Voyage and Ollama can still come from
the env variables above, which then lock the fields they set.

1. **Set `SPOOR_SECRETS_KEY`** if the provider needs an API key (`openssl rand -base64 32`, in `.env`, then
   `docker compose up -d`). Keys are stored encrypted with it and never shown again. Keep the key with your backups.
2. **Add the provider** (Add provider, then Save and test), then **add a model**. Adding a model runs a test embed that
   checks the width.
3. **Pick it per project** under the project's Settings, Embedding: follow the provider's default model or pin one model.
   Every enabled model can be picked by any project admin, and the panel says where the text will be sent.

Item text goes to whichever provider a project uses. Details: [docs/operations.md](docs/operations.md), sections 3 and 7,
and [docs/design/embedding-providers.md](docs/design/embedding-providers.md).

## Operating it

- **Backup.** Instance admins make, schedule and restore backups on `/admin/backups` (0.8): a verified bundle with a
  `pg_dump` of the database plus one export zip per project, in `SPOOR_BACKUP_DIR` (the `spoor-backups` volume in the
  compose file). Scheduled backups are off until you enable them. The bundles sit next to the database, so copy them off
  the machine; the dump holds password and token hashes, so treat it as a secret (the web UI never offers it for download).
  A manual `docker compose exec -T db pg_dump -U spoor -Fc spoor > spoor-$(date +%F).dump` still works as a fallback, and
  a project can be exported as a zip or a Markdown zip from its Settings page. Details: [docs/operations.md](docs/operations.md), sections 5 and 6.
- **Upgrade.** Back up, set the new image version (in `docker-compose.yml`, or `SPOOR_IMAGE` with the repository's file), then `docker compose pull && docker compose up -d`.
  Migrations run at startup and are forward-only; to roll back, restore the dump and start the older image. With
  [one-click update](docs/operations.md) enabled, an instance admin does this from Admin, Status instead: backup, new
  container, health check and rollback included.
- **Health.** `GET /healthz` reports the database, migrations and the embedding model. Instance admins see status, usage
  and job pages in the web UI.
- **Rate limiting** belongs in your reverse proxy; the app has none of its own.
- **Outbound traffic.** With the local embedding provider, the only call the server makes on its own is the update
  check, which `SPOOR_UPDATE_CHECK=off` stops. Providers you configure add their own calls: embedding services get item text to embed, and the optional AI judge (off by default; 0.11) gets the text of candidate link pairs in projects that switched it on.

TLS, proxies, restore, troubleshooting and releasing: [docs/operations.md](docs/operations.md).

## Documentation

| read | for |
|---|---|
| [docs/operations.md](docs/operations.md) | deploying and running it: env vars, TLS, proxies, backups, restore, upgrades, troubleshooting |
| [docs/user-guide.md](docs/user-guide.md) | the web UI: projects, spaces, the map and suggested links, item lifecycle, editing, tokens, admin |
| [docs/agent-guide.md](docs/agent-guide.md) | what agents get: digest, tools, links, hooks, drafting, mirror rules, token costs |
| [packages/cli/README.md](packages/cli/README.md) | the CLI: commands, configuration, imports |
| [CHANGELOG.md](CHANGELOG.md) | what is in each release |
| [ARCHITECTURE.md](ARCHITECTURE.md), [GLOSSARY.md](GLOSSARY.md) | components, flows, terms |
| [docs/adr/](docs/adr/README.md), [docs/design/](docs/design/) | decisions and the detailed design; [dod-status.md](docs/design/dod-status.md) maps the brief's Definition of done to evidence |
| [BRIEF.md](BRIEF.md) | the contract: scope and amendments |

## Development

Node 26 (`.nvmrc`; the CLI itself runs on Node 22 or later) and pnpm 10.34.7 (`packageManager`). `pnpm install`, then `pnpm build`, `pnpm test`, `pnpm lint`, `pnpm typecheck`.

The server's integration and end-to-end tests need Postgres with pgvector: `pnpm test:db:up` starts one in Docker on port 55432
(`pnpm test:db:down` removes it), or point `DATABASE_URL` at a database whose name ends in `_test`. `pnpm test` fails fast
with a clear message when it is unreachable; `pnpm --filter @spoor/server test:e2e` walks the CLI against the real server.
`pnpm e2e` builds and runs the Playwright browser tests (once: `pnpm --filter @spoor/web exec playwright install chromium`).
`pnpm --filter "spoor-memory..." build && pnpm --filter spoor-memory test:pack` checks the npm package as it would be published.
Releases are cut with a `v*` tag ([operations §10](docs/operations.md), ADR 0013); every green push to `main` also publishes
the `develop` image (ADR 0019).
Package notes: [server](packages/server/README.md), [web](packages/web/README.md), [CLI](packages/cli/README.md).

## Licence

MIT, see [LICENSE](LICENSE).
