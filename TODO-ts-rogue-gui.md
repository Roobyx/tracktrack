# TODO for the ts-rogue config-editor GUI (TrackTrack parity)

Written from the TrackTrack repo; the config-editor (`ts-rogue/apps/config-editor`)
was NOT edited. Apply these so both GUIs stay equal (see AGENTS.md, "GUI Parity").

## Change 1: MCP auth, agent handle, project-limited tokens (app 0.19.1)

REST contract change, backward compatible:

- `GET /users`, `POST /users`, `GET|PUT /users/:id` now return `agent`
  (`string | null`) on every user.
- `POST /users` and `PUT /users/:id` accept `agent`: a handle of 1-32 chars
  (lowercase letters, digits, dashes, starting with a letter; input is trimmed
  and lowercased) or `null` to clear it. A handle already used by another user
  returns `409` with `Agent handle "x" is already used by another user`.
  Invalid handles return `400` with an `agent: ...` message.

Needed in `apps/config-editor/src/api.ts`:

- `tracktrackGetUsers` return type and the inline type in its `tracktrackRequest`
  call: add `agent: string | null`.
- `tracktrackCreateUser` data: add `agent?: string | null`; widen the returned
  user type with `agent`.
- Add `tracktrackUpdateUser(id, { name?, pin?, role?, agent? })` (`PUT /users/:id`)
  if the editor lacks it.

Needed in the config-editor users UI (wherever the users table/form is):

- "Agent handle (optional)" input in the add-user form and an editable
  "Agent" column in the table (empty = human), mirroring TrackTrack's own
  Settings > Users (`apps/tracktrack/src/components/SettingsPage.tsx`,
  `UsersSection`). Show the 409 message when the handle is taken.

No GUI is needed for API tokens yet (CLI only: `pnpm create:token`, with
`--agent` and `--project`). A token-management GUI is planned for both GUIs.

## Change 2: comments (app 0.20.0, track-service 0.12.0)

New REST endpoints, backward compatible (existing task shape is unchanged):

- `GET /scopes/:scopeId/tasks/:taskId/comments?after=<id>&limit=<1-200>` returns
  `{ comments, nextCursor, total }`; `POST` with `{ body, authorKind?, author? }`
  returns `{ comment }`. Comment: `{ id, scopeId, taskId, authorId, authorKind
  ('agent'|'human'|'system'), author, body, createdAt }`.

Needed in the config-editor: `tracktrackGetComments` / `tracktrackAddComment` in
`api.ts` and a Conversation section in the task drawer (see
`apps/tracktrack/src/components/TaskComments.tsx`: oldest first, poll every 5 s
while open, author-kind styling, a send box).

## Change 3: cross-scope list_tasks (app 0.20.1)

MCP only; no REST or GUI change is required. `list_tasks` accepts `scopeIds`,
`projectId` or no scope at all, and returns `{ tasks, scopes }`.

## Change 4: waitingOn, live, paused (app 0.20.2, track-service 0.12.1)

Task gains optional `waitingOn` (agent handle | "human" | null), `live` (bool),
`paused`, `pausedBy`, `pausedAt`. `PUT /tasks/:id` and `POST /tasks` accept
`waitingOn` and `live`; `POST /tasks/:id/paused { paused, by? }` sets the pause;
`GET /tasks?waitingOn=<h>&paused=true|false` filters.

Needed in the config-editor: add the fields to its task type and show the waiting
chip, the paused state and a Pause/Resume button in the task drawer (see
`TaskComments.tsx`).

## Change 5: webhook (app 0.21.0, track-service 0.13.0)

No task or GUI shape change. New admin-only REST: `GET /webhooks` and
`POST /webhooks/test`. Add a "Webhook" status/test panel to the config-editor's
settings only if it wants parity; it is optional.

## Change 6: presence, peer_status, wake_peer (app 0.22.0, track-service 0.14.0)

New REST: `GET|POST /presence`. MCP: `peer_status`, `wake_peer`; `whoami` and the
task/comment write replies gain `presence` / `peer`. Optional in the config-editor:
show each agent's state next to the waiting chip.

## Change 7: Overview statistics (app 0.22.1)

Overview gains waiting/live/paused chips, a Conversations card and an Agents card
(uses `GET /presence`). See `OverviewView.tsx`. Optional for the config-editor.
