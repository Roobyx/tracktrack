import { html } from 'htm/preact'
import { useState } from 'preact/hooks'

/** Picture of an agent, or its initial when it has none or the image does not load. */
export function AgentAvatar({
	name,
	url,
	size = 24,
}: {
	name: string
	url?: string | null
	size?: number
}) {
	const [failed, setFailed] = useState(false)
	const style = { width: `${size}px`, height: `${size}px`, fontSize: `${Math.round(size / 2)}px` }
	if (url && !failed) {
		return html`<img
			class="agent-avatar"
			style=${style}
			src=${url}
			alt=${name}
			loading="lazy"
			referrerpolicy="no-referrer"
			onError=${() => setFailed(true)}
		/>`
	}
	return html`<span class="agent-avatar agent-avatar-fallback" style=${style} aria-hidden="true">${(
		name.trim()[0] ?? '?'
	).toUpperCase()}</span>`
}
