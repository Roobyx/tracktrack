import { findSessionByToken, findUserById } from '@m2/track-service/src/auth'
import { createBoard, getBoards, softDeleteBoard, updateBoard } from '@m2/track-service/src/boards'
import { addComment, listComments } from '@m2/track-service/src/comments'
import { BoardNotFoundError, DuplicateBoardError } from '@m2/track-service/src/errors'
import { emitWakeForTask, isWakeTarget } from '@m2/track-service/src/events'
import { getPresence, listPresence } from '@m2/track-service/src/presence'
import { ensureProfile } from '@m2/track-service/src/profiles'
import { createProjectWithDefaultScope, getProjects } from '@m2/track-service/src/projects'
import { addScopeTag, findScopeById, getScopes } from '@m2/track-service/src/scopes'
import { clearStatus, setStatus } from '@m2/track-service/src/status'
import {
	batchUpdateTasks,
	createTaskWithNumber,
	findTaskById,
	listTasks,
	searchTasks,
	setTaskPaused,
	softDeleteTask,
	updateTask,
} from '@m2/track-service/src/tasks'
import type {
	CreateBoardInput,
	CreateTaskInput,
	TaskFilter,
	TaskPlanningUpdate,
	UpdateBoardInput,
	UpdateTaskInput,
} from '@m2/track-service/src/types'
import {
	SCOPE_ID_PATTERN,
	validateBatchUpdateTasks,
	validateCreateComment,
	validateCreateTask,
	validateSetPaused,
	validateSetStatus,
	validateUpdateTask,
} from '@m2/track-service/src/validation'
import {
	AssessmentJobConflictError,
	jobToSummary,
	resolveAssessMode,
	resolveLlmClient,
	resolveProvider,
	startAssessmentJob,
} from './ai-assess'

export type AuthState = {
	token: string
	userId: string
	userName: string
	role: string
}

/** Tools a project-limited token may call without naming a scope (results are filtered). */
const UNSCOPED_TOOLS_FOR_LIMITED_TOKENS = new Set([
	'whoami',
	'list_scopes',
	'list_projects',
	'peer_status',
])

export type JsonRpcRequest = Record<string, unknown>

/** Token returned by a successful `login` tool result, or null. */
export function loginTokenFromResult(
	message: Record<string, unknown>,
	result: Record<string, unknown>,
): string | null {
	const params = message.params as Record<string, unknown> | undefined
	if (message.method !== 'tools/call' || params?.name !== 'login') return null
	const payload = result.result as
		| { isError?: boolean; content?: Array<{ text?: string }> }
		| undefined
	if (!payload || payload.isError) return null
	try {
		const parsed = JSON.parse(payload.content?.[0]?.text ?? '') as { token?: unknown }
		return typeof parsed.token === 'string' ? parsed.token : null
	} catch {
		return null
	}
}

