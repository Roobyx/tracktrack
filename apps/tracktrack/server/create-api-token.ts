import { randomBytes } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AgentTokenError, provisionAgentToken } from '@m2/track-service/src/agent-tokens'
import {
	createApiToken,
	createUser,
	findUserByName,
	getApiTokens,
	getUsers,
	revokeApiToken,
} from '@m2/track-service/src/auth'
import { findProjectById } from '@m2/track-service/src/projects'
import { initStorage } from '@m2/track-service/src/storage/index'
import { AgentHandleSchema } from '@m2/track-service/src/validation'
import { loadTrackTrackEnv } from './env-file'

const __dirname = dirname(fileURLToPath(import.meta.url))
const workspaceRoot = resolve(__dirname, '../../..')
loadTrackTrackEnv(workspaceRoot)

const CLI_ACTOR = 'cli'
const AGENT_PIN_BYTES = 12

function readArgValue(name: string): string | undefined {
	const index = process.argv.indexOf(name)
	return index !== -1 ? (process.argv[index + 1] ?? undefined) : undefined
}

function hasFlag(name: string): boolean {
	return process.argv.includes(name)
}

function fail(message: string): never {
	console.error(`[api-token] ${message}`)
	process.exit(1)
}

async function listTokens(): Promise<void> {
	const [tokens, users] = await Promise.all([getApiTokens(), getUsers()])
	if (tokens.length === 0) {
		console.log('[api-token] no API tokens')
		return
	}
	for (const token of tokens) {
		const user = users.find((u) => u.id === token.userId)
		const state = token.revokedAt ? 'revoked' : (token.expiresAt ?? 'never expires')
		const limit = token.projectId ? `project ${token.projectId}` : 'all projects'
		console.log(
			`${token.id}  ${token.prefix}…  ${user?.name ?? token.userId}  "${token.label}"  ${state}  ${limit}  last used: ${token.lastUsedAt ?? 'never'}`,
		)
	}
}

async function run(): Promise<void> {
	await initStorage()

	if (hasFlag('--list')) {
		await listTokens()
		return
	}

	const revokeId = readArgValue('--revoke')
	if (revokeId !== undefined) {
		const found = await revokeApiToken(revokeId)
		if (!found) fail(`no token with id ${revokeId}`)
		console.log('[api-token] revoked; it is rejected from the next request')
		return
	}

	const userName = readArgValue('--user')
	const label = readArgValue('--label')
	if (!userName || !label) {
		fail(
			'usage: create:token --user <name> --label <label> [--expires-days N] [--project <id>] [--agent <handle>] [--create-user]\n       create:token --list | --revoke <id>',
		)
	}

	const expiresRaw = readArgValue('--expires-days')
	const expiresInDays = expiresRaw === undefined ? undefined : Number.parseInt(expiresRaw, 10)
	if (expiresInDays !== undefined && !(Number.isFinite(expiresInDays) && expiresInDays >= 0)) {
		fail('--expires-days must be a non-negative integer (0 = never expires)')
	}

	const projectId = readArgValue('--project')
	if (projectId !== undefined && !(await findProjectById(projectId))) {
		fail(`project "${projectId}" not found`)
	}
	const agentRaw = readArgValue('--agent')
	const agentParsed = agentRaw === undefined ? undefined : AgentHandleSchema.safeParse(agentRaw)
	if (agentParsed && !agentParsed.success)
		fail(agentParsed.error.issues[0]?.message ?? 'invalid --agent')
	const agent = agentParsed?.success ? agentParsed.data : undefined

	if (agent) {
		// Agent tokens go through the same function as POST /tokens.
		try {
			const made = await provisionAgentToken({
				agent,
				label,
				userName,
				projectId,
				expiresInDays,
				createdBy: CLI_ACTOR,
				attachToExisting: true,
			})
			if (made.createdUser)
				console.log(`[api-token] created non-admin user "${made.user.name}"`)
			printToken(made.token, made.secret, made.user.name, label)
		} catch (error) {
			if (error instanceof AgentTokenError) fail(error.message)
			throw error
		}
		return
	}

	let user = await findUserByName(userName)
	if (!user) {
		if (!hasFlag('--create-user')) {
			fail(`user "${userName}" not found (pass --create-user to create a non-admin user)`)
		}
		// The agent authenticates with its token, so the PIN is random and never shown.
		user = await createUser({
			name: userName,
			pin: randomBytes(AGENT_PIN_BYTES).toString('hex'),
			role: 'user',
			agent,
			createdBy: CLI_ACTOR,
		})
		console.log(`[api-token] created non-admin user "${userName}"`)
	}

	const { token, secret } = await createApiToken({
		userId: user.id,
		label,
		createdBy: CLI_ACTOR,
		expiresInDays,
		projectId,
	})
	printToken(token, secret, user.name, label)
}

function printToken(
	token: { id: string; expiresAt: string | null; projectId?: string | null },
	secret: string,
	userName: string,
	label: string,
): void {
	console.log(`[api-token] id ${token.id} for "${userName}" (${label})`)
	console.log(`[api-token] expires: ${token.expiresAt ?? 'never'}`)
	console.log(`[api-token] limited to: ${token.projectId ?? 'all projects'}`)
	console.log('[api-token] secret (shown once, store it as TRACKTRACK_TOKEN or a Bearer header):')
	console.log(secret)
}

run().catch((error) => {
	console.error('[api-token] failed:', error)
	process.exit(1)
})
