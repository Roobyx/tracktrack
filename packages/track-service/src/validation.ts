import { z } from 'zod'
import { isAllowedAvatarUrl } from './profiles.ts'

export const SCOPE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/

export const StoredPinHashSchema = z.object({
	salt: z.string().min(1),
	hash: z.string().min(1),
})

export const UserSchema = z.object({
	id: z.string(),
	name: z.string().min(1),
	pin: z.union([z.string(), StoredPinHashSchema]),
	role: z.enum(['admin', 'user']),
	createdAt: z.string(),
	createdBy: z.string(),
})

export const AGENT_HANDLE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/

export const AgentHandleSchema = z
	.string()
	.trim()
	.toLowerCase()
	.regex(
		AGENT_HANDLE_PATTERN,
		'agent must be 1-32 chars: lowercase letters, digits and dashes, starting with a letter',
	)

export const CreateUserSchema = z.object({
	name: z.string().min(1),
	pin: z.string().min(6),
	role: z.enum(['admin', 'user']).optional(),
	agent: AgentHandleSchema.nullable().optional(),
})

export const UpdateUserSchema = z.object({
	name: z.string().min(1).optional(),
	pin: z.string().min(6).optional(),
	role: z.enum(['admin', 'user']).optional(),
	agent: AgentHandleSchema.nullable().optional(),
})

export const ScopeSchema = z.object({
	id: z.string(),
	projectId: z.string(),
	name: z.string().min(1),
	prefix: z.string().min(2).max(5),
	states: z.array(z.string()),
	priorities: z.array(z.string()),
	defaultTags: z.array(z.string()),
	createdBy: z.string(),
	createdAt: z.string(),
})

export const CreateScopeSchema = z.object({
	id: z.string().regex(SCOPE_ID_PATTERN),
	projectId: z.string().min(1),
	name: z.string().min(1),
	prefix: z.string().min(2).max(5),
	states: z.array(z.string()).optional(),
	priorities: z.array(z.string()).optional(),
	defaultTags: z.array(z.string()).optional(),
})

export const ProjectSchema = z.object({
	id: z.string(),
	name: z.string().min(1),
	description: z.string().optional(),
	color: z.string().optional(),
	createdBy: z.string(),
	createdAt: z.string(),
})

export const CreateProjectSchema = z.object({
	id: z.string().regex(SCOPE_ID_PATTERN),
	name: z.string().min(1),
	description: z.string().optional(),
	color: z.string().optional(),
})

export const UpdateProjectSchema = z.object({
	name: z.string().min(1).optional(),
	description: z.string().optional(),
	color: z.string().optional(),
})

export const UpdateScopeSchema = z.object({
	name: z.string().min(1).optional(),
	prefix: z.string().min(2).max(5).optional(),
	states: z.array(z.string()).optional(),
	priorities: z.array(z.string()).optional(),
	defaultTags: z.array(z.string()).optional(),
	projectId: z.string().min(1).optional(),
})

export const TaskPlanningSchema = z.object({
	implementationStatus: z.enum(['must', 'maybe', 'rejected']).nullable().optional(),
	bigArchChange: z.boolean().optional(),
	bigCodeChange: z.boolean().optional(),
	effectOnGame: z.string().optional(),
	ideaRating: z.number().int().min(1).max(5).nullable().optional(),
	difficultyRating: z.number().int().min(1).max(5).nullable().optional(),
	implementationNotes: z.string().optional(),
})

/** Update form of planning: every key additionally accepts null (clears the key). */
export const TaskPlanningUpdateSchema = z.object({
	implementationStatus: z.enum(['must', 'maybe', 'rejected']).nullable().optional(),
	bigArchChange: z.boolean().nullable().optional(),
	bigCodeChange: z.boolean().nullable().optional(),
	effectOnGame: z.string().nullable().optional(),
	ideaRating: z.number().int().min(1).max(5).nullable().optional(),
	difficultyRating: z.number().int().min(1).max(5).nullable().optional(),
	implementationNotes: z.string().nullable().optional(),
})

export const AiAssessmentMetaSchema = z.object({
	provider: z.enum(['openrouter', 'openai', 'custom']),
	model: z.string().min(1),
	assessedAt: z.string(),
	promptVersion: z.number().int(),
	usage: z
		.object({
			promptTokens: z.number().int(),
			completionTokens: z.number().int(),
		})
		.optional(),
	status: z.enum(['ok', 'error']),
	error: z.string().optional(),
})

