import { describe, it, expect } from 'vitest';
import { App, TFile } from 'obsidian';
import {
	DEFAULT_BRIEFING_PREFERENCES,
	BriefingPreferences,
	goalList,
	normalizeBriefingPreferences,
	parseClock
} from '../../src/models/briefingPreferences';
import {
	computeDayContext,
	customInstructionsBlock,
	dayCapacityFactor,
	describeDayContext,
	describeProfile,
	profileNoteBody,
	readProfileNote,
	sharedStyleGuidelines,
	suggestedTaskCount
} from '../../src/services/briefingContext';
import { buildDayPlan } from '../../src/services/briefingPlan';
import { MorningBriefingService, BriefingVaultData } from '../../src/services/morningBriefingService';
import { EveningReviewService, EveningVaultData } from '../../src/services/eveningReviewService';
import { ObsidianTask } from '../../src/models/task';
import { adjustLength, appendInstruction } from '../../src/views/briefingTuneBar';

const prefs = (over: Partial<BriefingPreferences> = {}): BriefingPreferences =>
	normalizeBriefingPreferences({ ...DEFAULT_BRIEFING_PREFERENCES, ...over });

/** 2026-12-05 est un samedi, 2026-12-07 un lundi. */
const at = (iso: string) => new Date(iso);

describe('Préférences des briefings', () => {
	it('complète des réglages anciens ou invalides', () => {
		const p = normalizeBriefingPreferences({
			tone: 'inconnu',
			length: 'court',
			workDays: [1, 2, 2, 9, -1, 1.5],
			morningSections: { quickWins: false, inexistante: true },
			goals: 42
		});
		expect(p.tone).toBe('chaleureux');
		expect(p.length).toBe('court');
		expect(p.workDays).toEqual([1, 2]);
		expect(p.morningSections.quickWins).toBe(false);
		expect(p.morningSections.closing).toBe(true);
		expect('inexistante' in p.morningSections).toBe(false);
		expect(p.eveningSections.reflection).toBe(false);
		expect(p.goals).toBe('');
		expect(normalizeBriefingPreferences(undefined)).toEqual(DEFAULT_BRIEFING_PREFERENCES);
	});

	it('ne partage pas les objets des valeurs par défaut', () => {
		const p = normalizeBriefingPreferences(undefined);
		p.morningSections.closing = false;
		p.workDays.push(3);
		expect(DEFAULT_BRIEFING_PREFERENCES.morningSections.closing).toBe(true);
		expect(DEFAULT_BRIEFING_PREFERENCES.workDays).toEqual([]);
	});

	it('lit les objectifs ligne à ligne, puces comprises', () => {
		expect(goalList({ goals: '- Lancer le site\n\n2. Courir 3 fois par semaine\n  * Finir la formation  ' }))
			.toEqual(['Lancer le site', 'Courir 3 fois par semaine', 'Finir la formation']);
	});

	it('comprend les heures « 9:30 », « 09h30 » et refuse le reste', () => {
		expect(parseClock('9:30')).toBe(570);
		expect(parseClock('09h30')).toBe(570);
		expect(parseClock('24:00')).toBeUndefined();
		expect(parseClock('')).toBeUndefined();
	});
});

describe('Type de journée', () => {
	const week = prefs({ workDays: [1, 2, 3, 4, 5], workStart: '09:00', workEnd: '17:00' });

	it('reconnaît un jour de repos et allège le volume', () => {
		const ctx = computeDayContext(week, at('2026-12-05T08:00:00'));
		expect(ctx.weekday).toBe('samedi');
		expect(ctx.isWorkDay).toBe(false);
		expect(ctx.nextWorkDay).toBe('lundi');
		expect(ctx.remainingMinutes).toBeUndefined();
		expect(dayCapacityFactor(ctx)).toBe(0.6);
		expect(describeDayContext(ctx, 'morning')).toContain('n\'est pas un jour travaillé');
		expect(suggestedTaskCount(null, 5, dayCapacityFactor(ctx))).toBe(2);
	});

	it('tient compte du temps de travail restant en cours de journée', () => {
		const ctx = computeDayContext(week, at('2026-12-07T14:30:00'));
		expect(ctx.isWorkDay).toBe(true);
		expect(ctx.remainingMinutes).toBe(150);
		expect(dayCapacityFactor(ctx)).toBeCloseTo(150 / 480);
		expect(describeDayContext(ctx, 'morning')).toContain('il reste environ 2 h 30 de travail (fin à 17:00)');
		// Avant le début de la journée : rien n'est retiré
		const early = computeDayContext(week, at('2026-12-07T07:45:00'));
		expect(dayCapacityFactor(early)).toBe(1);
		expect(describeDayContext(early, 'morning')).not.toContain('il reste');
	});

	it('signale une journée de travail terminée', () => {
		const ctx = computeDayContext(week, at('2026-12-07T18:10:00'));
		expect(ctx.remainingMinutes).toBe(0);
		expect(dayCapacityFactor(ctx)).toBe(0.25);
		expect(describeDayContext(ctx, 'morning')).toContain('la journée de travail est terminée');
	});

	it('le vendredi soir, ne reporte rien sur le week-end', () => {
		const ctx = computeDayContext(week, at('2026-12-04T20:00:00'));
		expect(ctx.tomorrowIsWorkDay).toBe(false);
		expect(describeDayContext(ctx, 'evening')).toContain('Demain n\'est pas un jour travaillé (reprise lundi)');
	});

	it('reste muet sans jours ni horaires renseignés', () => {
		const ctx = computeDayContext(DEFAULT_BRIEFING_PREFERENCES, at('2026-12-05T15:00:00'));
		expect(ctx.isWorkDay).toBeUndefined();
		expect(dayCapacityFactor(ctx)).toBe(1);
		expect(describeDayContext(ctx, 'morning')).toBe('');
	});
});

