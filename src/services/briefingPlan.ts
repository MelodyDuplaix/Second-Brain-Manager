import { t, weekdayName } from '../i18n';
import { ObsidianTask } from '../models/task';
import { TaskMutator } from '../mutators/taskMutator';
import { TaskSyntaxConfig, DEFAULT_SYNTAX_CONFIG } from '../models/syntaxConfig';
import { BriefingPreferences, DEFAULT_BRIEFING_PREFERENCES, goalList } from '../models/briefingPreferences';
import { CalendarDate } from './taskCalendarService';
import { landmarkKind } from './vaultLandmarks';
import {
	compareUrgency,
	dayCapacityFactor,
	isOpenBriefingTask,
	localDateStr,
	suggestedTaskCount,
	taskTiming
} from './briefingContext';
import type { BriefingVaultData } from './morningBriefingService';
import { goalKey } from '../models/briefingMemory';
import { InboxItem, inboxActionText, inboxLink, selectInboxNotes } from './briefingInbox';
import { DaySlots, daySlots, slotText } from './briefingSlots';

/* ==========================================================================
   Plan du jour calculé sans IA : la tâche principale, les suivantes,
   les tâches sur lesquelles trancher et ce qui arrive bientôt.
   ========================================================================== */

/** Une prochaine action sans date, tirée d'un projet ou d'un objectif qui n'avance pas. */
export interface AdvanceItem {
	task: ObsidianTask;
	/** Nom de la note d'où vient la tâche */
	source: string;
	/** Jours depuis la dernière tâche cochée dans cette note ; absent si aucune n'y a été cochée */
	idleDays?: number;
	/** Objectif de l'utilisateur que la tâche fait avancer */
	goal?: string;
}

export interface DayPlan {
	focus?: ObsidianTask;
	/** La tâche principale est reprise d'un briefing précédent sans avoir été faite */
	focusCarried: boolean;
	/** Nombre de jours d'affilée où elle a été reprise */
	focusCarry: number;
	/** Autres tâches du plan, dans l'ordre */
	next: ObsidianTask[];
	/** Une action courte pour démarrer, en plus du plan */
	starter?: ObsidianTask;
	/** Tâches en retard ou du jour hors du plan : à garder, reporter ou abandonner */
	decisions: ObsidianTask[];
	/** Échéances des prochains jours hors du plan */
	upcoming: ObsidianTask[];
	/** Prochaines actions sans date à faire avancer (projets, objectifs, sélections) */
	advance: AdvanceItem[];
	/** Objectifs qu'aucune tâche ouverte ne fait avancer : une carte pour en définir la prochaine étape */
	stalledGoals: string[];
	/** Notes de la boîte de réception à traiter ce matin (mode « traiter »), les plus anciennes d'abord */
	inbox: InboxItem[];
	/** Notes à traiter en tout (hors notes mises de côté) */
	inboxTotal: number;
	/** Nombre de tâches visé (tâche principale comprise) */
	capacity: number;
}

const keyOf = (t: ObsidianTask) => `${t.filePath}:${t.lineNumber}`;

/** Échéance dite en mots, pour l'affichage (« en retard de 3 j », « demain », « jeudi »). */
export function humanTiming(task: ObsidianTask, today: string): string {
	const timing = taskTiming(task, today);
	const d = timing.days ?? 0;
	switch (timing.kind) {
		case 'overdue': return d === 1 ? t('timing.overdueYesterday') : t('timing.overdueDays', { count: d });
		case 'today': return t('timing.today');
		case 'soon':
		case 'later':
			if (d === 1) return t('timing.tomorrow');
			if (d < 7 && timing.date) return weekdayName(CalendarDate.fromISO(timing.date).getDay());
			return t('timing.inDays', { count: d });
		case 'notStarted': return t('timing.startsIn', { count: d });
		default: return t('timing.noDate');
	}
}

/* ----- Pour avancer : ce qui compte mais n'a pas de date ----- */

