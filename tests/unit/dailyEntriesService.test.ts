import { calendarSnapMinutes, CALENDAR_SNAP_OPTIONS, DEFAULT_DAILY_ENTRIES_SETTINGS as SNAP_DEFAULTS } from '../../src/services/dailyEntriesService';
import { describe, it, expect } from 'vitest';
import { TFile } from 'obsidian';
import {
	DailyEntryIndex,
	DailyEntryParser,
	DEFAULT_DAILY_ENTRIES_SETTINGS,
	DailyEntriesSettings,
	TimeFormat,
	entryBounds,
	locateEntryLine,
	untimedEntryLine
} from '../../src/services/dailyEntriesService';

const settings = (over: Partial<DailyEntriesSettings> = {}): DailyEntriesSettings => ({ ...DEFAULT_DAILY_ENTRIES_SETTINGS, ...over });

const NOTE = [
	'---',
	'jour: 2026-11-09',
	'---',
	'# A faire aujourd’hui [➕](obsidian://quickadd?choice=Tache)',
	'```tasks',
	'- 08:00 dans un bloc de code',
	'```',
	'# Recap du jour ',
	'- réveil ',
	'- [x] 11:30 - 12:00 Dentiste (Fondettes) #santé 🔺 ✅ 2026-11-09',
	'- 13:16 [[Projet d\'application éducative]] #programmation',
	'- 18:45 - 19:45 Cours Danse #sport',
	'# Repas',
	'- 12:30 Déjeuner'
].join('\n');

describe('TimeFormat', () => {
	it('lit et écrit le format HH:mm', () => {
		const t = new TimeFormat('HH:mm');
		expect(t.parse('09:05')).toBe(545);
		expect(t.parse('9:05')).toBe(545);
		expect(t.parse('25:00')).toBeNull();
		expect(t.format(545)).toBe('09:05');
	});

	it('gère les littéraux entre crochets et le format 12 h', () => {
		expect(new TimeFormat('H[h]mm').parse('14h30')).toBe(870);
		expect(new TimeFormat('H[h]mm').format(870)).toBe('14h30');
		const t = new TimeFormat('h:mm a');
		expect(t.parse('2:15 pm')).toBe(855);
		expect(t.parse('12:00 am')).toBe(0);
		expect(t.format(855)).toBe('2:15 pm');
	});
});