describe('Profil et consignes', () => {
	it('décrit le profil, la note de profil et les objectifs', () => {
		const text = describeProfile(prefs({ profile: 'Graphiste indépendante', goals: 'Lancer le site' }), 'Je préfère le matin.');
		expect(text).toContain('Profil décrit par l\'utilisateur');
		expect(text).toContain('  Graphiste indépendante');
		expect(text).toContain('note de profil');
		expect(text).toContain('  - Lancer le site');
		expect(describeProfile(DEFAULT_BRIEFING_PREFERENCES)).toBe('');
	});

	it('place la consigne propre au briefing après les instructions générales', () => {
		const block = customInstructionsBlock('Sois concis.', 'Commence par le sport.', 'le briefing du matin');
		expect(block.indexOf('Sois concis.')).toBeLessThan(block.indexOf('Pour le briefing du matin :\nCommence par le sport.'));
		expect(customInstructionsBlock('', '  ', 'x')).toBe('');
	});

	it('applique le ton et la longueur choisis', () => {
		const style = sharedStyleGuidelines({ tone: 'direct', length: 'court' });
		expect(style).toContain('Ton factuel et concis');
		expect(style).toContain('Format court');
		expect(sharedStyleGuidelines()).toContain('chaleureux, direct et mature');
	});

	it('lit la note de profil sans ses propriétés, et jamais une note exclue', async () => {
		const file = new TFile();
		file.path = 'Moi.md';
		file.extension = 'md';
		const app = {
			vault: {
				getFileByPath: (p: string) => (p === 'Moi.md' ? file : null),
				cachedRead: async () => '---\ntags: [moi]\n---\nJe travaille mieux le matin.'
			},
			metadataCache: { getFirstLinkpathDest: () => null }
		} as unknown as App;
		expect(await readProfileNote(app, 'Moi')).toBe('Je travaille mieux le matin.');
		expect(await readProfileNote(app, 'Moi.md', () => true)).toBeUndefined();
		expect(await readProfileNote(app, '')).toBeUndefined();
		expect(await readProfileNote(app, 'Absente')).toBeUndefined();
		expect(profileNoteBody('---\na: 1\n---\n')).toBeUndefined();
	});
});

describe('Réglage rapide depuis le briefing', () => {
	it('change la longueur d’un cran, en butée aux extrémités', () => {
		expect(adjustLength('normal', 'shorter')).toBe('court');
		expect(adjustLength('court', 'shorter')).toBe('court');
		expect(adjustLength('normal', 'longer')).toBe('detaille');
		expect(adjustLength('detaille', 'longer')).toBe('detaille');
	});

	it('ajoute une consigne en puce, sans doublon', () => {
		expect(appendInstruction('', 'Pas plus de deux tâches')).toBe('- Pas plus de deux tâches');
		const once = appendInstruction('Sois bref.', '- Pas plus de deux tâches');
		expect(once).toBe('Sois bref.\n- Pas plus de deux tâches');
		expect(appendInstruction(once, 'pas plus de deux tâches')).toBe(once);
		expect(appendInstruction(once, '   ')).toBe(once);
	});
});

const task = (title: string, extra: Partial<ObsidianTask> = {}): ObsidianTask => ({
	title,
	completed: false,
	status: 'todo',
	lineNumber: 3,
	filePath: 'Projets/Site.md',
	rawText: `- [ ] ${title}`,
	indentLevel: 0,
	...extra
} as ObsidianTask);

