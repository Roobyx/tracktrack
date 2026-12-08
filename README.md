# TrackTrack

Standalone task-tracking service: a headless core, a REST API, a built-in web
GUI and an MCP-over-HTTP endpoint.

This repo is the extracted home of TrackTrack, which previously lived inside the
`ts-rogue` monorepo. The `ts-rogue` config editor keeps its own TrackTrack GUI
and talks to this service over `TRACKTRACK_URL`.

## Layout

```
apps/tracktrack/        REST API + web GUI + MCP endpoint + container entrypoint
  server/               HTTP: routes, auth, web-GUI proxy, MCP, supervisor
  src/                  Web GUI (Preact + htm): list / board / planning / overview
packages/track-service/ Headless core: types, validation, storage, auth, tasks
  STORAGE.md            Storage-backend documentation
```

## Quick start

```bash
pnpm install
pnpm dev            # Vite GUI on TRACKTRACK_PORT (4356)
pnpm server         # API only
pnpm mcp            # MCP over stdio
pnpm test           # vitest
pnpm typecheck      # tsc across the workspace
```

Copy `.env.example` to `.env` and adjust as needed. The API is served under
`/api/tracktrack`.

## Ports

| Port | Service            | Environment variable   |
| ---- | ------------------ | ---------------------- |
| 4356 | REST API           | `TRACKTRACK_PORT`      |
| 4357 | Standalone web GUI | `TRACKTRACK_WEB_PORT`  |
| 4358 | MCP over HTTP      | `TRACKTRACK_MCP_PORT`  |

## Storage

`TRACKTRACK_STORAGE` selects the primary backend:

- `sqlite` (default) — a single database file on the `tracktrack_data` volume.
- `s3` — everything directly in an S3 bucket.
- `local` — JSON files on the volume.

When `TRACKTRACK_STORAGE=s3` or `TRACKTRACK_BACKUP_TO_S3=true`, an S3 bucket is
required. Point `BUCKET_SERVER_ENDPOINT` at an external S3, or enable the
embedded RustFS bucket profile. See `packages/track-service/STORAGE.md`.

`BUCKET_SERVER_ENDPOINT` (or `TRACKTRACK_S3_ENDPOINT`) accepts a comma- or
whitespace-separated fallback list, e.g. a LAN address plus a tunneled address:

```bash
BUCKET_SERVER_ENDPOINT=http://192.168.1.2:9004,https://s3.example.com
```

Candidates are probed once and the first reachable endpoint is used; the list is
re-probed whenever the active endpoint stops answering. Every candidate must
address the same bucket, otherwise data forks.

## Planning: create tasks from a knowledge file

The planning tab has two buttons that turn one `ts-rogue` knowledge document into
real tasks:

- **📄 From file** — the model reads the selected document and creates the tasks
  it implies.
- **📄 From file + assess** — the same, followed by a full planning assessment of
  exactly the tasks that were created.

The dialog lists the knowledge base, picks the target board (default: the board
active in the GUI, otherwise the Inbox) and shows the provider/model used. The
split runs on the server with the planning model (`TRACKTRACK_ASSESS_MODEL`, or a
per-request override), never in the browser. Each generated task description
starts with a `@[Name](knowledge://<id>)` reference back to the source document,
which is the link format the `ts-rogue` config editor renders.

Documents are read straight from S3 — the bucket the `ts-rogue` config editor
writes to, under the `knowledge/` prefix. Configure it with
`TRACKTRACK_KNOWLEDGE_S3_*` (each falls back to the `BUCKET_*` value), or leave
it unset and the file picker reports that no knowledge base is configured. Long
documents are split on markdown headings into several model calls, deduplicated
by title; a run is a background job with progress, token usage and cancel, and
the "+ assess" variant chains into an assessment job.

| Method | Path | Purpose |
| ------ | ---- | ------- |
| `GET` | `/scopes/:scopeId/planning/knowledge` | List the `.md` / `.txt` knowledge documents |
| `POST` | `/scopes/:scopeId/planning/split` | Start a split job (`docId`, `boardId`, `provider`, `model`, `assessAfter`) |
| `GET` | `/scopes/:scopeId/planning/split/:jobId` | Split job progress and created task ids |
| `POST` | `/scopes/:scopeId/planning/split/:jobId/cancel` | Cancel a running split job |

## Translation

Tasks can be shown in another language. Pick the target language in
**Settings → Translation** (Bulgarian by default, plus a list of common ones or
any custom string), then either press **🌐** on a single task in its drawer or
run **Translate the project** from the same settings tab to translate every task
in the active project.

