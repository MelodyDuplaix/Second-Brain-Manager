import { t } from '../i18n';
import { App, Notice, normalizePath, TFile } from 'obsidian';
import { ObsidianTask } from '../models/task';
import { TaskParser } from '../parsers/taskParser';
import { TaskMutator } from '../mutators/taskMutator';
import { MatrixAdapterFactory } from '../adapters/matrixAdapter';
import { LLMService } from './llmService';
import { LLMConfig, ChatMessage } from '../models/llm';
import { TaskSafetyGuard } from './taskSafetyGuard';
import { VaultContextService } from './vaultContextService';
import { DailyNoteFormatter } from './dailyNoteFormatter';
import { GamificationService } from './gamificationService';
import { TaskSyntaxConfig, DEFAULT_SYNTAX_CONFIG } from '../models/syntaxConfig';
import { GoogleCalendarEvent } from '../models/googleCalendar';
import { GoogleCalendarService } from './googleCalendarService';
import SecondBrainPlugin from '../main';
import { extractActionBlocks } from '../utils/actionBlocks';
import { BriefingFocusRecord, activeDismissals, dismissUntil, lastFocusBefore, normalizeBriefingMemory, noteKey, pruneDismissals, recordFocus } from '../models/briefingMemory';
import { DayPlan, buildDayPlan, goalsWithoutTask, groupUpcoming, lastCompletionByFile, planSlots } from './briefingPlan';
import { TimeSlot, slotText } from './briefingSlots';
import { DailyEntryParser } from './dailyEntriesService';
import { entriesBusy } from './dayPlannerNote';
import { findDayPlan } from '../models/dayPlanner';
import { InboxNote, inboxCreated, inboxKind, inboxSource } from './briefingInbox';
import { splitTitleTags } from '../utils/text';
import { ActionDraft, ActionProposal } from '../models/actions';
import { DelegationFeature } from '../models/delegation';
import { CalendarDate } from './taskCalendarService';
import { getTaskExclusionRules } from './taskExclusionService';
import { BRIEFING_TONES, BriefingPreferences, DEFAULT_BRIEFING_PREFERENCES, goalList, normalizeBriefingPreferences } from '../models/briefingPreferences';
import {
	EVENING_SECTION_HEADER,
	MORNING_SECTION_HEADER,
	isOpenBriefingTask,
	UserRhythm,
	buildDelegatedSection,
	DayContext,
	clip,
	compareUrgency,
	computeDayContext,
	computeUserRhythm,
	customInstructionsBlock,
	dayCapacityFactor,
	describeDayContext,
	describeProfile,
	describeRhythm,
	describeVaultConventions,
	extractDailySection,
	isRelevantToday,
	localDateStr,
	readProfileNote,
	refineBriefingProposals,
	stripGeneratedSections,
	taskTiming,
	timingLabel
} from './briefingContext';
import { llmLimits } from './llmLimits';

/** Réponse attendue de l'IA quand elle n'a rien à signaler : rien n'est alors affiché. */
export const NOTHING_TO_SAY = 'RIEN';

/** L'IA n'a rien à signaler (« RIEN », éventuellement en gras ou suivi d'un point). */
export function isNothingToSay(text: string): boolean {
	return /^[\s*_]*(rien|nothing)[\s*_.!]*$/i.test(text.trim());
}

/** Pendant l'écriture : le début reçu peut encore devenir « RIEN » (on n'affiche rien en attendant). */
export function mayBeNothingToSay(partial: string): boolean {
	const word = partial.trim().replace(/^[*_]+|[*_.!]+$/g, '').toLowerCase();
	return word === '' || 'rien'.startsWith(word) || 'nothing'.startsWith(word);
}

/** Étiquettes de la réponse : le premier pas de la tâche principale, puis le point d'attention. */
const FIRST_STEP_LABEL = 'PREMIER PAS';
const NOTE_LABEL = 'À NOTER';
const FIRST_STEP_RE = /[*_]*\s*premier\s+pas\s*[*_]*\s*:\s*[*_]*/i;
const NOTE_RE = /[*_]*\s*[àa]\s+noter\s*[*_]*\s*:\s*[*_]*/i;

/**
 * Sépare la réponse de l'IA : « PREMIER PAS : … » (geste de deux minutes pour lancer la tâche principale)
 * et « À NOTER : … » (point d'attention, facultatif). Sans étiquette, tout est le point d'attention.
 * « RIEN » vaut une partie vide.
 */
export function splitBriefingWord(text: string): { firstStep: string; note: string } {
	const tidy = (part: string) => {
		const out = part.trim().replace(/^[*_\s]+|[*_\s]+$/g, '').trim();
		return isNothingToSay(out) ? '' : out;
	};
	const step = text.match(FIRST_STEP_RE);
	const note = text.match(NOTE_RE);
	if (!step && !note) return { firstStep: '', note: tidy(text) };
	const stepAt = step?.index ?? -1;
	const noteAt = note?.index ?? -1;
	const partAfter = (at: number, len: number, other: number) => text.slice(at + len, other > at ? other : text.length);
	return {
		firstStep: step ? tidy(partAfter(stepAt, step[0].length, noteAt)) : '',
		note: note ? tidy(partAfter(noteAt, note[0].length, stepAt)) : ''
	};
}

/** Pendant l'écriture : le début reçu peut encore devenir une étiquette (« PREMIER PAS : ») — rien à montrer. */
export function mayBeLabel(partial: string): boolean {
	const head = partial.trim().replace(/^[*_]+/, '').toLowerCase();
	return [FIRST_STEP_LABEL, NOTE_LABEL, 'A NOTER'].some(label => `${label.toLowerCase()} :`.startsWith(head) || `${label.toLowerCase()}:`.startsWith(head));
}

/** Début lisible d'une note : sans propriétés, titres ni blocs de code. */
export function notePreview(raw: string, max: number): string {
	const body = raw
		.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '')
		.replace(/```[\s\S]*?(```|$)/g, ' ');
	const text = body.split('\n')
		.map(l => l.trim())
		.filter(l => l && !/^#{1,6}\s/.test(l) && l !== '---')
		.join(' ')
		.replace(/\s+/g, ' ');
	return text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;
}


/**
 * Seuils du mode reprise automatique : volontairement hauts, pour qu'il ne se déclenche
 * que lorsqu'il y a vraiment un tri à faire (sinon la commande le force à la demande).
 */
export const RECOVERY_THRESHOLDS = {
	/** Les tâches en retard depuis plus d'une semaine en font partie : pas de seuil séparé */
	overdue: 10,
	inboxTasks: 12,
	inboxNotes: 12,
	inactivityDays: 7
} as const;

export interface BriefingVaultData {
	dateStr: string;
	formattedDate: string;
	currentTime?: string;
	energy: number;
	modeText: string;
	focusProject?: string;
	priorityFolders?: string[];
	priorityFiles?: string[];
	priorityTags?: string[];
	priorityProperties?: string[];
	adhocPriority?: string;
	/** Contraintes prises en compte par le planning du jour, s'il existe */
	dayConstraints?: string;
	userPrioritizedTasks?: ObsidianTask[];
	inactivityText?: string;
	inactivityDays?: number;
	isRecoveryMode?: boolean;
	quickWinTasks?: ObsidianTask[];
	oneThingTask?: ObsidianTask;
	overdueTasks: ObsidianTask[];
	staleTasks?: ObsidianTask[];
	todayTasks: ObsidianTask[];
	/** Tâches qui tombent dans les prochains jours (vigilance) */
	upcomingTasks?: ObsidianTask[];
	priorityTasks: ObsidianTask[];
	inboxTasks: ObsidianTask[];
	projectTasks: ObsidianTask[];
	looseNotes?: string[];
	inboxNotePreviews?: Array<{ path: string; name: string; preview: string }>;
	/** Objectifs (réglages) qu'aucune tâche ouverte active ne fait avancer */
	stalledGoals?: string[];
	/** Notes de la boîte de réception à traiter (mode « traiter ») */
	inboxNotes?: InboxNote[];
	folders?: string[];
	isCluttered?: boolean;
	projects: string[];
	contacts: string[];
	dailyNotePath?: string;
	dailyNoteContent?: string;
	calendarEvents?: GoogleCalendarEvent[];
	calendarEventsText?: string;
	pausedTasks?: ObsidianTask[];
	canSuggestPausedTasks?: boolean;
	customPromptInstructions?: string;
	/** Tâches ouvertes données par d'autres personnes (fonctionnalité optionnelle) */
	delegatedTasks?: ObsidianTask[];
	/** Rythme réel (historique des tâches terminées) */
	rhythm?: UserRhythm | null;
	/** Ce que la revue du soir de la veille avait prévu (continuité soir → matin) */
	previousEveningReview?: string;
	inboxFolder?: string;
	googleConnected?: boolean;
	gamificationEnabled?: boolean;
	/** Profil, objectifs, rythme et forme souhaitée (réglages des briefings) */
	prefs?: BriefingPreferences;
	/** Contenu de la note de profil choisie dans les réglages */
	profileNote?: string;
	/** Jour travaillé ou non, temps de travail restant */
	dayContext?: DayContext;
	/** Tâche principale d'un briefing précédent, et ce qu'elle est devenue */
	previousFocus?: PreviousFocus;
	/** Propositions écartées pour un temps (« Plus tard ») : clés `task:…` et `note:…` */
	dismissed?: string[];
	/** Tâches ouvertes sans date, hors boîte de réception : réserve de « Pour avancer » */
	undatedTasks?: ObsidianTask[];
	/** Dernier jour où une tâche a été cochée, par note */
	lastDoneByFile?: Record<string, string>;
	/** Plages occupées aujourd'hui par les rendez-vous à heure fixe de l'utilisateur */
	busyRanges?: TimeSlot[];
	/** Rendez-vous de l'utilisateur à afficher (heure, titre) */
	agendaItems?: Array<{ time: string; title: string }>;
}

