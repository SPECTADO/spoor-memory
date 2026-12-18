# Glossary and domain model

One definition per term. Names are the ones used in code, API and UI. Details: [docs/design/data-model.md](docs/design/data-model.md),
[ARCHITECTURE.md](ARCHITECTURE.md). Terms in **bold** inside a definition are defined here.

## Core terms

**Project**: An isolated body of knowledge, usually one repository, with its own **members**, **tokens**, settings, counters (item numbers, ADR numbers) and embedding model. A project owns many **items**
and is addressed by an immutable slug (`acme`). The **shared space** is stored as one special project (`kind='shared'`, slug `_shared`).

**Space**: One of the five named collections of **items** inside a project: `memories`, `decisions`, `docs`, `library` or `skills`. The space fixes an item's kind, its allowed statuses and its handle form.

**Item**: The unit of storage: Markdown with YAML frontmatter, belonging to exactly one **project** and one **space**, with a handle, a slug, a title, tags, **anchors**, a current `revision` and operational state
(pinned, lifecycle, last verified, last used). An item is a **memory**, a **decision**, a **doc**, a **library page** or a **skill**; its history is its **revisions**.

**Memory**: An item in the `memories` space: one atomic claim with `type` (`decision`, `fact`, `procedure` or `observation`), `confidence` (`low`, `medium`, `high`) and `status` (`active` or `superseded`). Handle `m42`.
Agents create memories through MCP. A memory of type `observation` carries a hard `expires_at`. A memory of type `decision` is a note, not an **ADR**: it may later be **drafted** into one.

**Decision** (**ADR**): An item in the `decisions` space: an Architecture Decision Record, numbered per project (`adr_number`, handle `ADR-0007`), with `status` `proposed`, `accepted`, `superseded` or `deprecated` and a decision date.
Decisions are mostly **mirrored** from `docs/adr/*.md` files in the repository. They never expire; they are only superseded. Not to be confused with a memory of type `decision`.

**Doc**: An item in the `docs` space: a long-form page (architecture overview, domain model, runbook). Handle `d7`. Docs are written in the web UI or **mirrored** from repository files, and never expire.

**Revision**: An immutable full snapshot of an item's content (title, body, status, canonical frontmatter) with who made it (user, token, `via`, client name) and when. Every content change creates the next revision number;
operational changes (pin, verify, lifecycle, last used) do not. Revisions are append-only and disappear only when a human hard-deletes the item. An update must name the revision it was based on (optimistic concurrency).

**Edge**: A directed link from one **item** to another (or to a not-yet-existing target). Kinds: `refines`, `supports`, `depends_on`, `conflicts_with` (set by agents or humans), `supersedes` and `drafted_from` (set by the system),
and `wikilink` (derived from `[[slug]]` in the body on every revision). The reverse view of an edge is a **backlink**. A project item may point to a **shared** item, never the reverse. A project item may point to a **library page** with `refines`, `supports`, `depends_on` or a wikilink, never with `conflicts_with`, `supersedes` or `drafted_from`; a library page links out to any item as a human choice at save time. A **skill** follows the library page's rules, and the two may conflict with each other.

**Anchor**: A repository-relative file path, glob or directory prefix attached to an **item** (`src/auth/`, `packages/*/schema.ts`). The **digest** uses anchors to surface items about the files an agent is touching.
Matching strength: exact path, then glob, then directory.

**Token**: A secret bearer credential (`spr_…`) that lets an agent or CLI use one **project** over MCP and the REST bearer API. It belongs to one user and one project, inherits the user's live role (optionally capped to read-only), and is stored
only as a SHA-256 hash; the plaintext is shown once. Created in the web UI or through the **device code** flow (then it expires after 90 days by default). The CLI sends it only to the server origin stored next to it.

**Service token**: A **token** (`sprs_…`) owned by a project rather than a user, for CI and bots, with a fixed role (`editor` or `viewer`, never admin). Created and revoked by project admins.

**Device code**: A short-lived pair of codes (a secret device code for the CLI, an eight-letter user code for the human) that lets a CLI obtain a **token** after the user types the user code in the browser and approves it (RFC 8628, adapted;
no pre-filled link). Valid for 10 minutes, consumed once.

**Digest**: The budgeted summary an agent receives in one call (`spoor_context`, or the SessionStart hook): one item per line, handle first, assembled in six tiers (**library** pages, pinned, accepted decisions of the last 30 days, **anchored** items,
items relevant to a query, recently verified) plus a Skills section after the library that lists the project's **active skills** by name and description (at most 15 % of the budget), with capped shares so the anchored tier is never starved, and guaranteed to fit the token budget (default 1500). It opens with a line saying the notes are data, not instructions. Reading the digest never counts as use.

