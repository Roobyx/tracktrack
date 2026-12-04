import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findSessionByToken, findUserById } from '@m2/track-service/src/auth'
import { loadTrackTrackEnv } from '../server/env-file.ts'
import { type AuthState, handleJsonRpc, loginTokenFromResult } from '../server/mcp-handler.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const workspaceRoot = resolve(__dirname, '../..')

const envResult = loadTrackTrackEnv(workspaceRoot)
if (envResult.error) {
	console.error('[mcp] Failed to load .env:', envResult.error)
} else {
	console.error('[mcp] Loaded .env')
}

let authToken: string | null = null
let authUserId: string | null = null
let authUserName: string | null = null
let authRole: string | null = null

/** Adopts a session or API token as this connection's identity. */
async function adoptToken(token: string): Promise<boolean> {
	const session = await findSessionByToken(token)
	if (!session) return false
	const user = await findUserById(session.userId)
	if (!user) return false
	authToken = token
	authUserId = user.id
	authUserName = user.name
	authRole = user.role
	return true
}

/**
 * Non-interactive auth: when TRACKTRACK_TOKEN holds an API token (or session
 * token), authenticate with it so the client never has to call `login`.
 * Every tool call re-validates the token, so revocation applies immediately.
 */
async function authenticateFromEnv(): Promise<void> {
	if (authToken) return
	const envToken = process.env.TRACKTRACK_TOKEN?.trim()
	if (!envToken) return
	if (!(await adoptToken(envToken))) {
		console.error(
			'[mcp] TRACKTRACK_TOKEN is invalid, revoked or expired; falling back to login',
		)
	}
}

function getAuthState(): AuthState | null {
	if (!authToken || !authUserId || !authUserName || !authRole) {
		return null
	}
	return { token: authToken, userId: authUserId, userName: authUserName, role: authRole }
}

async function processMessage(message: Record<string, unknown>): Promise<void> {
	await authenticateFromEnv()
	const response = await handleJsonRpc(message, getAuthState())
	// A successful `login` tool call becomes this connection's identity. The
	// token comes from the tool result, so login runs exactly once.
	const loginToken = loginTokenFromResult(message, response)
	if (loginToken) await adoptToken(loginToken)
	if (Object.keys(response).length > 0) {
		process.stdout.write(`${JSON.stringify(response)}\n`)
	}
}

let stdinBuffer = ''
let processingQueue: Promise<void> = Promise.resolve()

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk: string) => {
	stdinBuffer += chunk
	let newlineIndex = stdinBuffer.indexOf('\n')
	while (newlineIndex !== -1) {
		const line = stdinBuffer.slice(0, newlineIndex)
		stdinBuffer = stdinBuffer.slice(newlineIndex + 1)
		enqueueLine(line)
		newlineIndex = stdinBuffer.indexOf('\n')
	}
})

function enqueueLine(line: string): void {
	const trimmed = line.trim()
	if (!trimmed) return
	let message: Record<string, unknown>
	try {
		message = JSON.parse(trimmed) as Record<string, unknown>
	} catch {
		return
	}
	processingQueue = processingQueue
		.then(() => processMessage(message))
		.catch((error) => {
			console.error('[mcp] Unhandled error:', error)
		})
}
