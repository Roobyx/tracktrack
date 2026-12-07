import { beforeEach, describe, expect, it } from 'vitest'
import { addComment } from './comments.ts'
import { getPresence, listPresence, setPresence } from './presence.ts'
import { getProfile, isAllowedAvatarUrl, resolveAvatarOrigins, setProfile } from './profiles.ts'
import { SqliteStorageAdapter, setStorageAdapter } from './storage/index.ts'
import { validateSetPresence } from './validation.ts'

const avatar = 'http://100.100.245.252:8787/images/ragnaros.png'

describe('agent profiles', () => {
	beforeEach(() => {
		setStorageAdapter(new SqliteStorageAdapter(':memory:'))
	})

	it('stores nothing when neither field is sent', async () => {
		expect(await setProfile('void', {}, 'loadout')).toBeNull()
		expect(await getProfile('void')).toBeNull()
	})

	it('keeps the fields that were not sent and does not rewrite an unchanged profile', async () => {
		const first = await setProfile(
			'void',
			{ displayName: 'Ragnaros', avatarUrl: avatar },
			'loadout',
		)
		const renamed = await setProfile('void', { displayName: 'Norushen' }, 'loadout')
		expect(renamed).toMatchObject({ displayName: 'Norushen', avatarUrl: avatar })
		const same = await setProfile('void', { displayName: 'Norushen' }, 'loadout')
		expect(same?.updatedAt).toBe(renamed?.updatedAt)
		expect(first?.displayName).toBe('Ragnaros')
	})

	it('shows the profile in presence, and keeps it when the agent is offline or never reported', async () => {
		await setProfile('void', { displayName: 'Ragnaros', avatarUrl: avatar }, 'loadout')
		expect(await getPresence('void')).toMatchObject({
			state: 'unknown',
			displayName: 'Ragnaros',
			avatarUrl: avatar,
		})
		await setPresence('packpack', 'idle', 'loadout')
		const rows = await listPresence()
		expect(rows.map((r) => r.handle)).toEqual(['packpack', 'void'])
		expect(rows.find((r) => r.handle === 'packpack')).toMatchObject({
			displayName: null,
			avatarUrl: null,
		})
	})

	it('labels an agent comment with the display name and records the handle', async () => {
		await setProfile('void', { displayName: 'Ragnaros' }, 'loadout')
		const agent = { userId: 'u1', name: 'Void Agent', agent: 'void' }
		const named = await addComment('s', 't', { body: 'hi' }, agent)
		expect(named).toMatchObject({
			author: 'Ragnaros',
			authorHandle: 'void',
			authorKind: 'agent',
		})
		const explicit = await addComment('s', 't', { body: 'hi', author: 'Custom' }, agent)
		expect(explicit.author).toBe('Custom')
		const human = await addComment('s', 't', { body: 'hi', authorKind: 'human' }, agent)
		expect(human.authorHandle).toBeUndefined()
		expect(human.author).toBe('void')
	})

	it('limits avatar origins when configured', () => {
		expect(isAllowedAvatarUrl(avatar, [])).toBe(true)
		expect(isAllowedAvatarUrl(avatar, ['http://100.100.245.252:8787'])).toBe(true)
		expect(
			isAllowedAvatarUrl('http://evil.example/a.png', ['http://100.100.245.252:8787']),
		).toBe(false)
		expect(isAllowedAvatarUrl('javascript:alert(1)', [])).toBe(false)
		expect(isAllowedAvatarUrl('http://user:pw@host/a.png', [])).toBe(false)
		expect(resolveAvatarOrigins({ TRACKTRACK_AVATAR_ORIGINS: ' http://A:1/ , ' })).toEqual([
			'http://a:1',
		])
	})

	it('validates the presence payload fields', () => {
		expect(
			validateSetPresence({
				handle: 'void',
				state: 'idle',
				displayName: 'Ragnaros',
				avatarUrl: avatar,
			}),
		).toMatchObject({ displayName: 'Ragnaros' })
		expect(() =>
			validateSetPresence({ handle: 'void', state: 'idle', displayName: '' }),
		).toThrow()
		expect(() =>
			validateSetPresence({ handle: 'void', state: 'idle', avatarUrl: 'ftp://x/a.png' }),
		).toThrow()
	})
})
