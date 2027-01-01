import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TFile } from 'obsidian';
import { DayPlanRecord, dayMinutes, mentionedDay, mergeDayPlan, mergeDayPlanStores, normalizeDayPlanRecord, parseWeekNote } from '../../src/models/dayPlanner';
import { DEFAULT_DAILY_ENTRIES_SETTINGS, DailyEntryParser } from '../../src/services/dailyEntriesService';
import { insertPlanLine, readNote, writePlan } from '../../src/services/dayPlannerNote';
import { PLAN_TOOL, PlanningContext, applyOps, claimsPlanChange, isPlanningCommand, planningContext, planningInstructions, wantsRestart } from '../../src/services/dayPlannerPrompt';
import { AgentOrchestrator } from '../../src/services/agentOrchestrator';
import { DayPlannerService, eventsBusy, planDiff, withTasks } from '../../src/services/dayPlannerService';
import { planDay } from '../../src/services/dayPlannerEngine';
import { LLMService } from '../../src/services/llmService';
import { VaultContextService } from '../../src/services/vaultContextService';
import { t } from '../../src/i18n';
import en from '../../src/i18n/locales/en';
import fr from '../../src/i18n/locales/fr';

const at = (clock: string) => dayMinutes(clock) as number;
const WEEK = `## Tous les jours
- 12:30 Déjeuner (60 min, min 30, essentiel)
- 14:00 Projet (90 min, min 30, tâches)
- 16:00 - 19:00 Jeux (remplissage)
- 21:00 Suivi intime (30 min, privé)
- 23:30 - 00:30 Lecture (min 15)
- 00:45 Coucher
`;
const parser = new DailyEntryParser({ ...DEFAULT_DAILY_ENTRIES_SETTINGS, dailyEntriesHeadings: 'Recap du jour' });
const NOTE = '# Lundi\n\n- 08:00 hors section\n\n## Recap du jour\n- 10:00 - 11:00 réunion #travail\n\n## Notes\nTexte libre\n';
const blocks = parseWeekNote(WEEK, 1).blocks;

/** Un passage complet sur une note, comme le fait le service. */
const pass = (content: string, previous: ReturnType<typeof writePlan>['blocks'], now: string, removed: string[] = [], write = true) => {
	const note = readNote(content, parser, previous, 30);
	const result = planDay({ blocks, busy: note.busy, now: at(now), previous: note.intact, removed: [...removed, ...note.touched] });
	return { ...writePlan(content, parser, note.intact, result.blocks, write), touched: note.touched };
};

describe('planning écrit dans la note du jour', () => {
	it('insère les lignes dans la section, sans toucher au reste', () => {
		const { content } = pass(NOTE, [], '09:00');
		const section = content.split('## Recap du jour\n')[1].split('\n\n## Notes')[0].split('\n');
		expect(section).toEqual([
			'- 10:00 - 11:00 réunion #travail', '- 12:30 - 13:30 Déjeuner', '- 14:00 - 15:30 Projet', '- 16:00 - 19:00 Jeux', '- 23:30 - 00:30 Lecture', '- 00:45 Coucher'
		]);
		expect(content.startsWith('# Lundi\n\n- 08:00 hors section\n')).toBe(true);
		expect(content.endsWith('## Notes\nTexte libre\n')).toBe(true);
	});

	it('laisse transparents les blocs privés', () => {
		const { content, blocks: placed } = pass(NOTE, [], '09:00');
		expect(content).not.toContain('intime');
		expect(placed.filter(b => !b.raw).map(b => b.label)).toEqual(['Suivi intime']);
	});

	it('relancé sans changement, ne modifie rien', () => {
		const first = pass(NOTE, [], '09:00');
		expect(pass(first.content, first.blocks, '09:00').content).toBe(first.content);
		expect(pass(first.content, first.blocks, '14:20').content).toBe(first.content);
	});

	it('décale le planning autour d’une nouvelle ligne et garde la ligne', () => {
		const first = pass(NOTE, [], '09:00');
		const edited = first.content.replace('- 14:00 - 15:30 Projet', '- 14:00 - 15:30 Projet\n- 14:00 - 15:00 appel imprévu');
		const { content } = pass(edited, first.blocks, '11:30');
		expect(content).toContain('- 14:00 - 15:00 appel imprévu');
		expect(content).toContain('- 15:00 - 16:30 Projet');
		expect(content).not.toContain('- 14:00 - 15:30 Projet');
		expect(content).toContain('- 16:30 - 19:00 Jeux');
	});

	it('une ligne effacée ne revient pas, une ligne modifiée ou complétée appartient à l’utilisateur', () => {
		const first = pass(NOTE, [], '09:00');
		const edited = first.content
			.replace('- 16:00 - 19:00 Jeux\n', '')
			.replace('- 14:00 - 15:30 Projet', '- 14:00 - 15:30 Projet\n  - chapitre 2')
			.replace('- 12:30 - 13:30 Déjeuner', '- 12:45 - 13:15 Déjeuner avec Sam');
		const second = pass(edited, first.blocks, '11:30');
		expect(second.touched.sort()).toEqual(['dejeuner', 'jeux', 'projet']);
		expect(second.content).toBe(edited);
	});

	it('repasser en blocs transparents retire les lignes écrites, pas celles de l’utilisateur', () => {
		const first = pass(NOTE, [], '09:00');
		expect(pass(first.content, first.blocks, '09:00', [], false).content).toBe(NOTE);
	});

	it('conserve les fins de ligne Windows', () => {
		const { content } = pass(NOTE.replace(/\n/g, '\r\n'), [], '09:00');
		expect(content.replace(/\r\n/g, '')).not.toContain('\n');
	});
});

