import type { Task } from './types.ts'

/**
 * Why an agent is being asked to look at a task.
 * - `waitingOn`: the turn was handed to it.
 * - `comment`: someone commented on a task that is waiting on it.
 * - `manual`: another agent or a human asked for it explicitly.
 */
export type WakeReason = 'waitingOn' | 'comment' | 'manual'

export type WakeEvent = {
	event: 'wake'
	/** Agent handle that should act. */
	handle: string
	scopeId: string
	taskId: string
	reason: WakeReason
	/** The sender expects a quick reply. */
	live: boolean
	/** Repository name the sender asked for (an identifier, validated); absent when none. */
	repo?: string
	/** Coding agent the sender asked for; absent when none. */
	harness?: 'claude' | 'kilo'
}

export type TrackEvent = WakeEvent

type Listener = (event: TrackEvent) => void

const listeners = new Set<Listener>()

/**
 * Subscribe to events raised by this process. Events are not shared between
 * the API and MCP processes: each one delivers the events of the writes it
 * handled itself.
 */
export function onTrackEvent(listener: Listener): () => void {
	listeners.add(listener)
	return () => listeners.delete(listener)
}

export function emitTrackEvent(event: TrackEvent): void {
	for (const listener of listeners) {
		try {
			listener(event)
		} catch (error) {
			console.error('[tracktrack] event listener failed:', error)
		}
	}
}

/** "human" is a person, not an agent: nothing to wake. */
export function isWakeTarget(handle: string | null | undefined): handle is string {
	return Boolean(handle) && handle !== 'human'
}

/** Raises a wake event for a task unless it is paused, deleted or has no agent to wake. */
export function emitWakeForTask(
	task: Task,
	handle: string | null | undefined,
	reason: WakeReason,
): boolean {
	if (!isWakeTarget(handle) || task.paused || task.deletedAt) return false
	emitTrackEvent({
		event: 'wake',
		handle,
		scopeId: task.scopeId,
		taskId: task.id,
		reason,
		live: Boolean(task.live),
		...(task.repo ? { repo: task.repo } : {}),
		...(task.harness ? { harness: task.harness } : {}),
	})
	return true
}
