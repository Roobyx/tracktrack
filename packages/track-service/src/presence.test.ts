import { beforeEach, describe, expect, it } from 'vitest'
import {
	getPresence,
	listPresence,
	resolvePresenceTtlSeconds,
	setPresence,
	toPresenceView,
} from './presence.ts'
import { SqliteStorageAdapter, setStorageAdapter } from './storage/index.ts'

describe('presence', () => {
	beforeEach(() => {
		setStorageAdapter(new SqliteStorageAdapter(':memory:'))
	})

	it('is unknown until something reports', async () => {
		expect(await getPresence('packpack')).toEqual({
			handle: 'packpack',
			state: 'unknown',
			updatedAt: null,
			ageSeconds: null,
			displayName: null,
			avatarUrl: null,
			status: null,
		})
	})

	it('returns the reported state while it is fresh', async () => {
		await setPresence('packpack', 'running', 'loadout')
		expect(await getPresence('packpack')).toMatchObject({ state: 'running', ageSeconds: 0 })
	})

	it('becomes offline when the machine stops reporting, but keeps disabled visible while fresh', async () => {
		const record = await setPresence('void', 'idle', 'loadout')
		const later = new Date(Date.parse(record.updatedAt) + 181_000)
		expect(toPresenceView('void', record, later, 180)).toMatchObject({ state: 'offline' })
		const soon = new Date(Date.parse(record.updatedAt) + 60_000)
		expect(toPresenceView('void', record, soon, 180)).toMatchObject({
			state: 'idle',
			ageSeconds: 60,
		})
		const disabled = await setPresence('void', 'disabled', 'loadout')
		expect(toPresenceView('void', disabled, new Date(), 180).state).toBe('disabled')
	})

	it('lists every handle, sorted, and keeps the last report per handle', async () => {
		await setPresence('void', 'idle', 'a')
		await setPresence('packpack', 'idle', 'b')
		await setPresence('void', 'running', 'a')
		const all = await listPresence()
		expect(all.map((p) => [p.handle, p.state])).toEqual([
			['packpack', 'idle'],
			['void', 'running'],
		])
	})

	it('reads the lifetime from the environment with a safe default', () => {
		expect(resolvePresenceTtlSeconds({})).toBe(180)
		expect(resolvePresenceTtlSeconds({ TRACKTRACK_PRESENCE_TTL_SECONDS: '30' })).toBe(30)
		expect(resolvePresenceTtlSeconds({ TRACKTRACK_PRESENCE_TTL_SECONDS: '0' })).toBe(180)
		expect(resolvePresenceTtlSeconds({ TRACKTRACK_PRESENCE_TTL_SECONDS: 'x' })).toBe(180)
	})
})
