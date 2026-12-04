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
