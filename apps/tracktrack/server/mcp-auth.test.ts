import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
	createApiToken,
	createUser,
	findUserByName,
	revokeApiToken,
} from '@m2/track-service/src/auth'
import { onTrackEvent, type TrackEvent } from '@m2/track-service/src/events'
import { resetNameLookupCooldown } from '@m2/track-service/src/profiles'
import { createProjectWithDefaultScope, defaultScopeIdFor } from '@m2/track-service/src/projects'
import { SqliteStorageAdapter, setStorageAdapter } from '@m2/track-service/src/storage/index.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleApiRequest, handleMcp } from './routes.ts'

type RpcResult = {
	status: number
	sessionId: string | null
	text: string
	isError: boolean
	json: Record<string, unknown>
}

let mcpServer: Server
let apiServer: Server
let mcpBase = ''
let apiBase = ''

function listen(server: Server): Promise<string> {
	return new Promise((resolve) => {
		server.listen(0, '127.0.0.1', () => {
			resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
		})
	})
}

async function rpc(
	method: string,
	params: Record<string, unknown> | undefined,
	headers: Record<string, string> = {},
): Promise<RpcResult> {
	const response = await fetch(`${mcpBase}/mcp`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...headers },
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
	})
	const body = (await response.json()) as Record<string, unknown>
	const result = body.result as
		| { isError?: boolean; content?: Array<{ text?: string }> }
		| undefined
	const text = result?.content?.[0]?.text ?? ''
	let json: Record<string, unknown> = {}
	try {
		json = JSON.parse(text) as Record<string, unknown>
	} catch {
		// not a tool result
	}
	return {
		status: response.status,
		sessionId: response.headers.get('mcp-session-id'),
		text,
		isError: result?.isError === true,
		json,
	}
}

function call(name: string, args: Record<string, unknown>, headers: Record<string, string> = {}) {
	return rpc('tools/call', { name, arguments: args }, headers)
}

let agentSecret = ''
let limitedSecret = ''
let adminSecret = ''
const gameScope = defaultScopeIdFor('game')
const otherScope = defaultScopeIdFor('other')

beforeEach(async () => {
	setStorageAdapter(new SqliteStorageAdapter(':memory:'))
	mcpServer = createServer((req, res) => void handleMcp(req, res))
	apiServer = createServer((req, res) => void handleApiRequest(req, res))
	mcpBase = await listen(mcpServer)
	apiBase = await listen(apiServer)

	const admin = await createUser({
		name: 'boss',
		pin: '123456',
		role: 'admin',
		createdBy: 'test',
	})
	const agent = await createUser({
		name: 'void-agent',
		pin: 'abcdef',
		agent: 'void',
		createdBy: 'test',
	})
	for (const id of ['game', 'other']) {
		await createProjectWithDefaultScope(
			{ id, name: id, createdBy: admin.id, createdAt: new Date().toISOString() },
			admin.id,
		)
	}
	agentSecret = (await createApiToken({ userId: agent.id, label: 'void', createdBy: 'test' }))
		.secret
	limitedSecret = (
		await createApiToken({
			userId: agent.id,
			label: 'void-game',
			createdBy: 'test',
			projectId: 'game',
		})
	).secret
	adminSecret = (await createApiToken({ userId: admin.id, label: 'admin', createdBy: 'test' }))
		.secret
})

afterEach(async () => {
	await Promise.all([
		new Promise((resolve) => mcpServer.close(resolve)),
		new Promise((resolve) => apiServer.close(resolve)),
	])
})

describe('configured token (no login)', () => {
	it('authenticates two tool calls in a row over X-TrackTrack-Token', async () => {
		const headers = { 'X-TrackTrack-Token': agentSecret }
		const first = await call('list_scopes', {}, headers)
		expect(first.isError).toBe(false)
		expect(Array.isArray(first.json.scopes)).toBe(true)
		const second = await call('whoami', {}, headers)
		expect(second.isError).toBe(false)
		expect(second.json).toMatchObject({ name: 'void-agent', role: 'user', agent: 'void' })
	})

	it('also accepts Authorization: Bearer', async () => {
		const result = await call('whoami', {}, { Authorization: `Bearer ${agentSecret}` })
		expect(result.json.name).toBe('void-agent')
	})

	it('reports null agent for humans and the project limit for limited tokens', async () => {
		const human = await call('whoami', {}, { Authorization: `Bearer ${adminSecret}` })
		expect(human.json).toMatchObject({
			name: 'boss',
			role: 'admin',
			agent: null,
			projectId: null,
		})
		const limited = await call('whoami', {}, { Authorization: `Bearer ${limitedSecret}` })
		expect(limited.json.projectId).toBe('game')
	})

	it('rejects a revoked token on the next call', async () => {
		const headers = { 'X-TrackTrack-Token': agentSecret }
		expect((await call('whoami', {}, headers)).isError).toBe(false)
		const { getApiTokens } = await import('@m2/track-service/src/auth')
		const tokens = await getApiTokens()
		for (const token of tokens) await revokeApiToken(token.id)
		const after = await call('whoami', {}, headers)
		expect(after.isError).toBe(true)
	})
})

