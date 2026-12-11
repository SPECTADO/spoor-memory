# Project links (0.11)

Status: links, permissions, settings UI, read access (`spoor_get`), search, the digest, cross-project relations, link suggestions (section 10),
proposals and the web and CLI surfaces (section 9) built. The agreed contract is the 0.11 amendment in [BRIEF.md](../../BRIEF.md); the
adversarial review fixes it honours are noted below.

## 1. What a link is

A **link** is a one-way grant: the **provider** project B lets the **consumer** project A read B. Mutual reading
is two links. An admin of A requests it, an admin of B approves it; an instance admin can do both. A link is not
transitive (A reads B and B reads C gives A nothing in C), a consumer has at most 5 active links
(`MAX_ACTIVE_LINKS`), and `_shared` is never a side. Revoking is a status change.

An active link grants read access to `spoor_get` by handle (section 5a), to `spoor_search` (section 5b) and to the digest (section 5c), and lets the consumer's items point at the provider's (section 6). With write mode `propose` it lets the consumer's agents file proposals into the provider, which a human of the provider accepts (section 8).

## 2. Rules and rights

| action | who | matrix action |
|---|---|---|
| request a link; withdraw a pending request; revoke as the consumer | admin of the consumer, instance admin | `link.request` |
| approve or reject; set `write_mode`; approve or remove consumer service tokens; revoke as the provider | admin of the provider, instance admin | `link.approve` |

Both are web-only (cookie) actions; a token never holds them, and `_shared` has no `link.*` right even for an
instance admin. The settings tab is reachable by project admins only.

- **States.** `pending` (requested) to `active` (approved) to `revoked`; a pending request can also go straight to
  `revoked` (rejected by the provider, withdrawn by the consumer). `revoked` is final. A re-request is a new row;
  the unique index covers non-revoked rows only, so there is at most one open row per pair.
- **Cap.** At most 5 `active` links per consumer. It is checked when requesting (fast refusal) and again when
  approving, under a `FOR UPDATE` lock of the consumer's project row, so two approvals cannot both take the last
  slot. That is the only project lock the transaction takes.
- **Service tokens.** Reading through a link will need a user token of the consumer whose user is also a member of
  the provider (checked on every request), or a service token of the consumer that the provider's admin approved
  for this link (`project_link_tokens`). The approval is per link and inert unless the link is active; it cascades
  away with the token or the link. The provider's admin sees the consumer's live service tokens (name, prefix,
  role) on an active link to pick from. A trigger refuses a token that is not a service token of the consumer.
- **Write mode.** `none` or `propose`, set by the provider's admin; `propose` lets the consumer's editor tokens file proposals (section 8).
- **Embedding egress.** `embedding_egress_ack` records that the consumer's admin accepted that A's queries go to B's
  embedding provider when it differs (review defect 2). The settings form shows B's provider when the requester may
  see B and requires the box in that case. Search (section 5b) leaves a linked project with a different provider
  out of default search unless this is true **and** `embedding_egress_provider` (migration 0020: the provider part of
  B's model tag when the box was ticked) is still the provider of B's model: an acknowledgement for vendor X does not
  cover B moving to vendor Y, and a link acknowledged before 0020 (no provider recorded) counts for nothing until a
  new request.

## 3. No existence oracle (review defect 10)

`loadProjectAccess` answers 404 to a non-member, so a request by slug must not reveal whether a project exists,
has a pending request or is already linked. The smallest sound rule, all of it in `LinkService`:

1. A requester who **can see** the provider (a member, or an instance admin) gets the real answer: 201 with the
   link, 409 `already_exists`, 404 for an unknown slug (instance admins only).
2. A requester who **cannot see** it gets 202 `{link: null}` every time: unknown slug, existing project, pending or
   active link alike. An existing project gets its row (or nothing, when one is already open); an unknown slug gets
   nothing. The consumer's audit trail gets one `link.request` row for every accepted submission in both cases, so it
   does not differ either.
3. The consumer's own list shows a `pending` or `revoked` row only for a provider the viewer is a member of (or
   always for an instance admin). An `active` row is always listed: the provider's admin has consented to it. So
   neither the answer, the list nor the audit trail separates "unknown" from "known".
4. The only input checked before any lookup depends on the requester's own state or static rules: the slug shape and
   reserved names (400), the own slug (400), and the cap (409 `link_limit`).

The provider's admin sees the consumer's slug, name and the requester's name on an incoming request: the request is
the consumer's deliberate disclosure. Emails are never shown across the link.

## 4. Reserved slugs (review defect 11)

`shared`, `s` and `adr` are reserved in `RESERVED_PROJECT_SLUGS` (with `HANDLE_PREFIX_SLUGS` naming the three) so
that `s:`, `shared:` and `adr` can never be read as a project prefix of a foreign handle (`billing:m42`).
Migration 0017 first checks for clashes and **fails with a message naming the slugs** when a regular project already
holds one (renaming a slug is a manual step: slugs are immutable in the API and appear in token URLs and repo
configs), then replaces `projects_slug_check` so the database refuses them too. The handle grammar itself is a later
slice.