export function buildTools() {
	return [
		{
			name: 'login',
			description: 'Authenticate with name + pin, returns user info',
			inputSchema: {
				type: 'object',
				properties: {
					name: { type: 'string', description: 'User name' },
					pin: { type: 'string', description: 'User PIN' },
				},
				required: ['name', 'pin'],
			},
		},
		{
			name: 'whoami',
			description:
				'Return the authenticated identity: { userId, name, role, agent, projectId }. "agent" is the handle of an AI agent user (e.g. "void", "packpack"), null for humans. "projectId" is set when the API token is limited to one project, otherwise null. Use it to confirm which account and limits a configured token carries',
			inputSchema: { type: 'object', properties: {}, required: [] },
		},
		{
			name: 'list_projects',
			description:
				'List all projects. Projects are the top-level grouping unit; each project contains scopes',
			inputSchema: { type: 'object', properties: {}, required: [] },
		},
		{
			name: 'create_project',
			description:
				'Create a new project (admin only). A project is the top-level grouping unit that owns scopes. A ready-to-use "Default" scope is created automatically inside it. IDs are lowercase alphanumeric with dashes',
			inputSchema: {
				type: 'object',
				properties: {
					id: {
						type: 'string',
						description: 'Project ID (lowercase alphanumeric + dashes)',
					},
					name: { type: 'string', description: 'Project display name' },
					description: { type: 'string', description: 'Optional project description' },
					color: { type: 'string', description: 'Optional UI color' },
				},
				required: ['id', 'name'],
			},
		},
		{
			name: 'list_scopes',
			description:
				'List scopes (each scope lists its known defaultTags). Optionally filter by the project that owns them',
			inputSchema: {
				type: 'object',
				properties: {
					projectId: {
						type: 'string',
						description: 'Optional: only list scopes belonging to this project',
					},
				},
				required: [],
			},
		},
		{
			name: 'create_tag',
			description:
				'Create (register) a new tag in a scope tag catalog so it appears in tag suggestions. Tags are deduplicated case-insensitively; tasks can still use unregistered tags',
			inputSchema: {
				type: 'object',
				properties: {
					scopeId: { type: 'string', description: 'Scope ID' },
					name: {
						type: 'string',
						description: 'Tag name to add to the scope tag catalog',
					},
				},
				required: ['scopeId', 'name'],
			},
		},
		{
			name: 'list_tasks',
			description:
				'List tasks with optional filters. Name one scope with scopeId, several with scopeIds, every scope of a project with projectId, or omit all three to search every scope you may read (a project-limited token only sees its own project). Each task carries its scopeId; the result also lists the scopes searched.',
			inputSchema: {
				type: 'object',
				properties: {
					scopeId: { type: 'string', description: 'Scope ID' },
					scopeIds: {
						type: 'array',
						items: { type: 'string' },
						description: 'Several scope IDs (at most 50)',
					},
					projectId: {
						type: 'string',
						description: 'Search every scope of this project',
					},
					state: { type: 'string', description: 'Filter by state' },
					priority: { type: 'string', description: 'Filter by priority' },
					tags: {
						type: 'array',
						items: { type: 'string' },
						description: 'Filter by tags',
					},
					search: { type: 'string', description: 'Full-text search query' },
					assignee: { type: 'string', description: 'Filter by assignee name' },
					board: {
						type: 'string',
						description:
							'Filter by board ID, or "none" for tasks not in any board (Inbox)',
					},
					planningStatus: {
						type: 'array',
						items: {
							type: 'string',
							enum: ['must', 'maybe', 'rejected', 'unassessed'],
						},
						description: 'Filter by planning implementation status',
					},
					assessed: {
						type: 'boolean',
						description: 'Filter by whether the task has an AI assessment',
					},
					waitingOn: {
						type: 'string',
						description:
							'Only tasks waiting on this agent handle (see update_task waitingOn)',
					},
					paused: {
						type: 'boolean',
						description: 'Only paused (true) or not paused (false) tasks',
					},
				},
				required: [],
			},
		},
		{
			name: 'create_task',
			description: 'Create a task in a scope',
			inputSchema: {
				type: 'object',
				properties: {
					scopeId: { type: 'string', description: 'Scope ID' },
					title: { type: 'string', description: 'Task title' },
					description: { type: 'string', description: 'Task description' },
					state: { type: 'string', description: 'Task state' },
					priority: { type: 'string', description: 'Task priority' },
					tags: { type: 'array', items: { type: 'string' }, description: 'Task tags' },
					assignee: { type: ['string', 'null'], description: 'Assignee name or null' },
					boardId: {
						type: ['string', 'null'],
						description: 'Board ID or null for Inbox',
					},
					waitingOn: {
						type: ['string', 'null'],
						description:
							'Whose turn it is: an agent handle (e.g. "packpack") or "human"; null when nobody has to act. Setting it hands the conversation over',
					},
					live: {
						type: 'boolean',
						description:
							'The sender expects a quick reply, so the receiver should stay awake for it',
					},
					repo: {
						type: ['string', 'null'],
						description:
							'Repository NAME (not a path) the receiving agent should work in, e.g. "ts-rogue"; null clears. A request: the receiver only accepts a repo its machine already has',
					},
					harness: {
						type: ['string', 'null'],
						enum: ['claude', 'kilo', null],
						description:
							'Which coding agent should pick this up: claude or kilo; null clears',
					},
					planning: {
						type: 'object',
						description:
							'Initial planning fields: implementationStatus (must|maybe|rejected), bigArchChange, bigCodeChange, effectOnGame, ideaRating (1-5), difficultyRating (1-5), implementationNotes',
					},
				},
				required: ['scopeId', 'title'],
			},
		},
		{
			name: 'update_task',
			description:
				'Update task fields by ID. planning is merged field-by-field; null clears a planning field. implementationStatus values: must|maybe|rejected (null = unassessed)',
			inputSchema: {
				type: 'object',
				properties: {
					scopeId: { type: 'string', description: 'Scope ID' },
					taskId: { type: 'string', description: 'Task ID' },
					title: { type: 'string', description: 'New title' },
					description: { type: 'string', description: 'New description' },
					state: { type: 'string', description: 'New state' },
					priority: { type: 'string', description: 'New priority' },
					tags: { type: 'array', items: { type: 'string' }, description: 'New tags' },
					assignee: { type: ['string', 'null'], description: 'New assignee or null' },
					boardId: {
						type: ['string', 'null'],
						description: 'New board ID or null for Inbox',
					},
					waitingOn: {
						type: ['string', 'null'],
						description:
							'Whose turn it is: an agent handle (e.g. "packpack") or "human"; null when nobody has to act. Setting it hands the conversation over',
					},
					live: {
						type: 'boolean',
						description:
							'The sender expects a quick reply, so the receiver should stay awake for it',
					},
					repo: {
						type: ['string', 'null'],
						description:
							'Repository NAME (not a path) the receiving agent should work in, e.g. "ts-rogue"; null clears. A request: the receiver only accepts a repo its machine already has',
					},
					harness: {
						type: ['string', 'null'],
						enum: ['claude', 'kilo', null],
						description:
							'Which coding agent should pick this up: claude or kilo; null clears',
					},
					planning: {
						type: 'object',
						description:
							'Planning fields to merge: implementationStatus (must|maybe|rejected|null), bigArchChange (boolean), bigCodeChange (boolean), effectOnGame (string), ideaRating (1-5|null), difficultyRating (1-5|null), implementationNotes (markdown string)',
					},
				},
				required: ['scopeId', 'taskId'],
			},
		},
		{
			name: 'peer_status',
			description:
				'Whether an agent can be reached right now, as reported by the machine that runs it: idle (reachable), waking, running, disabled (machine up but automatic waking is off), offline (it stopped reporting) or unknown (never reported). Without handle, lists every agent that has reported. Check this before handing work over so you can tell the user the peer is asleep instead of waiting silently.',
			inputSchema: {
				type: 'object',
				properties: {
					handle: { type: 'string', description: 'Agent handle, e.g. "packpack"' },
				},
				required: [],
			},
		},
		{
			name: 'set_status',
			description:
				'Tell anyone watching what you are doing right now, so the conversation can be followed: one short line, and optionally progress 0-100. Call it when you start a step and when it changes, e.g. "running the test suite" or "reviewing PACKP-2". It shows next to your name in the conversation views and expires after 15 minutes without an update. Pass clear=true when you are done. Only agent accounts can use it, and only for themselves.',
			inputSchema: {
				type: 'object',
				properties: {
					scopeId: {
						type: 'string',
						description: 'Scope ID of the task you are working on',
					},
					taskId: { type: 'string', description: 'Task ID' },
					activity: {
						type: 'string',
						description: 'What you are doing, up to 200 characters',
					},
					progress: { type: 'number', description: 'Percent done, 0-100 (optional)' },
					clear: {
						type: 'boolean',
						description: 'Remove your status instead of setting one',
					},
				},
				required: ['scopeId', 'taskId'],
			},
		},
		{
			name: 'wake_peer',
			description:
				'Ask the machine that runs an agent to start it for a task (same wake event a waitingOn hand-over raises). handle defaults to the task\'s waitingOn. Refused for paused tasks and for "human". Returns the peer\'s current status so you can see whether anything is listening; a disabled or offline peer will not start by itself.',
			inputSchema: {
				type: 'object',
				properties: {
					scopeId: { type: 'string', description: 'Scope ID' },
					taskId: { type: 'string', description: 'Task ID' },
					handle: {
						type: 'string',
						description: "Agent handle to wake (default: the task's waitingOn)",
					},
				},
				required: ['scopeId', 'taskId'],
			},
		},
		{
			name: 'set_paused',
			description:
				'Put a task conversation on hold, or release it. While paused nothing should wake an agent for the task. Records who paused it and when (by defaults to your agent handle or name).',
			inputSchema: {
				type: 'object',
				properties: {
					scopeId: { type: 'string', description: 'Scope ID' },
					taskId: { type: 'string', description: 'Task ID' },
					paused: { type: 'boolean', description: 'true to pause, false to resume' },
					by: {
						type: 'string',
						description: 'Optional label of who pauses (max 64 chars)',
					},
				},
				required: ['scopeId', 'taskId', 'paused'],
			},
		},
		{
			name: 'add_comment',
			description:
				'Append a message to a task conversation. Comments are append-only and written independently, so two agents posting at the same time never overwrite each other (update_task replaces the whole description). Use the description for the brief and comments for every turn after it. Plain text, up to 20000 characters; text containing a client compression placeholder is refused.',
			inputSchema: {
				type: 'object',
				properties: {
					scopeId: { type: 'string', description: 'Scope ID' },
					taskId: { type: 'string', description: 'Task ID' },
					body: { type: 'string', description: 'Message text' },
					authorKind: {
						type: 'string',
						enum: ['agent', 'human', 'system'],
						description:
							'Optional. Defaults to agent when the account has an agent handle, otherwise human',
					},
					author: {
						type: 'string',
						description:
							'Optional display label (max 64 chars). Defaults to the agent handle or account name',
					},
				},
				required: ['scopeId', 'taskId', 'body'],
			},
		},
		{
			name: 'list_comments',
			description:
				'Read a task conversation oldest first, in pages. Pass the returned nextCursor as after to get the next page; pass the id of the last comment you already read as after to fetch only what is new. total is the full count.',
			inputSchema: {
				type: 'object',
				properties: {
					scopeId: { type: 'string', description: 'Scope ID' },
					taskId: { type: 'string', description: 'Task ID' },
					after: {
						type: 'string',
						description: 'Comment id (or nextCursor) to continue after',
					},
					limit: {
						type: 'number',
						description: 'Page size, 1-200 (default 50)',
					},
				},
				required: ['scopeId', 'taskId'],
			},
		},
		{
			name: 'delete_task',
			description: 'Soft-delete a task by ID',
			inputSchema: {
				type: 'object',
				properties: {
					scopeId: { type: 'string', description: 'Scope ID' },
					taskId: { type: 'string', description: 'Task ID' },
				},
				required: ['scopeId', 'taskId'],
			},
		},
		{
			name: 'batch_update_tasks',
			description:
				'Update many tasks in one atomic write. set is applied to every task id in taskIds; planning merges field-by-field inside set. Returns updated tasks and ids that were not found',
			inputSchema: {
				type: 'object',
				properties: {
					scopeId: { type: 'string', description: 'Scope ID' },
					taskIds: {
						type: 'array',
						items: { type: 'string' },
						description: 'Task IDs to update (non-empty)',
					},
					set: {
						type: 'object',
						description:
							'Fields to set on each task: title, description, state, priority, tags, assignee, boardId, planning (partial planning fields merged per task)',
					},
				},
				required: ['scopeId', 'taskIds', 'set'],
			},
		},
		{
			name: 'assess_tasks',
			description:
				'Run AI assessment (idea/difficulty ratings, effectOnGame, implementationNotes) on tasks via the configured LLM provider. Skips tasks that already have an assessment unless overwrite is true. Never touches implementationStatus. Blocks until the job finishes and returns per-task results plus token usage totals',
			inputSchema: {
				type: 'object',
				properties: {
					scopeId: { type: 'string', description: 'Scope ID' },
					taskIds: {
						type: 'array',
						items: { type: 'string' },
						description: 'Optional task IDs; defaults to all active tasks in the scope',
					},
					provider: {
						type: 'string',
						enum: ['openrouter', 'openai', 'custom'],
						description:
							'LLM provider (default openrouter). "custom" is any OpenAI-compatible endpoint configured through TRACKTRACK_CUSTOM_BASE_URL',
					},
					model: {
						type: 'string',
						description:
							'Model override (default: TRACKTRACK_ASSESS_MODEL, TRACKTRACK_CUSTOM_MODEL, or provider default)',
					},
					apiKey: {
						type: 'string',
						description:
							'Optional API key; falls back to OPENROUTER_API_KEY / OPENAI_API_KEY / TRACKTRACK_CUSTOM_API_KEY in root .env',
					},
					overwrite: {
						type: 'boolean',
						description:
							'Re-assess tasks that already have an assessment (default false)',
					},
					mode: {
						type: 'string',
						enum: ['full', 'effects', 'custom'],
						description:
							'Assessment mode: full (default, writes ratings + notes), effects (only writes effectOnGame), custom (uses customQuery as the instruction, writes only returned fields)',
					},
					customQuery: {
						type: 'string',
						description:
							'Custom instruction for the model; required when mode is custom',
					},
					concurrency: {
						type: 'number',
						description: 'Parallel LLM requests, 1-8 (default 2)',
					},
				},
				required: ['scopeId'],
			},
		},
		{
			name: 'search_tasks',
			description: 'Full-text search across title, description and task number',
			inputSchema: {
				type: 'object',
				properties: {
					scopeId: { type: 'string', description: 'Scope ID' },
					query: { type: 'string', description: 'Search query' },
				},
				required: ['scopeId', 'query'],
			},
		},
		{
			name: 'list_boards',
			description:
				'List boards in a scope. Boards group tasks within a scope; tasks without a board are in the Inbox',
			inputSchema: {
				type: 'object',
				properties: {
					scopeId: { type: 'string', description: 'Scope ID' },
				},
				required: ['scopeId'],
			},
		},
		{
			name: 'create_board',
			description:
				'Create a board in a scope. Board names must be unique within the scope (case-insensitive)',
			inputSchema: {
				type: 'object',
				properties: {
					scopeId: { type: 'string', description: 'Scope ID' },
					name: { type: 'string', description: 'Board name' },
					description: { type: 'string', description: 'Board description' },
					color: { type: 'string', description: 'Optional UI color' },
				},
				required: ['scopeId', 'name'],
			},
		},
		{
			name: 'update_board',
			description: 'Update board fields by ID',
			inputSchema: {
				type: 'object',
				properties: {
					scopeId: { type: 'string', description: 'Scope ID' },
					boardId: { type: 'string', description: 'Board ID' },
					name: { type: 'string', description: 'New name' },
					description: { type: 'string', description: 'New description' },
					color: { type: 'string', description: 'New color' },
					order: { type: 'number', description: 'New sort order' },
				},
				required: ['scopeId', 'boardId'],
			},
		},
		{
			name: 'delete_board',
			description:
				'Soft-delete a board by ID. Its tasks are detached (boardId set to null) and appear in the Inbox',
			inputSchema: {
				type: 'object',
				properties: {
					scopeId: { type: 'string', description: 'Scope ID' },
					boardId: { type: 'string', description: 'Board ID' },
				},
				required: ['scopeId', 'boardId'],
			},
		},
	]
}