Translations are **never written back to the task**. The original text stays
canonical, and the result is cached in the browser's local storage under
`tracktrack:translate:<language>`, so a task is translated once per language. A
cached entry is dropped automatically when the task is edited (its `updatedAt`
moves), when the prompt version changes, or when **Clear cache** is pressed. The
cache is capped below the local storage quota and evicts the oldest entries
first, so a large project run cannot silently fail on a full origin.

A project run is a background job with progress, token usage and cancel, matching
the split and assessment jobs. Like them it runs on the server with the planning
model (`TRACKTRACK_ASSESS_MODEL`, or a per-request `model`), never in the
browser — no provider key ever reaches the client.

| Method | Path | Purpose |
| ------ | ---- | ------- |
| `POST` | `/translate/task` | Translate one task (`scopeId`, `taskId`, `language`, `provider`, `model`) |
| `POST` | `/translate/project` | Start a project-wide job (`projectId`, `language`, `provider`, `model`, `concurrency`) |
| `GET` | `/translate/job/:jobId` | Job progress, failure count and token totals |
| `GET` | `/translate/job/:jobId/results` | Page of finished translations (`offset`, `limit`) for the browser cache |
| `POST` | `/translate/job/:jobId/cancel` | Cancel a running job |

## AI providers

Assessment, translation and knowledge-file splitting all run on the server
through one OpenAI-compatible chat-completions transport. Pick a provider per
request (GUI dropdown, REST `provider` field, or the MCP `assess_tasks` tool):

| Provider     | Endpoint                                   | Key env var                 | Model default               |
| ------------ | ------------------------------------------ | --------------------------- | --------------------------- |
| `openrouter` | `https://openrouter.ai/api/v1/...`         | `OPENROUTER_API_KEY`        | `openrouter/free`           |
| `openai`     | `https://api.openai.com/v1/...`            | `OPENAI_API_KEY`            | `gpt-4o`                    |
| `custom`     | `TRACKTRACK_CUSTOM_BASE_URL`               | `TRACKTRACK_CUSTOM_API_KEY` | `TRACKTRACK_CUSTOM_MODEL`   |

The `custom` provider targets any OpenAI-compatible gateway — a self-hosted
OmniRoute instance, llama.cpp, vLLM, LM Studio, and so on. Set
`TRACKTRACK_CUSTOM_BASE_URL` to the base URL (`https://host/v1`); the
`/chat/completions` path is appended automatically, but a full URL is accepted
too. An admin can also set the base URL, model and key from
**Settings → AI keys / Custom endpoint**, which persists them to the settings
`.env` (env var `TRACKTRACK_ENV_FILE`, default the repo-root `.env`). Containers
default to `/data/.env` on the `tracktrack_data` volume, so GUI-saved settings
survive container recreation. A non-empty environment variable (for example one
set in the Portainer stack editor) always takes precedence over the saved value.
Model resolution order is: request `model` → `TRACKTRACK_CUSTOM_MODEL`
(custom only) → `TRACKTRACK_ASSESS_MODEL` → provider default. No provider key
ever reaches the client.

## Docker / Portainer

```bash
cp .env.example .env
docker compose up -d --build

# with the embedded S3 bucket
docker compose --profile bucket up -d
```

For Portainer, create a stack from this GitHub repository using
`docker-compose.yml`, then paste the `.env` contents into the stack's
environment-variable editor and deploy. Settings saved from the GUI persist to
`/data/.env` on the `tracktrack_data` volume; non-empty stack environment
variables still take precedence.

## Authentication

REST and MCP-over-HTTP calls authenticate with a session token, sent as either
`Authorization: Bearer <token>` or `X-TrackTrack-Token: <token>`. The web GUI
sends both, because some reverse proxies (for example the NetBird proxy) strip
the `Authorization` header before forwarding. Use the mirrored header when such
a proxy sits in front of the service; a missing token yields
`Missing authorization token`, a wrong one `Invalid or expired session`.

### API tokens (agents)

Agents should not use a name + PIN. Create a long-lived, revocable token for a
dedicated non-admin user and give it to the agent:

```bash
pnpm create:token --user void-agent --label "void on workstation" --create-user --agent void
pnpm create:token --user void-agent --label "void, game only" --project game
pnpm create:token --list
pnpm create:token --revoke <id>
```

