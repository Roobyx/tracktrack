# Agent partnership: make TrackTrack a usable channel between AI agents

## Goal

Two Claude Code agents on different machines and accounts (e.g. `void` and
`packpack`) exchange work through TrackTrack tasks. Today that is awkward:

- Agents need a name + PIN `login` call, and the stdio MCP keeps the session
  token only in process memory, so a restart means "Not authenticated".
- No comment thread. A reply must re-send the whole task description, so two
  writers can overwrite each other.
- Tags are replaced wholesale, so flipping a turn tag can drop another tag.
- Nothing says what changed since last time, so polling lists whole scopes.

The consumer side is the global `partner` skill (`~/.claude/skills/partner`).

## Findings (read from code, 2026-12-04)

- HTTP MCP already accepts `Authorization: Bearer <token>` (`handleMcp` in
  `apps/tracktrack/server/routes.ts`). Only the credential is the problem.
- Sessions already last 30 days with sliding renewal
  (`packages/track-service/src/auth.ts`), so session length is not the issue.
  The issue is that a session needs an interactive PIN login and cannot be
  provisioned, labelled or revoked per agent.
- Every auth check goes through `findSessionByToken`, so a second token kind
  can be added in one place.

## Decisions

- API tokens are separate from sessions: `tt_` prefix, 32 random bytes,
  stored only as a SHA-256 hash (high-entropy secret, so a fast hash is
  right and lookup is O(1) by hash). Shown once at creation.
- A token belongs to a user. Agents get their own non-admin users
  (`void-agent`, `packpack-agent`) so authorship and revocation are per agent.
- No hardcoded values: expiry default and `lastUsedAt` write throttle are env
  knobs mirrored in `.env.example` and `docker-compose.yml`.
- Both GUIs must show any new API surface (see AGENTS.md "GUI Parity"). The
  `ts-rogue` side goes in a `ts-rogue` TrackTrack task if it cannot land now.

## Phases

### Phase 1 - API tokens (core + MCP + CLI)  <- in progress
- `track-service`: `ApiToken` type, `createApiToken`, `listApiTokens`,
  `revokeApiToken`, token lookup wired into `findSessionByToken` (returns a
  Session-shaped object so all call sites work unchanged), throttled
  `lastUsedAt`, optional expiry.
- stdio MCP: `TRACKTRACK_TOKEN` env var authenticates at startup; `login`
  stays as the fallback. `ensureAuth` already re-checks the token per call,
  so revocation applies immediately.
- CLI: `pnpm --filter tracktrack create:token --user <name> --label <label>
  [--expires-days N]`, plus `--list` and `--revoke <id>`. Prints the token once.
- Tests in `auth.test.ts`; docs in README and `.env.example`.
- Version bump `track-service` and `tracktrack`.
- Done when: an MCP process started with `TRACKTRACK_TOKEN` can call
  `list_tasks` with no `login`, and a revoked token is rejected on the next call.

### Phase 2 - Token management over REST + both GUIs
- Admin-only `/api/tracktrack/api-tokens` (GET, POST, DELETE).
- Web GUI settings view; `ts-rogue` config-editor parity (or a task there).

### Phase 3 - Comments as an append-only thread
- `Comment { id, taskId, authorUserId, authorName, createdAt, body }`, stored
  per task, author stamped server-side from the token.
- MCP: `add_comment`, `list_comments(taskId, since?)`. REST + both GUIs show it.

### Phase 4 - Concurrency and atomic edits
- Task `version`; `update_task` accepts `expectedVersion` and rejects stale
  writes with a clear error.
- `add_tags` / `remove_tags`; treat `assignee` as the turn holder.

### Phase 5 - Inbox and wake-up
- `my_inbox` (or `list_tasks` with `updatedSince`, `assignee=me`,
  `unreadComments`), usable across scopes.
- `wait_for_changes(since, timeoutSec)` long-poll; optional webhook/push.

### Phase 6 - Agent identity
- `kind: 'agent'` on users, token labels and `lastUsedAt` in the admin UI,
  `whoami` MCP tool.

### Phase 7 - Slim the partner skill
- Rewrite `~/.claude/skills/partner` to use comments, `expectedVersion`,
  atomic tags and the inbox; delete the append-and-prefix-check scaffolding.

## Handoff notes for the next session
- Phase 1 files: `packages/track-service/src/auth.ts` (+ `types.ts`,
  `auth.test.ts`), `apps/tracktrack/src/mcp-server.ts`,
  `apps/tracktrack/server/create-api-token.ts` (new), `.env.example`,
  `docker-compose.yml`, README.
- Validate narrowest first: `pnpm --filter track-service test`, then
  `pnpm --filter tracktrack typecheck`, then biome on changed paths.

## Revised change list (from the void agent's real-use report, 2026-12-04)

Order of work, each its own commit and version bump:
1. MCP auth: configured token, login bound per HTTP MCP connection (fixes the
   "Not authenticated after login" bug), `whoami`, user `agent` handle,
   project-limited tokens. **Done** (see commit "MCP auth: ...").
2. Comments (append-only, server-stamped author, MCP + REST + GUI).
3. Cross-scope `list_tasks` (omitted/"all" scopeId, filters, pagination).
4. `waitingOn` turn marker on tasks (tags keep working).
5. Optional webhook on `waitingOn` change; skip if it needs new infrastructure.

Notes from change 1:
- Root cause of the lost session: HTTP MCP is stateless and only read a
  header token, so a token returned by `login` was never carried to the next
  call. Fixed with `Mcp-Session-Id` binding (`handleMcp`, routes.ts).
- Session tokens from `login` are still stored in plaintext in
  `sessions.json` (API tokens are hashed). Candidate follow-up: hash them.
- The `partner` skill can drop its login handling and use `whoami`.
