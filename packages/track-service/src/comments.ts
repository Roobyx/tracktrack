import { emitWakeForTask } from './events.ts'
import { ensureProfile } from './profiles.ts'
import { getStorageAdapter } from './storage/index.ts'
import { getTask } from './tasks.ts'
import type { Comment, CommentAuthorKind, CommentPage, CreateCommentInput } from './types.ts'

/** Default and hard limit for one page of comments. */
export const DEFAULT_COMMENT_PAGE_SIZE = 50
export const MAX_COMMENT_PAGE_SIZE = 200

const commentPrefix = (scopeId: string, taskId: string): string => `comments/${scopeId}/${taskId}/`
const commentPath = (scopeId: string, taskId: string, id: string): string =>
	`${commentPrefix(scopeId, taskId)}${id}.json`

/**
 * Comment ids sort lexicographically in creation order: a zero-padded
 * millisecond timestamp followed by a random suffix for ties. Every comment is
 * its own record, so two agents posting at the same moment never overwrite
 * each other (unlike a task description, which is replaced wholesale).
 */
let lastCommentStamp = 0

function newCommentId(): string {
	// Strictly increasing inside one process, so comments written in the same
	// millisecond keep their order; the suffix only separates other processes.
	lastCommentStamp = Math.max(Date.now(), lastCommentStamp + 1)
	return `${lastCommentStamp.toString().padStart(15, '0')}-${crypto.randomUUID().slice(0, 8)}`
}

export function clampCommentPageSize(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) return DEFAULT_COMMENT_PAGE_SIZE
	return Math.min(Math.max(Math.trunc(value), 1), MAX_COMMENT_PAGE_SIZE)
}

export type CommentAuthor = {
	userId: string
	/** Human display name of the account. */
	name: string
	/** Agent handle of the account, when it is an agent. */
	agent?: string | null
}

export async function addComment(
	scopeId: string,
	taskId: string,
	input: CreateCommentInput,
	author: CommentAuthor,
): Promise<Comment> {
	const kind: CommentAuthorKind = input.authorKind ?? (author.agent ? 'agent' : 'human')
	const profile =
		kind === 'agent' && author.agent ? await ensureProfile(author.agent, 'tracktrack') : null
	const comment: Comment = {
		id: newCommentId(),
		scopeId,
		taskId,
		authorId: author.userId,
		authorKind: kind,
		author: input.author?.trim() || profile?.displayName || author.agent || author.name,
		...(kind === 'agent' && author.agent ? { authorHandle: author.agent } : {}),
		body: input.body,
		createdAt: new Date().toISOString(),
	}
	await getStorageAdapter().writeValue(commentPath(scopeId, taskId, comment.id), comment)
	// A comment on a task that is waiting on someone else's agent asks that agent
	// to look; a comment from the agent the task waits on does not wake itself.
	const task = await getTask(scopeId, taskId)
	if (task && task.waitingOn && task.waitingOn !== author.agent) {
		emitWakeForTask(task, task.waitingOn, 'comment')
	}
	return comment
}

/**
 * Oldest-first page of comments. `after` is the id of the last comment already
 * seen (the `nextCursor` of the previous page), so a poller only ever fetches
 * what is new and long threads can be read in small pieces.
 */
export async function listComments(
	scopeId: string,
	taskId: string,
	options: { after?: string | null; limit?: number } = {},
): Promise<CommentPage> {
	const adapter = getStorageAdapter()
	const prefix = commentPrefix(scopeId, taskId)
	const limit = clampCommentPageSize(options.limit)
	const ids = (await adapter.listValues(prefix))
		.map((path) => path.slice(prefix.length).replace(/\.json$/, ''))
		.filter((id) => id.length > 0 && !id.includes('/'))
		.sort()
	const after = options.after ?? null
	const remaining = after ? ids.filter((id) => id > after) : ids
	const pageIds = remaining.slice(0, limit)
	const comments: Comment[] = []
	for (const id of pageIds) {
		const { data } = await adapter.readValue<Comment>(commentPath(scopeId, taskId, id))
		if (data) comments.push(data)
	}
	const hasMore = remaining.length > pageIds.length
	return {
		comments,
		nextCursor: hasMore ? (pageIds[pageIds.length - 1] ?? null) : null,
		total: ids.length,
	}
}

export async function countComments(scopeId: string, taskId: string): Promise<number> {
	return (await getStorageAdapter().listValues(commentPrefix(scopeId, taskId))).length
}
