import { createHmac, randomUUID } from 'node:crypto'
import { onTrackEvent, type WakeEvent } from '@m2/track-service/src/events'
import { getStorageAdapter } from '@m2/track-service/src/storage/index'

/**
 * Outbound webhook: tells another service (Loadout) that an agent should look
 * at a task. The body carries ids and flags only, never task text, and is
 * signed with a shared secret so the receiver can reject anything else.
 */

export type WebhookConfig = {
	url: string
	secret: string
	timeoutMs: number
	/** Extra attempts after the first one (network error, 5xx or 429 only). */
	retries: number
	backoffMs: number
	/** Wake events for the same agent and task inside this window become one. */
	coalesceMs: number
	/** Delivery records kept for inspection. */
	logMax: number
}

export type WakePayload = {
	event: 'wake'
	handle: string
	scopeId: string
	taskId: string
	reason: WakeEvent['reason']
	live: boolean
	/** Plain validated identifiers, present only when the sender set them. */
	repo?: string
	harness?: 'claude' | 'kilo'
	at: string
	id: string
}

export type DeliveryRecord = {
	id: string
	payload: WakePayload
	/** Host only; the path and any credentials in the URL are never recorded. */
	target: string
	status: 'delivered' | 'failed'
	attempts: number
	statusCode: number | null
	error: string | null
	startedAt: string
	finishedAt: string
}

const DELIVERY_PREFIX = 'webhooks/deliveries/'

function readPositiveInt(raw: string | undefined, fallback: number, min = 0): number {
	const value = Number.parseInt(raw ?? '', 10)
	return Number.isFinite(value) && value >= min ? value : fallback
}

/** Configuration from the environment, or null when no webhook is set up. */
export function readWebhookConfig(env: NodeJS.ProcessEnv = process.env): WebhookConfig | null {
	const url = env.TRACKTRACK_WEBHOOK_URL?.trim()
	const secret = env.TRACKTRACK_WEBHOOK_SECRET?.trim()
	if (!url || !secret) return null
	try {
		const parsed = new URL(url)
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
	} catch {
		return null
	}
	return {
		url,
		secret,
		timeoutMs: readPositiveInt(env.TRACKTRACK_WEBHOOK_TIMEOUT_MS, 5000, 100),
		retries: readPositiveInt(env.TRACKTRACK_WEBHOOK_RETRIES, 3),
		backoffMs: readPositiveInt(env.TRACKTRACK_WEBHOOK_BACKOFF_MS, 1000),
		coalesceMs: readPositiveInt(env.TRACKTRACK_WEBHOOK_COALESCE_MS, 2000),
		logMax: readPositiveInt(env.TRACKTRACK_WEBHOOK_LOG_MAX, 200, 1),
	}
}

/** `sha256=<hex>` HMAC of the exact body bytes. */
export function signWebhookBody(secret: string, body: string): string {
	return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
}

export function buildWakePayload(event: WakeEvent, now: Date = new Date()): WakePayload {
	return {
		event: 'wake',
		handle: event.handle,
		scopeId: event.scopeId,
		taskId: event.taskId,
		reason: event.reason,
		live: event.live,
		...(event.repo ? { repo: event.repo } : {}),
		...(event.harness ? { harness: event.harness } : {}),
		at: now.toISOString(),
		id: randomUUID(),
	}
}

function targetLabel(url: string): string {
	try {
		return new URL(url).host
	} catch {
		return 'invalid'
	}
}

