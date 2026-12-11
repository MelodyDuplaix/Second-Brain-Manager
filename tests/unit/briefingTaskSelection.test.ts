import { describe, it, expect } from 'vitest';
import { ObsidianTask } from '../../src/models/task';
import { compareUrgency, isRelevantToday, stripGeneratedSections, taskTiming, timingLabel } from '../../src/services/briefingContext';
import { BriefingVaultData, MorningBriefingService, isNothingToSay, mayBeNothingToSay, notePreview, splitBriefingWord, mayBeLabel } from '../../src/services/morningBriefingService';
import { EveningReviewService, EveningVaultData } from '../../src/services/eveningReviewService';
import { DEFAULT_BRIEFING_PREFERENCES, normalizeBriefingPreferences } from '../../src/models/briefingPreferences';

const TODAY = '2026-12-04';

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

describe('Échéances vues par le briefing', () => {
	it('situe chaque tâche par rapport à aujourd’hui', () => {
		expect(timingLabel(task('a', { dueDate: '2026-12-01' }), TODAY)).toBe('[EN RETARD de 3 j]');
		expect(timingLabel(task('b', { scheduledDate: TODAY }), TODAY)).toBe('[AUJOURD\'HUI]');
		expect(timingLabel(task('c', { dueDate: '2026-12-05' }), TODAY)).toBe('[demain]');
		expect(timingLabel(task('d', { dueDate: '2026-12-07' }), TODAY)).toBe('[dans 3 j]');
		expect(timingLabel(task('e', { dueDate: '2027-01-10' }), TODAY)).toBe('[dans 37 j, pas pour aujourd\'hui]');
		expect(timingLabel(task('f', { startDate: '2026-12-10' }), TODAY)).toBe('[commence dans 6 j, pas encore à faire]');
		expect(timingLabel(task('g'), TODAY)).toBe('[sans date]');
	});

	it('retient la date la plus proche entre échéance et date prévue', () => {
		const t = task('Appeler Danielle', { dueDate: '2027-02-06', scheduledDate: '2026-12-31' });
		expect(taskTiming(t, TODAY)).toMatchObject({ kind: 'later', date: '2026-12-31' });
	});

	it('écarte du plan du jour les échéances lointaines et les tâches pas encore commencées', () => {
		expect(isRelevantToday(task('x', { dueDate: '2027-01-10' }), TODAY)).toBe(false);
		expect(isRelevantToday(task('x', { dueDate: '2026-12-10' }), TODAY)).toBe(true);
		expect(isRelevantToday(task('x', { startDate: '2026-12-10' }), TODAY)).toBe(false);
		expect(isRelevantToday(task('x'), TODAY)).toBe(true);
	});

	it('trie par priorité puis par date la plus proche', () => {
		const list = [
			task('sans date', { priority: 'high' }),
			task('lointaine', { priority: 'highest', dueDate: '2027-01-10' }),
			task('retard', { priority: 'high', dueDate: '2026-12-01' }),
			task('normale', { dueDate: '2026-11-01' })
		].sort(compareUrgency);
		expect(list.map(t => t.title)).toEqual(['lointaine', 'retard', 'sans date', 'normale']);
	});
});

describe('Choix des tâches mises en avant', () => {
	// Cas réel : une tâche ⏫⏫ due dans plus d'un mois passait avant un appel en retard
	const formulaire = task('Remplir le formulaire de la randonnée', { priority: 'highest', dueDate: '2027-01-10' });
	const grandPapa = task('Appeler Grand Papa', { priority: 'high', dueDate: '2026-12-01' });
	const dentiste = task('Chercher un dentiste', { priority: 'high', dueDate: '2026-12-07' });
	const serpillere = task('Passer la serpillère', { priority: 'high', dueDate: '2026-12-05' });
	const backup = task('Prévoir un backup', { priority: 'highest', dueDate: '2027-01-16' });
	const facile = task('Trier les photos', { difficulty: 'facile', dueDate: '2027-03-01' });
	const all = [formulaire, grandPapa, dentiste, serpillere, backup, facile];

	const selection = MorningBriefingService.selectKeyTasks({
		activeOpenTasks: all,
		todayTasks: [],
		overdueTasks: [grandPapa],
		userPrioritizedTasks: [],
		today: TODAY
	});

	it('choisit la tâche en retard comme tâche principale, pas une échéance lointaine', () => {
		expect(selection.oneThingTask?.title).toBe('Appeler Grand Papa');
	});

	it('ne met pas en avant les tâches lointaines', () => {
		const titles = selection.priorityTasks.map(t => t.title);
		expect(titles).not.toContain('Remplir le formulaire de la randonnée');
		expect(titles).not.toContain('Prévoir un backup');
		expect(titles).toEqual(['Appeler Grand Papa', 'Passer la serpillère', 'Chercher un dentiste']);
		expect(selection.quickWinTasks).toHaveLength(0);
	});

	it('signale ce qui tombe dans les prochains jours', () => {
		expect(selection.upcomingTasks.map(t => t.title)).toEqual(['Passer la serpillère', 'Chercher un dentiste']);
	});

	it('ne fait pas d’une échéance à venir la tâche principale quand rien ne presse', () => {
		const calm = MorningBriefingService.selectKeyTasks({
			activeOpenTasks: [formulaire, dentiste],
			todayTasks: [],
			overdueTasks: [],
			userPrioritizedTasks: [],
			today: TODAY
		});
		expect(calm.oneThingTask).toBeUndefined();
		expect(calm.upcomingTasks.map(t => t.title)).toEqual(['Chercher un dentiste']);
	});
});

