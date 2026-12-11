import { describe, it, expect } from 'vitest';
import { plainLinks, splitTitleTags } from '../../src/utils/text';

describe('plainLinks', () => {
	it('keeps the visible text of wikilinks and markdown links', () => {
		expect(plainLinks('Send the abstract to [[Sam Rivera]]')).toBe('Send the abstract to Sam Rivera');
		expect(plainLinks('Call [[People/Priya Shah|Priya]] about [the brief](https://example.com)')).toBe('Call Priya about the brief');
	});

	it('leaves plain text and tags untouched', () => {
		expect(plainLinks('Pay the bill #tm/q1 📅 2026-12-10')).toBe('Pay the bill #tm/q1 📅 2026-12-10');
	});
});

describe('cleanAiMarkdown', () => {
	it('flattens a link wrapped around another link and unquotes links', async () => {
		const { cleanAiMarkdown } = await import('../../src/utils/text');
		expect(cleanAiMarkdown('Send [[Send the talk abstract to [[Sam Rivera]]]] today')).toBe('Send Send the talk abstract to [[Sam Rivera]] today');
		expect(cleanAiMarkdown('See `[[Claire]]` and [[Home]]')).toBe('See [[Claire]] and [[Home]]');
		expect(cleanAiMarkdown('(see [[Review with Priya|Review with [[Priya Shah]]]])')).toBe('(see Review with [[Priya Shah]])');
		expect(cleanAiMarkdown('Your priority, [ ] Pay the bill, and [x] Done.\n- [ ] Real task\n> - [ ] Quoted task\n1. [ ] Numbered')).toBe('Your priority, Pay the bill, and Done.\n- [ ] Real task\n> - [ ] Quoted task\n1. [ ] Numbered');
	});
});

describe('splitTitleTags', () => {
	it('sépare les tags du texte', () => {
		expect(splitTitleTags('Passer la serpillère partout #context/home #ménage')).toEqual({ text: 'Passer la serpillère partout', tags: ['context/home', 'ménage'] });
		expect(splitTitleTags('Chercher un dentiste #santé')).toEqual({ text: 'Chercher un dentiste', tags: ['santé'] });
	});

	it('laisse un numéro et un tag collé à un mot', () => {
		expect(splitTitleTags('Relire le ticket #12')).toEqual({ text: 'Relire le ticket #12', tags: [] });
		expect(splitTitleTags('Écrire en C#sharp')).toEqual({ text: 'Écrire en C#sharp', tags: [] });
	});
});