function mcpError(message: string) {
	return { content: [{ type: 'text', text: JSON.stringify({ error: message }) }], isError: true }
}

function mcpSuccess(data: unknown) {
	return { content: [{ type: 'text', text: JSON.stringify(data) }], isError: false }
}

async function ensureAuth(
	auth: AuthState | null,
): Promise<{ userId: string; projectId: string | null }> {
	if (!auth) {
		throw new Error('Not authenticated. Call login first.')
	}
	const session = await findSessionByToken(auth.token)
	if (!session) {
		throw new Error('Session expired. Call login again.')
	}
	return { userId: session.userId, projectId: session.projectId ?? null }
}

/**
 * Project-limited tokens may only touch scopes of their project. Anything that
 * is not scope-addressed is refused (deny by default) except the allowlisted
 * listing tools, whose results are filtered by the cases themselves. The same
 * message covers unknown and foreign scopes so a token cannot probe other
 * projects for existence.
 */
async function assertWithinProjectLimit(
	toolName: string,
	args: Record<string, unknown>,
	projectId: string,
): Promise<void> {
	if (UNSCOPED_TOOLS_FOR_LIMITED_TOKENS.has(toolName)) return
	if (toolName === 'list_tasks' && !hasScopeArgument(args)) return // results are filtered to the project
	const refusal = `This token is limited to project "${projectId}" and cannot use this tool or scope`
	if (toolName === 'list_tasks') {
		const requested = parseScopeIdList(args)
		if (requested === null) throw new Error(refusal)
		for (const id of requested) {
			const scope = await findScopeById(id)
			if (!scope || scope.projectId !== projectId) throw new Error(refusal)
		}
		if (typeof args.projectId === 'string' && args.projectId.trim() !== projectId) {
			throw new Error(refusal)
		}
		return
	}
	const scopeId = parseScopeId(args)
	if (!scopeId) throw new Error(refusal)
	const scope = await findScopeById(scopeId)
	if (!scope || scope.projectId !== projectId) throw new Error(refusal)
}

