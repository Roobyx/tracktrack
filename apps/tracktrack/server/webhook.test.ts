import { createHmac } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createApiToken, createUser } from '@m2/track-service/src/auth'
import { emitTrackEvent, type WakeEvent } from '@m2/track-service/src/events'
import { SqliteStorageAdapter, setStorageAdapter } from '@m2/track-service/src/storage/index.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleApiRequest } from './routes.ts'
import {
	deliverWake,
	listDeliveries,
	readWebhookConfig,
	signWebhookBody,
	startWebhookDelivery,
	type WebhookConfig,
} from './webhook.ts'

const wake: WakeEvent = {
	event: 'wake',
	handle: 'packpack',
	scopeId: 's1',
	taskId: 't1',
	reason: 'waitingOn',
	live: false,
}

let receiver: Server
let received: Array<{ headers: Record<string, string | string[] | undefined>; body: string }> = []
let statuses: number[] = []
let config: WebhookConfig

beforeEach(async () => {
	setStorageAdapter(new SqliteStorageAdapter(':memory:'))
	received = []
	statuses = []
	receiver = createServer((req, res) => {
		let body = ''
		req.on('data', (chunk) => {
			body += chunk
		})
		req.on('end', () => {
			received.push({ headers: req.headers, body })
			res.statusCode = statuses.shift() ?? 200
			res.end('{}')
		})
	})
	const url = await new Promise<string>((resolve) =>
		receiver.listen(0, '127.0.0.1', () =>
			resolve(
				`http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hooks/tracktrack?key=hidden`,
			),
		),
	)
	config = {
		url,
		secret: 'shared-secret',
		timeoutMs: 2000,
		retries: 2,
		backoffMs: 1,
		coalesceMs: 20,
		logMax: 5,
	}
})

afterEach(async () => {
	await new Promise((resolve) => receiver.close(resolve))
})

describe('readWebhookConfig', () => {
	it('is off without a URL or secret, or with a non-http URL', () => {
		expect(readWebhookConfig({})).toBeNull()
		expect(readWebhookConfig({ TRACKTRACK_WEBHOOK_URL: 'http://x' })).toBeNull()
		expect(
			readWebhookConfig({
				TRACKTRACK_WEBHOOK_URL: 'file:///x',
				TRACKTRACK_WEBHOOK_SECRET: 's',
			}),
		).toBeNull()
	})

	it('reads tunables with defaults', () => {
		const read = readWebhookConfig({
			TRACKTRACK_WEBHOOK_URL: 'https://loadout.example/api/hooks/tracktrack',
			TRACKTRACK_WEBHOOK_SECRET: 's',
			TRACKTRACK_WEBHOOK_RETRIES: '0',
		})
		expect(read).toMatchObject({ retries: 0, timeoutMs: 5000, coalesceMs: 2000, logMax: 200 })
	})
})

describe('deliverWake', () => {
	it('sends a payload of ids and flags with a valid HMAC signature', async () => {
		const record = await deliverWake(wake, config)
		expect(record).toMatchObject({ status: 'delivered', attempts: 1, statusCode: 200 })
		expect(received).toHaveLength(1)
		const { headers, body } = received[0]
		const expected = `sha256=${createHmac('sha256', 'shared-secret').update(body).digest('hex')}`
		expect(headers['x-tracktrack-signature']).toBe(expected)
		expect(signWebhookBody('shared-secret', body)).toBe(expected)
		expect(headers['x-tracktrack-delivery']).toBe(record.id)
		const payload = JSON.parse(body)
		expect(Object.keys(payload).sort()).toEqual(
			['at', 'event', 'handle', 'id', 'live', 'reason', 'scopeId', 'taskId'].sort(),
		)
		expect(payload).toMatchObject({ event: 'wake', handle: 'packpack', taskId: 't1' })
	})

	it('retries a 5xx and a 429, then succeeds', async () => {
		statuses = [503, 429, 200]
		const record = await deliverWake(wake, config)
		expect(record).toMatchObject({ status: 'delivered', attempts: 3 })
		expect(received.map((r) => JSON.parse(r.body).id)).toHaveLength(3)
	})

	it('gives up after the retries and records the failure', async () => {
		statuses = [500, 500, 500]
		const record = await deliverWake(wake, config)
		expect(record).toMatchObject({
			status: 'failed',
			attempts: 3,
			statusCode: 500,
			error: 'HTTP 500',
		})
	})

	it('does not retry a client error', async () => {
		statuses = [401]
		const record = await deliverWake(wake, config)
		expect(record).toMatchObject({ status: 'failed', attempts: 1, statusCode: 401 })
	})

	it('records network errors without throwing', async () => {
		const record = await deliverWake(wake, {
			...config,
			url: 'http://127.0.0.1:1/x',
			retries: 1,
		})
		expect(record.status).toBe('failed')
		expect(record.attempts).toBe(2)
		expect(record.statusCode).toBeNull()
	})

	it('keeps the log bounded and never stores the path, query or secret', async () => {
		for (let i = 0; i < 8; i++) await deliverWake(wake, config)
		const records = await listDeliveries(50)
		expect(records).toHaveLength(5)
		const stored = JSON.stringify(records)
		expect(stored).not.toContain('hidden')
		expect(stored).not.toContain('shared-secret')
		expect(records[0].target).toMatch(/^127\.0\.0\.1:\d+$/)
	})
})