describe('login over HTTP MCP (regression: session lost between calls)', () => {
	it('keeps the login for later calls that echo Mcp-Session-Id', async () => {
		const init = await rpc('initialize', {})
		expect(init.sessionId).toBeTruthy()
		const session = { 'Mcp-Session-Id': init.sessionId as string }

		const login = await call('login', { name: 'void-agent', pin: 'abcdef' }, session)
		expect(login.isError).toBe(false)

		const first = await call('list_scopes', {}, session)
		expect(first.isError).toBe(false)
		const second = await call('whoami', {}, session)
		expect(second.json).toMatchObject({ name: 'void-agent', agent: 'void' })
	})

	it('issues a session id on login when the client has none yet', async () => {
		const login = await call('login', { name: 'void-agent', pin: 'abcdef' })
		expect(login.sessionId).toBeTruthy()
		const next = await call('whoami', {}, { 'Mcp-Session-Id': login.sessionId as string })
		expect(next.isError).toBe(false)
	})

	it('does not leak a login into a connection without that session id', async () => {
		await call('login', { name: 'void-agent', pin: 'abcdef' })
		const stranger = await call('whoami', {})
		expect(stranger.isError).toBe(true)
		expect(stranger.text).toContain('Not authenticated')
	})

	it('keeps working with the old shape: login token sent as a header', async () => {
		const login = await call('login', { name: 'void-agent', pin: 'abcdef' })
		const token = (login.json as { token: string }).token
		const result = await call(
			'list_tasks',
			{ scopeId: gameScope },
			{ Authorization: `Bearer ${token}` },
		)
		expect(result.isError).toBe(false)
	})
})

describe('project-limited tokens (MCP)', () => {
	const headers = () => ({ 'X-TrackTrack-Token': limitedSecret })

	it('can use tools inside its project', async () => {
		const result = await call('list_tasks', { scopeId: gameScope }, headers())
		expect(result.isError).toBe(false)
	})

	it('is refused outside its project, identically for foreign and unknown scopes', async () => {
		const foreign = await call('list_tasks', { scopeId: otherScope }, headers())
		const unknown = await call('list_tasks', { scopeId: 'does-not-exist' }, headers())
		expect(foreign.isError).toBe(true)
		expect(foreign.text).toContain('limited to project')
		expect(unknown.text).toBe(foreign.text)
	})

	it('refuses tools that are not scope-addressed and project creation', async () => {
		const noScope = await call('create_board', { name: 'x' }, headers())
		expect(noScope.isError).toBe(true)
		const create = await call('create_project', { id: 'new', name: 'New' }, headers())
		expect(create.isError).toBe(true)
	})

	it('filters project and scope listings to its project', async () => {
		const projects = await call('list_projects', {}, headers())
		expect((projects.json.projects as Array<{ id: string }>).map((p) => p.id)).toEqual(['game'])
		const scopes = await call('list_scopes', {}, headers())
		expect(
			(scopes.json.scopes as Array<{ projectId: string }>).every(
				(s) => s.projectId === 'game',
			),
		).toBe(true)
		const other = await call('list_scopes', { projectId: 'other' }, headers())
		expect(other.json.scopes).toEqual([])
	})
})

describe('project-limited tokens (REST)', () => {
	async function get(path: string, secret: string) {
		return fetch(`${apiBase}/api/tracktrack${path}`, {
			headers: { 'X-TrackTrack-Token': secret },
		})
	}

	it('allows its own project and scope', async () => {
		expect((await get('/projects/game', limitedSecret)).status).toBe(200)
		expect((await get('/scopes?projectId=game', limitedSecret)).status).toBe(200)
		expect((await get(`/scopes/${gameScope}/tasks`, limitedSecret)).status).toBe(200)
	})

	it('refuses other projects, unfiltered listings and user administration', async () => {
		expect((await get('/projects/other', limitedSecret)).status).toBe(403)
		expect((await get('/projects', limitedSecret)).status).toBe(403)
		expect((await get('/scopes', limitedSecret)).status).toBe(403)
		expect((await get(`/scopes/${otherScope}/tasks`, limitedSecret)).status).toBe(403)
		expect((await get('/users', limitedSecret)).status).toBe(403)
	})

	it('leaves unlimited tokens unaffected', async () => {
		expect((await get(`/scopes/${otherScope}/tasks`, agentSecret)).status).toBe(200)
		expect((await get('/users', adminSecret)).status).toBe(200)
	})
})

describe('placeholder guard (MCP)', () => {
	it('refuses to overwrite a description with a compression placeholder and keeps the original', async () => {
		const headers = { 'X-TrackTrack-Token': agentSecret }
		const created = await call(
			'create_task',
			{ scopeId: gameScope, title: 'Guarded', description: 'the real request text' },
			headers,
		)
		expect(created.isError).toBe(false)
		const task = (created.json as { task: { id: string } }).task

		const bad = await call(
			'update_task',
			{
				scopeId: gameScope,
				taskId: task.id,
				description: '<<ccr:52cc6b752030,string,4.9KB>>',
			},
			headers,
		)
		expect(bad.isError).toBe(true)
		expect(bad.text).toContain('placeholder')

		const listed = await call('list_tasks', { scopeId: gameScope }, headers)
		const tasks = listed.json.tasks as Array<{ id: string; description: string }>
		expect(tasks.find((t) => t.id === task.id)?.description).toBe('the real request text')
	})
})