describe('DailyEntryParser', () => {
	it('lit toute la note hors blocs de code par défaut', () => {
		const entries = new DailyEntryParser(settings()).parse(NOTE, 'j.md', '2026-11-09');
		expect(entries.map(e => e.text)).toEqual([
			'Dentiste (Fondettes) #santé 🔺 ✅ 2026-11-09',
			'Déjeuner',
			'[[Projet d\'application éducative]] #programmation',
			'Cours Danse #sport'
		]);
	});

	it('se limite à la section choisie et lit plages, heures seules et tâches', () => {
		const entries = new DailyEntryParser(settings({ dailyEntriesHeadings: 'Recap du jour' })).parse(NOTE, 'j.md', '2026-11-09');
		expect(entries).toHaveLength(3);
		expect(entries[0]).toMatchObject({ start: 690, end: 720, statusChar: 'x', line: 9 });
		expect(entries[1]).toMatchObject({ start: 796, end: null });
		expect(entries[2]).toMatchObject({ start: 1125, end: 1185, text: 'Cours Danse #sport' });
	});

	it('ignore les tâches si demandé', () => {
		const entries = new DailyEntryParser(settings({ dailyEntriesHeadings: 'Recap du jour', dailyEntriesIncludeTasks: false })).parse(NOTE, 'j.md', '2026-11-09');
		expect(entries).toHaveLength(2);
	});

	it('accepte des formes de ligne personnalisées', () => {
		const p = new DailyEntryParser(settings({ dailyEntriesLineFormats: '{text} @ {start}', dailyEntriesTimeFormat: 'H[h]mm' }));
		expect(p.parseLine('- Sport @ 7h30')).toMatchObject({ start: 450, text: 'Sport' });
		expect(p.parseLine('- 07:30 Sport')).toBeNull();
	});

	it('réécrit les heures sans toucher au reste de la ligne', () => {
		const p = new DailyEntryParser(settings());
		const [entry] = p.parse('- [ ] 10:00 - 11:00 Réunion #travail', 'j.md', '2026-11-09');
		expect(p.rewriteTimes(entry, 600 + 90, 720)).toBe('- [ ] 11:30 - 12:00 Réunion #travail');
		const [point] = p.parse('- 13:16 Note', 'j.md', '2026-11-09');
		expect(p.rewriteTimes(point, 840, null)).toBe('- 14:00 Note');
		expect(p.rewriteTimes(point, 840, 900)).toBe('- 14:00 - 15:00 Note');
	});

	it('insère une entrée triée dans la section', () => {
		const p = new DailyEntryParser(settings({ dailyEntriesHeadings: 'Recap du jour' }));
		const out = p.insert(NOTE, p.formatNewLine(900, 960, 'Appel'), 900).split('\n');
		expect(out[11]).toBe('- 15:00 - 16:00 Appel');
		expect(out[12]).toBe('- 18:45 - 19:45 Cours Danse #sport');
	});

	it('insère à la fin de la section si demandé', () => {
		const p = new DailyEntryParser(settings({ dailyEntriesHeadings: 'Recap du jour', dailyEntriesInsertPosition: 'end' }));
		const out = p.insert(NOTE, p.formatNewLine(420, null, 'Lever'), 420).split('\n');
		expect(out[12]).toBe('- 07:00 Lever');
		expect(out[13]).toBe('# Repas');
	});

	it('préfère la section des nouvelles tâches parmi les sections lues', () => {
		const p = new DailyEntryParser(settings({ dailyEntriesHeadings: 'Recap du jour, Repas' }));
		const out = p.insert(NOTE, '- [ ] 13:00 Café', 780, 'repas').split('\n');
		expect(out[14]).toBe('- [ ] 13:00 Café');
		// Section introuvable : première section lue, comme avant
		const fallback = p.insert(NOTE, '- [ ] 13:00 Café', 780, 'Inconnue').split('\n');
		expect(fallback[10]).toBe('- [ ] 13:00 Café');
	});

	it('donne une heure à une tâche de journée, métadonnées comprises', () => {
		const p = new DailyEntryParser(settings());
		expect(p.toTimedLine('\t- [ ] Appeler Paul 📅 2026-11-12 #perso', 600, 630))
			.toBe('- [ ] 10:00 - 10:30 Appeler Paul 📅 2026-11-12 #perso');
		expect(p.toTimedLine('- [/] Rédiger', 540, null)).toBe('- [/] 09:00 Rédiger');
		// La ligne produite est relue comme une entrée cochable, à la bonne heure
		const back = p.parseLine(p.toTimedLine('- [ ] Appeler Paul', 600, 630));
		expect(back).toMatchObject({ start: 600, end: 630, text: 'Appeler Paul', statusChar: ' ' });
	});

	it('retire les heures d’une tâche horodatée', () => {
		const p = new DailyEntryParser(settings());
		const raw = '- [ ] 11:30 - 12:00 Dentiste #santé 🔺';
		const entry = p.parseLine(raw);
		expect(entry && untimedEntryLine(entry)).toBe('- [ ] Dentiste #santé 🔺');
	});

	it('crée la section si elle manque', () => {
		const p = new DailyEntryParser(settings({ dailyEntriesHeadings: 'Agenda' }));
		expect(p.insert('# Note\n', '- 09:00 Café', 540)).toBe('# Note\n\n## Agenda\n- 09:00 Café\n');
	});
});

describe('utilitaires', () => {
	it('calcule les bornes affichées', () => {
		expect(entryBounds({ start: 600, end: null }, 30)).toEqual({ start: 600, end: 630, point: true });
		expect(entryBounds({ start: 1320, end: 60 }, 30)).toEqual({ start: 1320, end: 1440, point: false });
	});

	it('retrouve une ligne déplacée', () => {
		expect(locateEntryLine(['a', 'b', '- 10:00 x'], { line: 1, raw: '- 10:00 x' })).toBe(2);
		expect(locateEntryLine(['a'], { line: 0, raw: 'zz' })).toBe(-1);
	});
});