describe('« /planning » dans le chat', () => {
	const context = (over: Partial<PlanningContext> = {}): PlanningContext => ({
		blocks, busy: [], now: at('09:00'), weekday: 'lundi', meals: [], assumed: [], plan: [], doneToday: [], removed: [], fresh: false, tasks: [], noWeek: false, instructions: '', ...over
	});

	it('reconnaît la commande', () => {
		expect(['/planning', ' /Planning réunion à 14h', '/planning\nfatigue'].every(isPlanningCommand)).toBe(true);
		expect(['/planningfoo', 'mon /planning', 'planning'].some(isPlanningCommand)).toBe(false);
	});

	it('n’envoie ni intitulé privé ni titres de l’agenda ou de la note', () => {
		const sent = planningContext(context({ busy: [{ start: at('15:00'), end: at('16:00'), label: 'rendez-vous secret' }] }));
		expect(sent).toContain('bloc privé');
		expect(sent).toContain('15:00-16:00');
		expect(planningInstructions(undefined, 'Demande si j’ai mangé')).toContain('Demande si j’ai mangé');
		expect(sent).not.toMatch(/intime|secret/i);
	});

	it('désigne une activité liée par son identifiant neutre', () => {
		const linked = parseWeekNote('## Lundi\n- 18:00 Séance secrète (60 min, privé)\n- 20:00 Dîner (45 min, sans séance secrète)', 1).blocks;
		const sent = planningContext(context({ blocks: linked }));
		expect(sent).toContain('| Dîner | seulement sans b1');
		expect(sent).not.toMatch(/secr[eè]te/i);
	});

	it('applique des changements successifs sans perdre les précédents', () => {
		const first = applyOps(undefined, [
			{ op: 'busy', label: 'resto\n# titre', start: '20:00', end: '23:00' }, { op: 'remove', id: 'b2' },
			{ op: 'move', id: 'b1', start: '13:00' }, { op: 'add', label: 'jeu [[Petit jeu]]', duration: 15, before: '17:00' }
		], blocks);
		expect(first.problems).toEqual([]);
		expect(first.constraints).toMatchObject({
			busy: [{ start: 1200, end: 1380, label: 'resto # titre' }], skip: ['projet'],
			changes: [{ id: 'dejeuner', start: 780 }], add: [{ label: 'jeu Petit jeu', duration: 15, latest: 1020 }]
		});
		const second = applyOps(first.constraints, [
			{ op: 'resize', id: 'b1', duration: 40 }, { op: 'restore', id: 'projet' }, { op: 'move', id: 'a1', start: '18:00' }, { op: 'move', id: 'm1', start: '19:00' }
		], blocks);
		expect(second.constraints).toMatchObject({
			busy: [{ start: 1140, end: 1320 }], skip: [], changes: [{ id: 'dejeuner', start: 780, duration: 40 }, { id: 'projet', anytime: true }], add: [{ label: 'jeu Petit jeu', start: 1080 }]
		});
		expect(second.restore).toContain('projet');
		// L'état enregistré n'est jamais modifié sur place
		expect(first.constraints.add[0]).not.toHaveProperty('start');
		expect(applyOps(second.constraints, [{ op: 'done', id: 'b1' }, { op: 'remove', id: 'a1' }, { op: 'remove', id: 'm1' }], blocks).constraints)
			.toMatchObject({ busy: [], add: [], changes: [{ id: 'projet', anytime: true }], done: ['dejeuner'] });
	});

	it('accepte un nom à la place de l’identifiant, et signale ce qui est inutilisable', () => {
		expect(applyOps(undefined, [{ op: 'move', id: 'Déjeuner', start: '13h' }], blocks).constraints.changes).toEqual([{ id: 'dejeuner', start: 780 }]);
		const bad = applyOps(undefined, [{ op: 'move', id: 'b99', start: '13:00' }, { op: 'move', id: 'b1', start: 'midi' }, { op: 'busy', label: 'coiffeur' }, { op: 'danse', id: 'b1' }, { op: 'add' }, 'x'], blocks);
		expect(bad.problems).toHaveLength(5);
		expect(bad.changed).toEqual([]);
		expect(applyOps(undefined, null, blocks).problems).toEqual([]);
	});

	it('repère un changement annoncé sans avoir été fait, pas une question', () => {
		for (const text of [
			'Je le réintègre immédiatement. Voici le planning corrigé :', 'C’est noté, je considère donc le test comme terminé.', 'J’ai décalé la douche.', 'Je modifie votre soirée.\n\n- Retiré : cuisine, dîner', 'Je réinitialise ton planning pour aujourd\'hui.', 'Je reviens au planning précédent.', 'Je reporte également le développement à demain.', 'Voilà.\n- Déplacé : lecture, 23:40 – 00:10 → 00:25 – 00:45', 'C\'est bon.\nPlanning à jour.',
			'I\'ve moved the shower.', '- 13:35 - 14:20 déjeuner\n- 14:20 - 14:40 lessive\n- 14:40 - 16:10 projet'
		]) expect(claimsPlanChange(text), text).toBe(true);
		for (const text of ['Souhaitez-vous que je décale la douche ?', 'Après le déjeuner, il y a Reddit à 14:00.', '1. Avez-vous déjà mangé ?', 'Je peux vous aider à rédiger ce mail.', 'Il vous reste :\n- douche : 18:00 – 18:20\n- dîner : 19:30 – 20:15']) expect(claimsPlanChange(text), text).toBe(false);
	});

	it('décrit ce qui a bougé, sans le remplissage ni le passé', () => {
		const b = (id: string, start: string, end: string, kind: 'essential' | 'filler' = 'essential') => ({ id, label: id, kind, start: at(start), end: at(end) });
		const lines = planDiff(
			[b('matin', '09:00', '09:30'), b('douche', '20:45', '21:15'), b('jeux', '16:00', '19:00', 'filler'), b('appel', '17:00', '17:30')],
			[b('douche', '21:00', '21:30'), b('jeux', '16:30', '19:00', 'filler'), b('courses', '17:00', '17:20')], at('12:00')
		);
		expect(lines).toHaveLength(3);
		expect(lines[0]).toMatch(/douche.*20:45.*21:00/);
		expect(lines[1]).toMatch(/courses.*17:00/);
		expect(lines[2]).toContain('appel');
	});
});

describe('agenda, tâches et synchronisation', () => {
	it('compte un rendez-vous qui finit après minuit, pas l’agenda des autres', () => {
		const ev = (start: string, end: string, calendarId = 'primary') => ({ id: start, summary: 'x', start: { dateTime: start }, end: { dateTime: end }, calendarId }) as never;
		const busy = eventsBusy([ev('2026-12-28T22:00:00', '2026-12-29T01:30:00'), ev('2026-12-28T10:00:00', '2026-12-28T11:00:00', 'autre')], '2026-12-28', e => e.calendarId === 'primary');
		expect(busy).toEqual([{ start: 1320, end: 1530, label: 'x' }]);
	});

	it('donne la tâche principale au bloc « tâches »', () => {
		expect(withTasks(blocks, ['Relire [[Dossier]] #travail']).find(b => b.id === 'projet')?.label).toBe('Projet : Relire Dossier');
	});

	it('garde le planning calculé en dernier entre deux appareils', () => {
		const a = { date: '2026-12-28', updatedAt: '2026-12-28T10:00:00Z' } as DayPlanRecord;
		const b = { date: '2026-12-28', updatedAt: '2026-12-28T11:00:00Z' } as DayPlanRecord;
		expect(mergeDayPlan(a, b)).toBe(b);
		expect(mergeDayPlan(b, a)).toBe(b);
		expect(normalizeDayPlanRecord({ blocks: 'x' })).toBeUndefined();
	});

	it('les exemples de semaine type se lisent sans erreur dans les deux langues', () => {
		for (const text of [fr['planner.weekNoteExample'], en['planner.weekNoteExample']]) {
			for (let day = 0; day < 7; day++) {
				const week = parseWeekNote(text, day);
				expect(week.unreadable).toEqual([]);
				expect(week.blocks.length).toBeGreaterThanOrEqual(8);
				expect(planDay({ blocks: week.blocks, busy: [], now: at('07:30') }).left).toEqual([]);
			}
		}
	});
});

