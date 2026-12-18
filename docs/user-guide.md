# User guide (web UI)

For people who browse, edit and administer a Spoor instance. English UI, works at phone width, follows your system light or dark
mode. Terms are defined in [GLOSSARY.md](../GLOSSARY.md). Agents have their own guide: [agent-guide.md](agent-guide.md).

## 1. Signing in

- **First admin**: the account made from `SPOOR_ADMIN_EMAIL` and `SPOOR_ADMIN_PASSWORD` (see [operations.md](operations.md)).
- **Everyone else** gets an invite link (`/invite#spi_...`) from an admin. Open it, choose a name and password. There is no
  email: the admin copies the link to you. An invite for an email that already has an account is refused; ask to be added to the
  project instead. A forgotten password is fixed by an instance admin creating a reset invite for you. With two-factor
  authentication on, you log in with the new password and your second step afterwards.
- **With a passkey** you can sign in without typing a password: "Sign in with a passkey" on the login page (shown when the server's
  address and your browser support it).
- Sessions last 30 days and end after 14 idle days. Account (top right menu): your name, password, two-factor authentication (below) and every API token you hold.
- The bottom of the left menu shows the versions, for example `Web 0.9.0 · Server 0.9.0`. If they differ after an upgrade, the
  line turns into a warning: press "Reload to update" to get the current web UI. An open page checks the server's version
  every 5 minutes. Each version links to its release on GitHub.
- Instance admins also see "Update available: X.Y.Z" there, and on Status, when a newer Spoor release is out. The link opens the
  release notes. Only an instance admin can update the server: from Admin, Status with one button when the operator has
  enabled one-click update (below, "Updating Spoor"), otherwise on the host. See [operations.md](operations.md) "Update check"
  to switch the check off.

### Two-factor authentication and passkeys

Account, **Two-factor authentication**, protects your login with a second step, so somebody who has your password still cannot get
in. Your API tokens, your agents and the `spoor` CLI are not affected. You can use either method or both:

- **Passkey** (recommended): your fingerprint, face or device PIN, or a security key. It also signs you in without a password, and a
  fake login page cannot trick it. Press **Add a passkey**, give it a name such as "Work laptop" and follow your browser. You can have
  up to 20, so add one per device. A passkey works only for the address it was made for; one made for an earlier address of your
  Spoor is marked "registered for another address".
- **Authenticator app**: a 6-digit code from an app on your phone. Press **Set up an authenticator app**, scan the QR code (or type
  the key below it) and enter the code the app shows. Each code works once. To move to a new phone, press **Replace the app**; the
  old one keeps working until you confirm the new one.

With the first method you get **10 recovery codes**. Each logs you in once when you have lost your device. They are shown only then:
copy or download them, keep them somewhere other than on that device, and tick "I saved these codes". **New recovery codes** replaces
all of them; the page shows how many are left.

**Logging in** then takes your password and one of your methods; links below the field switch to another one. You have 5 minutes and five
tries, then you start again with the password. After ten wrong codes in a row codes are locked for a while (15 minutes, longer each
time); a passkey still works. If you did not cause that yourself, somebody knows your password: change it. That stops them, but the
lock runs its time; a reset invite from an instance admin ends it at once.

**Changing anything here** asks for your password again and, when two-factor authentication is on, for your second step. That holds for
10 minutes. Every change signs out your other sessions.

**Lost your device?** Log in with a recovery code, remove the lost passkey or app and make new codes. Without a recovery code, ask an
instance admin to remove your two-factor authentication; afterwards set it up again.

Your instance may **require** it. If you have none yet, you then see only the setup page after logging in, until you have set up one
method and saved your recovery codes; and you cannot remove your last method.

## 2. Roles

| role | scope | can |
|---|---|---|
| viewer | one project | read everything in it, search, preview the digest |
| editor | one project | also create and edit items, pin, verify, archive, restore, relate, use the review queue; create their own tokens |
| admin (project) | one project | also hard-delete items, members, service tokens, invites for the project, settings, export and import; always edit the library and the skills; switch optional shared skills on or off; grant the library editor flag |
| instance admin | whole instance | everything, plus users, projects, invites, jobs and the shared space |
| shared editor | right on a user | write the shared space without being an instance admin |
| library editor | flag on a membership | create and edit **library pages** and **skills** of that project; any non-admin role can hold it, a viewer too |

The library editor flag is granted by project admins on the Members page. Admins always hold the right, so their flag is not shown as a choice; demoting an admin removes it unless you tick it during the demotion. A viewer with the flag can edit library pages and skills but nothing else. The flag keeps its name; there is no separate right for skills.

A project you are not a member of does not exist for you (404). Buttons you cannot use are hidden; the server enforces the rules.

## 3. Projects