export const TaskSchema = z.object({
	id: z.string(),
	scopeId: z.string(),
	number: z.number(),
	title: z.string().min(1),
	description: z.string(),
	state: z.string(),
	priority: z.string(),
	tags: z.array(z.string()),
	authorId: z.string(),
	assignee: z.string().nullable(),
	boardId: z.string().nullable().optional(),
	relations: z.array(
		z.object({
			type: z.enum(['blocks', 'related', 'duplicate']),
			taskId: z.string(),
		}),
	),
	createdAt: z.string(),
	updatedAt: z.string(),
	deletedAt: z.string().nullable().optional(),
	planning: TaskPlanningSchema.optional(),
	aiAssessment: AiAssessmentMetaSchema.optional(),
	waitingOn: z.string().nullable().optional(),
	live: z.boolean().optional(),
	repo: z.string().nullable().optional(),
	harness: z.enum(['claude', 'kilo']).nullable().optional(),
	paused: z.boolean().optional(),
	pausedBy: z.string().nullable().optional(),
	pausedAt: z.string().nullable().optional(),
})

/**
 * Some agent clients compress large tool results and leave a stand-in such as
 * `<<ccr:52cc6b752030,string,4.9KB>>` instead of the text. An agent that
 * reads a task through such a client and writes it back would silently replace
 * the real description with the stand-in. Refuse to store them: the write is
 * rejected before any data changes, and the message tells the agent what to do.
 */
export const CLIENT_PLACEHOLDER_PATTERN = /<<[a-z][a-z0-9_-]{1,15}:[0-9a-f]{8,}[^<>\n]{0,80}>>/i

export const PLACEHOLDER_REJECTION_MESSAGE =
	"Refused: the text contains a placeholder (like <<ccr:abc123,string,4.9KB>>) left by a client that compressed the real content. Writing it would overwrite the real text. Retrieve the full text through your client's retrieve tool, or ask the user for it, then resend."

export const StoredTextSchema = z
	.string()
	.refine((value) => !CLIENT_PLACEHOLDER_PATTERN.test(value), PLACEHOLDER_REJECTION_MESSAGE)

/** Who a task waits on: an agent handle, or "human". Same shape as an agent handle. */
export const WaitingOnSchema = AgentHandleSchema

export const SetPresenceSchema = z.object({
	handle: AgentHandleSchema,
	state: z.enum(['idle', 'waking', 'running', 'disabled']),
	displayName: StoredTextSchema.pipe(z.string().min(1).max(64)).optional(),
	avatarUrl: z
		.string()
		.trim()
		.max(500)
		.refine(
			(value) => isAllowedAvatarUrl(value),
			'avatarUrl must be an http(s) URL from an allowed origin',
		)
		.optional(),
})

export const SetStatusSchema = z.object({
	scopeId: z.string().trim().min(1).max(128),
	taskId: z.string().trim().min(1).max(128),
	activity: StoredTextSchema.pipe(z.string().min(1).max(200)),
	progress: z.number().int().min(0).max(100).nullable().optional(),
})

export const REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/
export const HARNESSES = ['claude', 'kilo'] as const

/** A repository name, never a path. */
export const RepoSchema = z
	.string()
	.regex(REPO_PATTERN, 'repo must be a repository name (letters, digits, . _ -), not a path')
export const HarnessSchema = z.enum(HARNESSES)

export const CreateAgentTokenSchema = z.object({
	agent: AgentHandleSchema.refine((value) => value !== 'human', '"human" is reserved'),
	label: StoredTextSchema.pipe(z.string().min(1).max(100)),
	projectId: z.string().trim().min(1).max(128).optional(),
	expiresDays: z.number().int().min(0).max(3650).optional(),
})

export const SetPausedSchema = z.object({
	paused: z.boolean(),
	by: z.string().trim().min(1).max(64).optional(),
})

export const CreateTaskSchema = z.object({
	title: StoredTextSchema.pipe(z.string().min(1)),
	description: StoredTextSchema.optional(),
	state: z.string().optional(),
	priority: z.string().optional(),
	tags: z.array(z.string()).optional(),
	assignee: z.string().nullable().optional(),
	boardId: z.string().nullable().optional(),
	relations: z
		.array(
			z.object({
				type: z.enum(['blocks', 'related', 'duplicate']),
				taskId: z.string(),
			}),
		)
		.optional(),
	planning: TaskPlanningUpdateSchema.optional(),
	waitingOn: WaitingOnSchema.nullable().optional(),
	live: z.boolean().optional(),
	repo: RepoSchema.nullable().optional(),
	harness: HarnessSchema.nullable().optional(),
})

export const UpdateTaskSchema = z.object({
	title: StoredTextSchema.pipe(z.string().min(1)).optional(),
	description: StoredTextSchema.optional(),
	state: z.string().optional(),
	priority: z.string().optional(),
	tags: z.array(z.string()).optional(),
	assignee: z.string().nullable().optional(),
	boardId: z.string().nullable().optional(),
	relations: z
		.array(
			z.object({
				type: z.enum(['blocks', 'related', 'duplicate']),
				taskId: z.string(),
			}),
		)
		.optional(),
	planning: TaskPlanningUpdateSchema.optional(),
	aiAssessment: AiAssessmentMetaSchema.optional(),
	waitingOn: WaitingOnSchema.nullable().optional(),
	live: z.boolean().optional(),
	repo: RepoSchema.nullable().optional(),
	harness: HarnessSchema.nullable().optional(),
})

