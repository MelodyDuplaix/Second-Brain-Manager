import { t, weekdayName } from '../i18n';
import { ObsidianTask } from '../models/task';
import { TaskMutator } from '../mutators/taskMutator';
import { TaskSyntaxConfig, DEFAULT_SYNTAX_CONFIG } from '../models/syntaxConfig';
import { BriefingPreferences, DEFAULT_BRIEFING_PREFERENCES } from '../models/briefingPreferences';
import { CalendarDate } from './taskCalendarService';
import {
	compareUrgency,
	dayCapacityFactor,
	isOpenBriefingTask,
	isRelevantToday,
	suggestedTaskCount,
	taskTiming
} from './briefingContext';
import type { BriefingVaultData } from './morningBriefingService';

/* ==========================================================================
   Plan du jour calculé sans IA : la tâche principale, les suivantes,
   les tâches sur lesquelles trancher et ce qui arrive bientôt.
   ========================================================================== */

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

/**
 * Construit le plan du jour à partir des données du briefing.
 * Ordre : tâche principale, puis le jour, les retards, le projet choisi, les tâches importantes, les prochains jours,
 * jusqu'à la capacité du jour. Les retards et tâches du jour qui n'y entrent pas deviennent des décisions.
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
	const relevant = (t: ObsidianTask) => isRelevantToday(t, today);
	const dueNow = (t: ObsidianTask) => {
		const kind = taskTiming(t, today).kind;
		return kind === 'overdue' || kind === 'today';
	};

	const todayTasks = byUrgency(open(data.todayTasks));
	const overdue = byUrgency(open(data.overdueTasks));
	const projectTasks = data.focusProject ? byUrgency(open(data.projectTasks).filter(relevant)) : [];

	// Tâche principale : le projet choisi d'abord ; sinon la priorité d'hier pas encore faite, si elle presse toujours
	const previous = data.previousFocus && !data.previousFocus.done && data.previousFocus.task && isOpenBriefingTask(data.previousFocus.task)
		? data.previousFocus.task
		: undefined;
	const oneThing = data.oneThingTask && isOpenBriefingTask(data.oneThingTask) ? data.oneThingTask : undefined;
	let focus: ObsidianTask | undefined;
	if (projectTasks.length) focus = projectTasks[0];
	else if (previous && (dueNow(previous) || !oneThing || !dueNow(oneThing)) && relevant(previous)) focus = previous;
	else focus = oneThing;
	const focusCarried = Boolean(focus && previous && keyOf(focus) === keyOf(previous));

	const used = new Set<string>(focus ? [keyOf(focus)] : []);
	const next: ObsidianTask[] = [];
	const candidates = [
		...todayTasks,
		...overdue,
		...projectTasks,
		...open(data.priorityTasks).filter(relevant),
		...open(data.upcomingTasks)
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
		? open(data.quickWinTasks).find(t => !used.has(keyOf(t)) && !decided.has(keyOf(t)))
		: undefined;
	if (starter) used.add(keyOf(starter));

	const upcoming = sections.vigilance
		? open(data.upcomingTasks).filter(t => !used.has(keyOf(t))).slice(0, 4)
		: [];

	return {
		focus,
		focusCarried,
		focusCarry: focusCarried ? (data.previousFocus?.carry ?? 0) + 1 : 0,
		next,
		starter,
		decisions,
		upcoming,
		capacity
	};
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

export function planToMarkdown(plan: DayPlan, commentary: string, today: string, agenda: Array<{ time: string; title: string }> = []): string {
	const parts: string[] = [];
	if (commentary.trim()) parts.push(commentary.trim());
	if (agenda.length) parts.push(t('plan.mdAgenda', { list: agenda.map(a => `- ${a.time} : ${a.title}`).join('\n') }));
	const lines: string[] = [];
	if (plan.focus) lines.push(t('plan.mdMain', { title: plan.focus.title, when: humanTiming(plan.focus, today) }));
	plan.next.forEach(t => lines.push(`- ${t.title} (${humanTiming(t, today)})`));
	if (plan.starter) lines.push(t('plan.mdStarter', { title: plan.starter.title }));
	if (lines.length) parts.push(t('plan.mdPlan', { list: lines.join('\n') }));
	if (plan.decisions.length) parts.push(t('plan.mdDecide', { list: plan.decisions.map(tk => `- ${tk.title} (${humanTiming(tk, today)})`).join('\n') }));
	if (plan.upcoming.length) parts.push(t('plan.mdSoon', { list: plan.upcoming.map(tk => `- ${tk.title} (${humanTiming(tk, today)})`).join('\n') }));
	return parts.join('\n\n');
}
