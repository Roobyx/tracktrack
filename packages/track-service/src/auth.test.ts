import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
	API_TOKEN_PREFIX,
	createApiToken,
	createUser,
	findSessionByToken,
	findUserByAgent,
	getApiTokens,
	getUsers,
	login,
	revokeApiToken,
	updateUser,
	verifyStoredPin,
} from './auth.ts'
import { getStorageAdapter, SqliteStorageAdapter, setStorageAdapter } from './storage/index.ts'
import type { StoredPinHash } from './types.ts'
import { validateCreateUser, validateUpdateUser } from './validation.ts'

const DAY_MS = 24 * 60 * 60 * 1000

describe('pin hashing', () => {
	beforeEach(() => {
		setStorageAdapter(new SqliteStorageAdapter(':memory:'))
	})

	it('stores scrypt hashes for created users', async () => {
		await createUser({ name: 'alice', pin: '123456', createdBy: 'system' })
		const [user] = await getUsers()
		expect(typeof user.pin).toBe('object')
		const stored = user.pin as StoredPinHash
		expect(stored.salt).toBeTruthy()
		expect(stored.hash).toBeTruthy()
		expect(verifyStoredPin('123456', user.pin).matches).toBe(true)
		expect(verifyStoredPin('654321', user.pin).matches).toBe(false)
	})

	it('migrates legacy plaintext pins on successful login', async () => {
		await getStorageAdapter().writeValue('users.json', [
			{
				id: 'u1',
				name: 'bob',
				pin: '123456',
				role: 'user',
				createdAt: '2026-01-01T00:00:00.000Z',
				createdBy: 'system',
			},
		])

		const result = await login('bob', '123456')
		expect(result).not.toBeNull()
		expect(result?.user.name).toBe('bob')

		const [user] = await getUsers()
		expect(typeof user.pin).toBe('object')
		expect(verifyStoredPin('123456', user.pin).matches).toBe(true)
	})

	it('rejects a wrong pin without migrating anything', async () => {
		await getStorageAdapter().writeValue('users.json', [
			{
				id: 'u1',
				name: 'bob',
				pin: '123456',
				role: 'user',
				createdAt: '2026-01-01T00:00:00.000Z',
				createdBy: 'system',
			},
		])

		await expect(login('bob', '000000')).resolves.toBeNull()
		const [user] = await getUsers()
		expect(user.pin).toBe('123456')
	})
})

describe('sessions', () => {
	beforeEach(() => {
		setStorageAdapter(new SqliteStorageAdapter(':memory:'))
	})

	afterEach(() => {
		vi.unstubAllEnvs()
	})

	it('creates sessions lasting 30 days by default', async () => {
		await createUser({ name: 'carol', pin: '123456', createdBy: 'system' })
		const result = await login('carol', '123456')
		expect(result).not.toBeNull()
		const span =
			new Date(result?.session.expiresAt ?? '').getTime() -
			new Date(result?.session.createdAt ?? '').getTime()
		expect(span).toBe(30 * DAY_MS)
	})

	it('honors the TRACKTRACK_SESSION_DAYS override', async () => {
		vi.stubEnv('TRACKTRACK_SESSION_DAYS', '7')
		await createUser({ name: 'dora', pin: '123456', createdBy: 'system' })
		const result = await login('dora', '123456')
		expect(result).not.toBeNull()
		const span =
			new Date(result?.session.expiresAt ?? '').getTime() -
			new Date(result?.session.createdAt ?? '').getTime()
		expect(span).toBe(7 * DAY_MS)
	})

	it('extends a used session past its half-life (sliding expiration)', async () => {
		await createUser({ name: 'erin', pin: '123456', createdBy: 'system' })
		const result = await login('erin', '123456')
		expect(result).not.toBeNull()
		const original = result?.session
		expect(original).toBeDefined()
		const nearExpiry = new Date(Date.now() + 0.1 * 30 * DAY_MS).toISOString()
		await getStorageAdapter().writeValue('sessions.json', [
			{ ...original, expiresAt: nearExpiry },
		])
		const found = await findSessionByToken(original?.token ?? '')
		expect(found).not.toBeNull()
		expect(new Date(found?.expiresAt ?? '').getTime()).toBeGreaterThan(
			new Date(nearExpiry).getTime(),
		)
	})

	it('leaves sessions above their half-life untouched', async () => {
		await createUser({ name: 'finn', pin: '123456', createdBy: 'system' })
		const result = await login('finn', '123456')
		expect(result).not.toBeNull()
		const original = result?.session
		expect(original).toBeDefined()
		const farExpiry = new Date(Date.now() + 0.9 * 30 * DAY_MS).toISOString()
		await getStorageAdapter().writeValue('sessions.json', [
			{ ...original, expiresAt: farExpiry },
		])
		const found = await findSessionByToken(original?.token ?? '')
		expect(found?.expiresAt).toBe(farExpiry)
	})

	it('rejects expired sessions', async () => {
		await createUser({ name: 'gabe', pin: '123456', createdBy: 'system' })
		const result = await login('gabe', '123456')
		expect(result).not.toBeNull()
		const original = result?.session
		expect(original).toBeDefined()
		await getStorageAdapter().writeValue('sessions.json', [
			{ ...original, expiresAt: new Date(Date.now() - DAY_MS).toISOString() },
		])
		expect(await findSessionByToken(original?.token ?? '')).toBeNull()
	})
})

