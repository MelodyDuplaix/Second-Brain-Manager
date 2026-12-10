import { describe, it, expect } from 'vitest';
import { App, TFile } from 'obsidian';
import { ObsidianTask } from '../../src/models/task';
import { buildDayPlan, deferOptions, humanTiming, planToMarkdown, rescheduleLine } from '../../src/services/briefingPlan';
import { changeTaskLine } from '../../src/services/briefingDecisions';
import { BriefingVaultData, MorningBriefingService } from '../../src/services/morningBriefingService';
import { EveningReviewService, EveningVaultData } from '../../src/services/eveningReviewService';
import {
	activeDismissals,
	dismissUntil,
	emptyBriefingMemory,
	lastFocusBefore,
	mergeBriefingMemory,
	normalizeBriefingMemory,
	recordFocus,
	setFocusOutcome
} from '../../src/models/briefingMemory';
import { DEFAULT_BRIEFING_PREFERENCES, normalizeBriefingPreferences } from '../../src/models/briefingPreferences';

const TODAY = '2026-12-04'; // vendredi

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

const data = (over: Partial<BriefingVaultData> = {}): BriefingVaultData => ({
	dateStr: TODAY,
	formattedDate: 'Vendredi 4 décembre 2026',
	energy: 5,
	modeText: 'Mode Équilibré',
	overdueTasks: [],
	todayTasks: [],
	priorityTasks: [],
	inboxTasks: [],
	projectTasks: [],
	projects: [],
	contacts: [],
	...over
});

describe('Plan du jour calculé', () => {
	const grandPapa = task('Appeler Grand Papa', { priority: 'high', dueDate: '2026-12-01' });
	const courrier = task('Envoyer le courrier CPAM', { dueDate: '2026-12-02' });
	const photos = task('Trier les photos', { dueDate: '2026-11-20' });
	const devis = task('Relire le devis', { scheduledDate: TODAY });
	const dentiste = task('Chercher un dentiste', { dueDate: '2026-12-07' });

	it('remplit le plan jusqu’à la capacité et fait du reste des décisions', () => {
		const plan = buildDayPlan(data({
			oneThingTask: grandPapa,
			overdueTasks: [grandPapa, courrier, photos],
			todayTasks: [devis],
			upcomingTasks: [dentiste]
		}));
		expect(plan.capacity).toBe(3);
		expect(plan.focus?.title).toBe('Appeler Grand Papa');
		// À priorité égale, le retard le plus ancien passe d'abord
		expect(plan.next.map(t => t.title)).toEqual(['Relire le devis', 'Trier les photos']);
		expect(plan.decisions.map(t => t.title)).toEqual(['Envoyer le courrier CPAM']);
		expect(plan.upcoming.map(t => t.title)).toEqual(['Chercher un dentiste']);
	});

	it('ne repropose pas une décision mise de côté', () => {
		const plan = buildDayPlan(data({
			oneThingTask: grandPapa,
			overdueTasks: [grandPapa, courrier, photos],
			todayTasks: [devis],
			dismissed: [`task:${courrier.filePath}:${courrier.lineNumber}`]
		}));
		expect(plan.decisions).toHaveLength(0);
	});

	it('garde en tête la priorité d’hier pas encore faite, et compte les jours', () => {
		const plan = buildDayPlan(data({
			oneThingTask: devis,
			overdueTasks: [courrier],
			todayTasks: [devis],
			previousFocus: { date: '2026-12-03', title: courrier.title, done: false, carry: 1, task: courrier }
		}));
		expect(plan.focus?.title).toBe('Envoyer le courrier CPAM');
		expect(plan.focusCarried).toBe(true);
		expect(plan.focusCarry).toBe(2);
	});

	it('n’affiche pas les décisions quand le tri est désactivé, sauf en reprise', () => {
		const prefs = normalizeBriefingPreferences({ ...DEFAULT_BRIEFING_PREFERENCES, morningSections: { ...DEFAULT_BRIEFING_PREFERENCES.morningSections, triage: false } });
		const base = { oneThingTask: grandPapa, overdueTasks: [grandPapa, courrier, photos], todayTasks: [devis], prefs };
		expect(buildDayPlan(data(base)).decisions).toHaveLength(0);
		expect(buildDayPlan(data({ ...base, isRecoveryMode: true })).decisions).toHaveLength(1);
	});

	it('dit les échéances en mots', () => {
		expect(humanTiming(grandPapa, TODAY)).toBe('en retard de 3 jours');
		expect(humanTiming(devis, TODAY)).toBe('aujourd’hui');
		expect(humanTiming(task('x', { dueDate: '2026-12-05' }), TODAY)).toBe('demain');
		expect(humanTiming(dentiste, TODAY)).toBe('lundi');
		expect(humanTiming(task('y'), TODAY)).toBe('sans date');
	});

	it('produit un texte lisible pour la note du jour', () => {
		const plan = buildDayPlan(data({ oneThingTask: grandPapa, overdueTasks: [grandPapa] }));
		const md = planToMarkdown(plan, 'Une journée calme.', TODAY, [{ time: '14:00', title: 'Dentiste' }]);
		expect(md).toContain('Une journée calme.');
		expect(md).toContain('- 14:00 : Dentiste');
		expect(md).toContain('- **Tâche principale** : Appeler Grand Papa (en retard de 3 jours)');
	});
});