export interface PreviousFocus {
	date: string;
	title: string;
	/** La tâche n'est plus ouverte (faite ou annulée) */
	done: boolean;
	cancelled?: boolean;
	/** Jours d'affilée où elle a déjà été reprise */
	carry: number;
	/** La tâche telle qu'elle est aujourd'hui, si elle est encore ouverte */
	task?: ObsidianTask;
}

export class MorningBriefingService {
	/**
	 * Calcule la durée d'inactivité écoulée depuis la dernière session active ou événement.
	 */
	public static calculateInactivity(lastActiveTimestamp?: string | number): { inactivityText: string; inactivityDays: number } {
		const now = Date.now();
		if (!lastActiveTimestamp) {
			return { inactivityText: t('brief.away.session'), inactivityDays: 0 };
		}

		const lastTime = typeof lastActiveTimestamp === 'string'
			? new Date(lastActiveTimestamp).getTime()
			: lastActiveTimestamp;

		if (isNaN(lastTime)) {
			return { inactivityText: t('brief.away.session'), inactivityDays: 0 };
		}

		const diffMs = Math.max(0, now - lastTime);
		const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
		const diffDays = Math.floor(diffHours / 24);

		if (diffDays >= 30) {
			const months = Math.floor(diffDays / 30);
			return { inactivityText: t('brief.away.months', { count: months }), inactivityDays: diffDays };
		} else if (diffDays >= 7) {
			const weeks = Math.floor(diffDays / 7);
			return { inactivityText: t('brief.away.weeks', { count: weeks }), inactivityDays: diffDays };
		} else if (diffDays >= 2) {
			return { inactivityText: t('brief.away.days', { count: diffDays }), inactivityDays: diffDays };
		} else if (diffDays === 1) {
			return { inactivityText: t('brief.away.yesterday'), inactivityDays: 1 };
		} else if (diffHours >= 2) {
			return { inactivityText: t('brief.away.hours', { count: diffHours }), inactivityDays: 0 };
		}

		return { inactivityText: t('brief.away.active'), inactivityDays: 0 };
	}

	/** Libellé du mode selon l'énergie déclarée. */
	public static modeTextFor(energy: number): string {
		return energy <= 3
			? 'Mode Économie (énergie faible : peu de tâches, concentre-toi sur l’essentiel et le délestage)'
			: energy <= 7
				? 'Mode Équilibré (énergie moyenne : une tâche majeure et quelques secondaires)'
				: 'Mode Plein Potentiel (énergie haute : bon jour pour les chantiers exigeants ou créatifs)';
	}

	/**
	 * Choisit les tâches mises en avant : la tâche principale, les autres tâches importantes,
	 * les petites victoires et ce qui arrive bientôt. Une tâche à échéance lointaine
	 * ou pas encore commencée n'est jamais mise en avant ; les retards et le jour passent d'abord.
	 */
	public static selectKeyTasks(input: {
		activeOpenTasks: ObsidianTask[];
		todayTasks: ObsidianTask[];
		overdueTasks: ObsidianTask[];
		userPrioritizedTasks: ObsidianTask[];
		today: string;
		quadrantOf?: (t: ObsidianTask) => string | null | undefined;
	}): { priorityTasks: ObsidianTask[]; quickWinTasks: ObsidianTask[]; oneThingTask?: ObsidianTask; upcomingTasks: ObsidianTask[] } {
		const { activeOpenTasks, todayTasks, overdueTasks, userPrioritizedTasks, today } = input;
		const quadrantOf = input.quadrantOf ?? (() => undefined);
		const relevant = (t: ObsidianTask) => isRelevantToday(t, today);
		const important = (t: ObsidianTask) => {
			const q = quadrantOf(t);
			return q === 'q1' || q === 'q2' || t.priority === 'highest' || t.priority === 'high';
		};
		const byUrgency = (list: ObsidianTask[]) => [...list].sort(compareUrgency);
		const dueNow = (t: ObsidianTask) => {
			const kind = taskTiming(t, today).kind;
			return kind === 'overdue' || kind === 'today';
		};

		// Tâches importantes : sélections de l'utilisateur puis priorités hautes, sans échéance lointaine
		const prioritySet = new Set<ObsidianTask>();
		byUrgency(userPrioritizedTasks.filter(relevant)).forEach(t => prioritySet.add(t));
		byUrgency(activeOpenTasks.filter(t => important(t) && relevant(t))).forEach(t => prioritySet.add(t));
		const priorityTasks = [...prioritySet];

		// Petites victoires : faciles ou peu coûteuses, faisables aujourd'hui
		const quickWinTasks = byUrgency(activeOpenTasks.filter(t => {
			const isLowEnergy = t.energy !== undefined && t.energy <= 3;
			const isEasy = t.difficulty?.toLowerCase() === 'facile';
			const q = quadrantOf(t);
			return (isLowEnergy || isEasy || q === 'q3' || q === 'q4') && relevant(t);
		})).slice(0, 3);

		// Tâche principale : ce qui est dû et compte le plus. Une échéance à venir n'en est jamais une :
		// sans rien de dû, le plan prend une action « Pour avancer »
		const pick = (list: ObsidianTask[]) => byUrgency(list)[0];
		const oneThingTask = pick(userPrioritizedTasks.filter(dueNow))
			?? pick(activeOpenTasks.filter(t => important(t) && dueNow(t)))
			?? pick(todayTasks)
			?? pick(overdueTasks);

		// À surveiller : ce qui tombe dans les prochains jours
		const upcomingTasks = byUrgency(activeOpenTasks.filter(t => taskTiming(t, today).kind === 'soon'));

		return { priorityTasks, quickWinTasks, oneThingTask, upcomingTasks };
	}

	/**
	 * Ce qu'est devenue la tâche principale d'un briefing précédent (4 jours au plus) :
	 * encore ouverte, faite ou annulée. Introuvable (supprimée, déplacée) : rien n'est dit.
	 */
	public static resolvePreviousFocus(record: BriefingFocusRecord | undefined, allTasks: ObsidianTask[], today: string): PreviousFocus | undefined {
		if (!record || CalendarDate.diffDays(record.date, today) > 4) return undefined;
		const matches = allTasks.filter(t => t.filePath === record.filePath && t.title.trim() === record.title.trim());
		if (!matches.length) return undefined;
		const base = { date: record.date, title: record.title, carry: record.carry };
		const openTask = matches.find(isOpenBriefingTask);
		if (openTask) return { ...base, done: false, task: openTask };
		const cancelled = matches.every(t => t.status === 'cancelled' || t.statusType === 'CANCELLED');
		return { ...base, done: true, cancelled };
	}

