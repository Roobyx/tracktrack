import { randomBytes } from 'node:crypto'
import { createApiToken, createUser, findUserByAgent, findUserByName, updateUser } from './auth.ts'
import { findProjectById } from './projects.ts'
import type { ApiToken, User } from './types.ts'

/** Raised with the HTTP status a caller should answer with. */
export class AgentTokenError extends Error {
	status: 400 | 404 | 409

	constructor(status: 400 | 404 | 409, message: string) {
		super(message)
		this.name = 'AgentTokenError'
		this.status = status
	}
}

export type ProvisionAgentTokenInput = {
	/** Agent handle, already validated against AgentHandleSchema. */
	agent: string
	label: string
	/** Account name for a new agent user; defaults to the handle. */
	userName?: string
	projectId?: string | null
	/** 0 = never expires; unset = the server default. */
	expiresInDays?: number
	createdBy: string
	/** CLI only: give an existing account without a handle this one instead of refusing. */
	attachToExisting?: boolean
}

const AGENT_PIN_BYTES = 12

/**
 * The one way an agent account and its API token are made, shared by the
 * `create:token` CLI and `POST /tokens`. Reuses the account that already holds
 * the handle, creates a non-admin one otherwise, and never takes over a human's
 * account. `secret` is returned once and only its hash is stored.
 */
export async function provisionAgentToken(
	input: ProvisionAgentTokenInput,
): Promise<{ token: ApiToken; secret: string; user: User; createdUser: boolean }> {
	if (input.projectId && !(await findProjectById(input.projectId))) {
		throw new AgentTokenError(404, `Project "${input.projectId}" not found`)
	}
	let createdUser = false
	let user = await findUserByAgent(input.agent)
	if (!user) {
		const name = input.userName?.trim() || input.agent
		const existing = await findUserByName(name)
		if (existing) {
			if (existing.agent) {
				throw new AgentTokenError(409, `User "${name}" already has another agent handle`)
			}
			if (!input.attachToExisting) {
				throw new AgentTokenError(
					409,
					`"${name}" belongs to a user that is not an agent; choose another handle`,
				)
			}
			user = (await updateUser(existing.id, { agent: input.agent })) ?? existing
		} else {
			// The agent authenticates with its token, so the PIN is random and never shown.
			user = await createUser({
				name,
				pin: randomBytes(AGENT_PIN_BYTES).toString('hex'),
				role: 'user',
				agent: input.agent,
				createdBy: input.createdBy,
			})
			createdUser = true
		}
	}
	const { token, secret } = await createApiToken({
		userId: user.id,
		label: input.label,
		createdBy: input.createdBy,
		expiresInDays: input.expiresInDays,
		projectId: input.projectId ?? undefined,
	})
	return { token, secret, user, createdUser }
}
