import { beforeEach, describe, expect, it } from 'vitest'
import { addComment, listComments, MAX_COMMENT_PAGE_SIZE } from './comments.ts'
import { SqliteStorageAdapter, setStorageAdapter } from './storage/index.ts'
import { validateCreateComment } from './validation.ts'

const agent = { userId: 'u1', name: 'void-agent', agent: 'void' }
const person = { userId: 'u2', name: 'Marian', agent: null }

describe('comments', () => {
	beforeEach(() => {
		setStorageAdapter(new SqliteStorageAdapter(':memory:'))
	})

	it('derives the author kind and label from the account', async () => {
		const a = await addComment('s', 't', { body: 'hello' }, agent)
		const h = await addComment('s', 't', { body: 'hi' }, person)
		expect(a).toMatchObject({ authorKind: 'agent', author: 'void', authorId: 'u1' })
		expect(h).toMatchObject({ authorKind: 'human', author: 'Marian', authorId: 'u2' })
	})

	it('lets the caller label a comment but keeps the real account id', async () => {
		const c = await addComment(
			's',
			't',
			{ body: 'steer', authorKind: 'human', author: 'reviewer' },
			agent,
		)
		expect(c).toMatchObject({ authorKind: 'human', author: 'reviewer', authorId: 'u1' })
	})

	it('returns comments oldest first and pages with a cursor', async () => {
		for (let i = 0; i < 5; i++) await addComment('s', 't', { body: `m${i}` }, agent)
		const first = await listComments('s', 't', { limit: 2 })
		expect(first.comments.map((c) => c.body)).toEqual(['m0', 'm1'])
		expect(first.total).toBe(5)
		expect(first.nextCursor).not.toBeNull()
		const second = await listComments('s', 't', { after: first.nextCursor, limit: 2 })
		expect(second.comments.map((c) => c.body)).toEqual(['m2', 'm3'])
		const third = await listComments('s', 't', { after: second.nextCursor, limit: 2 })
		expect(third.comments.map((c) => c.body)).toEqual(['m4'])
		expect(third.nextCursor).toBeNull()
	})

	it('only returns what is newer than the cursor and keeps threads apart', async () => {
		const c1 = await addComment('s', 't', { body: 'one' }, agent)
		await addComment('s', 'other', { body: 'elsewhere' }, agent)
		expect((await listComments('s', 't', { after: c1.id })).comments).toEqual([])
		await addComment('s', 't', { body: 'two' }, person)
		const fresh = await listComments('s', 't', { after: c1.id })
		expect(fresh.comments.map((c) => c.body)).toEqual(['two'])
	})

	it('keeps simultaneous writes from two authors', async () => {
		await Promise.all([
			addComment('s', 't', { body: 'a' }, agent),
			addComment('s', 't', { body: 'b' }, person),
		])
		const page = await listComments('s', 't')
		expect(page.comments.map((c) => c.body).sort()).toEqual(['a', 'b'])
	})

	it('clamps the page size', async () => {
		await addComment('s', 't', { body: 'x' }, agent)
		expect((await listComments('s', 't', { limit: 100000 })).comments).toHaveLength(1)
		expect(MAX_COMMENT_PAGE_SIZE).toBeLessThanOrEqual(200)
		expect((await listComments('s', 't', { limit: 0 })).comments).toHaveLength(1)
	})

	it('refuses empty bodies, oversized bodies and client placeholders', () => {
		expect(() => validateCreateComment({ body: '   ' })).toThrow()
		expect(() => validateCreateComment({ body: 'x'.repeat(20001) })).toThrow()
		expect(() =>
			validateCreateComment({ body: 'see <<ccr:52cc6b752030,string,4.9KB>>' }),
		).toThrow(/placeholder/)
		expect(validateCreateComment({ body: ' ok ' }).body).toBe('ok')
	})
})
