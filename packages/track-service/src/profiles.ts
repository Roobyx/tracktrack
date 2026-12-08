import { getStorageAdapter } from './storage/index.ts'

/**
 * How an agent presents itself in conversations: a name and a picture. Kept
 * apart from presence because presence is rewritten by every heartbeat and
 * goes stale, while a profile should outlive a machine being offline.
 *
 * `source` says who chose it: `reported` (a machine or an admin sent it) or
 * `deepthought` (this service drew it from the naming service). A reported
 * profile is never replaced by a drawn one.
 */
export type AgentProfile = {
	handle: string
	displayName: string | null
	avatarUrl: string | null
	/** deepThought slug when the name was drawn from the naming service. */
	slug?: string | null
	source?: 'reported' | 'deepthought'
	updatedAt: string
	reportedBy: string
}

export type ProfileInput = {
	displayName?: string
	avatarUrl?: string
}

const profilePath = (handle: string): string => `profiles/${handle}.json`

const trimOrigin = (value: string): string => value.trim().replace(/\/+$/, '')

/** Base URL of the naming service as this server reaches it; empty = no integration. */
export function resolveDeepThoughtUrl(env: NodeJS.ProcessEnv = process.env): string {
	return trimOrigin(env.TRACKTRACK_DEEPTHOUGHT_URL ?? '')
}

/** Base URL browsers use for avatars; defaults to the one this server calls. */
export function resolveDeepThoughtPublicUrl(env: NodeJS.ProcessEnv = process.env): string {
	return trimOrigin(env.TRACKTRACK_DEEPTHOUGHT_PUBLIC_URL ?? '') || resolveDeepThoughtUrl(env)
}

/**
 * Comma separated list of origins avatars may come from, e.g.
 * `http://100.100.245.252:8787`. Empty or unset means any http(s) URL. The
 * naming service's own origin is always accepted once a list is set.
 */
export function resolveAvatarOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
	const listed = (env.TRACKTRACK_AVATAR_ORIGINS ?? '')
		.split(',')
		.map((origin) => trimOrigin(origin).toLowerCase())
		.filter((origin) => origin !== '')
	if (listed.length === 0) return listed
	for (const base of [resolveDeepThoughtUrl(env), resolveDeepThoughtPublicUrl(env)]) {
		try {
			if (base) listed.push(new URL(base).origin.toLowerCase())
		} catch {}
	}
	return [...new Set(listed)]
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
	if (
		current &&
		current.displayName === displayName &&
		current.avatarUrl === avatarUrl &&
		current.source !== 'deepthought'
	) {
		return current
	}
	const profile: AgentProfile = {
		handle,
		displayName,
		avatarUrl,
		slug: null,
		source: 'reported',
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

type NameEntry = { name: string; slug: string; image: string; image_url?: string }

/** How long a failed lookup is remembered, so an outage costs one timeout, not one per comment. */
const LOOKUP_COOLDOWN_MS = 60_000
const LOOKUP_TIMEOUT_MS = 3_000
let lookupFailedAt = 0
const inFlight = new Map<string, Promise<AgentProfile | null>>()

/** Test hook: forget a remembered failure. */
export function resetNameLookupCooldown(): void {
	lookupFailedAt = 0
}

async function fetchEntry(base: string, path: string): Promise<NameEntry | null> {
	const response = await fetch(`${base}${path}`, {
		signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
	})
	if (!response.ok) return null
	const body = (await response.json()) as Partial<NameEntry>
	if (typeof body.name !== 'string' || typeof body.slug !== 'string') return null
	return {
		name: body.name,
		slug: body.slug,
		image: typeof body.image === 'string' ? body.image : '',
		image_url: typeof body.image_url === 'string' ? body.image_url : undefined,
	}
}

function avatarFor(entry: NameEntry): string | null {
	const publicBase = resolveDeepThoughtPublicUrl()
	const url = entry.image.startsWith('/')
		? `${publicBase}${entry.image}`
		: (entry.image_url ?? '')
	return url && isAllowedAvatarUrl(url) ? url : null
}

/**
 * Draws a name and picture for an agent that has none, once, from the naming
 * service, and keeps them. Never replaces a name somebody reported. Fails
 * soft: with no service configured, or when it is down, the agent simply stays
 * unnamed and its handle is shown. `force` replaces a drawn profile (re-roll).
 */
export async function ensureProfile(
	handle: string,
	reportedBy: string,
	options: { force?: boolean; slug?: string } = {},
): Promise<AgentProfile | null> {
	const base = resolveDeepThoughtUrl()
	const existing = await getProfile(handle)
	if (!base) return existing
	const replace = Boolean(options.force || options.slug)
	if (existing?.displayName && !replace) return existing
	if (!replace && Date.now() - lookupFailedAt < LOOKUP_COOLDOWN_MS) return existing
	const pending = inFlight.get(handle)
	if (pending) return pending
	const task = (async () => {
		try {
			const taken = (await listProfiles())
				.filter((p) => p.handle !== handle && p.displayName)
				.map((p) => p.displayName as string)
			const current = existing?.displayName ?? ''
			const path = options.slug
				? `/v1/names/${encodeURIComponent(options.slug)}`
				: `/v1/names/random?exclude=${encodeURIComponent(taken.join(','))}&current=${encodeURIComponent(current)}`
			const entry = await fetchEntry(base, path)
			if (!entry) {
				if (!options.slug) lookupFailedAt = Date.now()
				return existing
			}
			const profile: AgentProfile = {
				handle,
				displayName: entry.name.slice(0, 64),
				avatarUrl: avatarFor(entry),
				slug: entry.slug,
				source: 'deepthought',
				updatedAt: new Date().toISOString(),
				reportedBy,
			}
			await getStorageAdapter().writeValue(profilePath(handle), profile)
			return profile
		} catch {
			lookupFailedAt = Date.now()
			return existing
		} finally {
			inFlight.delete(handle)
		}
	})()
	inFlight.set(handle, task)
	return task
}
