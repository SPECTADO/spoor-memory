# spoor-memory

**The command-line client (`spoor`) for [Spoor Memory](https://github.com/SPECTADO/spoor-memory): self-hosted, web-based
shared team memory for AI coding agents.**

Coding agents forget everything between sessions, and each developer's agent learns the same lessons separately. Spoor
gives a whole team one memory per project: agents read and write it over [MCP](https://modelcontextprotocol.io), and
people browse, edit and review the same content in a web UI. What one agent learns on Monday, every teammate's agent
knows on Tuesday.

> **This package is only the client. It does nothing without a Spoor Memory server.** The memory, the web UI and the MCP
> endpoint live in a server that you (or your team's admin) deploy with Docker on your own machine. Set that up first:
> [Deploy the server](#1-deploy-the-server-once-per-team).

- Source, server and full documentation: <https://github.com/SPECTADO/spoor-memory>
- Issues: <https://github.com/SPECTADO/spoor-memory/issues>
- Changelog: <https://github.com/SPECTADO/spoor-memory/blob/main/CHANGELOG.md>
- Licence: MIT

## What the CLI does

The server holds the memory; this CLI connects a git repository to one project on it:

- **`spoor login`** signs you in from the terminal (device flow) and writes the MCP server entry, the Claude Code hooks
  and an `AGENTS.md` block into the repository, with no secret in any committed file.
- **Claude Code hooks** add a digest of the project memory to every session (about 1,500 tokens), push ADRs and docs
  to the server when the agent edits them, and draft ADRs from the decisions the agent recorded.
- **`spoor adr import` / `spoor docs import`** bring in the ADRs and docs the repository already has, and keep
  `docs/adr/*.md` mirrored with the server afterwards.

Claude Code is the fully integrated client. Cursor, Codex, Gemini CLI and any other MCP client use the same server and
the same memory tools over MCP; they need only an endpoint and a token
([setup per tool](https://github.com/SPECTADO/spoor-memory#ai-tool-integration)), and the CLI is optional for them.

## Quick install

### 1. Deploy the server (once per team)

Skip this if your team already runs Spoor: ask the admin for the server URL and the project slug.

You need a machine with Docker (Compose plugin 2.23.1 or later). One command downloads the install script, which asks a
few questions, generates every secret and writes a ready-to-run `docker-compose.yml` and `.env`:

```sh
curl -fsSL https://raw.githubusercontent.com/SPECTADO/spoor-memory/main/deploy/install.sh | sh
cd <the directory you chose> && docker compose up -d
```

Open the URL you chose, log in as the admin and create a project. HTTPS with your own domain, updates, backups and
Windows: [Install the server](https://github.com/SPECTADO/spoor-memory#install-the-server-docker-compose).

### 2. Install the CLI (every developer)

Node 22 or later. Install globally, because the hooks look for `spoor` on the `PATH`, and use the version of your
server (the web UI and the project's install page show it):

```sh
npm i -g spoor-memory@<server version>
```

### 3. Connect a repository

```sh
cd <your repo>                                # every command runs from the repo root (never from your home directory)
spoor login --server https://spoor.example.com --project acme
```

Approve the login in the browser, restart Claude Code and approve the `spoor` MCP server. The agent now starts every
session with the team's memory. The rest of this page is the reference: what `spoor login` writes, every command and
option, and how imports work. The behaviour is specified in
[`docs/design/cli-and-hooks.md`](https://github.com/SPECTADO/spoor-memory/blob/main/docs/design/cli-and-hooks.md).

## Connecting a repository in detail

Your Spoor admin gives you the server URL and the project slug; the project's install doc
`<server>/p/<slug>/install.md` has the same steps with the values filled in.

```sh
spoor login --server https://spoor.example.com --project acme --no-browser
```

`spoor login` prints a URL and an 8-letter code. Open the URL, log in, type the code and press **Approve** (or
**Approve read-only** for an agent that should only read). The command then:

1. writes `SPOOR_URL`, `SPOOR_PROJECT` and the token `SPOOR_TOKEN` into `.claude/settings.local.json` (mode 0600, other
   keys kept) and refuses to run if that file or `.spoor/` is tracked by git (`--untrack` runs `git rm --cached` for you);
2. adds `.claude/settings.local.json` and `.spoor/` to `.gitignore`;
3. runs `spoor init`: writes `spoor.config.json` (server and project; the marker of a project set up for Spoor), merges the project's `.mcp.json` (the MCP server `spoor`, token only as `${SPOOR_TOKEN}`) and
   `.claude/settings.json` (the hooks and the `mcp__spoor` permission). It renders these blocks itself from
   `SPOOR_URL`, the slug and the server version of `<server>/p/<slug>/install.json`; nothing else from the server ends up
   in a committed file. Init also writes a managed Spoor block to `AGENTS.md`, adds an `@AGENTS.md` import to `CLAUDE.md` and,
   when the project's memory is exclusive (the default, ADR-0015), sets `autoMemoryEnabled: false` in an untracked
   `.claude/settings.local.json`, so Claude Code auto-memory is off for that user.

**Only in projects set up for Spoor.** The CLI works in a directory that holds `spoor.config.json` (or the `.mcp.json` of
an older install). Anywhere else the hooks do nothing and create no file, and every command except `spoor login` and
`spoor init` refuses. Your home directory is never a project: `spoor login` and `spoor init` refuse to run there, because
`~/.claude/settings.json` is Claude Code's global configuration.

**Memory files from before Spoor.** If the repo still has `MEMORY.md`, `.memory/`, `memory-bank/`, `.claude/memory/` or
`.cursor/memory/` files, `spoor init` asks once what to do with them: **sync** keeps them and syncs them with Spoor both
ways (as docs; edits in the web UI come back into the file at the next session start), **delete** imports them into Spoor
and then deletes them. The answer is stored in `spoor.config.json` (`local_memory.mode`; commit it). Without a terminal
use `spoor init --local-memory sync|delete`. `spoor memory sync` runs the sync by hand; when a file changed on both sides
it stops with a conflict that `--take-server` or `--take-local` resolves.

**Prompt recall (optional).** `spoor init --recall on` adds a UserPromptSubmit hook: for each prompt of four words or
more the server returns at most three memory items that clearly match it (a similarity floor per embedding model), and
they are added to the context, without the ones the session already saw. Most prompts add nothing. It costs one small
request per prompt; `spoor init --recall off` removes it. Settings: `recall.{enabled, max_items, min_chars, min_cos}` in
`spoor.config.json`. Commit the changed `spoor.config.json` and `.claude/settings.json`.

**Keeping the CLI up to date.** A global install does not update itself. When the server is upgraded, the next session's
digest starts with a line that names the new version: run `npm i -g spoor-memory@<server version>`, then `spoor init` in
each repo (it moves the version the SessionStart hook pins; commit the changed `.claude/settings.json`). `spoor --version`,
the first line of `spoor --help` and the `cli` line of `spoor status` show what is installed; `spoor status --remote`
also says when it differs from the server.

Before the first npm release (a server at version `0.0.0`) build the CLI from a source checkout instead:
`pnpm install && pnpm --filter "spoor-memory..." build && npm i -g ./packages/cli`.

Device tokens expire after 90 days; `spoor login` prints the date and `spoor status` shows it. Without a browser on the
machine, create a token in the web UI (Project → Tokens) and run
`printf '%s' "<token>" | spoor login --token - --server … --project …`.

Then restart Claude Code (or run `/mcp`), approve the `spoor` MCP server, and import what the repo already has:

```sh
spoor adr import      # docs/adr/*.md → decisions; writes spoor_id into each file (commit that)
spoor docs import     # ARCHITECTURE.md, GLOSSARY.md, docs/*.md (minus docs/adr/) → docs
                      # both resume where they stopped when you run them again (see "Imports" below)
spoor status --remote # project, role, token expiry (asks the server), push conflicts, queued pushes
spoor context --git   # the digest an agent gets at session start
```

Commit `spoor.config.json`, `.mcp.json`, `.claude/settings.json`, `AGENTS.md`, `CLAUDE.md` and the ADR files. Never commit
`.claude/settings.local.json` or `.spoor/`. A teammate on an already set-up repo only installs the CLI and runs
`spoor login`.

### What happens while you work (Claude Code)

- **Session start**: the digest of the project memory (pinned items, accepted decisions of the last 30 days, items
  anchored to the files you are changing, recently verified items) is added to the context. Queued pushes are replayed.
- **Write/Edit of an ADR or a mirrored doc**: the file is pushed to Spoor at once. If someone edited that item in the
  web UI since your last push, the push is refused and the agent is told; resolve it by hand (`spoor adr push --force`
  needs a terminal and a typed `y`).
- **Turn end (Stop)**: decisions the agent recorded with `spoor_decide` are drafted into `docs/adr/NNNN-slug.md` as
  `status: proposed` by a cheap model on your machine (`claude -p --model haiku …`, in the background) and pushed. Accept
  a draft by changing `status:` to `accepted` in the file; until then the digest shows the decision memory instead.
  If the session changed files but recorded nothing in Spoor, the agent is asked once per session to record decisions
  or say there were none.
- **Server down or token rejected**: one notice line at session start; hooks never block and always exit 0. After a
  network failure the hooks skip the network for 5 minutes.

### Environment and configuration

| variable | effect |
|---|---|
| `SPOOR_URL`, `SPOOR_PROJECT`, `SPOOR_TOKEN` | override `.claude/settings.local.json` (flags `--server`, `--project`, `--token` override both) |
| `SPOOR_DRAFT_CMD` (or `SPOOR_DRAFT_COMMAND`) | shell command that drafts an ADR: gets the instruction as its last argument and the note on stdin, prints Markdown (or `claude --output-format json`) |
| `SPOOR_DISABLE=1` | every hook and `adr draft` do nothing |
| `SPOOR_AUTO_INIT=0` (or `off`, `false`, `no`) | the SessionStart hook asks for `spoor init` when the committed files are out of date and does not run it itself |
| `SPOOR_IMPORT_TIMEOUT_MS` | fixed per-request timeout of `adr import` / `docs import` (integer 100..600000), replacing the size-based one (30 s + 250 ms per KiB, at most 120 s); invalid values are ignored |
| `SPOOR_DRAFTING=1` | set by the CLI for the drafting child, so its own hooks do nothing |
| `CI` | drafting is skipped unless `spoor.config.json` sets `draft.in_ci: true`; the SessionStart hook never runs `spoor init` itself |

`spoor.config.json` (committed; `spoor init` creates it; every key optional): `server`, `project` (never the token), `adr_dir`
(default `docs/adr`), `docs.{include, exclude, write_back}`, `draft.{enabled, command, timeout_s, max_per_run, deadline_s,
in_ci}`, `context.{max_tokens, max_files}`, `recall.{enabled, max_items, min_chars, min_cos}`, `local_memory.{mode, paths}`. Details: [cli-and-hooks.md](https://github.com/SPECTADO/spoor-memory/blob/main/docs/design/cli-and-hooks.md) §2.

## Commands

| command | mode | what it does |
|---|---|---|
| `spoor login [--server URL] [--project SLUG] [--token T\|-] [--no-browser] [--no-init] [--untrack] [--local-memory sync\|delete]` | human | device flow (or a pasted token), writes `env.SPOOR_URL/PROJECT/TOKEN` into `.claude/settings.local.json` (0600, other keys kept), adds `.gitignore` lines, runs `init` |
| `spoor init [--dry-run] [--local-memory sync\|delete] [--recall on\|off]` | human | reads the server version from `/p/<slug>/install.json`, writes `spoor.config.json` when missing, merges `.mcp.json`, `.claude/settings.json` (hooks, `mcp__spoor`) and `.gitignore`, writes the `AGENTS.md` block and `CLAUDE.md` import and sets `autoMemoryEnabled` in `.claude/settings.local.json` (ADR-0015), with blocks it renders itself (`@spoor/shared` install.ts); then settles memory files from before Spoor (asks once, ADR-0036); idempotent |
| `spoor whoami [--json]`, `spoor status [--remote]` | human | identity; CLI version, local config, push conflicts, queue, orphans, breaker |
| `spoor context [--query T] [--files a,b \| --git] [--budget N] [--no-shared] [--json]` | agent | prints the digest |
| `spoor adr import [--dir D] [--dry-run] [--all]`, `spoor docs import [--dry-run] [--all]` | human | push of existing files, resumable: see "Imports" below |
| `spoor adr push <file> [--force]`, `spoor docs push <file>` | agent | push one file (`--force` needs a TTY and a typed `y`) |
| `spoor memory sync [--take-server \| --take-local]` | human | two-way sync of the local memory files (`local_memory.mode: sync`); the flags resolve a file changed on both sides |
| `spoor adr draft [--since ISO] [--max N] [--dry-run] [--session ID]` | agent | drafts proposed ADRs from undrafted decision memories |
| `spoor hook session-start\|stop\|post-tool-use\|user-prompt-submit` | hook | always exit 0 within 7 / 6 / 8 / 3 s; nothing at all outside a project set up for Spoor |
| `spoor hook report` | hook | the live-session reporter: one short event per prompt, tool call, subagent stop, wait for the user and session end for the project's Live page; prints nothing, exits 0 within 1.5 s, pauses itself after a failure |

Exit codes (human mode): 0 ok, 1 usage or config, 2 conflict or partial failure, 3 server unreachable or token rejected.
Agent-facing commands print one notice on stderr and exit 0 for server down / token rejected / not configured
(`--strict` restores the human codes). Hooks exit 0 always; `SPOOR_DISABLE=1` or `SPOOR_DRAFTING=1` makes them no-ops.

## Layout

```
src/
  bin.ts              entry: hard exit 0 after a hook's deadline, explicit exit
  cli.ts              argument parsing and dispatch; hook runner (deadline race, runHook)
  commands.ts         command table and help text
  runtime.ts          Io seam (stdout, stderr, env, cwd, stdin, clock, spawn, browser) and Deadline; strips terminal
                      control characters from everything printed
  ctx.ts              per-run context: config (config.ts), spoor.config.json (repo-config.ts), HTTP client, notices
  config.ts           the project root (never the home directory), the spoor.config.json marker, SPOOR_URL /
                      SPOOR_PROJECT / SPOOR_TOKEN resolution and token origin binding
  local-memory.ts     memory files from before Spoor: the pull half of sync, import-and-delete, session-start lines
  http.ts             fetch client with User-Agent and the 5-minute circuit breaker
  hook-guard.ts       runHook: SPOOR_DRAFTING / SPOOR_DISABLE guard, exceptions swallowed
  state.ts            .spoor/state.json (bases, drafted, pending, conflicts) under .spoor/state.lock
  mirror.ts           mirrored-file lists, push + result handling, import batches, queue replay, sweep, orphans
  backoff.ts          import limits and timeouts, which failures are retried, backoff with jitter and Retry-After, pacing
  import-queue.ts     .spoor/import-queue.json (progress of an import) and the single-flight .spoor/import.lock
  safety.ts           checks on server answers before they touch files (uuid spoor_id, paths inside the repo, ADR numbers)
  writeback.ts        spoor_id / adr: frontmatter edits that keep the file byte-identical otherwise
  settings-files.ts   pure merges of .mcp.json, settings.json, settings.local.json, .gitignore; dry-run diff
  git.ts              git calls with timeouts (anchors, changed files, tracked-file guard); paths relative to the repo root
  fsutil.ts           atomic writes, pid lock files, last-run.log, once-a-day notices
  cmd/                setup.ts (login, init), info.ts (whoami, status, context), mirror.ts (import, push),
                      draft.ts (adr draft), session.ts (the three hooks)
  testing/harness.ts  fake HTTP server, temp repos and an in-memory Io for the tests (not built)
scripts/
  build.mjs           esbuild bundle → dist/bin.js (--watch for dev)
  pack-smoke.mjs      packed-tarball check (test:pack)
```

Local files live in `<repo>/.spoor/` (gitignored by `spoor login`): `state.json`, `session/<id>.json|.nagged`,
`offline-until`, `draft.lock`, `notice-day`, `last-run.log`, `import-queue.json`, `import.lock`.

## Imports

`spoor adr import` and `spoor docs import` record their progress per file in `.spoor/import-queue.json` and hold
`.spoor/import.lock` while they run, so a stopped import resumes where it stopped: run the same command again. Files
already imported and unchanged (by the queue or by the push bases) are not sent again; `--all` sends every file. While an
import holds the lock, the hooks do not push (PostToolUse queues the file, SessionStart skips the replay and the sweep),
and PostToolUse, the SessionStart replay and the sweep leave the files of an unfinished import to the import for 7 days. A
file refused for its content (too large, a per-file 4xx) does not count as unfinished while it is unchanged.

ADR files go in batches of at most 10 files / 128 KiB, in two passes: pass 1 stores every file's content
(`Spoor-Import-Edges: defer`), pass 2 sends the files with links (relations, supersedes, renumbered files) once more,
when every target is on the server. A file whose text names the number of a repo ADR not imported yet keeps its links
for a later run, so they never resolve to a different ADR with that number. Both passes and every `docs import` push send `Spoor-Defer-Embedding: 1`, so the
server stores the items at once (keyword-searchable) and embeds them later. Older servers ignore both headers.

Timeouts, 5xx, 429 and `503 busy` are retried with exponential backoff and jitter (at least `Retry-After`, at most 60 s
per wait, 5 consecutive failures, 300 s in all per run); after a timeout (or a proxy's 502, 504 or 524) the CLI waits
15 s before sending again and halves the batch. Refused connections, DNS failures, 401 and other 4xx stop at once. A stopped import exits 3 with the
number of files remaining; a file the server refused, or links not applied, exits 2.

Losing `import-queue.json` is harmless for files that were not imported yet. Losing it while files wait for pass 2
makes them look imported, so their links are not sent: run the import with `--all` to repair that.

## Development

```
pnpm --filter spoor-memory test       # vitest: every command and hook against a fake HTTP server
pnpm --filter spoor-memory typecheck
pnpm --filter "spoor-memory..." build      # tsc --noEmit, then esbuild: one file, dist/bin.js, @spoor/shared bundled in
pnpm --filter spoor-memory test:pack  # pack as published; only dist/bin.js, README.md, LICENSE, package.json; run its bin --help
```

Packaging (ADR 0013): `scripts/build.mjs` bundles `src/bin.ts` with `@spoor/shared` compiled in from `packages/shared/src`;
the `dependencies` (`yaml`, `zod`, exact pins) stay external and are the only runtime imports besides `node:*`. `@spoor/shared`
is a devDependency (types and tests). `VERSION` comes from this `package.json`. `LICENSE` is a copy of the repo's (the smoke test
checks they are equal). `scripts/pack-smoke.mjs --install` installs the tarball with npm instead of linking the dependencies; the
release workflow runs it and publishes that tarball (docs/operations.md §10).

Tests never need the Postgres test database: each one starts a local fake server (`src/testing/harness.ts`) and a temp
repo (with `git init` where git matters). Drafting tests point `SPOOR_DRAFT_CMD` at a generated shell script.

The built CLI is also driven end to end against the real server by `packages/server/test/e2e/harness.e2e.test.ts`
(`pnpm build`, then `pnpm --filter @spoor/server test:e2e`; needs the server's test database).