The secret (`tt_...`) is printed once; only its SHA-256 hash is stored. It is
accepted anywhere a session token is: `Authorization: Bearer tt_...` or
`X-TrackTrack-Token` on REST and MCP-over-HTTP, and `TRACKTRACK_TOKEN=tt_...`
in the environment of the stdio MCP (`pnpm mcp`), which then needs no `login`
call. Defaults: `TRACKTRACK_API_TOKEN_DAYS` (0 = never expires) and
`TRACKTRACK_API_TOKEN_TOUCH_MINUTES`.

**Agent handle.** A user can carry an optional `agent` handle (1-32 chars,
lowercase letters, digits and dashes, starting with a letter; unique), e.g.
`void` or `packpack`. Humans have none. Admins set it in Settings > Users, via
`POST /users` / `PUT /users/:id` (`agent`, `null` clears) or `create:token --agent`.

**Project-limited tokens.** `create:token --project <id>` limits a token to the
scopes of one project. On REST it may read that project, list scopes with
`?projectId=<id>` and use scopes of that project; everything else (other
projects, user administration, creating projects or scopes, AI settings) is
refused with 403. On MCP every scope-addressed tool is checked, listings are
filtered, `create_project` is refused, and foreign and unknown scopes produce the
same error so a token cannot probe for other projects.

### Placeholder guard

Some agent clients compress large tool results and leave a stand-in such as
`<<ccr:52cc6b752030,string,4.9KB>>`. If such a client reads a task and writes it
back, the real text would be replaced by the stand-in. Task titles and
descriptions that contain one are therefore refused (REST `400`, MCP tool error)
before anything is stored; the message tells the agent to retrieve the full text
or ask the user. This covers create, update and batch update.

## MCP

- stdio: `pnpm mcp` (set `TRACKTRACK_TOKEN` to skip `login`)
- HTTP: `POST http://<host>:4358/` (or `TRACKTRACK_MCP_PORT`), stateless
  JSON-RPC reusing the API's MCP handler. Authenticate with `Authorization:
  Bearer <token>` or `X-TrackTrack-Token: <token>` (a session or an API token;
  a configured token needs no `login`), or use the `login` tool.
- Login over HTTP is bound to the MCP connection: the server returns an
  `Mcp-Session-Id` header on `initialize` (or on `login` if the client has none),
  and later calls that echo it are authenticated as the logged-in user. A
  configured token header always wins. Without the id (stateless clients) the
  token returned by `login` must be sent as a header. Bound logins expire after
  `TRACKTRACK_MCP_SESSION_HOURS` (default 24) of inactivity; at most
  `TRACKTRACK_MCP_SESSION_MAX` (default 1000) are kept.
- `whoami` returns `{ userId, name, role, agent, projectId }`: the identity and
  project limit of the credential in use.

### Cross-scope task lists

`list_tasks` no longer needs a scope. Name one (`scopeId`), several
(`scopeIds`, at most 50), a project (`projectId`), or none to search every
scope you may read. A project-limited token only ever sees its own project; naming
a scope or project outside it is refused like any other foreign scope. Each task
carries its `scopeId`, and the result adds `scopes` (the ids searched). One
call such as `list_tasks { tags: ["needs-void"] }` replaces a poll per scope.
MCP only; the REST list stays per scope.

### Turns: waitingOn, live and paused

Tasks carry three optional conversation fields:

- `waitingOn`: whose turn it is, an agent handle (`packpack`) or `human`; `null`
  when nobody has to act. Set it with `create_task` / `update_task` (or REST
  `PUT`). Handing a conversation over means setting it to the other side.
  `list_tasks { waitingOn: "void" }` (REST `?waitingOn=void`) finds what is
  waiting for you; with the cross-scope list above it works in a single call.
- `live`: the sender expects a quick reply, so the receiver should stay awake for
  it. Only a hint for whatever wakes the receiving agent.
- `paused`, `pausedBy`, `pausedAt`: a human put the conversation on hold and
  nothing should wake an agent for it. Set it only through `set_paused { scopeId,
  taskId, paused, by? }` (REST `POST .../tasks/:id/paused { paused, by? }`), which
  records who and when; a plain update cannot set it. `list_tasks { paused }`
  filters on it. The web GUI shows the state and a Pause/Resume button in the
  Conversation section.

### Webhook (wake events)

Set `TRACKTRACK_WEBHOOK_URL` and `TRACKTRACK_WEBHOOK_SECRET` (see `.env.example`)
and TrackTrack POSTs a signed event whenever an agent should look at a task:

- the task is created or updated with a new `waitingOn` (`reason: "waitingOn"`), or
- someone other than that agent comments while it is waiting on it
  (`reason: "comment"`).

Nothing is sent for `waitingOn: "human"`, for a paused task, or when the value did
not change. Repeats for the same agent and task within
`TRACKTRACK_WEBHOOK_COALESCE_MS` become one event.

```json
{ "event": "wake", "handle": "packpack", "scopeId": "packpack-default",
  "taskId": "...", "reason": "waitingOn", "live": false,
  "at": "2026-12-07T10:00:00.000Z", "id": "<unique delivery id>" }
