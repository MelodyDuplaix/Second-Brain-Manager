import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TFile } from 'obsidian';
import { setLineDuration, parseWeekNote } from '../../src/models/dayPlanner';
import { DEFAULT_DAILY_ENTRIES_SETTINGS } from '../../src/services/dailyEntriesService';
import { DayPlannerDurations, NotedDay, compareDurations } from '../../src/services/dayPlannerDurations';
import { DURATIONS_TOOL } from '../../src/services/dayPlannerPrompt';
import { DayPlannerService } from '../../src/services/dayPlannerService';
import { VaultContextService } from '../../src/services/vaultContextService';

const WEEK = `## Tous les jours
- 08:00 Dents (5 min)
- 09:00 - 10:00 Courrier
- 12:30 Déjeuner (60 min, min 30, essentiel)
- 18:00 Appel maman (15 min)
- 20:00 Douche rapide (15 min, min 10, essentiel)
- 21:00 Suivi intime (30 min, privé)
- 22:00 Dents (5 min)
- 16:00 - 18:00 Jeux (remplissage)
`;
const entry = (start: number, minutes: number, text: string) => ({ start: start * 60, end: start * 60 + minutes, text });
const days = (count: number, make: (i: number) => NotedDay['entries']): NotedDay[] =>
	Array.from({ length: count }, (_, i) => ({ date: `2026-12-${String(i + 1).padStart(2, '0')}`, entries: make(i) }));

describe('durées prévues et notées', () => {
	it('propose la médiane notée quand l’écart est net et répété', () => {
		const { gaps, compared } = compareDurations(WEEK, days(6, i => [
			entry(20, 30 + (i % 3) * 5, 'douche'), entry(12, 65, 'Déjeuner avec Sam'), entry(9, 20, 'courrier'), entry(15, 20, 'courrier'), entry(16, 60, 'jeux')
		]));
		expect(gaps.map(g => [g.label, g.planned, g.actual, g.days])).toEqual([['Douche rapide', 15, 35, 6], ['Courrier', 60, 40, 6]]);
		expect(compared).toBe(3);
	});

	it('ne conclut rien de trop peu de jours, d’un jour exceptionnel ou d’une autre activité', () => {
		expect(compareDurations(WEEK, days(3, () => [entry(20, 60, 'douche')]))).toEqual({ gaps: [], compared: 0 });
		expect(compareDurations(WEEK, days(5, i => [entry(20, i ? 15 : 120, 'douche')])).gaps).toEqual([]);
		expect(compareDurations(WEEK, days(6, () => [entry(18, 60, 'appel banque'), entry(20, 120, 'restaurant')]))).toEqual({ gaps: [], compared: 0 });
	});

	it('range une ligne avec le bloc le plus proche de son heure', () => {
		const { gaps } = compareDurations(WEEK, days(4, () => [entry(8, 5, 'dents'), entry(22, 20, 'dents')]));
		expect(gaps.map(g => g.lines.map(l => l.source))).toEqual([['- 22:00 Dents (5 min)']]);
	});

	it('réunit la même activité écrite pour plusieurs groupes de jours', () => {
		const week = '## Lundi, mercredi\n- 18:00 Douche (20 min)\n## Mardi, jeudi\n- 20:15 Douche (20 min)\n';
		const { gaps } = compareDurations(week, days(4, i => [entry(19, 40, 'douche')]));
		expect(gaps.map(g => [g.actual, g.days, g.lines.map(l => l.line)])).toEqual([]);
		const { gaps: enough } = compareDurations(week, days(10, () => [entry(19, 40, 'douche')]));
		expect(enough.map(g => [g.actual, g.lines.map(l => l.line)])).toEqual([[40, [1, 3]]]);
	});

	it('ne repropose pas une durée gardée, sauf si le temps noté change nettement', () => {
		const noted = (minutes: number) => days(4, () => [entry(20, minutes, 'douche')]);
		const kept = { 'douche rapide|15': 30 };
		expect(compareDurations(WEEK, noted(35), kept).gaps).toEqual([]);
		expect(compareDurations(WEEK, noted(45), kept).gaps).toHaveLength(1);
	});

	it('change seulement la durée d’une ligne', () => {
		expect(setLineDuration('- 20:00 Douche (15 min, min 10, essentiel)', 35)).toBe('- 20:00 Douche (35 min, min 10, essentiel)');
		expect(setLineDuration('- 20:00 Tri (papiers) (essentiel, 1 h 30)', 45)).toBe('- 20:00 Tri (papiers) (essentiel, 45 min)');
		expect(setLineDuration('- 09:00 - 10:00 Courrier (min 30)', 40)).toBe('- 09:00 - 09:40 Courrier (min 30)');
		expect(setLineDuration('- 9h - 10h30 Courrier', 60)).toBe('- 9h - 10h00 Courrier');
		expect(setLineDuration('- 23:30 – 00:30 Lecture', 30)).toBe('- 23:30 – 00:00 Lecture');
		expect(setLineDuration('- 23:00 Coucher', 30)).toBeNull();
		expect(setLineDuration('- 23:00 Coucher (au calme)', 30)).toBeNull();
		for (const line of WEEK.split('\n').slice(1, -1)) {
			expect(parseWeekNote(`## Tous les jours\n${setLineDuration(line, 50)}`, 1).blocks[0].duration).toBe(50);
		}
	});
});

