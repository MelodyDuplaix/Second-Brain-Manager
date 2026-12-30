import { describe, it, expect } from 'vitest';
import { PlacedBlock, baseId, dayClock, dayMinutes, parseWeekNote, weekNoteText } from '../../src/models/dayPlanner';
import { EditInput, PlanEdit, editPlan } from '../../src/services/dayPlannerEdit';
import { aheadOf, asksChange, fitMoment, isPrecise, momentFor, readClock, relink, slotOf, usualOf, wantsAnother } from '../../src/services/dayPlannerAsk';
import { applyOps, otherDaySection, roomFor } from '../../src/services/dayPlannerPrompt';
import { activeWeek, planDay } from '../../src/services/dayPlannerEngine';
import { planDiff, withNames } from '../../src/services/dayPlannerService';

const at = (clock: string) => dayMinutes(clock) as number;
const WEEK = `## Tous les jours
- 09:00 Lever (30 min, essentiel)
- 09:30 Courrier (30 min, min 15)
- 12:30 Déjeuner (60 min, min 30, essentiel)
- 14:00 Projet (90 min, min 30)
- 16:00 - 19:00 Jeux (remplissage)
- 20:00 Dîner (45 min, min 30, essentiel)
- 20:45 Lecture (45 min, min 15)
- 21:30 Étirements (30 min, min 15)
- 23:00 Coucher
`;
const known = parseWeekNote(WEEK, 1).blocks;
const day = planDay({ blocks: known, busy: [], now: at('08:00') }).blocks;
const id = (label: string) => (known.find(b => b.label === label) as { id: string }).id;
const added = (label: string, duration: number, min = duration) => ({ id: `add:${label}`, label, kind: 'flexible' as const, start: 0, duration, min });
const run = (edits: PlanEdit[], over: Partial<EditInput> = {}) => editPlan({ current: day, busy: [], now: at('08:00'), known, edits, ...over });
const shape = (blocks: PlacedBlock[]) => Object.fromEntries(blocks.map(b => [b.label, b.end > b.start ? `${dayClock(b.start)}-${dayClock(b.end)}` : dayClock(b.start)]));
/** Libellés dont l'heure ou la durée a changé, hors remplissage */
const changed = (blocks: PlacedBlock[]) => blocks.filter(b => b.kind !== 'filler' && !day.some(d => d.id === b.id && d.start === b.start && d.end === b.end)).map(b => b.label);
const clashes = (blocks: PlacedBlock[]) => blocks.flatMap((a, i) => blocks.slice(i + 1).filter(b => a.start < b.end && a.end > b.start && a.end > a.start && b.end > b.start).map(b => `${a.label}/${b.label}`));