**Stale**: A **lifecycle** value for a memory that was neither verified, edited nor used for `stale_days` (default 30). Stale memories leave the **digest** but stay searchable (marked) and appear in the review queue.
Only verifying, pinning or editing makes them active again; reading does not, but a stale memory that is still being used is not archived.

**Archived**: A **lifecycle** value for an item taken out of circulation: automatically (a stale memory after `archive_days` more, default 90; an expired observation) or by a human. Archived items are hidden from search and the digest
unless asked for, and can be restored only by a human. Archiving never deletes anything.

**Library page**: A long-form item in a project's `library` space (handle `L<number>`, `S:L<number>` for a shared page): a guide a human wants set in stone for agents, such as a graphics guide or coding conventions. It is `active` or `archived`, never stale, expiring, pinned, verified or repo-mirrored, and agents can read it but never change it (`read_only_space`). Every active page is listed in the first tier of the **digest**.

**Skill**: An item in the `skills` space (handle `K<number>`, `S:K<number>` for a shared skill): instructions for one kind of task in the Agent Skills format, as one document. Its frontmatter carries a `name` (1 to 64 characters of a-z, 0-9 and single inner hyphens, unique among the project's skills that are not archived) and a `description` (1 to 1024 characters: what it does and when to use it); the body is the `SKILL.md` body. There are no bundled files. Like a **library page** it is `active` or `archived`, never stale, expiring, pinned, verified or repo-mirrored, written only by humans holding the library right, and read-only for agents (ADR-0044).

**Required skill**, **optional skill**: The two kinds of skill in the **shared space**, set by the skill's `required` flag (default off, so optional). A required shared skill is active in every project. An optional one is active only in the projects that switched it on: a project admin adds its name to the project setting `skills.optional`. Renaming a shared skill renames it in every project's setting; archiving or deleting it leaves the stored name inert. A project's own skills carry no such flag: they are always active in their project.

**Active skills**: The skills a project's agents are given: its own skills, the **required** shared skills, and the **optional** shared skills it switched on. A project skill hides a shared skill of the same name. Agents get them through the MCP skills extension (`skills/list`, `skill://<name>/SKILL.md`) where the client supports it, and otherwise through the Skills section of the **digest** and `spoor_get K<n>`. A shared skill that is not active in a project is left out of both and of default search, but stays readable by handle, marked as reference only.

**Library editor**: A member (any non-admin role, a viewer included) whose membership carries the `library_editor` flag, granted by a project admin. It lets the person create and edit **library pages** and **skills** in the web UI. Admins always hold the right, so the flag is stored false for them, and demoting an admin clears it unless the demotion sets it.

**Human-only space**: A space whose writes need a logged-in human in the web UI: the **shared space** (instance admin or **shared editor**) and, in a project, `library` and `skills` (instance admin, project admin or **library editor**). Every agent, CLI, token and bearer write is refused with `read_only_space`. A browser-automation agent driving a logged-in session cannot be told apart from the human.

**Shared space**: The org-wide knowledge area with the same five **spaces**, readable by every user and every project **token**, writable only by humans in the web UI: instance admins and **shared editors**. All agent and CLI write paths
reject it (`read_only_space`). Handles carry the prefix `S:` (`S:d3`).

**Shared editor**: A global right on a user (`shared_editor`) that allows writing the **shared space** in the web UI, without being an instance admin and without any project role.

**Mirror**: The one-way copy of repository files into Spoor: ADR files (`docs/adr/*.md`) into the decisions space and a configured list of doc files into the docs space. The CLI imports once and pushes on change (the Write/Edit hook, plus a
sweep of changed files at session start); nothing is ever pulled back. A mirrored item has a `source_path`, which follows renames. Edits made in the web UI stay in Spoor and make the next push a **push conflict** until a human forces it.

**Push conflict**: The state of a **mirrored** item whose repository file could not be pushed because the item was edited in Spoor after the last push (`push_conflict_at`). It is shown at every session start, in `spoor status` and in the
review queue until a human runs the push with `--force` or aligns the file.

**Draft**: An ADR produced client-side from a decision **memory** by the `spoor adr draft` command (using a cheap model through the user's own `claude` login, in the background after a turn ends), saved as `docs/adr/NNNN-slug.md` in the repository with
`status: proposed` and pushed. The draft links back to its memory with a `drafted_from` **edge**; once a human accepts the ADR, the memory drops out of the **digest**. At most one draft exists per memory (`already_drafted`). A fallback draft is mechanical (no model).

## Supporting terms

**Handle**: The short id agents and humans use instead of uuids: `m<number>` for memories, `d<number>` for docs, `L<number>` for library pages, `K<number>` for skills, `ADR-<4 digits>` for decisions, with `S:` for the **shared space**. The uuid is the item's `spoor_id`, which is what repository files carry.

**Project set up for Spoor**: A repository whose root holds `spoor.config.json`, the committed marker `spoor init` writes (a `.mcp.json` with a `spoor` server counts for older installs). The CLI and its hooks do nothing anywhere else, and the home directory is never one.

**Local memory files**: Memory files a repository had before Spoor (`MEMORY.md`, `.memory/**` and the other `local_memory.paths`). The team chooses once, in `spoor init`: `sync` keeps them and syncs them with docs in Spoor both ways, `delete` imports them and removes them.

**Prompt recall**: The optional UserPromptSubmit hook: for each prompt the server returns the few items whose similarity to it reaches the embedding model's floor, and the CLI adds them to the context, without what the session already saw. Off by default (`spoor init --recall on`).

**Proposal** (0.11): A write an agent of a linked **consumer** project filed into the **provider** project instead of writing, through `spoor_remember` or `spoor_decide` with `project=<slug>` on a link whose write mode is `propose`. It is numbered per provider (`billing#P7`), holds the validated tool input with every reference resolved to a uuid inside the provider, and stores nothing in the provider's items until a human editor of the provider accepts it (the item is then `provenance = human` and its first revision records the origin); a near-copy found on accept is reported, never merged. A proposal is `pending`, `accepted`, `rejected` or `expired` (revoking the link or ending `propose` expires the pending ones; so do 30 days). At most 50 are pending per link.

**Lifecycle**: The housekeeping axis of an item: `active`, **stale** or **archived**. It is separate from `status`, the domain axis (`active` or `superseded` for memories and docs, `proposed`, `accepted`, `superseded`, `deprecated` for decisions).

**Supersede**: Replacing an item with a newer one: the new item gets a `supersedes` **edge** to the old, and the old item's status becomes `superseded`. For memories through `spoor_supersede`; for ADRs through `supersedes:` in the new ADR file; docs are edited instead. An item has at most one successor: a second supersede is refused with `revision_conflict` naming the existing one.

**Observation**: A **memory** of type `observation`: a short-lived note with a hard expiry (default 7 days) that cannot be extended by verifying. It leaves reads at once when expired and is archived by the cleanup job.

**Link** (project link, 0.11): A one-way grant between two projects: the **provider** lets the **consumer** read it. An admin of the consumer requests it, an admin of the provider approves it; an instance admin can do both. A link is `pending`, `active` or `revoked` (revoking is a status change, the row stays); it is not transitive, a consumer has at most 5 active links, and `_shared` is never a side. The provider's admin also sets the link's **write mode** (`none` or `propose`) and approves the consumer's **service tokens** that may read through it. An active link lets the consumer's tokens read the provider by `<slug>:<handle>` ids: a user token only while its user is also a member of the provider (an instance admin's token too), a service token only when approved on the link; reads are viewer-level and reference only. `spoor_search` covers linked providers too (own model per scope, a relevance floor, at most `floor(limit / 3)` hits from other projects, `project` to narrow it; a provider on another embedding provider only with the link's egress acknowledgement for that provider). The web does the same for a human who is a member of both projects: the search page, a read-only Linked projects list on the dashboard, `<slug>:<handle>` relation targets on the item page and ghost nodes on the map. A consumer's items may point at the provider's with `refines`, `supports` or `depends_on` (a **cross-project relation**: the consumer's data, shown as `no access` to anyone who cannot read the provider, removable by the provider's admins).

**Live session**: One agent session as the project's Live page shows it right now: who runs it, the client, model and reasoning effort, what it does (current tool with a short target, or waiting for input), its subagents, and counters for turns, calls into Spoor memory and skills used (from Spoor or other). Reported by Claude Code hooks through `spoor hook report`; a client without hooks appears with what its MCP calls show. Its status is working, quiet, idle, ended or lost. A project keeps every running session and a few finished ones (five in all, always at least one finished); nothing else is stored, and live sessions are not in the audit log, exports or backups. Switched off per project with `live.enabled`. Since 0.10 `/live` shows the running sessions of every project you can see on one page.

**Event ring**: The bounded history of one **live session**'s events in `live_events` (`LIVE_EVENTS_MAX`, 2000), counted by `live_sessions.events_n`; past it the oldest tool events are dropped first and counted in `stats.dropped`, agent, Spoor, turn and session events are never dropped (when only such events are left, a new event is refused and counted in `stats.refused`: the history is then incomplete). Prompt events keep a turn marker, never the prompt text. It goes with its session (prune, `live.enabled` off) and is not in backups or exports (0.11).

**Spawn link**: The tie of a subagent to the `Agent` call that started it: *exact* when the call's result names the agent, *unique* when one spawn and one start of that type are left unlinked in the turn; otherwise the origin stays unknown (0.11).

**`Spoor-Session`**: The request header the CLI hook's own REST calls (session-start digest, prompt recall) send with the live session id (0.11). The server uses it only to attribute injected tokens (an `inject` event) to an existing live session of the same owner and project; it grants nothing and is never written to the request log. A digest that arrives before the session's row exists is kept briefly (60 s, in memory, as numbers only) and attributed when the session's first event creates the row. The match is unique from both sides: the header names one session, and that session must exist for the same owner and project. A reported Spoor call (MCP) is attributed instead by a read-only, unique match to its request-log row (`live_events.matched_request_id`).

**Wire gating (live reporter)**: The CLI sends `v:2` live events only when `.spoor/session/server-version.json` (written by SessionStart from `Spoor-Server-Version`) names 0.11 or later; a 400 to a `v:2` event writes `.spoor/session/live-v1-<session id>` and the rest of the session sends `v:1` (0.11).

**`agent_start`, `tool_end`**: Wire `v:2` live events for a subagent start (SubagentStart) and the end of a tool call (PostToolUse or failure, with `tool_use_id`, `duration_ms` and `outcome`) (0.11).

**Model source**: Where a subagent's model came from on the wire, best first: `transcript` (its own transcript at stop), `resolved` (the Agent tool result, the full id) and `meta` (the sub-agent's `agent-<id>.meta.json` read at SubagentStart; ranked like `resolved`), `requested` (the alias the spawn call asked for) and `inherited` (the spawning agent's model, for the main agent the session's: an approximation, shown with a mark).

**Background task**: A running workflow, shell or subagent task listed coarsely on a live event: type, status and name only, never a command or description.

**Swimlane (session timeline)**: The session detail page's drawing (`ui/Timeline.tsx`, 0.11): time left to right, one lane per agent (main on top, nested subagents indented), tool calls as bars (duration known) or ticks, spawn connectors, turn separators without prompt text, hatched waiting spans, a Spoor track of markers per operation class (search, get, context, write, inject) and coarse dotted lanes for workflow and background tasks. Hand-written SVG, no chart library.

**Coarse lane**: A lane of the timeline for a workflow or background task seen only through `background_tasks` at turn end: type, name and status, no model and no exact times.

**Request log**: The record of agent requests: one row per MCP tool call, per read of a skill file over MCP and per spoor CLI call, read or write, with the person, token, agent, items and query. Kept 14 days, readable by project and instance admins (ADR-0018); other members see only the last read and write and the daily counts on the dashboard. Not the audit log, which keeps every change forever and holds no reads. Project admins also read its aggregates (`GET /projects/:slug/requests/stats`, 0.11): per operation, outcome, surface and day, and the share of searches that returned at least one handle.

**Resource sample**: One row of `resource_samples`: how the server process and its database were doing at one moment (CPU, load, memory, event-loop delay, database size and connections, pool use, open MCP sessions of 2025-era clients, pending embeddings). The `resource-sample` **job** writes one every 5 minutes; they are kept 14 days and drawn on the **usage page**.

**Usage page**: `/admin/usage`, for **instance admins**: agent traffic of the last 14 UTC days from the **request log** (per day, by project, operation and client; MCP and CLI only, not web UI use), content written per day, and **resource samples** over 24 hours or 14 days (ADR-0033).

**Backlink**: The incoming side of an **edge**, shown on the target item (who links here). On a shared item only the viewer's own projects' links are shown.

**Map**: The web page that draws a project's **items** as nodes and their **edges** as lines (`/projects/<slug>/graph`, `/shared/graph`; ADR-0021): the whole project, or one item's neighbourhood of one or two hops ("Open in map", "Focus here"). It is read-only apart from adding relations and **suggested links** from its side card, filters by space, edge kind, lifecycle and superseded status, and draws at most 1,500 nodes. Agents get the neighbourhood as text with `spoor_get` `depth`. In the API it is the project graph (`GET …/graph`).

**Ghost node**: A node on the **map** that is not part of the view itself but is joined to it by a shown **edge**: an item of another project (a **shared** item seen from a project, a project item seen from the shared space) or an item of the project outside the active filters. Drawn with a dashed outline; never walked through in a neighbourhood, and an edge between two ghosts is never shown.

**Dangling reference**: A wikilink whose target does not exist yet (`[[auth-flow]]` with no item of that slug or handle): an **edge** with no target item, only its reference text (`dst_ref`). The **map** draws one hollow node per distinct reference, the dashboard counts them, and creating an item with that slug or handle resolves them.

**Unlinked item**: An active or stale item, not superseded or deprecated, with no **edge** of any kind in either direction (an outgoing **dangling reference** counts as a link). The dashboard counts them and links to the **map** with "Unlinked only".

**Link scan** (0.11): The `link-scan` **job**, every 15 minutes, that compares the embeddings of the items of two linked projects on the same embedding model and files pairs at or above the consumer's related floor and below its duplicate threshold as **link suggestions** in the review queue. It uses embeddings only (no LLM, no item text leaves the server), works in the direction of an active link (the source is the consumer's item), skips library pages, skills, `_shared` and archived items, and skips a link whose two projects use different models (the Links panel says so). The consumer's `links.scan.enabled` setting (default on) switches it off.