**Projects** lists the projects you can see as cards with item counts, a review badge and your role, plus a card for the shared
knowledge. Each card ends with the project's embedding model, its provider and dimensions (for example
`EmbeddingGemma · Ollama · 768`; hover for the full model tag) and at most one state: **re-embedding · N left** while the
project moves to another model, **failing** when its model failed last or cannot embed, **N parked** for chunks that failed
repeatedly and wait for an admin, **N pending** for chunks still waiting for a vector. **Live** in the header opens the live
sessions of all your projects and shows how many agent sessions run right now. Instance admins create projects (New project: name, description, slug; the slug is permanent and becomes part of every
URL and handle). The **dashboard** of a project shows counts per space (five cards; active, stale, archived; the library and the skills never stale), the five review sections, the last
15 changes and **Latest activity**: when an agent last read and last wrote, who, with which agent and which tool. Project
admins and instance admins also see the newest 8 agent requests there (time, read or write, tool, person, token and agent, and the
outcome when it failed) with a link to the request log. A **Status** box shows, for every member, a bar chart of agent reads and
writes and one of item changes per day over the last 14 days (UTC days), and a few numbers: agent requests today and in 7 days,
active agents and people in 14 days, items changed in 7 days, active and stale items, the review-queue total and when cleanup last
ran. The shared knowledge shows only the item-change parts. A project's dashboard also says how many agent sessions are live
right now and how many of them work, with a link to the **Live** page (below). The dashboard refreshes every minute while the tab is open and
says when it last updated. Under the
counts, a **link health** line such as `12 items without links · 3 dangling references` counts the active and stale items (not
superseded or deprecated) that have no link of any kind in either direction, and the distinct `[[refs]]` in such items that point at
nothing yet. The first part opens the map with **Unlinked only**, the second the whole map. Each part shows only when its count is
above 0 (`1 item without links`, `1 dangling reference`), and the line is hidden when both are 0. The **Connect** box
gives every member the two commands that connect a repository (install the CLI, `spoor login` with this server and project filled in),
the install guide (`/p/<slug>/install.md`) and token creation; it says how a new teammate gets in (project admins: Members; others:
ask a project admin) and how a new project is made (instance admins: Projects). **Preview digest** shows what an agent would receive,
optionally for a query and a list of files, with the token estimate.

**Request log** (project navigation, project admins and instance admins only) lists every agent request of the last 14 days: each
MCP tool call and each call of the spoor CLI and its hooks. A row shows the time, the person (or service token), the token name and
prefix, the agent (for example `claude-code/2.1.303`), read or write, the tool or CLI route, the space and memory type, the items read
or written, the search or digest query (first 200 characters), the outcome and the duration. Filter by kind, via (`mcp` or `cli`),
actor/token/agent text and dates. Rows older than 14 days are deleted. Editors and viewers cannot open it; they see only the last
read and write on the dashboard and the daily counts in Status. Web UI edits are not in it: they are in the **Audit log**.

Above the list, the request log page shows **Statistics** for the same 14 days (UTC days): how many requests there were, how many
failed, which share of searches found at least one item ("Searches with a hit"; it counts MCP `spoor_search` calls that succeeded and returned a
handle), the split between MCP tools and hooks or CLI calls, a bar chart of requests per day by operation (search, get, context and
recall, writes and other) and one by outcome (ok or failed), and tables by operation and by outcome (`ok` or the error code, for
example `not_found` or `forbidden_role`). The numbers come from the request log, which does not know which session a call belonged
to; for one session open it from Live. Who may read the log may read the statistics.

### Live: what agents do right now

The **Live** page of a project (every member may open it) shows the agent sessions running on the project at this moment
and the last few that finished. For each session: who runs it and with which token and client, the model and the reasoning
effort, the session title and the start of the last prompt, what it does now (the tool in use with a short target, for
example `Bash Run the tests` or `Edit modules/live/service.ts`, or that it waits for input), its subagents and what each
does, and three counters: turns, calls into Spoor memory, and skills used, split into skills from Spoor and other skills.

- A session is **working**, **quiet** (it was working, but reported nothing for three minutes), or **idle** (waiting for
  input). A session that reported its end is **ended**; one that went silent for 30 minutes without an end is **lost**
  (the client was closed or killed).
- The page lists every running session under **Running now** and the newest finished one under **Last finished**. Spoor
  remembers, of the finished ones, as many as fit into five in all (always at least the newest); **Show N earlier
  sessions** reveals the rest. A lost session beyond those is forgotten a day after it was last heard of. There is no
  history beyond that.
- Running sessions keep their place on the page (the newest start first) while they work, wait or go quiet.
- A session that stands at a permission dialog shows as idle (waiting for input), and so does an interrupted turn
  once Claude Code's idle prompt fires a minute later. After a permission is granted the session shows as idle until
  its next tool call.
- The page refreshes itself every five seconds while its tab is visible.
- The data comes from Claude Code hooks that `spoor init` installs. A repo set up before 0.9 shows its sessions with
  "activity not reported" until someone runs `spoor init` again and commits `.claude/settings.json`. Clients without
  hooks appear with what the server knows by itself: the client name, how many Spoor calls they made, and the last one.
- The timeline of a session (its sub-agents, their models and the Spoor calls) needs the 0.11 hooks: re-run `spoor init`
  after updating and commit `.claude/settings.json`. Until then the session shows its card only ("The timeline needs
  spoor init (0.11)"). With CLI 0.11.1 the session start runs `spoor init` itself once the CLI matches the server, and
  the agent tells you which files to commit; the timeline starts with the session after that one. `spoor init` adds its own
  hooks only: your other hooks stay as they are, and running it again changes nothing.
- **Session details.** The "Session details" link of a card opens the timeline of that session. One lane per agent, the
  main agent on top and sub-agents below it by start (a sub-agent started by another sub-agent is indented under it),
  each labelled with its type and model. Bars are tool calls with a known duration; a thin tick is a call without one,
  and a tick with a dot is an agent started in the background (Claude Code reports how long the launch took, not the
  run, so no bar is drawn). A line from a lane to the one below shows which call started the sub-agent; it is drawn
  only when Spoor can tell for sure (dashed: it was the only possible one). Otherwise the lane says **origin unknown**.
  A lane says **model not reported** when Claude Code gave no model, and shows **≈ model** in grey when the sub-agent
  is assumed to use its spawner's model (the session's model for the main agent). A running sub-agent shows its model from
  its start when Claude Code has written it by then, otherwise from the model the call asked for, then from the call's result
  and, when it ends, from its own transcript, the best one wins. Dashed vertical lines mark where you sent a prompt (the text is not stored),
  and a hatched span is time the session waited for you. Workflow runs and other background tasks appear as dotted
  lanes under the agents: Claude Code reports them only when a turn ends, so they show a status but no model and no
  exact times.
