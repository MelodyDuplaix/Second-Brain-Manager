import { describe, it, expect, afterEach } from 'vitest';
import en from '../../src/i18n/locales/en';
import fr from '../../src/i18n/locales/fr';
import { t, setLocale, dateLocale, languageName, weekdayName, isDefaultText } from '../../src/i18n';
import { localizeDefaultPrompts, type ConfiguredPrompt } from '../../src/models/prompt';
import { seedFilterPresets } from '../../src/services/calendarFilters';
import { withLanguageDirective } from '../../src/services/llmService';

// {{name}} are AI prompt variables (translated on purpose), not interpolation placeholders.
const placeholders = (text: string): string[] => (text.replace(/\{\{\w+\}\}/g, '').match(/\{(\w+)\}/g) ?? []).sort();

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
	it('picks the singular or plural form for the count', () => {
		setLocale('en');
		expect(t('cal.countEntries', { count: 1 })).toBe('1 entry');
		expect(t('cal.countEntries', { count: 5 })).toBe('5 entries');
		expect(t('cal.countEntries', { count: 0 })).toBe('0 entries');
		setLocale('fr');
		expect(t('cal.countEntries', { count: 0 })).toBe('0 entrée');
		expect(t('cal.countEntries', { count: 2 })).toBe('2 entrées');
	});

	it('leaves no "(s)" style plural behind a count', () => {
		const leftovers = [...Object.entries(en), ...Object.entries(fr)]
			.filter(([, text]) => /\{\w+\}[^{]*\w\((s|x|es|y\/ies)\)/.test(text))
			.map(([key]) => key);
		expect(leftovers).toEqual([]);
	});

	it('recognises a default text in any language', () => {
		expect(isDefaultText('prompt.summarize.name', fr['prompt.summarize.name'])).toBe(true);
		expect(isDefaultText('prompt.summarize.name', en['prompt.summarize.name'])).toBe(true);
		expect(isDefaultText('prompt.summarize.name', 'My summary')).toBe(false);
		expect(isDefaultText('prompt.summarize.name', undefined)).toBe(false);
	});

	it('switches untouched built-in prompts to the current language and keeps edited ones', () => {
		setLocale('en');
		const prompts = [
			{ id: 'summarize', name: fr['prompt.summarize.name'], description: fr['prompt.summarize.desc'], systemInstruction: fr['prompt.summarize.instruction'] },
			{ id: 'correct', name: 'Fix my typos', description: fr['prompt.correct.desc'], systemInstruction: 'Only fix typos.' }
		] as ConfiguredPrompt[];
		localizeDefaultPrompts(prompts);
		expect(prompts[0].name).toBe(en['prompt.summarize.name']);
		expect(prompts[0].systemInstruction).toBe(en['prompt.summarize.instruction']);
		expect(prompts[1].name).toBe('Fix my typos');
		expect(prompts[1].description).toBe(en['prompt.correct.desc']);
		expect(prompts[1].systemInstruction).toBe('Only fix typos.');
	});

	it('renames untouched default filter presets to the current language', () => {
		setLocale('en');
		const seeded = seedFilterPresets([
			{ id: 'builtin:all', name: fr['cf.preset.all'], icon: 'layers', builtin: true } as never,
			{ id: 'builtin:mine', name: 'Just me', icon: 'user', builtin: true } as never
		]);
		expect(seeded.find(p => p.id === 'builtin:all')?.name).toBe(en['cf.preset.all']);
		expect(seeded.find(p => p.id === 'builtin:mine')?.name).toBe('Just me');
	});
});

describe('localizePresetNames', () => {
	it('renames untouched built-in presets and keeps custom names', async () => {
		const { localizePresetNames, BUILTIN_FILTER_PRESETS } = await import('../../src/services/calendarFilters');
		const { setLocale } = await import('../../src/i18n');
		setLocale('fr');
		const fr = BUILTIN_FILTER_PRESETS.map(p => ({ ...p, name: p.id === 'builtin:all' ? 'Tout' : p.name }));
		const custom = { ...fr[1], id: 'user:1', name: 'Mon filtre' };
		setLocale('en');
		const out = localizePresetNames([...fr, custom]);
		expect(out.find(p => p.id === 'builtin:all')?.name).toBe('All');
		expect(out.find(p => p.id === 'user:1')?.name).toBe('Mon filtre');
	});
});
