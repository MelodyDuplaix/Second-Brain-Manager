import { describe, it, expect, afterEach } from 'vitest';
import en from '../../src/i18n/locales/en';
import fr from '../../src/i18n/locales/fr';
import { t, setLocale, dateLocale, languageName, weekdayName } from '../../src/i18n';
import { withLanguageDirective } from '../../src/services/llmService';

const placeholders = (text: string): string[] => (text.match(/\{(\w+)\}/g) ?? []).sort();

describe('i18n', () => {
	afterEach(() => setLocale(null));

	it('has the same keys in English and French', () => {
		expect(Object.keys(fr).sort()).toEqual(Object.keys(en).sort());
	});

	it('uses the same placeholders in both languages', () => {
		const mismatched = (Object.keys(en) as Array<keyof typeof en>)
			.filter(key => placeholders(en[key]).join() !== placeholders(fr[key]).join());
		expect(mismatched).toEqual([]);
	});

	it('has no empty translation', () => {
		const empty = Object.entries({ ...en, ...fr }).filter(([, v]) => !v.trim());
		expect(empty).toEqual([]);
	});

	it('follows the forced locale and fills placeholders', () => {
		setLocale('en');
		expect(t('filter.renamed', { name: 'Work' })).toBe('Preset renamed to “Work”');
		expect(dateLocale()).toBe('en-US');
		expect(languageName()).toBe('English');
		expect(weekdayName(1)).toBe('monday');
		setLocale('fr');
		expect(t('filter.renamed', { name: 'Travail' })).toBe('Préréglage renommé en « Travail »');
		expect(weekdayName(0)).toBe('dimanche');
	});

	it('leaves unknown placeholders untouched', () => {
		setLocale('en');
		expect(t('filter.renamed')).toBe('Preset renamed to “{name}”');
	});
});

describe('withLanguageDirective', () => {
	afterEach(() => setLocale(null));

	it('changes nothing for a French interface', () => {
		setLocale('fr');
		const messages = [{ role: 'system' as const, content: 'Consignes' }, { role: 'user' as const, content: 'Salut' }];
		expect(withLanguageDirective(messages)).toBe(messages);
	});

	it('adds the interface language to the first system message', () => {
		setLocale('en');
		const out = withLanguageDirective([
			{ role: 'system', content: 'Consignes' },
			{ role: 'user', content: 'Hi' }
		]);
		expect(out).toHaveLength(2);
		expect(out[0].content.startsWith('Consignes')).toBe(true);
		expect(out[0].content).toContain('in English');
		expect(out[1].content).toBe('Hi');
	});

	it('creates a system message when there is none', () => {
		setLocale('en');
		const out = withLanguageDirective([{ role: 'user', content: 'Hi' }]);
		expect(out[0].role).toBe('system');
		expect(out[1].content).toBe('Hi');
	});
});