describe('retouche locale du planning', () => {
	it('sans changement, ne touche à rien', () => {
		expect(run([]).blocks).toEqual(day);
	});

	it('un ajout le soir ne décale que la soirée', () => {
		const { blocks, left } = run([{ op: 'fit', id: 'add:Douche', around: at('20:45'), from: at('18:00') }], { known: [...known, added('Douche', 20)], current: day });
		expect(left).toEqual([]);
		expect(shape(blocks)).toMatchObject({ Lever: '09:00-09:30', Courrier: '09:30-10:00', Projet: '14:00-15:30', Dîner: '20:00-20:45' });
		expect((blocks.find(b => b.label === 'Douche') as PlacedBlock).start).toBeGreaterThanOrEqual(at('18:00'));
		expect(clashes(blocks)).toEqual([]);
	});

	it('une heure précise pousse ce qu’elle gêne, en chaîne, et rien d’autre', () => {
		const { blocks } = run([{ op: 'place', id: id('Dîner'), start: at('20:30') }]);
		expect(shape(blocks)).toMatchObject({ Dîner: '20:30-21:15', Lecture: '21:15-22:00', Étirements: '22:00-22:30', Coucher: '23:00' });
		expect(changed(blocks)).toEqual(['Dîner', 'Lecture', 'Étirements']);
	});

	it('garde à leur place les lignes déplacées à la main', () => {
		const current = day.map(b => (b.label === 'Projet' ? { ...b, start: at('10:15'), end: at('11:45'), moved: true } : b));
		const { blocks } = run([{ op: 'remove', id: id('Lecture') }], { current });
		expect(shape(blocks).Projet).toBe('10:15-11:45');
		expect(blocks.some(b => b.label === 'Lecture')).toBe(false);
	});

	it('un moment pris passe avant les blocs, sans jamais être déplacé', () => {
		const busy = { id: 'busy:Réunion', label: 'Réunion', kind: 'fixed' as const, start: at('14:30'), duration: 60, min: 60 };
		const { blocks } = run([{ op: 'place', id: busy.id, start: busy.start }], { known: [...known, busy] });
		expect(shape(blocks).Réunion).toBe('14:30-15:30');
		expect(clashes(blocks)).toEqual([]);
		expect(shape(blocks)).toMatchObject({ Déjeuner: '12:30-13:30', Dîner: '20:00-20:45' });
	});

	it('se lever plus tôt entraîne le début de matinée, pas la suite', () => {
		const { blocks } = run([{ op: 'place', id: id('Lever'), start: at('07:30') }], { now: at('05:00') });
		expect(shape(blocks)).toMatchObject({ Lever: '07:30-08:00', Courrier: '08:00-08:30', Déjeuner: '12:30-13:30' });
	});

	it('ne place rien avant le lever', () => {
		const { blocks } = run([{ op: 'fit', id: 'add:Rangement', from: at('05:00'), to: at('12:30') }], { now: at('05:00'), known: [...known, added('Rangement', 20)] });
		expect(shape(blocks).Rangement).toBe('10:00-10:20');
	});

	it('se coucher plus tôt resserre la soirée et laisse l’après-midi', () => {
		const { blocks } = run([{ op: 'place', id: id('Coucher'), start: at('21:30') }]);
		expect(shape(blocks)).toMatchObject({ Coucher: '21:30', Dîner: '20:00-20:45', Projet: '14:00-15:30' });
		expect(blocks.filter(b => b.label !== 'Coucher').every(b => b.end <= at('21:30'))).toBe(true);
		expect(clashes(blocks)).toEqual([]);
	});

	it('la place rendue revient au remplissage, sans trou', () => {
		const step = run([{ op: 'fit', id: 'add:Couture', from: at('16:00'), to: at('19:00') }], { known: [...known, added('Couture', 60)] });
		expect(clashes(step.blocks)).toEqual([]);
		const back = editPlan({ current: step.blocks, busy: [], now: at('08:00'), known, edits: [{ op: 'remove', id: 'add:Couture' }] });
		expect(back.blocks.filter(b => b.kind === 'filler').map(b => [dayClock(b.start), dayClock(b.end)])).toEqual([['16:00', '19:00']]);
	});

	it('ne perd aucun bloc sans le dire', () => {
		for (const duration of [30, 60, 120, 180]) for (const start of ['12:00', '14:00', '19:30', '21:00']) {
			const { blocks, left } = run([{ op: 'place', id: 'add:Visite', start: at(start) }], { known: [...known, added('Visite', duration)] });
			const missing = day.filter(d => d.kind !== 'filler' && !blocks.some(b => b.id === d.id)).map(d => d.label);
			expect(missing.sort()).toEqual([...left].sort());
			expect(clashes(blocks)).toEqual([]);
			expect(shape(blocks).Visite.startsWith(dayClock(at(start)))).toBe(true);
			expect(missing).not.toContain('Dîner');
			expect(missing).not.toContain('Déjeuner');
		}
	});

	it('ce qui est passé ne bouge plus', () => {
		const { blocks } = run([{ op: 'place', id: id('Déjeuner'), start: at('13:00') }], { now: at('12:00') });
		expect(shape(blocks)).toMatchObject({ Lever: '09:00-09:30', Courrier: '09:30-10:00', Déjeuner: '13:00-14:00' });
	});

	const busyAt = (label: string, start: string, duration: number) => ({ id: `busy:${label}`, label, kind: 'fixed' as const, start: at(start), duration, min: duration });

	it('une pause en pleine activité reporte la suite après elle', () => {
		const pause = busyAt('Pause', '14:30', 30);
		const { blocks } = run([{ op: 'place', id: pause.id, start: pause.start }], { now: at('14:30'), known: [...known, pause] });
		expect(blocks.filter(b => b.label === 'Projet').map(b => [dayClock(b.start), dayClock(b.end)])).toEqual([['14:00', '14:30'], ['15:00', '16:00']]);
	});

	it('corriger la durée d’un bloc passé ne décale pas ce qui est passé', () => {
		const { blocks } = run([{ op: 'resize', id: id('Lever'), duration: 50 }], { now: at('15:00') });
		expect(shape(blocks)).toMatchObject({ Lever: '09:00-09:50', Courrier: '09:30-10:00', Déjeuner: '12:30-13:30' });
	});

	it('sans place au moment demandé, le bloc reste où il était', () => {
		const busy = [{ start: at('08:00'), end: at('12:30') }];
		const { blocks, left, stuck } = run([{ op: 'fit', id: id('Dîner'), from: at('08:00'), to: at('12:30') }], { busy, current: day.filter(b => b.start >= at('12:30')) });
		expect(shape(blocks).Dîner).toBe('20:00-20:45');
		expect([left, stuck]).toEqual([[], [id('Dîner')]]);
	});

	it('une sortie à l’heure du repas l’avance, et l’annuler rend la soirée', () => {
		const film = busyAt('Ciné', '20:15', 135);
		const out = run([{ op: 'place', id: film.id, start: film.start }], { known: [...known, film] });
		expect(shape(out.blocks)).toMatchObject({ Dîner: '19:30-20:15', Ciné: '20:15-22:30' });
		const back = editPlan({ current: out.blocks, busy: [], now: at('08:00'), known: [...known, film], edits: [{ op: 'remove', id: film.id }] });
		expect(shape(back.blocks)).toMatchObject({ Dîner: '20:00-20:45', Lecture: '20:45-21:30', Coucher: '23:00' });
	});

	it('tient bon sur des journées au hasard', () => {
		let seed = 11;
		const int = (a: number, b: number): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return a + Math.floor(seed / 2147483648 * (b - a + 1)); };
		const real = known.filter(b => b.kind !== 'filler' && b.duration > 0);
		for (let n = 0; n < 1500; n++) {
			const start = int(36, 80) * 15;
			const busy = int(0, 1) ? [{ start, end: start + int(1, 8) * 15 }] : [];
			const now = int(0, 1) ? at('08:00') : int(100, 270) * 5;
			const before = planDay({ blocks: known, busy, now: at('08:00') }).blocks;
			const target = real[int(0, real.length - 1)];
			const extra = added('Extra', int(1, 12) * 10, 10);
			const edits: PlanEdit[] = [
				[{ op: 'place' as const, id: target.id, start: Math.max(now, int(100, 280) * 5) }],
				[{ op: 'resize' as const, id: target.id, duration: int(1, 24) * 5 }],
				[{ op: 'fit' as const, id: extra.id, around: int(100, 280) * 5 }],
				[{ op: 'place' as const, id: extra.id, start: Math.max(now, int(100, 280) * 5) }]
			][int(0, 3)];
			const { blocks, left } = editPlan({ current: before, busy, now, known: [...known, extra], edits });
			const about = `${JSON.stringify(edits)} à ${dayClock(now)}, agenda ${busy.map(b => `${dayClock(b.start)}-${dayClock(b.end)}`).join()}`;
			const future = blocks.filter(b => b.start >= now);
			expect(clashes(future), about).toEqual([]);
			expect(future.filter(b => busy.some(w => b.start < w.end && b.end > w.start && b.end > b.start)).map(b => b.label), about).toEqual([]);
			expect(before.filter(b => b.kind !== 'filler' && !blocks.some(x => baseId(x.id) === b.id) && !left.includes(b.label)).map(b => b.label), about).toEqual([]);
			expect(before.filter(b => b.end <= now && b.kind !== 'filler' && b.id !== edits[0].id && !blocks.some(x => x.id === b.id && x.start === b.start && x.end === b.end)).map(b => b.label), about).toEqual([]);
		}
	});

	it('le résumé montre un déplacement quand seul l’identifiant change', () => {
		const other = day.map(b => (b.label === 'Dîner' ? { ...b, id: 'autre', start: b.start + 30, end: b.end + 30 } : b));
		const lines = planDiff(day, other, at('08:00'));
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain('20:30');
	});
});