## 5. Audit

Every link action writes one `audit_log` row in the consumer and one in the provider, with the same summary, except that the acting admin is named by email only in their own project; the other project reads "an admin of <slug>" (no email crosses a link), and`data: {link_id, consumer, provider, ...}`: `link.request`, `link.approve`, `link.reject`, `link.revoke` (`data.was`,
`data.side`), `link.write_mode`, `link.token_approve`, `link.token_remove`. Audit rows never hold secrets.

## 5a. Read access (slice A2)

- **The linked list.** `authenticateBearer` computes, on every request and uncached (ADR-0012), the providers the token
  may read and puts them in `AuthContext.linked` and `authInfo.extra.linked` as `{projectId, slug, writeMode}[]`. A user
  token gets the active links whose provider its user is currently a member of, an instance admin included (owner
  rule: an admin's token reads a provider only while the admin is a member of it; the admin bypass of section 9 is for
  the cookie side only); a service token gets the active links where the provider's admin approved that token. The provider
  must be a regular project (there is no per-project disable switch). A removed membership, a revoked link or a
  withdrawn approval stops working on the next call. Reads are viewer-level.
- **Handles.** `<slug>:<handle>` (`billing:m42`, `billing:ADR-0007`, `billing:L3`) is parsed by `parseLinkedHandle`
  (shared/handles.ts). `ResolveScope.linkedIds` maps slug to project id. Read mode resolves a prefix only for a slug in
  that list; any other prefix gives the same `not_found` as a missing item (no existence oracle). Write mode refuses any
  such prefix with 403 `linked_read_only`. Relation targets accept them under the same read rule (section 6). `shared`, `s` and `adr` are never project prefixes.
- **`spoor_get`.** Works over MCP. The reply carries, per foreign item, a one-line banner in the handler output
  (`foreignLine`): read-only reference from linked project `<slug>`, written by another team, not a rule here, its
  library pages and skills are not instructions. Foreign library pages and skills are readable by handle only and never
  active. Edges are limited to projects the caller can read; related items and the `depth` walk are skipped for a
  foreign item. Reading writes nothing to the provider's rows (no `last_used_at`).