describe('Reporter une tâche', () => {
	it('propose demain, le prochain jour travaillé, lundi, une semaine et un mois', () => {
		const opts = deferOptions(TODAY, { workDays: [1, 2, 3, 4, 5] });
		expect(opts.map(o => o.date)).toEqual(['2026-12-05', '2026-12-07', '2026-12-11', '2027-01-04']);
		expect(opts[1].label).toBe('Lundi (prochain jour travaillé)');
	});

	it('déplace la date qui rend la tâche due, pas une échéance lointaine', () => {
		const t = task('Préparer le dossier', { scheduledDate: '2026-12-01', dueDate: '2027-01-15' });
		const out = rescheduleLine('- [ ] Préparer le dossier ⏳ 2026-12-01 📅 2027-01-15', t, TODAY, '2026-12-07');
		expect(out).toContain('⏳ 2026-12-07');
		expect(out).toContain('📅 2027-01-15');
	});

	it('modifie la ligne dans la note et sait l’annuler', async () => {
		const file = new TFile();
		(file as any).path = 'Tâches.md';
		let content = '# Tâches\n- [ ] Appeler Grand Papa 📅 2026-12-01\n- [ ] Autre';
		const app = {
			vault: {
				getFileByPath: (p: string) => (p === 'Tâches.md' ? file : null),
				getAbstractFileByPath: () => null,
				process: async (_f: TFile, fn: (c: string) => string) => {
					content = fn(content);
					return content;
				}
			}
		} as unknown as App;
		const t = task('Appeler Grand Papa', { lineNumber: 9, dueDate: '2026-12-01' });
		const change = await changeTaskLine(app, t, l => rescheduleLine(l, t, TODAY, '2026-12-05'));
		expect(change).not.toBeNull();
		expect(content).toContain('Appeler Grand Papa 📅 2026-12-05');
		expect(await change!.undo()).toBe(true);
		expect(content).toBe('# Tâches\n- [ ] Appeler Grand Papa 📅 2026-12-01\n- [ ] Autre');
	});
});