describe('ce que le message demande vraiment', () => {
	it('retrouve le moment de la journée', () => {
		expect(momentFor('douche', 'ajoute une douche le soir')).toBe('evening');
		expect(momentFor('douche', 'Ce soir, ajoute une douche')).toBe('evening');
		expect(momentFor('sieste', 'une sieste cet après-midi')).toBe('afternoon');
		expect(momentFor('douche', 'J’ai pris une douche ce matin, ajoute du rangement')).toBeUndefined();
		expect(momentFor('rangement', 'rangement le matin et lecture le soir')).toBe('morning');
	});

	it('corrige une heure qui contredit le moment', () => {
		expect(fitMoment(at('09:00'), 'evening')).toBe(at('21:00'));
		expect(fitMoment(at('20:30'), 'evening')).toBe(at('20:30'));
		expect(fitMoment(at('15:00'), 'morning')).toBeUndefined();
		expect(fitMoment(at('09:00'), undefined)).toBe(at('09:00'));
	});

	it('lit les heures mal écrites', () => {
		expect(['21', '9pm', '21.30', '21h', '2026-01-05T21:00', '12am'].map(readClock)).toEqual([at('21:00'), at('21:00'), at('21:30'), at('21:00'), at('21:00'), at('00:00')]);
		expect(['', 'ce soir', '45:00', undefined].map(readClock)).toEqual([undefined, undefined, undefined, undefined]);
	});

	it('une heure déjà passée vaut pour le soir, sauf si on raconte', () => {
		expect(aheadOf(at('09:00'), at('14:00'), 'douche', 'mets une douche à 9h')).toBe(at('21:00'));
		expect(aheadOf(at('11:00'), at('14:00'), 'déjeuner', 'j’ai mangé à 11h')).toBe(at('11:00'));
		expect(aheadOf(at('15:00'), at('14:00'), 'douche', 'douche à 15h')).toBe(at('15:00'));
	});

	const ops = (list: unknown[], said: string, now = '08:00') => applyOps(undefined, list, known, false, '', { said, catalog: known, plan: day, now: at(now) });

	it('un décalage relatif garde l’heure calculée par l’IA', () => {
		expect(ops([{ op: 'move', id: 'dîner', start: '20:30' }], 'décale le dîner de 30 minutes').edits).toEqual([{ op: 'place', id: id('Dîner'), start: at('20:30'), duration: undefined }]);
	});

	it('décale la suite, tout, ou avance sans passer avant ce qui précède', () => {
		const starts = (list: PlanEdit[]) => list.map(e => ('start' in e ? dayClock(e.start) : e.op));
		expect(starts(ops([{ op: 'shift', minutes: 30 }], 'je suis en retard', '19:50').edits)).toEqual(['20:30']);
		expect(ops([{ op: 'shift', minutes: 30 }], 'je suis en retard', '20:10').edits).toEqual([{ op: 'resize', id: id('Dîner'), duration: 75 }]);
		expect(starts(ops([{ op: 'shift', minutes: 30 }], 'décale tout de 30 min', '19:50').edits)).toEqual(['20:30', '21:15', '22:00']);
		expect(starts(ops([{ op: 'shift', minutes: -30 }], 'avance tout de 30 min', '19:45').edits)).toEqual(['19:45', '20:30', '21:15']);
		expect(ops([{ op: 'shift' }], 'décale tout').problems).toHaveLength(1);
	});

	it('distingue heure donnée, ajout en plus et simple question', () => {
		expect(isPrecise('mets-la à 21h')).toBe(true);
		expect(isPrecise('ajoute une douche le soir')).toBe(false);
		expect(wantsAnother('encore une pause')).toBe(true);
		expect(asksChange('décale le dîner')).toBe(true);
		expect(asksChange('à quelle heure je mange ?')).toBe(false);
	});

	it('reprend l’heure habituelle de l’activité', () => {
		expect(usualOf('dîner', 'evening', known)?.start).toBe(at('20:00'));
		expect(usualOf('dîner', 'morning', known)).toBeUndefined();
	});
});

