export type StoredPinHash = {
	salt: string
	hash: string
}

export type User = {
	id: string
	name: string
	pin: string | StoredPinHash
	role: 'admin' | 'user'
	/** Short handle for AI agents (e.g. "void"); null/absent for humans. Unique. */
	agent?: string | null
	createdAt: string
	createdBy: string
}

export type Project = {
	id: string
	name: string
	description?: string
	color?: string
	createdBy: string
	createdAt: string
}

export type Scope = {
	id: string
	projectId: string
	name: string
	prefix: string
	states: string[]
	priorities: string[]
	defaultTags: string[]
	createdBy: string
	createdAt: string
}

export type PlanningStatus = 'must' | 'maybe' | 'rejected'

export type TaskPlanning = {
	implementationStatus?: PlanningStatus | null
	bigArchChange?: boolean
	bigCodeChange?: boolean
	effectOnGame?: string
	ideaRating?: number | null
	difficultyRating?: number | null
	implementationNotes?: string
}

/** Planning fields as accepted by update endpoints: every key also accepts null (clears the key). */
export type TaskPlanningUpdate = {
	[K in keyof TaskPlanning]: TaskPlanning[K] | null
}

/**
 * LLM provider ids. `custom` is any OpenAI-compatible endpoint (for example an
 * OmniRoute gateway) configured through the custom base-URL env vars.
 */
export type AiProvider = 'openrouter' | 'openai' | 'custom'

export type AiAssessmentMeta = {
	provider: AiProvider
	model: string
	assessedAt: string
	promptVersion: number
	usage?: { promptTokens: number; completionTokens: number }
	status: 'ok' | 'error'
	error?: string
}

export type Task = {
	id: string
	scopeId: string
	number: number
	title: string
	description: string
	state: string
	priority: string
	tags: string[]
	authorId: string
	assignee: string | null
	boardId?: string | null
	relations: Array<{ type: 'blocks' | 'related' | 'duplicate'; taskId: string }>
	createdAt: string
	updatedAt: string
	deletedAt?: string | null
	planning?: TaskPlanning
	aiAssessment?: AiAssessmentMeta
	/**
	 * Whose turn it is: an agent handle (or "human"). Null/absent when nobody
	 * is expected to act. Changing it is what hands a conversation over.
	 */
	waitingOn?: string | null
	/** The sender expects a quick reply, so the receiver should stay awake for it. */
	live?: boolean
	/** Repository (a name, not a path) the receiving agent should work in. A request, not a command. */
	repo?: string | null
	/** Which coding agent the sender wants for it: claude or kilo. */
	harness?: 'claude' | 'kilo' | null
	/** A human has put the conversation on hold: nothing should wake an agent for it. */
	paused?: boolean
	pausedBy?: string | null
	pausedAt?: string | null
}

export type TaskFilter = {
	states?: string[]
	priorities?: string[]
	tags?: string[]
	excludeTags?: string[]
	search?: string
	assignee?: string
	boards?: string[]
	planningStatus?: string[]
	assessed?: boolean
	waitingOn?: string
	paused?: boolean
}

export type Board = {
	id: string
	scopeId: string
	name: string
	description?: string
	color?: string
	order: number
	createdBy: string
	createdAt: string
	deletedAt?: string | null
}

export type ViewFilter = {
	states?: string[]
	priorities?: string[]
	tags?: string[]
	excludeTags?: string[]
	search?: string
	assignee?: string
	planningStatus?: string[]
	assessed?: boolean
}

export type View = {
	id: string
	scopeId: string
	name: string
	filter: ViewFilter
	createdBy: string
	createdAt: string
}

export type Session = {
	token: string
	userId: string
	createdAt: string
	expiresAt: string
	/** Set for API tokens limited to one project; absent for ordinary sessions. */
	projectId?: string | null
}

/**
 * Long-lived credential for non-interactive clients (agents). Only the SHA-256
 * hash of the secret is stored; the plaintext is shown once at creation.
 */
export type ApiToken = {
	id: string
	userId: string
	label: string
	/** First characters of the secret, so an admin can recognise a token. */
	prefix: string
	tokenHash: string
	createdAt: string
	createdBy: string
	/** When set, the token may only touch scopes of this project. */
	projectId?: string | null
	/** ISO date, or null when the token never expires. */
	expiresAt: string | null
	lastUsedAt: string | null
	revokedAt: string | null
}

