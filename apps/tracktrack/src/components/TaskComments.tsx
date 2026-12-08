import type { PresenceView } from '@m2/track-service/src/presence'
import type { Comment, Task } from '@m2/track-service/src/types'
import { html } from 'htm/preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { api } from '../api/client'
import { reportError } from '../state'
import { formatRelativeTime } from '../utils'
import { AgentAvatar } from './AgentAvatar'

/** How often an open thread checks for new comments. */
const POLL_MS = 5000
/** How often agent names, pictures and what they are doing are refreshed. */
const PROFILE_POLL_MS = 10000

export function TaskComments({ task }: { task: Partial<Task> }) {
	const scopeId = task.scopeId as string
	const taskId = task.id as string
	const [paused, setPaused] = useState(Boolean(task.paused))
	const [comments, setComments] = useState<Comment[]>([])
	const [draft, setDraft] = useState('')
	const [busy, setBusy] = useState(false)
	const [profiles, setProfiles] = useState<Record<string, PresenceView>>({})
	const lastId = useRef<string | null>(null)

	async function load(reset: boolean) {
		let after = reset ? null : lastId.current
		const fetched: Comment[] = []
		for (;;) {
			const page = await api.getComments(scopeId, taskId, after)
			fetched.push(...page.comments)
			if (!page.nextCursor) break
			after = page.nextCursor
		}
		if (fetched.length === 0 && !reset) return
		lastId.current = fetched.length > 0 ? fetched[fetched.length - 1].id : lastId.current
		setComments((current) => (reset ? fetched : [...current, ...fetched]))
	}

	useEffect(() => {
		let stopped = false
		const refresh = () =>
			api
				.getPresence()
				.then((rows) => {
					if (!stopped)
						setProfiles(Object.fromEntries(rows.map((row) => [row.handle, row])))
				})
				.catch(() => {})
		refresh()
		const timer = setInterval(refresh, PROFILE_POLL_MS)
		return () => {
			stopped = true
			clearInterval(timer)
		}
	}, [])

	useEffect(() => {
		lastId.current = null
		setComments([])
		let stopped = false
		load(true).catch(() => {})
		const timer = setInterval(() => {
			if (!stopped) load(false).catch(() => {})
		}, POLL_MS)
		return () => {
			stopped = true
			clearInterval(timer)
		}
	}, [scopeId, taskId])

	useEffect(() => {
		setPaused(Boolean(task.paused))
	}, [task.id, task.paused])

	async function togglePause() {
		try {
			const updated = await api.setTaskPaused(scopeId, taskId, !paused)
			setPaused(Boolean(updated.paused))
		} catch (err) {
			reportError('Pause failed', err)
		}
	}

	async function send() {
		const body = draft.trim()
		if (!body || busy) return
		setBusy(true)
		try {
			await api.addComment(scopeId, taskId, body)
			setDraft('')
			await load(false)
		} catch (err) {
			reportError('Comment failed', err)
		} finally {
			setBusy(false)
		}
	}

	const working = Object.values(profiles).filter((agent) => agent.status?.taskId === taskId)

	return html`
		<div class="detail-section comments">
			<div class="detail-section-head">
				<h5>Conversation${comments.length > 0 ? ` (${comments.length})` : ''}</h5>
				${task.waitingOn && html`<span class="comment-kind">waiting on ${task.waitingOn}${task.live ? ' (live)' : ''}</span>`}
				${task.repo && html`<span class="comment-kind">repo ${task.repo}</span>`}
				${task.harness && html`<span class="comment-kind">harness ${task.harness}</span>`}
				${paused && html`<span class="comment-kind">paused${task.pausedBy ? ` by ${task.pausedBy}` : ''}</span>`}
				<button class="btn btn-sm" onClick=${togglePause}>${paused ? 'Resume' : 'Pause'}</button>
			</div>
			${working.map(
				(agent) => html`
					<div class="agent-now" key=${agent.handle}>
						<${AgentAvatar} name=${agent.displayName ?? agent.handle} url=${agent.avatarUrl} size=${20} />
						<strong>${agent.displayName ?? agent.handle}</strong>
						<span>${agent.status?.activity}</span>
						${agent.status?.progress != null && html`<span class="muted">${agent.status.progress}%</span>`}
					</div>`,
			)}
			${
				comments.length === 0
					? html`<p class="muted">No comments yet</p>`
					: comments.map(
							(c) => html`
							<div class=${`comment comment-${c.authorKind}`} key=${c.id}>
								<div class="comment-head">
									${c.authorHandle && html`<${AgentAvatar} name=${c.author} url=${profiles[c.authorHandle]?.avatarUrl} />`}
									<strong>${c.author}</strong>
									<span class="comment-kind">${c.authorKind}</span>
									<span class="muted">${formatRelativeTime(c.createdAt)}</span>
								</div>
								<div class="comment-body">${c.body}</div>
							</div>`,
						)
			}
			<div class="comment-form">
				<textarea
					class="input"
					rows="3"
					placeholder="Write a comment"
					value=${draft}
					onInput=${(e: Event) => setDraft((e.target as HTMLTextAreaElement).value)}
				></textarea>
				<button class="btn" disabled=${busy || !draft.trim()} onClick=${send}>Send</button>
			</div>
		</div>
	`
}