describe('startWebhookDelivery', () => {
	it('is a no-op without configuration', () => {
		expect(() => startWebhookDelivery(null)()).not.toThrow()
	})

	it('delivers events and merges quick repeats for the same agent and task', async () => {
		const stop = startWebhookDelivery(config)
		emitTrackEvent(wake)
		emitTrackEvent({ ...wake, reason: 'comment', live: true })
		emitTrackEvent({ ...wake, taskId: 't2' })
		await new Promise((resolve) => setTimeout(resolve, 150))
		stop()
		expect(received).toHaveLength(2)
		const payloads = received.map((r) => JSON.parse(r.body))
		const merged = payloads.find((p) => p.taskId === 't1')
		expect(merged).toMatchObject({ reason: 'waitingOn', live: true })
	})

	it('stops delivering after stop()', async () => {
		const stop = startWebhookDelivery(config)
		stop()
		emitTrackEvent(wake)
		await new Promise((resolve) => setTimeout(resolve, 80))
		expect(received).toHaveLength(0)
	})
})

describe('admin endpoints', () => {
	let apiServer: Server
	let apiBase = ''
	let adminSecret = ''
	let userSecret = ''

	beforeEach(async () => {
		apiServer = createServer((req, res) => void handleApiRequest(req, res))
		apiBase = await new Promise<string>((resolve) =>
			apiServer.listen(0, '127.0.0.1', () =>
				resolve(`http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`),
			),
		)
		const admin = await createUser({
			name: 'boss',
			pin: '123456',
			role: 'admin',
			createdBy: 't',
		})
		const user = await createUser({ name: 'plain', pin: 'abcdef', createdBy: 't' })
		adminSecret = (await createApiToken({ userId: admin.id, label: 'a', createdBy: 't' }))
			.secret
		userSecret = (await createApiToken({ userId: user.id, label: 'u', createdBy: 't' })).secret
		vi.stubEnv('TRACKTRACK_WEBHOOK_URL', config.url)
		vi.stubEnv('TRACKTRACK_WEBHOOK_SECRET', config.secret)
		vi.stubEnv('TRACKTRACK_WEBHOOK_BACKOFF_MS', '1')
	})

	afterEach(async () => {
		vi.unstubAllEnvs()
		await new Promise((resolve) => apiServer.close(resolve))
	})

	it('sends a test wake and lists deliveries for an admin only', async () => {
		const admin = { 'X-TrackTrack-Token': adminSecret, 'Content-Type': 'application/json' }
		const sent = await fetch(`${apiBase}/api/tracktrack/webhooks/test`, {
			method: 'POST',
			headers: admin,
			body: JSON.stringify({ handle: 'packpack' }),
		})
		expect(sent.status).toBe(200)
		expect(received).toHaveLength(1)
		const listed = (await (
			await fetch(`${apiBase}/api/tracktrack/webhooks`, { headers: admin })
		).json()) as {
			configured: boolean
			deliveries: unknown[]
		}
		expect(listed.configured).toBe(true)
		expect(listed.deliveries).toHaveLength(1)
		expect(JSON.stringify(listed)).not.toContain('shared-secret')

		const plain = { 'X-TrackTrack-Token': userSecret }
		expect((await fetch(`${apiBase}/api/tracktrack/webhooks`, { headers: plain })).status).toBe(
			403,
		)
		expect((await fetch(`${apiBase}/api/tracktrack/webhooks`)).status).toBe(401)
	})

	it('rejects a bad handle and reports an unconfigured webhook', async () => {
		const admin = { 'X-TrackTrack-Token': adminSecret, 'Content-Type': 'application/json' }
		const bad = await fetch(`${apiBase}/api/tracktrack/webhooks/test`, {
			method: 'POST',
			headers: admin,
			body: JSON.stringify({ handle: 'Not A Handle' }),
		})
		expect(bad.status).toBe(400)
		vi.stubEnv('TRACKTRACK_WEBHOOK_URL', '')
		const off = await fetch(`${apiBase}/api/tracktrack/webhooks/test`, {
			method: 'POST',
			headers: admin,
			body: JSON.stringify({ handle: 'packpack' }),
		})
		expect(off.status).toBe(409)
	})
})