describe('comments', () => {
	async function makeTask(secret: string, scope = gameScope) {
		const created = await call(
			'create_task',
			{ scopeId: scope, title: 'Thread', description: 'brief' },
			{ 'X-TrackTrack-Token': secret },
		)
		return (created.json as { task: { id: string } }).task.id
	}

	it('appends comments through MCP and reads them in pages', async () => {
		const headers = { 'X-TrackTrack-Token': agentSecret }
		const taskId = await makeTask(agentSecret)
		for (const body of ['one', 'two', 'three']) {
			const added = await call('add_comment', { scopeId: gameScope, taskId, body }, headers)
			expect(added.isError).toBe(false)
			expect(added.json.comment).toMatchObject({ authorKind: 'agent', author: 'void', body })
		}
		const first = await call('list_comments', { scopeId: gameScope, taskId, limit: 2 }, headers)
		expect((first.json.comments as Array<{ body: string }>).map((c) => c.body)).toEqual([
			'one',
			'two',
		])
		expect(first.json.total).toBe(3)
		const second = await call(
			'list_comments',
			{ scopeId: gameScope, taskId, after: first.json.nextCursor },
			headers,
		)
		expect((second.json.comments as Array<{ body: string }>).map((c) => c.body)).toEqual([
			'three',
		])
		expect(second.json.nextCursor).toBeNull()
	})

	it('does not touch the description and refuses placeholders', async () => {
		const headers = { 'X-TrackTrack-Token': agentSecret }
		const taskId = await makeTask(agentSecret)
		const bad = await call(
			'add_comment',
			{ scopeId: gameScope, taskId, body: '<<ccr:52cc6b752030,string,4.9KB>>' },
			headers,
		)
		expect(bad.isError).toBe(true)
		expect(bad.text).toContain('placeholder')
		await call('add_comment', { scopeId: gameScope, taskId, body: 'ok' }, headers)
		const tasks = (await call('list_tasks', { scopeId: gameScope }, headers)).json
			.tasks as Array<{ id: string; description: string }>
		expect(tasks.find((t) => t.id === taskId)?.description).toBe('brief')
	})

	it('answers unknown tasks and keeps project limits', async () => {
		const limited = { 'X-TrackTrack-Token': limitedSecret }
		const missing = await call(
			'add_comment',
			{ scopeId: gameScope, taskId: 'nope', body: 'x' },
			limited,
		)
		expect(missing.isError).toBe(true)
		const foreignTask = await makeTask(agentSecret, otherScope)
		const foreign = await call(
			'add_comment',
			{ scopeId: otherScope, taskId: foreignTask, body: 'x' },
			limited,
		)
		expect(foreign.isError).toBe(true)
		expect(foreign.text).toContain('limited to project')
	})

	it('works over REST with the same paging and a human label', async () => {
		const taskId = await makeTask(agentSecret)
		const base = `${apiBase}/api/tracktrack/scopes/${gameScope}/tasks/${taskId}/comments`
		const headers = { 'X-TrackTrack-Token': agentSecret, 'Content-Type': 'application/json' }
		const post = await fetch(base, {
			method: 'POST',
			headers,
			body: JSON.stringify({ body: 'steer', authorKind: 'human', author: 'reviewer' }),
		})
		expect(post.status).toBe(200)
		const page = (await (await fetch(`${base}?limit=10`, { headers })).json()) as {
			task: { id: string; state: string; paused: boolean; waitingOn: string | null }
			comments: Array<{ author: string; authorKind: string }>
		}
		expect(page.comments[0]).toMatchObject({ author: 'reviewer', authorKind: 'human' })
		// readers (Loadout) get the pause flag and state with every page, no second call
		expect(page.task).toMatchObject({
			id: taskId,
			state: 'todo',
			paused: false,
			waitingOn: null,
		})
		expect(page.task).not.toHaveProperty('description')
		expect(
			(
				await fetch(`${apiBase}/api/tracktrack/scopes/${gameScope}/tasks/nope/comments`, {
					headers,
				})
			).status,
		).toBe(404)
		const limited = await fetch(
			`${apiBase}/api/tracktrack/scopes/${otherScope}/tasks/x/comments`,
			{ headers: { 'X-TrackTrack-Token': limitedSecret } },
		)
		expect(limited.status).toBe(403)
	})
})