/** Au-delà, une note sans tâche cochée est vraiment à l'arrêt. */
const IDLE_DAYS = 7;
/** En deçà, la note avance déjà : moins besoin de la rappeler. */
const ACTIVE_DAYS = 3;

/** Mots trop courants pour relier une tâche à un objectif. */
const GOAL_STOPWORDS = new Set([
	'faire', 'avoir', 'mieux', 'temps', 'projet', 'projets', 'chaque', 'toujours', 'encore', 'avant', 'apres',
	'pendant', 'semaine', 'journee', 'prendre', 'mettre', 'autre', 'autres', 'notre', 'votre', 'cette', 'entre',
	'depuis', 'moins', 'about', 'their', 'there', 'which', 'would', 'should', 'better', 'every', 'start', 'finish',
	// Verbes d'action génériques : « Préparer le plan de sécurité » ne sert pas l'objectif « Préparer l'application »
	'preparer', 'terminer', 'finir', 'finaliser', 'commencer', 'continuer', 'avancer', 'lancer', 'creer', 'organiser',
	'ameliorer', 'trouver', 'apprendre', 'travailler', 'reussir', 'obtenir', 'devenir', 'pouvoir', 'plusieurs',
	'prepare', 'launch', 'create', 'learn', 'improve', 'complete', 'build', 'organize', 'achieve',
	// Mois : une échéance, pas un sujet
	'janvier', 'fevrier', 'avril', 'juillet', 'septembre', 'octobre', 'novembre', 'decembre',
	'january', 'february', 'april', 'august', 'september', 'october', 'november', 'december'
]);

const normalizeWord = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

/** Mots d'un objectif qui suffisent à le reconnaître (5 lettres au moins, hors mots courants). */
export function goalWords(goal: string): string[] {
	return normalizeWord(goal).split(/[^a-z0-9]+/).filter(w => w.length >= 5 && !GOAL_STOPWORDS.has(w));
}

/** Objectif que la tâche fait avancer : un mot de l'objectif dans le nom de la note, un tag ou le titre. */
export function matchGoal(task: ObsidianTask, goals: string[]): string | undefined {
	const haystack = normalizeWord([
		task.filePath.split('/').pop()?.replace(/\.md$/, '') ?? '',
		...(task.domainTags || []),
		task.title
	].join(' ')).split(/[^a-z0-9]+/);
	const words = new Set(haystack);
	return goals.find(g => goalWords(g).some(w => words.has(w)));
}

/** Objectifs qu'aucune tâche ouverte ne fait avancer (ceux sans mot distinctif ne sont pas jugés). */
export function goalsWithoutTask(goals: string[], tasks: ObsidianTask[]): string[] {
	return goals.filter(g => goalWords(g).length > 0 && !tasks.some(tk => matchGoal(tk, [g])));
}

/** Dernier jour où une tâche a été cochée, par note (l'identifiant d'une complétion commence par le chemin). */
export function lastCompletionByFile(events: Record<string, { taskId?: string; completedAt?: string }> | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	for (const ev of Object.values(events || {})) {
		const path = ev?.taskId?.split('::')[0];
		if (!path || !ev.completedAt) continue;
		const at = new Date(ev.completedAt);
		if (isNaN(at.getTime())) continue;
		const day = localDateStr(at);
		if (!out[path] || out[path] < day) out[path] = day;
	}
	return out;
}

/**
 * Choisit les prochaines actions sans date à faire avancer : une par note, dans un projet,
 * liée à un objectif, prioritaire ou choisie dans le focus du jour. Les notes à l'arrêt depuis
 * longtemps passent d'abord : c'est ce qu'on oublie quand rien n'a de date.
 */