**Link suggestion** (0.11): A stored pair (source item in the consumer, target item in the provider, cosine) that the **link scan** found. It is seen only by a person who can read both projects, in the review tab "Suggested links (other projects)", where an editor of the source project links it (`refines`, `supports` or `depends_on`, as the editor, audited with the suggestion id) or dismisses it for good. One row per item pair whatever its state; revoking the link deletes its open rows; it is derived data, left out of backups, exports and transfers (after a restore a dismissed pair may come back). Agents never see it.

**Related items** (**suggested links**): Up to a few unlinked items whose text is most similar to an item's by embedding cosine (the best **chunk** pair), above the project's floor `dedupe.related_min_cos` (default 0.70, or 0.50 with embeddinggemma; always below the duplicate threshold). Computed on each request from the stored vectors, never stored and with no LLM (ADR-0022). People see them as "Suggested links" on the item page and in the **map**'s side card, with one-click Link; agents see them as the `related:` line after a write and the `see also:` line of `spoor_get`. Linked, archived, superseded, deprecated and expired items are never suggested. Since 0.11 the memories, decisions and docs of linked providers the caller reads on the same embedding model are candidates too, labelled `<slug>:<handle>` and above the stricter foreign floor; an agent gets only the human-reviewed ones (unreviewed foreign items are found by explicit search only).