describe('cross-scope list_tasks', () => {
	const headers = () => ({ 'X-TrackTrack-Token': agentSecret })

	async function seed() {
		for (const [scope, title, tags] of [
			[gameScope, 'game-a', ['needs-void']],
			[gameScope, 'game-b', ['other']],
			[otherScope, 'other-a', ['needs-void']],
		] as const) {
			await call('create_task', { scopeId: scope, title, tags: [...tags] }, headers())
		}
	}

	it('searches every scope when none is named, and says which', async () => {
		await seed()
		const result = await call('list_tasks', { tags: ['needs-void'] }, headers())
		expect(result.isError).toBe(false)
		const tasks = result.json.tasks as Array<{ title: string; scopeId: string }>
		expect(tasks.map((t) => t.title).sort()).toEqual(['game-a', 'other-a'])
		expect(new Set(tasks.map((t) => t.scopeId))).toEqual(new Set([gameScope, otherScope]))
		expect(result.json.scopes as string[]).toEqual(
			expect.arrayContaining([gameScope, otherScope]),
		)
	})

	it('narrows by scopeIds and by projectId', async () => {
		await seed()
		const some = await call('list_tasks', { scopeIds: [otherScope] }, headers())
		expect((some.json.tasks as unknown[]).length).toBe(1)
		const project = await call('list_tasks', { projectId: 'game' }, headers())
		expect(
			(project.json.tasks as Array<{ scopeId: string }>).every(
				(t) => t.scopeId === gameScope,
			),
		).toBe(true)
		const single = await call('list_tasks', { scopeId: gameScope }, headers())
		expect((single.json.tasks as unknown[]).length).toBe(2)
	})

	it('rejects malformed scope lists', async () => {
		const bad = await call('list_tasks', { scopeIds: ['Not Valid!'] }, headers())
		expect(bad.isError).toBe(true)
		const many = await call(
			'list_tasks',
			{ scopeIds: Array.from({ length: 51 }, (_, i) => `s${i}`) },
			headers(),
		)
		expect(many.isError).toBe(true)
	})

	it('confines a project-limited token to its own project', async () => {
		await seed()
		const limited = { 'X-TrackTrack-Token': limitedSecret }
		const all = await call('list_tasks', {}, limited)
		expect(all.isError).toBe(false)
		expect(
			(all.json.tasks as Array<{ scopeId: string }>).every((t) => t.scopeId === gameScope),
		).toBe(true)
		const foreign = await call('list_tasks', { scopeIds: [gameScope, otherScope] }, limited)
		expect(foreign.isError).toBe(true)
		expect(foreign.text).toContain('limited to project')
		const foreignProject = await call('list_tasks', { projectId: 'other' }, limited)
		expect(foreignProject.isError).toBe(true)
	})
})

describe('waitingOn, live and paused', () => {
	const headers = () => ({ 'X-TrackTrack-Token': agentSecret })

	async function makeTask(extra: Record<string, unknown> = {}) {
		const created = await call(
			'create_task',
			{ scopeId: gameScope, title: 'Turn', ...extra },
			headers(),
		)
		return (created.json as { task: { id: string } }).task.id
	}

	it('stores whose turn it is and filters by it', async () => {
		const first = await makeTask({ waitingOn: 'packpack', live: true })
		await makeTask({ waitingOn: 'void' })
		await makeTask()
		const mine = await call('list_tasks', { waitingOn: 'packpack' }, headers())
		const tasks = mine.json.tasks as Array<{ id: string; waitingOn: string; live: boolean }>
		expect(tasks.map((t) => t.id)).toEqual([first])
		expect(tasks[0]).toMatchObject({ waitingOn: 'packpack', live: true })

		const handedOver = await call(
			'update_task',
			{ scopeId: gameScope, taskId: first, waitingOn: 'void', live: false },
			headers(),
		)
		expect(handedOver.isError).toBe(false)
		const cleared = await call(
			'update_task',
			{ scopeId: gameScope, taskId: first, waitingOn: null },
			headers(),
		)
		expect((cleared.json.task as { waitingOn: string | null }).waitingOn).toBeNull()
		const none = await call('list_tasks', { waitingOn: 'packpack' }, headers())
		expect(none.json.tasks).toEqual([])
	})

	it('rejects a waitingOn that is not a handle', async () => {
		const bad = await call(
			'create_task',
			{ scopeId: gameScope, title: 'x', waitingOn: 'Not A Handle!' },
			headers(),
		)
		expect(bad.isError).toBe(true)
	})

	it('pauses and resumes with who and when, and filters by paused', async () => {
		const taskId = await makeTask()
		const paused = await call(
			'set_paused',
			{ scopeId: gameScope, taskId, paused: true },
			headers(),
		)
		expect(paused.json.task).toMatchObject({ paused: true, pausedBy: 'void' })
		expect((paused.json.task as { pausedAt: string }).pausedAt).toBeTruthy()
		const onHold = await call('list_tasks', { paused: true }, headers())
		expect((onHold.json.tasks as Array<{ id: string }>).map((t) => t.id)).toEqual([taskId])
		const labelled = await call(
			'set_paused',
			{ scopeId: gameScope, taskId, paused: true, by: 'reviewer' },
			headers(),
		)
		expect(labelled.json.task).toMatchObject({ pausedBy: 'reviewer' })
		const resumed = await call(
			'set_paused',
			{ scopeId: gameScope, taskId, paused: false },
			headers(),
		)
		expect(resumed.json.task).toMatchObject({ paused: false, pausedBy: null, pausedAt: null })
		expect((await call('list_tasks', { paused: true }, headers())).json.tasks).toEqual([])
	})

	it('cannot be forged through a plain update and respects project limits', async () => {
		const taskId = await makeTask()
		await call('update_task', { scopeId: gameScope, taskId, paused: true }, headers())
		const tasks = (await call('list_tasks', { paused: true }, headers())).json.tasks
		expect(tasks).toEqual([])
		const limited = { 'X-TrackTrack-Token': limitedSecret }
		const foreign = await call(
			'set_paused',
			{ scopeId: otherScope, taskId, paused: true },
			limited,
		)
		expect(foreign.isError).toBe(true)
		expect(foreign.text).toContain('limited to project')
		const missing = await call(
			'set_paused',
			{ scopeId: gameScope, taskId: 'nope', paused: true },
			headers(),
		)
		expect(missing.isError).toBe(true)
	})

	it('offers the same through REST', async () => {
		const taskId = await makeTask({ waitingOn: 'packpack' })
		const base = `${apiBase}/api/tracktrack/scopes/${gameScope}/tasks`
		const rest = { 'X-TrackTrack-Token': agentSecret, 'Content-Type': 'application/json' }
		const filtered = (await (
			await fetch(`${base}?waitingOn=packpack`, { headers: rest })
		).json()) as {
			tasks: Array<{ id: string }>
		}
		expect(filtered.tasks.map((t) => t.id)).toEqual([taskId])
		const paused = await fetch(`${base}/${taskId}/paused`, {
			method: 'POST',
			headers: rest,
			body: JSON.stringify({ paused: true, by: 'loadout' }),
		})
		expect(paused.status).toBe(200)
		expect(((await paused.json()) as { task: { pausedBy: string } }).task.pausedBy).toBe(
			'loadout',
		)
		expect(
			(
				(await fetch(`${base}?paused=true`, { headers: rest }).then((r) => r.json())) as {
					tasks: unknown[]
				}
			).tasks,
		).toHaveLength(1)
		expect(
			(
				await fetch(`${base}/nope/paused`, {
					method: 'POST',
					headers: rest,
					body: '{"paused":true}',
				})
			).status,
		).toBe(404)
	})
})