export function selectAdvanceTasks(input: {
	/** Tâches ouvertes sans date (hors boîte de réception, hors pause) */
	tasks: ObsidianTask[];
	today: string;
	projects: string[];
	goals: string[];
	/** Tâches des dossiers, fichiers et tags choisis comme focus */
	prioritized?: ObsidianTask[];
	lastDoneByFile?: Record<string, string>;
	/** Clés `chemin:ligne` à écarter (déjà dans le plan, mises de côté) */
	exclude?: Set<string>;
	limit: number;
}): AdvanceItem[] {
	if (input.limit <= 0) return [];
	const exclude = input.exclude ?? new Set<string>();
	const prioritized = new Set((input.prioritized || []).map(keyOf));
	const projects = new Set(input.projects.map(p => p.toLowerCase()));
	const isHigh = (t: ObsidianTask) => t.priority === 'highest' || t.priority === 'high';
	const hasOpenChild = (t: ObsidianTask) => (t.subtasks || []).some(isOpenBriefingTask);

	const byFile = new Map<string, ObsidianTask[]>();
	for (const t of input.tasks) {
		if (!isOpenBriefingTask(t) || exclude.has(keyOf(t)) || hasOpenChild(t)) continue;
		if (taskTiming(t, input.today).kind !== 'undated') continue;
		const list = byFile.get(t.filePath) ?? [];
		list.push(t);
		byFile.set(t.filePath, list);
	}

	const scored: Array<AdvanceItem & { score: number }> = [];
	for (const [path, list] of byFile) {
		list.sort((a, b) => a.lineNumber - b.lineNumber);
		const source = path.split('/').pop()?.replace(/\.md$/, '') || path;
		const isProject = projects.has(source.toLowerCase()) || landmarkKind(path, undefined, { projects: [], people: [] }) === 'project';
		// La prochaine action : la première tâche choisie, sinon prioritaire, sinon la première de la note
		const task = list.find(t => prioritized.has(keyOf(t))) ?? list.find(isHigh) ?? list[0];
		const goal = matchGoal(task, input.goals);
		let score = 0;
		if (prioritized.has(keyOf(task))) score += 3;
		if (goal) score += 2;
		if (isHigh(task)) score += 2;
		if (isProject) score += 1;
		if (score === 0) continue;
		const lastDone = input.lastDoneByFile?.[path];
		const idleDays = lastDone ? CalendarDate.diffDays(lastDone, input.today) : undefined;
		if (idleDays === undefined || idleDays >= IDLE_DAYS) score += 2;
		else if (idleDays >= ACTIVE_DAYS) score += 1;
		scored.push({ task, source, idleDays, goal, score });
	}

	return scored
		.sort((a, b) => b.score - a.score || (b.idleDays ?? Infinity) - (a.idleDays ?? Infinity) || a.source.localeCompare(b.source))
		.slice(0, input.limit)
		.map(({ score: _score, ...item }) => item);
}

/** Tâches de « Bientôt » au plus (sept jours). */
const UPCOMING_MAX = 20;

export interface UpcomingDay {
	/** Jour concerné (AAAA-MM-JJ) */
	date: string;
	/** Le jour en mots (« demain », « lundi ») */
	label: string;
	tasks: ObsidianTask[];
	/** Plus de tâches ce jour-là que la capacité habituelle : en avancer une aujourd'hui allège */
	busy: boolean;
}

/** « Bientôt » jour par jour ; un jour est chargé à partir de la capacité du jour (3 au moins). */
export function groupUpcoming(tasks: ObsidianTask[], today: string, capacity: number): UpcomingDay[] {
	const days = new Map<string, ObsidianTask[]>();
	for (const tk of tasks) {
		const date = taskTiming(tk, today).date ?? '';
		days.set(date, [...(days.get(date) ?? []), tk]);
	}
	const threshold = Math.max(3, capacity);
	return [...days.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([date, list]) => ({ date, label: humanTiming(list[0], today), tasks: list, busy: list.length >= threshold }));
}