describe('api tokens', () => {
	beforeEach(() => {
		setStorageAdapter(new SqliteStorageAdapter(':memory:'))
	})

	afterEach(() => {
		vi.useRealTimers()
		vi.unstubAllEnvs()
	})

	async function makeAgent() {
		return createUser({ name: 'void-agent', pin: '123456', createdBy: 'system' })
	}

	it('authenticates a created token as its user without a login', async () => {
		const user = await makeAgent()
		const { token, secret } = await createApiToken({
			userId: user.id,
			label: 'void',
			createdBy: 'system',
		})
		expect(secret.startsWith(API_TOKEN_PREFIX)).toBe(true)
		expect(token.prefix).toBe(secret.slice(0, API_TOKEN_PREFIX.length + 8))
		const session = await findSessionByToken(secret)
		expect(session?.userId).toBe(user.id)
	})

	it('stores only a hash, never the secret', async () => {
		const user = await makeAgent()
		const { secret } = await createApiToken({
			userId: user.id,
			label: 'x',
			createdBy: 'system',
		})
		const raw = JSON.stringify(await getApiTokens())
		expect(raw).not.toContain(secret)
	})

	it('rejects unknown, revoked and expired tokens', async () => {
		const user = await makeAgent()
		expect(await findSessionByToken(`${API_TOKEN_PREFIX}nope`)).toBeNull()

		const revoked = await createApiToken({ userId: user.id, label: 'r', createdBy: 'system' })
		expect(await revokeApiToken(revoked.token.id)).toBe(true)
		expect(await findSessionByToken(revoked.secret)).toBeNull()
		expect(await revokeApiToken('missing')).toBe(false)

		vi.useFakeTimers()
		vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
		const expiring = await createApiToken({
			userId: user.id,
			label: 'e',
			createdBy: 'system',
			expiresInDays: 1,
		})
		expect(await findSessionByToken(expiring.secret)).not.toBeNull()
		vi.setSystemTime(new Date('2026-01-03T00:00:00Z'))
		expect(await findSessionByToken(expiring.secret)).toBeNull()
	})

	it('uses TRACKTRACK_API_TOKEN_DAYS as the default expiry', async () => {
		const user = await makeAgent()
		vi.stubEnv('TRACKTRACK_API_TOKEN_DAYS', '7')
		const { token } = await createApiToken({ userId: user.id, label: 'd', createdBy: 'system' })
		expect(token.expiresAt).not.toBeNull()
		const never = await createApiToken({
			userId: user.id,
			label: 'n',
			createdBy: 'system',
			expiresInDays: 0,
		})
		expect(never.token.expiresAt).toBeNull()
	})

	it('throttles lastUsedAt writes', async () => {
		const user = await makeAgent()
		vi.useFakeTimers()
		vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
		const { secret } = await createApiToken({
			userId: user.id,
			label: 't',
			createdBy: 'system',
		})
		await findSessionByToken(secret)
		const first = (await getApiTokens())[0].lastUsedAt
		expect(first).toBe('2026-01-01T00:00:00.000Z')
		vi.setSystemTime(new Date('2026-01-01T00:10:00Z'))
		await findSessionByToken(secret)
		expect((await getApiTokens())[0].lastUsedAt).toBe(first)
		vi.setSystemTime(new Date('2026-01-01T02:00:00Z'))
		await findSessionByToken(secret)
		expect((await getApiTokens())[0].lastUsedAt).toBe('2026-01-01T02:00:00.000Z')
	})

	it('refuses tokens for unknown users or empty labels', async () => {
		await expect(
			createApiToken({ userId: 'ghost', label: 'x', createdBy: 'system' }),
		).rejects.toThrow('User not found')
		const user = await makeAgent()
		await expect(
			createApiToken({ userId: user.id, label: '  ', createdBy: 'system' }),
		).rejects.toThrow('label')
	})
})

describe('agent handles', () => {
	beforeEach(() => {
		setStorageAdapter(new SqliteStorageAdapter(':memory:'))
	})

	it('stores a handle on create and resolves it case-insensitively', async () => {
		const user = await createUser({
			name: 'void-agent',
			pin: '123456',
			agent: 'void',
			createdBy: 'system',
		})
		expect(user.agent).toBe('void')
		expect((await findUserByAgent('VOID'))?.id).toBe(user.id)
	})

	it('keeps handles unique and lets an admin move or clear one', async () => {
		await createUser({ name: 'a', pin: '123456', agent: 'void', createdBy: 'system' })
		const b = await createUser({ name: 'b', pin: '123456', createdBy: 'system' })
		expect(b.agent).toBeNull()
		await expect(updateUser(b.id, { agent: 'Void' })).rejects.toThrow('already used')
		await expect(
			createUser({ name: 'c', pin: '123456', agent: 'void', createdBy: 'system' }),
		).rejects.toThrow('already used')
		expect((await updateUser(b.id, { agent: 'packpack' }))?.agent).toBe('packpack')
		expect((await updateUser(b.id, { agent: null }))?.agent).toBeNull()
	})

	it('validates the handle format and normalises case', () => {
		expect(validateCreateUser({ name: 'x', pin: '123456', agent: ' Void ' }).agent).toBe('void')
		for (const bad of ['1abc', 'has space', 'a'.repeat(33), '', 'ünï']) {
			expect(() => validateCreateUser({ name: 'x', pin: '123456', agent: bad })).toThrow()
		}
		expect(validateUpdateUser({ agent: null }).agent).toBeNull()
	})

	it('records the project limit on a token and returns it with the session', async () => {
		const user = await createUser({ name: 'a', pin: '123456', createdBy: 'system' })
		const { token, secret } = await createApiToken({
			userId: user.id,
			label: 'p',
			createdBy: 'system',
			projectId: 'game',
		})
		expect(token.projectId).toBe('game')
		expect((await findSessionByToken(secret))?.projectId).toBe('game')
		const open = await createApiToken({ userId: user.id, label: 'o', createdBy: 'system' })
		expect((await findSessionByToken(open.secret))?.projectId).toBeNull()
	})
})