describe('presence, peer_status and wake_peer', () => {
	const headers = () => ({ 'X-TrackTrack-Token': agentSecret })
	const rest = (secret: string) => ({
		'X-TrackTrack-Token': secret,
		'Content-Type': 'application/json',
	})
	let seen: TrackEvent[] = []
	let stop: () => void = () => {}

	beforeEach(() => {
		seen = []
		stop = onTrackEvent((event) => seen.push(event))
	})
	afterEach(() => stop())

	function report(secret: string, handle: string, state: string) {
		return fetch(`${apiBase}/api/tracktrack/presence`, {
			method: 'POST',
			headers: rest(secret),
			body: JSON.stringify({ handle, state }),
		})
	}

	async function makeTask(extra: Record<string, unknown> = {}) {
		const created = await call(
			'create_task',
			{ scopeId: gameScope, title: 'Hand', ...extra },
			headers(),
		)
		return created
	}

	it('is unknown until the machine reports, then follows its reports', async () => {
		const before = await call('peer_status', { handle: 'packpack' }, headers())
		expect(before.json.presence).toMatchObject({ handle: 'packpack', state: 'unknown' })
		const ok = await report(agentSecret, 'void', 'running')
		expect(ok.status).toBe(200)
		const after = await call('peer_status', { handle: 'void' }, headers())
		expect(after.json.presence).toMatchObject({ state: 'running' })
		const all = await call('peer_status', {}, headers())
		expect((all.json.presence as Array<{ handle: string }>).map((p) => p.handle)).toEqual([
			'void',
		])
		const me = await call('whoami', {}, headers())
		expect(me.json.presence).toMatchObject({ state: 'running' })
	})

	it('lets a machine report only for its own handle, but an admin for any', async () => {
		expect((await report(agentSecret, 'packpack', 'idle')).status).toBe(403)
		expect((await report(adminSecret, 'packpack', 'idle')).status).toBe(200)
		expect((await report(agentSecret, 'void', 'sleeping')).status).toBe(400)
		const anonymous = await fetch(`${apiBase}/api/tracktrack/presence`)
		expect(anonymous.status).toBe(401)
	})

	it('carries a name and avatar through presence, peer_status and comments', async () => {
		const avatarUrl = 'http://100.100.245.252:8787/images/ragnaros.png'
		const posted = await fetch(`${apiBase}/api/tracktrack/presence`, {
			method: 'POST',
			headers: rest(agentSecret),
			body: JSON.stringify({
				handle: 'void',
				state: 'idle',
				displayName: 'Ragnaros',
				avatarUrl,
			}),
		})
		expect(posted.status).toBe(200)
		// A later heartbeat without the fields keeps the profile.
		expect((await report(agentSecret, 'void', 'running')).status).toBe(200)
		const status = await call('peer_status', { handle: 'void' }, headers())
		expect(status.json.presence).toMatchObject({
			state: 'running',
			displayName: 'Ragnaros',
			avatarUrl,
		})
		const bad = await fetch(`${apiBase}/api/tracktrack/presence`, {
			method: 'POST',
			headers: rest(agentSecret),
			body: JSON.stringify({
				handle: 'void',
				state: 'idle',
				avatarUrl: 'javascript:alert(1)',
			}),
		})
		expect(bad.status).toBe(400)
		const task = await makeTask()
		const taskId = (task.json.task as { id: string }).id
		const commented = await call(
			'add_comment',
			{ scopeId: gameScope, taskId, body: 'hello' },
			headers(),
		)
		expect(commented.json.comment).toMatchObject({ author: 'Ragnaros', authorHandle: 'void' })
	})

	it('lets an agent say what it is doing, and shows it to peers', async () => {
		const task = await makeTask()
		const taskId = (task.json.task as { id: string }).id
		const set = await call(
			'set_status',
			{ scopeId: gameScope, taskId, activity: 'running tests', progress: 40 },
			headers(),
		)
		expect(set.json.presence).toMatchObject({
			handle: 'void',
			status: { taskId, activity: 'running tests', progress: 40 },
		})
		const seen = await call('peer_status', { handle: 'void' }, headers())
		expect(seen.json.presence).toMatchObject({ status: { activity: 'running tests' } })
		const viaRest = await fetch(`${apiBase}/api/tracktrack/status`, {
			method: 'POST',
			headers: rest(agentSecret),
			body: JSON.stringify({ scopeId: gameScope, taskId, activity: 'fixing it' }),
		})
		expect(viaRest.status).toBe(200)
		const unknownTask = await call(
			'set_status',
			{ scopeId: gameScope, taskId: 'nope', activity: 'x' },
			headers(),
		)
		expect(unknownTask.isError).toBe(true)
		const cleared = await call(
			'set_status',
			{ scopeId: gameScope, taskId, clear: true },
			headers(),
		)
		expect(cleared.json.presence).toMatchObject({ status: null })
	})

	it('keeps status for agent accounts and profile changes for the agent or an admin', async () => {
		const human = await fetch(`${apiBase}/api/tracktrack/status`, {
			method: 'POST',
			headers: rest(adminSecret),
			body: JSON.stringify({ scopeId: gameScope, taskId: 'x', activity: 'x' }),
		})
		expect(human.status).toBe(403)
		const profile = (secret: string, handle: string) =>
			fetch(`${apiBase}/api/tracktrack/profiles`, {
				method: 'POST',
				headers: rest(secret),
				body: JSON.stringify({ handle, reroll: true }),
			})
		expect((await profile(agentSecret, 'packpack')).status).toBe(403)
		// No naming service is configured in the test environment.
		expect((await profile(adminSecret, 'packpack')).status).toBe(502)
	})

	it('lists every task that waits on someone with waitingOn "*"', async () => {
		await makeTask({ title: 'No turn' })
		const waiting = await makeTask({ title: 'Turn', waitingOn: 'packpack' })
		const taskId = (waiting.json.task as { id: string }).id
		const listed = await call('list_tasks', { scopeId: gameScope, waitingOn: '*' }, headers())
		const ids = (listed.json.tasks as Array<{ id: string }>).map((t) => t.id)
		expect(ids).toContain(taskId)
		expect((listed.json.tasks as Array<{ waitingOn?: string }>).every((t) => t.waitingOn)).toBe(
			true,
		)
	})

	it('lets a project-limited token report for its own agent', async () => {
		expect((await report(limitedSecret, 'void', 'disabled')).status).toBe(200)
		const read = await fetch(`${apiBase}/api/tracktrack/presence?handle=void`, {
			headers: rest(limitedSecret),
		})
		expect(((await read.json()) as { presence: { state: string } }).presence.state).toBe(
			'disabled',
		)
	})

	it('tells a sender whether the peer behind a hand-over is reachable', async () => {
		await report(adminSecret, 'packpack', 'disabled')
		const created = await makeTask({ waitingOn: 'packpack' })
		expect(created.json.peer).toMatchObject({ handle: 'packpack', state: 'disabled' })
		const taskId = (created.json.task as { id: string }).id
		const commented = await call(
			'add_comment',
			{ scopeId: gameScope, taskId, body: 'hi' },
			headers(),
		)
		expect(commented.json.peer).toMatchObject({ state: 'disabled' })
		const none = await makeTask()
		expect(none.json.peer).toBeUndefined()
		const human = await makeTask({ waitingOn: 'human' })
		expect(human.json.peer).toBeUndefined()
	})

	it('wake_peer raises a manual wake, refuses paused tasks and missing targets', async () => {
		const created = await makeTask({ waitingOn: 'packpack', live: true })
		const taskId = (created.json.task as { id: string }).id
		seen = []
		const sent = await call('wake_peer', { scopeId: gameScope, taskId }, headers())
		expect(sent.isError).toBe(false)
		expect(sent.json).toMatchObject({ sent: true, handle: 'packpack' })
		expect(seen).toEqual([
			{
				event: 'wake',
				handle: 'packpack',
				scopeId: gameScope,
				taskId,
				reason: 'manual',
				live: true,
			},
		])
		const other = await call(
			'wake_peer',
			{ scopeId: gameScope, taskId, handle: 'void' },
			headers(),
		)
		expect(other.json).toMatchObject({ handle: 'void' })

		const unassigned = (await makeTask()).json.task as { id: string }
		const noTarget = await call(
			'wake_peer',
			{ scopeId: gameScope, taskId: unassigned.id },
			headers(),
		)
		expect(noTarget.isError).toBe(true)

		await call('set_paused', { scopeId: gameScope, taskId, paused: true }, headers())
		seen = []
		const paused = await call('wake_peer', { scopeId: gameScope, taskId }, headers())
		expect(paused.isError).toBe(true)
		expect(paused.text).toContain('paused')
		expect(seen).toEqual([])
	})

	it('keeps wake_peer inside the token project', async () => {
		const foreign = await makeTask()
		const limited = { 'X-TrackTrack-Token': limitedSecret }
		const refused = await call(
			'wake_peer',
			{
				scopeId: otherScope,
				taskId: (foreign.json.task as { id: string }).id,
				handle: 'packpack',
			},
			limited,
		)
		expect(refused.isError).toBe(true)
		expect(refused.text).toContain('limited to project')
	})
})

