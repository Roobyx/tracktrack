import { describe, expect, it } from 'vitest'
import {
	CLIENT_PLACEHOLDER_PATTERN,
	PLACEHOLDER_REJECTION_MESSAGE,
	validateCreateTask,
	validateUpdateTask,
} from './validation.ts'

const PLACEHOLDERS = [
	'<<ccr:52cc6b752030,string,4.9KB>>',
	'<<ccr:d4be2ca7e81e,html,5.5KB>>',
	'prefix text <<ccr:0123456789ab,json,12KB>> suffix',
]

describe('client placeholder guard', () => {
	it.each(PLACEHOLDERS)('rejects %s in a description', (placeholder) => {
		expect(() => validateUpdateTask({ description: placeholder })).toThrow(
			PLACEHOLDER_REJECTION_MESSAGE,
		)
		expect(() => validateCreateTask({ title: 't', description: placeholder })).toThrow(
			PLACEHOLDER_REJECTION_MESSAGE,
		)
	})

	it('rejects a placeholder in a title', () => {
		expect(() => validateCreateTask({ title: PLACEHOLDERS[0] })).toThrow(
			PLACEHOLDER_REJECTION_MESSAGE,
		)
		expect(() => validateUpdateTask({ title: PLACEHOLDERS[0] })).toThrow(
			PLACEHOLDER_REJECTION_MESSAGE,
		)
	})

	it('still validates an empty title as before', () => {
		expect(() => validateCreateTask({ title: '' })).toThrow()
	})

	it('accepts ordinary text, including angle brackets and code', () => {
		const ordinary = [
			'Use `Array<Map<string, number>>` here',
			'a << b and c >> d',
			'### [2026-12-04] void -> packpack (turn 1)\nAsk: do it',
			'<<EOF heredoc>>',
			'<<note:abc>> too short to be a hash',
			'',
		]
		for (const text of ordinary) {
			expect(CLIENT_PLACEHOLDER_PATTERN.test(text)).toBe(false)
			expect(validateUpdateTask({ description: text }).description).toBe(text)
		}
	})
})