- **Spoor calls** are the symbols on the agent's lane: circle search, square get, diamond context, triangle up write,
  triangle down injected text (the digest at session start or a recall). Solid means it worked, hollow with a cross
  means it failed, hollow dashed means it was interrupted. Hover or focus a symbol (Tab) for its operation, duration,
  number of hits and handles; "hits not matched to the request log" means Spoor could not tie that call to its own log
  with certainty, so it is left out of the hit rate rather than guessed. Zoom with the buttons, + and -, or Ctrl plus
  the wheel; drag or use the arrow keys to move, 0 fits the whole session.
- **Statistics** under the timeline: calls by operation, errors, the search hit rate (searches that found something,
  counted only over the searches matched to the log, with how many that was), handles fetched after a search (a
  `spoor_get` of a handle an earlier search of the same session returned), writes by kind, injected tokens split into
  digest, recall and tool results, the median and 95th percentile duration of the calls, and how many events the ring
  dropped. A session keeps at most 2,000 events; past that the oldest tool events go first and the page says the history
  is truncated (agents, Spoor calls and turns are kept). Only when even those no longer fit, the page says the history
  is incomplete and that some Spoor calls, sub-agents or turns are missing. The page refreshes every five seconds while the session runs
  and stops when it ends.
- What leaves the developer's machine: the first 160 characters of a prompt, tool names with a short target, skill
  names, the model, the effort and the session title. Never full prompts, command lines, file contents or tool output.
  What has the shape of a secret (tokens, API keys, long base64 strings, the password in a URL) is masked first; a short
  password or a secret in plain words typed at the start of a prompt is not recognised, and every project member
  can read the Live page.