describe('nommer une activité du planning', () => {
	const week = parseWeekNote(WEEK.replace('- 23:00 Coucher', '- 22:00 - 22:55 Film ou vidéos (remplissage)\n- 23:00 Coucher').replace('- 20:45 Lecture', '- 20:45 Lecture au lit'), 1).blocks;
	const film = (week.find(b => b.label.startsWith('Film')) as { id: string }).id;
	const slot = (label: string, said: string) => slotOf(label, said, week)?.label;

	it('reconnaît le bloc que la demande précise', () => {
		expect(slot('Regarder l’épisode de Dune', 'prépare demain, le film du soir sera [[Dune]], le dernier épisode')).toBe('Film ou vidéos');
		expect(slot('Dune', 'mets Dune à la place du film')).toBe('Film ou vidéos');
		expect(slot('regarder Dune', 'ce soir je regarde Dune')).toBe('Film ou vidéos');
		expect(slot('Yoga', 'les étirements seront du yoga')).toBe('Étirements');
	});

	it('ne remplace rien quand c’est une chose en plus', () => {
		expect(slot('regarder un tuto', 'regarder un tuto cet après-midi')).toBeUndefined();
		expect(slot('film', 'ajoute un film ce soir')).toBeUndefined();
		expect(slot('regarder Dune', 'encore un film : Dune')).toBeUndefined();
		expect(slot('appeler Sam', 'le projet est long, ajoute appeler Sam')).toBeUndefined();
		expect(slot('réunion', 'la réunion est à 15h')).toBeUndefined();
	});

	it('nomme le bloc au lieu d’ajouter, garde le lien et retire le doublon', () => {
		const said = 'le film du soir sera [[Dune (film)|Dune]]';
		const before = { busy: [], skip: [], done: [], changes: [], add: [{ label: 'Regarder Dune', duration: 60 }], unclear: [] };
		const { constraints, edits, problems } = applyOps(before, [{ op: 'add', label: 'Regarder Dune', duration: 60 }], week, false, '', { said, catalog: week, now: at('08:00') });
		expect(problems).toEqual([]);
		expect(constraints.names).toEqual([{ id: film, label: 'Regarder [[Dune (film)|Dune]]', duration: 60 }]);
		expect(constraints.add).toEqual([]);
		expect(edits).toContainEqual({ op: 'remove', id: 'add:regarder dune' });
		expect(before.add).toHaveLength(1);
	});

	it('ne retire pas le bloc que l’IA croit devoir remplacer', () => {
		const { constraints, edits } = applyOps(undefined, [{ op: 'remove', id: 'film' }, { op: 'add', label: 'Dune' }], week, false, '', { said: 'mets Dune à la place du film', catalog: week, now: at('08:00') });
		expect(constraints).toMatchObject({ skip: [], add: [], names: [{ id: film, label: 'Dune' }] });
		expect(edits.some(e => e.op === 'remove')).toBe(false);
	});

	it('retrouve un bloc par son nouveau nom, et lui rend l’ancien', () => {
		const named = { busy: [], skip: [], done: [], changes: [], add: [], names: [{ id: film, label: '[[Dune]]' }], unclear: [] };
		expect(applyOps(named, [{ op: 'remove', id: 'dune' }], week).constraints.skip).toEqual([film]);
		expect(applyOps(named, [{ op: 'rename', id: 'dune', label: 'Film ou vidéos' }], week).constraints.names).toBeUndefined();
	});

	it('renomme un ajout et un moment pris sans changer leur heure', () => {
		const c = { busy: [{ start: at('15:00'), end: at('16:00'), label: 'Réunion' }], skip: [], done: [], changes: [], add: [], unclear: [] };
		const plan: PlacedBlock[] = [{ id: 'busy:900:reunion', label: 'Réunion', kind: 'fixed', start: at('15:00'), end: at('16:00') }];
		const { constraints, edits } = applyOps(c, [{ op: 'rename', id: 'm1', label: 'Réunion avec Sam' }], week, false, '', { plan, now: at('08:00') });
		expect(constraints.busy[0].label).toBe('Réunion avec Sam');
		expect(edits).toEqual([{ op: 'remove', id: 'busy:900:reunion' }, { op: 'place', id: 'busy:900:reunion avec sam', start: at('15:00'), duration: 60 }]);
	});

	const TWO = `## Mardi
- 10:00 Lever (30 min, essentiel)
- 18:00 - 19:00 Cours de danse (fixe)
## Tous les jours
- 21:00 Douche (30 min, essentiel)
- 20:30 - 22:00 Film ou vidéos (remplissage, sans cours de danse)
- 22:00 Exercices (45 min, min 20)
- 22:30 - 23:30 Film ou vidéos (remplissage, avec cours de danse)
- 23:30 Lecture (40 min, min 15)
- 00:15 Coucher
`;
	const thursday = parseWeekNote(TWO, 4).blocks;
	const here = new Set(activeWeek({ blocks: thursday, busy: [], removed: [] }).map(b => b.id));

	it('vise la ligne qui vaut ce jour-là, pas celle des soirs de danse', () => {
		const [usual, dance] = thursday.filter(b => b.label === 'Film ou vidéos').sort((a, b) => a.start - b.start);
		expect([here.has(usual.id), here.has(dance.id)]).toEqual([true, false]);
		const alias = `b${thursday.indexOf(dance) + 1}`;
		const { constraints } = applyOps(undefined, [{ op: 'rename', id: alias, label: 'Film ou vidéos : [[Dune]]' }], thursday, true, '', { said: 'le film du soir sera [[Dune]], le dernier épisode', active: here });
		expect(constraints.names).toEqual([{ id: usual.id, label: '[[Dune]]', duration: 60 }]);
	});

	it('ne montre pas à l’IA les lignes d’un autre jour', () => {
		const text = otherDaySection({ blocks: thursday, busy: [], plan: [], removed: [], fresh: true, date: '2031-01-02', title: 'jeudi', prefix: 'x' });
		expect(text.match(/Film ou vidéos/g)).toHaveLength(1);
	});

	it('donne à un film choisi le temps qu’il lui faut', () => {
		const [piece]: PlacedBlock[] = [{ id: film, label: 'Film', kind: 'filler', start: at('22:10'), end: at('22:45') }];
		expect(roomFor([piece], 60)).toEqual({ op: 'place', id: film, start: at('22:10'), duration: 60, solid: true });
		expect(roomFor([{ ...piece, end: at('23:05') }], 60)).toBeUndefined();
		expect(roomFor([piece], undefined)).toBeUndefined();
	});

	it('ne place pas un ajout sans heure avant le lever', () => {
		const added = planDay({ blocks: thursday.concat(parseWeekNote(TWO, 2).blocks.filter(b => b.label === 'Lever')).sort((a, b) => a.start - b.start), busy: [], now: at('05:00'), constraints: { busy: [], skip: [], done: [], changes: [], add: [{ label: 'Couture', duration: 60 }], unclear: [] } });
		expect(added.blocks.find(b => b.label === 'Couture')?.start).toBe(at('10:30'));
	});

	it('garde le film de la soirée quand autre chose prend son heure', () => {
		const known = parseWeekNote(`## Tous les jours
- 20:00 Dîner (45 min, essentiel)
- 21:00 - 22:00 Film (remplissage)
- 23:30 Coucher
`, 4).blocks;
		const current = planDay({ blocks: known, busy: [], now: at('14:00') }).blocks;
		const dinner = known.find(b => b.label === 'Dîner')!.id;
		const { blocks } = editPlan({ current, known, busy: [], now: at('14:00'), edits: [{ op: 'place', id: dinner, start: at('21:15') }] });
		const movie = blocks.find(b => b.label === 'Film');
		expect(movie).toBeDefined();
		expect(blocks.filter(b => b !== movie && b.start < movie!.end && b.end > movie!.start)).toEqual([]);
		expect(movie!.end).toBeLessThanOrEqual(at('23:30'));
	});

	it('raccourcit la lecture quand un long film dépasse le coucher', () => {
		const known = parseWeekNote(`## Tous les jours
- 21:30 - 22:30 Film (remplissage)
- 22:30 Lecture (40 min, min 15)
- 23:15 Coucher
`, 4).blocks;
		const current = planDay({ blocks: known, busy: [], now: at('14:00') }).blocks;
		const movie = known.find(b => b.label === 'Film')!.id;
		const { blocks } = editPlan({ current, known, busy: [], now: at('14:00'), edits: [{ op: 'place', id: movie, start: at('21:30'), duration: 150, solid: true }] });
		expect(blocks.map(b => [b.label, b.end - b.start])).toEqual([['Film', 150], ['Lecture', 15], ['Coucher', 0]]);
	});

	it('écrit le nom du jour, puis revient à celui de la semaine type', () => {
		const placed: PlacedBlock[] = [{ id: film, label: 'Film ou vidéos', kind: 'filler', start: at('22:00'), end: at('22:55'), raw: '- 22:00 - 22:55 Film ou vidéos' }];
		const names = [{ id: film, label: 'Dune' }];
		const named = withNames(placed, week, names);
		expect(named[0]).toEqual({ id: film, label: 'Dune', kind: 'filler', start: at('22:00'), end: at('22:55') });
		expect(withNames(named, week, [], names)[0].label).toBe('Film ou vidéos');
		expect(relink('Voir Dune', 'voir [[Dune]]')).toBe('Voir [[Dune]]');
	});
});

describe('semaine type donnée à l’IA', () => {
	const NOTE = '---\ntags: x\n---\nMes règles : pas d’effort avant midi.\n\n## Lundi\n- 09:00 Lever\n- 18:00 - 19:00 Rendez-vous Très Secret (privé)\n- 20:00 Dîner (sans rendez-vous tres secret)\n';

	it('garde les règles écrites et l’ordre des lignes', () => {
		const text = weekNoteText(NOTE, '[privé]');
		expect(text).toContain('pas d’effort avant midi');
		expect(text).toContain('- 09:00 Lever');
		expect(text).not.toContain('tags:');
	});

	it('masque les activités privées partout où elles reviennent', () => {
		const text = weekNoteText(NOTE, '[privé]');
		expect(text).not.toMatch(/secret/i);
		expect(text).toContain('- 18:00 - 19:00 [privé]');
		expect(text).toContain('- 20:00 Dîner');
	});
});