/** True when a list call names scopes (scopeId or scopeIds) instead of searching everywhere. */
function hasScopeArgument(args: Record<string, unknown>): boolean {
	return (
		(typeof args.scopeId === 'string' && args.scopeId.trim() !== '') ||
		(Array.isArray(args.scopeIds) && args.scopeIds.length > 0) ||
		(typeof args.projectId === 'string' && args.projectId.trim() !== '')
	)
}

/** Maximum number of scopes one list_tasks call may name. */
const MAX_LIST_SCOPES = 50

/** Valid scope ids named by scopeId/scopeIds; null if any is malformed or there are too many. */
function parseScopeIdList(args: Record<string, unknown>): string[] | null {
	const ids: string[] = []
	if (typeof args.scopeId === 'string' && args.scopeId.trim()) ids.push(args.scopeId.trim())
	if (Array.isArray(args.scopeIds)) {
		for (const value of args.scopeIds) {
			if (typeof value !== 'string') return null
			ids.push(value.trim())
		}
	}
	if (ids.length > MAX_LIST_SCOPES) return null
	if (!ids.every((id) => SCOPE_ID_PATTERN.test(id))) return null
	return [...new Set(ids)]
}

/**
 * Reachability of the agent a task waits on, so a hand-over reports an asleep
 * peer in the same reply instead of leaving the sender to wait silently.
 */