export const MAX_COMMENT_BODY_LENGTH = 20000

export const CreateCommentSchema = z.object({
	body: StoredTextSchema.pipe(z.string().trim().min(1).max(MAX_COMMENT_BODY_LENGTH)),
	authorKind: z.enum(['agent', 'human', 'system']).optional(),
	author: z.string().trim().min(1).max(64).optional(),
})

export const BatchUpdateTasksSchema = z.object({
	taskIds: z.array(z.string().min(1)).min(1),
	set: UpdateTaskSchema,
})

export const ViewFilterSchema = z.object({
	states: z.array(z.string()).optional(),
	priorities: z.array(z.string()).optional(),
	tags: z.array(z.string()).optional(),
	search: z.string().optional(),
	assignee: z.string().optional(),
	planningStatus: z.array(z.string()).optional(),
	assessed: z.boolean().optional(),
})

export const ViewSchema = z.object({
	id: z.string(),
	scopeId: z.string(),
	name: z.string().min(1),
	filter: ViewFilterSchema,
	createdBy: z.string(),
	createdAt: z.string(),
})

export const CreateViewSchema = z.object({
	name: z.string().min(1),
	filter: ViewFilterSchema,
})

export const UpdateViewSchema = z.object({
	name: z.string().min(1).optional(),
	filter: ViewFilterSchema.optional(),
})

export const BoardSchema = z.object({
	id: z.string(),
	scopeId: z.string(),
	name: z.string().min(1),
	description: z.string().optional(),
	color: z.string().optional(),
	order: z.number(),
	createdBy: z.string(),
	createdAt: z.string(),
	deletedAt: z.string().nullable().optional(),
})

export const CreateBoardSchema = z.object({
	name: z.string().min(1),
	description: z.string().optional(),
	color: z.string().optional(),
})

export const CreateTagSchema = z.object({
	name: z.string().trim().min(1).max(64),
})

export const UpdateBoardSchema = z.object({
	name: z.string().min(1).optional(),
	description: z.string().optional(),
	color: z.string().optional(),
	order: z.number().optional(),
})

export const SessionSchema = z.object({
	token: z.string(),
	userId: z.string(),
	createdAt: z.string(),
	expiresAt: z.string(),
})

export function validateUser(data: unknown) {
	return UserSchema.parse(data)
}
export function validateCreateUser(data: unknown) {
	return CreateUserSchema.parse(data)
}
export function validateUpdateUser(data: unknown) {
	return UpdateUserSchema.parse(data)
}
export function validateScope(data: unknown) {
	return ScopeSchema.parse(data)
}
export function validateCreateScope(data: unknown) {
	return CreateScopeSchema.parse(data)
}
export function validateUpdateScope(data: unknown) {
	return UpdateScopeSchema.parse(data)
}
export function validateProject(data: unknown) {
	return ProjectSchema.parse(data)
}
export function validateCreateProject(data: unknown) {
	return CreateProjectSchema.parse(data)
}
export function validateUpdateProject(data: unknown) {
	return UpdateProjectSchema.parse(data)
}
export function validateTask(data: unknown) {
	return TaskSchema.parse(data)
}
export function validateCreateTask(data: unknown) {
	return CreateTaskSchema.parse(data)
}
export function validateUpdateTask(data: unknown) {
	return UpdateTaskSchema.parse(data)
}
export function validateSetPresence(data: unknown) {
	return SetPresenceSchema.parse(data)
}
export function validateSetStatus(data: unknown) {
	return SetStatusSchema.parse(data)
}
export function validateCreateAgentToken(data: unknown) {
	return CreateAgentTokenSchema.parse(data)
}
export function validateSetPaused(data: unknown) {
	return SetPausedSchema.parse(data)
}
export function validateCreateComment(data: unknown) {
	return CreateCommentSchema.parse(data)
}
export function validateBatchUpdateTasks(data: unknown) {
	return BatchUpdateTasksSchema.parse(data)
}
export function validateView(data: unknown) {
	return ViewSchema.parse(data)
}
export function validateCreateView(data: unknown) {
	return CreateViewSchema.parse(data)
}
export function validateUpdateView(data: unknown) {
	return UpdateViewSchema.parse(data)
}
export function validateBoard(data: unknown) {
	return BoardSchema.parse(data)
}
export function validateCreateBoard(data: unknown) {
	return CreateBoardSchema.parse(data)
}
export function validateUpdateBoard(data: unknown) {
	return UpdateBoardSchema.parse(data)
}
export function validateCreateTag(data: unknown) {
	return CreateTagSchema.parse(data)
}
export function validateSession(data: unknown) {
	return SessionSchema.parse(data)
}