/** Ordre de « Bientôt » : la date d'abord (demain avant lundi), la priorité ensuite. */
function compareByDate(a: ObsidianTask, b: ObsidianTask): number {
	const da = [a.dueDate, a.scheduledDate].filter(Boolean).sort()[0] ?? '9999-12-31';
	const db = [b.dueDate, b.scheduledDate].filter(Boolean).sort()[0] ?? '9999-12-31';
	return da < db ? -1 : da > db ? 1 : compareUrgency(a, b);
}

/**
 * Construit le plan du jour à partir des données du briefing.
 * Ordre : tâche principale, puis le jour, le projet choisi et les tâches importantes du jour,
 * jusqu'à la capacité du jour. Les retards (sauf la tâche principale) et les tâches du jour qui n'y entrent pas
 * deviennent des décisions ;
 * une échéance à venir n'entre jamais dans le plan, elle reste dans « Bientôt ». Sans rien de dû,
 * la première action « Pour avancer » devient la tâche principale.
 */
export function buildDayPlan(data: BriefingVaultData): DayPlan {
	const today = data.dateStr;
	const prefs: BriefingPreferences = data.prefs ?? DEFAULT_BRIEFING_PREFERENCES;
	const sections = prefs.morningSections;
	const dayFactor = data.dayContext ? dayCapacityFactor(data.dayContext) : 1;
	const capacity = Math.max(1, suggestedTaskCount(data.rhythm ?? null, data.energy, dayFactor));
	const dismissed = new Set(data.dismissed || []);
	const open = (list: ObsidianTask[] | undefined) => (list || []).filter(isOpenBriefingTask);
	const byUrgency = (list: ObsidianTask[]) => [...list].sort(compareUrgency);
	const kindOf = (t: ObsidianTask) => taskTiming(t, today).kind;
	const dueNow = (t: ObsidianTask) => kindOf(t) === 'overdue' || kindOf(t) === 'today';
	// Ce qui peut se faire aujourd'hui : dû maintenant, ou sans date. Une échéance à venir reste dans « Bientôt »
	const doableToday = (t: ObsidianTask) => dueNow(t) || kindOf(t) === 'undated';

	const todayTasks = byUrgency(open(data.todayTasks));
	const overdue = byUrgency(open(data.overdueTasks));
	const projectTasks = data.focusProject ? byUrgency(open(data.projectTasks).filter(doableToday)) : [];

	// Tâche principale : le projet choisi d'abord ; sinon la priorité d'hier pas encore faite, si elle presse toujours
	const previous = data.previousFocus && !data.previousFocus.done && data.previousFocus.task && isOpenBriefingTask(data.previousFocus.task)
		? data.previousFocus.task
		: undefined;
	const oneThing = data.oneThingTask && isOpenBriefingTask(data.oneThingTask) && dueNow(data.oneThingTask) ? data.oneThingTask : undefined;
	let focus: ObsidianTask | undefined;
	if (projectTasks.length) focus = projectTasks[0];
	else if (previous && doableToday(previous) && (dueNow(previous) || !oneThing)) focus = previous;
	else focus = oneThing;
	const focusCarried = Boolean(focus && previous && keyOf(focus) === keyOf(previous));

	const used = new Set<string>(focus ? [keyOf(focus)] : []);
	const next: ObsidianTask[] = [];
	// Le plan ne se complète qu'avec ce qui est prévu aujourd'hui (et le projet choisi). Un retard demande
	// d'abord une décision (garder aujourd'hui, reporter, abandonner) : il va dans « À décider »
	const candidates = [
		...todayTasks,
		...projectTasks,
		...open(data.priorityTasks).filter(t => kindOf(t) === 'today')
	];
	for (const t of candidates) {
		if (next.length >= (focus ? capacity - 1 : capacity)) break;
		if (used.has(keyOf(t))) continue;
		used.add(keyOf(t));
		next.push(t);
	}
	// Sans tâche principale désignée, la plus pressante du plan en tient lieu
	if (!focus) focus = next.shift();

	// Ce qui presse et n'entre pas dans le plan : une décision à prendre, jamais un oubli silencieux
	const showDecisions = sections.triage || Boolean(data.isRecoveryMode);
	const decisions = showDecisions
		? [...overdue, ...todayTasks].filter((t, i, all) =>
			!used.has(keyOf(t)) && !dismissed.has(`task:${keyOf(t)}`) && all.findIndex(o => keyOf(o) === keyOf(t)) === i)
		: [];
	const decided = new Set(decisions.map(keyOf));

	const starter = sections.quickWins
		? open(data.quickWinTasks).find(t => doableToday(t) && !used.has(keyOf(t)) && !decided.has(keyOf(t)))
		: undefined;
	if (starter) used.add(keyOf(starter));

	// Bientôt : toute la semaine qui vient, regroupée par jour à l'affichage (groupUpcoming)
	const upcoming = sections.vigilance
		? [...open(data.upcomingTasks)].sort(compareByDate).filter(t => !used.has(keyOf(t))).slice(0, UPCOMING_MAX)
		: [];

	// Pour avancer : pas en reprise (le tri passe d'abord), une seule action les jours de faible énergie
	const advanceLimit = !sections.advance || data.isRecoveryMode ? 0 : data.energy <= 3 ? 1 : 2;
	// Rien ne presse : la première action à faire avancer devient la tâche principale
	const advance = selectAdvanceTasks({
		tasks: data.undatedTasks || [],
		today,
		projects: data.projects || [],
		goals: goalList(prefs),
		prioritized: data.userPrioritizedTasks,
		lastDoneByFile: data.lastDoneByFile,
		exclude: new Set([...used, ...decided, ...[...dismissed].map(k => k.replace(/^task:/, ''))]),
		limit: focus ? advanceLimit : advanceLimit + 1
	});
	if (!focus && advance.length) focus = advance.shift()?.task;

	const stalledGoals = sections.goals ? (data.stalledGoals || []).filter(g => !dismissed.has(goalKey(g))) : [];

	// À traiter : quelques notes de la boîte de réception, une seule les jours de faible énergie ou en reprise
	const inboxLimit = prefs.inboxMode !== 'process' ? 0 : data.energy <= 3 || data.isRecoveryMode ? 1 : 3;
	const inbox = selectInboxNotes(data.inboxNotes || [], today, dismissed, inboxLimit);

	return {
		focus,
		focusCarried,
		focusCarry: focusCarried ? (data.previousFocus?.carry ?? 0) + 1 : 0,
		next,
		starter,
		decisions,
		upcoming,
		advance,
		stalledGoals,
		inbox: inbox.items,
		inboxTotal: inbox.total,
		capacity
	};
}