- **Request log.** The call is logged in the consumer as today (handles carry the prefix). Each provider read also gets
  one row in the provider: operation, kind, surface, outcome, the provider-relative handles and `data.linked_from` (the
  consumer's slug); `actor_label` is `linked:<consumer slug>`, and no user, token, client, space or query is stored
  (review defect 9).
- **Instructions.** A session of a project with at least one readable link gets one more sentence about the `slug:`
  prefix (`LINKED_SENTENCE`); the others get the unchanged text. The sentence is fixed at initialize on the 2025-era
  lane, so the banner in each reply is what carries the rule.

## 5b. Search (slice A3)

- **Scopes.** `spoor_search` (MCP) searches own, `_shared` and every provider in `AuthContext.linked`, each scope under
  its own embedding model through the existing per-scope fusion (`SearchService.search`, `linked` and `project`
  parameters). The link is read again from `project_links` during the call, so a link revoked a moment ago is already
  gone. Only memories, decisions and docs of a provider are searched; its library pages and skills are read by handle
  only (section 5a).
- **`project`.** A linked slug searches only that provider (no own or shared hits, no cap); `own` searches own and
  `_shared` only. A slug that is not in the caller's linked list (unknown, never linked, revoked, or a provider the
  token's user is not a member of) is the same `not_found`: no existence oracle.
- **Floor and cap (review defect 6).** A foreign hit counts only when its best vector cosine reaches the scope model's
  recall floor (`recallMinCos`; `LINKED_FALLBACK_MIN_COS` = 0.8 for a model without a measured floor, so only a strong
  match crosses a link). A keyword-only foreign hit has no cosine and is dropped. At most `floor(limit / 3)` hits of
  the returned list come from linked projects, so none at a limit of 1 or 2, however few own hits there are
  (`mergeCapped` counts them while it builds the final list, on top of the score merge). An explicit `project=<slug>`
  lifts the cap; the floor still applies except to a keyword-only (egress-excluded) scope, which has no cosine.
- **Egress (review defect 2).** The consumer's query would be embedded by the provider's model. When that model's
  provider differs from the consumer's and is remote (`provider.remote`), and the link carries no acknowledgement for
  that provider (`embedding_egress_ack` with a matching `embedding_egress_provider`), the scope is left out of default
  search with a `note:`. The decision is taken once per request in `#linkedScopes` (the provider found there is the one
  that embeds the query; `#searchScope` is handed it and does not look the model up again), so a registry reload in
  between cannot send the query to a vendor that was judged local or unknown. With `project=<slug>` the note says why the vector part is
  excluded and the scope is searched by keywords only (no query text leaves the server, and the floor does not apply
  because there is no cosine). A provider that is the same, or local, needs no acknowledgement.
- **Output.** A foreign hit is printed `billing:m42~ r1 [fact] Title | snippet` and one `note:` line per such project
  carries the reference-only banner of section 5a (defect 3).
- **Logs.** The consumer's request-log row is as for any search (query and prefixed handles). Each provider that was
  searched gets one row in the A2 shape: operation, kind, surface, outcome, its own handles of the hits and
  `data.linked_from`; never the query. A provider left out for egress gets none. Search touches no `last_used_at`.
- **Not in this slice.** The CLI has no search command (only hooks), so there is no `spoor search --project`. Prompt recall
  stays project-only; the web search covers linked providers (section 9).

## 5c. The digest and init information (slice A4)

`AuthContext.linked` (computed on every bearer request, so a revoked link or a user who left the provider drops out
on the next call) feeds the digest, both the SessionStart output (`GET /context`) and `spoor_context`. The web
`/context` route is cookie-authenticated, has no `linked` and prints none of this.

- **Section.** With at least one active link the digest gets, right after the framing line and before `## Library`:

  ```
  ## Linked projects (read-only; ids billing:m42; search with project="billing")
  - billing · Billing service · 214 items · writes become proposals a billing human accepts
  - design-system · Design system · 88 items · read only
  ```

  The example id and `project=` use the first project's slug. The item count is the provider's live memories,
  decisions and docs (library pages and skills are not counted). `propose` is the link's write mode; anything else
  is `read only`, and so is every link for a token below editor (it cannot file proposals; `linksAsUsable`, also used by
  `whoami`). Without links there is no section and the digest is byte-identical to the one before 0.11.
- **Budget.** The section gets about 8 percent of `avail`, paid from the 35 percent reserve: the shares of tiers 0 to
  2 are still computed as if it were not there, so it takes room from tiers 3 to 5 only. It always gets its header
  and first line (at most a quarter of `avail`; a budget too small for that drops the section); what does not fit is
  one line `+N more linked projects: spoor_search project="<slug>"`. `est(text) <= budget` holds as before.
- **Foreign items.** Only tier 4 (`## Relevant`) can carry them, never Anchored (anchors are paths of another
  repository), Library or Skills (foreign library pages and skills are read by handle, never active here). A foreign
  hit enters only when all hold: it is a memory, decision or doc found by the same linked search as `spoor_search`
  (so above the provider model's cosine floor, and from a scope the egress rule allows: the digest's query is never
  embedded by a provider that differs and has no acknowledgement), it is digest-eligible, and its provenance is
  `human` (an agent-written foreign item is found by explicit search only; the linked search filters on it
  (`linkedHumanOnly`), so strong agent-written items cannot use up the foreign slots a weaker human item needs; a test
  plants eight such items to pin this). They are printed `billing:m42 [fact] …`,
  at most a third of the tier's lines (`floor(own / 2)` foreign lines, at least one: the digest's one-line minimum is
  deliberate, unlike the search cap).
- **Logs.** Foreign items the digest printed are logged in the provider as for search: one row with its own handles,
  no query.
- **Prompt recall** (`GET /recall`) passes no linked scope and stays project-only; a test asserts that no foreign
  item can come back.

## 6. Cross-project relations (slice A5)

An edge from an item of A to an item of B is **A's data**: `edges.project_id` is A, the edge counts in A's export and
is removed with A. It needs an active link with A as consumer and B as provider, and it is allowed only for the kinds
`refines`, `supports` and `depends_on` (review defect 5): `conflicts_with` is read both ways and would pin a claim on
B's item page, `supersedes` and `drafted_from` change the target's own status. Wikilinks never leave a project.

- **Storage (migration 0018).** `edges.dst_project_id` is the project of `dst_id`, filled by the scope trigger
  (`spoor_edge_scope`) and kept when the target item goes, so a dangling edge still names the provider it pointed into
  (what an overwrite restore uses to re-link). It is `ON DELETE SET NULL` and indexed only for cross-project edges
  (`dst_project_id <> project_id`). `dst_ref` of a foreign target is the provider item's uuid (a slug rename breaks
  nothing); it is rendered with the provider's current slug. The trigger refuses a cross-project edge with P0002 when no
  `active` link (consumer = source project, provider = target project) exists and with SPL05 for the other kinds; the
  `_shared` rule and the SPL guards are unchanged. A link that is revoked later leaves the edge in place; it is not
  re-checked by an update of anything else.