export type CreateUserInput = {
	name: string
	pin: string
	role?: 'admin' | 'user'
}

export type UpdateUserInput = {
	name?: string
	pin?: string
	role?: 'admin' | 'user'
}

export type CreateScopeInput = {
	id: string
	projectId: string
	name: string
	prefix: string
	states?: string[]
	priorities?: string[]
	defaultTags?: string[]
}

export type CreateProjectInput = {
	id: string
	name: string
	description?: string
	color?: string
}

export type UpdateProjectInput = {
	name?: string
	description?: string
	color?: string
}

export type UpdateScopeInput = {
	name?: string
	prefix?: string
	states?: string[]
	priorities?: string[]
	defaultTags?: string[]
}

export type CreateTaskInput = {
	title: string
	description?: string
	state?: string
	priority?: string
	tags?: string[]
	assignee?: string | null
	boardId?: string | null
	relations?: Array<{ type: 'blocks' | 'related' | 'duplicate'; taskId: string }>
	planning?: TaskPlanningUpdate
	waitingOn?: string | null
	live?: boolean
	repo?: string | null
	harness?: 'claude' | 'kilo' | null
}

export type UpdateTaskInput = {
	title?: string
	description?: string
	state?: string
	priority?: string
	tags?: string[]
	assignee?: string | null
	boardId?: string | null
	relations?: Array<{ type: 'blocks' | 'related' | 'duplicate'; taskId: string }>
	planning?: TaskPlanningUpdate
	aiAssessment?: AiAssessmentMeta
	waitingOn?: string | null
	live?: boolean
	repo?: string | null
	harness?: 'claude' | 'kilo' | null
}

export type BatchUpdateTasksInput = {
	taskIds: string[]
	set: UpdateTaskInput
}

export type CreateViewInput = {
	name: string
	filter: ViewFilter
}

export type UpdateViewInput = {
	name?: string
	filter?: ViewFilter
}

export type CreateBoardInput = {
	name: string
	description?: string
	color?: string
}

export type UpdateBoardInput = {
	name?: string
	description?: string
	color?: string
	order?: number
}

export const DEFAULT_PROJECT: Omit<Project, 'createdBy' | 'createdAt'> = {
	id: 'default',
	name: 'Default',
}

export const DEFAULT_SCOPES: Omit<Scope, 'createdBy' | 'createdAt'>[] = [
	{
		id: 'void',
		projectId: DEFAULT_PROJECT.id,
		name: 'Void',
		prefix: 'VO',
		states: ['todo', 'in-progress', 'review', 'done', 'cancelled'],
		priorities: ['low', 'medium', 'high', 'critical'],
		defaultTags: ['bug', 'enhancement', 'combat', 'ui', 'engine'],
	},
	{
		id: 'editor',
		projectId: DEFAULT_PROJECT.id,
		name: 'Editor',
		prefix: 'ED',
		states: ['todo', 'in-progress', 'review', 'done', 'cancelled'],
		priorities: ['low', 'medium', 'high', 'critical'],
		defaultTags: ['bug', 'enhancement', 'schema', 'ui'],
	},
	{
		id: 'global',
		projectId: DEFAULT_PROJECT.id,
		name: 'Global',
		prefix: 'GL',
		states: ['todo', 'in-progress', 'review', 'done', 'cancelled'],
		priorities: ['low', 'medium', 'high', 'critical'],
		defaultTags: ['bug', 'enhancement', 'infra'],
	},
]

export type CommentAuthorKind = 'agent' | 'human' | 'system'

/** One message in a task conversation. Append-only: comments are never edited. */
export type Comment = {
	/** Sortable id: creation time then a random suffix. Doubles as the paging cursor. */
	id: string
	scopeId: string
	taskId: string
	/** The authenticated account that wrote it (audit trail, not editable). */
	authorId: string
	authorKind: CommentAuthorKind
	/** Display label: the agent's chosen name, its handle, a person's name, or a free label. */
	author: string
	/** Agent handle of the account, set by the server for agent comments; lets readers find the profile. */
	authorHandle?: string
	body: string
	createdAt: string
}

export type CreateCommentInput = {
	body: string
	authorKind?: CommentAuthorKind
	author?: string
}

export type CommentPage = {
	comments: Comment[]
	/** Pass as `after` to get the next page; null when this was the last page. */
	nextCursor: string | null
	/** Total comments on the task. */
	total: number
}