/** Créneaux libres du jour et créneau proposé pour chaque tâche du plan (agenda connecté et rendez-vous à heure fixe). */
export function planSlots(data: Pick<BriefingVaultData, 'busyRanges' | 'dayContext' | 'currentTime'>, plan: DayPlan): DaySlots | null {
	const tasks = [plan.focus, ...plan.next, ...plan.advance.map(a => a.task)].filter((t): t is ObsidianTask => Boolean(t));
	return daySlots({ busy: data.busyRanges, tasks, dayContext: data.dayContext, now: data.currentTime });
}

/* ----- Reporter une tâche ----- */

export interface DeferOption {
	label: string;
	date: string;
}

/** Dates proposées pour reporter une tâche : demain, prochain jour travaillé, lundi, dans une semaine, dans un mois. */
export function deferOptions(today: string, prefs: Pick<BriefingPreferences, 'workDays'> = DEFAULT_BRIEFING_PREFERENCES): DeferOption[] {
	const options: DeferOption[] = [];
	const add = (label: string, date: string) => {
		if (!options.some(o => o.date === date)) options.push({ label, date });
	};
	const tomorrow = CalendarDate.addDays(today, 1);
	add(t('date.tomorrow'), tomorrow);
	const workDays = prefs.workDays || [];
	if (workDays.length) {
		for (let i = 1; i <= 7; i++) {
			const date = CalendarDate.addDays(today, i);
			if (workDays.includes(CalendarDate.fromISO(date).getDay())) {
				add(t('defer.nextWorkDay', { day: capitalize(weekdayName(CalendarDate.fromISO(date).getDay())) }), date);
				break;
			}
		}
	}
	const dow = CalendarDate.fromISO(today).getDay();
	add(t('defer.nextMonday'), CalendarDate.addDays(today, ((8 - dow) % 7) || 7));
	add(t('date.inAWeek'), CalendarDate.addDays(today, 7));
	add(t('defer.inAMonth'), CalendarDate.addMonths(today, 1));
	return options;
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * Déplace les dates qui rendent la tâche due (retard ou aujourd'hui) vers `date`.
 * Une échéance encore lointaine n'est pas touchée.
 */
export function rescheduleLine(line: string, task: ObsidianTask, today: string, date: string, config: TaskSyntaxConfig = DEFAULT_SYNTAX_CONFIG): string {
	let out = line;
	let moved = false;
	if (task.scheduledDate && task.scheduledDate <= today) {
		out = TaskMutator.setScheduledDate(out, date, config);
		moved = true;
	}
	if (task.dueDate && task.dueDate <= today) {
		out = TaskMutator.setDueDate(out, date, config);
		moved = true;
	}
	if (!moved && task.startDate && task.startDate <= today && !task.dueDate && !task.scheduledDate) {
		out = TaskMutator.setStartDate(out, date, config);
		moved = true;
	}
	if (!moved) out = TaskMutator.setDueDate(out, date, config);
	return out;
}

/* ----- Texte du briefing (copie, note quotidienne, chat) ----- */

export function planToMarkdown(plan: DayPlan, commentary: string, today: string, agenda: Array<{ time: string; title: string }> = [], slots: DaySlots | null = null, firstStep = ''): string {
	const parts: string[] = [];
	if (commentary.trim()) parts.push(commentary.trim());
	if (agenda.length) parts.push(t('plan.mdAgenda', { list: agenda.map(a => `- ${a.time} : ${a.title}`).join('\n') }));
	const lines: string[] = [];
	const when = (tk: ObsidianTask) => {
		const slot = slots?.byTask.get(keyOf(tk));
		return slot ? `${humanTiming(tk, today)} · ${slotText(slot)}` : humanTiming(tk, today);
	};
	if (plan.focus) lines.push(t('plan.mdMain', { title: plan.focus.title, when: when(plan.focus) }));
	if (plan.focus && firstStep.trim()) lines.push(`  - ${t('plan.mdFirstStep', { step: firstStep.trim() })}`);
	plan.next.forEach(tk => lines.push(`- ${tk.title} (${when(tk)})`));
	if (plan.starter) lines.push(t('plan.mdStarter', { title: plan.starter.title }));
	if (lines.length) parts.push(t('plan.mdPlan', { list: lines.join('\n') }));
	if (plan.advance.length) parts.push(t('plan.mdAdvance', { list: plan.advance.map(a => `- ${a.task.title} (${a.source})`).join('\n') }));
	if (plan.stalledGoals.length) parts.push(t('plan.mdGoals', { list: plan.stalledGoals.map(g => `- ${g}`).join('\n') }));
	if (plan.inbox.length) parts.push(t('plan.mdInbox', { list: plan.inbox.map(n => `- ${inboxLink(n)} : ${inboxActionText(n.action)}`).join('\n') }));
	if (plan.decisions.length) parts.push(t('plan.mdDecide', { list: plan.decisions.map(tk => `- ${tk.title} (${humanTiming(tk, today)})`).join('\n') }));
	if (plan.upcoming.length) parts.push(t('plan.mdSoon', { list: plan.upcoming.map(tk => `- ${tk.title} (${humanTiming(tk, today)})`).join('\n') }));
	return parts.join('\n\n');
}
