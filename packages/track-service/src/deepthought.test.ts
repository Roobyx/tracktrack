import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { addComment } from './comments.ts'
import { ensureProfile, getProfile, resetNameLookupCooldown, setProfile } from './profiles.ts'
import { SqliteStorageAdapter, setStorageAdapter } from './storage/index.ts'

const base = 'http://dt.test:8787'
type Call = { url: string }

function stubService(names: Array<{ name: string; slug: string }>) {
	const calls: Call[] = []
	let next = 0
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: string) => {
			calls.push({ url })
			const path = new URL(url).pathname
			const entry = path.startsWith('/v1/names/random')
				? names[next++ % names.length]
				: names.find((n) => path.endsWith(`/${n.slug}`))
			if (!entry) return new Response('{}', { status: 404 })
			return Response.json({ ...entry, image: `/images/${entry.slug}.png` })
		}),
	)
	return calls
}

describe('deepThought naming', () => {
	beforeEach(() => {
		setStorageAdapter(new SqliteStorageAdapter(':memory:'))
		resetNameLookupCooldown()
		vi.stubEnv('TRACKTRACK_DEEPTHOUGHT_URL', base)
	})
	afterEach(() => {
		vi.unstubAllEnvs()
		vi.unstubAllGlobals()
	})

	it('draws a name once and keeps it', async () => {
		const calls = stubService([
			{ name: 'Ragnaros', slug: 'ragnaros' },
			{ name: 'Norushen', slug: 'norushen' },
		])
		const first = await ensureProfile('void', 'tracktrack')
		expect(first).toMatchObject({
			displayName: 'Ragnaros',
			avatarUrl: `${base}/images/ragnaros.png`,
			slug: 'ragnaros',
			source: 'deepthought',
		})
		const again = await ensureProfile('void', 'tracktrack')
		expect(again?.displayName).toBe('Ragnaros')
		expect(calls).toHaveLength(1)
	})

	it('excludes names other agents already hold', async () => {
		const calls = stubService([{ name: 'Norushen', slug: 'norushen' }])
		await setProfile('packpack', { displayName: 'Ragnaros' }, 'loadout')
		await ensureProfile('void', 'tracktrack')
		expect(decodeURIComponent(calls[0].url)).toContain('exclude=Ragnaros')
	})

	it('never replaces a name somebody reported', async () => {
		const calls = stubService([{ name: 'Norushen', slug: 'norushen' }])
		await setProfile('void', { displayName: 'Custom' }, 'loadout')
		expect((await ensureProfile('void', 'tracktrack'))?.displayName).toBe('Custom')
		expect(calls).toHaveLength(0)
	})

	it('re-rolls, or picks by slug, on request', async () => {
		stubService([
			{ name: 'Ragnaros', slug: 'ragnaros' },
			{ name: 'Norushen', slug: 'norushen' },
		])
		await ensureProfile('void', 'tracktrack')
		expect((await ensureProfile('void', 'admin', { force: true }))?.displayName).toBe(
			'Norushen',
		)
		expect((await ensureProfile('void', 'admin', { slug: 'ragnaros' }))?.displayName).toBe(
			'Ragnaros',
		)
		expect((await getProfile('void'))?.slug).toBe('ragnaros')
	})

	it('does nothing without the service configured, and fails soft when it is down', async () => {
		vi.stubEnv('TRACKTRACK_DEEPTHOUGHT_URL', '')
		const calls = stubService([{ name: 'Ragnaros', slug: 'ragnaros' }])
		expect(await ensureProfile('void', 'tracktrack')).toBeNull()
		expect(calls).toHaveLength(0)

		vi.stubEnv('TRACKTRACK_DEEPTHOUGHT_URL', base)
		const failing = vi.fn(async () => {
			throw new Error('down')
		})
		vi.stubGlobal('fetch', failing)
		expect(await ensureProfile('void', 'tracktrack')).toBeNull()
		expect(await ensureProfile('void', 'tracktrack')).toBeNull()
		expect(failing).toHaveBeenCalledTimes(1)
	})

	it('names an agent on its first comment', async () => {
		stubService([{ name: 'Ragnaros', slug: 'ragnaros' }])
		const comment = await addComment(
			's',
			't',
			{ body: 'hi' },
			{ userId: 'u', name: 'Void', agent: 'void' },
		)
		expect(comment).toMatchObject({ author: 'Ragnaros', authorHandle: 'void' })
	})
})
