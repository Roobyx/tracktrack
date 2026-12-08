import { beforeEach, describe, expect, it } from 'vitest'
import { getPresence, listPresence } from './presence.ts'
import { clearStatus, getStatus, setStatus, toStatusView } from './status.ts'
import { SqliteStorageAdapter, setStorageAdapter } from './storage/index.ts'
import { validateSetStatus } from './validation.ts'

describe('agent status', () => {
	beforeEach(() => {
		setStorageAdapter(new SqliteStorageAdapter(':memory:'))
	})

	it('is none until the agent reports, then follows its reports', async () => {
		expect(await getStatus('void')).toBeNull()
		await setStatus('void', {
			scopeId: 's',
			taskId: 't',
			activity: 'running tests',
			progress: 40,
		})
		expect(await getStatus('void')).toMatchObject({
			scopeId: 's',
			taskId: 't',
			activity: 'running tests',
			progress: 40,
		})
		await setStatus('void', { scopeId: 's', taskId: 't', activity: 'fixing' })
		expect((await getStatus('void'))?.progress).toBeNull()
		await clearStatus('void')
		expect(await getStatus('void')).toBeNull()
	})

	it('expires when nobody refreshes it', async () => {
		const record = await setStatus('void', { scopeId: 's', taskId: 't', activity: 'x' })
		const later = new Date(Date.parse(record.updatedAt) + 901_000)
		expect(toStatusView(record, later, 900)).toBeNull()
		expect(
			toStatusView(record, new Date(Date.parse(record.updatedAt) + 60_000), 900),
		).toMatchObject({
			ageSeconds: 60,
		})
	})

	it('shows up in presence, including for an agent that never sent a heartbeat', async () => {
		await setStatus('void', { scopeId: 's', taskId: 't', activity: 'reading the spec' })
		expect((await getPresence('void')).status).toMatchObject({ activity: 'reading the spec' })
		const rows = await listPresence()
		expect(rows).toHaveLength(0)
	})

	it('validates the payload', () => {
		expect(
			validateSetStatus({ scopeId: 's', taskId: 't', activity: 'ok', progress: 100 }),
		).toBeTruthy()
		expect(() => validateSetStatus({ scopeId: 's', taskId: 't', activity: '' })).toThrow()
		expect(() =>
			validateSetStatus({ scopeId: 's', taskId: 't', activity: 'x'.repeat(201) }),
		).toThrow()
		expect(() =>
			validateSetStatus({ scopeId: 's', taskId: 't', activity: 'x', progress: 101 }),
		).toThrow()
		expect(() =>
			validateSetStatus({ scopeId: 's', taskId: 't', activity: 'x', progress: 1.5 }),
		).toThrow()
	})
})