describe('DayPlannerService.run', () => {
	let content = '';
	let plugin: any;
	const file = Object.assign(new TFile(), { path: 'j.md' });
	const week = Object.assign(new TFile(), { path: 'Semaine.md' });

	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(2026, 11, 28, 9, 0));
		content = NOTE;
		plugin = {
			settings: { ...DEFAULT_DAILY_ENTRIES_SETTINGS, dailyEntriesHeadings: 'Recap du jour', dayPlanner: { output: 'ghost', weekNotePath: 'Semaine.md', instructions: '' } },
			pluginData: {},
			isFeatureEnabled: () => true,
			savePluginData: vi.fn(async () => undefined),
			refreshDayPlanViews: vi.fn(),
			app: { vault: {
				getAbstractFileByPath: (p: string) => (p === 'Semaine.md' ? week : p === 'j.md' ? file : null),
				cachedRead: async () => WEEK,
				process: async (_f: TFile, fn: (c: string) => string) => { content = fn(content); return content; }
			} }
		};
		vi.spyOn(VaultContextService.prototype, 'getDailyNote').mockImplementation(async () => ({ path: 'j.md', exists: true, content }));
		vi.spyOn(VaultContextService.prototype, 'getOrCreateDailyNote').mockImplementation(async () => ({ file, path: 'j.md', created: false, content }));
	});
	afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); (DayPlannerService as any).history = []; });

	it('en blocs transparents, ne touche pas à la note', async () => {
		const { record, warnings } = await DayPlannerService.run(plugin);
		expect(content).toBe(NOTE);
		expect(warnings).toEqual([]);
		expect(record.blocks.every(b => !b.raw)).toBe(true);
	});

	/** Une conversation du chat avec des réponses d'IA écrites d'avance. */
	const talk = (replies: string[]) => {
		const seen: string[] = [];
		vi.spyOn(LLMService, 'generateStreamingResponse').mockImplementation(async (messages: any, _config: any, onChunk: any) => {
			seen.push(messages.map((m: any) => m.content).join('\n'));
			const text = replies.shift();
			if (text === undefined) throw new Error('appel de trop');
			onChunk(text, text);
			return { content: text } as never;
		});
		const agent = Object.create(AgentOrchestrator.prototype);
		agent.buildSystemPrompt = () => 'système';
		agent.buildContext = () => '';
		agent.toolRegistry = { executeTool: vi.fn(async () => ({ output: 'texte' })) };
		const history: any[] = [];
		const say = async (text: string, fresh = false) => {
			history.push({ role: 'user', content: text });
			const res = await agent.executeAgentLoop(history, {}, [], () => undefined, () => undefined, null, await DayPlannerService.chatMode(plugin, fresh));
			history.push({ role: 'assistant', content: res.text, ...(res.trace ? { trace: res.trace } : {}) });
			return res;
		};
		/** Comme la vue du chat : les jours dont il est question viennent de la conversation. */
		const chat = async (text: string) => {
			history.push({ role: 'user', content: text, timestamp: new Date().toISOString() });
			const about = DayPlannerService.chatDays(plugin, history);
			const mode = await DayPlannerService.chatMode(plugin, about.fresh, about.other);
			const res = await agent.executeAgentLoop(history, {}, [], () => undefined, () => undefined, null, mode);
			history.push({ role: 'assistant', content: res.text, ...(res.trace ? { trace: res.trace } : {}), ...(mode.dates.size ? { dayPlan: true } : {}) });
			return { ...res, dates: [...mode.dates].sort() };
		};
		return { say, chat, seen };
	};
	const call = (...ops: unknown[]) => `\`\`\`json\n${JSON.stringify([{ tool: PLAN_TOOL, arguments: { ops } }])}\n\`\`\``;
	const labels = () => DayPlannerService.current(plugin)!.blocks.map(b => b.label);
	const start = (label: string) => DayPlannerService.current(plugin)!.blocks.find(b => b.label === label)?.start;

	it('questionne, crée, puis modifie tout au long de la conversation, un appel d’IA par message', async () => {
		vi.setSystemTime(new Date(2026, 11, 28, 13, 0));
		const { say, seen } = talk([
			'1. As-tu déjà mangé ?',
			`Voilà.\n${call({ op: 'done', id: 'b1' }, { op: 'add', label: 'appeler la banque', duration: 15 })}`,
			`Je décale le projet.\n${call({ op: 'move', id: 'b2', start: '17:00' })}`,
			call({ op: 'busy', label: 'pause', start: '13:00', end: '13:30' }, { op: 'remove', id: 'a1' }),
			call({ op: 'undo' })
		]);
		const question = await say('/planning', true);
		expect(seen[0]).toContain('leur heure est venue : b1 (Déjeuner)');
		expect(question.ownTools).toEqual([]);
		expect(DayPlannerService.current(plugin)).toBeUndefined();

		const created = await say('oui, et je dois appeler la banque', true);
		expect(created.text).toMatch(/^Voilà\./);
		expect(created.ownTools).toEqual([PLAN_TOOL]);
		expect(labels()).toContain('appeler la banque');
		expect(labels()).not.toContain('Déjeuner');

		const moved = await say('mets le projet à 17h');
		expect(start('Projet')).toBe(at('17:00'));
		expect(moved.text).toMatch(/Projet.*14:00.*17:00/);
		expect(labels()).toContain('appeler la banque');

		await say('je prends une pause, et laisse tomber la banque');
		expect(labels()).toContain('pause');
		expect(labels()).not.toContain('appeler la banque');

		await say('non, remets comme avant');
		expect(labels()).toContain('appeler la banque');
		expect(labels()).not.toContain('pause');
		expect(start('Projet')).toBe(at('17:00'));
		expect(seen).toHaveLength(5);
		expect(seen.join('')).not.toMatch(/intime/);
	});

	it('« /planning » refait tout : un bloc retiré plus tôt ne manque plus en silence', async () => {
		vi.setSystemTime(new Date(2026, 11, 28, 12, 0));
		await DayPlannerService.run(plugin);
		for (const id of ['dejeuner', 'jeux', 'projet']) await DayPlannerService.remove(plugin, id);
		const { say } = talk([call({ op: 'move', id: 'b1', start: '13:35' }, { op: 'add', label: 'rangement', duration: 30 })]);
		await say('/planning pas encore mangé, et du rangement', true);
		expect(start('Déjeuner')).toBe(at('13:35'));
		expect(labels()).toEqual(expect.arrayContaining(['Projet', 'Jeux', 'rangement']));
	});

	it('« et le déjeuner ? » : relance l’IA si elle dit l’avoir remis sans le faire', async () => {
		vi.setSystemTime(new Date(2026, 11, 28, 12, 0));
		await DayPlannerService.run(plugin);
		await DayPlannerService.remove(plugin, 'dejeuner');
		const { say, seen } = talk(['Je le réintègre immédiatement. Voici le planning corrigé.', `Je le remets.\n${call({ op: 'restore', id: 'b1' })}`]);
		const res = await say('et le déjeuner ?');
		expect(seen[0]).toContain('Déjeuner | retiré aujourd\'hui');
		expect(seen[1]).toContain('rien n\'a changé');
		expect(labels()).toContain('Déjeuner');
		expect(res.text).not.toContain('immédiatement');
	});

	it('ne repropose pas ce qui vient d’être fait, même si l’IA le rajoute sous un autre nom', async () => {
		vi.setSystemTime(new Date(2026, 11, 28, 12, 50));
		await DayPlannerService.run(plugin);
		const { say, seen } = talk([
			call({ op: 'add', label: 'tester navigateurs (inbox)', duration: 20, start: '12:55' }),
			call({ op: 'add', label: 'test navigateurs 2 Inbox', duration: 20 }, { op: 'add', label: 'rangement', duration: 30 })
		]);
		await say('je teste les navigateurs');
		await DayPlannerService.markDone(plugin, 'add:tester navigateurs (inbox)');
		vi.setSystemTime(new Date(2026, 11, 28, 13, 34));
		const { text } = await say('/planning 20 minutes, mais je viens de finir', true);
		expect(seen[1]).toMatch(/DÉJÀ FAIT OU NOTÉ.*tester navigateurs/);
		expect(labels().some(l => /navigateurs/.test(l))).toBe(false);
		expect(labels()).toContain('rangement');
		expect(text).toContain('test navigateurs 2 Inbox');
	});

	it('un appel inutilisable ne change rien et l’IA peut se corriger', async () => {
		await DayPlannerService.run(plugin);
		const before = DayPlannerService.current(plugin);
		const { say, seen } = talk([call({ op: 'move', id: 'b99', start: '17:00' }), 'Quel bloc veux-tu déplacer ?']);
		expect((await say('décale le truc')).text).toBe('Quel bloc veux-tu déplacer ?');
		expect(seen[1]).toContain('identifiant inconnu');
		expect(DayPlannerService.current(plugin)).toBe(before);
	});

	it('fait le changement demandé même au dernier tour permis', async () => {
		await DayPlannerService.run(plugin);
		const read = '```json\n[{"tool":"read_note","arguments":{"path":"a.md"}}]\n```';
		const { say } = talk([read, read, read, `Je décale le projet.\n${call({ op: 'move', id: 'b2', start: '17:00' })}`]);
		const res = await say('lis mes notes puis décale le projet');
		expect(start('Projet')).toBe(at('17:00'));
		expect(res.ownTools).toEqual([PLAN_TOOL]);
	});

	it('dit que la note de la semaine type est introuvable', async () => {
		plugin.settings.dayPlanner.weekNotePath = 'Renommée.md';
		expect((await DayPlannerService.run(plugin)).warnings.join()).toContain('Renommée.md');
	});

	it('dit quand l’heure demandée n’est pas libre', async () => {
		await DayPlannerService.run(plugin);
		const { say } = talk([call({ op: 'move', id: 'b2', start: '10:15' })]);
		const { text } = await say('projet à 10h15');
		expect(start('Projet')).toBe(at('11:00'));
		expect(text).toMatch(/Projet.*10:15.*11:00/);
	});

	it('n’envoie jamais l’intitulé d’un bloc privé, même sans place, retiré ou illisible', async () => {
		plugin.app.vault.cachedRead = async () => `${WEEK}- midi : Soin secret (privé)\n`;
		const { say, seen } = talk([
			call({ op: 'busy', label: 'resto', start: '20:00', end: '03:30' }),
			call({ op: 'remove', id: 'b4' }), 'ok'
		]);
		const { text } = await say('resto ce soir');
		expect(DayPlannerService.current(plugin)!.left).toContain('Suivi intime');
		expect(text).toContain('bloc privé');
		await say('laisse tomber le bloc privé');
		await say('merci');
		expect(seen.join('') + text).not.toMatch(/intime|secret/i);
		const record = DayPlannerService.current(plugin)!;
		expect(record.understood.join()).toContain('Suivi intime');
		expect(record.forAi!.join()).toMatch(/bloc privé/);
		expect(record.forAi!.join()).not.toMatch(/intime/);
	});

	it('déplace un bloc déjà commencé', async () => {
		await DayPlannerService.run(plugin);
		vi.setSystemTime(new Date(2026, 11, 28, 14, 20));
		await talk([call({ op: 'move', id: 'b2', start: '16:00' })]).say('en fait je commence le projet à 16h');
		expect(start('Projet')).toBe(at('16:00'));
	});

	it('en écriture dans la note, un changement puis « annule » remettent les bonnes lignes', async () => {
		plugin.settings.dayPlanner.output = 'note';
		await DayPlannerService.run(plugin);
		const first = content;
		const { say } = talk([call({ op: 'move', id: 'b2', start: '17:00' }), call({ op: 'undo' })]);
		await say('projet à 17h');
		expect(content).toContain('- 17:00 - 18:30 Projet');
		expect(content).not.toContain('- 14:00 - 15:30 Projet');
		await say('annule');
		expect(content).toBe(first);
	});

	describe('relevé avec un vrai modèle', () => {
		it('rend au modèle ses appels et leur résultat, pas une réponse à imiter', async () => {
			const { say, seen } = talk([call({ op: 'done', id: 'b1' }), `Je décale.\n- Déplacé : Projet, 14:00 → 17:00\n${call({ op: 'move', id: 'b2', start: '17:00' })}`, 'Bonne journée.']);
			await say('/planning, déjà mangé', true);
			const moved = await say('projet à 17h');
			expect(moved.text).toMatch(/^Je décale\.\n\n- Projet/);
			await say('merci');
			expect(seen[2]).toContain('"op":"move"');
			expect(seen[2]).toMatch(/\[Affiché par le programme après ton appel\]\n- Projet[^]*\[Message de l'utilisateur\]\nmerci/);
			vi.setSystemTime(new Date(2026, 11, 29, 9, 0));
			const next = talk(['Bonjour.']);
			await next.say('bonjour');
			expect(next.seen[0]).not.toContain('Affiché par le programme');
		});

		it('dit que rien n’a changé si l’IA l’annonce encore sans appeler l’outil', async () => {
			const { say } = talk(['Je retire la douche.', 'Je retire la douche.']);
			expect((await say('pas de douche')).text).toBe(`Je retire la douche.\n\n${t('planner.notDone')}`);
		});

		it('un appel en partie compris montre quand même ce qui a changé', async () => {
			const { say } = talk([call({ op: 'done', id: 'b1' }, { op: 'move', id: 'b2' }), 'À quelle heure ?', call({ op: 'move', id: 'b2', start: '17:00' })]);
			const res = await say('/planning, projet plus tard', true);
			expect(res.text).toBe(`À quelle heure ?\n\n- ${t('planner.notUnderstood', { items: 'Projet' })}`);
			expect(labels()).not.toContain('Déjeuner');
		});

		it('un moment pris sans heure de fin a une durée courante', () => {
			expect(applyOps(undefined, [{ op: 'busy', label: 'appel avec Paul', start: '16:00' }, { op: 'busy', label: 'dentiste', start: '10:00' }], blocks).constraints.busy)
				.toEqual([{ label: 'appel avec Paul', start: at('16:00'), end: at('16:30') }, { label: 'dentiste', start: at('10:00'), end: at('11:00') }]);
		});

		it('dit ce que l’IA a écarté en créant le planning, sans nommer un bloc privé', async () => {
			const { say } = talk([call({ op: 'remove', id: 'b2' }, { op: 'remove', id: 'b4' })]);
			const { text } = await say('/planning je travaille ce matin', true);
			expect(text).toContain(t('planner.skipped', { labels: 'Projet, bloc privé' }));
		});

		it('un repas passé gardé dans un nouveau planning est signalé', async () => {
			vi.setSystemTime(new Date(2026, 11, 28, 14, 0));
			const { say } = talk([call({ op: 'remove', id: 'b2' })]);
			expect((await say('pas de projet')).text).toContain(t('planner.mealLate', { label: 'Déjeuner', time: '14:00 – 15:00' }));
		});

		it('un bloc commencé garde son début quand sa durée change, et « annule » le remet', async () => {
			plugin.settings.dayPlanner.output = 'note';
			await DayPlannerService.run(plugin);
			vi.setSystemTime(new Date(2026, 11, 28, 13, 40));
			const { say } = talk([call({ op: 'resize', id: 'b1', duration: 20 }), call({ op: 'undo' })]);
			await say('j’ai mangé vite, 20 min');
			expect(content).toContain('- 12:30 - 12:50 Déjeuner');
			await say('annule');
			expect(content).toContain('- 12:30 - 13:30 Déjeuner');
			expect(content.match(/Déjeuner/g)).toHaveLength(1);
		});

		it('un travail à l’heure du petit-déjeuner avance le lever du lendemain, pas le repas de midi', async () => {
			plugin.app.vault.cachedRead = async () => '## Tous les jours\n- 09:00 Réveil et petit-déjeuner (45 min, essentiel)\n- 09:45 Dents (10 min, essentiel)\n- 12:30 Déjeuner (60 min, essentiel)\n';
			const times = async (...busy: Array<[string, string]>) => {
				await DayPlannerService.run(plugin, { date: '2026-12-29', restart: true, constraints: { busy: busy.map(([a, b]) => ({ start: at(a), end: at(b), label: 'travail' })), skip: [], done: [], changes: [], add: [], unclear: [] } });
				return DayPlannerService.current(plugin, '2026-12-29')!.blocks.filter(b => b.label !== 'travail').map(b => b.start);
			};
			expect(await times()).toEqual([at('09:00'), at('09:45'), at('12:30')]);
			expect(await times(['09:00', '12:00'])).toEqual([at('08:05'), at('08:50'), at('12:30')]);
			expect(await times(['09:50', '12:00'])).toEqual([at('08:55'), at('09:40'), at('12:30')]);
			expect(await times(['14:00', '16:00'])).toEqual([at('09:00'), at('09:45'), at('12:30')]);
		});

		it('un rendez-vous déplacé est montré comme déplacé', async () => {
			const { say } = talk([call({ op: 'busy', label: 'dentiste', start: '17:00' }), call({ op: 'move', id: 'm1', start: '18:00' })]);
			await say('dentiste à 17h');
			const { text } = await say('en fait à 18h');
			expect(text).toContain('dentiste : 17:00 – 18:00 → 18:00 – 19:00');
			expect(text).not.toContain('Retiré');
		});
	});

	describe('lignes déplacées à la main dans la note', () => {
		const count = (text: string) => content.split(text).length - 1;
		beforeEach(async () => {
			plugin.settings.dayPlanner.output = 'note';
			await DayPlannerService.run(plugin);
			content = content.replace('- 14:00 - 15:30 Projet', '- 17:10 - 18:00 Projet');
		});

		it('la ligne garde son heure exacte et le reste s’organise autour', async () => {
			const { record } = await DayPlannerService.run(plugin);
			expect(content).toContain('- 17:10 - 18:00 Projet');
			expect(count('Projet')).toBe(1);
			expect(content).toContain('- 16:00 - 17:10 Jeux');
			expect(record.removed).toEqual([]);
			const after = content;
			await DayPlannerService.run(plugin);
			expect(content).toBe(after);
		});

		it('le planning affiché suit la note, sans rien écrire', async () => {
			const before = content;
			await DayPlannerService.syncNote(plugin);
			expect(start('Projet')).toBe(at('17:10'));
			expect(plugin.refreshDayPlanViews).toHaveBeenCalledTimes(2);
			await DayPlannerService.syncNote(plugin);
			expect(plugin.refreshDayPlanViews).toHaveBeenCalledTimes(2);
			expect(content).toBe(before);
		});

		it('une ligne coupée puis recollée n’est pas perdue', async () => {
			content = content.replace('- 17:10 - 18:00 Projet\n', '');
			await DayPlannerService.syncNote(plugin);
			expect(DayPlannerService.current(plugin)!.blocks.find(b => b.id === 'projet')?.gone).toBe(true);
			content = content.replace('## Recap du jour\n', '## Recap du jour\n- 18:15 - 19:00 Projet\n');
			await DayPlannerService.syncNote(plugin);
			expect(DayPlannerService.current(plugin)!.blocks.find(b => b.id === 'projet')).toMatchObject({ start: at('18:15'), moved: true });
			expect(DayPlannerService.current(plugin)!.blocks.find(b => b.id === 'projet')?.gone).toBeUndefined();
		});

		it('le chat peut encore la déplacer ou la raccourcir, sans doublon', async () => {
			const { say, seen } = talk([call({ op: 'resize', id: 'b2', duration: 30 }), call({ op: 'move', id: 'b2', start: '15:00' }), call({ op: 'undo' })]);
			await say('projet 30 minutes');
			expect(seen[0]).toContain('b2 | 17:10 - 18:00 Projet');
			expect(content).toContain('- 17:10 - 17:40 Projet');
			const { text } = await say('projet à 15h');
			expect(content).toContain('- 15:00 - 15:30 Projet');
			expect(count('Projet')).toBe(1);
			expect(text).toMatch(/Projet.*17:10.*15:00/);
			await say('annule');
			expect(content).toContain('- 17:10 - 17:40 Projet');
			expect(count('Projet')).toBe(1);
		});

		it('un autre changement dans le chat ne la bouge pas', async () => {
			await talk([call({ op: 'busy', label: 'réunion', start: '16:00', end: '16:30' })]).say('réunion à 16h');
			expect(content).toContain('- 17:10 - 18:00 Projet');
			content = content.replace('- 16:00 - 16:30 réunion', '- 15:00 - 15:20 réunion');
			await DayPlannerService.run(plugin);
			expect(content).toContain('- 15:00 - 15:20 réunion');
			expect(count('réunion')).toBe(2); // avec « réunion #travail » de 10 h
		});

		it('« /planning » repart de la semaine type', async () => {
			await talk([call()]).say('/planning', true);
			expect(content).toContain('- 14:00 - 15:30 Projet');
			expect(count('Projet')).toBe(1);
		});

		it('tout effacer dans la note permet de repartir de zéro', async () => {
			content = NOTE;
			await DayPlannerService.run(plugin);
			expect(content).toContain('- 14:00 - 15:30 Projet');
			expect(content).toContain('- 12:30 - 13:30 Déjeuner');
		});
	});

	it('dans la note, « j’ai fini » garde la ligne et l’arrête à maintenant ; « annule » la rouvre', async () => {
		plugin.settings.dayPlanner.output = 'note';
		await DayPlannerService.run(plugin);
		vi.setSystemTime(new Date(2026, 11, 28, 14, 43));
		const { say } = talk([call({ op: 'done', id: 'b2' }), call({ op: 'undo' }), call({ op: 'done', id: 'b2' }), call({ op: 'restore', id: 'b2' })]);
		expect((await say('projet fini')).text).toContain('Projet');
		expect(content).toContain('- 14:00 - 14:43 Projet');
		expect(content).toContain('- 12:30 - 13:30 Déjeuner');
		await DayPlannerService.run(plugin);
		expect(content.match(/Projet/g)).toHaveLength(1);
		await say('annule');
		expect(content).toContain('- 14:00 - 15:30 Projet');
		expect(content.match(/Projet/g)).toHaveLength(1);
		await say('si, fini');
		// Redemandé : une nouvelle ligne plus tard, celle du premier passage reste
		expect((await say('remets le projet')).text).toMatch(/Projet, 14:45/);
		expect(content.match(/Projet/g)).toHaveLength(2);
	});

	it('ne confond pas une ligne de l’utilisateur avec un bloc effacé du même nom', async () => {
		plugin.settings.dayPlanner.output = 'note';
		content = content.replace('- 10:00', '- 08:00 - 08:30 Jeux\n- 10:00');
		await DayPlannerService.run(plugin);
		content = content.replace('- 16:00 - 19:00 Jeux\n', '');
		await DayPlannerService.run(plugin);
		expect(content).toContain('- 08:00 - 08:30 Jeux');
		expect(DayPlannerService.current(plugin)!.blocks.some(b => b.id === 'jeux')).toBe(false);
	});

	it('avec des lignes à cocher : déplacée elle reste au planning, cochée elle est à l’utilisateur', async () => {
		Object.assign(plugin.settings, { dailyEntriesNewRangeFormat: '- [ ] {start} - {end} {text}', dailyEntriesIncludeTasks: true });
		plugin.settings.dayPlanner.output = 'note';
		await DayPlannerService.run(plugin);
		content = content.replace('- [ ] 14:00 - 15:30 Projet', '- [ ] 15:00 - 16:00 Projet').replace('- [ ] 12:30 - 13:30 Déjeuner', '- [x] 12:00 - 12:30 Déjeuner');
		const { record } = await DayPlannerService.run(plugin);
		expect(record.blocks.find(b => b.id === 'projet')).toMatchObject({ start: at('15:00'), moved: true });
		expect(record.removed).toEqual(['dejeuner']);
	});

	it('des lignes que le plugin ne sait pas relire ne sont pas écrites, et il le dit', async () => {
		Object.assign(plugin.settings, { dailyEntriesNewRangeFormat: '- [ ] {start} - {end} {text}', dailyEntriesIncludeTasks: false });
		plugin.settings.dayPlanner.output = 'note';
		const { warnings, record } = await DayPlannerService.run(plugin);
		await DayPlannerService.run(plugin);
		expect(warnings).toHaveLength(1);
		expect(content).not.toContain('Projet');
		expect(record.blocks.map(b => b.label)).toContain('Projet');
		expect(content).toBe(NOTE);
	});

	it('refaire un ajout plus tard garde la ligne du premier passage', async () => {
		plugin.settings.dayPlanner.output = 'note';
		vi.setSystemTime(new Date(2026, 11, 28, 14, 0));
		const { say } = talk([call({ op: 'add', label: 'test app', duration: 20, start: '14:00' }), call({ op: 'add', label: 'test app', duration: 20, start: '17:00' })]);
		await say('test app maintenant');
		vi.setSystemTime(new Date(2026, 11, 28, 15, 0));
		await say('encore 20 min de test à 17h');
		expect(content).toContain('- 14:00 - 14:20 test app');
		expect(content).toContain('- 17:00 - 17:20 test app');
	});

	it('un bloc transparent déplacé dans le calendrier garde son heure ; « annule » le remet', async () => {
		await DayPlannerService.run(plugin);
		expect(await DayPlannerService.moveBlock(plugin, 'projet', at('17:10'), at('18:00'))).toBe(true);
		const { record } = await DayPlannerService.run(plugin);
		expect(record.blocks.find(b => b.id === 'projet')).toMatchObject({ start: at('17:10'), end: at('18:00') });
		expect(content).toBe(NOTE);
		await DayPlannerService.undo(plugin);
		expect(start('Projet')).toBe(at('14:00'));
		expect(await DayPlannerService.moveBlock(plugin, 'projet', at('17:00') + 1440, at('18:00') + 1440)).toBe(false);
	});

	describe('annuler', () => {
		const state = () => DayPlannerService.current(plugin)!.blocks.map(b => `${b.id} ${b.start}-${b.end}`);

		it('juste après avoir glissé un bloc transparent, le remet à son heure', async () => {
			await DayPlannerService.run(plugin);
			await DayPlannerService.moveBlock(plugin, 'projet', at('17:10'), at('18:00'));
			await DayPlannerService.undo(plugin);
			expect(start('Projet')).toBe(at('14:00'));
		});

		it('« fait » retire la ligne ajoutée et garde le changement d’avant', async () => {
			await DayPlannerService.run(plugin);
			await talk([call({ op: 'move', id: 'b2', start: '19:30' })]).say('projet à 19h30');
			const before = state();
			await DayPlannerService.markDone(plugin, 'dejeuner');
			expect(content).toContain('Déjeuner');
			await DayPlannerService.undo(plugin);
			expect(content).toBe(NOTE);
			expect(state()).toEqual(before);
		});

		it('« les remettre » s’annule aussi', async () => {
			await DayPlannerService.run(plugin);
			await DayPlannerService.remove(plugin, 'projet');
			await DayPlannerService.bringBack(plugin);
			expect(labels()).toContain('Projet');
			await DayPlannerService.undo(plugin);
			expect(labels()).not.toContain('Projet');
		});

		it('si la note est inaccessible, l’étape à annuler n’est ni perdue ni ajoutée', async () => {
			plugin.settings.dayPlanner.output = 'note';
			await DayPlannerService.run(plugin);
			await DayPlannerService.run(plugin, { undoable: true });
			const { history } = DayPlannerService as any;
			vi.spyOn(VaultContextService.prototype, 'getOrCreateDailyNote').mockRejectedValue(new Error('note verrouillée'));
			await expect(DayPlannerService.undo(plugin)).rejects.toThrow('verrouillée');
			await expect(DayPlannerService.run(plugin, { undoable: true })).rejects.toThrow('verrouillée');
			expect((DayPlannerService as any).history).toEqual(history);
			expect(history).toHaveLength(1);
		});
	});

	it('un remplissage déplacé reste où il a été mis, sans second bloc', async () => {
		await DayPlannerService.run(plugin);
		await DayPlannerService.moveBlock(plugin, 'jeux', at('19:30'), at('20:30'));
		const games = () => DayPlannerService.current(plugin)!.blocks.filter(b => b.label === 'Jeux').map(b => [b.start, b.end]);
		for (const label of ['un', 'deux']) {
			await talk([call({ op: 'add', label, duration: 15 })]).say(label);
			expect(games()).toEqual([[at('19:30'), at('20:30')]]);
		}
		await DayPlannerService.undo(plugin);
		expect(games()).toEqual([[at('19:30'), at('20:30')]]);
	});

	it('une réunion glissée puis redite à une autre heure suit la parole', async () => {
		await DayPlannerService.run(plugin);
		const { say } = talk([call({ op: 'busy', label: 'réunion B', start: '14:00', end: '15:00' }), call({ op: 'busy', label: 'réunion B', start: '18:00', end: '19:00' })]);
		await say('réunion B à 14h');
		await DayPlannerService.moveBlock(plugin, `busy:${at('14:00')}:reunion b`, at('16:00'), at('17:00'));
		expect(start('réunion B')).toBe(at('16:00'));
		await say('18h finalement');
		expect(start('réunion B')).toBe(at('18:00'));
		expect(labels().filter(l => l === 'réunion B')).toHaveLength(1);
	});

	it('tout refaire garde ce qui est dit fait, même si le premier appel est à corriger', async () => {
		await DayPlannerService.run(plugin);
		const { say } = talk([call({ op: 'done', id: 'b1' }), call({ op: 'move', id: 'b99', start: '15:00' }), call({ op: 'add', label: 'rangement', duration: 30 })]);
		await say('déjà mangé');
		await DayPlannerService.remove(plugin, 'projet');
		await say('/planning refais tout', true);
		expect(labels()).toContain('Projet');
		expect(labels()).toContain('rangement');
		expect(labels()).not.toContain('Déjeuner');
	});

	it('« refais tout » ne sert qu’une fois, même dans une conversation rouverte', async () => {
		const user = (text: string, hour: number, day = 28) => ({ role: 'user' as const, content: text, timestamp: new Date(2026, 11, day, hour).toISOString() });
		const fresh = (...messages: any[]) => DayPlannerService.isPlanningFresh(plugin, messages);
		expect(fresh(user('/planning', 9))).toBe(true);
		expect(fresh(user('bonjour', 9))).toBe(false);
		await DayPlannerService.run(plugin);
		vi.setSystemTime(new Date(2026, 11, 28, 11, 0));
		expect(fresh(user('/planning ajoute la lessive', 11))).toBe(false);
		expect(fresh(user('/planning refais tout', 11))).toBe(true);
		expect(fresh(user('/planning refais tout', 11, 27))).toBe(false);
		await talk([call()]).say('/planning refais tout', true);
		expect(fresh(user('/planning refais tout', 11), user('douche à 21h', 11))).toBe(false);
		vi.setSystemTime(new Date(2026, 11, 28, 12, 0));
		expect(fresh(user('/planning refais tout', 12))).toBe(true);
	});

	it('après minuit : la ligne suit celles du soir, se déplace, et n’est jamais doublée', async () => {
		plugin.settings.dayPlanner.output = 'note';
		await DayPlannerService.run(plugin);
		expect(content).toContain('- 23:30 - 00:30 Lecture\n- 00:45 Coucher\n');
		content = content.replace('- 00:45 Coucher', '- 00:20 Coucher');
		const { record } = await DayPlannerService.run(plugin);
		expect(record.blocks.find(b => b.id === 'coucher')).toMatchObject({ start: at('00:20'), moved: true });
		expect(content.match(/Coucher/g)).toHaveLength(1);
	});

	it('« /planning ajoute… » garde le planning en cours et dit où est ce qui était déjà prévu', async () => {
		plugin.settings.dayPlanner.output = 'note';
		expect(DayPlannerService.hasPlanAhead(plugin)).toBe(false);
		await DayPlannerService.run(plugin);
		expect(DayPlannerService.hasPlanAhead(plugin)).toBe(true);
		content = content.replace('- 14:00 - 15:30 Projet', '- 17:10 - 18:00 Projet');
		const { say } = talk([call({ op: 'restore', id: 'b5' }), call({ op: 'add', label: 'lecture du soir', duration: 20 })]);
		const { text } = await say('/planning ajoute la lecture');
		expect(text).toMatch(/Lecture, 23:30/);
		expect((await say('/planning ajoute la lecture du soir')).text).toMatch(/Lecture, 23:30/);
		expect(content).toContain('- 17:10 - 18:00 Projet');
		expect(content.match(/[Ll]ecture/g)).toHaveLength(1);
	});

	it('ne refait tout que sur une demande claire', () => {
		['/planning refais tout', 'on repart de zéro', '/planning recommence le planning', 'start over'].forEach(x => expect(wantsRestart(x)).toBe(true));
		['/planning ajoute le brossage des dents du soir', '/planning', 'je repars à 17h', 'je refais un gâteau à 16h'].forEach(x => expect(wantsRestart(x)).toBe(false));
	});

	it('une pause annoncée passe avant un bloc déplacé à la main', async () => {
		plugin.settings.dayPlanner.output = 'note';
		await DayPlannerService.run(plugin);
		content = content.replace('- 14:00 - 15:30 Projet', '- 15:00 - 15:40 Projet');
		await talk([call({ op: 'busy', label: 'pause', start: '15:00', end: '15:30' })]).say('pause à 15h');
		expect(content).toContain('- 15:00 - 15:30 pause');
		expect(content).toContain('- 15:30 - 16:10 Projet');
	});

	it('une activité d’après minuit notée dans la note du lendemain n’est pas replanifiée', async () => {
		vi.spyOn(VaultContextService.prototype, 'getDailyNote').mockImplementation(async date => ({
			path: 'j.md', exists: true, content: date === '2026-12-29' ? '## Recap du jour\n- 00:10 - 00:50 Lecture\n' : content
		}));
		await DayPlannerService.run(plugin);
		expect(labels()).not.toContain('Lecture');
	});

	it('deux calculs lancés ensemble n’écrivent pas les lignes en double', async () => {
		plugin.settings.dayPlanner.output = 'note';
		await Promise.all([DayPlannerService.run(plugin), DayPlannerService.run(plugin)]);
		expect(content.match(/Déjeuner/g)).toHaveLength(1);
	});

	it('« fait » note le bloc et ne le replace pas ; un bloc privé n’est pas noté', async () => {
		await DayPlannerService.run(plugin);
		await DayPlannerService.markDone(plugin, 'dejeuner');
		await DayPlannerService.markDone(plugin, 'suivi-intime');
		expect(content).toContain('- 12:30 - 13:30 Déjeuner');
		expect(content).not.toContain('intime');
		const { record } = await DayPlannerService.run(plugin);
		expect(record.blocks.map(b => b.id)).not.toContain('dejeuner');
		expect(record.blocks.map(b => b.id)).not.toContain('suivi-intime');
	});

	it('« restart » remet les blocs retirés, pas ce qui est fait', async () => {
		await DayPlannerService.run(plugin);
		await DayPlannerService.remove(plugin, 'projet');
		await DayPlannerService.markDone(plugin, 'suivi-intime');
		const ids = (r: DayPlanRecord) => r.blocks.map(b => b.id);
		expect(ids((await DayPlannerService.run(plugin)).record)).not.toContain('projet');
		const { record } = await DayPlannerService.run(plugin, { restart: true });
		expect(ids(record)).toContain('projet');
		expect(ids(record)).not.toContain('suivi-intime');
	});

	it('quand tout a été retiré un à un, recalcule la journée entière', async () => {
		const first = (await DayPlannerService.run(plugin)).record;
		for (const b of first.blocks) await DayPlannerService.remove(plugin, b.id);
		expect(DayPlannerService.current(plugin)?.blocks).toEqual([]);
		expect((await DayPlannerService.run(plugin)).record.blocks).toEqual(first.blocks);
	});

	describe('un autre jour', () => {
		const TOMORROW = '2026-12-29';
		const NEXT = '## Recap du jour\n- 10:00 - 11:00 dentiste\n';
		const onDay = (day: string, ...ops: unknown[]) => ({ tool: PLAN_TOOL, arguments: { day, ops } });
		const list = (...calls: unknown[]) => `\`\`\`json\n${JSON.stringify(calls)}\n\`\`\``;
		const ahead = (label: string) => DayPlannerService.current(plugin, TOMORROW)?.blocks.find(b => b.label === label);
		let next = '';
		const nextFile = Object.assign(new TFile(), { path: 'k.md' });
		beforeEach(() => {
			next = NEXT;
			const read = (date?: string) => (date === TOMORROW ? { path: 'k.md', exists: true, content: next } : { path: 'j.md', exists: true, content: date === '2026-12-28' ? content : '' });
			vi.spyOn(VaultContextService.prototype, 'getDailyNote').mockImplementation(async date => read(date));
			vi.spyOn(VaultContextService.prototype, 'getOrCreateDailyNote').mockImplementation(async date => ({ ...read(date), file: date === TOMORROW ? nextFile : file, created: false }));
			plugin.app.vault.process = async (f: TFile, fn: (c: string) => string) => { if (f === nextFile) next = fn(next); else content = fn(content); };
		});

		it('reconnaît le jour nommé, pas une habitude ni le passé', () => {
			const day = (text: string) => mentionedDay(text, '2026-12-28'); // un lundi
			expect(['demain', 'Tomorrow I get up early', 'après-demain', 'prépare mardi', 'mardi 29 décembre', 'lundi prochain', 'le 3 janvier', 'January 3rd', 'le 3/01', '2027-01-03', 'ce week-end'].map(day))
				.toEqual(['2026-12-29', '2026-12-29', '2026-12-30', '2026-12-29', '2026-12-29', '2027-01-04', '2027-01-03', '2027-01-03', '2027-01-03', '2027-01-03', '2027-01-02']);
			['tous les mardis', 'les mardis', 'mardi dernier', 'lundi', 'il en reste 2 mais ça va', 'à 14h', 'le 31 février', 'les lundis et mardi'].slice(0, 7).forEach(x => expect(day(x)).toBeUndefined());
		});

		it('« /planning demain » : questions, planning depuis le lever, aujourd’hui intact', async () => {
			await DayPlannerService.run(plugin);
			plugin.app.vault.cachedRead = async () => `${WEEK}- 08:00 Lever\n- 09:00 Sport (45 min)\n`;
			const today = DayPlannerService.current(plugin);
			vi.setSystemTime(new Date(2026, 11, 28, 20, 0));
			const { chat, seen } = talk(['À quelle heure te lèves-tu ?', list(onDay('demain', { op: 'move', id: 'xb1', start: '07:00' }, { op: 'busy', label: 'réunion', start: '14:00', end: '15:00' }))]);
			await chat('/planning demain');
			expect(seen[0]).toContain('AUTRE JOUR : Demain');
			expect(seen[0]).toContain('SES MOMENTS DÉJÀ PRIS : 10:00-11:00');
			const { text, dates } = await chat('à 7h, et une réunion de 14h à 15h');
			expect(dates).toEqual([TOMORROW]);
			expect(text).toMatch(/\*\*Demain, |\*\*Tomorrow, /);
			expect(DayPlannerService.current(plugin)).toBe(today);
			expect(ahead('Lever')?.start).toBe(at('07:00'));
			expect(ahead('Sport')?.start).toBe(at('09:00'));
			expect(ahead('Projet')?.start).toBe(at('15:00'));
			expect(next).toBe(NEXT);

			// Le lendemain matin, c'est le planning du jour
			vi.setSystemTime(new Date(2026, 11, 29, 8, 0));
			expect(DayPlannerService.current(plugin)?.date).toBe(TOMORROW);
			expect(DayPlannerService.hasPlanAhead(plugin)).toBe(true);
			await DayPlannerService.run(plugin);
			expect(plugin.pluginData.dayPlansAhead).toBeUndefined();
			expect(start('Projet')).toBe(at('15:00'));
		});

		it('écrit dans la note de ce jour, suit ses lignes et s’annule', async () => {
			plugin.settings.dayPlanner.output = 'note';
			await DayPlannerService.run(plugin);
			const before = content;
			await DayPlannerService.run(plugin, { date: TOMORROW, undoable: true });
			expect(next).toContain('- 14:00 - 15:30 Projet');
			next = next.replace('- 14:00 - 15:30 Projet', '- 16:00 - 17:30 Projet');
			await DayPlannerService.syncNote(plugin);
			expect(ahead('Projet')?.start).toBe(at('16:00'));
			expect(content).toBe(before);
			expect(await DayPlannerService.undo(plugin, TOMORROW)).toBe(true);
			expect(next).toBe(NEXT);
			expect(DayPlannerService.hasPlanAhead(plugin, TOMORROW)).toBe(false);
			expect(content).toBe(before);
		});

		it('« reporte à demain » retient la chose sans faire tout le planning ; « annule » défait les deux', async () => {
			await DayPlannerService.run(plugin);
			const { chat } = talk([
				list({ tool: PLAN_TOOL, arguments: { ops: [{ op: 'remove', id: 'b2' }] } }, onDay('demain', { op: 'add', label: 'tri photos', duration: 30 })),
				call({ op: 'undo' }),
				list(onDay('demain', { op: 'add', label: 'tri photos', duration: 30 })),
				list(onDay('demain'))
			]);
			const { dates, text } = await chat('laisse le projet, et le tri photos demain');
			expect(dates).toEqual(['2026-12-28']);
			expect(text).toContain('tri photos');
			expect(labels()).not.toContain('Projet');
			expect(DayPlannerService.current(plugin, TOMORROW)).toMatchObject({ pending: true, blocks: [], constraints: { add: [{ label: 'tri photos' }] } });
			await chat('non, annule');
			expect(labels()).toContain('Projet');
			expect(DayPlannerService.current(plugin, TOMORROW)?.constraints).toBeUndefined();
			await chat('finalement si, tri photos demain');
			await chat('/planning demain, rien de spécial');
			expect(ahead('tri photos')).toBeDefined();
			expect(ahead('Projet')).toBeDefined();
		});

		it('ne confond pas les jours : refuse un changement ambigu, montre un jour pas encore chargé', async () => {
			await DayPlannerService.run(plugin);
			await DayPlannerService.run(plugin, { date: TOMORROW });
			const before = [DayPlannerService.current(plugin), DayPlannerService.current(plugin, TOMORROW)];
			const { chat, seen } = talk([
				list(onDay('demain', { op: 'move', id: 'b2', start: '17:00' })), 'ok',
				list(onDay('demain', { op: 'done', id: 'xb2' })), 'ok',
				list(onDay('2026-12-30', { op: 'move', id: 'Projet', start: '17:00' })), list(onDay('2026-12-30', { op: 'move', id: 'xb2', start: '17:00' })),
				list(onDay('hier', { op: 'remove', id: 'b2' })), 'ok'
			]);
			await chat('demain, projet à 17h');
			expect(seen[1]).toContain('commencent par « x »');
			await chat('demain, projet fini');
			expect(seen[3]).toContain('ne peut pas déjà être fait');
			expect([DayPlannerService.current(plugin), DayPlannerService.current(plugin, TOMORROW)]).toEqual(before);
			vi.setSystemTime(new Date(2026, 11, 28, 12, 0));
			const { dates } = await chat('et le projet du 30, à 17h');
			expect(seen[5]).toContain('voici ce jour');
			expect(dates).toEqual(['2026-12-30']);
			expect(DayPlannerService.current(plugin, '2026-12-30')?.blocks.find(b => b.label === 'Projet')?.start).toBe(at('17:00'));
			await chat('et hier');
			expect(seen[seen.length - 1]).toContain('pas utilisable');
		});

		it('fusionne les jours de deux appareils, le plus récent gagne', () => {
			const rec = (date: string, updatedAt: string) => ({ date, updatedAt, blocks: [], removed: [], done: [], left: [], taskTitles: [], understood: [] });
			const merged = mergeDayPlanStores(
				{ dayPlansAhead: [rec('2026-12-29', '1'), rec('2026-12-30', '5')], dayPlanLines: { '2026-12-27': ['a'] } },
				{ dayPlansAhead: [rec('2026-12-29', '2')], dayPlanLines: { '2026-12-27': ['b'] } }
			);
			expect(merged.dayPlansAhead!.map(r => r.updatedAt)).toEqual(['2', '5']);
			expect(merged.dayPlanLines).toEqual({ '2026-12-27': ['a', 'b'] });
		});
	});

	it('après minuit, reste sur la journée de la veille', () => {
		expect(DayPlannerService.currentDate(new Date(2026, 11, 29, 0, 30))).toBe('2026-12-28');
		expect(DayPlannerService.currentDate(new Date(2026, 11, 29, 6, 0))).toBe('2026-12-29');
	});
});

describe('Ligne du planning ajoutée à une liste en désordre', () => {
	it('remet la liste dans l’ordre des heures, sans changer les autres lignes', () => {
		const parser = new DailyEntryParser(DEFAULT_DAILY_ENTRIES_SETTINGS);
		const note = '# Journal\n- 14:00 Réunion\n  - avec Sam\n- 09:00 Lever\n\n# Suite\n- 08:00 Autre\n';
		expect(insertPlanLine(note, parser, '- 12:30 - 13:30 Déjeuner', 750))
			.toBe('# Journal\n- 09:00 Lever\n- 12:30 - 13:30 Déjeuner\n- 14:00 Réunion\n  - avec Sam\n\n# Suite\n- 08:00 Autre\n');
	});
});
