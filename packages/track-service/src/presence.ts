import { type AgentProfile, getProfile, listProfiles } from './profiles.ts'
import { type AgentStatusView, getStatus, listStatuses, toStatusView } from './status.ts'
import { getStorageAdapter } from './storage/index.ts'

/**
 * What the machine that runs an agent last reported about it.
 * - `idle`: reachable, nothing running.
 * - `waking` / `running`: a wake was accepted / a run is in progress.
 * - `disabled`: the machine is up but automatic waking is switched off.
 */
export const REPORTED_PRESENCE_STATES = ['idle', 'waking', 'running', 'disabled'] as const
export type ReportedPresenceState = (typeof REPORTED_PRESENCE_STATES)[number]

/**
 * What a reader sees: a report that is too old becomes `offline` (the machine
 * stopped reporting), and an agent that never reported is `unknown`.
 */
export type PresenceState = ReportedPresenceState | 'offline' | 'unknown'

export type PresenceRecord = {
	handle: string
	state: ReportedPresenceState
	updatedAt: string
	/** Account that sent the report. */
	reportedBy: string
}

export type PresenceView = {
	handle: string
	state: PresenceState
	updatedAt: string | null
	ageSeconds: number | null
	/** Name the agent goes by in conversations, when it has one. */
	displayName: string | null
	avatarUrl: string | null
	/** What the agent says it is doing right now; null when nothing fresh was reported. */
	status: AgentStatusView | null
}

export const DEFAULT_PRESENCE_TTL_SECONDS = 180

const presencePath = (handle: string): string => `presence/${handle}.json`

export function resolvePresenceTtlSeconds(env: NodeJS.ProcessEnv = process.env): number {
	const value = Number.parseInt(env.TRACKTRACK_PRESENCE_TTL_SECONDS ?? '', 10)
	return Number.isFinite(value) && value >= 1 ? value : DEFAULT_PRESENCE_TTL_SECONDS
}

export async function setPresence(
	handle: string,
	state: ReportedPresenceState,
	reportedBy: string,
): Promise<PresenceRecord> {
	const record: PresenceRecord = {
		handle,
		state,
		updatedAt: new Date().toISOString(),
		reportedBy,
	}
	await getStorageAdapter().writeValue(presencePath(handle), record)
	return record
}

export function toPresenceView(
	handle: string,
	record: PresenceRecord | null,
	now: Date = new Date(),
	ttlSeconds: number = resolvePresenceTtlSeconds(),
	profile: AgentProfile | null = null,
	status: AgentStatusView | null = null,
): PresenceView {
	const displayName = profile?.displayName ?? null
	const avatarUrl = profile?.avatarUrl ?? null
	if (!record) {
		return {
			handle,
			state: 'unknown',
			updatedAt: null,
			ageSeconds: null,
			displayName,
			avatarUrl,
			status,
		}
	}
	const ageSeconds = Math.max(
		0,
		Math.round((now.getTime() - Date.parse(record.updatedAt)) / 1000),
	)
	return {
		handle,
		state: ageSeconds > ttlSeconds ? 'offline' : record.state,
		updatedAt: record.updatedAt,
		ageSeconds,
		displayName,
		avatarUrl,
		status,
	}
}

export async function getPresence(handle: string, now?: Date): Promise<PresenceView> {
	const { data } = await getStorageAdapter().readValue<PresenceRecord>(presencePath(handle))
	return toPresenceView(
		handle,
		data,
		now,
		undefined,
		await getProfile(handle),
		await getStatus(handle, now),
	)
}

export async function listPresence(now?: Date): Promise<PresenceView[]> {
	const adapter = getStorageAdapter()
	const views: PresenceView[] = []
	const profiles = new Map((await listProfiles()).map((p) => [p.handle, p]))
	const statuses = await listStatuses()
	const statusOf = (handle: string) => toStatusView(statuses.get(handle) ?? null, now)
	const seen = new Set<string>()
	for (const path of await adapter.listValues('presence/')) {
		const { data } = await adapter.readValue<PresenceRecord>(path)
		if (!data) continue
		seen.add(data.handle)
		views.push(
			toPresenceView(
				data.handle,
				data,
				now,
				undefined,
				profiles.get(data.handle) ?? null,
				statusOf(data.handle),
			),
		)
	}
	// A profile outlives its presence record, so a named agent never vanishes from the list.
	for (const [handle, profile] of profiles) {
		if (!seen.has(handle)) {
			views.push(toPresenceView(handle, null, now, undefined, profile, statusOf(handle)))
		}
	}
	return views.sort((a, b) => a.handle.localeCompare(b.handle))
}