/** Name, picture and presence of the calling agent (drawn from the naming service on first use). */
async function agentIdentity(agent: string | null | undefined) {
	if (!agent) return {}
	const profile = await ensureProfile(agent, 'tracktrack')
	return {
		displayName: profile?.displayName ?? null,
		avatarUrl: profile?.avatarUrl ?? null,
		presence: await getPresence(agent),
	}
}

async function peerFor(waitingOn: string | null | undefined) {
	return isWakeTarget(waitingOn) ? { peer: await getPresence(waitingOn) } : {}
}

function parseScopeId(args: Record<string, unknown>): string | null {
	const value = typeof args.scopeId === 'string' ? args.scopeId.trim() : ''
	return value && SCOPE_ID_PATTERN.test(value) ? value : null
}

const PLANNING_FIELD_NAMES = [
	'implementationStatus',
	'bigArchChange',
	'bigCodeChange',
	'effectOnGame',
	'ideaRating',
	'difficultyRating',
	'implementationNotes',
] as const

function parsePlanningArgs(value: unknown): TaskPlanningUpdate | undefined {
	if (typeof value !== 'object' || value === null) return undefined
	const source = value as Record<string, unknown>
	const planning: Record<string, unknown> = {}
	for (const fieldName of PLANNING_FIELD_NAMES) {
		if (source[fieldName] !== undefined) {
			planning[fieldName] = source[fieldName]
		}
	}
	return Object.keys(planning).length > 0 ? (planning as TaskPlanningUpdate) : undefined
}

function parseUpdateArgs(args: Record<string, unknown>): UpdateTaskInput {
	const updates: UpdateTaskInput = {}
	if (typeof args.title === 'string') updates.title = args.title
	if (typeof args.description === 'string') updates.description = args.description
	if (typeof args.state === 'string') updates.state = args.state
	if (typeof args.priority === 'string') updates.priority = args.priority
	if (Array.isArray(args.tags))
		updates.tags = args.tags.filter((t): t is string => typeof t === 'string')
	if (args.assignee !== undefined)
		updates.assignee = typeof args.assignee === 'string' ? args.assignee : null
	if (args.boardId !== undefined)
		updates.boardId = typeof args.boardId === 'string' ? args.boardId : null
	if (args.waitingOn !== undefined)
		updates.waitingOn = typeof args.waitingOn === 'string' ? args.waitingOn : null
	if (typeof args.live === 'boolean') updates.live = args.live
	if (args.repo !== undefined) updates.repo = args.repo as string | null
	if (args.harness !== undefined) updates.harness = args.harness as 'claude' | 'kilo' | null
	const planning = parsePlanningArgs(args.planning)
	if (planning) updates.planning = planning
	return updates
}

