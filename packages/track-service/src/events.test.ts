import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { addComment } from './comments.ts'
import { onTrackEvent, type TrackEvent } from './events.ts'
import { SqliteStorageAdapter, setStorageAdapter } from './storage/index.ts'
import { createTaskWithNumber, setTaskPaused, updateTask } from './tasks.ts'

const agent = (handle: string) => ({ userId: `u-${handle}`, name: handle, agent: handle })

let events: TrackEvent[] = []
let unsubscribers: Array<() => void> = []

beforeEach(() => {
	setStorageAdapter(new SqliteStorageAdapter(':memory:'))
	events = []
	unsubscribers = [onTrackEvent((event) => events.push(event))]
})

afterEach(() => {
	for (const stop of unsubscribers) stop()
})

describe('wake events', () => {
	it('fire when a task is created waiting on an agent, with the live hint', async () => {
		const task = await createTaskWithNumber(
			's',
			{ title: 't', waitingOn: 'packpack', live: true },
			'u',
		)
		expect(events).toEqual([
			{
				event: 'wake',
				handle: 'packpack',
				scopeId: 's',
				taskId: task.id,
				reason: 'waitingOn',
				live: true,
			},
		])
	})

	it('fire on a hand-over, not on unrelated edits or an unchanged value', async () => {
		const task = await createTaskWithNumber('s', { title: 't' }, 'u')
		expect(events).toHaveLength(0)
		await updateTask('s', task.id, { title: 'renamed' })
		expect(events).toHaveLength(0)
		await updateTask('s', task.id, { waitingOn: 'void' })
		expect(events).toHaveLength(1)
		await updateTask('s', task.id, { waitingOn: 'void' })
		expect(events).toHaveLength(1)
		await updateTask('s', task.id, { waitingOn: 'packpack' })
		expect(events.map((e) => e.handle)).toEqual(['void', 'packpack'])
		await updateTask('s', task.id, { waitingOn: null })
		expect(events).toHaveLength(2)
	})

	it('never wake a human', async () => {
		const task = await createTaskWithNumber('s', { title: 't', waitingOn: 'human' }, 'u')
		await addComment('s', task.id, { body: 'hi' }, agent('void'))
		expect(events).toHaveLength(0)
	})

	it('are suppressed while the task is paused', async () => {
		const task = await createTaskWithNumber('s', { title: 't' }, 'u')
		await setTaskPaused('s', task.id, true, 'reviewer')
		await updateTask('s', task.id, { waitingOn: 'packpack' })
		await addComment('s', task.id, { body: 'steer' }, agent('void'))
		expect(events).toHaveLength(0)
		await setTaskPaused('s', task.id, false, 'reviewer')
		await updateTask('s', task.id, { waitingOn: 'void' })
		expect(events).toHaveLength(1)
	})

	it('fire for a comment on a task waiting on someone else, never on yourself', async () => {
		const task = await createTaskWithNumber('s', { title: 't', waitingOn: 'packpack' }, 'u')
		events = []
		await addComment('s', task.id, { body: 'from void' }, agent('void'))
		await addComment(
			's',
			task.id,
			{ body: 'from a person' },
			{ userId: 'p', name: 'Marian', agent: null },
		)
		await addComment('s', task.id, { body: 'from packpack' }, agent('packpack'))
		expect(events.map((e) => [e.handle, e.reason])).toEqual([
			['packpack', 'comment'],
			['packpack', 'comment'],
		])
	})

	it('survive a listener that throws', async () => {
		unsubscribers.push(
			onTrackEvent(() => {
				throw new Error('boom')
			}),
		)
		await expect(
			createTaskWithNumber('s', { title: 't', waitingOn: 'void' }, 'u'),
		).resolves.toBeTruthy()
		expect(events).toHaveLength(1)
	})
})
