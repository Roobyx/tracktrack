import { getStorageAdapter } from './storage/index.ts'

/**
 * How an agent presents itself in conversations: a name and a picture. Kept
 * apart from presence because presence is rewritten by every heartbeat and
 * goes stale, while a profile should outlive a machine being offline.
 */
export type AgentProfile = {
	handle: string
	displayName: string | null
	avatarUrl: string | null
	updatedAt: string
	reportedBy: string
}

export type ProfileInput = {
	displayName?: string
	avatarUrl?: string
}

const profilePath = (handle: string): string => `profiles/${handle}.json`

/**
 * Comma separated list of origins avatars may come from, e.g.
 * `http://100.100.245.252:8787`. Empty or unset means any http(s) URL.
 */
export function resolveAvatarOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
	return (env.TRACKTRACK_AVATAR_ORIGINS ?? '')
		.split(',')
		.map((origin) => origin.trim().replace(/\/+$/, '').toLowerCase())
		.filter((origin) => origin !== '')
}

export function isAllowedAvatarUrl(
	url: string,
	origins: string[] = resolveAvatarOrigins(),
): boolean {
	let parsed: URL
	try {
		parsed = new URL(url)
	} catch {
		return false
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
	if (parsed.username || parsed.password) return false
	return origins.length === 0 || origins.includes(parsed.origin.toLowerCase())
}

export async function getProfile(handle: string): Promise<AgentProfile | null> {
	const { data } = await getStorageAdapter().readValue<AgentProfile>(profilePath(handle))
	return data
}

/**
 * Stores the fields that were sent and keeps the others. Heartbeats repeat the
 * same values every minute, so nothing is written when nothing changed.
 * Returns null when there was nothing to store.
 */
export async function setProfile(
	handle: string,
	input: ProfileInput,
	reportedBy: string,
): Promise<AgentProfile | null> {
	if (input.displayName === undefined && input.avatarUrl === undefined) return null
	const current = await getProfile(handle)
	const displayName = input.displayName ?? current?.displayName ?? null
	const avatarUrl = input.avatarUrl ?? current?.avatarUrl ?? null
	if (current && current.displayName === displayName && current.avatarUrl === avatarUrl) {
		return current
	}
	const profile: AgentProfile = {
		handle,
		displayName,
		avatarUrl,
		updatedAt: new Date().toISOString(),
		reportedBy,
	}
	await getStorageAdapter().writeValue(profilePath(handle), profile)
	return profile
}

export async function listProfiles(): Promise<AgentProfile[]> {
	const adapter = getStorageAdapter()
	const profiles: AgentProfile[] = []
	for (const path of await adapter.listValues('profiles/')) {
		const { data } = await adapter.readValue<AgentProfile>(path)
		if (data) profiles.push(data)
	}
	return profiles
}