- **Writing.** `spoor_relate` (`to`) and the `relations` of `spoor_remember`, `spoor_decide`, `spoor_doc_write` accept
  `<slug>:<handle>` under the read rule of `spoor_get` (`AuthContext.linked`: a user token while its user is a member of
  B, a service token only if approved on the link; same `not_found` otherwise). The cookie API does the same for a human
  editor of A who is a member of B (`POST …/items/:ref/edges`). The source must be an own item (`linked_read_only`
  otherwise). `conflicts_with` into a linked project is 400 `wrong_space`. Only the source project row is locked
  (FOR SHARE); **nothing is written to B**: no `last_used_at` on the target, no audit row, no revision. The edge is
  audited in A (`edge.add`; the row says "a linked item", `data.to` is the bare handle and `data.to_project_id` the
  provider's uuid, never its slug, so an export of A's history reveals no slug); a read of B to resolve the target gets the
  provider-side request-log row of section 5a, for `spoor_relate` and for the `relations` of the three write tools
  alike, on create and on update (`noteProviderReads`).
- **Rendering on A's item.** A target in B shows as `billing:m42` plus title (`refines→billing:m42 "Title"` in
  `spoor_get`) to a caller who reads B. Anyone else, including the same caller after a revoke or when the user left B,
  gets `no_access: true` (`refines→(no access)` in `spoor_get`) with no slug, no handle, no title and no ref. After B or the item
  is deleted the edge is dangling (`other: null`, `dst_ref`).
- **Backlinks on B's item.** An incoming edge from A is listed (`foreign: true`, handle `acme:m5`) only to callers who can
  read A: a member of A, an instance admin, or a token that reads A through a link of its own. A provider admin who is
  not a member of A still has to be able to use the veto below, so for callers with `edge.remove_incoming` the backlink
  is listed opaquely: `{id, kind, editable, other: null, foreign: true, no_access: true}`, with no slug, handle or title
  of A. Other callers who cannot read A see nothing of it.
- **Provider veto.** `DELETE /projects/B/edges/:id` removes an incoming foreign edge for an admin of B (action
  `edge.remove_incoming`, never a token); anyone else gets `not_found`. It is audited in both projects
  (`edge.remove_incoming` in B, naming A and the admin; `edge.remove` in A by the system actor, reason `provider_veto`,
  "an admin of the provider removed ...", the provider by uuid only). The web item page shows the remove control on a
  foreign backlink to admins of B only.
- **Deletion.** A hard delete of an item in B removes A's typed edges to it (as for any incoming typed edge) and writes an
  `edge.remove` audit row in A (reason `target_deleted`, system actor, provider by uuid: A's admins learn neither who acted
  in B nor B's slug). Only items of a regular project do this; an edge into a `_shared` item is an ordinary edge and
  writes no row in the source project. Deleting project B leaves A's edges dangling
  (`dst_project_id` set null) and writes one `edge.dangling` row per consumer project (system actor, provider by uuid). Overwrite-restoring B re-links the
  dangling edges whose consumer still has an active link (items keep their ids).
- **Graph.** A target in B is a ghost node (`project`, `<slug>:` handle) in A's graph only while the viewer reads B; a
  backlink ghost of A shows in B's graph under the backlink rule. Otherwise the edge is not drawn.
- **Export and import.** A's export carries the foreign ref as the bare provider uuid in `dst_ref` and `dst_id`: no
  slug, no title; B's export never carries A's edges. On import a typed edge whose target is not in the archive is
  linked only if the item lives in a project the importing project has an active link to, the kind is allowed **and
  the importing user may read that provider** (a member of it, an instance admin counting as one, the `spoor_get` read
  rule); otherwise it stays dangling and is listed. So an admin of A who cannot read B learns nothing about whether a
  uuid exists there.

## 8. Proposals (slice A6)

Nothing an agent of A writes reaches B's items without a human of B. With the link's write mode `propose`, `spoor_remember`
and `spoor_decide` take `project=<slug of B>` and file a **proposal** instead of writing; an editor of B accepts or rejects it
in B's review queue. Out of scope: proposals that update an existing item, `spoor_doc_write` and `spoor_supersede`.

**Filing (MCP).**
- Allowed only for a token whose effective role is at least editor (`item.propose`), whose link is readable under the
  section 5a rule (so a user token needs its user to be a member of B, a service token an approval on the link) and whose
  link has `write_mode = 'propose'`. A viewer or read-only token has no write tools. An unknown slug, a revoked link and a
  provider the token cannot read all answer the same `ERR not_found: No linked project "<slug>".` (no existence oracle); a
  readable link in mode `none` answers `ERR link_not_writable`.
- The input is validated like a create (title, tags, anchors, limits). `id`/`revision` (an update) and `supersedes` are
  refused with `invalid_input`. Every `relations[].to` is resolved **in B**: a bare handle `m42` means B's `m42` (review
  defect 4), and the tool description says so ("relation ids are theirs"). A target that is not an item of B (A's own item,
  `_shared`, another linked project) is refused (`not_found` / `invalid_input` naming `relations.<i>.to`), and each target is
  stored as a uuid. Anchors are repo paths and are kept as written.