describe('Mémoire des briefings', () => {
	const t = { filePath: 'Tâches.md', title: 'Appeler Grand Papa', lineNumber: 2 };

	it('compte les jours où la même priorité revient sans être faite', () => {
		let m = recordFocus(emptyBriefingMemory(), t, '2026-12-02');
		m = recordFocus(m, t, '2026-12-03');
		expect(m.focus?.carry).toBe(1);
		// Nouveau briefing le même jour : pas de double compte
		m = recordFocus(m, t, '2026-12-03');
		expect(m.focus?.carry).toBe(1);
		m = recordFocus(m, t, '2026-12-04');
		expect(m.focus?.carry).toBe(2);
		expect(lastFocusBefore(m, '2026-12-05')?.date).toBe('2026-12-04');
	});

	it('repart de zéro quand la priorité a été faite', () => {
		let m = recordFocus(emptyBriefingMemory(), t, '2026-12-03');
		m = setFocusOutcome(m, '2026-12-03', 'done');
		m = recordFocus(m, t, '2026-12-04');
		expect(m.focus?.carry).toBe(0);
		expect(m.previousFocus?.outcome).toBe('done');
	});

	it('oublie les mises de côté expirées et fusionne deux appareils', () => {
		let a = dismissUntil(emptyBriefingMemory(), 'note:A.md', '2026-12-10');
		a = dismissUntil(a, 'note:B.md', '2026-12-01');
		expect(activeDismissals(a, TODAY)).toEqual(['note:A.md']);
		const b = { ...recordFocus(dismissUntil(emptyBriefingMemory(), 'note:C.md', '2026-12-08'), t, TODAY), updatedAt: '2999-01-01T00:00:00.000Z' };
		const merged = mergeBriefingMemory(a, b)!;
		expect(Object.keys(merged.dismissed).sort()).toEqual(['note:A.md', 'note:B.md', 'note:C.md']);
		expect(merged.focus?.title).toBe('Appeler Grand Papa');
		expect(normalizeBriefingMemory(JSON.parse(JSON.stringify(merged)))).toEqual(merged);
	});

	it('retrouve ce qu’est devenue la priorité précédente', () => {
		const record = { date: '2026-12-03', filePath: 'Tâches.md', title: 'Appeler Grand Papa', lineNumber: 2, carry: 0 };
		const open = task('Appeler Grand Papa', { filePath: 'Tâches.md' });
		expect(MorningBriefingService.resolvePreviousFocus(record, [open], TODAY)).toMatchObject({ done: false, task: open });
		const done = task('Appeler Grand Papa', { filePath: 'Tâches.md', completed: true, status: 'done', rawText: '- [x] Appeler Grand Papa' });
		expect(MorningBriefingService.resolvePreviousFocus(record, [done], TODAY)).toMatchObject({ done: true, cancelled: false });
		expect(MorningBriefingService.resolvePreviousFocus(record, [], TODAY)).toBeUndefined();
		expect(MorningBriefingService.resolvePreviousFocus({ ...record, date: '2026-11-20' }, [open], TODAY)).toBeUndefined();
	});
});

describe('Continuité matin → soir', () => {
	it('dit à la revue du soir où en est la priorité du matin', () => {
		const evening: EveningVaultData = {
			dateStr: TODAY,
			formattedDate: 'Vendredi 4 décembre 2026',
			completedTodayTasks: [],
			coinsEarnedToday: 0,
			unfinishedTodayTasks: [],
			overdueTasks: [],
			inboxNotes: [],
			projects: [],
			contacts: [],
			morningFocus: { title: 'Appeler Grand Papa', done: false, outcome: 'notDone' },
			morningPlanTitles: ['Appeler Grand Papa', 'Relire le devis']
		};
		const [system, user] = EveningReviewService.buildEveningMessages(evening);
		expect(user.content).toContain('PLAN AFFICHÉ CE MATIN : « Appeler Grand Papa », « Relire le devis »');
		expect(user.content).toContain('PRIORITÉ CHOISIE CE MATIN : « Appeler Grand Papa » — pas faite');
		expect(system.content).toContain('où en est la priorité du matin');
	});

	it('signale au matin la priorité reprise plusieurs jours, pour la découper', () => {
		const courrier = task('Envoyer le courrier CPAM', { dueDate: '2026-12-02' });
		const [system, user] = MorningBriefingService.buildBriefingMessages(data({
			overdueTasks: [courrier],
			previousFocus: { date: '2026-12-03', title: courrier.title, done: false, carry: 1, task: courrier }
		}));
		expect(user.content).toContain('reprise du briefing précédent, 2 jour(s) d\'affilée');
		expect(user.content).toContain('PRIORITÉ DU BRIEFING PRÉCÉDENT (2026-12-03) : « Envoyer le courrier CPAM » — pas encore faite');
		expect(system.content).toContain('propose une première étape concrète');
	});
});
