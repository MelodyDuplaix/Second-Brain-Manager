import { describe, it, expect } from 'vitest';
import { plainLinks } from '../../src/utils/text';

describe('plainLinks', () => {
	it('keeps the visible text of wikilinks and markdown links', () => {
		expect(plainLinks('Send the abstract to [[Sam Rivera]]')).toBe('Send the abstract to Sam Rivera');
		expect(plainLinks('Call [[People/Priya Shah|Priya]] about [the brief](https://example.com)')).toBe('Call Priya about the brief');
	});

	it('leaves plain text and tags untouched', () => {
		expect(plainLinks('Pay the bill #tm/q1 📅 2026-12-10')).toBe('Pay the bill #tm/q1 📅 2026-12-10');
	});
});
