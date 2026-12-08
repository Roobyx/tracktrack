import { getStorageAdapter } from './storage/index.ts'

/** What an agent says it is doing right now, so a watcher can follow the work. */
export type AgentStatus = {
	handle: string
	scopeId: string
	taskId: string
	/** One line, e.g. "running tests". */
	activity: string
	/** 0-100 when the agent can tell, otherwise null. */
	progress: number | null
	updatedAt: string
}

export type AgentStatusView = Omit<AgentStatus, 'handle'> & { ageSeconds: number }

export const DEFAULT_STATUS_TTL_SECONDS = 900

const statusPath = (handle: string): string => `status/${handle}.json`

export function resolveStatusTtlSeconds(env: NodeJS.ProcessEnv = process.env): number {
	const value = Number.parseInt(env.TRACKTRACK_STATUS_TTL_SECONDS ?? '', 10)
	return Number.isFinite(value) && value >= 1 ? value : DEFAULT_STATUS_TTL_SECONDS
}

export async function setStatus(
	handle: string,
	input: { scopeId: string; taskId: string; activity: string; progress?: number | null },
): Promise<AgentStatus> {
	const status: AgentStatus = {
		handle,
		scopeId: input.scopeId,
		taskId: input.taskId,
		activity: input.activity,
		progress: input.progress ?? null,
		updatedAt: new Date().toISOString(),
	}
	await getStorageAdapter().writeValue(statusPath(handle), status)
	return status
}

export async function clearStatus(handle: string): Promise<void> {
	await getStorageAdapter().deleteValue(statusPath(handle))
}

/** A status that nobody refreshed within the TTL is stale and reads as none. */
export function toStatusView(
	record: AgentStatus | null,
	now: Date = new Date(),
	ttlSeconds: number = resolveStatusTtlSeconds(),
): AgentStatusView | null {
	if (!record) return null
	const ageSeconds = Math.max(
		0,
		Math.round((now.getTime() - Date.parse(record.updatedAt)) / 1000),
	)
	if (ageSeconds > ttlSeconds) return null
	const { handle: _handle, ...rest } = record
	return { ...rest, ageSeconds }
}

export async function getStatus(handle: string, now?: Date): Promise<AgentStatusView | null> {
	const { data } = await getStorageAdapter().readValue<AgentStatus>(statusPath(handle))
	return toStatusView(data, now)
}

export async function listStatuses(): Promise<Map<string, AgentStatus>> {
	const adapter = getStorageAdapter()
	const statuses = new Map<string, AgentStatus>()
	for (const path of await adapter.listValues('status/')) {
		const { data } = await adapter.readValue<AgentStatus>(path)
		if (data) statuses.set(data.handle, data)
	}
	return statuses
}