type Deps = {
	fetchImpl?: typeof fetch
	sleep?: (ms: number) => Promise<void>
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function isRetryable(status: number): boolean {
	return status === 429 || status >= 500
}

/** Sends one signed wake and records the outcome. Never throws. */
export async function deliverWake(
	event: WakeEvent,
	config: WebhookConfig,
	deps: Deps = {},
): Promise<DeliveryRecord> {
	const fetchImpl = deps.fetchImpl ?? fetch
	const sleep = deps.sleep ?? defaultSleep
	const payload = buildWakePayload(event)
	const body = JSON.stringify(payload)
	const signature = signWebhookBody(config.secret, body)
	const startedAt = new Date().toISOString()
	let attempts = 0
	let statusCode: number | null = null
	let error: string | null = null
	let delivered = false

	for (let attempt = 0; attempt <= config.retries && !delivered; attempt++) {
		if (attempt > 0) await sleep(config.backoffMs * 2 ** (attempt - 1))
		attempts = attempt + 1
		try {
			const response = await fetchImpl(config.url, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'X-TrackTrack-Signature': signature,
					'X-TrackTrack-Delivery': payload.id,
				},
				body,
				signal: AbortSignal.timeout(config.timeoutMs),
			})
			statusCode = response.status
			if (response.ok) {
				delivered = true
				error = null
			} else {
				error = `HTTP ${response.status}`
				if (!isRetryable(response.status)) break
			}
		} catch (cause) {
			statusCode = null
			error = cause instanceof Error ? cause.message : String(cause)
		}
	}

	const record: DeliveryRecord = {
		id: payload.id,
		payload,
		target: targetLabel(config.url),
		status: delivered ? 'delivered' : 'failed',
		attempts,
		statusCode,
		error,
		startedAt,
		finishedAt: new Date().toISOString(),
	}
	await saveDelivery(record, config.logMax).catch((storeError) => {
		console.error('[tracktrack] could not record webhook delivery:', storeError)
	})
	if (!delivered) {
		console.error(
			`[tracktrack] webhook ${payload.id} for ${payload.handle} failed after ${attempts} attempt(s): ${error}`,
		)
	}
	return record
}

async function saveDelivery(record: DeliveryRecord, logMax: number): Promise<void> {
	const adapter = getStorageAdapter()
	await adapter.writeValue(`${DELIVERY_PREFIX}${record.finishedAt}-${record.id}.json`, record)
	const paths = (await adapter.listValues(DELIVERY_PREFIX)).sort()
	for (const path of paths.slice(0, Math.max(0, paths.length - logMax))) {
		await adapter.deleteValue(path)
	}
}

/** Newest first. */
export async function listDeliveries(limit = 50): Promise<DeliveryRecord[]> {
	const adapter = getStorageAdapter()
	const paths = (await adapter.listValues(DELIVERY_PREFIX)).sort().reverse().slice(0, limit)
	const records: DeliveryRecord[] = []
	for (const path of paths) {
		const { data } = await adapter.readValue<DeliveryRecord>(path)
		if (data) records.push(data)
	}
	return records
}

/**
 * Starts delivering wake events raised in this process. Quick repeats for the
 * same agent and task are merged (a comment followed by a turn hand-over
 * wakes once). Returns a function that stops it. Does nothing when the
 * webhook is not configured.
 */
export function startWebhookDelivery(
	config: WebhookConfig | null = readWebhookConfig(),
	deps: Deps & { setTimer?: typeof setTimeout } = {},
): () => void {
	if (!config) return () => {}
	const setTimer = deps.setTimer ?? setTimeout
	const pending = new Map<string, { event: WakeEvent; timer: ReturnType<typeof setTimeout> }>()

	const unsubscribe = onTrackEvent((event) => {
		const key = `${event.handle}|${event.scopeId}|${event.taskId}`
		const existing = pending.get(key)
		if (existing) {
			existing.event = { ...existing.event, live: existing.event.live || event.live }
			return
		}
		const entry = {
			event,
			timer: setTimer(() => {
				pending.delete(key)
				void deliverWake(entry.event, config, deps)
			}, config.coalesceMs),
		}
		pending.set(key, entry)
	})

	return () => {
		unsubscribe()
		for (const { timer } of pending.values()) clearTimeout(timer)
		pending.clear()
	}
}
