import { randomBytes, randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AgentTokenError, provisionAgentToken } from '@m2/track-service/src/agent-tokens'
import {
	API_TOKEN_PREFIX,
	deleteSession,
	findSessionByToken,
	findUserById,
	findUserByName,
	getApiTokens,
	getSessions,
	getUsers,
	login,
	revokeApiToken,
	createUser as svcCreateUser,
	deleteUser as svcDeleteUser,
	updateUser as svcUpdateUser,
	verifyStoredPin,
} from '@m2/track-service/src/auth'
import {
	countBoardTasks,
	findBoardById,
	getBoardsWithEtag,
	createBoard as svcCreateBoard,
	softDeleteBoard as svcSoftDeleteBoard,
	updateBoard as svcUpdateBoard,
} from '@m2/track-service/src/boards'
import { addComment, listComments } from '@m2/track-service/src/comments'
import {
	BoardNotFoundError,
	DuplicateBoardError,
	EmptyTagError,
} from '@m2/track-service/src/errors'
import { getPresence, listPresence, setPresence } from '@m2/track-service/src/presence'
import { ensureProfile, setProfile } from '@m2/track-service/src/profiles'
import {
	findProjectById,
	getProjects,
	createProject as svcCreateProject,
	createProjectWithDefaultScope as svcCreateProjectWithDefaultScope,
	deleteProject as svcDeleteProject,
	updateProject as svcUpdateProject,
} from '@m2/track-service/src/projects'
import {
	addScopeTag,
	findScopeById,
	getScopes,
	getScopesWithEtag,
	saveScopes,
	createScope as svcCreateScope,
	deleteScope as svcDeleteScope,
	updateScope as svcUpdateScope,
} from '@m2/track-service/src/scopes'
import { clearStatus, setStatus } from '@m2/track-service/src/status'
import {
	batchUpdateTasks,
	createTaskWithNumber,
	findTaskById,
	getTasks,
	getTasksWithEtag,
	hasActiveFilter,
	searchTasksWithEtag,
	setTaskPaused,
	softDeleteTask as svcSoftDeleteTask,
	updateTask as svcUpdateTask,
} from '@m2/track-service/src/tasks'
import type {
	CreateBoardInput,
	CreateTaskInput,
	CreateViewInput,
	Task,
	TaskFilter,
	UpdateBoardInput,
	UpdateTaskInput,
	UpdateViewInput,
	User,
} from '@m2/track-service/src/types'
import { DEFAULT_PROJECT, DEFAULT_SCOPES } from '@m2/track-service/src/types'
import {
	AGENT_HANDLE_PATTERN,
	AgentHandleSchema,
	SCOPE_ID_PATTERN,
	validateBatchUpdateTasks,
	validateCreateAgentToken,
	validateCreateBoard,
	validateCreateComment,
	validateCreateProject,
	validateCreateScope,
	validateCreateTag,
	validateCreateTask,
	validateCreateUser,
	validateCreateView,
	validateSetPaused,
	validateSetPresence,
	validateSetStatus,
	validateUpdateBoard,
	validateUpdateProject,
	validateUpdateScope,
	validateUpdateTask,
	validateUpdateUser,
	validateUpdateView,
} from '@m2/track-service/src/validation'
import {
	getViews,
	getViewsWithEtag,
	createView as svcCreateView,
	deleteView as svcDeleteView,
	updateView as svcUpdateView,
} from '@m2/track-service/src/views'
import { ZodError } from 'zod'
import {
	AssessmentJobConflictError,
	CUSTOM_BASE_URL_ENV,
	CUSTOM_MODEL_ENV,
	getAssessmentJob,
	jobToSummary,
	providerApiKeyEnvVar,
	requestJobCancel,
	resolveAssessMode,
	resolveLlmClient,
	resolveProvider,
	startAssessmentJob,
} from './ai-assess'
import {
	getSplitJob,
	KnowledgeSourceUnavailableError,
	listSplittableKnowledgeDocs,
	requestSplitJobCancel,
	SplitJobConflictError,
	splitJobToSummary,
	startSplitJob,
} from './ai-split'
import {
	getTranslateJobById,
	getTranslateJobResults,
	requestTranslateJobCancel,
	resolveTranslateLanguage,
	startTranslateJob,
	TranslateJobConflictError,
	translateJobToSummary,
	translateSingleTask,
} from './ai-translate'
import { resolveEnvFilePath } from './env-file'
import { type AuthState, handleJsonRpc, loginTokenFromResult } from './mcp-handler.js'
import { deliverWake, listDeliveries, readWebhookConfig } from './webhook'

export const BOOTSTRAP_ADMIN_NAME = 'admin'
const BOOTSTRAP_PIN_LENGTH = 8
const BOOTSTRAP_PIN_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'
const MAX_BODY_BYTES = 1024 * 1024
const MAX_LOGIN_FAILURES = 5
const LOGIN_BACKOFF_MS = 30_000

const loginFailures = new Map<string, { failures: number; blockedUntil: number }>()

export class BodyTooLargeError extends Error {
	constructor() {
		super('Request body exceeds the 1MB limit')
		this.name = 'BodyTooLargeError'
	}
}

export class InvalidJsonBodyError extends Error {
	constructor() {
		super('Request body is not valid JSON')
		this.name = 'InvalidJsonBodyError'
	}
}

export function generateBootstrapPin(): string {
	const bytes = randomBytes(BOOTSTRAP_PIN_LENGTH)
	let pin = ''
	for (const byte of bytes) {
		pin += BOOTSTRAP_PIN_ALPHABET[byte % BOOTSTRAP_PIN_ALPHABET.length]
	}
	return pin
}

export function bootstrapFilePath(): string {
	const dataDir = process.env.TRACKTRACK_DATA_DIR
	if (dataDir) return resolve(dataDir, '.tracktrack-bootstrap')
	return resolve(process.cwd(), '.tracktrack-bootstrap')
}

function readEnvAdminPin(): string | null {
	const raw = process.env.TRACKTRACK_ADMIN_PIN
	if (raw === undefined) return null
	const pin = raw.trim()
	if (pin === '') return null
	if (pin.length < 4) {
		console.warn('[tracktrack] TRACKTRACK_ADMIN_PIN ignored: must be at least 4 characters')
		return null
	}
	return pin
}

async function writeBootstrapFile(pin: string): Promise<void> {
	await writeFile(bootstrapFilePath(), `name=${BOOTSTRAP_ADMIN_NAME}\npin=${pin}\n`, 'utf8')
}

async function createBootstrapAdmin(): Promise<{ admin: User; pin: string }> {
	const envPin = readEnvAdminPin()
	const pin = envPin ?? generateBootstrapPin()
	const admin = await svcCreateUser({
		name: BOOTSTRAP_ADMIN_NAME,
		pin,
		role: 'admin',
		createdBy: 'system',
	})
	await writeBootstrapFile(pin)
	console.log('[tracktrack] ============================================================')
	console.log(`[tracktrack] First-run bootstrap: created admin "${BOOTSTRAP_ADMIN_NAME}"`)
	console.log(
		`[tracktrack] Bootstrap PIN: ${pin} (source: ${envPin ? 'TRACKTRACK_ADMIN_PIN; also saved to bootstrap file' : `random; also saved to ${bootstrapFilePath()}`})`,
	)
	console.log('[tracktrack] ============================================================')
	return { admin, pin }
}

async function readBootstrapPin(): Promise<string | null> {
	try {
		const contents = await readFile(bootstrapFilePath(), 'utf8')
		const match = /^pin=(.+)$/m.exec(contents)
		return match ? match[1].trim() : null
	} catch {
		return null
	}
}

/**
 * Ensures the default project exists and that every scope belongs to a
 * project. Scopes created before projects existed (no projectId on disk) are
 * backfilled into the default project so nothing is orphaned by the upgrade.
 */
async function ensureDefaultProject(adminId: string): Promise<void> {
	if (!(await findProjectById(DEFAULT_PROJECT.id))) {
		await svcCreateProject({
			...DEFAULT_PROJECT,
			createdBy: adminId,
			createdAt: new Date().toISOString(),
		})
	}
	const { data: scopes, etag } = await getScopesWithEtag()
	const orphans = scopes.filter((s) => !s.projectId)
	if (orphans.length === 0) return
	const patched = scopes.map((s) => (s.projectId ? s : { ...s, projectId: DEFAULT_PROJECT.id }))
	await saveScopes(patched, etag ?? undefined)
	console.log(
		`[tracktrack] Assigned ${orphans.length} pre-project scope(s) to the "${DEFAULT_PROJECT.name}" project`,
	)
}

async function bootstrap(): Promise<void> {
	const existingAdmin = await findUserByName(BOOTSTRAP_ADMIN_NAME)
	const envPin = readEnvAdminPin()
	let adminId: string
	let pin: string | null
	if (existingAdmin) {
		adminId = existingAdmin.id
		if (envPin) {
			pin = await syncAdminPinFromEnv(existingAdmin, envPin)
		} else {
			pin = await readBootstrapPin()
		}
	} else {
		const created = await createBootstrapAdmin()
		adminId = created.admin.id
		pin = created.pin
	}
	await ensureDefaultProject(adminId)
	for (const scope of DEFAULT_SCOPES) {
		if (await findScopeById(scope.id)) {
			continue
		}
		await svcCreateScope({
			...scope,
			createdBy: adminId,
			createdAt: new Date().toISOString(),
		})
	}
	console.log('[tracktrack] Bootstrap complete: admin user, default project, and scopes ensured')
	if (existingAdmin && !envPin && !pin) {
		// The PIN is only stored hashed, so when the bootstrap file is lost the
		// only way to report working credentials is to rotate the admin PIN.
		pin = generateBootstrapPin()
		await svcUpdateUser(adminId, { pin })
		await writeBootstrapFile(pin)
		for (const session of await getSessions()) {
			if (session.userId === adminId) await deleteSession(session.token)
		}
		console.warn(
			`[tracktrack] Bootstrap PIN file missing at ${bootstrapFilePath()}; rotated the admin PIN (admin sessions invalidated)`,
		)
	}
	console.log(`[tracktrack] Admin credentials: ${BOOTSTRAP_ADMIN_NAME} / ${pin}`)
}

