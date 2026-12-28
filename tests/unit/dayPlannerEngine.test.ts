import { describe, it, expect } from 'vitest';
import { dayClock, dayMinutes, emptyConstraints, headingDays, parseWeekNote } from '../../src/models/dayPlanner';
import type { DayConstraints } from '../../src/models/dayPlanner';
import { BusyItem, PlanInput, mealsToAsk, planDay, sameActivity } from '../../src/services/dayPlannerEngine';

const NOTE = `---
tags: [exemple]
---
# Ma semaine
- 08:00 ligne hors d'une section de jour

## Tous les jours
- 09:00 Lever
- 10:00 Lecture du courrier (1 h, min 30)
- 13:00 Déjeuner (60 min, min 30, essentiel)
- 14:30 Projet (90 min, min 45, tâches)
- 15:00 - 19:30 Temps libre (film ou jeux) (remplissage)
- 20:00 Dîner (45 min, min 30, essentiel)
- 20:45 Douche (30 min, min 15, essentiel)
- 22:00 Messages (45 min, min 20)
- 00:15 Coucher

## Lundi
- 18:00 - 19:30 Cours de danse (fixe)
`;
const at = (clock: string) => dayMinutes(clock) as number;
const busy = (start: string, end: string, label = 'réunion'): BusyItem => ({ start: at(start), end: at(end), label });
const plan = (over: Partial<PlanInput> = {}, weekday = 3) =>
	planDay({ blocks: parseWeekNote(NOTE, weekday).blocks, busy: [], now: at('09:00'), ...over });
const show = (r: ReturnType<typeof planDay>) => r.blocks.map(b => `${dayClock(b.start)}-${dayClock(b.end)} ${b.label}`);
const find = (r: ReturnType<typeof planDay>, label: string) => r.blocks.find(b => b.label === label);
const constraints = (over: Partial<DayConstraints>): DayConstraints => ({ ...emptyConstraints(), ...over });

describe('semaine type', () => {
	it('reconnaît les jours nommés dans un titre', () => {
		expect([...headingDays('Lundi, mardi')!].sort()).toEqual([1, 2]);
		expect([...headingDays('Du lundi au vendredi')!].sort()).toEqual([1, 2, 3, 4, 5]);
		expect([...headingDays('Week-end')!].sort()).toEqual([0, 6]);
		expect([...headingDays('Every day except Sunday')!].sort()).toEqual([1, 2, 3, 4, 5, 6]);
		expect([...headingDays('Tous les jours sauf lundi et mardi')!].sort()).toEqual([0, 3, 4, 5, 6]);
		expect(headingDays('Comment ça marche')).toBeNull();
	});

	it('lit les durées, options et heures après minuit', () => {
		const { blocks, unreadable } = parseWeekNote(NOTE, 1);
		expect(unreadable).toEqual([]);
		expect(blocks.map(b => b.id)).toEqual(['lever', 'lecture-du-courrier', 'dejeuner', 'projet', 'temps-libre-film-ou-jeux', 'cours-de-danse', 'diner', 'douche', 'messages', 'coucher']);
		expect(blocks.find(b => b.id === 'dejeuner')).toMatchObject({ kind: 'essential', start: 780, duration: 60, min: 30 });
		expect(blocks.find(b => b.id === 'projet')?.tasks).toBe(true);
		expect(blocks.find(b => b.id === 'coucher')).toMatchObject({ start: 1455, duration: 0 });
		expect(parseWeekNote(NOTE, 3).blocks.some(b => b.id === 'cours-de-danse')).toBe(false);
	});

	it('lit les activités sous un sous-titre du jour', () => {
		const note = '## Lundi\n### Matin\n- 08:00 Lever\n### Soir\n- 23:00 Coucher\n## Notes\n- 10:00 rien\n### Mardi\n- 09:00 Marché';
		expect(parseWeekNote(note, 1).blocks.map(b => b.id)).toEqual(['lever', 'coucher']);
		expect(parseWeekNote(note, 2).blocks.map(b => b.id)).toEqual(['marche']);
	});

	it('signale une ligne ou une option illisible au lieu de l’ignorer', () => {
		const { blocks, unreadable } = parseWeekNote('## Lundi\n- midi : manger\n- 10:00 Sport (45 min, peut-être)', 1);
		expect(unreadable).toHaveLength(2);
		expect(blocks).toHaveLength(1);
	});
});