describe('Briefing du matin personnalisé', () => {
	const base = (over: Partial<BriefingVaultData> = {}): BriefingVaultData => ({
		dateStr: '2026-12-05',
		formattedDate: 'Samedi 5 décembre 2026',
		energy: 5,
		modeText: 'Mode Équilibré',
		overdueTasks: [],
		todayTasks: [task('Maquette de la page d’accueil', { dueDate: '2026-12-05' })],
		priorityTasks: [],
		inboxTasks: [],
		projectTasks: [],
		quickWinTasks: [task('Répondre au mail de Paul', { lineNumber: 8 })],
		projects: [],
		contacts: [],
		...over
	});

	it('envoie le profil, les objectifs, le type de journée et la consigne du matin', () => {
		const p = prefs({
			profile: 'Graphiste indépendante',
			goals: 'Lancer le site du studio',
			workDays: [1, 2, 3, 4, 5],
			tone: 'coach',
			morningInstructions: 'Commence par le sport.'
		});
		const [system, user] = MorningBriefingService.buildBriefingMessages(base({
			prefs: p,
			dayContext: computeDayContext(p, at('2026-12-05T08:30:00')),
			stalledGoals: ['Lancer le site du studio']
		}));
		expect(system.content).toContain('Graphiste indépendante');
		expect(system.content).toContain('- Lancer le site du studio');
		expect(user.content).toContain('AFFICHÉ(S) EN CARTE AVEC UN BOUTON POUR EN DÉFINIR LA PROCHAINE ÉTAPE : « Lancer le site du studio »');
		expect(system.content).toContain('samedi) n\'est pas un jour travaillé');
		expect(system.content).toContain('Ton de coach bienveillant');
		expect(system.content).toContain('Pour le briefing du matin :\nCommence par le sport.');
	});

	it('omet les parties désactivées', () => {
		const p = prefs({
			goals: 'Lancer le site',
			morningSections: { ...DEFAULT_BRIEFING_PREFERENCES.morningSections, quickWins: false, vigilance: false, closing: false, goals: false }
		});
		const data = base({ prefs: p, stalledGoals: ['Lancer le site'] });
		const [system, user] = MorningBriefingService.buildBriefingMessages(data);
		expect(system.content).not.toContain('Facultatif : une courte phrase pratique');
		expect(system.content).not.toContain('une échéance importante des prochains jours');
		expect(user.content).not.toContain('PROCHAINE ÉTAPE');
		expect(buildDayPlan(data).stalledGoals).toHaveLength(0);
		expect(system.content).toContain('CE QUE TU ÉCRIS');
		expect(buildDayPlan(data).starter).toBeUndefined();
	});

	it('garde le déroulé habituel sans préférences', () => {
		const data = base();
		const [system, user] = MorningBriefingService.buildBriefingMessages(data);
		expect(system.content).toContain('Facultatif : une courte phrase pratique');
		expect(system.content).not.toContain('aucune tâche ouverte ne fait avancer');
		expect(buildDayPlan(data).starter?.title).toBe('Répondre au mail de Paul');
		expect(user.content).toContain('Pour démarrer (quelques minutes)');
	});
});

describe('Revue du soir personnalisée', () => {
	const base = (over: Partial<EveningVaultData> = {}): EveningVaultData => ({
		dateStr: '2026-12-04',
		formattedDate: 'Vendredi 4 décembre 2026',
		completedTodayTasks: [task('Maquette de la page d’accueil', { completed: true, status: 'done' })],
		coinsEarnedToday: 0,
		unfinishedTodayTasks: [task('Relire le devis', { dueDate: '2026-12-04', lineNumber: 9 })],
		overdueTasks: [],
		inboxNotes: ['Idée vrac'],
		projects: [],
		contacts: [],
		gamificationEnabled: false,
		...over
	});

	it('ajoute la question du soir, retire les parties désactivées et vise le prochain jour travaillé', () => {
		const p = prefs({
			goals: 'Lancer le site du studio',
			workDays: [1, 2, 3, 4, 5],
			eveningInstructions: 'Pas de travail le vendredi soir.',
			eveningSections: { ...DEFAULT_BRIEFING_PREFERENCES.eveningSections, reflection: true, inbox: false }
		});
		const [system, user] = EveningReviewService.buildEveningMessages(base({
			prefs: p,
			dayContext: computeDayContext(p, at('2026-12-04T20:00:00'))
		}));
		expect(system.content).toContain('**Question du Soir**');
		expect(system.content).toContain('**Objectifs**');
		expect(system.content).toContain('au prochain jour travaillé');
		expect(system.content).toContain('reprise lundi');
		expect(system.content).toContain('Pour la revue du soir :\nPas de travail le vendredi soir.');
		expect(system.content).not.toContain('**Boîte de Réception**');
		expect(user.content).not.toContain('NOTES EN BOITE DE RECEPTION');
	});

	it('garde le déroulé habituel sans préférences', () => {
		const [system, user] = EveningReviewService.buildEveningMessages(base());
		expect(system.content).toContain('**Boîte de Réception**');
		expect(system.content).toContain('**Demain en bref**');
		expect(system.content).not.toContain('**Question du Soir**');
		expect(user.content).toContain('NOTES EN BOITE DE RECEPTION');
	});
});
