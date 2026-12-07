import type { Comment } from '@m2/track-service/src/types'
import { html } from 'htm/preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { api } from '../api/client'
import { reportError } from '../state'
import { formatRelativeTime } from '../utils'

/** How often an open thread checks for new comments. */
const POLL_MS = 5000

export function TaskComments({ scopeId, taskId }: { scopeId: string; taskId: string }) {
	const [comments, setComments] = useState<Comment[]>([])
	const [draft, setDraft] = useState('')
	const [busy, setBusy] = useState(false)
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

	return html`
		<div class="detail-section comments">
			<h5>Conversation${comments.length > 0 ? ` (${comments.length})` : ''}</h5>
			${
				comments.length === 0
					? html`<p class="muted">No comments yet</p>`
					: comments.map(
							(c) => html`
							<div class=${`comment comment-${c.authorKind}`} key=${c.id}>
								<div class="comment-head">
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