describe('agent tokens over REST', () => {
	const json = (secret: string) => ({
		'X-TrackTrack-Token': secret,
		'Content-Type': 'application/json',
	})
	const post = (secret: string, body: Record<string, unknown>) =>
		fetch(`${apiBase}/api/tracktrack/tokens`, {
			method: 'POST',
			headers: json(secret),
			body: JSON.stringify(body),
		})
	let naming: Server | null = null

	afterEach(async () => {
		vi.unstubAllEnvs()
		resetNameLookupCooldown()
		if (naming) await new Promise((resolve) => naming?.close(resolve))
		naming = null
	})

	async function startNaming(): Promise<string> {
		let next = 0
		const names = ['Ragnaros', 'Norushen']
		naming = createServer((_req, res) => {
			const name = names[next++ % names.length]
			res.setHeader('content-type', 'application/json')
			res.end(
				JSON.stringify({ name, slug: name.toLowerCase(), image: `/images/${name}.png` }),
			)
		})
		const base = await listen(naming)
		vi.stubEnv('TRACKTRACK_DEEPTHOUGHT_URL', base)
		resetNameLookupCooldown()
		return base
	}

	it('creates an agent and its token, lists it, and revokes it', async () => {
		const base = await startNaming()
		const created = await post(adminSecret, {
			agent: 'laptop',
			label: 'laptop-1',
			projectId: 'game',
		})
		expect(created.status).toBe(201)
		const body = (await created.json()) as Record<string, unknown>
		expect(body).toMatchObject({
			agent: 'laptop',
			userName: 'laptop',
			projectId: 'game',
			presence: {
				handle: 'laptop',
				displayName: 'Ragnaros',
				avatarUrl: `${base}/images/Ragnaros.png`,
			},
		})
		expect(String(body.token)).toMatch(/^tt_/)

		const listed = await fetch(`${apiBase}/api/tracktrack/tokens?agent=laptop`, {
			headers: json(adminSecret),
		})
		const tokens = ((await listed.json()) as { tokens: Array<Record<string, unknown>> }).tokens
		expect(tokens).toHaveLength(1)
		expect(tokens[0]).toMatchObject({
			id: body.id,
			agent: 'laptop',
			label: 'laptop-1',
			projectId: 'game',
		})
		expect(JSON.stringify(tokens)).not.toContain(String(body.token))

		// The same handle again reuses the account instead of creating another.
		const second = await post(adminSecret, { agent: 'laptop', label: 'laptop-2' })
		expect(((await second.json()) as { userName: string }).userName).toBe('laptop')

		const revoked = await fetch(`${apiBase}/api/tracktrack/tokens/${String(body.id)}`, {
			method: 'DELETE',
			headers: json(adminSecret),
		})
		expect(revoked.status).toBe(200)
		const after = await call('whoami', {}, { 'X-TrackTrack-Token': String(body.token) })
		expect(after.isError).toBe(true)
	})

	it('hands back a token that works over MCP and REST as that agent', async () => {
		await startNaming()
		const made = (await (await post(adminSecret, { agent: 'laptop', label: 'l' })).json()) as {
			token: string
		}
		const headers = { 'X-TrackTrack-Token': made.token }
		const me = await call('whoami', {}, headers)
		expect(me.json).toMatchObject({ agent: 'laptop', displayName: 'Ragnaros' })
		const rest = await fetch(`${apiBase}/api/tracktrack/auth/me`, { headers: json(made.token) })
		expect(((await rest.json()) as { user: Record<string, unknown> }).user).toMatchObject({
			agent: 'laptop',
			displayName: 'Ragnaros',
		})
		const task = await call('create_task', { scopeId: gameScope, title: 'T' }, headers)
		const taskId = (task.json.task as { id: string }).id
		const comment = await call(
			'add_comment',
			{ scopeId: gameScope, taskId, body: 'hi' },
			headers,
		)
		expect(comment.json.comment).toMatchObject({ authorHandle: 'laptop', author: 'Ragnaros' })
	})

	it('still returns the token when the naming service is down', async () => {
		vi.stubEnv('TRACKTRACK_DEEPTHOUGHT_URL', 'http://127.0.0.1:1')
		resetNameLookupCooldown()
		const created = await post(adminSecret, { agent: 'laptop', label: 'l' })
		expect(created.status).toBe(201)
		const body = (await created.json()) as {
			token: string
			presence: { displayName: string | null }
		}
		expect(body.token).toMatch(/^tt_/)
		expect(body.presence.displayName).toBeNull()
	})

	it('is for admins only', async () => {
		expect((await post(agentSecret, { agent: 'laptop', label: 'l' })).status).toBe(403)
		const list = await fetch(`${apiBase}/api/tracktrack/tokens`, { headers: json(agentSecret) })
		expect(list.status).toBe(403)
		const anonymous = await fetch(`${apiBase}/api/tracktrack/tokens`)
		expect(anonymous.status).toBe(401)
	})

	it('keeps a project-limited admin inside its project', async () => {
		const boss = await findUserByName('boss')
		const limitedAdmin = (
			await createApiToken({
				userId: boss?.id as string,
				label: 'prov',
				createdBy: 'test',
				projectId: 'game',
			})
		).secret
		const unlimited = await post(limitedAdmin, { agent: 'laptop', label: 'l' })
		expect(unlimited.status).toBe(201)
		expect(((await unlimited.json()) as { projectId: string }).projectId).toBe('game')
		expect(
			(await post(limitedAdmin, { agent: 'laptop', label: 'l', projectId: 'other' })).status,
		).toBe(403)
		// It cannot see or revoke tokens outside its project.
		await post(adminSecret, { agent: 'wide', label: 'wide', projectId: 'other' })
		const seen = (await (
			await fetch(`${apiBase}/api/tracktrack/tokens`, { headers: json(limitedAdmin) })
		).json()) as { tokens: Array<{ agent: string }> }
		expect(seen.tokens.map((t) => t.agent).sort()).toEqual(['laptop', 'void'])
	})

	it('validates handle, label and project, and protects human accounts', async () => {
		expect((await post(adminSecret, { agent: 'Bad Handle', label: 'l' })).status).toBe(400)
		expect((await post(adminSecret, { agent: 'human', label: 'l' })).status).toBe(400)
		expect((await post(adminSecret, { agent: 'laptop', label: '' })).status).toBe(400)
		expect((await post(adminSecret, { agent: 'laptop', label: 'x'.repeat(101) })).status).toBe(
			400,
		)
		expect(
			(await post(adminSecret, { agent: 'laptop', label: 'l', projectId: 'nope' })).status,
		).toBe(404)
		// "boss" is a human account: its name cannot be taken as an agent handle.
		expect((await post(adminSecret, { agent: 'boss', label: 'l' })).status).toBe(409)
	})

	it('limits creation per caller', async () => {
		for (let i = 0; i < 30; i++) {
			expect((await post(adminSecret, { agent: 'busy', label: `l${i}` })).status).toBe(201)
		}
		expect((await post(adminSecret, { agent: 'busy', label: 'one-more' })).status).toBe(429)
	})
})