describe('Données envoyées au briefing du matin', () => {
	const grandPapa = task('Appeler Grand Papa', { priority: 'high', dueDate: '2026-12-01' });
	const base = (over: Partial<BriefingVaultData> = {}): BriefingVaultData => ({
		dateStr: TODAY,
		formattedDate: 'Vendredi 4 décembre 2026',
		energy: 5,
		modeText: 'Mode Équilibré',
		overdueTasks: [grandPapa],
		oneThingTask: grandPapa,
		todayTasks: [],
		upcomingTasks: [task('Chercher un dentiste', { dueDate: '2026-12-07' })],
		priorityTasks: [],
		inboxTasks: [],
		projectTasks: [],
		inboxNotePreviews: [{ path: '2 Inbox/Demande CPAM.md', name: 'Demande CPAM', preview: 'Formulaire à envoyer' }],
		folders: ['5 Perso/Administratif'],
		projects: [],
		contacts: [],
		...over
	});

	it('envoie le plan affiché, étiqueté, et demande un seul point d’attention ou rien', () => {
		const [system, user] = MorningBriefingService.buildBriefingMessages(base());
		expect(user.content).toContain('PLAN DU JOUR DÉJÀ AFFICHÉ');
		expect(user.content).toContain('Tâche principale : [EN RETARD de 3 j] - [ ] Appeler Grand Papa');
		expect(user.content).not.toContain('Ensuite : [dans 3 j] - [ ] Chercher un dentiste');
		expect(user.content).toContain('AFFICHÉES DANS « BIENTÔT » JOUR PAR JOUR :\n[dans 3 j] - [ ] Chercher un dentiste');
		expect(system.content).toContain('une ligne « PREMIER PAS : » suivie d\'une seule phrase');
		expect(system.content).toContain('pour lancer la tâche principale « Appeler Grand Papa »');
		expect(system.content).toContain('ENSUITE, FACULTATIF — une ligne « À NOTER : » suivie de 2 phrases au plus');
		expect(system.content).toContain('UN seul point d\'attention');
		expect(system.content).toContain('ta réponse s\'arrête au premier pas');
		expect(system.content).not.toContain('Le sens de la journée');
		expect(system.content).toContain('Ne liste pas les tâches du plan');
		expect(user.content).toMatch(/Donne le premier pas de la tâche principale, puis, s'il y en a un, le point d'attention du jour\.$/);
	});

	it('sans tâche principale : un point d’attention, ou RIEN', () => {
		const [system, user] = MorningBriefingService.buildBriefingMessages(base({ overdueTasks: [], oneThingTask: undefined }));
		expect(system.content).toContain('CE QUE TU ÉCRIS (2 phrases au plus');
		expect(system.content).toContain('réponds exactement RIEN');
		expect(system.content).not.toContain('PREMIER PAS');
		expect(user.content).toMatch(/Donne le point d'attention du jour, ou RIEN\.$/);
	});

	it('reconnaît « rien à signaler », y compris pendant l’écriture', () => {
		expect(isNothingToSay('RIEN')).toBe(true);
		expect(isNothingToSay(' **Rien.** ')).toBe(true);
		expect(isNothingToSay('Rien ne presse, mais [[Dentiste]] attend.')).toBe(false);
		expect(mayBeNothingToSay('RI')).toBe(true);
		expect(mayBeNothingToSay('Ton rendez')).toBe(false);
	});

	it('mode « ranger » : propose de ranger les notes', () => {
		const [system, user] = MorningBriefingService.buildBriefingMessages(base());
		expect(user.content).toContain('NOTES EN VRAC À RANGER');
		expect(user.content).toContain('Dossiers existants');
		expect(system.content).toContain('"move_note"');
	});

	it('mode « traiter » : les notes sont en cartes, l’IA n’en cite que les noms non protégés', () => {
		const prefs = normalizeBriefingPreferences({ ...DEFAULT_BRIEFING_PREFERENCES, inboxMode: 'process' });
		const [system, user] = MorningBriefingService.buildBriefingMessages(base({
			prefs,
			inboxNotePreviews: [],
			inboxNotes: [
				{ path: '2 Inbox/Demande CPAM.md', name: 'Demande CPAM', created: '2026-11-20', kind: 'note' },
				{ path: '2 Inbox/Journal intime.md', name: 'Journal intime', created: '2026-11-21', kind: 'note', private: true }
			]
		}));
		expect(user.content).toContain('BOÎTE DE RÉCEPTION : 2 note(s) à traiter');
		expect(user.content).toContain('cartes « À traiter »');
		expect(user.content).toContain('[[Demande CPAM]]');
		expect(user.content).not.toContain('Journal intime');
		expect(user.content).not.toContain('Dossiers existants');
		expect(system.content).toContain('les plus anciennes notes de la boîte de réception à traiter');
		expect(system.content).not.toContain('"move_note"');
	});

	it('mode « ignorer » : ne parle pas des notes', () => {
		const prefs = normalizeBriefingPreferences({ ...DEFAULT_BRIEFING_PREFERENCES, inboxMode: 'ignore' });
		const [, user] = MorningBriefingService.buildBriefingMessages(base({ prefs }));
		expect(user.content).not.toContain('Demande CPAM');
	});
});

describe('Revue du soir et boîte de réception', () => {
	const data = (inboxMode: 'file' | 'process'): EveningVaultData => ({
		dateStr: TODAY,
		formattedDate: 'Vendredi 4 décembre 2026',
		completedTodayTasks: [],
		coinsEarnedToday: 0,
		unfinishedTodayTasks: [task('Relire le devis', { dueDate: TODAY })],
		overdueTasks: [],
		inboxNotes: ['Demande CPAM'],
		folders: ['5 Perso'],
		projects: [],
		contacts: [],
		prefs: normalizeBriefingPreferences({ ...DEFAULT_BRIEFING_PREFERENCES, inboxMode })
	});

	it('étiquette les tâches ouvertes et adapte la boîte de réception au mode choisi', () => {
		const [fileSystem, fileUser] = EveningReviewService.buildEveningMessages(data('file'));
		expect(fileUser.content).toContain('[AUJOURD\'HUI] - [ ] Relire le devis');
		expect(fileSystem.content).toContain('suggère brièvement où ranger les notes');
		const [processSystem, processUser] = EveningReviewService.buildEveningMessages(data('process'));
		expect(processSystem.content).toContain('Ne propose jamais de la déplacer');
		expect(processUser.content).not.toContain('Dossiers existants');
	});
});

describe('Contexte envoyé', () => {
	it('retire les requêtes Tasks et Dataview de la note du jour', () => {
		const note = '# Journal\n\nRDV dentiste à 14h.\n\n```tasks\nnot done\ndue today\n```\n\n```dataview\nLIST\n```\n\nFin.';
		const out = stripGeneratedSections(note) ?? '';
		expect(out).toContain('RDV dentiste à 14h.');
		expect(out).not.toContain('not done');
		expect(out).not.toContain('LIST');
	});

	it('donne un aperçu lisible des notes à traiter', () => {
		const raw = '---\ntags: [inbox]\n---\n# Demande CPAM\n\nEnvoyer le formulaire S3705.\n```js\nx\n```\nAvant le 15.';
		expect(notePreview(raw, 300)).toBe('Envoyer le formulaire S3705. Avant le 15.');
		expect(notePreview(raw, 10)).toBe('Envoyer le…');
	});
});

describe('Premier pas de la tâche principale', () => {
	it('sépare le premier pas du point d’attention', () => {
		expect(splitBriefingWord('PREMIER PAS : Ouvre Doctolib et note deux noms.\nÀ NOTER : Demain est chargé.'))
			.toEqual({ firstStep: 'Ouvre Doctolib et note deux noms.', note: 'Demain est chargé.' });
		expect(splitBriefingWord('**Premier pas :** Ouvre Doctolib.'))
			.toEqual({ firstStep: 'Ouvre Doctolib.', note: '' });
		expect(splitBriefingWord('PREMIER PAS : Ouvre Doctolib.\nA noter : RIEN'))
			.toEqual({ firstStep: 'Ouvre Doctolib.', note: '' });
		expect(splitBriefingWord('Rien ne presse, mais [[Dentiste]] attend.'))
			.toEqual({ firstStep: '', note: 'Rien ne presse, mais [[Dentiste]] attend.' });
	});

	it('n’affiche pas une étiquette en cours d’écriture', () => {
		expect(mayBeLabel('PREMI')).toBe(true);
		expect(mayBeLabel('**À NO')).toBe(true);
		expect(mayBeLabel('Ton rendez')).toBe(false);
	});
});