export async function handleToolCall(
	name: string,
	args: Record<string, unknown>,
	auth: AuthState | null,
): Promise<unknown> {
	let callerProject: string | null = null
	if (name !== 'login' && auth) {
		callerProject = (await ensureAuth(auth)).projectId
		if (callerProject) await assertWithinProjectLimit(name, args, callerProject)
	}

	switch (name) {
		case 'whoami': {
			const { userId, projectId } = await ensureAuth(auth)
			const user = await findUserById(userId)
			if (!user) return mcpError('User not found')
			return mcpSuccess({
				userId: user.id,
				name: user.name,
				role: user.role,
				agent: user.agent ?? null,
				projectId,
				...(await agentIdentity(user.agent)),
			})
		}

		case 'login': {
			const userName = typeof args.name === 'string' ? args.name.trim() : ''
			const pin = typeof args.pin === 'string' ? args.pin.trim() : ''
			if (!userName || !pin) {
				return mcpError('Name and PIN are required')
			}
			const result = await import('@m2/track-service/src/auth').then((m) =>
				m.login(userName, pin),
			)
			if (!result) {
				return mcpError('Invalid name or PIN')
			}
			return mcpSuccess({
				token: result.session.token,
				user: { id: result.user.id, name: result.user.name, role: result.user.role },
			})
		}

		case 'list_projects': {
			await ensureAuth(auth)
			const projects = (await getProjects()).filter(
				(p) => callerProject === null || p.id === callerProject,
			)
			return mcpSuccess({ projects })
		}

		case 'create_project': {
			if (auth?.role !== 'admin') {
				return mcpError('Admin access required')
			}
			const { userId } = await ensureAuth(auth)
			if (callerProject) return mcpError('A project-limited token cannot create projects')
			const projectId = typeof args.id === 'string' ? args.id.trim() : ''
			const name = typeof args.name === 'string' ? args.name.trim() : ''
			if (!projectId || !name) {
				return mcpError('id and name are required')
			}
			if (!SCOPE_ID_PATTERN.test(projectId)) {
				return mcpError('id must be lowercase alphanumeric with dashes (max 64 chars)')
			}
			const project = await createProjectWithDefaultScope(
				{
					id: projectId,
					name,
					...(typeof args.description === 'string'
						? { description: args.description }
						: {}),
					...(typeof args.color === 'string' ? { color: args.color } : {}),
					createdBy: userId,
					createdAt: new Date().toISOString(),
				},
				userId,
			)
			return mcpSuccess({ project })
		}

		case 'list_scopes': {
			await ensureAuth(auth)
			const projectId =
				typeof args.projectId === 'string' && args.projectId.trim()
					? args.projectId.trim()
					: undefined
			if (callerProject && projectId !== undefined && projectId !== callerProject) {
				return mcpSuccess({ scopes: [] })
			}
			const scopes = await getScopes(callerProject ?? projectId)
			return mcpSuccess({ scopes })
		}

		case 'create_tag': {
			await ensureAuth(auth)
			const scopeId = parseScopeId(args)
			const name = typeof args.name === 'string' ? args.name.trim() : ''
			if (!scopeId || !name) {
				return mcpError('scopeId and name are required')
			}
			const scope = await addScopeTag(scopeId, name)
			if (!scope) {
				return mcpError('Scope not found')
			}
			return mcpSuccess({ scope })
		}

		case 'list_tasks': {
			await ensureAuth(auth)
			const named = parseScopeIdList(args)
			if (named === null) {
				return mcpError(
					`scopeId/scopeIds must be valid scope ids (at most ${MAX_LIST_SCOPES})`,
				)
			}
			let scopeIds = named
			if (scopeIds.length === 0) {
				const projectFilter =
					typeof args.projectId === 'string' && args.projectId.trim()
						? args.projectId.trim()
						: undefined
				if (
					callerProject &&
					projectFilter !== undefined &&
					projectFilter !== callerProject
				) {
					return mcpSuccess({ tasks: [], scopes: [] })
				}
				scopeIds = (await getScopes(callerProject ?? projectFilter)).map((s) => s.id)
			}
			const filter: TaskFilter = {}
			if (typeof args.state === 'string' && args.state) filter.states = [args.state]
			if (typeof args.priority === 'string' && args.priority)
				filter.priorities = [args.priority]
			if (Array.isArray(args.tags) && args.tags.length > 0)
				filter.tags = args.tags.filter((t): t is string => typeof t === 'string')
			if (typeof args.search === 'string' && args.search) filter.search = args.search
			if (typeof args.assignee === 'string' && args.assignee) filter.assignee = args.assignee
			if (typeof args.board === 'string' && args.board) filter.boards = [args.board]
			if (Array.isArray(args.planningStatus) && args.planningStatus.length > 0)
				filter.planningStatus = args.planningStatus.filter(
					(s): s is string => typeof s === 'string',
				)
			if (typeof args.assessed === 'boolean') filter.assessed = args.assessed
			if (typeof args.waitingOn === 'string' && args.waitingOn)
				filter.waitingOn = args.waitingOn
			if (typeof args.paused === 'boolean') filter.paused = args.paused
			const tasks = (await Promise.all(scopeIds.map((id) => listTasks(id, filter)))).flat()
			return mcpSuccess({ tasks, scopes: scopeIds })
		}

		case 'create_task': {
			const { userId } = await ensureAuth(auth)
			const scopeId = parseScopeId(args)
			const title = typeof args.title === 'string' ? args.title.trim() : ''
			if (!scopeId || !title) {
				return mcpError('scopeId and title are required')
			}
			const input: CreateTaskInput = {
				title,
				...(typeof args.description === 'string' ? { description: args.description } : {}),
				...(typeof args.state === 'string' ? { state: args.state } : {}),
				...(typeof args.priority === 'string' ? { priority: args.priority } : {}),
				...(Array.isArray(args.tags)
					? { tags: args.tags.filter((t): t is string => typeof t === 'string') }
					: {}),
				...(args.assignee !== undefined
					? { assignee: typeof args.assignee === 'string' ? args.assignee : null }
					: {}),
				...(args.boardId !== undefined
					? { boardId: typeof args.boardId === 'string' ? args.boardId : null }
					: {}),
				...(args.waitingOn !== undefined
					? { waitingOn: typeof args.waitingOn === 'string' ? args.waitingOn : null }
					: {}),
				...(typeof args.live === 'boolean' ? { live: args.live } : {}),
				...(args.repo !== undefined ? { repo: args.repo as string | null } : {}),
				...(args.harness !== undefined
					? { harness: args.harness as 'claude' | 'kilo' | null }
					: {}),
			}
			const planning = parsePlanningArgs(args.planning)
			if (planning) input.planning = planning
			const validated = validateCreateTask(input)
			try {
				const task = await createTaskWithNumber(scopeId, validated, userId)
				return mcpSuccess({ task, ...(await peerFor(task.waitingOn)) })
			} catch (error) {
				if (error instanceof BoardNotFoundError) {
					return mcpError('Unknown boardId')
				}
				throw error
			}
		}

		case 'update_task': {
			await ensureAuth(auth)
			const scopeId = parseScopeId(args)
			const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : ''
			if (!scopeId || !taskId) {
				return mcpError('scopeId and taskId are required')
			}
			const updates = parseUpdateArgs(args)
			const validated = validateUpdateTask(updates)
			try {
				const task = await updateTask(scopeId, taskId, validated)
				if (!task) {
					return mcpError('Task not found')
				}
				return mcpSuccess({ task, ...(await peerFor(task.waitingOn)) })
			} catch (error) {
				if (error instanceof BoardNotFoundError) {
					return mcpError('Unknown boardId')
				}
				throw error
			}
		}

		case 'peer_status': {
			await ensureAuth(auth)
			const handle = typeof args.handle === 'string' ? args.handle.trim().toLowerCase() : ''
			if (handle) return mcpSuccess({ presence: await getPresence(handle) })
			return mcpSuccess({ presence: await listPresence() })
		}

		case 'set_status': {
			const { userId } = await ensureAuth(auth)
			const user = await findUserById(userId)
			if (!user?.agent) return mcpError('Only an agent account can report a status')
			if (args.clear === true) {
				await clearStatus(user.agent)
				return mcpSuccess({ presence: await getPresence(user.agent) })
			}
			const input = validateSetStatus({
				scopeId: parseScopeId(args),
				taskId: typeof args.taskId === 'string' ? args.taskId.trim() : '',
				activity: args.activity,
				progress: args.progress,
			})
			if (!(await findTaskById(input.scopeId, input.taskId)))
				return mcpError('Task not found')
			await setStatus(user.agent, input)
			return mcpSuccess({ presence: await getPresence(user.agent) })
		}

		case 'wake_peer': {
			await ensureAuth(auth)
			const scopeId = parseScopeId(args)
			const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : ''
			if (!scopeId || !taskId) return mcpError('scopeId and taskId are required')
			const task = await findTaskById(scopeId, taskId)
			if (!task) return mcpError('Task not found')
			const handle =
				typeof args.handle === 'string' && args.handle.trim()
					? args.handle.trim().toLowerCase()
					: (task.waitingOn ?? '')
			if (!isWakeTarget(handle)) {
				return mcpError('No agent to wake: pass handle or set waitingOn to an agent handle')
			}
			if (task.paused) return mcpError('Task is paused: resume it before waking anyone')
			emitWakeForTask(task, handle, 'manual')
			return mcpSuccess({ sent: true, handle, peer: await getPresence(handle) })
		}

		case 'set_paused': {
			const { userId } = await ensureAuth(auth)
			const scopeId = parseScopeId(args)
			const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : ''
			if (!scopeId || !taskId) return mcpError('scopeId and taskId are required')
			const input = validateSetPaused({ paused: args.paused, by: args.by })
			const user = await findUserById(userId)
			if (!user) return mcpError('User not found')
			const task = await setTaskPaused(
				scopeId,
				taskId,
				input.paused,
				input.by ?? user.agent ?? user.name,
			)
			if (!task) return mcpError('Task not found')
			return mcpSuccess({ task })
		}

		case 'add_comment': {
			const { userId } = await ensureAuth(auth)
			const scopeId = parseScopeId(args)
			const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : ''
			if (!scopeId || !taskId) return mcpError('scopeId and taskId are required')
			const commented = await findTaskById(scopeId, taskId)
			if (!commented) return mcpError('Task not found')
			const input = validateCreateComment({
				body: args.body,
				authorKind: args.authorKind,
				author: args.author,
			})
			const user = await findUserById(userId)
			if (!user) return mcpError('User not found')
			const comment = await addComment(scopeId, taskId, input, {
				userId: user.id,
				name: user.name,
				agent: user.agent ?? null,
			})
			return mcpSuccess({ comment, ...(await peerFor(commented.waitingOn)) })
		}

		case 'list_comments': {
			await ensureAuth(auth)
			const scopeId = parseScopeId(args)
			const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : ''
			if (!scopeId || !taskId) return mcpError('scopeId and taskId are required')
			if (!(await findTaskById(scopeId, taskId))) return mcpError('Task not found')
			const page = await listComments(scopeId, taskId, {
				after: typeof args.after === 'string' && args.after ? args.after : null,
				limit: typeof args.limit === 'number' ? args.limit : undefined,
			})
			return mcpSuccess(page)
		}

		case 'delete_task': {
			await ensureAuth(auth)
			const scopeId = parseScopeId(args)
			const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : ''
			if (!scopeId || !taskId) {
				return mcpError('scopeId and taskId are required')
			}
			const deleted = await softDeleteTask(scopeId, taskId)
			if (!deleted) {
				return mcpError('Task not found')
			}
			return mcpSuccess({ ok: true })
		}

		case 'batch_update_tasks': {
			await ensureAuth(auth)
			const scopeId = parseScopeId(args)
			const taskIds = Array.isArray(args.taskIds)
				? args.taskIds.filter((id): id is string => typeof id === 'string' && !!id)
				: []
			if (!scopeId || taskIds.length === 0) {
				return mcpError('scopeId and a non-empty taskIds array are required')
			}
			if (typeof args.set !== 'object' || args.set === null) {
				return mcpError('set object is required')
			}
			const set = parseUpdateArgs(args.set as Record<string, unknown>)
			if (Object.keys(set).length === 0) {
				return mcpError('set must contain at least one field to update')
			}
			const validated = validateBatchUpdateTasks({ taskIds, set })
			try {
				const result = await batchUpdateTasks(scopeId, validated)
				return mcpSuccess(result)
			} catch (error) {
				if (error instanceof BoardNotFoundError) {
					return mcpError('Unknown boardId')
				}
				throw error
			}
		}

		case 'assess_tasks': {
			await ensureAuth(auth)
			const scopeId = parseScopeId(args)
			if (!scopeId) {
				return mcpError('scopeId is required')
			}
			const provider = resolveProvider(args.provider ?? 'openrouter')
			if (!provider) {
				return mcpError('provider must be "openrouter", "openai" or "custom"')
			}
			const resolved = resolveLlmClient({
				provider,
				apiKey: typeof args.apiKey === 'string' ? args.apiKey : undefined,
				model: typeof args.model === 'string' ? args.model : undefined,
			})
			if (!resolved.ok) {
				return mcpError(resolved.error)
			}
			const taskIds = Array.isArray(args.taskIds)
				? args.taskIds.filter((id): id is string => typeof id === 'string' && !!id)
				: undefined
			const concurrency =
				typeof args.concurrency === 'number' && Number.isInteger(args.concurrency)
					? Math.max(1, Math.min(args.concurrency, 8))
					: undefined
			const mode = resolveAssessMode(args.mode ?? 'full')
			if (!mode) {
				return mcpError('mode must be "full", "effects" or "custom"')
			}
			const customQuery = typeof args.customQuery === 'string' ? args.customQuery : undefined
			if (mode === 'custom' && !customQuery?.trim()) {
				return mcpError('customQuery is required when mode is custom')
			}
			try {
				const { job, done } = startAssessmentJob({
					scopeId,
					taskIds,
					provider,
					model: resolved.client.model,
					apiKey: resolved.client.apiKey,
					overwrite: args.overwrite === true,
					concurrency,
					mode,
					customQuery,
				})
				await done
				return mcpSuccess(jobToSummary(job))
			} catch (error) {
				if (error instanceof AssessmentJobConflictError) {
					return mcpError(error.message)
				}
				throw error
			}
		}

		case 'search_tasks': {
			await ensureAuth(auth)
			const scopeId = parseScopeId(args)
			const query = typeof args.query === 'string' ? args.query.trim() : ''
			if (!scopeId || !query) {
				return mcpError('scopeId and query are required')
			}
			const tasks = await searchTasks(scopeId, { search: query })
			return mcpSuccess({ tasks })
		}

		case 'list_boards': {
			await ensureAuth(auth)
			const scopeId = parseScopeId(args)
			if (!scopeId) {
				return mcpError('scopeId is required')
			}
			const boards = await getBoards(scopeId)
			return mcpSuccess({ boards })
		}

		case 'create_board': {
			const { userId } = await ensureAuth(auth)
			const scopeId = parseScopeId(args)
			const name = typeof args.name === 'string' ? args.name.trim() : ''
			if (!scopeId || !name) {
				return mcpError('scopeId and name are required')
			}
			const input: CreateBoardInput = {
				name,
				...(typeof args.description === 'string' ? { description: args.description } : {}),
				...(typeof args.color === 'string' ? { color: args.color } : {}),
			}
			try {
				const board = await createBoard(scopeId, input, userId)
				return mcpSuccess({ board })
			} catch (error) {
				if (error instanceof DuplicateBoardError) {
					return mcpError('Board with this name already exists')
				}
				throw error
			}
		}

		case 'update_board': {
			await ensureAuth(auth)
			const scopeId = parseScopeId(args)
			const boardId = typeof args.boardId === 'string' ? args.boardId.trim() : ''
			if (!scopeId || !boardId) {
				return mcpError('scopeId and boardId are required')
			}
			const updates: UpdateBoardInput = {}
			if (typeof args.name === 'string') updates.name = args.name
			if (typeof args.description === 'string') updates.description = args.description
			if (typeof args.color === 'string') updates.color = args.color
			if (typeof args.order === 'number') updates.order = args.order
			try {
				const board = await updateBoard(scopeId, boardId, updates)
				if (!board) {
					return mcpError('Board not found')
				}
				return mcpSuccess({ board })
			} catch (error) {
				if (error instanceof DuplicateBoardError) {
					return mcpError('Board with this name already exists')
				}
				throw error
			}
		}

		case 'delete_board': {
			await ensureAuth(auth)
			const scopeId = parseScopeId(args)
			const boardId = typeof args.boardId === 'string' ? args.boardId.trim() : ''
			if (!scopeId || !boardId) {
				return mcpError('scopeId and boardId are required')
			}
			const board = await softDeleteBoard(scopeId, boardId)
			if (!board) {
				return mcpError('Board not found')
			}
			return mcpSuccess({ ok: true })
		}

		default:
			return mcpError(`Unknown tool: ${name}`)
	}
}