describe('Pas d’aimantation de la grille', () => {
	it('vaut 5 min par défaut, y compris pour un réglage absent ou invalide', () => {
		expect(calendarSnapMinutes(undefined)).toBe(5);
		expect(calendarSnapMinutes('abc')).toBe(5);
		expect(calendarSnapMinutes(7)).toBe(5);
		expect(SNAP_DEFAULTS.calendarSnapMinutes).toBe(5);
	});

	it('accepte chacune des valeurs proposées dans les réglages', () => {
		for (const m of CALENDAR_SNAP_OPTIONS) expect(calendarSnapMinutes(m)).toBe(m);
		expect(calendarSnapMinutes('15')).toBe(15);
	});
});

describe('Entrée déplacée : sa liste est remise dans l’ordre des heures', () => {
	const move = (content: string, line: number, raw: string, start: number, over: Partial<DailyEntriesSettings> = {}) =>
		new DailyEntryParser(settings(over)).rewriteInOrder(content, [{ line, raw, start }]);

	it('déplace la ligne avec ses sous-lignes, et indique les nouvelles places', () => {
		const { content, to } = move('- 09:00 A\n  - détail\n\n  - suite\n- 10:00 B\n- 11:00 C\n', 0, '- 10:30 A', 630);
		expect(content).toBe('- 10:00 B\n- 10:30 A\n  - détail\n\n  - suite\n- 11:00 C\n');
		expect(to).toEqual([1, 2, 3, 4, 0, 5, 6]);
	});

	it('remet aussi en ordre les autres lignes de la même liste', () => {
		expect(move('- 14:00 A\n- 09:00 B\n- 11:00 C', 2, '- 12:00 C', 720).content).toBe('- 09:00 B\n- 12:00 C\n- 14:00 A');
	});

	it('laisse à leur place les lignes sans heure et les lignes vides', () => {
		expect(move('- réveil\n- 09:00 A\n- courses\n\n- 10:00 B', 1, '- 11:00 A', 660).content).toBe('- réveil\n- 10:00 B\n- courses\n\n- 11:00 A');
	});

	it('ne franchit ni titre, ni paragraphe, ni bloc de code', () => {
		for (const wall of ['# Autre', 'Un paragraphe.', '```\n- 08:00 code\n```']) {
			const note = `- 09:00 A\n${wall}\n- 10:00 B`;
			expect(move(note, 0, '- 11:00 A', 660).content).toBe(note.replace('09:00', '11:00'));
		}
	});

	it('ne touche pas aux listes où rien n’a bougé', () => {
		const note = '- 14:00 X\n- 09:00 Y\n# Suite\n- 09:00 A\n- 10:00 B';
		expect(move(note, 3, '- 11:00 A', 660).content).toBe('- 14:00 X\n- 09:00 Y\n# Suite\n- 10:00 B\n- 11:00 A');
	});

	it('trie les sous-lignes entre elles, sans les sortir de leur parent', () => {
		expect(move('- Matin\n\t- 09:00 A\n\t- 10:00 B\n- 08:00 C', 1, '\t- 11:00 A', 660).content).toBe('- Matin\n\t- 10:00 B\n\t- 11:00 A\n- 08:00 C');
	});

	it('après minuit : en fin de soirée ou en début de note selon l’heure voulue', () => {
		expect(move('- 09:00 A\n- 22:00 B\n- 00:35 C', 2, '- 01:00 C', 1500).content).toBe('- 09:00 A\n- 22:00 B\n- 01:00 C');
		expect(move('- 09:00 A\n- 22:00 B\n- 23:00 C', 2, '- 02:00 C', 120).content).toBe('- 02:00 C\n- 09:00 A\n- 22:00 B');
		expect(move('- 21:00 A\n- 22:00 B\n- 00:35 C', 1, '- 20:00 B', 1200).content).toBe('- 20:00 B\n- 21:00 A\n- 00:35 C');
	});

	it('garde les fins de ligne Windows et l’absence de retour final', () => {
		expect(move('- 09:00 A\r\n- 10:00 B', 0, '- 11:00 A', 660).content).toBe('- 10:00 B\r\n- 11:00 A');
	});

	it('n’ordonne rien quand les entrées ne sont pas réglées pour être triées', () => {
		const { content, to } = move('- 09:00 A\n- 10:00 B', 0, '- 11:00 A', 660, { dailyEntriesInsertPosition: 'end' });
		expect(content).toBe('- 11:00 A\n- 10:00 B');
		expect(to).toEqual([0, 1]);
	});
});