- A project admin switches it off under **Settings**, **Live sessions** (the checkbox "Agents report what they are
  doing", `live.enabled`): the server then refuses the reports, deletes what
  it stored, and the reporters stop sending; the dashboard then shows no "Agents live now" number. Live sessions are not
  in the audit log, exports or backups.
- **What the timeline stores.** For each session at most 2,000 events: tool names with a short target, the Spoor call
  (operation, outcome, duration, size, and from Spoor's own request log the number of hits and the handles), turn
  markers without the prompt text, sub-agent starts and stops with their type and model, the numbers (never the text) of
  the digest and recall that reached the agent. Never prompts, descriptions or prompts of sub-agents, tool results,
  search queries or command lines. The events go with the session and are not in backups, exports or logs. Every
  teammate who works in the repository updates the CLI (`spoor init` then runs by itself at the next session start; commit
  `.claude/settings.json` if it changed) for the timeline of their own sessions; sessions of an older setup keep showing their card.
- **Live sessions, all projects** (`/live`, the **Live sessions** link in the sidebar outside a project or **Live** on the
  project list) shows the
  running sessions of every project you can see, grouped by project; the project name leads to that project's own
  Live page, which also shows the finished sessions. An instance admin sees every project. It refreshes every five
  seconds too, and says "No live sessions in your projects." when no agent runs anywhere. While a session runs, the project list
  also shows it above the project cards under **Live now** (0.10.1), grouped the same way.

## 3a. Linked projects

A project can be **linked** to another one so that its agents can read it. The link is one-way: the **provider** (say
`billing`) lets the **consumer** (say `acme`) read it. An admin of `acme` requests the link under Settings, an admin of
`billing` approves it; at most five active links per consumer, and the shared space is never a side. Everything below is
read-only reference material: what you see from `billing` in `acme` was written by another team and is not a rule of `acme`.

- **Who can read through a link.** You, in the web UI, and your agents (a user token) can read a provider only while you are
  also a member of it (an instance admin sees every provider in the web UI, but an admin's agents need the membership too). A service token of `acme` reads it only if an admin of `billing` approved that token on the link.
  Leave `billing` or have the link revoked and it stops working at once.
- **Linked projects list.** The dashboard of `acme` shows a **Linked projects** block (for every member): each provider with
  its title and `read only` or `proposals` (the provider's admin lets `acme`'s agents file proposals, which a human of
  `billing` accepts in its review queue). The slug is a link when you are a member of that project.
- **Search.** Search in `acme` also finds strong matches from the linked projects you are a member of: hits are labelled
  `linked: billing` and have ids like `billing:m42`. The **Project** filter narrows the search to this project or to one provider
  (it shows only when there are some). A provider that uses another embedding provider than `acme` is left out unless the admin
  who requested the link acknowledged that queries go to that provider (and still for the same provider); a note says so.
  At most a third of the results come from other projects, and none when you ask for fewer than three.
- **Relations.** On an item of `acme`, **Add relation** has a **Project** choice listing the linked projects you can read; pick
  one, find the item and save. It is shown as `billing:m42` with its title and opens in `billing`. If you cannot read `billing`
  (you left it, or the link was revoked) it reads `(no access)`; if the item is gone, "no such item". Only `refines`, `supports`
  and `depends on` can point into another project. On the `billing` item, an incoming relation shows as `acme:m5` to anyone who can
  read `acme`; an admin of `billing` can remove such a relation with the remove button (the relation is `acme`'s data, so this
  is a veto, and `acme` sees it in its audit log).
- **Suggested links across projects.** Every 15 minutes the server compares the embeddings of `acme`'s items with those of the
  projects it reads (nothing is sent anywhere; no AI model is involved) and files pairs that look related under **Review, Suggested
  links (other projects)**. You see a pair only if you can read both projects. An editor of `acme` picks a kind (`refines`,
  `supports`, `depends on`) and presses **Link**, or **Dismiss** to hide the pair for good. On an item page, **Suggested links**
  also offers strong matches from the linked projects you can read, labelled `billing:m42`. The scan skips a link whose two
  projects use different embedding models (the Links panel under Settings says so) and an admin of `acme` can switch it off
  there. Agents never see these suggestions. After a backup restore a dismissed pair may be suggested again.
- **The optional AI judge.** If an instance admin set up a judge model (Admin, AI judge) and an admin of `acme` AND an admin of the other project each switched it on (Settings, Links), the server sends the text of a few top pairs (title and body, cut short, nothing else) to that model, which may be outside your instance (the settings say where; if an instance admin later moves the judge to another kind of provider or another host, the switch turns off in every project and has to be switched on again), and the review row then shows a "Machine suggestion": related or not, a proposed kind and a one sentence reason. It is only a hint; the kind is pre-selected but you choose, nothing is linked until an editor presses **Link**, and agents never see it. Pairs it calls unrelated stay in the list, at the end. There is a daily call cap set by the instance admin.
- **The map.** A related item of a linked project appears as a dashed ghost labelled `billing:m42`; its card opens it in `billing`.
- **The CLI.** `spoor status --remote` prints `linked   billing (proposals), design-system (read-only)`: what this repo's token
  can read right now.

## 4. Spaces and items

Each project has five spaces, listed in the navigation:

- **Memories**: one atomic claim each, with a type (`decision`, `fact`, `procedure`, `observation`) and a confidence. Handle `m42`.
  Mostly written by agents; you may add your own. A memory of type `decision` is a quick note, not an ADR.
- **Decisions**: ADR documents, numbered `ADR-0007` per project, status `proposed`, `accepted`, `superseded` or `deprecated`.
  Mostly mirrored from `docs/adr/*.md` in the repository, or written here. A `proposed` ADR (for example one drafted by an agent's
  machine) waits for you: **Accept** it on the item page.
- **Docs**: long-form pages (architecture, domain model, runbooks). Handle `d7`.
- **Library**: guides and conventions that agents must follow, such as a graphics guide or an architecture guide. Handle `L3`.
  Only people with the library right (instance admins, project admins and library editors) can create or change a page, and only
  in the web UI. Agents see every active page in their digest and can read it, but never change it (`read_only_space`). A page has
  no status, pin, verify or supersede; it is active or archived, and it is never stale and never expires. Only people with the
  right edit, archive and restore a page; deleting needs a project admin. Without the right you can read a page and see a notice.
  A library page may link to any item with `[[slug]]` or a typed link (a link to a slug that does not exist yet stays unresolved
  until a new library page takes that slug); `conflicts_with` is not available on library pages. Other items link to a library
  page with `refines`, `supports`, `depends_on` or a wikilink. Library pages are not part of the review queue.
- **Skills**: instructions agents follow for one kind of task. Handle `K5`. See [Skills](#4a-skills) below.

Lists filter by type, status, lifecycle, tags and anchor path, sort by date, and keep their filters in the URL, so you can paste a
link. Rows have quick actions for editors: Pin, Verify, Archive. **Search** (box in the top bar) is hybrid full-text plus meaning
search over the current project and the shared space; "Include inactive" adds stale and archived items.

An **item page** shows rendered Markdown, badges (type, status, lifecycle, `pinned`, `agent-written`, `mirrors <path>`), tags,
anchors (repository paths or globs the item is about), dates, who changed it and from where, and the links panel: outgoing and
incoming edges (`refines`, `supports`, `depends_on`, `conflicts_with`, `supersedes`, `drafted_from`, wikilinks). Write
`[[slug]]`, `[[ADR-0007]]`, `[[ref|label]]` or `[[shared:slug]]` in a body to link; a link to nothing shows a **create** button.
**Open in map** (top of the Details panel) shows the item's neighbourhood on the [map](#5-the-map). Opening an item never counts as
using it.

**Suggested links** (bottom of the links panel) lists up to 5 items whose text is closest in meaning to this one and that are not
linked to it yet, in either direction. Candidates are the five spaces of the project, plus the shared space when it uses the same
embedding model (for a shared item, only the shared space). Archived, superseded, deprecated and expired items are left out; stale
ones are not. Each row shows `similar 0.81`: the cosine of the best-matching passages. People who can add relations (editors, admins,
and library editors on library pages) pick a kind (refines, supports, depends on, conflicts with; default refines; a library page
offers no conflicts with) and press **Link**; the button stays disabled after the click and the row disappears on refresh. Readers
see the list without controls. Below the project's minimum similarity (Settings, Duplicates) nothing is shown: **No suggestions
yet**. An item that is not embedded yet shows `embedding pending: related items appear once the item is embedded`; a failed lookup
shows **Suggestions unavailable** with Retry. Suggestions are computed each time from the stored embeddings and never saved
([ADR-0022](adr/0022-link-suggestions-are-computed-on-demand-from-existing-embeddings-nothing-stored.md)).

Item URLs use handles (`/projects/acme/i/m42`), so they stay valid and are safe to paste into chat or an ADR.

## 4a. Skills

A **skill** tells an agent how to do one kind of task: write release notes, review a migration, follow the house style. It uses
the [Agent Skills](https://agentskills.io) format, kept as one document: no scripts or other files are attached.

**Skills** in the project navigation (after Library) lists the project's own skills; **New skill** opens the editor, which has
two fields besides the title and the body:

- **Name**: 1 to 64 characters, lower-case letters, digits and single hyphens, with no hyphen at the start or end
  (`release-notes`). It is checked as you type. It follows the title until you type one yourself. A name is unique among the
  project's skills that are not archived; a taken name is refused with a message on the field. Archive a skill to free its name.
- **Description**: 1 to 1,024 characters, with a counter. Say what the skill does and when to use it: agents pick a skill by
  this text alone, and read the body only when the description fits their task.

The body is the instructions themselves, in Markdown.

**Who may write.** Exactly the people who may write the library, in the web UI only: instance admins, project admins and
members with the library editor flag; in the shared space, instance admins and shared editors. Agents, tokens and the CLI can
never create or change a skill (`read_only_space`), whatever their role, and every role can read them. Like a library page, a
skill has no status, pin or verify, is active or archived, never goes stale or expires, is not mirrored from the repository
and is not in the review queue. It links like a library page (a skill and a library page may also be marked as conflicting with
each other). History and **Restore this version** work as for other items and bring back the name and description too.

### Required and optional shared skills

Skills of the whole organisation live in the shared space (**Shared knowledge, Skills**, `/shared/skills`, handles `S:K2`).
Each one is one of two kinds, set with the **Required in every project** switch in its editor:

- **Required** (switch on): agents of every project are given the skill. A project cannot switch it off.
- **Optional** (switch off, the default): agents get it only in the projects that switched it on.

The list under `/shared/skills` marks each skill as required or optional, and so does the skill's page.

In a project, the Skills page has a **Shared skills** block under the project's own skills:

- A required skill shows as **Always on**, locked.
- An optional skill has a switch, **On** or **Off**. A **project admin** (or instance admin) flips it; everyone else sees the
  state but cannot change it. The change applies to that project only and reaches its agents within about a minute.
- If the project has its own skill with the same name, the project's skill wins: the shared one is shown as replaced, with a
  link to the project skill.

What a project's agents receive is therefore: the project's own skills, every required shared skill, and the optional shared
skills the project switched on. A project's own skills are always on in that project; they have no required or optional
setting.

Renaming a shared skill keeps it switched on in the projects that had it on. Archiving or deleting a shared skill switches it
off everywhere; a new shared skill that later takes the same name is on again in the projects that had the old one on.

**How agents get them.** Agents with MCP skills support (for example a recent Claude Code) list the skills themselves, as
`spoor:<name>`. All other agents see one line per skill in their digest (handle, name, description) and read the body when
the description fits; **Preview digest** on the dashboard shows that section. The digest gives skills a small share of its
budget, so with many skills only the first few get a line and the rest are found by search: keep descriptions short and the
list focused. A shared skill that is off for a project is not offered to its agents and does not come up in their searches.

## 5. The map

**Map** (project navigation, after Skills) draws a project's items as nodes and their links as arrows: `/projects/<slug>/graph`,
and `/shared/graph` for the shared space. Every role can open it. The map itself only reads; you link items from its side card
([ADR-0021](adr/0021-graph-view-one-project-wide-graph-endpoint-rendered-as-d3-force-svg-with-focus.md)).

- **What is drawn**: the project's items that pass the filters, and the links between them of the seven kinds (`refines`,
  `supports`, `depends_on`, `conflicts_with`, `supersedes`, `drafted_from`, wikilinks). Anchors are not links. An item outside the
  filters, or in another space (a shared item seen from a project, a project item seen from the shared space), appears as a
  **ghost** with a dashed outline when a link joins it to a drawn item; links between two ghosts are not drawn and the rest of the
  shared space is not loaded. A `[[ref]]` to an item that does not exist yet is a hollow node labelled `[[ref]]`. On the shared map,
  links from projects show only for projects you are a member of (instance admins see all).
- **Filters** (above the map): checkbox groups for **Spaces** (all), **Lifecycle** (active and stale) and **Link kinds** (all); the
  last ticked box of a group cannot be unticked. **Include superseded and deprecated** (off by default), **Unlinked only**, and
  **Highlight**, a text box that outlines matching items and dims the rest without hiding anything. **Reset filters** shows when
  something is filtered; it keeps the focus, depth and view.
- **The URL holds the view**, so a pasted link shows the same map. Keys: `spaces`, `kinds`, `lifecycle` (comma lists, for example
  `?spaces=memories,decisions`), `superseded=1`, `unlinked=1`, `q` (the highlight), `focus` (a handle), `depth=1` (2 is the
  default), `view=list`. Defaults are left out; unknown values fall back to the default.
- **Unlinked only** shows the items that have no link under the current filters (a `[[ref]]` to nothing counts as a link). The
  server picks them before the size cap, so the result is right on a large project. It works on the whole-project map only: in a
  neighbourhood the box is disabled with the hint "Whole project only". When there is nothing to show: **No items without links**.
- **Status line**: `N items · M links · K items without links · J dangling references`, plus the number of matches while you
  highlight and `updating…` while it reloads. The without-links and dangling counts cover the whole filtered project before the cap,
  so they can be larger than what is drawn.
- **Size cap**: a map shows at most 1,500 items. Above that, **The map is cut short** ("Showing 1,500 of N items") asks you to
  narrow the spaces, link kinds or lifecycle, or to focus on one item. Items of the project are kept before ghosts, then pinned
  items, items with more links and recently updated items.
- **Focus mode** (`?focus=m12&depth=2`) shows one item's neighbourhood: the items up to 1 or 2 links away, in either direction. A
  strip reads "Neighbourhood of m12" with a Depth choice (1 hop, 2 hops) and **Show whole project**. You get there from **Open in
  map** on an item page or **Focus here** on the side card, which opens the item's card too. Ghosts are shown but not walked
  through, and the focused item is always shown, even when the filters would hide it.
- **Legend** (open below the map) explains every mark in text. Shapes give the space, so colour is never the only cue: memories
  are circles, decisions diamonds, docs squares, library pages hexagons, skills triangles. Bigger nodes have more links. Dashed outline: a ghost.
  Hollow and labelled `[[ref]]`: a link to nothing. Outer ring: pinned. Faded: stale (archived more so). `~` after a handle:
  agent-written, not yet reviewed. Links: `refines`, `supports` and `depends_on` are solid lines in their own colours,
  `conflicts_with` has arrows at both ends, `supersedes` is dashed, `drafted_from` dotted, wikilinks thin and muted.
- **Moving around**: drag the empty canvas to pan (a press on a node never pans), turn the mouse wheel to zoom around the pointer,
  or use **Zoom in**, **Zoom out** and **Fit to screen** at the top right. A click on the empty background closes the card; a drag
  keeps it open.

**Side card.** Click a node, or Tab to it and press Enter or Space. The card shows the handle and title, the badges, where the item
lives (for example "in the shared space"), its number of links (outgoing, incoming) and its links grouped by kind with the item
page's labels (Refines and Refined by, Supports and Supported by, and so on); each linked item is a button that selects it on the
map. Actions: **Open item**, **Focus here**, and for people who can relate items **Add relation** (**Add link** on a library page),
the same dialog as on the item page. **Suggested links** in the card work as on the item page: pick a kind and press **Link**, and
the map, the links and the suggestions refresh. A shared ghost on a project map opens in the shared space and has no suggestions
or write actions there. A `[[ref]]` node says "No item has this reference yet." and offers the item that resolves it: **Create it as a library page** when a library page or skill links there (for people who may edit the library), otherwise **Create it as a doc** for editors. Close
the card with **Close details** or Escape (focus returns to the node). There is no drag-to-link, and links are removed on the item
page.

**List view and keyboard.** **Map** and **List** in the page header switch views (`view=list`). The list has two tables: **Nodes on
the map** (item, space, number of links, state, and **Details**, which opens the card) and **Links** (from, kind, to); matching rows
are marked while you highlight. On the map every node is a focusable button whose name says its handle, title, space, state and
number of links. While focus is in the map, the arrow keys pan, `+` or `=` zooms in, `-` zooms out and `0` fits the map to the
screen. A **Show the map as a list** button appears when you Tab into the map. Links on the map are drawn for the eye only; the
card and the list carry the same information as text.

## 6. Item lifecycle: active, stale, archived

Lifecycle is separate from status. Library pages and skills are only active or archived and are never stale. Every project has three settings (project Settings, defaults in brackets): `stale_days` (30),
`archive_days` (90) and `observation_days` (7).

1. **Active**: in the digest, in search.
2. **Stale**: a memory that was not verified, edited or used for `stale_days` leaves the digest, stays searchable (marked "stale")
   and appears in the **review queue**. Pinned items never go stale. *Verify*, *Pin* or *edit* makes it active again; merely
   reading does not.
3. **Archived**: a stale memory is archived after another `archive_days`, but only if it has not been used in the last `stale_days`
   (a stale memory that agents still fetch stays in the queue). An observation is archived the moment it expires (it also vanishes
   from reads immediately). A human can archive anything by hand. Archived items are hidden unless you ask, and only humans restore
   them (an expired observation must first be **promoted to a fact**).
4. **Deleted**: only a project admin (or, in the shared space, an instance admin or shared editor) can hard-delete, with a
   confirmation that asks you to type the handle. Nothing else ever deletes. Decisions and docs never expire; they are superseded.

The cleanup runs hourly; changed day counts apply at the next run.

### Review queue

`Review` in the project navigation has six tabs with counts:

| tab | what is in it | actions |
|---|---|---|
| Stale | memories gone stale, with days left before auto-archive and a "used since stale" badge | Verify, Edit, Supersede (pick or write the replacement), Archive now, Delete |
| Recently archived | the last 30 days, with the reason (`stale`, `expired`, `manual`) | Restore (promote first for `expired`), Delete |
| Observations expiring | those expiring within 48 hours | Promote to fact, Archive now |
| Conflicts | pairs of memories linked `conflicts_with`, side by side | Keep A, Keep B (supersedes the other), Remove relation, Verify both |
| Possible duplicates | pairs where a new memory or doc was saved although a similar item with the same values exists (never library pages or skills: their author only gets the warning on save), with both sides, their age and the similarity | Keep new, Keep existing (supersedes the other; memories only), Not a duplicate (removes the pair for good) |
| Push conflicts | mirrored ADRs or docs whose repository push was refused because you edited them here | shows the terminal command to force the push, and a link to the history |

Tick rows for bulk Verify or Archive now. Viewers see the queue without actions. A possible duplicate also leaves the tab
when either item is archived, superseded or deleted.

## 7. Editing and history

**New** (in a space list) or **Edit** (on an item) opens the editor: fields for title, type and confidence (memories), status and
date (decisions), name and description (skills, [section 4a](#4a-skills)), tags, anchors (one per line) and slug (only at creation), then a CodeMirror Markdown editor with live preview
(Write and Preview toggle on small screens). Leaving with unsaved changes asks first and can keep a draft in your browser. Creating a
memory or doc that closely resembles an existing one shows a "similar item exists" warning (not when the two state different numbers
or identifiers, such as `60` and `600`); you can tick "Skip the duplicate check". If you save anyway, the pair is listed under
Review, Possible duplicates.

Saves always carry the revision you started from. If an agent or colleague saved in between you get the **conflict dialog**, never a
silent overwrite: Compare shows a diff, Keep editing keeps your text, "Save my version over rN" re-sends only the fields you changed
on top of their revision, Discard mine reloads.

Every content change is a new revision (pin, verify and lifecycle changes are not). **History** lists revisions with who, from
where (`web`, `mcp`, `cli`, `import`) and when, and shows a diff against any older revision (line or word level, with frontmatter
changes). **Restore this version** loads an old snapshot into the editor; saving creates a new revision. Revisions disappear only
when a human hard-deletes the item.

**Secrets.** Spoor looks for credentials when an item is saved: tokens and API keys (GitHub, AWS, Slack, OpenAI, Anthropic,
Stripe, Google, npm, Spoor), private keys, JWTs and URLs with a password. By default an agent's write is refused and yours is
saved with a warning ("Saved, but body looks like it holds a GitHub token"); edit the item, remove the value and write where
the secret lives instead. A project admin changes this under **Settings**, **Secret guard** (`write_guard.secrets`): the
default, block agent and web writes, save and flag, or off. A push from a repository and a zip import are never refused, only
flagged. Each refused or flagged write is in the project's audit log (`item.secret_guard`) with the kind of secret and the
field, never the value.

**Mirrored items** (ADRs and docs pushed from a repository, badge `mirrors docs/adr/0007-x.md`): you may edit them here, but the
edit stays in Spoor and the repository file is not changed. The next push from the repo is refused (a push conflict) until a human
forces it. Agents cannot edit mirrored items through MCP.

**Supersede** (memories): replace a wrong or outdated memory with a new one (written inline or picked); the old one is marked
`superseded` and links to its replacement. For ADRs, supersede happens in the new ADR file (`supersedes:` in its frontmatter).
An item has one replacement. If someone else superseded it first, the dialog says which item replaced it; open that one and
edit or supersede it instead.

## 8. Tokens and device approval

Agents authenticate with bearer tokens, per project. **Tokens** (project navigation) lists them with kind, origin (`device login` or
`web`), role cap, last used, expiry. **New token**: a name, a kind (a user token acts as you with your live role, optionally
read-only; project admins can also make a **service token** for CI and bots, role editor or viewer, viewer preselected) and an
optional expiry. The secret is shown once, with a copy button and a checkbox you must tick before closing. Revoke any time. Admins
see all tokens of the project; everyone sees their own.

**Device approval** is how `spoor login` gets a token without pasting. The command prints a URL and an 8-letter code. Open
`/device`, sign in, type the code and check what the page shows: the project, the requesting address, the code's age and the
self-reported client name (unverified). Then **Approve read-only** (the token can only read; the default focus), **Approve** (the token
follows your role) or **Deny**. Only approve codes you started yourself. Codes last 10 minutes and are single use; device tokens
expire after 90 days. The page does not accept a code from a link, on purpose.

## 9. Admin pages (instance admins)

- **Projects**: every project with counts and review total, its embedding model (marked **pinned** when the project's
  settings name the model) and its embedding state (**ok**, or the same state as on the project cards); create a project.
  Opened from a model on the **Embedding** page, the list shows only the projects that use that model (Show all clears it).
- **Users**: search, make someone instance admin or shared editor, disable, delete (type the email), **Create reset invite**
  (optionally revoking their API tokens). The last admin cannot be removed. The **2FA** column shows who has two-factor
  authentication on. **Remove 2FA** is for somebody who lost their device and has no recovery code: it removes their app, passkeys and
  recovery codes and ends their sessions, and asks for your own password and second step. If somebody else may know their password, also
  send a reset invite. For your own account use the account page. Above the list you choose whether two-factor authentication is
  **Optional**, **Required for instance admins** or **Required for everyone**; to require it you need it on your own account first, and lowering it
  asks for your password and second step again. Users without it can then reach only its setup, from their next click. Tell them beforehand.
- **Invites**: create a link with optional email, project roles, flags and expiry (default 7 days); copy it, it is shown once; revoke
  open ones. Project admins invite from their project's Members page, for their own project only.
- **Status**: what the deployment runs and holds right now: version, embedding model, record counts, database, runtime.
  The **Embedding** card lists every enabled model with its state and how many chunks are pending, due and parked; a failing
  model shows the error kind (hover for the message) and until when it backs off. A warning lists what needs you: the default
  model cannot embed, projects name a model that is no longer enabled, a model backs off or changed on the Ollama server, or
  env settings conflict with a stored provider. Each Ollama server has its own card: reachable or not (with the error),
  version, when it was last checked, which models are present or missing, which are loaded, and a progress bar per download;
  **Check now** asks the server again. The chunks table has a **Parked** column.
  **Usage over time** opens the Usage page. When the operator has enabled it, this is also where you update Spoor
  ("Updating Spoor" below).
- **Usage**: what agents did over the last 14 days and how the host is doing. The counts are agent requests from the request log
  (MCP tool calls and CLI calls), not web UI use, by UTC day. You see totals, reads and writes per day, items and revisions
  written per day, and tables by project, operation and client. **Host resources** shows one small chart per metric (CPU,
  load, memory, event-loop delay, database size and connections, app pool, MCP sessions (open sessions of 2025-era clients only; current clients open none), pending embeddings) for the last
  24 hours or 14 days, with the current, lowest and highest value. A sample is taken every 5 minutes; with `SPOOR_JOBS=off`
  there are none. The page refreshes every minute.
- **Jobs**: the scheduler's jobs (`cleanup`, `embed-pending`, `reembed`, `purge-ephemeral`, `resource-sample`, `backup`, `exports`) with last run,
  status, last error, and **Run now**.
- **Backups**: make, schedule and restore backups of the whole instance (see below).
- **Instance audit**: user, invite, project, job, backup and restore events.

Project admins also have **Members** (add by email, change role, remove; the last project admin cannot be demoted), **Settings**
(name, cleanup days, digest budget and decision window, duplicate threshold 0.60 to 0.99, default 0.87, **Related items minimum similarity**
0.40 to 0.90, default 0.70 (the two defaults are 0.75 and 0.50 in a project that embeds with embeddinggemma; suggested links below it are hidden; it always acts at least 0.01 below the duplicate threshold, so
with threshold 0.85 a saved 0.90 acts as 0.84), **Refuse near-copies from** 0.80 to 1.0 or empty (off; on at 0.90 by default only
with embeddinggemma; agents then cannot save a reworded copy at or above it whose values agree, and it can not be lower than a
duplicate threshold you set), the **embedding model** (a list of every model an instance admin enabled, grouped by provider:
pick **Provider default** to follow that provider's default model, or a model to pin it; a remote model shows which
provider and what kind of server, a vendor service or a self-hosted one, will receive item text and search queries) with
a progress bar during a re-embed and notes on chunks waiting, chunks on hold and the last error (instance admins see the
message, others a short description), export and **Prepare Markdown zip** (below), import (a full Spoor export into an empty project; a zip of Markdown files into any project), and for
instance admins delete) and the project **Audit log** (who or which
agent changed what, via which channel, filterable).

### Backups and restore (instance admins)

**Admin, Backups** (`/admin/backups`) shows the backup directory, free space, the last good backup and when the next
scheduled one is due. If backups are unavailable it says why (no directory set, directory not writable, pg tools missing
or older than the database); ask whoever runs the server.

- **Back up now** starts a manual backup; it appears in the table when it is written and verified. Scheduled backups are
  **off** until you switch them on in the schedule form: a time of day in UTC and one to three tiers (every 24 h, 48 h or
  7 days, and how many to keep), prefilled with 3 daily and 2 weekly; the form shows how many backups it keeps in total.
  Manual backups, pinned ones, the newest verified one and the backup made before a restore or an update (14 days) are
  never deleted automatically.
- The table lists date, kind (auto, manual, pre-restore, pre-update), size, whether it was verified and whether it is pinned. **Pin** keeps
  one forever, **Verify** re-checks its files, **Delete** removes it. There is no download for the database file (it holds
  password hashes); ask the operator to copy the backup directory off the server.
- **Restore...** replaces the whole instance with that backup. Step 1 shows what the backup holds and the warnings (everything
  made since is lost, everyone is logged out; API tokens revoked or deleted since stay revoked, users disabled or deleted since
  stay or come back disabled, and newer passwords and everyone's two-factor settings are kept); step 2 asks you to type the phrase
  shown (`RESTORE 2026-11-20 03:00`) and your password; step 3 shows progress while the instance is in maintenance
  (every page says so) and sends you to the sign-in page when it is done. Spoor first makes a `pre-restore` backup, so a
  wrong restore can be undone by restoring that. It refuses when other Spoor containers use the database or when the backup is
  from a newer version.
- **Projects...** opens the projects stored in a backup. **Download Markdown** prepares a Markdown zip of the project as it was.
  **Restore as copy** makes a new project (`<slug>-r<date>`, marked "Restored copy, delete when done", you are its only
  member) to look at or copy from. **Overwrite** replaces the items of the live project with the backup's: type its slug and
  your password; members, tokens and settings stay, and a safety copy of the project as it is now is kept for 14 days by the
  server. The shared space cannot be overwritten, and a project the backup could not archive says "not restorable per
  project; use full restore".

### Updating Spoor (instance admins)

One-click update is optional and off until whoever runs the server enables it
([operations.md](operations.md), section 7). When it is on and a newer release is out, **Admin, Status** shows "Spoor
x.y.z is available" with the button **Update to x.y.z**. If the update cannot be done from the page, the notice says why
(for example the server is pinned to a fixed version, or the updater service is not running); that is for the operator
to fix.

- **Update now**, after a confirmation that lists what will happen. There is no password prompt: the button can only
  install the newest official release.
- Spoor downloads the new version while everyone keeps working, then goes into maintenance for a few minutes: it makes
  a full backup (kind `pre-update`, on Admin, Backups), restarts as the new version and checks that it is healthy.
  Agents are disconnected meanwhile and reconnect on their own; you stay signed in. If the backup fails, the update is
  cancelled and nothing changes.
- The dialog follows the four steps (Downloading, Backing up, Restarting, Checking) and cannot be closed while the
  update runs. Reloading the page, or opening it on another device, brings it back. Not getting an answer for a while is
  normal during the restart.
- **Now running x.y.z**: press **Reload** to get the new web interface. Tell CLI users to install the matching CLI
  (their next session says so too).
- **The update failed**: the previous version is running again; the dialog gives the reason and the name of the backup.
  If it adds "Before the next start on the host", pass that note to whoever runs the server before they run any
  `docker compose` command.
  Nothing else is needed unless the reason says so.
- **The update failed after the database was migrated**, or **Spoor has not come back**: this needs the operator, on the
  host. The dialog names the backup and links to the operations guide, which has the commands.

The last update, with its outcome, stays on the Status page ("Last update").

### Markdown zip

Project admins (and instance admins) find **Prepare Markdown zip** on project Settings, Data. It builds in the background
(the list refreshes every 5 seconds; at most three at a time) a zip `spoor-<slug>-markdown-<date>.zip` with a `README.md`
index (tables by space and type, inactive items listed separately) and one Markdown file per item in `memories/`,
`decisions/`, `docs/`, `library/` and `skills/`, without history. Download it when it says Ready; it is deleted after 24 hours.
Import it into any project like a folder of Markdown files.

## 10. Shared space

`Shared knowledge` (`/shared`) is the org-wide space, with the same five spaces (including a shared **Library**, handles `S:L3`, and shared **Skills**, handles `S:K2`, both written by instance admins and shared editors) and the same pages. Rules:

- Everyone who can sign in can read it, and every project token can read it (agents see it in digests and searches; handles carry
  an `S:` prefix, `S:d3`).
- Only humans write it, and only instance admins and users with the shared editor right. Every agent or CLI path refuses writes to
  it (`read_only_space`).
- It has no members or tokens. Project items may link to shared items, never the reverse; backlinks on a shared item show only links
  from projects you can see.
- Review actions, pinning, archiving and deleting work for the same writers. Settings and export or import there are for instance
  admins.
- A shared skill is required (on in every project) or optional (each project admin decides); see [Skills](#4a-skills).
- Use it for standards, glossaries and policies that apply across repositories; keep project facts in the project.
