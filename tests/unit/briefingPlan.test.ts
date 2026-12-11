import { describe, it, expect } from 'vitest';
import { App, TFile } from 'obsidian';
import { ObsidianTask } from '../../src/models/task';
import { buildDayPlan, deferOptions, goalsWithoutTask, groupUpcoming, humanTiming, lastCompletionByFile, matchGoal, planToMarkdown, rescheduleLine, selectAdvanceTasks } from '../../src/services/briefingPlan';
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

	it('garde le jour dans le plan et fait des retards des décisions', () => {
		const plan = buildDayPlan(data({
			oneThingTask: grandPapa,
			overdueTasks: [grandPapa, courrier, photos],
			todayTasks: [devis],
			upcomingTasks: [dentiste]
		}));
		expect(plan.capacity).toBe(3);
		expect(plan.focus?.title).toBe('Appeler Grand Papa');
		expect(plan.next.map(t => t.title)).toEqual(['Relire le devis']);
		// À priorité égale, le retard le plus ancien passe d'abord
		expect(plan.decisions.map(t => t.title)).toEqual(['Trier les photos', 'Envoyer le courrier CPAM']);
		expect(plan.upcoming.map(t => t.title)).toEqual(['Chercher un dentiste']);
	});

	it('remplit le plan avec le jour jusqu’à la capacité, le reste devient des décisions', () => {
		const jour = ['A', 'B', 'C', 'D'].map(x => task(`Tâche ${x}`, { scheduledDate: TODAY }));
		const plan = buildDayPlan(data({ todayTasks: jour }));
		expect([plan.focus, ...plan.next].map(t => t?.title)).toEqual(['Tâche A', 'Tâche B', 'Tâche C']);
		expect(plan.decisions.map(t => t.title)).toEqual(['Tâche D']);
	});

	it('ne repropose pas une décision mise de côté', () => {
		const plan = buildDayPlan(data({
			oneThingTask: grandPapa,
			overdueTasks: [grandPapa, courrier, photos],
			todayTasks: [devis],
			dismissed: [`task:${courrier.filePath}:${courrier.lineNumber}`]
		}));
		expect(plan.decisions.map(t => t.title)).toEqual(['Trier les photos']);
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
		expect(buildDayPlan(data({ ...base, isRecoveryMode: true })).decisions).toHaveLength(2);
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

describe('Pour avancer : ce qui compte sans date', () => {
	const site = [
		task('Écrire la page d’accueil', { filePath: '1 Projets/Site perso.md', lineNumber: 4 }),
		task('Choisir l’hébergeur', { filePath: '1 Projets/Site perso.md', lineNumber: 9 })
	];
	const livre = task('Relire le chapitre 3', { filePath: '1 Projets/Livre.md', lineNumber: 2 });
	const sante = task('Prendre rendez-vous chez le kiné', { filePath: 'Perso/Divers.md', lineNumber: 5, domainTags: ['#santé'] });
	const vrac = task('Acheter des ampoules', { filePath: 'Perso/Courses.md', lineNumber: 1 });
	const datee = task('Payer la facture', { filePath: '1 Projets/Livre.md', lineNumber: 7, dueDate: '2026-12-10' });
	const base = {
		tasks: [...site, livre, sante, vrac, datee],
		today: TODAY,
		projects: ['Site perso', 'Livre'],
		goals: ['Prendre soin de ma santé'],
		limit: 3
	};

	it('prend la première action de chaque projet, d’un objectif, jamais une note quelconque', () => {
		const titles = selectAdvanceTasks(base).map(a => a.task.title);
		expect(titles).toContain('Écrire la page d’accueil');
		expect(titles).not.toContain('Choisir l’hébergeur');
		expect(titles).toContain('Prendre rendez-vous chez le kiné');
		expect(titles).not.toContain('Acheter des ampoules');
		expect(titles).not.toContain('Payer la facture');
	});

	it('fait passer d’abord ce qui est à l’arrêt depuis longtemps', () => {
		const items = selectAdvanceTasks({
			...base,
			goals: [],
			limit: 1,
			lastDoneByFile: { '1 Projets/Site perso.md': '2026-12-03', '1 Projets/Livre.md': '2026-11-10' }
		});
		expect(items).toEqual([{ task: livre, source: 'Livre', idleDays: 24, goal: undefined }]);
	});

	it('relie une tâche à un objectif par un mot significatif, accents compris', () => {
		expect(matchGoal(sante, ['Prendre soin de ma santé'])).toBe('Prendre soin de ma santé');
		expect(matchGoal(vrac, ['Prendre soin de ma santé'])).toBeUndefined();
	});

	it('écarte ce qui est déjà dans le plan ou mis de côté, et une tâche qui a des sous-tâches ouvertes', () => {
		const parent = task('Préparer le voyage', { filePath: '1 Projets/Voyage.md', lineNumber: 1, subtasks: [task('Réserver le train', { filePath: '1 Projets/Voyage.md', lineNumber: 2 })] });
		const items = selectAdvanceTasks({
			...base,
			tasks: [...base.tasks, parent, ...parent.subtasks],
			projects: [...base.projects, 'Voyage'],
			exclude: new Set([`${livre.filePath}:${livre.lineNumber}`]),
			limit: 5
		});
		const titles = items.map(a => a.task.title);
		expect(titles).not.toContain('Relire le chapitre 3');
		expect(titles).not.toContain('Préparer le voyage');
		expect(titles).toContain('Réserver le train');
	});

	it('devient la tâche principale quand rien n’est dû aujourd’hui', () => {
		const plan = buildDayPlan(data({ undatedTasks: base.tasks, projects: base.projects }));
		expect(plan.focus?.title).toBe('Relire le chapitre 3');
		expect(plan.advance.map(a => a.task.title)).toEqual(['Écrire la page d’accueil']);
	});

	it('retrouve le dernier jour coché de chaque note', () => {
		expect(lastCompletionByFile({
			a: { taskId: 'Livre.md::Relire', completedAt: '2026-11-10T10:00:00' },
			b: { taskId: 'Livre.md::Écrire', completedAt: '2026-11-20T10:00:00' },
			c: { taskId: 'Site.md::^abc', completedAt: 'pas une date' }
		})).toEqual({ 'Livre.md': '2026-11-20' });
	});

	it('entre dans le plan affiché, sauf en reprise et les jours de faible énergie à une seule', () => {
		const due = task('Appeler la banque', { scheduledDate: TODAY });
		const over = { undatedTasks: base.tasks, projects: base.projects, todayTasks: [due], oneThingTask: due };
		expect(buildDayPlan(data(over)).advance).toHaveLength(2);
		expect(buildDayPlan(data({ ...over, energy: 2 })).advance).toHaveLength(1);
		expect(buildDayPlan(data({ ...over, isRecoveryMode: true })).advance).toHaveLength(0);
		const [, user] = MorningBriefingService.buildBriefingMessages(data(over));
		expect(user.content).toContain('Pour avancer (note « Livre », aucune tâche cochée dans cette note) : [sans date] - [ ] Relire le chapitre 3');
	});
});

describe('Un plan cohérent', () => {
	const demain = task('Préparer le plan de sécurité', { dueDate: '2026-12-05' });
	const lundi = task('Appeler la secrétaire du médecin', { dueDate: '2026-12-07', priority: 'high' });
	const retard = task('Renvoyer le formulaire', { dueDate: '2026-12-02' });

	it('ne complète pas le plan avec une échéance à venir, même prioritaire', () => {
		const plan = buildDayPlan(data({
			oneThingTask: retard,
			overdueTasks: [retard],
			priorityTasks: [lundi],
			upcomingTasks: [lundi, demain]
		}));
		expect(plan.focus?.title).toBe('Renvoyer le formulaire');
		expect(plan.next).toHaveLength(0);
		// « Bientôt » suit le calendrier : demain avant lundi
		expect(plan.upcoming.map(t => t.title)).toEqual(['Préparer le plan de sécurité', 'Appeler la secrétaire du médecin']);
	});

	it('ne reprend pas une priorité d’hier devenue une échéance à venir', () => {
		const plan = buildDayPlan(data({
			upcomingTasks: [lundi],
			previousFocus: { date: '2026-12-03', title: lundi.title, done: false, carry: 0, task: lundi }
		}));
		expect(plan.focus).toBeUndefined();
		expect(plan.upcoming.map(t => t.title)).toEqual(['Appeler la secrétaire du médecin']);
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

describe('Objectif sans tâche', () => {
	const objectif = 'Préparer le Projet d’Application Educative pour un déploiement local en janvier';

	it('ne relie pas un objectif à une tâche par un verbe ou un mois', () => {
		expect(matchGoal(task('Préparer le Plan Individuel de Mise en Sécurité'), [objectif])).toBeUndefined();
		expect(matchGoal(task('Rendre le dossier en janvier'), [objectif])).toBeUndefined();
		expect(matchGoal(task('Écrire les écrans de l’application'), [objectif])).toBe(objectif);
	});

	it('repère l’objectif qu’aucune tâche ne sert, sans juger un objectif sans mot distinctif', () => {
		expect(goalsWithoutTask([objectif, 'Faire mieux'], [task('Préparer le PIMS')])).toEqual([objectif]);
		expect(goalsWithoutTask([objectif], [task('Tester l’appli', { domainTags: ['#educative'] })])).toEqual([]);
	});

	it('montre la carte, sauf objectif mis de côté', () => {
		const prefs = normalizeBriefingPreferences({ ...DEFAULT_BRIEFING_PREFERENCES, goals: objectif });
		expect(buildDayPlan(data({ prefs, stalledGoals: [objectif] })).stalledGoals).toEqual([objectif]);
		expect(buildDayPlan(data({ prefs, stalledGoals: [objectif], dismissed: [`goal:${objectif}`] })).stalledGoals).toEqual([]);
	});
});

describe('Bientôt, jour par jour', () => {
	const demain = ['Aspirateur', 'Serpillère', 'Plan de sécurité', 'Tock'].map(x => task(x, { dueDate: '2026-12-05' }));
	const lundi = task('Appeler la secrétaire', { dueDate: '2026-12-07' });

	it('regroupe par jour, dans l’ordre, et signale un jour chargé', () => {
		const days = groupUpcoming([lundi, ...demain], TODAY, 3);
		expect(days.map(d => [d.label, d.tasks.length, d.busy])).toEqual([['demain', 4, true], ['lundi', 1, false]]);
	});

	it('ne juge pas chargé un jour sous trois tâches, même à faible capacité', () => {
		expect(groupUpcoming(demain.slice(0, 2), TODAY, 1)[0].busy).toBe(false);
	});

	it('garde toute la semaine dans le plan', () => {
		const plan = buildDayPlan(data({ upcomingTasks: [lundi, ...demain] }));
		expect(plan.upcoming).toHaveLength(5);
	});
});