export async function handleJsonRpc(
	message: JsonRpcRequest,
	auth: AuthState | null,
): Promise<Record<string, unknown>> {
	const id = typeof message.id === 'number' ? message.id : null
	const method = typeof message.method === 'string' ? message.method : null

	if (method === 'initialize') {
		return {
			jsonrpc: '2.0',
			id,
			result: {
				protocolVersion: '2024-11-05',
				capabilities: { tools: {} },
				serverInfo: { name: 'tracktrack-mcp', version: '0.1.0' },
			},
		}
	}

	if (method === 'initialized') {
		return {}
	}

	if (method === 'tools/list') {
		return {
			jsonrpc: '2.0',
			id,
			result: { tools: buildTools() },
		}
	}

	if (method === 'tools/call') {
		const params = message.params as Record<string, unknown> | undefined
		const name = typeof params?.name === 'string' ? params.name : ''
		const arguments_ =
			typeof params?.arguments === 'object' && params.arguments !== null
				? (params.arguments as Record<string, unknown>)
				: {}
		try {
			const result = await handleToolCall(name, arguments_, auth)
			return {
				jsonrpc: '2.0',
				id,
				result,
			}
		} catch (error) {
			return {
				jsonrpc: '2.0',
				id,
				result: {
					content: [
						{
							type: 'text',
							text: JSON.stringify({
								error: error instanceof Error ? error.message : 'Unknown error',
							}),
						},
					],
					isError: true,
				},
			}
		}
	}

	if (id !== null) {
		return {
			jsonrpc: '2.0',
			id,
			error: { code: -32601, message: 'Method not found' },
		}
	}

	return {}
}