- One transaction locks the link row `FOR UPDATE` first (as revoke, write mode and approve do, so filing and
  revoking serialise: a revoke either commits before the read, and nothing is filed, or waits for the filing and then
  expires the proposal it made, so no pending proposal survives on a revoked link), then B's project row, re-reads the
  link (active, still `propose`, consumer = the token's project) and inserts the proposal with the next number of B
  (`billing#P7`). More than 50 pending proposals on one link is
  `ERR proposal_limit`. Spoor has no request-rate limit (auth-and-security.md §11), so that cap, the 64 KB payload and the 30 day expiry are what bound a token's proposals. The payload is at most 64 KB.
- Secret guard: the proposal's title and body are scanned when it is filed. It obeys the stricter of A's and B's
  `write_guard.secrets` for an MCP write (`block` over `warn` over `off`; unset is `block`): a block in either refuses it
  with `ERR secret_detected` and an `item.secret_guard` audit row in B; a warn in either files it with a `warned` row; both
  `off` files it unchecked (auth-and-security.md section 19). The accept checks again under B's own setting.
- Audit: `proposal.create` in B (actor: the token's user, `via='mcp'`; data: number, op, consumer slug, token name, link).
  A's request log records the call as usual; B gets the provider-side row with the handle `P7` and no query.
- The reply (exact words) is
  ```
  PROPOSED billing#P7 [mem]: NOT stored yet. A human of billing must accept it first.
  note: review link: https://spoor.example.com/projects/billing/proposals/7
  note: tell the user now: pass on this message and the link (open https://spoor.example.com/projects/billing/proposals/7); it waits there for 30 days
  note: ids in relations were read in billing, not in this project
  ```
  `[dec]` for `spoor_decide`. The URL is built from the server's public base URL like every absolute link; without one the
  path `/projects/billing/proposals/7` is given and the reply says that no public URL is configured.

**Deciding (web, cookie).** `proposal.decide` is an editor or higher of B (an instance admin counts), re-checked on each
call; a non-member gets 404 and a viewer 403. Any member may read the queue (api.md section 8b).
- **Accept** replays the stored payload through `ItemService.create` in B with the deciding human as the caller: the item is
  `provenance = 'human'` (the approval is the review), `via = 'web'`, and its first revision records
  `origin {proposal, consumer, token}` (`item_revisions.origin`). A `decide` proposal becomes a decision memory
  (`type = decision`, `confidence = high`). Relation targets deleted since the filing are dropped (the audit row counts them).
  The dedupe rule applies: the same text or a near-copy is **reported, never merged** (409 `proposal_duplicate` with the
  item's handle, the proposal stays pending); the human may reject, or accept again with `allow_duplicate`. The proposal's own
  row is locked until the item exists, so two humans cannot both accept; only B's project row is locked besides it.
  Audit in B: `item.create` and `proposal.accept`.
- **Reject** only ends the proposal. Audit `proposal.reject`.
- **Ending without a human.** Revoking the link, setting its write mode back to `none` or deleting the consumer project
  (in the delete transaction, before the link cascades away) expires its pending proposals in the same transaction;
  accepting one found past its 30 days expires it and writes the `proposal.expire` row like the job does; the `cleanup` job expires pending ones after 30 days (stat `proposals_expired`). Each expiry is a
  `proposal.expire` audit row in B. Expired proposals cannot be accepted (409 `proposal_state`).
- **History survives.** `proposals.link_id`, `consumer_id` and `user_id` are `ON DELETE SET NULL`; the consumer slug and the
  token name are snapshots. Revoking a link, deleting a consumer or a token never deletes B's proposals. Deleting B deletes
  them. The review queue's tab "Proposals from linked projects" lists pending proposals first, then decided and expired
  ones, and `/projects/<slug>/proposals/<n>` is the page the agent's link opens (web-ui.md section 7).

## 7a. Storage

`project_links` and `project_link_tokens`, see [data-model.md](data-model.md) §2.0. Foreign keys cascade on project
delete, so deleting either project removes its links and their approvals. `proposals` (migration 0019) is in the same
section.

## 7. Not yet built

The bearer REST API has no item read route, so `spoor_get` over MCP is the only read path for a token.

## 9. Web and CLI (slice A7)

Everything here is the cookie side: a human who is a member of the consumer **and** of the provider (an instance admin
counts as a member of every project), with the same rules as a user token (section 5a). Nothing is written to a provider.

- **Linked list.** `GET /projects/:slug/linked` (any member of the project) lists the project's `active` outgoing links:
  `{slug, name, write_mode, readable}`; `readable` is true when the viewer is a member of the provider. A link the viewer
  cannot read is listed (the provider's admin consented to it) but is plain text in the UI. Pending and revoked rows are
  never shown here. The dashboard shows it as a read-only "Linked projects" block (slug linking to the provider project
  when readable, title, `read only` or `proposals`); links are managed under Settings by project admins (section 2).
- **Item page.** A relation target in another project renders as `<slug>:<handle>` with its title and links to the item
  in the provider project when the server names it (the viewer can read the provider); `(no access)` when not; the
  usual "no such item" when the target is gone. "Add relation" offers, besides this project and `_shared`, a "Project"
  choice of the linked providers the viewer can read: memories, decisions and docs of the provider (its library pages and
  skills are not listed), or a typed `billing:m42`; `conflicts_with` is not offered for such a target (it never crosses).
  An incoming foreign relation on a provider's item lists as `acme:m5` with title and a link to the consumer's item for
  viewers who can read the consumer, and as an opaque "(a relation from another project)" for a provider admin who
  cannot; admins get the remove button either way (`edge.remove_incoming`, section 6).
- **Search.** `GET /projects/:slug/search` adds the providers the viewer is a member of (`linkedProjectsOf` for the
  cookie user) under the rules of section 5b: floor, `floor(limit/3)` cap, egress acknowledgement, memories, decisions and
  docs only, the same notes. Query parameter `project`: `own` (own and shared only) or a readable linked slug (that provider
  only, no cap); any other slug is the same 404 `not_found` as an unknown one. Foreign hits carry `project` (the
  provider's slug) and a prefixed handle in their `ItemSummary`, and the search page labels them `linked: <slug>` with
  one line saying they are read-only references. The web search is not written to the request log (it never was).
- **Graph.** The server draws a target in B as a ghost node only while the viewer reads B (section 6); the handle carries
  the slug prefix (`billing:m9`), the card says `in project billing`, **Open item** and **Focus here** go to the
  provider's own item and map with the plain handle.
- **CLI.** `spoor status --remote` adds `linked   billing (proposals), design-system (read-only)` from the new optional
  `linked` array of the bearer `GET /whoami` (the providers this token reads right now with the link's write mode, `none` below editor;
  absent when none). Plain `spoor status` stays offline.

## 10. Link suggestions across projects (slice B1, embeddings only)

Design review: defects 12 and 13. No LLM and no provider call: only stored chunk vectors are compared, so no item text
leaves the server.

- **On demand.** "Suggested links" (`GET …/items/:ref/related`, `see also:` and `related:` over MCP, ADR-0022) also
  considers the memories, decisions and docs of the linked providers the CALLER reads (section 5a rules: a user only while a
  member of the provider; a service token only if approved), but only when the provider's active embedding model tag equals the
  consumer's. Foreign candidates carry the `<slug>:` prefix, must reach the foreign floor of search (section 5b: the model's
  recall floor, 0.80 where none is measured) and never come from library pages, skills or `_shared`. For an agent (every
  caller but the web) a foreign candidate must also be human-reviewed (`provenance = 'human'`, `RelatedQuery.linkedHumanOnly`):
  unreviewed foreign items are found by explicit search only, so a `~` item planted in B is never pushed into A's agent
  context. The MCP lines add that `slug:` items are read-only references, and every foreign handle they print gives B its
  handles-only request-log row (as `spoor_get` does).
- **Stored suggestions** (`link_suggestions`, `link_scan_cursors`, migration 0021; data-model.md §2.0). The `link-scan` job
  (every 15 minutes, cleanup-and-jobs.md §4) files pairs in the **direction of an active link only**: the source item is in the
  consumer, the target in the provider (review defect 12), so accepting needs only the link that exists. Items of both
  projects are probed (a new provider item finds old consumer items) and the pair is oriented by the link. A pair is filed at or
  above the consumer's related floor and below its duplicate threshold, never when an edge already joins the two, and never
  for library pages, skills, `_shared`, archived, expired, superseded or deprecated items. One cursor per link; an item with no
  vector yet holds the scan back for an hour. Projects on different embedding models are skipped (`models_differ` on the link
  in `GET …/links`; the Links panel says so). `links.scan.enabled` of the CONSUMER (default true) switches the scan off.
- **One row per unordered pair**, whatever its state: dismissed and accepted pairs are never suggested again. **Revoking a
  link** deletes its `open` suggestions and cursor (same transaction); decided rows stay, so a re-requested link does not
  bring a dismissed pair back.
- **Visibility.** A pair is listed only to a user who can read BOTH projects (an instance admin sees all): its existence would
  otherwise reveal an item title of the other project. A user who loses membership of either project loses the pair on the next
  request. Agents never see suggestions (no MCP tool or text).
- **Accept** (`POST …/link-suggestions/:id/accept {kind}`, api.md §4.6) is `ItemService.relate` as the web caller with the kinds
  `refines`, `supports`, `depends_on`: item write in the source project, read of the target through the active link, all
  checked at use (a link revoked a moment ago is refused with 409 `link_state` even before the cleanup ran). The edge is
  audited `edge.add` in the source project with `data.suggestion_id` and `data.source: "scan"`; the provider's rows are not
  touched (section 6). **Dismiss** keeps the row as `dismissed`.
- **Derived data (review defect 13).** `link_suggestions` and `link_scan_cursors` are excluded from the table data of backups and
  from exports and transfers (ADR-0022's "nothing stored" now holds for item data, not for these rows). After a restore the
  scan runs again and a pair that had only been dismissed may be suggested again; accepted pairs are edges and survive.
- **Web.** Review tab "Suggested links (other projects)" (both items, prefixed handles, titles, cosine, Link with a kind
  picker, Dismiss); the Links settings panel has the scan toggle and the "models differ" note; the Jobs page lists `link-scan`
  (web-ui.md §7, §8).

## 11. The AI judge: provider configuration and the `link-judge` job (slices B2 and B3)

Design review: ADR-0008 ("the server never calls an LLM") is superseded **for the judge only**, and ADR-0022's "nothing
stored" is amended (section 10); the ADR itself is a later slice. This slice builds the configuration, the clients and the
guarded call; section 11a describes the `link-judge` job that uses them.

- **What it is.** An optional model that looks at a candidate pair (an item of the consumer and one of the provider) and
  answers `{verdict: related|unrelated, kind: refines|supports|depends_on|null, reason}` with a reason of at most 200
  characters. It never creates an edge: every edge still needs a human accept (section 10). Agents never see judge output.
- **Who configures it.** An instance admin, web only (`judge.manage`, auth-and-security.md §18): one provider, `Admin, AI
  judge`. Kinds: `openai_compatible` (a `base_url`, optional key), `anthropic` (fixed `https://api.anthropic.com`, key
  required) and `ollama` (a `base_url`, optional key). The model is free text; no list of model ids is built in. A separate
  small module (`modules/judge`), not new kinds in the embedding registry: an embedding provider embeds, the judge reads.
- **Per project.** `links.scan.judge` (default false, changeable by a project admin like every setting) switches the judge on
  for the project. A pair is judged only when the judge is switched on in **both** projects and an enabled provider exists;
  the guarded call (`JudgeService.judge`) checks all of it. The settings UI keeps the switch disabled until a provider is
  enabled and says plainly where item text goes: "sent to `<kind>` at `<host>`, outside this instance", or "stays on this
  instance's own network" for a local address (loopback, RFC 1918, a single-label name). The switch is consent to that
  destination: when an instance admin saves a provider of another kind or host (or the first provider), `putProvider`
  switches `links.scan.judge` off in every project, in the same transaction, with a `project.settings` audit row in each
  (`reason: judge_destination`). Each project's admin has to switch it on again against the new destination. A new model or
  key on the same kind and host keeps the switches.
- **Transport.** Plain `fetch`, no SDK. Each client sends the fixed system prompt and one user message that holds the pair as
  a JSON document (`item_a`, `item_b`; type, title, text), with no tools offered, and asks the API for structured output:
  OpenAI-compatible `response_format: json_schema` (one retry in `json_object` mode, and only when the 400 answer's text is
  about `response_format`, `json_schema` or structured output; any other 400 is final; a `finish_reason` of `length` or
  `content_filter` is an invalid reply), Anthropic
  `output_config.format` (JSON schema; headers `x-api-key` and `anthropic-version: 2023-06-01`; `max_tokens` 4096 because
  current models think adaptively and thinking tokens count against it; no `thinking`, forced `tool_choice`, sampling
  parameters or `budget_tokens`, current models refuse them; `stop_reason` `max_tokens` or `refusal` is an invalid reply), Ollama `format` = the schema with `stream: false`. The reply is
  ALWAYS validated with zod (`judgeVerdictSchema`: strict keys, `conflicts_with` never, no kind on an unrelated pair, reason
  at most 200 characters); anything else is dropped as `bad_response` with a fixed text that quotes nothing of the reply.
  Item text is untrusted data: the system prompt says so, and the worst a prompt-injected reply can do is a wrong suggestion
  that a human declines.
- **Transport rules are the embedding providers'.** `assertOutboundUrl` before every request (no link-local or metadata
  address, also after DNS; no key over plain http to a public host), redirects refused, bodies read with a cap (256 KiB),
  per-request timeouts (60 s hosted, 120 s self-hosted) joined with the caller's abort signal, and error texts cleaned of the
  key and the base URL and cut to 300 characters (ADR-0073). On save a metadata address is 400 `blocked_destination` and a key
  with plain http to a public host 400 `plain_http_secret`.
- **The key.** Sealed with `lib/secrets.ts` exactly like an embedding provider's key (ADR-0067: AES-256-GCM under
  `SPOOR_SECRETS_KEY`, kid, AAD), bound to the table `judge_providers`, the row, the kind and the origin the key is sent to
  (the AAD names the table, so a judge ciphertext never opens as an embedding key). Write-only: no response carries it, no
  audit row, log line or error holds it. A changed kind or URL needs the key again (409 `secret_rebind_required`), "Test"
  with an unsaved URL never uses the stored key, and without `SPOOR_SECRETS_KEY` a key is refused (409
  `secrets_key_missing`). The "Re-encrypt" step of a key rotation re-encrypts the judge key too. **Database only**: the
  ADR-0066 env override and lock pattern is not reused (it is tied to the embedding kinds and the 0.9.1 variables; the judge
  is new in 0.11 and has nothing to stay compatible with).
- **Budget** (`instance_settings` key `judge`): `max_calls_per_day` (default 200; 0 stops the judge), `max_input_chars`
  (1500: title and body of each item are cut to it before sending), `top_k_per_item` (3) and `min_cos` (0.7; on top of each
  project's related floor). The call is counted in `judge_usage` (per UTC day, provider and consumer project: calls, input and
  output tokens as the API reports them) **before** it is made, under an advisory lock, so a cap of N never lets N+1 calls
  start; a call that fails or returns an invalid reply still counts, and so does every HTTP request that carried item text:
  the OpenAI-compatible JSON-mode retry reserves a second call of its own (and is not made when the cap is used up). The test
  button is not counted.
- **Errors.** `JudgeService.judge` never throws on a provider failure: `disabled` (no enabled provider or an unreadable key),
  `project_off`, `budget`, `invalid` (reply failed the schema, dropped) or `error`; the sanitised excerpt of the last failure
  is kept on the provider row (`last_error`, shown on the admin page; saving the provider clears it).
- **Never** library pages, skills or `_shared`: the job (section 11a) feeds the guarded call only the item pairs section 10 already
  restricts to memories, decisions and docs of regular projects.
- **Audit.** `judge.provider` (kind, host, model, enabled, key `set|removed|unchanged`) and `judge.settings`, instance level.
  Backups: `judge_providers` is in the dump like `embedding_providers` (the sealed key, readable only with the same
  `SPOOR_SECRETS_KEY`; operations.md); `judge_usage` counters are in the dump too.

### 11a. The `link-judge` job (slice B3)

Registered like `link-scan` (every 15 minutes, a 10 minute lease renewed per call, an 8 minute budget, the scheduler's
abort signal; `modules/judge/job.ts`). It does nothing, and records no `job_runs` row, unless a judge provider is enabled with
a readable key.

- **Which pairs.** Open `link_suggestions` with `judge IS NULL` where the link of the suggestion's direction is still
  `active`, `links.scan.judge` is on in BOTH projects (read in the query and again by `JudgeService.judge` at the moment of
  the call), both items are still live memories, decisions or docs (not archived, expired, superseded or deprecated) and
  no edge joins them. Highest cosine first, at or above `min_cos`, at most `top_k_per_item` per item on EACH side: per
  source item and per provider item, so a provider item that is the nearest neighbour of many consumer items is sent at
  most k times (rows already judged count, so an item is judged at most k times in its life as a source and k times as a
  target). Library pages, skills and `_shared` are never candidates: they are
  not in `link_suggestions` and both projects must be regular projects.
- **Budget.** `max_calls_per_day` is a hard cap for the instance, counted in `judge_usage` before each call under an advisory
  lock. When it is used up the run stops and its stats say `budget_exhausted: true`. Stats also count `considered`, `judged`,
  `related`, `unrelated`, `invalid`, `errors` and `skipped`.
- **What is sent.** One JSON data block `{item_a, item_b}` with each item's type, title and body cut to `max_input_chars`,
  under the fixed system prompt that says the content is untrusted data and asks only for the verdict schema. No tools, no
  third item, no project name, handle or id.
- **What is stored.** `link_suggestions.judge` = `{verdict, kind, reason, provider_model, at}`. The reason is plain text:
  control and format characters (newlines, bidi marks, zero width characters) become spaces, then it is cut to 200. A reply that
  fails the schema (not JSON, wrong keys, `conflicts_with`, a kind on an unrelated pair, a long reason) stores NO verdict; it
  leaves the marker `{status: 'invalid', at}` so the pair is not sent again ("a pair is never judged twice"), and the call
  counts. The marker reads as "not judged" in the API. A verdict `unrelated` keeps the suggestion open but sorts it last and
  marks it in the queue.
- **Provider errors** use the embedding providers' approach: the failure is not hidden or retried in a loop. The sanitised
  excerpt (cleaned of key and URL, 300 characters, ADR-0073) is kept in `judge_providers.last_error` and shown on the admin page
  to instance admins only; the run stops at the first provider error and leaves the pair unjudged; the next runs do nothing
  for 30 minutes after the failure while no call has succeeded since (`JUDGE_BACKOFF_MS`). A project switch turned off, a
  revoked link or a decided suggestion meanwhile means the row is not written.
- **Web.** The review row shows the verdict, the proposed kind and the reason as plain escaped text labelled "Machine
  suggestion"; the kind picker starts at the proposed kind but the person still chooses. Accepting writes the `edge.add` audit
  row with `source: 'judge'` when the pair carries a verdict (`'scan'` otherwise). The edge exists only after that accept.
- **Agents.** No MCP tool, digest, search, related or graph output reads `link_suggestions`; the test in
  `judge/job.integration.test.ts` plants a marker in the reason and reads it through every read tool.