	/**
	 * Récupère et structure l'ensemble des données du coffre nécessaires pour le briefing.
	 */
	public static async collectBriefingData(
		app: App,
		plugin: SecondBrainPlugin,
		focusProjectOrOptions?: string | {
			focusProject?: string;
			priorityFolders?: string[];
			priorityFiles?: string[];
			priorityTags?: string[];
			adhocPriority?: string;
			energy?: number;
			/** Mode reprise demandé explicitement (commande « Reprendre après une pause ») */
			forceRecovery?: boolean;
		}
	): Promise<BriefingVaultData> {
		const today = new Date();
		// Date locale : après minuit, toISOString() donnerait encore la veille
		const dateStr = localDateStr(today);

		// Formatage de la date en français (ex: "Lundi 24 Août 2026")
		const formattedDate = today.toLocaleDateString('fr-FR', {
			weekday: 'long',
			year: 'numeric',
			month: 'long',
			day: 'numeric'
		});
		const currentTime = today.toLocaleTimeString('fr-FR', {
			hour: '2-digit',
			minute: '2-digit',
			hour12: false
		});
		const capitalizedDate = formattedDate.charAt(0).toUpperCase() + formattedDate.slice(1);

		let focusProject: string | undefined;
		let priorityFolders: string[] = [];
		let priorityFiles: string[] = [];
		let selectedPriorityTags: string[] = [];
		let adhocPriority: string | undefined;
		let requestedEnergy: number | undefined;
		let forceRecovery = false;

		if (typeof focusProjectOrOptions === 'string') {
			focusProject = focusProjectOrOptions;
		} else if (focusProjectOrOptions) {
			focusProject = focusProjectOrOptions.focusProject;
			priorityFolders = focusProjectOrOptions.priorityFolders || [];
			priorityFiles = focusProjectOrOptions.priorityFiles || [];
			selectedPriorityTags = focusProjectOrOptions.priorityTags || [];
			adhocPriority = focusProjectOrOptions.adhocPriority?.trim() || undefined;
			requestedEnergy = focusProjectOrOptions.energy;
			forceRecovery = focusProjectOrOptions.forceRecovery === true;
		}

		const energy = requestedEnergy !== undefined ? requestedEnergy : plugin.settings.energyLevel;
		const prefs = normalizeBriefingPreferences(plugin.settings.briefingPrefs);
		const modeText = this.modeTextFor(energy);

		// Récupération de l'horodatage d'activité le plus récent parmi toutes les sources disponibles
		const candidateTimestamps: number[] = [];
		// La session en cours a déjà été enregistrée au chargement : on se fie à la précédente
		const lastSession = plugin.previousActiveSession !== undefined ? plugin.previousActiveSession : plugin.pluginData?.lastActiveSession;
		if (lastSession) {
			const t = new Date(lastSession).getTime();
			if (!isNaN(t)) candidateTimestamps.push(t);
		}
		if (plugin.pluginData?.completionEvents) {
			Object.values(plugin.pluginData.completionEvents).forEach(e => {
				if (e.completedAt) {
					const t = new Date(e.completedAt).getTime();
					if (!isNaN(t)) candidateTimestamps.push(t);
				}
			});
		}
		if (plugin.pluginData?.streak?.lastCompletionDate) {
			const t = new Date(plugin.pluginData.streak.lastCompletionDate).getTime();
			if (!isNaN(t)) candidateTimestamps.push(t);
		}
		const mostRecentActive = candidateTimestamps.length > 0 ? Math.max(...candidateTimestamps) : undefined;
		const { inactivityText, inactivityDays } = this.calculateInactivity(mostRecentActive);

		const matrixAdapter = MatrixAdapterFactory.createAdapter(
			plugin.settings.matrixProvider,
			plugin.settings.customMatrixMapping
		);

		const vaultContext = new VaultContextService(app, plugin.settings);
		const filterService = vaultContext.getFilterService();
		const structure = vaultContext.getVaultStructure();

		// Lecture de toutes les tâches ouvertes du coffre en parallèle (racines + sous-tâches)
		const allFiles = (typeof app.vault.getMarkdownFiles === 'function') ? app.vault.getMarkdownFiles() : [];
		// Règles d'exclusion de tâches (réglages) : comme le tableau de bord, la revue du soir et la reprise
		const exclusionRules = getTaskExclusionRules(app, plugin.settings);
		const files = allFiles.filter(f => !filterService.isFolderExcluded(f.path) && !filterService.isFileNameExcluded(f.path) && !exclusionRules.isPathExcluded(f.path));
		const results = await Promise.all(
			files.map(async (file) => {
				try {
					const raw = (typeof app.vault.cachedRead === 'function')
						? await app.vault.cachedRead(file)
						: await app.vault.read(file);
					// Un tag exclu sur la note protège son contenu, pas ses tâches (sauf celles qui portent le tag)
					if (filterService.excludesTasksOf(file, raw)) {
						return [];
					}
					return TaskParser.parseAllTasks(raw, file.path, plugin.settings).filter(t => !filterService.hasExcludedTaskTag(t));
				} catch (error) {
					console.warn(`[Second Brain Manager] Impossible de lire les tâches de « ${file.path} » pour le briefing :`, error);
					return [];
				}
			})
		);

		const allOpenTasks = exclusionRules.filter(results.flat()).filter(isOpenBriefingTask);

		// Séparation stricte entre les tâches actives normales et les tâches explicitement en pause (On Hold)
		// Mode « attribuée » : les tâches pour d'autres personnes ne sont pas les miennes
		const activeOpenTasks = allOpenTasks.filter(t => !t.isPaused && t.status !== 'paused' && !(t.forOthers && DelegationFeature.hidesOthers()));
		const pausedTasks = allOpenTasks.filter(t => Boolean(t.isPaused || t.status === 'paused') && !(t.forOthers && DelegationFeature.hidesOthers()));

		// Classification basée exclusivement sur les tâches actives
		const overdueTasks = activeOpenTasks.filter(t =>
			(t.dueDate && t.dueDate < dateStr) ||
			(t.scheduledDate && t.scheduledDate < dateStr)
		);
		const todayTasks = activeOpenTasks.filter(t =>
			t.dueDate === dateStr ||
			t.scheduledDate === dateStr ||
			// Une tâche commencée n'est « du jour » que si son échéance n'est pas déjà passée (elle est alors en retard)
			(t.startDate && t.startDate <= dateStr && (!t.dueDate || t.dueDate >= dateStr))
		);

		// Identification des tâches expressément prioritaires (dossiers/fichiers choisis + tags choisis + tags configurés + propriétés frontmatter)
		const normPriorityFolders = priorityFolders.map(f => normalizePath(f).toLowerCase());
		const normPriorityFiles = priorityFiles.map(f => normalizePath(f).toLowerCase());
		const normPriorityTags = selectedPriorityTags.map(t => t.toLowerCase().replace(/^#/, ''));

		const userPrioritizedTasks = activeOpenTasks.filter(t => {
			const normPath = normalizePath(t.filePath || '').toLowerCase();
			const inPriorityFolder = normPriorityFolders.some(f => normPath === f || normPath.startsWith(f + '/'));
			const inPriorityFile = normPriorityFiles.some(f => normPath === f || normPath.endsWith('/' + f) || normPath.includes(f));
			const hasPriorityTagOrProp = filterService.isTaskPrioritized(t);
			const hasSelectedPriorityTag = normPriorityTags.some(tag => {
				const tagWithHash = '#' + tag;
				return (t.domainTags && t.domainTags.some(dt => dt.toLowerCase() === tagWithHash || dt.toLowerCase().replace(/^#/, '') === tag)) ||
					(t.rawText && t.rawText.toLowerCase().includes(tagWithHash));
			});
			return inPriorityFolder || inPriorityFile || hasPriorityTagOrProp || hasSelectedPriorityTag;
		});

		// Identification des tâches très anciennes (souffrance / obsolescence)
		const sevenDaysAgo = CalendarDate.addDays(dateStr, -7);
		const staleTasks = overdueTasks.filter(t =>
			(t.dueDate && t.dueDate <= sevenDaysAgo) ||
			(t.scheduledDate && t.scheduledDate <= sevenDaysAgo)
		);

		const inboxFolderSetting = plugin.settings.inboxFolder || '00 - Inbox';
		const inboxFolder = normalizePath(inboxFolderSetting).toLowerCase();
		const inboxTasks = activeOpenTasks.filter(t => {
			const norm = normalizePath(t.filePath).toLowerCase();
			const isRoot = !norm.includes('/');
			return norm.startsWith(inboxFolder) || norm.includes('notes en vrac') || norm.includes('vrac') || isRoot;
		});

		const { priorityTasks, quickWinTasks, oneThingTask, upcomingTasks } = this.selectKeyTasks({
			activeOpenTasks,
			todayTasks,
			overdueTasks,
			userPrioritizedTasks,
			today: dateStr,
			quadrantOf: t => matrixAdapter.getQuadrant(t)
		});

		// Tâches spécifiques au projet focus si sélectionné
		const projectTasks = (focusProject && focusProject !== 'all')
			? activeOpenTasks.filter(t =>
				(t.filePath && t.filePath.toLowerCase().includes(focusProject.toLowerCase())) ||
				(t.title && t.title.toLowerCase().includes(focusProject.toLowerCase())) ||
				(t.domainTags && Array.isArray(t.domainTags) && t.domainTags.some(tag => tag.toLowerCase().includes(focusProject.toLowerCase())))
			)
			: [];

		// Calcul du volume de tâches actionnables (en retard, du jour ou sans date)
		const actionableTasks = activeOpenTasks.filter(t =>
			(t.dueDate && t.dueDate <= dateStr) ||
			(t.scheduledDate && t.scheduledDate <= dateStr) ||
			(!t.dueDate && !t.scheduledDate)
		);

		// Condition spéciale : le LLM peut suggérer les tâches en pause UNIQUEMENT s'il y a très peu de tâches actives (< 3)
		const canSuggestPausedTasks = actionableTasks.length < 3 && pausedTasks.length > 0;

		const looseNotes: string[] = [];

		// Mode « ranger » : aperçus des notes en boîte de réception / vrac, pour que l'IA propose où les ranger
		const previewLength = 120;
		const inboxFilesToScan = prefs.inboxMode !== 'file'
			? []
			: structure.inboxFiles.filter(p => !filterService.isFolderExcluded(p) && !filterService.isFileNameExcluded(p)).slice(0, 30);
		// Mode « traiter » : les notes à traiter, affichées en cartes (lues ici, jamais envoyées à l'IA si protégées)
		const inboxNotes = prefs.inboxMode === 'process'
			? await MorningBriefingService.collectInboxNotes(app, plugin.settings.inboxFolder, structure.inboxFiles, filterService, dateStr)
			: [];
		const rawPreviews = await Promise.all(
			inboxFilesToScan.map(async (normPath) => {
				const file = app.vault.getFileByPath(normPath) || app.vault.getAbstractFileByPath(normPath);
				let preview = '';
				if (file instanceof TFile) {
					try {
						const raw = (typeof app.vault.cachedRead === 'function')
							? await app.vault.cachedRead(file)
							: await app.vault.read(file);
						if (filterService.isFileExcluded(file, raw)) {
							return null;
						}
						preview = notePreview(raw, previewLength);
					} catch {
						preview = '';
					}
				}
				const name = normPath.split('/').pop()?.replace(/\.md$/, '') || normPath;
				return { path: normPath, name, preview };
			})
		);
		// Mémoire des briefings : priorité du briefing précédent, propositions mises de côté (« Plus tard »)
		const memory = normalizeBriefingMemory(plugin.pluginData?.briefingMemory);
		const dismissed = activeDismissals(memory, dateStr);
		const inboxNotePreviews = rawPreviews
			.filter((p): p is { path: string; name: string; preview: string } => p !== null)
			.filter(p => !dismissed.includes(noteKey(p.path)));
		const previousFocus = this.resolvePreviousFocus(lastFocusBefore(memory, dateStr), exclusionRules.filter(results.flat()), dateStr);

		// Déclenchement automatique du mode Reprise & Décongestion si fort encombrement ou pause prolongée (une semaine),
		// ou à la demande. Les notes à traiter une par une (mode « traiter ») ne déclenchent pas un tri général
		const notesClutter = prefs.inboxMode === 'file' && inboxNotePreviews.length >= RECOVERY_THRESHOLDS.inboxNotes;
		const isCluttered = overdueTasks.length >= RECOVERY_THRESHOLDS.overdue
			|| inboxTasks.length >= RECOVERY_THRESHOLDS.inboxTasks
			|| notesClutter;
		const isRecoveryMode = forceRecovery || isCluttered || inactivityDays >= RECOVERY_THRESHOLDS.inactivityDays;

		// Lecture ou création automatique de la note quotidienne du jour (avec template et Templater)
		let dailyNoteContent: string | undefined;
		const dailyRes = await vaultContext.getOrCreateDailyNote(dateStr, plugin.settings.dailyNoteTemplatePath);
		if (dailyRes.content) {
			dailyNoteContent = dailyRes.content;
		}

		// Continuité : ce que la revue du soir d'hier avait prévu pour aujourd'hui
		let previousEveningReview: string | undefined;
		try {
			const yesterday = await vaultContext.getDailyNote(CalendarDate.addDays(dateStr, -1));
			previousEveningReview = extractDailySection(yesterday.content, EVENING_SECTION_HEADER);
		} catch {
			previousEveningReview = undefined;
		}

		// Lecture des événements Google Calendar du jour si configuré
		let calendarEventsText = '';
		let calendarEvents: GoogleCalendarEvent[] = [];
		const googleConnected = Boolean(plugin.settings.googleRefreshToken) && plugin.isFeatureEnabled?.('calendar') !== false;
		if (googleConnected) {
			try {
				const startOfToday = new Date(today);
				startOfToday.setHours(0, 0, 0, 0);
				const endOfToday = new Date(today);
				endOfToday.setHours(23, 59, 59, 999);

				calendarEvents = await GoogleCalendarService.getEvents(plugin.settings, {
					timeMin: startOfToday.toISOString(),
					timeMax: endOfToday.toISOString()
				});
				calendarEventsText = GoogleCalendarService.formatEventsForPrompt(
					calendarEvents,
					dateStr,
					plugin.settings
				);
			} catch (calErr) {
				console.warn('[Second Brain Manager] Erreur récupération événements Google Calendar pour le briefing:', calErr);
			}
		}

		const profileNote = await readProfileNote(app, prefs.profileNotePath, (file, raw) => filterService.isFileExcluded(file, raw));

		// Temps pris : agenda et lignes horaires à venir de la note du jour. Avec un planning de la
		// journée, c'est lui qui donne une heure aux tâches : pas de créneaux proposés en plus
		const dayPlan = plugin.isFeatureEnabled?.('dayPlanner') ? findDayPlan(plugin.pluginData, dateStr) : undefined;
		let busyRanges: TimeSlot[] = [];
		if (!dayPlan) {
			busyRanges = calendarEvents.length ? GoogleCalendarService.ownBusyRanges(calendarEvents, dateStr, plugin.settings) : [];
			if (plugin.settings.dailyEntriesEnabled && dailyNoteContent) {
				const nowMinutes = today.getHours() * 60 + today.getMinutes();
				const entries = new DailyEntryParser(plugin.settings).parse(dailyNoteContent, dailyRes.path, dateStr);
				busyRanges.push(...entriesBusy(entries, plugin.settings.dailyEntriesDefaultDuration)
					.filter(b => b.end > nowMinutes)
					.map(({ start, end }) => ({ start, end })));
			}
		}

		return {
			dateStr,
			formattedDate: capitalizedDate,
			currentTime,
			prefs,
			profileNote,
			dayContext: computeDayContext(prefs, today),
			previousFocus,
			dismissed,
			busyRanges,
			agendaItems: prefs.morningSections.agenda && calendarEvents.length
				? GoogleCalendarService.ownAgendaItems(calendarEvents, dateStr, plugin.settings)
				: [],
			energy,
			modeText,
			focusProject: focusProject && focusProject !== 'all' ? focusProject : undefined,
			inactivityText,
			inactivityDays,
			isRecoveryMode,
			quickWinTasks,
			oneThingTask,
			overdueTasks,
			staleTasks,
			todayTasks,
			upcomingTasks,
			priorityTasks,
			inboxTasks,
			projectTasks,
			looseNotes,
			inboxNotePreviews,
			inboxNotes,
			stalledGoals: goalsWithoutTask(goalList(prefs), activeOpenTasks),
			folders: structure.folders,
			priorityFolders: priorityFolders.length > 0 ? priorityFolders : undefined,
			priorityFiles: priorityFiles.length > 0 ? priorityFiles : undefined,
			priorityTags: (selectedPriorityTags.length > 0 || filterService.getPriorityTags().length > 0)
				? Array.from(new Set([...selectedPriorityTags, ...filterService.getPriorityTags()]))
				: undefined,
			priorityProperties: filterService.getPriorityProperties().length > 0 ? filterService.getPriorityProperties().map(p => p.value !== undefined ? `${p.key}: ${p.value}` : p.key) : undefined,
			adhocPriority,
			dayConstraints: dayPlan?.forAi?.join(' ; ') || undefined,
			userPrioritizedTasks,
			isCluttered,
			projects: structure.projects,
			contacts: structure.contacts,
			dailyNotePath: dailyRes.path,
			dailyNoteContent,
			calendarEvents,
			calendarEventsText,
			pausedTasks,
			canSuggestPausedTasks,
			customPromptInstructions: plugin.settings.customPromptInstructions,
			undatedTasks: activeOpenTasks.filter(t => !inboxTasks.includes(t) && taskTiming(t, dateStr).kind === 'undated'),
			lastDoneByFile: lastCompletionByFile(plugin.pluginData?.completionEvents),
			delegatedTasks: activeOpenTasks.filter(t => t.person),
			rhythm: computeUserRhythm(plugin.pluginData?.completionEvents, dateStr),
			previousEveningReview,
			inboxFolder: inboxFolderSetting,
			googleConnected,
			gamificationEnabled: plugin.isFeatureEnabled?.('gamification') !== false
		};
	}

	/**
	 * Construit le prompt système et utilisateur du briefing du matin.
	 * Une seule trame pour la journée normale et la reprise : seules les parties utiles sont demandées,
	 * et chaque tâche n'apparaît qu'une fois dans les données envoyées.
	 */
	public static buildBriefingMessages(data: BriefingVaultData, config: TaskSyntaxConfig = DEFAULT_SYNTAX_CONFIG): ChatMessage[] {
		// Étiquette d'échéance devant chaque tâche : le modèle n'a pas à calculer les dates
		const formatTaskLine = (t: ObsidianTask): string => `${timingLabel(t, data.dateStr)} ${TaskMutator.formatTaskForPrompt(t, config)}`;
		const recovery = Boolean(data.isRecoveryMode);
		const dailyTargetPath = data.dailyNotePath || `Note quotidienne/${data.dateStr}.md`;
		const hasCalendar = Boolean(data.calendarEventsText && data.calendarEventsText.trim() && !data.calendarEventsText.startsWith('Aucun'));
		const googleConnected = data.googleConnected ?? hasCalendar;
		const prefs = data.prefs ?? DEFAULT_BRIEFING_PREFERENCES;
		const sections = prefs.morningSections;
		const dayFactor = data.dayContext ? dayCapacityFactor(data.dayContext) : 1;

		// Chaque tâche n'est envoyée qu'une fois, dans la rubrique la plus parlante
		const seen = new Set<string>();
		const keyOf = (t: ObsidianTask) => `${t.filePath}:${t.lineNumber}`;
		const take = (list: ObsidianTask[] | undefined, limit: number): ObsidianTask[] => {
			const out: ObsidianTask[] = [];
			for (const t of list || []) {
				if (out.length >= limit) break;
				if (!isOpenBriefingTask(t)) continue;
				const k = keyOf(t);
				if (seen.has(k)) continue;
				seen.add(k);
				out.push(t);
			}
			return out;
		};
		const block = (title: string, tasks: ObsidianTask[]) => tasks.length ? `${title} :\n${tasks.map(formatTaskLine).join('\n')}\n` : '';

		// Le plan affiché est calculé par le plugin ; le modèle le reçoit tel quel et ne le refait pas
		const plan = buildDayPlan(data);
		[plan.focus, ...plan.next, plan.starter, ...plan.decisions, ...plan.upcoming, ...plan.advance.map(a => a.task)].forEach(t => t && seen.add(keyOf(t)));

		// ----- Données (message utilisateur) -----
		let focusProjectText = '';
		if (data.focusProject) {
			const tasksForProject = take(data.projectTasks, 15);
			focusProjectText = `PROJET FOCUS DU JOUR CHOISI PAR L'UTILISATEUR : "[[${data.focusProject}]]"\n` +
				(tasksForProject.length ? `TACHES LIEES A CE PROJET :\n${tasksForProject.map(formatTaskLine).join('\n')}\n` : `Aucune tâche explicite trouvée pour ce projet.\n`);
		}

		const adhoc = data.adhocPriority?.trim();
		const adhocPrioritySection = adhoc
			? `OBJECTIF OU CONSIGNE DU JOUR FIXÉE DIRECTEMENT PAR L'UTILISATEUR :\n"${adhoc}"\n`
			: '';

		const dayConstraintsSection = data.dayConstraints?.trim()
			? `CONTRAINTES DE LA JOURNÉE (un planning horaire affiché à part en tient déjà compte) :\n"${data.dayConstraints.trim()}"\n`
			: '';

		let prioritiesSection = '';
		const hasPriorityFolders = Boolean(data.priorityFolders?.length);
		const hasPriorityFiles = Boolean(data.priorityFiles?.length);
		const hasPriorityTags = Boolean(data.priorityTags?.length);
		const hasPriorityProps = Boolean(data.priorityProperties?.length);
		const prioritized = take(data.userPrioritizedTasks, 8);
		const hasPriorityContext = hasPriorityFolders || hasPriorityFiles || hasPriorityTags || hasPriorityProps || prioritized.length > 0;
		if (hasPriorityContext) {
			const lines: string[] = [];
			if (hasPriorityFolders) lines.push(`- Dossiers sélectionnés par l'utilisateur : ${data.priorityFolders!.join(', ')}`);
			if (hasPriorityFiles) lines.push(`- Fichiers sélectionnés par l'utilisateur : ${data.priorityFiles!.join(', ')}`);
			if (hasPriorityTags) lines.push(`- Tags sélectionnés / configurés : ${data.priorityTags!.map(t => '#' + t.replace(/^#/, '')).join(', ')}`);
			if (hasPriorityProps) lines.push(`- Propriétés frontmatter configurées : ${data.priorityProperties!.join(', ')}`);
			if (prioritized.length) lines.push(`- Tâches correspondantes :\n${prioritized.map(t => '  ' + formatTaskLine(t)).join('\n')}`);
			prioritiesSection = `FOCUS ET SÉLECTIONS DU JOUR DÉFINIS PAR L'UTILISATEUR :\n${lines.join('\n')}\n`;
		}

		const calendarSectionText = hasCalendar
			? `AGENDA & CRÉNEAUX DU JOUR (Google Calendar) :\n${data.calendarEventsText}\n`
			: '';

		const previousEvening = data.previousEveningReview
			? `CE QUE LA REVUE D'HIER SOIR AVAIT PRÉVU (pour assurer la continuité) :\n${clip(data.previousEveningReview, 1200)}\n`
			: '';

		// Plan affiché, décisions en attente, puis le reste du coffre utile pour un point d'attention
		const slots = planSlots(data, plan);
		const at = (t: ObsidianTask) => {
			const slot = slots?.byTask.get(keyOf(t));
			return slot ? ` (créneau proposé ${slotText(slot)})` : '';
		};
		const planLines: string[] = [];
		if (plan.focus) {
			const carried = plan.focusCarried ? ` (reprise du briefing précédent, ${plan.focusCarry} jour(s) d'affilée sans être faite)` : '';
			planLines.push(`Tâche principale${carried}${at(plan.focus)} : ${formatTaskLine(plan.focus)}`);
			const openSubtasks = (plan.focus.subtasks || []).filter(isOpenBriefingTask).slice(0, 5);
			if (openSubtasks.length) planLines.push(`   Sous-tâches ouvertes de la tâche principale : ${openSubtasks.map(st => `« ${st.title} »`).join(', ')}`);
		}
		plan.next.forEach(t => planLines.push(`Ensuite${at(t)} : ${formatTaskLine(t)}`));
		if (plan.starter) planLines.push(`Pour démarrer (quelques minutes) : ${formatTaskLine(plan.starter)}`);
		plan.advance.forEach(a => planLines.push(`Pour avancer (note « ${a.source} »${a.goal ? `, objectif « ${a.goal} »` : ''}${a.idleDays === undefined ? ', aucune tâche cochée dans cette note' : `, rien de coché depuis ${a.idleDays} j`}) : ${formatTaskLine(a.task)}`));
		const freeText = slots
			? `CRÉNEAUX LIBRES RESTANTS ENTRE LES RENDEZ-VOUS (affichés) : ${slots.free.length ? slots.free.map(slotText).join(', ') : 'aucun d\'au moins 30 min'}\n`
			: '';
		const planSection = planLines.length
			? `PLAN DU JOUR DÉJÀ AFFICHÉ À L'UTILISATEUR (${planLines.length} tâche(s), capacité visée : ${plan.capacity}) :\n${planLines.join('\n')}\n${freeText}`
			: `PLAN DU JOUR : aucune tâche ouverte ne presse aujourd'hui.\n${freeText}`;
		const staleCount = recovery ? (data.staleTasks || []).filter(isOpenBriefingTask).length : 0;
		const stalledGoalsText = plan.stalledGoals.length
			? `OBJECTIF(S) QU'AUCUNE TÂCHE OUVERTE NE FAIT AVANCER, AFFICHÉ(S) EN CARTE AVEC UN BOUTON POUR EN DÉFINIR LA PROCHAINE ÉTAPE : ${plan.stalledGoals.map(g => `« ${g} »`).join(', ')}\n`
			: '';
		const decisionsSection = plan.decisions.length
			? `EN RETARD OU PRÉVUES AUJOURD'HUI, HORS DU PLAN (${plan.decisions.length}${staleCount ? `, dont ${staleCount} en souffrance depuis plus de 7 jours` : ''}) — affichées en cartes « À décider » (garder aujourd'hui, reporter, abandonner) :\n${plan.decisions.slice(0, recovery ? 25 : 12).map(formatTaskLine).join('\n')}${plan.decisions.length > (recovery ? 25 : 12) ? `\n… et ${plan.decisions.length - (recovery ? 25 : 12)} autre(s)` : ''}\n`
			: '';
		const busyDays = groupUpcoming(plan.upcoming, data.dateStr, plan.capacity).filter(d => d.busy);
		const upcomingSection = block('ÉCHÉANCES DES PROCHAINS JOURS, AFFICHÉES DANS « BIENTÔT » JOUR PAR JOUR', plan.upcoming.slice(0, 10))
			+ (busyDays.length ? `Jour(s) chargé(s), signalé(s) dans « Bientôt » avec un bouton pour avancer une tâche à aujourd'hui : ${busyDays.map(d => `${d.label} (${d.tasks.length} tâches)`).join(', ')}\n` : '');
		// Retards ou tâches du jour non affichés (tri désactivé dans les réglages)
		const otherDue = take([...data.todayTasks, ...[...data.overdueTasks].sort(compareUrgency)], 10);
		const moreUpcoming = take(data.upcomingTasks, 6);
		const priority = take(data.priorityTasks, 6);

		// Les tâches données par d'autres non encore citées sont regroupées par personne
		const delegated = buildDelegatedSection(take(data.delegatedTasks, 15), data.contacts || [], formatTaskLine);
		const inbox = take(data.inboxTasks, 8);
		const inboxMode = prefs.inboxMode;
		const notePreviews = inboxMode === 'ignore' ? [] : (data.inboxNotePreviews || []);
		const filing = inboxMode === 'file' && notePreviews.length > 0;
		const noteLines = notePreviews.map(n => `- [[${n.name}]] (Chemin: "${n.path}")${n.preview ? ` : "${n.preview}"` : ''}`).join('\n');
		// Mode « traiter » : les notes sont en cartes « À traiter » ; seuls les noms des notes non protégées sont cités
		const inboxCardNames = plan.inbox.filter(n => !n.private).map(n => `[[${n.name}]]`);
		const looseNotesText = filing
			? `NOTES EN VRAC À RANGER (${notePreviews.length}) :\n${noteLines}\n`
			: plan.inbox.length
				? `BOÎTE DE RÉCEPTION : ${plan.inboxTotal} note(s) à traiter avant d'être rangées ; les plus anciennes sont affichées en cartes « À traiter », chacune avec une action proposée${inboxCardNames.length ? ` (${inboxCardNames.join(', ')})` : ''}.\n`
				: '';
		const foldersText = filing && data.folders?.length
			? `Dossiers existants (pour ranger) : ${data.folders.slice(0, 30).join(', ')}\n`
			: '';

		let pausedSectionText = '';
		let pausedDirectives = '';
		const openPausedTasks = (data.pausedTasks || []).filter(isOpenBriefingTask);
		if (data.canSuggestPausedTasks && openPausedTasks.length > 0) {
			const pausedList = openPausedTasks.slice(0, 10).map(formatTaskLine).join('\n');
			pausedSectionText = `TACHES EN PAUSE DISPONIBLES (${openPausedTasks.length} au total) :\n${pausedList}\n`;
			pausedDirectives = `\n- **Opportunité - Tâches en Pause** : l'utilisateur a très peu de tâches actives (moins de 3 tâches en retard, du jour ou sans date). Si rien de plus important n'est à signaler, ton point d'attention peut être qu'il a ${openPausedTasks.length} tâche(s) en pause : cites-en une à reprendre.`;
		}

		const dailyNoteBody = stripGeneratedSections(data.dailyNoteContent);
		const dailyNoteSnippet = dailyNoteBody
			? `NOTE QUOTIDIENNE DU JOUR (${dailyTargetPath}), déjà écrite par l'utilisateur :\n${clip(dailyNoteBody, 1500)}\n`
			: '';

		const previous = data.previousFocus;
		const previousFocusText = previous
			? `PRIORITÉ DU BRIEFING PRÉCÉDENT (${previous.date}) : « ${previous.title} » — ${previous.done ? (previous.cancelled ? 'abandonnée' : 'faite') : 'pas encore faite'}.\n`
			: '';

		const taskSections = [
			planSection,
			stalledGoalsText,
			decisionsSection,
			upcomingSection,
			block('AUTRES TACHES EN RETARD OU PRÉVUES AUJOURD\'HUI', otherDue),
			block('AUTRES ÉCHÉANCES PROCHES', moreUpcoming),
			block('AUTRES TACHES IMPORTANTES, SANS URGENCE', priority),
			delegated.section.trim() ? `${delegated.section.trim()}\n` : '',
			block(`TACHES EN BOITE DE RECEPTION / EN VRAC (${inbox.length})`, inbox),
			looseNotesText,
			foldersText,
			pausedSectionText
		].filter(Boolean).map(s => s.trim()).join('\n\n');

		const context = [focusProjectText, adhocPrioritySection, dayConstraintsSection, prioritiesSection, calendarSectionText, previousFocusText, previousEvening].filter(Boolean).map(s => s.trim()).join('\n\n');

		const intro = recovery
			? `Voici la situation de mon coffre ce ${data.formattedDate} (${data.inactivityText || 'reprise'}).`
			: `Voici l'état de mon coffre ce ${data.formattedDate}.`;
		const timeContext = data.currentTime ? `HEURE LOCALE AU MOMENT DE LA GÉNÉRATION : ${data.currentTime}\n` : '';
		const ask = plan.focus
			? `Donne le premier pas de la tâche principale, puis, s'il y en a un, le point d'attention du jour.`
			: `Donne le point d'attention du jour, ou ${NOTHING_TO_SAY}.`;
		const userMessage = [intro, timeContext, context, taskSections, dailyNoteSnippet, ask].filter(s => s && s.trim()).map(s => s.trim()).join('\n\n');

		// ----- Consignes (message système) -----
		let directives = '';
		if (data.focusProject) {
			directives += `\n- **Projet Focus Majeur** : l'utilisateur veut centrer sa journée sur "[[${data.focusProject}]]" ; la tâche principale du plan en vient. Ce qui menace ce projet aujourd'hui (rendez-vous, retard, temps) fait un bon point d'attention.`;
		}
		if (adhoc) {
			directives += `\n- **Consigne spécifique de l'utilisateur** : "${adhoc}". Choisis ton point d'attention en fonction : ce qui, dans les données, la contrarie ou la sert.`;
		}
		if (hasPriorityContext) {
			directives += `\n- **Éléments de focus sélectionnés** : tiens compte des dossiers, fichiers, tags et tâches indiqués.`;
		}
		if (data.previousEveningReview) {
			directives += `\n- **Continuité** : la revue d'hier soir avait prévu des choses pour aujourd'hui ; si le plan s'en écarte nettement, c'est un point d'attention.`;
		}
		directives += pausedDirectives + delegated.directive;

		const customInstructionsSection = customInstructionsBlock(data.customPromptInstructions, prefs.morningInstructions, 'le briefing du matin');

		const agendaRules = hasCalendar
			? `\nPRISE EN COMPTE DES AGENDAS : les rendez-vous de l'agenda principal et des agendas secondaires sont des contraintes fermes (les cartes les affichent déjà). Les agendas d'autres personnes sont informatifs : ne les compte pas comme des contraintes.\n`
			: '';

		const tone = BRIEFING_TONES[prefs.tone] ?? BRIEFING_TONES.chaleureux;
		const maxSentences = prefs.length === 'court' ? 1 : prefs.length === 'detaille' ? 3 : 2;

		// Points d'attention possibles, selon les données et les réglages
		const watchPoints = [
			hasCalendar ? 'un rendez-vous qui laisse peu de temps pour le plan, ou un conflit d\'agenda' : '',
			sections.vigilance ? 'une échéance importante des prochains jours qu\'il faut commencer dès maintenant' : '',
			sections.vigilance ? 'un engagement envers quelqu\'un (tâche donnée par une personne, promesse)' : '',
			recovery ? `beaucoup de retards à remettre en ordre (${data.inactivityText || 'reprise'}) : reconnais-le sans dramatiser et invite à trancher les cartes « À décider » en quelques minutes` : '',
			pausedDirectives ? 'des tâches en pause qu\'il serait temps de reprendre' : ''
		].filter(Boolean);

		const allowedNoteActions = filing
			? `\n\nRANGEMENT DES NOTES EN VRAC :
- Pour au plus 3 notes dont la destination est évidente parmi les dossiers existants, ajoute après le texte un bloc \`\`\`json:actions contenant directement un tableau JSON : [{"type": "move_note", "targetPath": "<chemin exact fourni>", "destinationFolder": "<dossier existant>", "description": "<raison en quelques mots>"}]
- N'en parle pas dans le texte : chaque proposition s'affiche en carte (« Ranger » ou « Plus tard »). Sans destination évidente, n'ajoute aucun bloc.`
			: '';

		const focusTitle = plan.focus ? (splitTitleTags(plan.focus.title).text || plan.focus.title) : '';
		const firstStepRules = plan.focus
			? `CE QUE TU ÉCRIS D'ABORD — une ligne « ${FIRST_STEP_LABEL} : » suivie d'une seule phrase (25 mots au plus) :
le tout premier geste, de deux minutes, pour lancer la tâche principale « ${focusTitle} ». Un geste physique et précis, propre à cette tâche (ouvrir quoi, écrire quoi, chercher quoi, appeler qui), jamais un conseil général (« commence par t'organiser », « prends le temps de… »).
- Si la tâche a des sous-tâches ouvertes, pars de la première.${plan.focusCarried && plan.focusCarry >= 2 ? `\n- Cette tâche est reprise ${plan.focusCarry} jours d'affilée sans être faite : propose une première étape concrète encore plus petite, qui la débloque.` : ''}
- N'invente ni nom, ni numéro, ni adresse, ni site que tu ne connais pas avec certitude ; un service très connu et évident pour ce besoin est permis.
- Commence ta réponse par « ${FIRST_STEP_LABEL} : ».

`
			: '';
		const systemPrompt = `Tu es "Second Brain Manager", le copilote d'organisation personnelle de l'utilisateur.
Son Briefing du Matin est déjà affiché sous forme de cartes calculées par le plugin : ses rendez-vous, le plan du jour (tâche principale puis suivantes), les actions sans date à faire avancer, les tâches en retard sur lesquelles trancher (garder, reporter, abandonner), les échéances des prochains jours${prefs.inboxMode === 'process' ? ' et les plus anciennes notes de la boîte de réception à traiter' : ''}. ${plan.focus ? 'Ton rôle : donner le tout premier geste pour lancer la tâche principale, puis signaler ce que les cartes ne montrent pas, s\'il y a quelque chose.' : 'Ton seul rôle : signaler ce que ces cartes ne montrent pas, s\'il y a quelque chose.'} Un texte qui redit les cartes est pire que pas de texte.${recovery ? '\nLe coffre a besoin d\'un peu de remise en ordre (retards, notes en vrac ou pause prolongée).' : ''}

CE QUE TU SAIS DE L'UTILISATEUR :
${[
	`- Énergie déclarée ce matin : ${data.energy}/10 — ${data.modeText}.`,
	describeRhythm(data.rhythm ?? null, data.energy, dayFactor),
	data.dayContext ? describeDayContext(data.dayContext, 'morning') : '',
	describeProfile(prefs, data.profileNote)
].filter(Boolean).join('\n')}${customInstructionsSection}

SON COFFRE :
${describeVaultConventions({
	inboxFolder: data.inboxFolder,
	dailyNotePath: dailyTargetPath,
	projects: data.projects,
	contacts: data.contacts,
	googleConnected,
	gamificationEnabled: data.gamificationEnabled !== false
})}
${agendaRules}
${plan.focus ? firstStepRules : ''}CE QUE TU ÉCRIS ${plan.focus ? `ENSUITE, FACULTATIF — une ligne « ${NOTE_LABEL} : » suivie de ` : '('}${maxSentences} phrase${maxSentences > 1 ? 's' : ''} au plus, en prose${plan.focus ? '' : ')'} :
UN seul point d'attention que l'utilisateur risque de ne pas voir en regardant les cartes${watchPoints.length ? `, par exemple :\n${watchPoints.map(w => `   - ${w} ;`).join('\n')}` : '.'}${sections.closing ? '\nFacultatif : une courte phrase pratique liée à ce point (jamais un encouragement générique).' : ''}
${plan.focus
	? `S'il n'y a rien de tel dans les données, n'écris pas cette ligne : ta réponse s'arrête au premier pas${filing ? ' (suivi, le cas échéant, du bloc json:actions)' : ''}.`
	: `S'il n'y a rien de tel dans les données, réponds exactement ${NOTHING_TO_SAY}${filing ? ' (suivi, le cas échéant, du bloc json:actions)' : ''}, sans rien d'autre.`} N'invente rien pour remplir.${directives ? `\n\nCONSIGNES PARTICULIÈRES DU JOUR :${directives}` : ''}

RÈGLES :
- Prose uniquement : ni titre, ni liste, ni tableau, ni case à cocher, ni ligne de tâche Markdown${plan.focus ? ` (seules les étiquettes « ${FIRST_STEP_LABEL} : » et « ${NOTE_LABEL} : » commencent une ligne)` : ''}.
- Ne liste pas les tâches du plan, ne dis pas pourquoi la tâche principale passe en premier, ne résume pas la journée : les cartes le montrent. Une tâche se cite par son intitulé exact, intégré à une phrase.
- Chaque tâche fournie commence par une étiquette d'échéance calculée ([EN RETARD de N j], [AUJOURD'HUI], [demain]…) : elle est fiable, mais ne la recopie pas, dis-le en mots (« en retard depuis lundi »).
- Ne recommande jamais une tâche terminée ou annulée, ni une tâche marquée « pas pour aujourd'hui » ou « pas encore à faire ».
- Pas de salutation, pas de formule creuse.

STYLE :
- ${tone.rule}
- Cohérence : ne cite que des tâches, notes et rendez-vous présents dans les données. N'invente ni échéance, ni engagement, ni contexte.
- Aucun émoji. Notes, projets et personnes en wikilinks directs [[Nom]], jamais entre backticks.${allowedNoteActions}`;

		return [
			{ role: 'system', content: systemPrompt },
			{ role: 'user', content: userMessage }
		];
	}

	/**
	 * Types d'actions que le briefing accepte : seulement ranger une note, en mode « ranger ».
	 * Les tâches se décident avec les cartes du plan, sans proposition de l'IA.
	 */
	public static allowedActionTypes(data: Pick<BriefingVaultData, 'prefs'>): string[] {
		return (data.prefs?.inboxMode ?? 'file') === 'file' ? ['move_note'] : [];
	}

	/**
	 * Extrait les propositions d'actions JSON retournées par l'IA et les valide.
	 */
	public static extractProposalsFromResponse(
		responseText: string,
		vaultTasks: ObsidianTask[] = [],
		todayStr?: string,
		eventTitles: string[] = [],
		allowedTypes?: string[]
	): { cleanText: string; proposals: ActionProposal[]; unreadable: number } {
		const extracted = extractActionBlocks(responseText);
		const cleanText = extracted.cleanText;
		// Types non autorisés dans ce briefing (ex. ranger une note en mode « traiter ») : écartés
		const actions = extracted.actions.filter(a => !allowedTypes || allowedTypes.includes(a.type)) as ActionDraft[];
		const validatedProposals: ActionProposal[] = actions.map((p, index) => {
			const rawTarget = p.targetPath || (p.folder ? `${p.folder}/${p.fileName || 'Note'}` : p.fileName) || p.description || 'Note';
			const targetPath = String(rawTarget).replace(/[\r\n]+/g, ' ').trim();
			const lineNum = Number(p.lineNumber || 1);

			const matchedTask = vaultTasks.find(vt => vt.filePath === targetPath && vt.lineNumber === lineNum)
				|| vaultTasks.find(vt => vt.filePath === targetPath);

			const taskTitle = p.taskTitle || matchedTask?.title || p.description || 'Tâche';
			const prop: ActionProposal = {
				...p,
				id: p.id || `briefing-ai-${index}-${Date.now()}`,
				type: p.type,
				targetPath,
				lineNumber: lineNum,
				taskTitle,
				description: p.description || p.reason || taskTitle,
				selected: true
			} as ActionProposal;

			return TaskSafetyGuard.sanitizeProposal(prop, matchedTask, todayStr);
		});

		// Aucune création forcée : doublons retirés, créations restantes à cocher par l'utilisateur
		const proposals = refineBriefingProposals(validatedProposals, {
			existingTaskTitles: vaultTasks.map(t => t.title),
			eventTitles
		});

		return {
			cleanText: cleanText || responseText.trim(),
			proposals,
			unreadable: extracted.unreadable
		};
	}

	/**
	 * Exécute la génération du briefing en streaming (collecte comprise).
	 */
	public static async generateBriefing(
		app: App,
		plugin: SecondBrainPlugin,
		signal?: AbortSignal,
		onChunk?: (chunk: string, fullText: string) => void,
		focusProjectOrOptions?: string | {
			focusProject?: string;
			priorityFolders?: string[];
			priorityFiles?: string[];
			priorityTags?: string[];
			adhocPriority?: string;
			energy?: number;
		}
	): Promise<{ text: string; data: BriefingVaultData; allTasks: ObsidianTask[] }> {
		const data = await this.collectBriefingData(app, plugin, focusProjectOrOptions);
		const text = await this.streamBriefingText(plugin, data, signal, onChunk);
		return { text, data, allTasks: this.knownTasks(data) };
	}

	/** Écrit le mot du jour à partir de données déjà collectées. */
	public static async streamBriefingText(
		plugin: SecondBrainPlugin,
		data: BriefingVaultData,
		signal?: AbortSignal,
		onChunk?: (chunk: string, fullText: string) => void
	): Promise<string> {
		const messages = this.buildBriefingMessages(data, plugin.settings);
		const apiKey = await plugin.getSecretApiKey(plugin.settings.llmProvider);
		const config: LLMConfig = {
			provider: plugin.settings.llmProvider,
			endpoint: plugin.settings.llmEndpoint,
			model: plugin.settings.llmModel,
			productId: plugin.settings.infomaniakProductId,
			...llmLimits(plugin.settings),
			apiKey,
			signal: signal || new AbortController().signal
		};

		let generatedText = '';
		await LLMService.generateStreamingResponse(
			messages,
			config,
			(chunk, full) => {
				generatedText = full;
				onChunk?.(chunk, full);
			}
		);
		return generatedText;
	}

	/** Tâches connues du briefing (sans doublon), pour relier le texte aux vraies tâches. */
	public static knownTasks(data: BriefingVaultData): ObsidianTask[] {
		const seen = new Set<string>();
		return [
			...(data.oneThingTask ? [data.oneThingTask] : []),
			...(data.previousFocus?.task ? [data.previousFocus.task] : []),
			...data.todayTasks,
			...data.overdueTasks,
			...(data.upcomingTasks || []),
			...data.priorityTasks,
			...(data.userPrioritizedTasks || []),
			...(data.quickWinTasks || []),
			...(data.delegatedTasks || []),
			...data.inboxTasks,
			...data.projectTasks,
			...(data.pausedTasks || [])
		].filter(t => {
			const k = `${t.filePath}:${t.lineNumber}`;
			if (seen.has(k)) return false;
			seen.add(k);
			return isOpenBriefingTask(t);
		});
	}

	/** Retient la tâche principale et le plan du jour (continuité avec le soir et le lendemain). */
	public static async rememberPlan(plugin: SecondBrainPlugin, plan: DayPlan, dateStr: string): Promise<void> {
		if (!plugin.pluginData) return;
		const memory = pruneDismissals(normalizeBriefingMemory(plugin.pluginData.briefingMemory), dateStr);
		const titles = [plan.focus, ...plan.next].filter((t): t is ObsidianTask => Boolean(t)).map(t => t.title);
		plugin.pluginData.briefingMemory = recordFocus(memory, plan.focus, dateStr, titles);
		await plugin.savePluginData();
	}

	/** Met une proposition de côté pendant `days` jours (« Plus tard »). */
	/**
	 * Notes de la boîte de réception, pour les cartes « À traiter » : notes et PDF du dossier de la boîte
	 * (et notes en vrac), les plus anciennes d'abord. Une note protégée reste affichée, mais marquée privée
	 * pour ne jamais être citée à l'IA.
	 */
	public static async collectInboxNotes(
		app: App,
		inboxFolderSetting: string | undefined,
		inboxPaths: string[],
		filterService: { isFolderExcluded(p: string): boolean; isFileNameExcluded(p: string): boolean; isFileExcluded(f: TFile, content?: string): boolean },
		today: string
	): Promise<InboxNote[]> {
		const inboxFolder = normalizePath(inboxFolderSetting || '00 - Inbox').toLowerCase();
		const documents = (typeof app.vault.getFiles === 'function' ? app.vault.getFiles() : [])
			.filter(f => f.extension === 'pdf' && normalizePath(f.path).toLowerCase().startsWith(inboxFolder + '/'));
		const files = [
			...inboxPaths.map(p => app.vault.getFileByPath(p) || app.vault.getAbstractFileByPath(p)).filter((f): f is TFile => f instanceof TFile),
			...documents
		].filter(f => !filterService.isFolderExcluded(f.path) && !filterService.isFileNameExcluded(f.path));
		// Les 60 plus anciens fichiers suffisent pour en proposer trois
		const oldest = files.sort((a, b) => (a.stat?.ctime ?? 0) - (b.stat?.ctime ?? 0)).slice(0, 60);
		return Promise.all(oldest.map(async (file): Promise<InboxNote> => {
			let content: string | undefined;
			if (file.extension === 'md') {
				try {
					content = await app.vault.cachedRead(file);
				} catch {
					content = undefined;
				}
			}
			const fileDay = file.stat?.ctime ? localDateStr(new Date(file.stat.ctime)) : today;
			return {
				path: file.path,
				name: file.basename,
				created: inboxCreated(content, fileDay),
				kind: inboxKind({ name: file.basename, extension: file.extension, content }),
				private: filterService.isFileExcluded(file, content) || undefined,
				source: inboxSource(content)
			};
		}));
	}

	public static async dismissForDays(plugin: SecondBrainPlugin, key: string, days: number, dateStr: string): Promise<void> {
		if (!plugin.pluginData) return;
		const memory = normalizeBriefingMemory(plugin.pluginData.briefingMemory);
		plugin.pluginData.briefingMemory = dismissUntil(memory, key, CalendarDate.addDays(dateStr, days - 1));
		await plugin.savePluginData();
	}

	/**
	 * Enregistre ou met à jour la section Briefing du matin dans la Daily Note du jour.
	 */
	public static async saveBriefingToDailyNote(
		app: App,
		plugin: SecondBrainPlugin,
		briefingText: string,
		dateStr: string
	): Promise<string> {
		const vaultContext = new VaultContextService(app, plugin.settings);
		const dailyRes = await vaultContext.getOrCreateDailyNote(dateStr, plugin.settings.dailyNoteTemplatePath);
		const filePath = dailyRes.path;

		const cleanText = DailyNoteFormatter.formatForDailyNote(briefingText);
		const sectionHeader = MORNING_SECTION_HEADER;
		const sectionContent = `${sectionHeader}\n\n*Généré à ${new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })} (Énergie : ${plugin.settings.energyLevel}/10)*\n\n${cleanText}\n`;

		const existingFile = app.vault.getFileByPath(filePath) || app.vault.getAbstractFileByPath(filePath);

		if (existingFile instanceof TFile) {
			await app.vault.process(existingFile, (content) => {
				if (content.includes(sectionHeader)) {
					// Remplacement de la section existante
					const regex = new RegExp(`## 🌅 Briefing & Focus du Jour[\\s\\S]*?(?=\\n## |$)`, 'g');
					return content.replace(regex, sectionContent.trim());
				} else {
					// Ajout en haut ou en fin de document
					return `${content.trim()}\n\n${sectionContent.trim()}\n`;
				}
			});
			return filePath;
		} else {
			const initialContent = `---\ndate: ${dateStr}\ntags: [journal, daily-note]\n---\n\n# Journal du ${dateStr}\n\n${sectionContent}\n## 📝 Notes & Pensées\n\n`;
			await app.vault.create(filePath, initialContent);
		}

		// Trophées de régularité : seulement quand la gamification est active
		if (plugin?.pluginData && typeof plugin.savePluginData === 'function' && plugin.isFeatureEnabled?.('gamification') !== false) {
			const newlyUnlocked = GamificationService.recordWorkflowEvent(plugin.pluginData, 'morning_briefing');
			await plugin.savePluginData();
			if (newlyUnlocked && newlyUnlocked.length > 0) {
				for (const b of newlyUnlocked) {
					new Notice(t('gam.newTrophy', { name: b.name, description: b.description }), 7000);
				}
			}
		}

		return filePath;
	}

	/**
	 * Planifie pour aujourd'hui (date due ou start) les tâches sélectionnées du briefing dans leurs notes sources.
	 */
	public static async planTasksForToday(
		app: App,
		plugin: SecondBrainPlugin,
		tasks: ObsidianTask[],
		dateStr: string
	): Promise<number> {
		let updatedCount = 0;
		const tasksByFile = new Map<string, ObsidianTask[]>();

		for (const task of tasks) {
			// Les tâches en pause ou déjà terminées ne sont jamais replanifiées d'office
			if (task.completed || task.isPaused || task.status === 'paused' || task.status === 'cancelled') continue;
			if (!task.dueDate || task.dueDate < dateStr) {
				const list = tasksByFile.get(task.filePath) || [];
				list.push(task);
				tasksByFile.set(task.filePath, list);
			}
		}

		for (const [filePath, fileTasks] of tasksByFile.entries()) {
			const normPath = normalizePath(filePath);
			const file = app.vault.getFileByPath(normPath) || app.vault.getAbstractFileByPath(normPath);
			if (!(file instanceof TFile)) continue;

			await app.vault.process(file, (content) => {
				const lines = content.split('\n');
				for (const t of fileTasks) {
					const idx = t.lineNumber - 1;
					if (lines[idx] !== undefined) {
						lines[idx] = TaskMutator.setDueDate(lines[idx], dateStr, plugin.settings);
						updatedCount++;
					}
				}
				return lines.join('\n');
			});
		}

		return updatedCount;
	}
}
