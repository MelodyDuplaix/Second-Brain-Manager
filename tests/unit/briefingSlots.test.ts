import { describe, it, expect } from 'vitest';
import { ObsidianTask } from '../../src/models/task';
import { assignSlots, daySlots, eventRange, freeSlots, slotText } from '../../src/services/briefingSlots';
import { buildDayPlan, planSlots, planToMarkdown } from '../../src/services/briefingPlan';
import { BriefingVaultData, MorningBriefingService } from '../../src/services/morningBriefingService';

const TODAY = '2026-12-04';
const h = (hh: number, mm = 0) => hh * 60 + mm;

let line = 0;
const task = (title: string, extra: Partial<ObsidianTask> = {}): ObsidianTask => ({
	title,
	completed: false,
	status: 'todo',
	lineNumber: ++line,
	filePath: 'Tâches.md',
	rawText: `- [ ] ${title}`,
	indentLevel: 0,
	...extra
} as ObsidianTask);

describe('Créneaux libres', () => {
	it('trouve les trous entre les rendez-vous, sans les trop courts', () => {
		const busy = [{ start: h(9, 30), end: h(10) }, { start: h(12), end: h(14) }, { start: h(14, 20), end: h(15) }];
		expect(freeSlots(busy, h(9), h(18)).map(slotText)).toEqual(['09:00–09:30', '10:00–12:00', '15:00–18:00']);
	});

	it('gère les rendez-vous qui se chevauchent et ceux hors de la journée', () => {
		const busy = [{ start: h(7), end: h(8, 30) }, { start: h(10), end: h(11) }, { start: h(10, 30), end: h(12) }, { start: h(21), end: h(22) }];
		expect(freeSlots(busy, h(8), h(20)).map(slotText)).toEqual(['08:30–10:00', '12:00–20:00']);
	});

	it('donne à la tâche principale le premier créneau assez long, aux suivantes les autres dans l’ordre', () => {
		const slots = [{ start: h(9), end: h(9, 30) }, { start: h(10), end: h(11, 30) }, { start: h(14), end: h(15) }];
		const out = assignSlots(slots, ['principale', 'deuxième', 'troisième', 'quatrième']);
		expect(slotText(out.get('principale')!)).toBe('10:00–11:30');
		expect(slotText(out.get('deuxième')!)).toBe('09:00–09:30');
		expect(slotText(out.get('troisième')!)).toBe('14:00–15:00');
		expect(out.has('quatrième')).toBe(false);
	});

	it('coupe à minuit un rendez-vous qui déborde sur la veille', () => {
		expect(eventRange('2026-12-03T23:00:00', '2026-12-04T01:00:00', TODAY)).toEqual({ start: 0, end: 60 });
		expect(eventRange('2026-12-04T10:00:00', '2026-12-04T10:00:00', TODAY)).toBeNull();
	});

	it('ne dit rien sans rendez-vous à heure fixe, et part de maintenant dans les heures de travail', () => {
		const tk = task('Chercher un dentiste');
		expect(daySlots({ busy: [], tasks: [tk] })).toBeNull();
		const slots = daySlots({
			busy: [{ start: h(14), end: h(15) }],
			tasks: [tk],
			dayContext: { weekday: 'vendredi', time: '10:10', isWorkDay: true, workStart: '09:00', workEnd: '17:00' }
		})!;
		expect(slots.free.map(slotText)).toEqual(['10:15–14:00', '15:00–17:00']);
		expect(slotText(slots.byTask.get(`${tk.filePath}:${tk.lineNumber}`)!)).toBe('10:15–14:00');
	});
});

describe('Créneaux dans le briefing', () => {
	const dentiste = task('Chercher un dentiste', { scheduledDate: TODAY });
	const data: BriefingVaultData = {
		dateStr: TODAY,
		formattedDate: 'Vendredi 4 décembre 2026',
		currentTime: '08:40',
		energy: 5,
		modeText: 'Mode Équilibré',
		oneThingTask: dentiste,
		overdueTasks: [],
		todayTasks: [dentiste],
		priorityTasks: [],
		inboxTasks: [],
		projectTasks: [],
		projects: [],
		contacts: [],
		busyRanges: [{ start: h(9), end: h(10, 30) }, { start: h(14), end: h(15) }]
	};

	it('propose un créneau à la tâche principale, dans le texte et pour l’IA', () => {
		const plan = buildDayPlan(data);
		const slots = planSlots(data, plan);
		expect(planToMarkdown(plan, '', TODAY, [], slots)).toContain('Chercher un dentiste (aujourd’hui · 10:30–14:00)');
		const [, user] = MorningBriefingService.buildBriefingMessages(data);
		expect(user.content).toContain('Tâche principale (créneau proposé 10:30–14:00)');
		expect(user.content).toContain('CRÉNEAUX LIBRES RESTANTS ENTRE LES RENDEZ-VOUS (affichés) : 10:30–14:00, 15:00–20:00');
	});
});