describe('placement', () => {
	it('suit la semaine type quand rien ne gêne', () => {
		expect(show(plan())).toEqual([
			'09:00-09:00 Lever', '10:00-11:00 Lecture du courrier', '13:00-14:00 Déjeuner', '14:30-16:00 Projet',
			'16:00-19:30 Temps libre (film ou jeux)', '20:00-20:45 Dîner', '20:45-21:15 Douche', '22:00-22:45 Messages', '00:15-00:15 Coucher'
		]);
	});

	it('garde le déjeuner entre une réunion et des courses, et raccourcit le reste', () => {
		const r = plan({ busy: [busy('09:30', '12:25'), busy('14:00', '15:30', 'courses')] });
		expect(find(r, 'Déjeuner')).toMatchObject({ start: 780, end: 840 });
		expect(find(r, 'Lecture du courrier')).toMatchObject({ start: at('12:25'), end: at('13:00') });
		expect(find(r, 'Projet')?.start).toBe(at('15:30'));
	});

	it('raccourcit un essentiel plutôt que de l’éloigner beaucoup', () => {
		const lunch = find(plan({ busy: [busy('10:00', '12:45'), busy('13:30', '16:00')] }), 'Déjeuner');
		expect(lunch).toMatchObject({ start: at('12:45'), end: at('13:30') });
	});

	it('ne replace pas une activité déjà notée, ni le dîner un soir de restaurant', () => {
		const r = plan({ busy: [busy('12:30', '13:15', 'déjeuner avec [[Sam]]'), busy('19:30', '21:30', 'restaurant')] });
		expect(find(r, 'Déjeuner')).toBeUndefined();
		expect(find(r, 'Dîner')).toBeUndefined();
		expect(r.left).toEqual([]);
		expect(sameActivity('Déjeuner', 'petit-déjeuner')).toBe(false);
	});

	it('ne prévoit pas de cuisiner un soir de restaurant', () => {
		const blocks = parseWeekNote('## Lundi\n- 19:30 Cuisine (30 min)\n- 20:00 Dîner (45 min, essentiel)\n- 23:30 Coucher', 1).blocks;
		const labels = (items: BusyItem[]) => planDay({ blocks, busy: items, now: at('18:00') }).blocks.map(b => b.label);
		expect(labels([])).toEqual(['Cuisine', 'Dîner', 'Coucher']);
		expect(labels([busy('19:30', '21:30', 'restaurant')])).toEqual(['Coucher']);
	});

	it('signale ce qui n’a pas de place, mais pas ce dont l’heure est passée', () => {
		expect(plan({ busy: [busy('10:30', '16:35')] }).left).toContain('Déjeuner');
		const evening = plan({ now: at('19:00') });
		expect(evening.left).toEqual([]);
		expect(find(evening, 'Déjeuner')).toBeUndefined();
	});

	it('repousse le coucher seulement si une sortie finit plus tard', () => {
		expect(find(plan({ busy: [busy('22:00', '01:30', 'concert')] }), 'Coucher')?.start).toBe(at('01:30'));
		expect(find(plan({ busy: [busy('21:00', '23:30')] }), 'Coucher')?.start).toBe(at('00:15'));
	});

	it('signale une activité à heure fixe en conflit', () => {
		const r = plan({ busy: [busy('18:30', '19:00')] }, 1);
		expect(r.left).toContain('Cours de danse');
	});

	it('applique les contraintes sans descendre un essentiel sous son minimum', () => {
		const r = plan({ constraints: constraints({
			busy: [{ start: at('16:00'), end: at('17:00'), label: 'dentiste' }],
			skip: ['messages'],
			changes: [{ id: 'diner', duration: 5 }, { id: 'projet', start: at('17:00'), duration: 45 }],
			add: [{ label: 'appeler la banque', duration: 15, latest: at('12:00') }]
		}) });
		expect(find(r, 'dentiste')).toMatchObject({ start: at('16:00'), kind: 'fixed' });
		expect(find(r, 'Messages')).toBeUndefined();
		expect(find(r, 'Dîner')).toMatchObject({ start: at('20:00'), end: at('20:30') });
		expect(find(r, 'Projet')).toMatchObject({ start: at('17:00'), end: at('17:45') });
		expect(find(r, 'appeler la banque')!.end).toBeLessThanOrEqual(at('12:00'));
	});

	it('ne double pas une contrainte déjà dans l’agenda', () => {
		const r = plan({ busy: [busy('16:00', '17:00', 'Dr Martin')], constraints: constraints({ busy: [{ start: at('16:00'), end: at('17:00'), label: 'dentiste' }] }) });
		expect(find(r, 'dentiste')).toBeUndefined();
	});

	it('en cours de journée, garde le passé et ne recalcule que la suite', () => {
		const first = plan();
		const r = plan({ now: at('17:00'), previous: first.blocks, busy: [busy('18:00', '19:00')] });
		expect(find(r, 'Projet')).toMatchObject({ start: at('14:30'), end: at('16:00') });
		expect(show(r).filter(l => l.includes('Temps libre'))).toEqual(['16:00-18:00 Temps libre (film ou jeux)', '19:00-19:30 Temps libre (film ou jeux)']);
		expect(new Set(r.blocks.map(b => b.id)).size).toBe(r.blocks.length);
	});

	it('ne remet pas un bloc retiré', () => {
		expect(find(plan({ removed: ['temps-libre-film-ou-jeux~2'] }), 'Temps libre (film ou jeux)')).toBeUndefined();
	});

	describe('soirée qui dépend d’une autre activité', () => {
		const EVENING = `## Lundi
- 18:00 - 19:30 Cours de sport (fixe)
- 19:30 - 20:00 Trajet (fixe, avec cours de sport)
- 19:30 Dîner (45 min, essentiel, sans cours de sport)
- 20:30 Dîner déjà prêt (30 min, essentiel, avec cours de sport)
- 21:00 Appel (30 min, avec Sam)
- 23:30 Coucher`;
		const blocks = parseWeekNote(EVENING, 1).blocks;
		const labels = (over: Partial<PlanInput> = {}) => planDay({ blocks, busy: [], now: at('17:00'), ...over }).blocks.map(b => b.label);
		const withSport = ['Cours de sport', 'Trajet', 'Dîner déjà prêt', 'Appel', 'Coucher'];

		it('bascule quand l’activité est annulée ou retirée', () => {
			expect(labels()).toEqual(withSport);
			expect(labels({ constraints: constraints({ skip: ['cours-de-sport'] }) })).toEqual(['Dîner', 'Appel', 'Coucher']);
			expect(labels({ removed: ['cours-de-sport'] })).toEqual(['Dîner', 'Appel', 'Coucher']);
		});

		it('ne bascule pas quand elle est faite, ou notée à une autre heure', () => {
			expect(labels({ removed: ['cours-de-sport'], done: ['cours-de-sport'] })).toEqual(withSport.slice(1));
			expect(labels({ removed: ['cours-de-sport'], busy: [busy('17:30', '19:00', 'cours de sport')] })).toEqual(withSport.slice(1));
		});

		it('garde dans l’intitulé une parenthèse qui ne nomme aucune activité', () => {
			const read = parseWeekNote('## Lundi\n- 21:00 - 21:30 Appel (avec Sam)', 1);
			expect(read.blocks[0]).toMatchObject({ label: 'Appel (avec Sam)', duration: 30 });
			expect(read.unreadable).toEqual([]);
		});
	});

	it('place les ajouts sans heure après la semaine type, sans la décaler', () => {
		const add = ['tri du bureau', 'tester un logiciel', 'jeu vidéo'].map(label => ({ label, duration: 45 }));
		const usual = plan({ now: at('12:50') });
		const r = plan({ now: at('12:50'), constraints: constraints({ add }) });
		for (const label of ['Déjeuner', 'Projet', 'Dîner', 'Douche', 'Messages']) expect(find(r, label)).toEqual(find(usual, label));
		add.forEach(a => expect(find(r, a.label)!.start).toBeGreaterThanOrEqual(at('16:00')));
		expect(r.left).toEqual(usual.left);
	});

	it('n’ajoute pas ce que la semaine type prévoit déjà, sauf si l’heure en est passée', () => {
		const blocks = parseWeekNote('## Lundi\n- 14:00 Ménage : lessive (20 min)\n- 23:30 Coucher', 1).blocks;
		const run = (now: string) => planDay({ blocks, busy: [], now: at(now), constraints: constraints({ add: [{ label: 'une lessive', duration: 30 }] }) });
		expect(run('10:00').covered).toEqual([{ label: 'une lessive', by: 'Ménage : lessive' }]);
		expect(run('10:00').blocks.map(b => b.label)).toEqual(['Ménage : lessive', 'Coucher']);
		expect(run('19:00').blocks.map(b => b.label)).toEqual(['une lessive', 'Coucher']);
	});

	it('ne replace pas un ajout déjà noté aujourd’hui, même formulé autrement, sauf avec une heure', () => {
		const noted = [busy('12:55', '13:30', 'tester navigateurs (inbox)'), busy('11:00', '12:00', 'ménage : lessive')];
		const run = (label: string, start?: number) => plan({ now: at('13:34'), busy: noted, constraints: constraints({ add: [{ label, duration: 20, ...(start ? { start } : {}) }] }) });
		for (const label of ['test navigateurs 2 Inbox', 'une lessive']) {
			expect(run(label).already).toEqual([label]);
			expect(find(run(label), label)).toBeUndefined();
		}
		expect(find(run('tester le clavier'), 'tester le clavier')).toBeDefined();
		expect(find(run('test navigateurs', at('16:30')), 'test navigateurs')?.start).toBe(at('16:30'));
	});

	it('reconnaît un ajout retiré même si l’IA le reformule', () => {
		const add = [{ label: 'tester navigateurs (inbox)', duration: 30 }, { label: 'tester clavier', duration: 30 }];
		const r = plan({ removed: ['add:tester navigateurs (2 notes inbox)'], constraints: constraints({ add }) });
		expect(find(r, 'tester navigateurs (inbox)')).toBeUndefined();
		expect(find(r, 'tester clavier')).toBeDefined();
	});

	describe('bon sens sur l’heure', () => {
		const blocks = parseWeekNote(`## Lundi
- 10:30 Réveil et petit-déjeuner (30 min, essentiel, avant 12:00)
- 11:00 Brossage des dents (10 min, essentiel, avant 14:00)
- 13:00 Déjeuner (45 min, essentiel)
- 19:40 Cuisine (20 min, essentiel)
- 20:00 Dîner (45 min, essentiel)
- 23:30 Coucher`, 1).blocks;
		const input = (now: string, over: Partial<PlanInput> = {}): PlanInput => ({ blocks, busy: [], now: at(now), ...over });
		const labels = (i: PlanInput) => planDay(i).blocks.map(b => b.label);
		const ask = (i: PlanInput) => mealsToAsk(i).map(b => b.label);

		it('à 13 h, les dents sont supposées brossées ; à 11 h 30, pas encore', () => {
			expect(planDay(input('13:00')).assumed).toEqual(['Brossage des dents']);
			expect(labels(input('13:00'))).not.toContain('Brossage des dents');
			expect(labels(input('11:30'))).toContain('Brossage des dents');
		});

		it('compte à partir de la fin de ce qui occupait l’heure', () => {
			// Réunion de 11 h à 12 h : à 13 h 35, les dents sont faites quand même
			expect(labels(input('13:35', { busy: [busy('11:00', '12:00')] }))).not.toContain('Brossage des dents');
			expect(labels(input('13:00', { busy: [busy('10:45', '12:50')] }))).toContain('Brossage des dents');
		});

		it('ne suppose jamais un repas pris : il est à demander', () => {
			expect(ask(input('11:00'))).toEqual(['Réveil et petit-déjeuner']);
			expect(ask(input('13:00'))).toEqual(['Déjeuner']);
			expect(ask(input('15:00'))).toEqual(['Déjeuner']);
			expect(labels(input('15:00'))).toContain('Déjeuner');
			expect(ask(input('17:30'))).toEqual([]);
		});

		it('ne demande pas ce qui est noté, déjà dit ou prévu plus tôt', () => {
			expect(ask(input('13:30', { busy: [busy('12:30', '13:15', 'repas avec Sam')] }))).toEqual([]);
			expect(ask(input('13:30', { removed: ['dejeuner'], done: ['dejeuner'] }))).toEqual([]);
			expect(ask(input('14:30', { previous: planDay(input('10:00')).blocks }))).toEqual([]);
		});

		it('dîner déjà pris : rien à cuisiner', () => {
			expect(labels(input('19:30', { removed: ['diner'], done: ['diner'] }))).toEqual(['Coucher']);
		});
	});

	it('respecte exactement une heure demandée si elle est libre', () => {
		const r = plan({ constraints: constraints({ changes: [{ id: 'messages', start: at('19:30') }], add: [{ label: 'courses', duration: 40, start: at('13:10') }] }) });
		expect(find(r, 'Messages')?.start).toBe(at('19:30'));
		expect(find(r, 'courses')?.start).toBe(at('13:10'));
		expect(find(r, 'Déjeuner')!.end).toBeLessThanOrEqual(at('13:10'));
		expect(find(r, 'Dîner')).toBeDefined();
	});

	it('redemandée, une activité prend le premier trou suffisant, même loin de son heure', () => {
		// Courrier : 10:00, donc plus rien après 14:00 d'habitude
		const items = [busy('14:00', '15:15'), busy('15:55', '19:30')];
		const late = { busy: items, now: at('14:28') };
		const changes = [{ id: 'lecture-du-courrier', anytime: true }];
		expect(find(plan({ ...late, removed: ['dejeuner'] }), 'Lecture du courrier')).toBeUndefined();
		const r = plan({ ...late, removed: ['dejeuner'], constraints: constraints({ changes }) });
		expect(show(r)).toContain('15:15-15:55 Lecture du courrier');
		expect(r.left).not.toContain('Lecture du courrier');
		// Un repas pas encore pris garde la priorité sur ce créneau
		expect(show(plan({ ...late, constraints: constraints({ changes }) }))).toContain('15:15-15:55 Déjeuner');
	});

	it('dit quelle ligne a fait écarter une activité, et la place si elle est redemandée', () => {
		const { blocks } = parseWeekNote('## Lundi\n- 18:00 Appel maman (15 min)\n- 19:00 Douche rapide (15 min)', 1);
		const input = { blocks, busy: [busy('18:30', '18:45', 'Appel banque'), busy('17:00', '17:20', 'douche')], now: at('16:00') };
		expect(planDay(input).doubtful).toEqual([{ label: 'Appel maman', by: 'Appel banque' }]);
		expect(planDay({ ...input, busy: [busy('18:30', '18:45', 'appel à maman')] }).doubtful).toEqual([]);
		const again = planDay({ ...input, constraints: constraints({ changes: [{ id: 'appel-maman', anytime: true }] }) });
		expect(again.blocks.map(b => b.label)).toContain('Appel maman');
		expect(again.doubtful).toEqual([]);
	});

	it('avant de dire « pas de place », essaie les trous restants', () => {
		// 14:00 passé, le courrier n'a plus sa place habituelle ; le trou d'avant le dîner convient
		const r = plan({ busy: [busy('10:00', '15:00')], now: at('10:00') });
		expect(show(r)).toContain('19:30-20:00 Lecture du courrier');
		expect(r.left).not.toContain('Lecture du courrier');
		const full = plan({ busy: [busy('10:00', '15:00'), busy('19:30', '23:59')], now: at('10:00') });
		expect(full.left).toContain('Lecture du courrier');
		// Une activité du soir ne passe pas au matin
		const evening = plan({ busy: [busy('20:00', '03:00')] });
		expect(evening.left).toContain('Messages');
		expect(find(evening, 'Messages')).toBeUndefined();
	});

	it('tient ses garanties sur des journées quelconques', () => {
		// Générateur déterministe : les cas sont les mêmes à chaque lancement
		let seed = 42;
		const rand = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
		for (let i = 0; i < 1500; i++) {
			const items: BusyItem[] = Array.from({ length: rand(5) }, () => {
				const start = at('09:00') + rand(168) * 5;
				return { start, end: start + 15 + rand(36) * 5, label: 'imprévu' };
			});
			const now = at('07:00') + rand(150) * 5;
			const r = plan({ busy: items, now }, rand(7));
			const solid = r.blocks.filter(b => b.end > b.start);
			for (const a of solid) {
				// Un cours à heure fixe déjà commencé reste affiché à son heure
				if (a.kind !== 'fixed') expect(a.start).toBeGreaterThanOrEqual(now);
				for (const b of [...solid.filter(x => x !== a), ...items]) expect(a.start < b.end && a.end > b.start).toBe(false);
			}
			// Un déjeuner absent est toujours signalé, et seulement si 30 minutes ne tiennent nulle part entre 11 h et 17 h
			if (!find(r, 'Déjeuner') && now <= at('11:00')) {
				expect(r.left).toContain('Déjeuner');
				for (let s = at('11:00'); s + 30 <= at('17:00'); s += 5) {
					expect(items.some(b => s < b.end && s + 30 > b.start)).toBe(true);
				}
			}
		}
	});
});