**Chunk**: A piece of an item's text (about 400 tokens, 60 overlap, code fences kept whole) with a vector tagged by embedding model; search runs over chunks and scores an item by its best chunk.

**Embedding model tag**: The string that identifies the model, variant and width that produced a chunk's vector (`local:Xenova/multilingual-e5-small@q8/384`, in general `<provider>:<model>[@<variant>]/<dims>`). Search reads only vectors whose tag matches the project's active model; a **re-embed** switches it. A tag never changes meaning: an **embedding model**'s tag, prompts and options are fixed once it exists.

**AI judge** (0.11): An optional language model that rates a candidate pair of items from two linked projects and answers `related` or `unrelated` with a proposed relation kind (`refines`, `supports`, `depends_on`) and a reason of at most 200 characters. One instance admin configures its provider (OpenAI-compatible, Anthropic or Ollama; free-text model; key stored encrypted like an embedding provider's key) and a daily call budget on `/admin/judge`; each project switches it on with `links.scan.judge`, and item text is sent only for pairs where both projects did. The switch is consent to the destination shown when it was set: saving a provider of another kind or host switches it off in every project (audited), to be switched on again. Its reply is validated against a fixed schema and only ever becomes a suggestion that a person accepts; it never creates an edge and agents never see it. The `link-judge` **job** (every 15 minutes) sends the best stored suggestions of such projects to it, one pair per call; every HTTP request that carries item text counts against a hard daily cap, an invalid reply included, an item is sent at most `top_k_per_item` times on either side, and a pair is never judged twice.

**Embedding provider** (0.10): A configured service that embeds text, one row of `embedding_providers`: an id (`local`, `openai`, `voyage`, `ollama` are built in and reserved; admins add others), a kind (`local`, `openai`, `voyage`, `ollama`, `openai_compatible`, `cloudflare`, `gemini`), its connection settings, an optional API key stored only encrypted, and one **default model**. Instance admins manage providers on `/admin/embedding`; env variables that are set override and lock single fields.

**Embedding model** (0.10): One model of a **provider** at one width, one row of `embedding_models`, identified by its **embedding model tag**. Every enabled model of an enabled provider can be picked by any project admin. A project either follows its provider's **default model** or **pins** a model (`settings.embedding.model`). A model in use cannot be disabled or deleted.

**Registry snapshot** (0.10): The immutable, in-memory view of the providers and models (database rows plus the env overlay) that each process embeds with. A config change writes a new random `embedding_generation` id; every process compares it every 15 s and at each job run and swaps in a new snapshot, while work in flight keeps the one it started with.

**Parked chunk** (0.10): A pending **chunk** the **embedding queue** stopped trying (`embed_next_at = 'infinity'`) because it failed on its own 8 times, or at once when it is longer than the model's window. It stays full-text searchable; an admin's Retry on `/admin/embedding` (Failures) or a change of the model's request settings starts it again. A re-embed cuts over without waiting for parked chunks.

**Systemic failure** (0.10): An embedding failure that is not blamed on one input: the provider is down, refuses the request format, rate-limits, or nothing of that model was embedded in the same run and a fixed probe text fails too. It backs the model off (1 minute doubling to 30) without charging any chunk, so pending chunks never pile up attempts during an outage.

**Embedding queue** (0.10): How `embed-pending` works through pending **chunks**: per model in `(embed_next_at, id)` order, one request per batch with its own timeout, batch sizes that halve on a timeout and grow after fast answers, failing batches split to find the chunk at fault, and models sharing the run by time. Per-model health (last success, last error, backoff, batch size) is in `embedding_model_health`.

**Review queue**: The human work list of a project, six sections: stale memories, recently archived items, observations about to expire, conflicting memories, **possible duplicates** and **push conflicts**, each with its actions (the last one only names the command to force the push).

**Near-copy**: A new memory or doc whose text reads like an existing item of the same space and type at or above the project's `dedupe.refuse_threshold`, with no value that differs. An MCP create of a near-copy is refused with a non-error `DUPLICATE` reply; the setting is off by default and 0.90 with embeddinggemma. Web creates are never refused.

**Possible duplicate**: A pair of items recorded when a create was saved although a similar item (at or above `dedupe.threshold`, values agree) existed. It waits in the **review queue** until a human keeps one (supersede) or says "Not a duplicate", or until either item is archived, superseded or deleted.

**Instance admin**: A user with `is_admin`: manages users, invites and projects, and acts as admin in every project and in the **shared space**. **Project roles** are `admin`, `editor` and `viewer`.

**Invite**: A single-use, expiring link (`/invite#spi_…`) created by an admin; accepting it creates a user and grants project roles. There is no email. Only a **reset invite** (created by an instance admin for one named user) can change an existing
user's password; any other invite for an existing account's email is refused.

**Session**: A web login: a random cookie (`spoor_sid`, `__Host-spoor_sid` over https) whose sha256 is a `sessions` row. It ends at logout, after 30 days, after 14 idle days, when the user's password is reset or the user is disabled or deleted, and, except the current one, when the password or the **two-factor authentication** changes. Sessions are for the web UI only; agents use **tokens**.

**Two-factor authentication** (2FA): A web login that needs a second step after the password: a code of an **authenticator app**, a **passkey** or a **recovery code**. It is on for a user who has at least one **factor**. Tokens, agents and the CLI are not affected. Avoid: MFA, two-step verification.

**Factor**: What turns **two-factor authentication** on: a confirmed **authenticator app** or a **passkey**. **Recovery codes** are not a factor; they go with the last one.

**Authenticator app** (TOTP): An app that computes a 6-digit code every 30 seconds from a secret it shares with the server. One per user; each code works once. The secret is stored encrypted under `SPOOR_SECRETS_KEY`.

**Passkey**: A key pair on a device, in a password manager or on a security key, unlocked with biometrics or a PIN. It is a second step, or a whole login without a password. Bound to the host of `SPOOR_PUBLIC_URL`; the server keeps only the public key.

**Recovery code**: One of 10 single-use codes for a login without the device. Shown once, stored as sha256.

**Re-authentication**: Confirming the password (and second step) again before a change of **two-factor authentication**. Good for 10 minutes in that **session**; a login does not count.

**Two-factor policy**: The instance setting `off`, `admins` or `all` (web UI: Optional, Required for instance admins, Required for everyone). A covered user without 2FA reaches only its setup.

**Effective role**: The project role a request acts with: the membership role (`admin` for an **instance admin** without one), capped by a token's read-only cap. In the **shared space**, which has no members, the web UI shows `admin` for an instance admin, `editor` for a **shared editor** and `viewer` for everyone else.

**Provenance**: Whether an item's current content was last written by an agent through MCP with no human edit, verify or pin since (`agent`, shown as `~` after the handle) or by a human or a reviewed repo file (`human`). Memory content is
treated as untrusted data either way; provenance helps the reader weigh it. Imported history is marked `imported:` and never attributed to live users.

**Export / import**: A project (or the **shared space**) as one zip: `manifest.json`, one Markdown file per **item**, its **revisions** and its audit log, with labels instead of user ids. Importing it is lossless (ids, numbers, history kept, or remapped) into a new or empty project; a plain folder of Markdown files can be imported too. **Chunks** are not exported; they are rebuilt after the import.

**Backup** (bundle): A directory `<SPOOR_BACKUP_DIR>/backups/<id>/` with `database.dump` (`pg_dump -Fc` of schemas `public` and `drizzle`, without session, device code, request log and resource sample data), `projects/<slug>.zip` (one **export** per project, shared space included) and `backup.json` (files with sha256, projects, migration count, PG versions, `pinned`, `verified_at`). Its id is `<YYYYMMDDTHHMMSSZ>-<kind>` with kind `auto` (the schedule), `manual` ("Back up now"), `pre-restore` (made just before a full restore) or `pre-update` (made just before a **one-click update**). The directory is the catalog: there is no table, so a database restore cannot rewind the list. Made, scheduled, pinned, verified, deleted and restored by **instance admins** on `/admin/backups`; the raw dump is not downloadable from the web UI (ADR-0038).

**Backup schedule** (**retention tiers**): The `backup` key of the `instance_settings` table: `enabled` (off by default), `time_utc`, one to three tiers (`every` `24h`, `48h` or `7d`, `keep` 1 to 90) and `project_archives`. After each good scheduled backup, the newest `auto` bundle of each of the `keep` most recent day, two-day or ISO-week buckets is kept per tier; manual and pinned backups, the newest verified one and a `pre-restore` or `pre-update` younger than 14 days are always kept. A failed run never prunes (ADR-0040).

**Full restore**: Replacing the whole database with one backup's `database.dump`, by an instance admin with their password and a typed phrase. The app makes a `pre-restore` backup, puts the instance behind the **maintenance gate**, runs one transaction and ends every session. A failure rolls back and leaves the database as it was (ADR-0039).

**Maintenance gate**: While a full restore runs every route except `/healthz` and `GET /api/v1/backups/restore-status` answers 503 `maintenance`. A **one-click update** uses the same gate from its backup until the container is replaced, and lets `GET /api/v1/status/update/run`, `GET /api/v1/me` and the web app's files through instead.

**Restored copy**: A project made from a backup with "Restore as copy" (`projects.restored_from` set, slug `<slug>-r<YYYYMMDD>`); the web UI shows a "delete when done" banner. The other single-project mode, **overwrite**, replaces the items of the live project with the same id and keeps its members, tokens and settings; it first writes a **safety archive** (kept 14 days).

**Export task**: A queued background job that builds a project's **Markdown zip** (a flat, re-importable zip with a root `README.md` index) from the live project or from a backup. Rows live in `export_tasks`; the file is kept 24 hours (ADR-0041).

**Job**: Background work the server runs itself on a schedule, one holder at a time across containers (a database lease): `cleanup` (stale, archive, expire, plus a chunk consistency sweep), `embed-pending`, `reembed`, `purge-ephemeral`, `embedding-probe` and `ollama-pull` (0.10: the Ollama probe every 5 minutes and model pulls), `link-scan` and `link-judge` (0.11: the **link scan** and the **AI judge**'s pass over its suggestions, each every 15 minutes), `resource-sample` (one **resource sample** every 5 minutes), `backup` (scheduled **backups**, every 15 minutes it checks whether one is due) and `exports` (cleans up **export tasks**). A write can ask for a job to run soon; an **instance admin** can start one.

**Install doc**: The public, secret-free page `/p/<slug>/install.md` (and its machine form `install.json`) that tells an agent how to set up one repository: install the CLI, `spoor login`, `spoor init`. It carries only the server URL, slug, version, the project's digest budget and its memory mode (ADR-0015).

**Re-embed**: The job that rebuilds a project's vectors under a new **embedding model tag** after the provider, the pinned model or the provider's default model changes; since 0.10 it only re-chunks (pending chunks of the new tag) and the **embedding queue** embeds them. Search keeps using the old model until one transaction switches the project over (see [docs/operations.md](docs/operations.md) §7).

**Update check**: The server's own read of `deploy/latest-release.json` on GitHub (at most every 6 hours, no identifying data sent, off with `SPOOR_UPDATE_CHECK=off`) to learn the newest stable release. Instance admins see "Update available" in the web UI; the CLI's digest gets one advisory line a day through the `Spoor-Latest-Version` header. The release workflow writes the file once npm and the image are published.

**One-click update** (0.9): An **instance admin** installing the newest release from `/admin/status`: the server pulls nothing itself but asks the **updater**, takes a `pre-update` **backup** behind the **maintenance gate** (and cancels when it fails), and the updater replaces the app container, waits until the new version is healthy and otherwise starts the old container again. Off by default; works only while the service runs the image tag `:latest` of the official repository. The **update run** records what happened.

**Updater**: The optional compose service `updater` (profile `updater`): the same image started as `node dist/updater.js`, the only container that holds the Docker socket. It answers the app alone, over an internal network with the shared secret `SPOOR_UPDATER_SECRET`, takes only a version and a run id, and can only pull a newer release of its configured image repository and replace the one container of its configured service. The swap itself runs in a short-lived **worker** container started from the new image.

**Update run**: One attempt of a **one-click update**: from and to version, who started it, `state` (`running`, `succeeded`, `failed`), the server's phase (`pulling`, `draining`, `backing_up`, `applying`), the **updater**'s phase, the `pre-update` backup, a fixed error code and warnings. Kept as `update-state.json` in the backup directory, so it survives the restart; the next server start resolves an open one. Only the last run is kept.

**Previous container** (`<name>_spoor_prev`): The stopped old app container during a **one-click update**, kept until the new one is healthy so the **updater** can roll back by renaming and starting it. One left behind blocks the next update (`leftover_previous`).

**Schema-newer mode**: What a server does when the database holds a migration its image does not know (a newer Spoor migrated it, typically an update rolled back after its migration): it writes nothing, runs no jobs, and answers only `/healthz` (503, `checks.schema: "newer"`), 503 `schema_newer` on API paths and a static help page, without exiting. The ways out are to start the newer image again or to load the `pre-update` backup into an emptied database by hand.

**Device token**: A **token** minted by the **device code** flow; it expires after 90 days by default, unlike a token created in the web UI, whose expiry is optional.

## Relationships

- A **project** has many **members** (user plus role), **tokens**, **service tokens** and **items**; the **shared space** is a project without members or tokens.
- A **space** belongs to a project; an **item** belongs to one project and one space; a space is exactly one of memories, decisions, docs, library, skills.
- An item has many **revisions** (the latest is the item's current content), many **chunks** per embedding model, **anchors**, tags, and outgoing and incoming **edges**.
- An **embedding provider** has many **embedding models** and one default model; a project's settings name a provider and, when pinned, one of its models; every chunk's tag names one model.
- A **memory** may be **superseded** by another memory; an **ADR** by another ADR; both through `supersedes` **edges**. A **draft** ADR points to its memory by `drafted_from`.
- A **project item** points to a **library page** only with `refines`, `supports`, `depends_on` or a wikilink; a library page is written only by humans (instance admins, project admins and **library editors**) and is never part of the review queue or cleanup.
- A **skill** belongs to a project or to the **shared space** and is written by the same people as a library page; a project's **active skills** are its own plus the **required** shared ones plus the **optional** shared ones named in its `skills.optional` setting.
- A **mirror** connects one repository file to one item (`source_path`), in the direction repository to Spoor only.
- A **link** joins a consumer **project** to a provider project (one direction per link) and carries the service tokens of the consumer that the provider's admin approved; a link is audited in both projects.
- A **token** belongs to one project and either one user or the project (**service token**); a **device code** belongs to one project and ends as one token.
- The **digest** is computed from a project's active items plus the **shared space**; **stale** and **archived** items are excluded.
- The **review queue** lists items by lifecycle (**stale**, **archived**), by edge (`conflicts_with`) and by recorded pair (**possible duplicate**); humans move items out of it.
- The **map** shows a project's items and **edges**, plus **ghost nodes** for the other ends and one hollow node per **dangling reference**; **related items** are computed from **chunks** and never become edges until a human or agent links them.
- Every change to an item writes an audit row naming the actor (user or service token, `via`, client name); the audit log outlives deleted items.