describe('heures d’après minuit dans la note du jour', () => {
	const parser = new DailyEntryParser(settings());
	const read = (content: string) => parser.parse(content, '', '').map(e => `${e.start}-${e.end} ${e.text}`);

	it('en haut de la note, c’est la nuit d’avant ; sous une ligne du soir, la suite de la soirée', () => {
		expect(read('- 00:15 - 00:50 rentrée\n- 22:00 - 23:30 film\n- 00:35 - 01:15 lecture\n- 01:15 coucher\n- 23:30 - 00:15 Insta'))
			.toEqual(['15-50 rentrée', '1320-1410 film', '1410-15 Insta', '1475-1515 lecture', '1515-null coucher']);
	});

	it('insère à la suite de la soirée, et refuse sans ligne du soir', () => {
		const note = '- 00:15 rentrée\n- 22:00 film\n- 01:15 coucher\n';
		expect(parser.insertInDay(note, '- 00:35 dents', 1475)).toBe('- 00:15 rentrée\n- 22:00 film\n- 00:35 dents\n- 01:15 coucher\n');
		expect(parser.insertInDay(note, '- 23:00 thé', 1380)).toBe('- 00:15 rentrée\n- 22:00 film\n- 23:00 thé\n- 01:15 coucher\n');
		expect(parser.insertInDay('- 09:00 réveil\n', '- 00:35 dents', 1475)).toBeNull();
	});

	it('sans ligne du soir, écrit « 24:30 » pour rester dans la bonne note', () => {
		expect(parser.insertLate('- 22:00 film\n', '- 00:35 dents', 1475)).toBe('- 22:00 film\n- 00:35 dents\n');
		expect(parser.insertLate('- 09:00 réveil\n', '- 00:35 dents', 1475)).toBe('- 09:00 réveil\n- 24:35 dents\n');
		expect(parser.insertLate('', '- [ ] 00:35 - 01:15 dents', 1475)).toBe('- [ ] 24:35 - 01:15 dents\n');
		expect(read('- 24:35 - 01:15 dents\n- 02:00 coucher')).toEqual(['1475-1515 dents', '1560-null coucher']);
		expect(read('- 24:00 minuit\n- 29:30 non\n- 25:75 non')).toEqual(['1440-null minuit']);
	});

	it('sur 12 heures, « 24:30 » n’existe pas : la ligne n’est pas placée', () => {
		const twelve = new DailyEntryParser(settings({ dailyEntriesTimeFormat: 'h:mm A' }));
		expect(twelve.insertLate('- 9:00 AM réveil\n', '- 12:35 AM dents', 1475)).toBeNull();
		expect(twelve.insertLate('- 9:00 PM film\n', '- 12:35 AM dents', 1475)).toBe('- 9:00 PM film\n- 12:35 AM dents\n');
	});

	it('une fin de soirée le reste quand la ligne du soir au-dessus part le matin', () => {
		const note = '- 22:00 film\n- 00:35 dents\n';
		const next = parser.rewriteInOrder(note, [{ line: 0, raw: '- 09:00 film', start: 540 }]).content;
		expect(next).toBe('- 09:00 film\n- 24:35 dents\n');
		expect(read(next)).toEqual(['540-null film', '1475-null dents']);
		// Déplacée ensuite, elle garde une heure lisible
		expect(parser.rewriteInOrder(next, [{ line: 1, raw: '- 01:00 dents', start: 1500 }]).content).toBe('- 09:00 film\n- 25:00 dents\n');
	});

	it('laisse les sous-lignes sous leur ligne', () => {
		const note = '- 10:00 - 11:00 réunion\n  - avec Sam\n  - 14:00 rappel\n';
		expect(parser.insertInDay(note, '- 12:30 déjeuner', 750)).toBe(`${note}- 12:30 déjeuner\n`);
		expect(parser.insertInDay(note, '- 23:00 coucher', 1380)).toBe(`${note}- 23:00 coucher\n`);
		expect(parser.insertInDay(note, '- 09:00 lever', 540)).toBe(`- 09:00 lever\n${note}`);
	});

	it('écrit un début à minuit 00:00, et garde 24:00 pour une fin', () => {
		expect(parser.formatNewLine(1440, null, 'coucher')).toBe('- 00:00 coucher');
		expect(parser.formatNewLine(1380, 1440, 'film')).toBe('- 23:00 - 24:00 film');
		expect(read('- 22:00 film\n- 00:00 coucher')).toEqual(['1320-null film', '1440-null coucher']);
	});

	it('réécrit l’heure normale', () => {
		const late = parser.parse('- 22:00 film\n- 00:35 - 01:15 lecture', '', '')[1];
		expect(parser.rewriteLine(late, 1490, 1530, late.text)).toBe('- 00:50 - 01:30 lecture');
		expect(parser.rewriteLine(late, 1380, 1420, late.text)).toBe('- 23:00 - 23:40 lecture');
		expect(entryBounds(late, 30)).toEqual({ start: 1475, end: 1515, point: false });
	});
});