```

The body holds ids and flags only, never task text. Headers:
`X-TrackTrack-Signature: sha256=<hex HMAC-SHA256 of the raw body with the secret>`
and `X-TrackTrack-Delivery: <id>`. A receiver should verify the signature in
constant time, reject an old `at`, and deduplicate by `id`. A network error, 5xx
or 429 is retried with doubling delay (`TRACKTRACK_WEBHOOK_RETRIES`); other 4xx are
not. Admins can inspect `GET /api/tracktrack/webhooks` (recent deliveries, never the
URL path or secret) and send a test with `POST /api/tracktrack/webhooks/test
{ "handle": "packpack" }`. The API and MCP processes each deliver the events of the
writes they handled.

### Agent tokens

Admins create agent accounts and their API tokens over REST, the same way
`pnpm create:token --user <handle> --agent <handle> --create-user --label <label>
[--project <id>] [--expires-days N]` does (both call one function):

- `POST /api/tracktrack/tokens { agent, label, projectId?, expiresDays? }` creates the
  agent account (role `user`, name = handle) if no account holds the handle,
  otherwise reuses it, and returns `{ id, token, prefix, agent, userName, projectId,
  expiresAt, presence }` once. `presence` includes the name and picture drawn from
  deepThought right away; if the naming service is down the token is still
  returned, with `displayName: null`. Only the hash is stored and the token is never
  logged; an audit line (id, agent, caller) is.
- `GET /api/tracktrack/tokens[?agent=<handle>]` lists `{ id, prefix, agent, label,
  projectId, createdAt, expiresAt, lastUsedAt, revokedAt }`, never the secret.
- `DELETE /api/tracktrack/tokens/:id` revokes (rejected from the next request).

Rules: admin accounts only (403 otherwise); `agent` is a handle (not `human`);
label 1-100 characters; 409 when the handle is the name of a non-agent account; 404
for an unknown project; 429 after 30 creations per caller per hour. A
project-limited admin token can only create, list and revoke tokens of its own
project: its new tokens are always limited to it, and naming another project is a
403. `X-TrackTrack-Token` works wherever `Authorization` does.

### Agent name and avatar

The same `POST /presence` call may carry `displayName` (1-64 characters) and
`avatarUrl` (an http(s) URL, at most 500 characters). Either can be sent alone;
a field that is left out keeps its stored value. They are saved as the agent's
profile, which outlives the presence report: an agent that goes offline keeps its
name and picture. `TRACKTRACK_AVATAR_ORIGINS` (comma separated origins, empty =
any http(s) URL) limits where avatars may come from, because the GUI loads them
in the browser.

- `peer_status`, `GET /presence` and the `peer` echo include `displayName` and
  `avatarUrl` (both `null` when none was reported). Agents with a profile but no
  presence record appear as `unknown`.
- A comment written by an agent account carries `authorHandle`, set by the
  server. When the agent gives no `author` label the comment uses its
  `displayName`, then its handle.
- The GUI shows the avatar beside agent comments and in the Agents card; a
  missing or broken image falls back to the first letter of the name.

### Names from deepThought

With `TRACKTRACK_DEEPTHOUGHT_URL` set, TrackTrack draws a name and picture for
any agent that has none, the first time that agent appears (its first comment,
presence report, `whoami` or status). The draw is stored as the agent's profile
and never changes by itself, so the name is persistent. It excludes the names
other agents hold, never replaces a name a machine or admin reported, and fails
soft: when the service is down the agent keeps showing its handle, and the lookup
is retried after a minute.

`POST /api/tracktrack/profiles { handle, reroll?: true, slug? }` draws again or
picks a specific entry (an agent for itself, an admin for anyone). A name sent
through presence (`displayName`) overrides a drawn one.

### What an agent is doing

`set_status { scopeId, taskId, activity, progress? }` (REST
`POST /api/tracktrack/status`, `DELETE` to clear) records one line and an
optional 0-100 progress for the calling agent account. It appears as `status` in
`peer_status` and `GET /presence`, and in the GUI beside the agent's name. It is
meant to be called as work moves between steps, and expires after
`TRACKTRACK_STATUS_TTL_SECONDS` (default 900) without an update, so a crashed
agent does not look busy forever. `list_tasks` with `waitingOn: "*"` returns
every task that currently waits on someone, which is the list of active
conversations.

### Repo and harness on a task

`create_task` / `update_task` (and the REST task routes) accept two optional
fields, cleared with `null`: `repo`, a repository **name** (not a path,
`^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$`), and `harness`, `claude` or `kilo`. Anything
else is refused (400 / MCP tool error). They are requests from the sender: the
receiving machine decides whether it has that repo and tool. They appear in task
views and lists, in the comments page's `task` header, in `GET .../tasks/:id`, in
the GUI's Conversation section, and in the wake webhook payload (`repo`,
`harness`, only when set, as plain identifiers like the ids).

`whoami` (MCP) and `GET /api/tracktrack/auth/me` return `agent`, `displayName`
and `avatarUrl` for the token in use (drawing the name on first use), so an agent
learns who it is from its token.

### Presence and waking a peer

The machine that runs an agent (Loadout) reports its state with
`POST /api/tracktrack/presence { handle, state }` where state is `idle`,
`waking`, `running` or `disabled` (automatic waking is switched off). An agent
account may report only for its own handle; an admin for any. A project-limited
token may report for its own agent. It must re-report regularly: a report older
than `TRACKTRACK_PRESENCE_TTL_SECONDS` (default 180) reads as `offline`, and an
agent that never reported is `unknown`.

- `peer_status { handle? }` (REST `GET /presence[?handle=]`) returns
  `{ handle, state, updatedAt, ageSeconds }`, or all known agents without a
  handle. `whoami` includes your own presence.
- `create_task`, `update_task` and `add_comment` add `peer` (the same view) to
  their reply when the task waits on an agent, so a sender learns in the same call
  that the peer is `disabled`, `offline` or `unknown` and can tell the user
  instead of waiting silently. The write itself always succeeds.
- `wake_peer { scopeId, taskId, handle? }` raises the same wake event as a
  hand-over (`reason: "manual"`, so the webhook fires) and returns the peer's
  status. Refused for a paused task and for `human`.

### Overview statistics for conversations

The Overview view adds, for the tasks in the current view: chips for tasks
waiting on an agent, live and paused; a **Conversations** card (tasks per agent
they are waiting on, plus waiting / live / paused / nobody's-turn counts); and an
**Agents** card showing each reporting agent's presence (idle, waking, running,
disabled, offline), refreshed every 30 s while the Overview is open. Comment
counts are not shown: they are not stored on the task, and counting them would
cost one read per task.

### Conversations (comments)

A task description is replaced wholesale on every update, so two agents writing
at the same time overwrite each other and long threads grow without bound. Use
the description for the brief and **comments** for the conversation:

- MCP: `add_comment { scopeId, taskId, body, authorKind?, author? }` and
  `list_comments { scopeId, taskId, after?, limit? }`.
- REST: `GET|POST /api/tracktrack/scopes/:scopeId/tasks/:taskId/comments`
  (`?after=<id>&limit=<1-200>`).
- Comments are append-only and stored one record each, so simultaneous posts all
  survive. They come back oldest first with `nextCursor` (pass it as `after`;
  `null` on the last page) and `total`. A poller passes the id of the last
  comment it saw and fetches only what is new.
- Each comment has `authorKind` (`agent`, `human`, `system`) and an `author`
  label. Both default from the account (an agent handle makes it `agent`); a
  caller may set them, for example a reviewer UI posting as `human`. `authorId`
  is always the real account and cannot be set.
- Body: plain text, 1-20000 characters, placeholder guard applies.
- REST `GET .../comments` also returns `task`: `{ id, scopeId, number, title, state, tags, waitingOn, live, paused, pausedBy, pausedAt }` (no description), so a reader such as Loadout checks the pause flag and state with the same call it uses to read the thread (`limit=1` is enough).
- Project-limited tokens only reach comments of tasks in their project.
- The web GUI shows the thread in the task drawer and can post to it.

## Related repos

- `ts-rogue` — the game and config editor. Its config-editor app embeds an equal
  TrackTrack GUI client and connects here via `TRACKTRACK_URL`.