describe('dans le coffre', () => {
	let week = WEEK;
	let plugin: any;
	const file = Object.assign(new TFile(), { path: 'Semaine.md', stat: { mtime: 1 } });
	const note = '## Recap du jour\n- 09:00 - 10:30 Courrier\n- 20:00 - 20:35 Douche rapide\n- 21:00 - 22:00 Suivi intime\n';
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(2026, 11, 28, 9, 0));
		week = WEEK;
		(DayPlannerDurations as any).cache = null;
		plugin = {
			settings: { ...DEFAULT_DAILY_ENTRIES_SETTINGS, dailyEntriesHeadings: 'Recap du jour', dayPlanner: { output: 'ghost', weekNotePath: 'Semaine', instructions: '', keptDurations: {} } },
			pluginData: { dayPlanLines: {} }, isFeatureEnabled: () => true, saveSettings: vi.fn(async () => undefined), refreshDayPlanViews: vi.fn(),
			app: { vault: {
				getAbstractFileByPath: (p: string) => (p === 'Semaine.md' ? file : null),
				cachedRead: async () => week,
				process: async (_f: TFile, fn: (c: string) => string) => { week = fn(week); }
			} }
		};
		vi.spyOn(VaultContextService.prototype, 'getDailyNote').mockImplementation(async date => ({ path: 'j.md', exists: true, content: date! >= '2026-12-20' ? note : '' }));
	});
	afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

	it('ignore les lignes écrites par le planning et laissées telles quelles', async () => {
		for (let d = 20; d < 28; d++) plugin.pluginData.dayPlanLines[`2026-12-${d}`] = ['- 09:00 - 10:30 Courrier'];
		const review = await DayPlannerDurations.review(plugin, '2026-12-28');
		expect(review!.gaps.map(g => g.label)).toEqual(['Suivi intime', 'Douche rapide']);
	});

	it('dans le chat : montre sans rien écrire ni nommer de bloc privé, puis adapte ce qui est accepté', async () => {
		const mode = await DayPlannerService.chatMode(plugin);
		const run = mode.tools[DURATIONS_TOOL].run;
		const shown = await run({});
		expect(shown.answer).toContain('Douche rapide');
		expect(shown.answer).not.toContain('intime');
		expect(week).toBe(WEEK);
		expect((await run({ apply: ['ménage'] })).answer).toBeUndefined();
		await run({ apply: ['douche'] });
		expect(week).toBe(WEEK.replace('Douche rapide (15 min', 'Douche rapide (35 min'));
		await run({ apply: ['tout'] });
		expect(week).toContain('- 09:00 - 10:30 Courrier');
		expect(week).toContain('Suivi intime (30 min, privé)');
	});

	it('garder une durée la retire de la liste', async () => {
		const [gap] = (await DayPlannerDurations.review(plugin, '2026-12-28'))!.gaps;
		await DayPlannerDurations.keep(plugin, gap);
		expect((await DayPlannerDurations.review(plugin, '2026-12-28'))!.gaps.map(g => g.label)).not.toContain(gap.label);
	});
});