describe('DailyEntryIndex : affichage sans trou', () => {
	const files = new Map<string, { file: TFile; content: string }>();
	const setup = async () => {
		files.clear();
		const add = (path: string, content: string) => files.set(path, {
			content,
			file: Object.assign(new TFile(), { path, basename: path.replace('.md', ''), extension: 'md', stat: { mtime: 1 } })
		});
		add('2026-12-28.md', '- 10:00 - 11:00 A\n- 23:30 - 23:50 B\n');
		add('2026-12-29.md', '- 09:00 - 09:30 C\n');
		const index = new DailyEntryIndex({ vault: {
			getMarkdownFiles: () => [...files.values()].map(f => f.file),
			getAbstractFileByPath: (p: string) => files.get(p)?.file ?? null,
			cachedRead: async (f: TFile) => files.get(f.path)?.content ?? ''
		} } as never, () => ({ ...DEFAULT_DAILY_ENTRIES_SETTINGS }));
		index.rebuild();
		await index.ensureRange('2026-12-28', '2026-12-29');
		return index;
	};
	const texts = (index: DailyEntryIndex, day: string) => index.entriesFor(day).map(e => `${e.start} ${e.text}`);

	it('garde les entrées affichées pendant une relecture complète', async () => {
		const index = await setup();
		index.rebuild();
		expect(texts(index, '2026-12-28')).toEqual(['600 A', '1410 B']);
		files.get('2026-12-28.md')!.content = '- 12:00 A\n';
		await index.ensureRange('2026-12-28', '2026-12-29');
		expect(texts(index, '2026-12-28')).toEqual(['720 A']);
	});

	it('déplacée le même jour, l’entrée porte déjà sa nouvelle ligne', async () => {
		const index = await setup();
		const [a] = index.entriesFor('2026-12-28');
		const { undo } = index.relocate(a, { date: '2026-12-28', start: 720, end: 780, raw: '- 12:00 - 13:00 A' });
		expect(index.entriesFor('2026-12-28')[0]).toMatchObject({ start: 720, raw: '- 12:00 - 13:00 A' });
		expect(index.getParser().rewriteTimes(a, 600, 660)).toBe('- 10:00 - 11:00 A');
		undo();
		expect(a).toMatchObject({ start: 600, end: 660, raw: '- 10:00 - 11:00 A' });
	});

	it('passée au lendemain, elle change de jour tout de suite, et revient si l’écriture échoue', async () => {
		const index = await setup();
		const b = index.entriesFor('2026-12-28')[1];
		const { undo } = index.relocate(b, { date: '2026-12-29', start: 10, end: 30, raw: '- 00:10 - 00:30 B' });
		expect(texts(index, '2026-12-28')).toEqual(['600 A']);
		expect(texts(index, '2026-12-29')).toEqual(['10 B', '540 C']);
		undo();
		expect(texts(index, '2026-12-28')).toEqual(['600 A', '1410 B']);
		expect(texts(index, '2026-12-29')).toEqual(['540 C']);
	});
});