describe('relevé avec un vrai modèle', () => {
	const at = (h: number, m = 0) => h * 60 + m;
	const week = parseWeekNote('## Tous les jours\n- 10:00 Nouvelles (30 min, min 15)\n- 12:30 Déjeuner (60 min, essentiel)\n- 14:00 Projet (90 min)\n- 23:30 Coucher\n', 1).blocks;

	it('un bloc replacé plus tard ne disparaît pas au recalcul suivant', () => {
		const first = planDay({ blocks: week, busy: [{ start: at(13, 5), end: at(13, 30), label: 'courrier' }], now: at(13, 5) });
		const was = first.blocks.find(b => b.label === 'Nouvelles');
		expect(was).toBeDefined();
		const next = planDay({ blocks: week, busy: [{ start: at(13, 5), end: at(13, 30), label: 'courrier' }], now: at(14, 20), previous: first.blocks });
		expect(next.blocks.find(b => b.label === 'Nouvelles')?.start).toBe(was?.start);
	});

	it('un ajout « avant » une heure passée est placé quand même', () => {
		const constraints = { ...emptyConstraints(), add: [{ label: 'nouvelles', duration: 30, latest: at(17) }] };
		const { blocks, left } = planDay({ blocks: week, busy: [], now: at(17, 3), constraints });
		expect([...blocks.map(b => b.label), ...left]).toContain('nouvelles');
	});

	it('« seulement avec » vaut « avec »', () => {
		const { blocks, unreadable } = parseWeekNote('## Lundi\n- 17:00 Trajet (30 min, seulement avec cours)\n- 18:00 Cours (60 min)\n', 1);
		expect(unreadable).toEqual([]);
		expect(blocks[0].onlyWith).toBe('cours');
	});
});

it('une lecture demandée après l’heure du coucher repousse le coucher', () => {
	const { blocks } = parseWeekNote('## Lundi\n- 23:30 Lecture (30 min)\n- 00:30 Coucher\n', 1);
	const constraints = { ...emptyConstraints(), changes: [{ id: blocks[0].id, start: 24 * 60 + 40, duration: 20 }] };
	const plan = planDay({ blocks, busy: [], now: 24 * 60 + 20, constraints }).blocks;
	expect(plan.map(b => `${dayClock(b.start)} ${b.label}`)).toEqual(['00:40 Lecture', '01:00 Coucher']);
});