describe('repo and harness on tasks', () => {
	const headers = () => ({ 'X-TrackTrack-Token': agentSecret })
	let seen: TrackEvent[] = []
	let stop: () => void = () => {}
	beforeEach(() => {
		seen = []
		stop = onTrackEvent((event) => seen.push(event))
	})
	afterEach(() => stop())

	it('round-trips through create, update, lists, header, task GET and the wake event', async () => {
		const created = await call(
			'create_task',
			{
				scopeId: gameScope,
				title: 'R',
				repo: 'ts-rogue',
				harness: 'kilo',
				waitingOn: 'packpack',
			},
			headers(),
		)
		const task = created.json.task as { id: string; repo: string; harness: string }
		expect(task).toMatchObject({ repo: 'ts-rogue', harness: 'kilo' })
		expect(seen[seen.length - 1]).toMatchObject({
			handle: 'packpack',
			repo: 'ts-rogue',
			harness: 'kilo',
		})

		const listed = await call('list_tasks', { scopeId: gameScope }, headers())
		expect(
			(listed.json.tasks as Array<{ id: string; repo?: string }>).find(
				(t) => t.id === task.id,
			),
		).toMatchObject({
			repo: 'ts-rogue',
		})

		const updated = await call(
			'update_task',
			{ scopeId: gameScope, taskId: task.id, repo: 'packpack', harness: 'claude' },
			headers(),
		)
		expect(updated.json.task).toMatchObject({ repo: 'packpack', harness: 'claude' })

		const header = await fetch(
			`${apiBase}/api/tracktrack/scopes/${gameScope}/tasks/${task.id}/comments`,
			{
				headers: { 'X-TrackTrack-Token': agentSecret },
			},
		)
		expect(((await header.json()) as { task: Record<string, unknown> }).task).toMatchObject({
			repo: 'packpack',
			harness: 'claude',
		})
		const one = await fetch(`${apiBase}/api/tracktrack/scopes/${gameScope}/tasks/${task.id}`, {
			headers: { 'X-TrackTrack-Token': agentSecret },
		})
		expect(((await one.json()) as { task: Record<string, unknown> }).task).toMatchObject({
			repo: 'packpack',
			harness: 'claude',
		})

		const cleared = await call(
			'update_task',
			{ scopeId: gameScope, taskId: task.id, repo: null, harness: null },
			headers(),
		)
		expect(cleared.json.task).not.toHaveProperty('repo')
		expect(cleared.json.task).not.toHaveProperty('harness')
	})

	it('rejects anything that is not a repository name or a known harness', async () => {
		for (const repo of ['../etc', '/home/me/repo', 'a b', '', 'x'.repeat(101), 'bad;rm']) {
			const result = await call(
				'create_task',
				{ scopeId: gameScope, title: 'R', repo },
				headers(),
			)
			expect(result.isError, repo).toBe(true)
		}
		const bad = await call(
			'create_task',
			{ scopeId: gameScope, title: 'R', harness: 'vim' },
			headers(),
		)
		expect(bad.isError).toBe(true)
		const task = await call('create_task', { scopeId: gameScope, title: 'R' }, headers())
		const taskId = (task.json.task as { id: string }).id
		const badUpdate = await call(
			'update_task',
			{ scopeId: gameScope, taskId, repo: '../x' },
			headers(),
		)
		expect(badUpdate.isError).toBe(true)
		const rest = await fetch(`${apiBase}/api/tracktrack/scopes/${gameScope}/tasks/${taskId}`, {
			method: 'PUT',
			headers: { 'X-TrackTrack-Token': agentSecret, 'Content-Type': 'application/json' },
			body: JSON.stringify({ repo: '/abs/path' }),
		})
		expect(rest.status).toBe(400)
	})
})