/**
 * Makes TRACKTRACK_ADMIN_PIN authoritative on every boot: when the stored
 * admin PIN differs from the env value, the admin PIN is rotated to match and
 * the admin's sessions are invalidated. Returns the effective admin PIN.
 */
async function syncAdminPinFromEnv(admin: User, envPin: string): Promise<string> {
	if (verifyStoredPin(envPin, admin.pin).matches) {
		return envPin
	}
	await svcUpdateUser(admin.id, { pin: envPin })
	await writeBootstrapFile(envPin)
	for (const session of await getSessions()) {
		if (session.userId === admin.id) await deleteSession(session.token)
	}
	console.log(
		'[tracktrack] TRACKTRACK_ADMIN_PIN differs from the stored admin PIN; admin PIN updated (admin sessions invalidated)',
	)
	return envPin
}

export async function runBootstrap(): Promise<void> {
	await bootstrap()
}

export async function handleApiRequest(
	request: IncomingMessage,
	response: ServerResponse,
): Promise<void> {
	try {
		await dispatchApiRequest(request, response)
	} catch (error) {
		if (error instanceof BodyTooLargeError) {
			respondJson(response, 413, { errors: ['Request body too large'] })
			return
		}
		if (error instanceof InvalidJsonBodyError) {
			respondJson(response, 400, { errors: ['Invalid JSON body'] })
			return
		}
		if (error instanceof EnvFileWriteError) {
			console.error('[tracktrack] .env write failed:', error.cause_)
			respondJson(response, 503, {
				errors: [
					`Could not save: the repo-root .env file is locked or unwritable (${error.osCode}). Close any program using it and try again.`,
				],
			})
			return
		}
		if (error instanceof ZodError) {
			respondJson(response, 400, {
				errors: error.issues.map(
					(issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`,
				),
			})
			return
		}
		throw error
	}
}

/** Project an API token is limited to, or null (sessions and unlimited tokens). */
async function resolveLimitedProject(request: IncomingMessage): Promise<string | null> {
	const token = extractAuthToken(request)
	if (!token?.startsWith(API_TOKEN_PREFIX)) return null
	const session = await findSessionByToken(token)
	return session?.projectId ?? null
}

/**
 * Deny-by-default allowlist for project-limited tokens: only the project
 * itself (read), scopes of that project, auth self-service and MCP (which
 * enforces the same limit per tool). Everything else, including users, other
 * projects, project/scope creation and AI settings, is refused.
 */
async function isAllowedForLimitedToken(
	projectId: string,
	request: IncomingMessage,
	segments: string[],
	url: URL,
): Promise<boolean> {
	const resource = segments[2]
	const method = request.method ?? 'GET'
	switch (resource) {
		case 'auth':
		case 'mcp':
		case 'presence':
		case 'status':
		case 'profiles':
		// Admin only; the handler keeps a project-limited admin inside its own project.
		case 'tokens':
			return true
		case 'projects':
			return method === 'GET' && segments.length === 4 && segments[3] === projectId
		case 'scopes': {
			if (segments.length === 3) {
				return method === 'GET' && url.searchParams.get('projectId') === projectId
			}
			const scope = await findScopeById(segments[3])
			if (!scope || scope.projectId !== projectId) return false
			// Editing or deleting the scope itself stays an admin-session job.
			return segments.length > 4 || method === 'GET'
		}
		default:
			return false
	}
}

async function dispatchApiRequest(
	request: IncomingMessage,
	response: ServerResponse,
): Promise<void> {
	const url = new URL(request.url ?? '/', 'http://localhost')
	const pathname = url.pathname

	console.log(`[tracktrack] API request: ${request.method} ${pathname}`)

	if (!pathname.startsWith('/api/tracktrack')) {
		respondJson(response, 404, { errors: ['Not found'] })
		return
	}

	const segments = pathname.split('/').filter(Boolean)
	if (segments.length < 3) {
		respondJson(response, 404, { errors: ['Not found'] })
		return
	}

	const resource = segments[2]

	const limitedProject = await resolveLimitedProject(request)
	if (
		limitedProject &&
		!(await isAllowedForLimitedToken(limitedProject, request, segments, url))
	) {
		respondJson(response, 403, {
			errors: [`This token is limited to project "${limitedProject}"`],
		})
		return
	}

	switch (resource) {
		case 'auth':
			await handleAuth(request, response, segments.slice(3))
			break
		case 'users':
			await handleUsers(request, response, segments.slice(3))
			break
		case 'projects':
			await handleProjects(request, response, segments.slice(3))
			break
		case 'scopes':
			await handleScopes(request, response, segments.slice(3))
			break
		case 'ai':
			await handleAiSettings(request, response, segments.slice(3))
			break
		case 'webhooks':
			await handleWebhooks(request, response, segments.slice(3))
			break
		case 'presence':
			await handlePresence(request, response)
			break
		case 'status':
			await handleStatus(request, response)
			break
		case 'profiles':
			await handleProfiles(request, response)
			break
		case 'tokens':
			await handleTokens(request, response, segments.slice(3))
			break
		case 'translate':
			await handleTranslate(request, response, segments.slice(3))
			break
		case 'mcp':
			await handleMcp(request, response)
			break
		default:
			respondJson(response, 404, { errors: ['Not found'] })
	}
}

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

/**
 * Client IP used for rate limiting. The embedded GUI proxy shares this
 * process's loopback namespace, so its X-Forwarded-For is trusted to tell
 * same-host GUI users apart; the header from any other peer is ignored
 * because it is trivially spoofable.
 */
function clientAddressForRateLimit(request: IncomingMessage): string {
	const direct = request.socket.remoteAddress ?? 'unknown'
	if (!LOOPBACK_ADDRESSES.has(direct)) return direct
	const forwarded = request.headers['x-forwarded-for']
	const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0]?.trim()
	return first || direct
}

function loginAttemptKey(request: IncomingMessage, name: string): string {
	const ip = clientAddressForRateLimit(request)
	return `${ip}|${name.toLowerCase()}`
}

async function handleAuth(
	request: IncomingMessage,
	response: ServerResponse,
	segments: string[],
): Promise<void> {
	if (segments.length === 0) {
		respondJson(response, 404, { errors: ['Not found'] })
		return
	}

	const action = segments[0]

	if (action === 'login' && request.method === 'POST') {
		const body = await readJsonBody(request)
		const name = typeof body.name === 'string' ? body.name.trim() : ''
		const pin = typeof body.pin === 'string' ? body.pin.trim() : ''
		if (!name || !pin) {
			console.warn(`[tracktrack] Login attempt missing fields: name=${!!name}, pin=${!!pin}`)
			respondJson(response, 400, { errors: ['Name and PIN are required'] })
			return
		}
		const failureKey = loginAttemptKey(request, name)
		const failureEntry = loginFailures.get(failureKey)
		const now = Date.now()
		if (failureEntry && failureEntry.blockedUntil > now) {
			const retryInSeconds = Math.ceil((failureEntry.blockedUntil - now) / 1000)
			console.warn(`[tracktrack] Login rate-limited for user: ${name}`)
			respondJson(response, 429, {
				errors: [`Too many failed login attempts. Try again in ${retryInSeconds}s.`],
			})
			return
		}
		console.log(`[tracktrack] Login attempt for user: ${name}`)
		try {
			const result = await login(name, pin)
			if (!result) {
				const stillCounting =
					failureEntry &&
					(failureEntry.blockedUntil > now || failureEntry.blockedUntil === 0)
				const failures = (stillCounting ? failureEntry.failures : 0) + 1
				loginFailures.set(failureKey, {
					failures,
					blockedUntil: failures >= MAX_LOGIN_FAILURES ? now + LOGIN_BACKOFF_MS : 0,
				})
				console.warn(`[tracktrack] Login failed for user: ${name}`)
				respondJson(response, 401, { errors: ['Invalid name or PIN'] })
				return
			}
			loginFailures.delete(failureKey)
			console.log(`[tracktrack] Login success for user: ${name}`)
			respondJson(response, 200, {
				token: result.session.token,
				user: { id: result.user.id, name: result.user.name, role: result.user.role },
			})
			return
		} catch (error) {
			console.error(`[tracktrack] Login error for user ${name}:`, error)
			throw error
		}
	}

	if (action === 'logout' && request.method === 'POST') {
		const token = extractAuthToken(request)
		if (token) {
			await deleteSession(token)
		}
		respondJson(response, 200, { ok: true })
		return
	}

	if (action === 'me' && request.method === 'GET') {
		const token = extractAuthToken(request)
		if (!token) {
			respondJson(response, 401, { errors: ['Missing authorization token'] })
			return
		}
		const session = await findSessionByToken(token)
		if (!session) {
			respondJson(response, 401, { errors: ['Invalid or expired session'] })
			return
		}
		const user = await findUserById(session.userId)
		if (!user) {
			respondJson(response, 401, { errors: ['User not found'] })
			return
		}
		const profile = user.agent ? await ensureProfile(user.agent, 'tracktrack') : null
		respondJson(response, 200, {
			user: {
				id: user.id,
				name: user.name,
				role: user.role,
				agent: user.agent ?? null,
				displayName: profile?.displayName ?? null,
				avatarUrl: profile?.avatarUrl ?? null,
				projectId: session.projectId ?? null,
			},
		})
		return
	}

	respondJson(response, 405, { errors: ['Method not allowed'] })
}

async function handleUsers(
	request: IncomingMessage,
	response: ServerResponse,
	segments: string[],
): Promise<void> {
	const token = extractAuthToken(request)
	if (!token) {
		respondJson(response, 401, { errors: ['Missing authorization token'] })
		return
	}
	const session = await findSessionByToken(token)
	if (!session) {
		respondJson(response, 401, { errors: ['Invalid or expired session'] })
		return
	}
	const currentUser = await findUserById(session.userId)
	if (!currentUser || currentUser.role !== 'admin') {
		respondJson(response, 403, { errors: ['Admin access required'] })
		return
	}

	if (segments.length === 0) {
		if (request.method === 'GET') {
			const users = await getUsers()
			respondJson(response, 200, {
				users: users.map((u) => ({
					id: u.id,
					name: u.name,
					role: u.role,
					agent: u.agent ?? null,
					createdAt: u.createdAt,
					createdBy: u.createdBy,
				})),
			})
			return
		}
		if (request.method === 'POST') {
			const body = await readJsonBody(request)
			const parsed = validateCreateUser(body)
			const existing = await findUserByName(parsed.name)
			if (existing) {
				respondJson(response, 409, { errors: ['User with this name already exists'] })
				return
			}
			let user: Awaited<ReturnType<typeof svcCreateUser>>
			try {
				user = await svcCreateUser({
					name: parsed.name,
					pin: parsed.pin,
					role: parsed.role,
					agent: parsed.agent,
					createdBy: currentUser.id,
				})
			} catch (error) {
				if (error instanceof Error && error.message.startsWith('Agent handle')) {
					respondJson(response, 409, { errors: [error.message] })
					return
				}
				throw error
			}
			respondJson(response, 200, {
				user: {
					id: user.id,
					name: user.name,
					role: user.role,
					agent: user.agent ?? null,
					createdAt: user.createdAt,
					createdBy: user.createdBy,
				},
			})
			return
		}
		respondJson(response, 405, { errors: ['Method not allowed'] })
		return
	}

	const userId = segments[0]

	if (request.method === 'GET') {
		const user = await findUserById(userId)
		if (!user) {
			respondJson(response, 404, { errors: ['User not found'] })
			return
		}
		respondJson(response, 200, {
			user: {
				id: user.id,
				name: user.name,
				role: user.role,
				createdAt: user.createdAt,
				createdBy: user.createdBy,
			},
		})
		return
	}

	if (request.method === 'PUT') {
		const body = await readJsonBody(request)
		const parsed = validateUpdateUser(body)
		let updated: Awaited<ReturnType<typeof svcUpdateUser>>
		try {
			updated = await svcUpdateUser(userId, parsed)
		} catch (error) {
			if (error instanceof Error && error.message.startsWith('Agent handle')) {
				respondJson(response, 409, { errors: [error.message] })
				return
			}
			throw error
		}
		if (!updated) {
			respondJson(response, 404, { errors: ['User not found'] })
			return
		}
		respondJson(response, 200, {
			user: {
				id: updated.id,
				name: updated.name,
				role: updated.role,
				agent: updated.agent ?? null,
				createdAt: updated.createdAt,
				createdBy: updated.createdBy,
			},
		})
		return
	}

	if (request.method === 'DELETE') {
		if (userId === currentUser.id) {
			respondJson(response, 409, { errors: ['Cannot delete your own account'] })
			return
		}
		const target = await findUserById(userId)
		if (!target) {
			respondJson(response, 404, { errors: ['User not found'] })
			return
		}
		if (target.role === 'admin') {
			const admins = (await getUsers()).filter((u) => u.role === 'admin')
			if (admins.length <= 1) {
				respondJson(response, 409, { errors: ['Cannot delete the last active admin'] })
				return
			}
		}
		const deleted = await svcDeleteUser(userId)
		if (!deleted) {
			respondJson(response, 404, { errors: ['User not found'] })
			return
		}
		respondJson(response, 200, { ok: true })
		return
	}

	respondJson(response, 405, { errors: ['Method not allowed'] })
}

/**
 * Projects are the top-level grouping unit above scopes: a project owns
 * scopes, scopes own boards/tasks/views. Listing requires any authenticated
 * user (the GUI project picker), writes require admin.
 */
async function handleProjects(
	request: IncomingMessage,
	response: ServerResponse,
	segments: string[],
): Promise<void> {
	const token = extractAuthToken(request)
	if (!token) {
		respondJson(response, 401, { errors: ['Missing authorization token'] })
		return
	}
	const session = await findSessionByToken(token)
	if (!session) {
		respondJson(response, 401, { errors: ['Invalid or expired session'] })
		return
	}

	if (segments.length === 0) {
		if (request.method === 'GET') {
			const projects = await getProjects()
			const scopes = await getScopes()
			const enriched = await Promise.all(
				projects.map(async (project) => {
					const projectScopes = scopes.filter((s) => s.projectId === project.id)
					let taskCount = 0
					for (const scope of projectScopes) {
						taskCount += (await getTasks(scope.id)).length
					}
					return { ...project, scopeCount: projectScopes.length, taskCount }
				}),
			)
			respondJson(response, 200, { projects: enriched })
			return
		}
		if (request.method === 'POST') {
			const currentUser = await findUserById(session.userId)
			if (currentUser?.role !== 'admin') {
				respondJson(response, 403, { errors: ['Admin access required'] })
				return
			}
			const body = await readJsonBody(request)
			const parsed = validateCreateProject(body)
			const existing = await findProjectById(parsed.id)
			if (existing) {
				respondJson(response, 409, { errors: ['Project with this ID already exists'] })
				return
			}
			const project = await svcCreateProjectWithDefaultScope(
				{
					...parsed,
					createdBy: currentUser.id,
					createdAt: new Date().toISOString(),
				},
				currentUser.id,
			)
			respondJson(response, 200, { project })
			return
		}
		respondJson(response, 405, { errors: ['Method not allowed'] })
		return
	}

	const projectId = segments[0]
	if (!SCOPE_ID_PATTERN.test(projectId)) {
		respondJson(response, 400, { errors: ['Invalid project id'] })
		return
	}

	if (segments.length === 1) {
		if (request.method === 'GET') {
			const project = await findProjectById(projectId)
			if (!project) {
				respondJson(response, 404, { errors: ['Project not found'] })
				return
			}
			respondJson(response, 200, { project })
			return
		}
		const currentUser = await findUserById(session.userId)
		if (currentUser?.role !== 'admin') {
			respondJson(response, 403, { errors: ['Admin access required'] })
			return
		}
		if (request.method === 'PUT') {
			const body = await readJsonBody(request)
			const parsed = validateUpdateProject(body)
			const updated = await svcUpdateProject(projectId, parsed)
			if (!updated) {
				respondJson(response, 404, { errors: ['Project not found'] })
				return
			}
			respondJson(response, 200, { project: updated })
			return
		}
		if (request.method === 'DELETE') {
			const result = await svcDeleteProject(projectId)
			if (!result.ok) {
				respondJson(response, 404, { errors: ['Project not found'] })
				return
			}
			respondJson(response, 200, { ok: true, scopes: result.scopes })
			return
		}
		respondJson(response, 405, { errors: ['Method not allowed'] })
		return
	}

	respondJson(response, 404, { errors: ['Not found'] })
}

async function handleScopes(
	request: IncomingMessage,
	response: ServerResponse,
	segments: string[],
): Promise<void> {
	const token = extractAuthToken(request)
	if (!token) {
		respondJson(response, 401, { errors: ['Missing authorization token'] })
		return
	}
	const session = await findSessionByToken(token)
	if (!session) {
		respondJson(response, 401, { errors: ['Invalid or expired session'] })
		return
	}

	if (segments.length === 0) {
		if (request.method === 'GET') {
			const url = new URL(request.url ?? '/', 'http://localhost')
			const projectIdParam = url.searchParams.get('projectId')
			if (projectIdParam !== null) {
				const scopes = await getScopes(projectIdParam)
				respondJson(response, 200, { scopes })
				return
			}
			const { data: scopes, etag } = await getScopesWithEtag()
			respondJsonWithEtag(request, response, 200, etag, { scopes })
			return
		}
		const currentUser = await findUserById(session.userId)
		if (currentUser?.role !== 'admin') {
			respondJson(response, 403, { errors: ['Admin access required'] })
			return
		}
		if (request.method === 'POST') {
			const body = await readJsonBody(request)
			const parsed = validateCreateScope(body)
			const project = await findProjectById(parsed.projectId)
			if (!project) {
				respondJson(response, 400, { errors: ['Unknown projectId'] })
				return
			}
			const existing = await findScopeById(parsed.id)
			if (existing) {
				respondJson(response, 409, { errors: ['Scope with this ID already exists'] })
				return
			}
			const now = new Date().toISOString()
			const scope = await svcCreateScope({
				...parsed,
				states: parsed.states ?? [],
				priorities: parsed.priorities ?? [],
				defaultTags: parsed.defaultTags ?? [],
				createdBy: currentUser.id,
				createdAt: now,
			})
			respondJson(response, 200, { scope })
			return
		}
		respondJson(response, 405, { errors: ['Method not allowed'] })
		return
	}

	const scopeId = segments[0]
	if (!SCOPE_ID_PATTERN.test(scopeId)) {
		respondJson(response, 400, { errors: ['Invalid scope id'] })
		return
	}

	if (segments.length === 1) {
		if (request.method === 'GET') {
			const scope = await findScopeById(scopeId)
			if (!scope) {
				respondJson(response, 404, { errors: ['Scope not found'] })
				return
			}
			respondJson(response, 200, { scope })
			return
		}
		const currentUser = await findUserById(session.userId)
		if (currentUser?.role !== 'admin') {
			respondJson(response, 403, { errors: ['Admin access required'] })
			return
		}
		if (request.method === 'PUT') {
			const body = await readJsonBody(request)
			const parsed = validateUpdateScope(body)
			if (parsed.projectId !== undefined) {
				const project = await findProjectById(parsed.projectId)
				if (!project) {
					respondJson(response, 400, { errors: ['Unknown projectId'] })
					return
				}
			}
			const updated = await svcUpdateScope(scopeId, parsed)
			if (!updated) {
				respondJson(response, 404, { errors: ['Scope not found'] })
				return
			}
			respondJson(response, 200, { scope: updated })
			return
		}
		if (request.method === 'DELETE') {
			const scope = await findScopeById(scopeId)
			if (!scope) {
				respondJson(response, 404, { errors: ['Scope not found'] })
				return
			}
			const [tasks, boards, views] = await Promise.all([
				getTasks(scopeId),
				getBoardsWithEtag(scopeId).then((r) => r.data),
				getViewsWithEtag(scopeId).then((r) => r.data),
			])
			if (tasks.length > 0 || boards.length > 0 || views.length > 0) {
				const details: string[] = []
				if (tasks.length > 0)
					details.push(`${tasks.length} task${tasks.length === 1 ? '' : 's'}`)
				if (boards.length > 0)
					details.push(`${boards.length} board${boards.length === 1 ? '' : 's'}`)
				if (views.length > 0)
					details.push(`${views.length} view${views.length === 1 ? '' : 's'}`)
				respondJson(response, 409, {
					errors: [
						`Cannot delete scope "${scope.name}": it still contains ${details.join(' and ')}. Move or delete its content first.`,
					],
				})
				return
			}
			const deleted = await svcDeleteScope(scopeId)
			if (!deleted) {
				respondJson(response, 404, { errors: ['Scope not found'] })
				return
			}
			respondJson(response, 200, { ok: true })
			return
		}
		respondJson(response, 405, { errors: ['Method not allowed'] })
		return
	}

	const subResource = segments[1]

	if (subResource === 'tags') {
		await handleScopeTags(request, response, scopeId)
		return
	}

	if (subResource === 'tasks') {
		await handleTasks(request, response, segments.slice(2), scopeId, session)
		return
	}

	if (subResource === 'planning') {
		await handlePlanning(request, response, segments.slice(2), scopeId, session)
		return
	}

	if (subResource === 'views') {
		await handleViews(request, response, segments.slice(2), scopeId, session)
		return
	}

	if (subResource === 'boards') {
		await handleBoards(request, response, segments.slice(2), scopeId, session)
		return
	}

	respondJson(response, 404, { errors: ['Not found'] })
}

async function handleScopeTags(
	request: IncomingMessage,
	response: ServerResponse,
	scopeId: string,
): Promise<void> {
	if (request.method !== 'POST') {
		respondJson(response, 405, { errors: ['Method not allowed'] })
		return
	}
	const body = await readJsonBody(request)
	const parsed = validateCreateTag(body)
	try {
		const scope = await addScopeTag(scopeId, parsed.name)
		if (!scope) {
			respondJson(response, 404, { errors: ['Scope not found'] })
			return
		}
		respondJson(response, 200, { scope })
	} catch (error) {
		if (error instanceof EmptyTagError) {
			respondJson(response, 400, { errors: ['Tag must not be empty'] })
			return
		}
		throw error
	}
}

async function handleTasks(
	request: IncomingMessage,
	response: ServerResponse,
	segments: string[],
	scopeId: string,
	session: { userId: string },
): Promise<void> {
	if (segments.length === 0) {
		if (request.method === 'GET') {
			const url = new URL(request.url ?? '/', 'http://localhost')
			const boardParams = url.searchParams.getAll('board')
			const planningStatusParams = url.searchParams.getAll('planningStatus')
			const assessedParam = url.searchParams.get('assessed')
			const filter: TaskFilter = {
				states: url.searchParams.getAll('state'),
				priorities: url.searchParams.getAll('priority'),
				tags: url.searchParams.getAll('tag'),
				excludeTags: url.searchParams.getAll('excludeTag'),
				search: url.searchParams.get('search') ?? undefined,
				assignee: url.searchParams.get('assignee') ?? undefined,
				boards: boardParams.length > 0 ? boardParams : undefined,
				planningStatus: planningStatusParams.length > 0 ? planningStatusParams : undefined,
				waitingOn: url.searchParams.get('waitingOn') ?? undefined,
				paused:
					url.searchParams.get('paused') === 'true'
						? true
						: url.searchParams.get('paused') === 'false'
							? false
							: undefined,
				assessed:
					assessedParam === 'yes' || assessedParam === 'true'
						? true
						: assessedParam === 'no' || assessedParam === 'false'
							? false
							: undefined,
			}
			const { data: tasks, etag } = hasActiveFilter(filter)
				? await searchTasksWithEtag(scopeId, filter)
				: await getTasksWithEtag(scopeId)
			respondJsonWithEtag(request, response, 200, etag, { tasks })
			return
		}
		if (request.method === 'POST') {
			const body = await readJsonBody(request)
			const parsed = validateCreateTask(body)
			const scope = await findScopeById(scopeId)
			if (!scope) {
				respondJson(response, 404, { errors: ['Scope not found'] })
				return
			}
			try {
				const task = await createTaskWithNumber(
					scopeId,
					parsed as CreateTaskInput,
					session.userId,
				)
				respondJson(response, 200, { task })
			} catch (error) {
				if (error instanceof BoardNotFoundError) {
					respondJson(response, 400, { errors: ['Unknown boardId'] })
					return
				}
				throw error
			}
			return
		}
		respondJson(response, 405, { errors: ['Method not allowed'] })
		return
	}

	const taskId = segments[0]

	if (taskId === 'batch-update' && request.method === 'POST') {
		const body = await readJsonBody(request)
		const parsed = validateBatchUpdateTasks(body)
		try {
			const result = await batchUpdateTasks(scopeId, parsed)
			respondJson(response, 200, result)
		} catch (error) {
			if (error instanceof BoardNotFoundError) {
				respondJson(response, 400, { errors: ['Unknown boardId'] })
				return
			}
			throw error
		}
		return
	}

	if (segments[1] === 'paused' && segments.length === 2) {
		if (request.method !== 'POST') {
			respondJson(response, 405, { errors: ['Method not allowed'] })
			return
		}
		const parsed = validateSetPaused(await readJsonBody(request))
		const user = await findUserById(session.userId)
		if (!user) {
			respondJson(response, 401, { errors: ['Not authenticated'] })
			return
		}
		const task = await setTaskPaused(
			scopeId,
			taskId,
			parsed.paused,
			parsed.by ?? user.agent ?? user.name,
		)
		if (!task) {
			respondJson(response, 404, { errors: ['Task not found'] })
			return
		}
		respondJson(response, 200, { task })
		return
	}

	if (segments[1] === 'comments' && segments.length === 2) {
		await handleTaskComments(request, response, scopeId, taskId, session)
		return
	}

	if (request.method === 'GET') {
		const task = await getTasks(scopeId).then(
			(tasks) => tasks.find((t) => t.id === taskId) ?? null,
		)
		if (!task) {
			respondJson(response, 404, { errors: ['Task not found'] })
			return
		}
		respondJson(response, 200, { task })
		return
	}

	if (request.method === 'PUT') {
		const body = await readJsonBody(request)
		const parsed = validateUpdateTask(body)
		try {
			const updated = await svcUpdateTask(scopeId, taskId, parsed as UpdateTaskInput)
			if (!updated) {
				respondJson(response, 404, { errors: ['Task not found'] })
				return
			}
			respondJson(response, 200, { task: updated })
		} catch (error) {
			if (error instanceof BoardNotFoundError) {
				respondJson(response, 400, { errors: ['Unknown boardId'] })
				return
			}
			throw error
		}
		return
	}

	if (request.method === 'DELETE') {
		const deleted = await svcSoftDeleteTask(scopeId, taskId)
		if (!deleted) {
			respondJson(response, 404, { errors: ['Task not found'] })
			return
		}
		respondJson(response, 200, { ok: true })
		return
	}

	respondJson(response, 405, { errors: ['Method not allowed'] })
}

/** The task fields a conversation reader needs, without the (large) description. */
function conversationHeader(task: Task) {
	return {
		id: task.id,
		scopeId: task.scopeId,
		number: task.number,
		title: task.title,
		state: task.state,
		tags: task.tags,
		waitingOn: task.waitingOn ?? null,
		live: Boolean(task.live),
		repo: task.repo ?? null,
		harness: task.harness ?? null,
		paused: Boolean(task.paused),
		pausedBy: task.pausedBy ?? null,
		pausedAt: task.pausedAt ?? null,
	}
}

async function handleTaskComments(
	request: IncomingMessage,
	response: ServerResponse,
	scopeId: string,
	taskId: string,
	session: { userId: string },
): Promise<void> {
	const task = await findTaskById(scopeId, taskId)
	if (!task) {
		respondJson(response, 404, { errors: ['Task not found'] })
		return
	}
	if (request.method === 'GET') {
		const url = new URL(request.url ?? '/', 'http://localhost')
		const limitParam = url.searchParams.get('limit')
		const page = await listComments(scopeId, taskId, {
			after: url.searchParams.get('after') ?? url.searchParams.get('cursor'),
			limit: limitParam ? Number.parseInt(limitParam, 10) : undefined,
		})
		respondJson(response, 200, { task: conversationHeader(task), ...page })
		return
	}
	if (request.method === 'POST') {
		const parsed = validateCreateComment(await readJsonBody(request))
		const user = await findUserById(session.userId)
		if (!user) {
			respondJson(response, 401, { errors: ['Not authenticated'] })
			return
		}
		const comment = await addComment(scopeId, taskId, parsed, {
			userId: user.id,
			name: user.name,
			agent: user.agent ?? null,
		})
		respondJson(response, 200, { comment })
		return
	}
	respondJson(response, 405, { errors: ['Method not allowed'] })
}

/**
 * Knowledge documents offered for task splitting. Only text kinds are returned:
 * images and .doc files cannot be read as a markdown source by the model.
 */
async function handlePlanningKnowledge(
	request: IncomingMessage,
	response: ServerResponse,
): Promise<void> {
	if (request.method !== 'GET') {
		respondJson(response, 405, { errors: ['Method not allowed'] })
		return
	}
	try {
		respondJson(response, 200, { documents: await listSplittableKnowledgeDocs() })
	} catch (error) {
		if (error instanceof KnowledgeSourceUnavailableError) {
			respondJson(response, 503, { errors: [error.message] })
			return
		}
		throw error
	}
}

/**
 * Splits one ts-rogue knowledge document into tasks. Provider, model and API key
 * resolve exactly like an assessment, so the split uses the same planning model;
 * `assessAfter` chains an assessment over the tasks this run created.
 */
async function handlePlanningSplit(
	request: IncomingMessage,
	response: ServerResponse,
	segments: string[],
	scopeId: string,
	session: { userId: string },
): Promise<void> {
	if (segments.length === 0) {
		if (request.method !== 'POST') {
			respondJson(response, 405, { errors: ['Method not allowed'] })
			return
		}
		const body = await readJsonBody(request)
		const docId = typeof body.docId === 'string' ? body.docId.trim() : ''
		if (!docId) {
			respondJson(response, 400, { errors: ['docId is required'] })
			return
		}
		const provider = resolveProvider(body.provider ?? 'openrouter')
		if (!provider) {
			respondJson(response, 400, {
				errors: ['provider must be "openrouter", "openai" or "custom"'],
			})
			return
		}
		const resolved = resolveLlmClient({
			provider,
			apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
			model: typeof body.model === 'string' ? body.model : undefined,
		})
		if (!resolved.ok) {
			respondJson(response, 400, { errors: [resolved.error] })
			return
		}
		const { apiKey, model } = resolved.client
		const boardId =
			typeof body.boardId === 'string' && body.boardId.trim() ? body.boardId.trim() : null
		if (boardId && !(await findBoardById(scopeId, boardId))) {
			respondJson(response, 400, { errors: ['Unknown boardId'] })
			return
		}
		try {
			const { job } = startSplitJob({
				scopeId,
				docId,
				boardId,
				authorId: session.userId,
				provider,
				model,
				apiKey,
				assessAfter: body.assessAfter === true,
			})
			respondJson(response, 200, { jobId: job.id })
		} catch (error) {
			if (error instanceof SplitJobConflictError) {
				respondJson(response, 409, { errors: [error.message] })
				return
			}
			throw error
		}
		return
	}

	const jobId = segments[0]

	if (segments.length === 1 && request.method === 'GET') {
		const job = getSplitJob(scopeId, jobId)
		if (!job) {
			respondJson(response, 404, {
				errors: ['Split job not found (it may have been lost by a server restart)'],
			})
			return
		}
		respondJson(response, 200, splitJobToSummary(job))
		return
	}

	if (segments.length === 2 && segments[1] === 'cancel' && request.method === 'POST') {
		const cancelled = await requestSplitJobCancel(scopeId, jobId)
		if (!cancelled) {
			const job = getSplitJob(scopeId, jobId)
			respondJson(response, job ? 409 : 404, {
				errors: [job ? 'Job is not running' : 'Split job not found'],
			})
			return
		}
		respondJson(response, 200, { ok: true })
		return
	}

	respondJson(response, 405, { errors: ['Method not allowed'] })
}

async function handlePlanning(
	request: IncomingMessage,
	response: ServerResponse,
	segments: string[],
	scopeId: string,
	session: { userId: string },
): Promise<void> {
	if (segments[0] === 'knowledge') {
		await handlePlanningKnowledge(request, response)
		return
	}

	if (segments[0] === 'split') {
		await handlePlanningSplit(request, response, segments.slice(1), scopeId, session)
		return
	}

	if (segments[0] !== 'assess') {
		respondJson(response, 404, { errors: ['Not found'] })
		return
	}

	if (segments.length === 1 && request.method === 'POST') {
		const body = await readJsonBody(request)
		const provider = resolveProvider(body.provider ?? 'openrouter')
		if (!provider) {
			respondJson(response, 400, {
				errors: ['provider must be "openrouter", "openai" or "custom"'],
			})
			return
		}
		const resolved = resolveLlmClient({
			provider,
			apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
			model: typeof body.model === 'string' ? body.model : undefined,
		})
		if (!resolved.ok) {
			respondJson(response, 400, { errors: [resolved.error] })
			return
		}
		const { apiKey, model } = resolved.client
		if (body.taskIds !== undefined) {
			if (
				!Array.isArray(body.taskIds) ||
				body.taskIds.some((id) => typeof id !== 'string' || !id)
			) {
				respondJson(response, 400, { errors: ['taskIds must be an array of task ids'] })
				return
			}
		}
		if (
			body.concurrency !== undefined &&
			(typeof body.concurrency !== 'number' ||
				!Number.isInteger(body.concurrency) ||
				body.concurrency < 1 ||
				body.concurrency > 8)
		) {
			respondJson(response, 400, {
				errors: ['concurrency must be an integer between 1 and 8'],
			})
			return
		}
		const mode = resolveAssessMode(body.mode ?? 'full')
		if (!mode) {
			respondJson(response, 400, {
				errors: ['mode must be "full", "effects" or "custom"'],
			})
			return
		}
		if (
			mode === 'custom' &&
			(typeof body.customQuery !== 'string' || !body.customQuery.trim())
		) {
			respondJson(response, 400, {
				errors: ['customQuery is required when mode is "custom"'],
			})
			return
		}
		try {
			const { job } = startAssessmentJob({
				scopeId,
				taskIds: body.taskIds as string[] | undefined,
				provider,
				model,
				apiKey,
				overwrite: body.overwrite === true,
				concurrency: typeof body.concurrency === 'number' ? body.concurrency : undefined,
				mode,
				customQuery: typeof body.customQuery === 'string' ? body.customQuery : undefined,
			})
			respondJson(response, 200, { jobId: job.id })
		} catch (error) {
			if (error instanceof AssessmentJobConflictError) {
				respondJson(response, 409, { errors: [error.message] })
				return
			}
			throw error
		}
		return
	}

	const jobId = segments[1]

	if (segments.length === 2 && request.method === 'GET') {
		const job = getAssessmentJob(scopeId, jobId)
		if (!job) {
			respondJson(response, 404, {
				errors: ['Assessment job not found (it may have been lost by a server restart)'],
			})
			return
		}
		respondJson(response, 200, jobToSummary(job))
		return
	}

	if (segments.length === 3 && segments[2] === 'cancel' && request.method === 'POST') {
		const cancelled = await requestJobCancel(scopeId, jobId)
		if (!cancelled) {
			const job = getAssessmentJob(scopeId, jobId)
			respondJson(response, job ? 409 : 404, {
				errors: [job ? 'Job is not running' : 'Assessment job not found'],
			})
			return
		}
		respondJson(response, 200, { ok: true })
		return
	}

	respondJson(response, 405, { errors: ['Method not allowed'] })
}

/**
 * Task translation surface. Like the planning routes it is available to any
 * authenticated session, resolves the model exactly like an assessment (request
 * override, then TRACKTRACK_ASSESS_MODEL, then the provider default) and never
 * writes to a task: the browser caches the result in its own local storage.
 */
async function handleTranslate(
	request: IncomingMessage,
	response: ServerResponse,
	segments: string[],
): Promise<void> {
	const token = extractAuthToken(request)
	if (!token) {
		respondJson(response, 401, { errors: ['Missing authorization token'] })
		return
	}
	const session = await findSessionByToken(token)
	if (!session) {
		respondJson(response, 401, { errors: ['Invalid or expired session'] })
		return
	}

	if (segments[0] === 'task' && request.method === 'POST') {
		const body = await readJsonBody(request)
		const language = resolveTranslateLanguage(body.language)
		if (!language) {
			respondJson(response, 400, { errors: ['language must be a non-empty short string'] })
			return
		}
		if (typeof body.scopeId !== 'string' || !body.scopeId) {
			respondJson(response, 400, { errors: ['scopeId is required'] })
			return
		}
		if (typeof body.taskId !== 'string' || !body.taskId) {
			respondJson(response, 400, { errors: ['taskId is required'] })
			return
		}
		const provider = resolveProvider(body.provider ?? 'openrouter')
		if (!provider) {
			respondJson(response, 400, {
				errors: ['provider must be "openrouter", "openai" or "custom"'],
			})
			return
		}
		const resolved = resolveLlmClient({
			provider,
			apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
			model: typeof body.model === 'string' ? body.model : undefined,
		})
		if (!resolved.ok) {
			respondJson(response, 400, { errors: [resolved.error] })
			return
		}
		const task = await findTaskById(body.scopeId, body.taskId)
		if (!task) {
			respondJson(response, 404, { errors: ['Task not found'] })
			return
		}
		const result = await translateSingleTask({
			task,
			language,
			provider,
			model: resolved.client.model,
			apiKey: resolved.client.apiKey,
		})
		if (!result.ok) {
			respondJson(response, 502, { errors: [result.error] })
			return
		}
		respondJson(response, 200, { translation: result.translation })
		return
	}

	if (segments[0] === 'project' && request.method === 'POST') {
		const body = await readJsonBody(request)
		const language = resolveTranslateLanguage(body.language)
		if (!language) {
			respondJson(response, 400, { errors: ['language must be a non-empty short string'] })
			return
		}
		if (typeof body.projectId !== 'string' || !body.projectId) {
			respondJson(response, 400, { errors: ['projectId is required'] })
			return
		}
		if (!SCOPE_ID_PATTERN.test(body.projectId)) {
			respondJson(response, 400, { errors: ['Invalid project id'] })
			return
		}
		const project = await findProjectById(body.projectId)
		if (!project) {
			respondJson(response, 404, { errors: ['Project not found'] })
			return
		}
		if (
			body.concurrency !== undefined &&
			(typeof body.concurrency !== 'number' ||
				!Number.isInteger(body.concurrency) ||
				body.concurrency < 1 ||
				body.concurrency > 8)
		) {
			respondJson(response, 400, {
				errors: ['concurrency must be an integer between 1 and 8'],
			})
			return
		}
		const provider = resolveProvider(body.provider ?? 'openrouter')
		if (!provider) {
			respondJson(response, 400, {
				errors: ['provider must be "openrouter", "openai" or "custom"'],
			})
			return
		}
		const resolved = resolveLlmClient({
			provider,
			apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
			model: typeof body.model === 'string' ? body.model : undefined,
		})
		if (!resolved.ok) {
			respondJson(response, 400, { errors: [resolved.error] })
			return
		}
		try {
			const { job } = startTranslateJob({
				projectId: body.projectId,
				language,
				provider,
				model: resolved.client.model,
				apiKey: resolved.client.apiKey,
				concurrency: typeof body.concurrency === 'number' ? body.concurrency : undefined,
			})
			respondJson(response, 200, { jobId: job.id })
		} catch (error) {
			if (error instanceof TranslateJobConflictError) {
				respondJson(response, 409, { errors: [error.message] })
				return
			}
			throw error
		}
		return
	}

	if (segments[0] === 'job' && segments.length >= 2 && request.method === 'GET') {
		const job = getTranslateJobById(segments[1])
		if (!job) {
			respondJson(response, 404, {
				errors: ['Translation job not found (it may have been lost by a server restart)'],
			})
			return
		}
		if (segments.length === 2) {
			respondJson(response, 200, translateJobToSummary(job))
			return
		}
		if (segments[2] === 'results') {
			const url = new URL(request.url ?? '/', 'http://localhost')
			const offset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10)
			const limit = Number.parseInt(url.searchParams.get('limit') ?? '50', 10)
			const page = getTranslateJobResults(
				job.id,
				Number.isFinite(offset) ? offset : 0,
				Number.isFinite(limit) ? limit : 50,
			)
			respondJson(response, 200, page)
			return
		}
		respondJson(response, 404, { errors: ['Not found'] })
		return
	}

	if (
		segments[0] === 'job' &&
		segments.length === 3 &&
		segments[2] === 'cancel' &&
		request.method === 'POST'
	) {
		const job = getTranslateJobById(segments[1])
		if (!job) {
			respondJson(response, 404, { errors: ['Translation job not found'] })
			return
		}
		if (!requestTranslateJobCancel(job.projectId, job.id)) {
			respondJson(response, 409, { errors: ['Job is not running'] })
			return
		}
		respondJson(response, 200, { ok: true })
		return
	}

	respondJson(response, 404, { errors: ['Not found'] })
}

async function handleViews(
	request: IncomingMessage,
	response: ServerResponse,
	segments: string[],
	scopeId: string,
	session: { userId: string },
): Promise<void> {
	if (segments.length === 0) {
		if (request.method === 'GET') {
			const { data: views, etag } = await getViewsWithEtag(scopeId)
			respondJsonWithEtag(request, response, 200, etag, { views })
			return
		}
		if (request.method === 'POST') {
			const body = await readJsonBody(request)
			const parsed = validateCreateView(body)
			const view = await svcCreateView(scopeId, parsed as CreateViewInput, session.userId)
			respondJson(response, 200, { view })
			return
		}
		respondJson(response, 405, { errors: ['Method not allowed'] })
		return
	}

	const viewId = segments[0]

	if (request.method === 'GET') {
		const view = await getViews(scopeId).then(
			(views) => views.find((v) => v.id === viewId) ?? null,
		)
		if (!view) {
			respondJson(response, 404, { errors: ['View not found'] })
			return
		}
		respondJson(response, 200, { view })
		return
	}

	if (request.method === 'PUT') {
		const body = await readJsonBody(request)
		const parsed = validateUpdateView(body)
		const updated = await svcUpdateView(scopeId, viewId, parsed as UpdateViewInput)
		if (!updated) {
			respondJson(response, 404, { errors: ['View not found'] })
			return
		}
		respondJson(response, 200, { view: updated })
		return
	}

	if (request.method === 'DELETE') {
		const deleted = await svcDeleteView(scopeId, viewId)
		if (!deleted) {
			respondJson(response, 404, { errors: ['View not found'] })
			return
		}
		respondJson(response, 200, { ok: true })
		return
	}

	respondJson(response, 405, { errors: ['Method not allowed'] })
}

async function handleBoards(
	request: IncomingMessage,
	response: ServerResponse,
	segments: string[],
	scopeId: string,
	session: { userId: string },
): Promise<void> {
	if (segments.length === 0) {
		if (request.method === 'GET') {
			const { data: boards, etag } = await getBoardsWithEtag(scopeId)
			respondJsonWithEtag(request, response, 200, etag, { boards })
			return
		}
		if (request.method === 'POST') {
			const body = await readJsonBody(request)
			const parsed = validateCreateBoard(body)
			try {
				const board = await svcCreateBoard(
					scopeId,
					parsed as CreateBoardInput,
					session.userId,
				)
				respondJson(response, 200, { board })
			} catch (error) {
				if (error instanceof DuplicateBoardError) {
					respondJson(response, 409, { errors: ['Board with this name already exists'] })
					return
				}
				throw error
			}
			return
		}
		respondJson(response, 405, { errors: ['Method not allowed'] })
		return
	}

	const boardId = segments[0]

	if (request.method === 'GET') {
		const board = await findBoardById(scopeId, boardId)
		if (!board) {
			respondJson(response, 404, { errors: ['Board not found'] })
			return
		}
		const taskCount = await countBoardTasks(scopeId, boardId)
		respondJson(response, 200, { board, taskCount })
		return
	}

	if (request.method === 'PUT') {
		const body = await readJsonBody(request)
		const parsed = validateUpdateBoard(body)
		try {
			const updated = await svcUpdateBoard(scopeId, boardId, parsed as UpdateBoardInput)
			if (!updated) {
				respondJson(response, 404, { errors: ['Board not found'] })
				return
			}
			respondJson(response, 200, { board: updated })
		} catch (error) {
			if (error instanceof DuplicateBoardError) {
				respondJson(response, 409, { errors: ['Board with this name already exists'] })
				return
			}
			throw error
		}
		return
	}

	if (request.method === 'DELETE') {
		const deleted = await svcSoftDeleteBoard(scopeId, boardId)
		if (!deleted) {
			respondJson(response, 404, { errors: ['Board not found'] })
			return
		}
		respondJson(response, 200, { ok: true })
		return
	}

	respondJson(response, 405, { errors: ['Method not allowed'] })
}

const AI_PROVIDERS = ['openrouter', 'openai', 'custom'] as const
type AiProvider = (typeof AI_PROVIDERS)[number]

const __routesDirname = dirname(fileURLToPath(import.meta.url))
const WORKSPACE_ROOT = resolve(__routesDirname, '../../..')
const ENV_FILE_PATH = resolveEnvFilePath(WORKSPACE_ROOT)

function aiKeyName(provider: AiProvider): string {
	return providerApiKeyEnvVar(provider)
}

function parseAiProvider(value: unknown): AiProvider | null {
	return value === 'openrouter' || value === 'openai' || value === 'custom' ? value : null
}

async function readEnvFileLines(): Promise<string[]> {
	try {
		const raw = await readFile(ENV_FILE_PATH, 'utf8')
		return raw.split(/\r?\n/)
	} catch {
		return []
	}
}

/**
 * The repo-root .env is shared with editors, the config editor, and tooling,
 * so writes can transiently fail on Windows when another process (AV scan,
 * sync client, open editor) holds the file. Retries briefly before surfacing
 * a typed error so the client gets an actionable message instead of a bare
 * 500.
 */
class EnvFileWriteError extends Error {
	readonly osCode: string
	readonly cause_: unknown

	constructor(osCode: string, cause: unknown) {
		super(`Could not write ${ENV_FILE_PATH} (${osCode})`)
		this.osCode = osCode
		this.cause_ = cause
	}
}

const ENV_WRITE_RETRY_DELAYS_MS = [50, 200, 500]

async function writeEnvFileLines(lines: string[]): Promise<void> {
	let content = lines.join('\n')
	if (!content.endsWith('\n')) content += '\n'
	let lastError: unknown
	for (let attempt = 0; ; attempt++) {
		try {
			await writeFile(ENV_FILE_PATH, content, 'utf8')
			return
		} catch (error) {
			lastError = error
		}
		if (attempt >= ENV_WRITE_RETRY_DELAYS_MS.length) break
		await new Promise((wake) => setTimeout(wake, ENV_WRITE_RETRY_DELAYS_MS[attempt]))
	}
	const code =
		lastError instanceof Error && 'code' in lastError
			? String((lastError as { code?: unknown }).code)
			: 'UNKNOWN'
	throw new EnvFileWriteError(code, lastError)
}

function maskAiKey(key: string): string {
	if (key.length <= 8) return `${key.slice(0, 2)}…`
	return `${key.slice(0, 3)}…${key.slice(-4)}`
}

function upsertEnvLine(lines: string[], keyName: string, value: string): string[] {
	const index = lines.findIndex((l) => l.startsWith(`${keyName}=`))
	if (index !== -1) {
		lines[index] = `${keyName}=${value}`
	} else {
		lines.push(`${keyName}=${value}`)
	}
	return lines
}

/**
 * Admin-only AI settings surface: API keys (OPENROUTER/OPENAI) and the
 * default assessment model (TRACKTRACK_ASSESS_MODEL) are persisted to the
 * repo-root .env (the same store the config-editor writes to) and mirrored
 * into process.env so started jobs pick them up immediately.
 */
const TOKEN_CREATES_PER_HOUR = 30
const tokenCreations = new Map<string, number[]>()

/** True when `userId` may create another token now; records the attempt. */
function allowTokenCreation(userId: string, now: number = Date.now()): boolean {
	const recent = (tokenCreations.get(userId) ?? []).filter((at) => now - at < 3_600_000)
	if (recent.length >= TOKEN_CREATES_PER_HOUR) {
		tokenCreations.set(userId, recent)
		return false
	}
	recent.push(now)
	tokenCreations.set(userId, recent)
	return true
}

/**
 * Agent API tokens, admin only. `POST { agent, label, projectId?, expiresDays? }`
 * creates (or reuses) the agent account and returns a token once; `GET
 * [?agent=]` lists them without secrets; `DELETE /:id` revokes. A project-limited
 * admin token can only handle tokens of its own project.
 */
async function handleTokens(
	request: IncomingMessage,
	response: ServerResponse,
	segments: string[],
): Promise<void> {
	const token = extractAuthToken(request)
	const session = token ? await findSessionByToken(token) : null
	if (!session) {
		respondJson(response, 401, { errors: ['Invalid or missing token'] })
		return
	}
	const caller = await findUserById(session.userId)
	if (!caller || caller.role !== 'admin') {
		respondJson(response, 403, { errors: ['Only an admin can manage agent tokens'] })
		return
	}
	const limitedTo = session.projectId ?? null
	const users = await getUsers()
	const view = (t: Awaited<ReturnType<typeof getApiTokens>>[number]) => ({
		id: t.id,
		prefix: t.prefix,
		agent: users.find((u) => u.id === t.userId)?.agent ?? null,
		label: t.label,
		projectId: t.projectId ?? null,
		createdAt: t.createdAt,
		expiresAt: t.expiresAt,
		lastUsedAt: t.lastUsedAt,
		revokedAt: t.revokedAt,
	})

	if (segments.length === 0 && request.method === 'GET') {
		const agent = new URL(request.url ?? '/', 'http://localhost').searchParams.get('agent')
		const wanted = agent?.trim().toLowerCase()
		const tokens = (await getApiTokens())
			.map(view)
			.filter((t) => t.agent && (!wanted || t.agent === wanted))
			.filter((t) => !limitedTo || t.projectId === limitedTo)
		respondJson(response, 200, { tokens })
		return
	}

	if (segments.length === 0 && request.method === 'POST') {
		const input = validateCreateAgentToken(await readJsonBody(request))
		if (limitedTo && input.projectId && input.projectId !== limitedTo) {
			respondJson(response, 403, {
				errors: [`This token is limited to project "${limitedTo}"`],
			})
			return
		}
		if (!allowTokenCreation(caller.id)) {
			respondJson(response, 429, {
				errors: [`At most ${TOKEN_CREATES_PER_HOUR} tokens per hour; try again later`],
			})
			return
		}
		try {
			const made = await provisionAgentToken({
				agent: input.agent,
				label: input.label,
				projectId: limitedTo ?? input.projectId ?? null,
				expiresInDays: input.expiresDays,
				createdBy: caller.id,
			})
			// Naming must never fail the token: the profile is drawn best effort.
			await ensureProfile(input.agent, caller.name).catch(() => null)
			console.log(
				`[tracktrack] audit: agent token ${made.token.id} created for ${input.agent} by ${caller.name} (project ${made.token.projectId ?? 'all'})`,
			)
			respondJson(response, 201, {
				id: made.token.id,
				token: made.secret,
				prefix: made.token.prefix,
				agent: input.agent,
				userName: made.user.name,
				projectId: made.token.projectId ?? null,
				expiresAt: made.token.expiresAt,
				presence: await getPresence(input.agent),
			})
		} catch (error) {
			if (error instanceof AgentTokenError) {
				respondJson(response, error.status, { errors: [error.message] })
				return
			}
			throw error
		}
		return
	}

	if (segments.length === 1 && request.method === 'DELETE') {
		const id = segments[0]
		const target = (await getApiTokens()).find((t) => t.id === id)
		if (!target || (limitedTo && target.projectId !== limitedTo)) {
			respondJson(response, 404, { errors: ['Token not found'] })
			return
		}
		await revokeApiToken(id)
		console.log(`[tracktrack] audit: agent token ${id} revoked by ${caller.name}`)
		respondJson(response, 200, { ok: true })
		return
	}

	respondJson(response, 405, { errors: ['Method not allowed'] })
}

/**
 * What an agent says it is doing. Only an agent account reports it, for itself:
 * `POST { scopeId, taskId, activity, progress? }`, `DELETE` to clear it.
 */
async function handleStatus(request: IncomingMessage, response: ServerResponse): Promise<void> {
	const token = extractAuthToken(request)
	const session = token ? await findSessionByToken(token) : null
	if (!session) {
		respondJson(response, 401, { errors: ['Invalid or missing token'] })
		return
	}
	const user = await findUserById(session.userId)
	if (!user?.agent) {
		respondJson(response, 403, { errors: ['Only an agent account can report a status'] })
		return
	}
	if (request.method === 'DELETE') {
		await clearStatus(user.agent)
		respondJson(response, 200, { presence: await getPresence(user.agent) })
		return
	}
	if (request.method !== 'POST') {
		respondJson(response, 405, { errors: ['Method not allowed'] })
		return
	}
	const parsed = validateSetStatus(await readJsonBody(request))
	if (!(await findTaskById(parsed.scopeId, parsed.taskId))) {
		respondJson(response, 404, { errors: ['Task not found'] })
		return
	}
	await setStatus(user.agent, parsed)
	respondJson(response, 200, { presence: await getPresence(user.agent) })
}

/**
 * Re-draw or pick an agent's name from the naming service:
 * `POST { handle, reroll?: true, slug? }`. An agent for itself, an admin for anyone.
 */
async function handleProfiles(request: IncomingMessage, response: ServerResponse): Promise<void> {
	const token = extractAuthToken(request)
	const session = token ? await findSessionByToken(token) : null
	if (!session) {
		respondJson(response, 401, { errors: ['Invalid or missing token'] })
		return
	}
	if (request.method !== 'POST') {
		respondJson(response, 405, { errors: ['Method not allowed'] })
		return
	}
	const body = (await readJsonBody(request)) as {
		handle?: unknown
		reroll?: unknown
		slug?: unknown
	}
	const parsedHandle = AgentHandleSchema.safeParse(body.handle)
	if (!parsedHandle.success) {
		respondJson(response, 400, { errors: ['handle must be an agent handle'] })
		return
	}
	const handle = parsedHandle.data
	const user = await findUserById(session.userId)
	if (!user || (user.role !== 'admin' && user.agent !== handle)) {
		respondJson(response, 403, { errors: ['You can only change your own agent handle'] })
		return
	}
	const slug = typeof body.slug === 'string' && body.slug.trim() ? body.slug.trim() : undefined
	const profile = await ensureProfile(handle, user.name, {
		force: body.reroll === true || Boolean(slug),
		slug,
	})
	if (!profile?.displayName) {
		respondJson(response, 502, {
			errors: ['The naming service is not configured or did not answer'],
		})
		return
	}
	respondJson(response, 200, { presence: await getPresence(handle) })
}

/**
 * Presence of agents. Anyone signed in may read it; a machine reports it for
 * its own agent handle (the account's handle), or an admin for any handle.
 */
async function handlePresence(request: IncomingMessage, response: ServerResponse): Promise<void> {
	const token = extractAuthToken(request)
	const session = token ? await findSessionByToken(token) : null
	if (!session) {
		respondJson(response, 401, { errors: ['Invalid or missing token'] })
		return
	}
	if (request.method === 'GET') {
		const handle = new URL(request.url ?? '/', 'http://localhost').searchParams.get('handle')
		if (handle) {
			respondJson(response, 200, { presence: await getPresence(handle.trim().toLowerCase()) })
			return
		}
		respondJson(response, 200, { presence: await listPresence() })
		return
	}
	if (request.method === 'POST') {
		const parsed = validateSetPresence(await readJsonBody(request))
		const user = await findUserById(session.userId)
		if (!user || (user.role !== 'admin' && user.agent !== parsed.handle)) {
			respondJson(response, 403, {
				errors: ['You can only report presence for your own agent handle'],
			})
			return
		}
		await setPresence(parsed.handle, parsed.state, user.name)
		await setProfile(
			parsed.handle,
			{ displayName: parsed.displayName, avatarUrl: parsed.avatarUrl },
			user.name,
		)
		await ensureProfile(parsed.handle, user.name)
		respondJson(response, 200, { presence: await getPresence(parsed.handle) })
		return
	}
	respondJson(response, 405, { errors: ['Method not allowed'] })
}

/**
 * Admin-only view of the outbound webhook: whether it is configured, recent
 * deliveries (newest first), and a test send. The secret and URL are never returned.
 */
async function handleWebhooks(
	request: IncomingMessage,
	response: ServerResponse,
	segments: string[],
): Promise<void> {
	const token = extractAuthToken(request)
	const session = token ? await findSessionByToken(token) : null
	if (!session) {
		respondJson(response, 401, { errors: ['Invalid or missing token'] })
		return
	}
	const currentUser = await findUserById(session.userId)
	if (currentUser?.role !== 'admin') {
		respondJson(response, 403, { errors: ['Admin access required'] })
		return
	}
	const config = readWebhookConfig()
	if (segments.length === 0 && request.method === 'GET') {
		const url = new URL(request.url ?? '/', 'http://localhost')
		const limit = Math.min(
			Math.max(Number.parseInt(url.searchParams.get('limit') ?? '50', 10) || 50, 1),
			200,
		)
		respondJson(response, 200, {
			configured: config !== null,
			deliveries: await listDeliveries(limit),
		})
		return
	}
	if (segments[0] === 'test' && request.method === 'POST') {
		if (!config) {
			respondJson(response, 409, { errors: ['Webhook is not configured'] })
			return
		}
		const body = await readJsonBody(request)
		const handle = typeof body.handle === 'string' ? body.handle.trim().toLowerCase() : ''
		if (!AGENT_HANDLE_PATTERN.test(handle)) {
			respondJson(response, 400, { errors: ['handle must be a valid agent handle'] })
			return
		}
		const delivery = await deliverWake(
			{
				event: 'wake',
				handle,
				scopeId: 'test',
				taskId: 'test',
				reason: 'manual',
				live: false,
			},
			config,
		)
		respondJson(response, 200, { delivery })
		return
	}
	respondJson(response, 404, { errors: ['Not found'] })
}

async function handleAiSettings(
	request: IncomingMessage,
	response: ServerResponse,
	segments: string[],
): Promise<void> {
	const token = extractAuthToken(request)
	if (!token) {
		respondJson(response, 401, { errors: ['Missing authorization token'] })
		return
	}
	const session = await findSessionByToken(token)
	if (!session) {
		respondJson(response, 401, { errors: ['Invalid or expired session'] })
		return
	}
	const currentUser = await findUserById(session.userId)
	if (currentUser?.role !== 'admin') {
		respondJson(response, 403, { errors: ['Admin access required'] })
		return
	}

	const resource = segments[0]

	if (resource === 'keys') {
		if (request.method === 'GET') {
			const lines = await readEnvFileLines()
			respondJson(response, 200, {
				keys: AI_PROVIDERS.map((provider) => {
					const keyName = aiKeyName(provider)
					const line = lines.find((l) => l.startsWith(`${keyName}=`))
					const value = line?.slice(keyName.length + 1).trim() ?? ''
					const effective = value || process.env[keyName] || ''
					return {
						id: provider,
						hasKey: effective.length > 0,
						masked: effective ? maskAiKey(effective) : '',
					}
				}),
			})
			return
		}

		if (request.method === 'PUT' || request.method === 'DELETE') {
			const body = await readJsonBody(request)
			const provider = parseAiProvider(body.provider)
			if (!provider) {
				respondJson(response, 400, {
					errors: ['provider must be "openrouter", "openai" or "custom"'],
				})
				return
			}
			const keyName = aiKeyName(provider)
			const lines = await readEnvFileLines()

			if (request.method === 'DELETE') {
				const keyIndex = lines.findIndex((l) => l.startsWith(`${keyName}=`))
				if (keyIndex !== -1) {
					lines.splice(keyIndex, 1)
					await writeEnvFileLines(lines)
				}
				delete process.env[keyName]
				respondJson(response, 200, { ok: true })
				return
			}

			const key = typeof body.key === 'string' ? body.key.trim() : ''
			if (!key) {
				respondJson(response, 400, { errors: ['Missing API key'] })
				return
			}
			await writeEnvFileLines(upsertEnvLine(lines, keyName, key))
			process.env[keyName] = key
			respondJson(response, 200, { ok: true })
			return
		}

		respondJson(response, 405, { errors: ['Method not allowed'] })
		return
	}

	if (resource === 'settings') {
		if (request.method === 'GET') {
			respondJson(response, 200, {
				assessModel: process.env.TRACKTRACK_ASSESS_MODEL?.trim() ?? '',
				customBaseUrl: process.env[CUSTOM_BASE_URL_ENV]?.trim() ?? '',
				customModel: process.env[CUSTOM_MODEL_ENV]?.trim() ?? '',
			})
			return
		}
		if (request.method === 'PUT') {
			const body = await readJsonBody(request)
			const lines = await readEnvFileLines()
			const setEnv = (name: string, value: string) => {
				if (value) {
					upsertEnvLine(lines, name, value)
					process.env[name] = value
					return
				}
				const index = lines.findIndex((line) => line.startsWith(`${name}=`))
				if (index !== -1) lines.splice(index, 1)
				delete process.env[name]
			}
			if (typeof body.assessModel === 'string') {
				setEnv('TRACKTRACK_ASSESS_MODEL', body.assessModel.trim())
			}
			if (typeof body.customBaseUrl === 'string') {
				setEnv(CUSTOM_BASE_URL_ENV, body.customBaseUrl.trim())
			}
			if (typeof body.customModel === 'string') {
				setEnv(CUSTOM_MODEL_ENV, body.customModel.trim())
			}
			await writeEnvFileLines(lines)
			respondJson(response, 200, { ok: true })
			return
		}
		respondJson(response, 405, { errors: ['Method not allowed'] })
		return
	}

	respondJson(response, 404, { errors: ['Not found'] })
}

/**
 * Reads the session token from `Authorization: Bearer ...` or, as a fallback,
 * from the `X-TrackTrack-Token` header. Some reverse proxies (e.g. NetBird's
 * reverse proxy with header authentication) consume and strip the
 * Authorization header before forwarding, so the mirrored header keeps
 * sessions working through those hops.
 */
function extractAuthToken(request: IncomingMessage): string | null {
	const auth = request.headers.authorization
	if (auth?.startsWith('Bearer ')) {
		const token = auth.slice(7).trim()
		if (token) return token
	}
	const mirror = request.headers['x-tracktrack-token']
	const value = Array.isArray(mirror) ? mirror[0] : mirror
	return value?.trim() || null
}

function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
	return new Promise((resolveBody, reject) => {
		const contentLength = Number.parseInt(request.headers['content-length'] ?? '0', 10)
		if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
			request.destroy()
			reject(new BodyTooLargeError())
			return
		}
		const chunks: Buffer[] = []
		let received = 0
		let settled = false
		const failWith = (error: Error) => {
			if (settled) return
			settled = true
			request.destroy()
			reject(error)
		}
		request.on('data', (chunk: Buffer) => {
			received += chunk.length
			if (received > MAX_BODY_BYTES) {
				failWith(new BodyTooLargeError())
				return
			}
			chunks.push(chunk)
		})
		request.on('end', () => {
			if (settled) return
			settled = true
			const body = Buffer.concat(chunks).toString('utf8')
			if (!body) {
				resolveBody({})
				return
			}
			try {
				resolveBody(JSON.parse(body) as Record<string, unknown>)
			} catch {
				reject(new InvalidJsonBodyError())
			}
		})
		request.on('error', (error) => {
			failWith(error instanceof Error ? error : new Error(String(error)))
		})
	})
}

function respondJson(response: ServerResponse, statusCode: number, payload: unknown): void {
	response.statusCode = statusCode
	response.setHeader('Content-Type', 'application/json')
	response.end(JSON.stringify(payload))
}

function etagMatches(headerValue: string, etag: string): boolean {
	// The combined etags used by list endpoints contain commas, so a verbatim
	// match must be attempted before the comma-split below.
	if (headerValue === '*' || headerValue === etag) return true
	const normalize = (value: string) => value.replace(/^W\//, '').replace(/"/g, '')
	return headerValue
		.split(',')
		.map((candidate) => candidate.trim())
		.some(
			(candidate) =>
				candidate === '*' || candidate === etag || normalize(candidate) === normalize(etag),
		)
}

function respondJsonWithEtag(
	request: IncomingMessage,
	response: ServerResponse,
	statusCode: number,
	etag: string | null,
	payload: unknown,
): void {
	if (etag) {
		response.setHeader('ETag', etag)
		const header = request.headers['if-none-match']
		const ifNoneMatch = Array.isArray(header) ? header.join(',') : header
		if (ifNoneMatch && etagMatches(ifNoneMatch, etag)) {
			response.statusCode = 304
			response.end()
			return
		}
	}
	respondJson(response, statusCode, payload)
}

const MCP_SESSION_HEADER = 'mcp-session-id'
const DEFAULT_MCP_SESSION_HOURS = 24
const DEFAULT_MCP_SESSION_MAX = 1000

type McpConnection = { token: string | null; lastSeen: number }
const mcpConnections = new Map<string, McpConnection>()

function readPositiveIntEnv(name: string, fallback: number): number {
	const value = Number.parseInt(process.env[name] ?? '', 10)
	return Number.isFinite(value) && value > 0 ? value : fallback
}

function pruneMcpConnections(now: number): void {
	const ttlMs =
		readPositiveIntEnv('TRACKTRACK_MCP_SESSION_HOURS', DEFAULT_MCP_SESSION_HOURS) * 3_600_000
	const max = readPositiveIntEnv('TRACKTRACK_MCP_SESSION_MAX', DEFAULT_MCP_SESSION_MAX)
	for (const [id, connection] of mcpConnections) {
		if (now - connection.lastSeen > ttlMs) mcpConnections.delete(id)
	}
	// Map keeps insertion order, so the oldest connections go first.
	while (mcpConnections.size > max) {
		const oldest = mcpConnections.keys().next().value
		if (oldest === undefined) break
		mcpConnections.delete(oldest)
	}
}

async function resolveMcpAuth(token: string | null): Promise<AuthState | null> {
	if (!token) return null
	const session = await findSessionByToken(token)
	if (!session) return null
	const user = await findUserById(session.userId)
	if (!user) return null
	return { token: session.token, userId: user.id, userName: user.name, role: user.role }
}

function readMcpSessionId(request: IncomingMessage): string | null {
	const raw = request.headers[MCP_SESSION_HEADER]
	const value = (Array.isArray(raw) ? raw[0] : raw)?.trim()
	return value || null
}

/**
 * MCP over HTTP is stateless per request. A client that configures a token
 * header is authenticated on every call. For clients that use the `login` tool,
 * the server remembers the login per MCP connection: it issues an
 * `Mcp-Session-Id` on initialize (or on login if the client has none yet),
 * binds a successful login to that id, and authenticates later calls that echo
 * the id. A configured token header always wins over a bound login.
 */
export async function handleMcp(request: IncomingMessage, response: ServerResponse): Promise<void> {
	if (request.method !== 'POST') {
		respondJson(response, 405, { errors: ['Method not allowed'] })
		return
	}

	const now = Date.now()
	const headerToken = extractAuthToken(request)
	let connectionId = readMcpSessionId(request)
	const connection = connectionId ? mcpConnections.get(connectionId) : undefined
	if (connection) connection.lastSeen = now

	const auth = await resolveMcpAuth(headerToken ?? connection?.token ?? null)
	if (!auth && connectionId && connection?.token) {
		// The bound login expired or was revoked: forget it.
		connection.token = null
	}

	let message: Record<string, unknown>
	try {
		message = await readJsonBody(request)
	} catch (error) {
		if (error instanceof BodyTooLargeError) {
			respondJson(response, 413, { errors: ['Request body too large'] })
		} else {
			respondJson(response, 400, { errors: ['Invalid JSON'] })
		}
		return
	}

	const result = await handleJsonRpc(message, auth)

	if (message.method === 'initialize' && !connectionId) {
		connectionId = randomUUID()
		mcpConnections.set(connectionId, { token: null, lastSeen: now })
		response.setHeader('Mcp-Session-Id', connectionId)
		pruneMcpConnections(now)
	}
	const loginToken = loginTokenFromResult(message, result)
	if (loginToken) {
		if (!connectionId || !mcpConnections.has(connectionId)) {
			connectionId = randomUUID()
			response.setHeader('Mcp-Session-Id', connectionId)
		}
		mcpConnections.set(connectionId, { token: loginToken, lastSeen: now })
		pruneMcpConnections(now)
	}

	respondJson(response, 200, result)
}
