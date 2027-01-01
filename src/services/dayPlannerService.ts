import { TFile, normalizePath } from 'obsidian';
import { dateLocale, t, weekdayName } from '../i18n';
import type SecondBrainPlugin from '../main';
import { GoogleCalendarEvent } from '../models/googleCalendar';
import { DAY_START, DayConstraints, DayPlanRecord, PlacedBlock, PlanBlock, WeekDay, baseId, dayClock, emptyConstraints, findDayPlan, fold, mentionedDay, parseWeekNote, weekNoteText } from '../models/dayPlanner';
import { plainLinks, splitTitleTags, toText } from '../utils/text';
import { localDateStr } from './briefingContext';
import { DailyEntryParser } from './dailyEntriesService';
import { ADD, BusyItem, activeWeek, constrainedBlocks, hasId, isMeal, labelWords, mealsToAsk, planDay, sameActivity, sameThing } from './dayPlannerEngine';
import { PlanEdit, editPlan } from './dayPlannerEdit';
import { asksChange, isPrecise, momentFor } from './dayPlannerAsk';
import { AskContext, CLAIM_FEEDBACK, DURATIONS_TOOL, OtherDayContext, PLAN_TOOL, PlanningContext, applyOps, asksPlan, claimsPlanChange, dropImitations, isPlanningCommand, PRIVATE_LABEL, maskLabels, maskPrivate, otherDaySection, planLines, planRefs, planningContext, planningInstructions, roomFor, wantsRestart } from './dayPlannerPrompt';
import type { ChatMessage } from '../models/llm';
import type { AgentMode, AgentToolResult } from './agentOrchestrator';
import { atTime, closeLine, foldMoves, insertPlanLine, isWritable, lateBusy, planLine, readNote, writePlan } from './dayPlannerNote';
import { DayPlannerDurations } from './dayPlannerDurations';
import { GoogleCalendarService } from './googleCalendarService';
import { CalendarDate } from './taskCalendarService';
import { VaultContextService } from './vaultContextService';
import { truncateText } from './llmLimits';

const DAY = 24 * 60;
/** Ligne de la semaine type marquée privée, même mal écrite */
const PRIVATE_LINE = /\b(?:privee?|private)\b/;
/** Dans une conversation, l'agenda n'est pas relu à chaque message */
const CHAT_EVENTS_AGE = 3 * 60 * 1000;
/** Un jour nommé dans la conversation reste le sujet pendant ce temps */
const DAY_TOPIC_AGE = 60 * 60 * 1000;
/** Jusqu'où un planning peut être préparé, et combien de temps les lignes écrites sont retenues */
const MAX_DAYS_AHEAD = 60;
const LINES_KEPT = 35;
/** Part de la note de semaine type donnée à l'IA, en caractères */
const WEEK_TEXT_MAX = 12000;

/** État précédent, et la ligne ajoutée à la note par « c'est fait », à retirer si on annule. */
type PastPlan = Pick<DayPlanRecord, 'date' | 'constraints' | 'removed' | 'done' | 'blocks'> & { logged?: string; batch?: number; pending?: boolean; none?: boolean };

/** Jour dont il est question dans le chat. `asked` : son planning est demandé, pas seulement une chose à retenir. */
export interface ChatDay {
	date: string;
	fresh: boolean;
	asked: boolean;
}

/** Ce que la conversation dit de la demande en cours. */
export interface ChatAsk {
	/** Messages de l'utilisateur depuis le dernier planning */
	said: string;
	/** Jour du dernier planning touché ou nommé */
	date?: string;
	/** Le planning est le sujet en cours */
	planning: boolean;
}

interface LoadedDay extends ChatDay {
	/** Début des identifiants donnés à l'IA */
	prefix: string;
	blocks: PlanBlock[];
	busy: BusyItem[];
	/** Planning d'avant un appel en partie refusé : le suivant dit tout ce qui a changé */
	origin?: { record?: DayPlanRecord };
}

export interface DayPlanRequest {
	/** Jour du planning ; aujourd'hui par défaut */
	date?: string;
	/** Contraintes du jour ; sans elles, celles du planning en cours */
	constraints?: DayConstraints;
	/** Remettre les blocs retirés */
	restart?: boolean;
	/** Blocs modifiés : recalculés même s'ils avaient commencé */
	changed?: string[];
	/** Blocs à remettre parmi ceux retirés ou faits */
	restore?: string[];
	/** Blocs à remettre s'ils sont retirés, mais pas s'ils sont faits */
	again?: string[];
	/** Blocs terminés, et ajouts refaits plus tard : leur ligne passée reste dans la note */
	finished?: string[];
	redone?: string[];
	/** Durées changées : un bloc commencé garde son début */
	resized?: Array<{ id: string; duration: number }>;
	/** Moments pris qui viennent d'être annoncés */
	claimed?: Array<{ start: number; end: number }>;
	/** Oublier aussi les lignes déplacées à la main */
	forget?: boolean;
	/** Retour à un état précédent */
	back?: PastPlan;
	/** Le changement pourra être annulé ; `batch` : avec les autres de la même réponse */
	undoable?: boolean;
	batch?: number;
	/** Retouches demandées : s'il y a déjà un planning, tout le reste garde son heure */
	edits?: PlanEdit[];
	/** Âge accepté des rendez-vous déjà lus, en ms */
	eventsAge?: number;
	signal?: AbortSignal;
}

export interface DayPlanOutcome {
	record: DayPlanRecord;
	/** Ce qui n'a pas pu être lu (agenda, lignes de la semaine type) : toujours affiché */
	warnings: string[];
}

/** Rendez-vous à heure fixe de l'utilisateur, soirée après minuit comprise. */
export function eventsBusy(events: GoogleCalendarEvent[], date: string, own: (ev: GoogleCalendarEvent) => boolean): BusyItem[] {
	const minutes = (iso: string): number => {
		const d = new Date(iso);
		return CalendarDate.diffDays(date, localDateStr(d)) * DAY + d.getHours() * 60 + d.getMinutes();
	};
	return events
		.filter(ev => ev.status !== 'cancelled' && ev.start?.dateTime && ev.end?.dateTime && own(ev))
		.map(ev => ({ start: Math.max(0, minutes(ev.start.dateTime as string)), end: Math.min(DAY + DAY_START, minutes(ev.end.dateTime as string)), label: ev.summary || '' }))
		.filter(b => b.end > b.start);
}

/** Note de la semaine type réglée, si elle existe. */
export function weekNoteFile(plugin: SecondBrainPlugin): TFile | null {
	const path = plugin.settings.dayPlanner.weekNotePath.trim();
	const file = path ? plugin.app.vault.getAbstractFileByPath(normalizePath(path.replace(/(\.md)?$/i, '.md'))) : null;
	return file instanceof TFile ? file : null;
}

export class DayPlannerService {
	/** Un changement à la fois : deux calculs simultanés écriraient deux fois dans la note. */
	private static queue: Promise<unknown> = Promise.resolve();

	/** Tâches du dernier briefing, pour les blocs « tâches » du prochain calcul. */
	private static briefing: { date: string; titles: string[] } | null = null;

	public static setBriefingTasks(titles: string[]): void {
		this.briefing = { date: this.currentDate(), titles };
	}

	private static minutesOf(date: string): number {
		const d = new Date();
		return CalendarDate.diffDays(date, localDateStr(d)) * DAY + d.getHours() * 60 + d.getMinutes();
	}

	/** États précédents d'aujourd'hui, pour « annule ». */
	private static history: PastPlan[] = [];

	/** Changements faits par une même réponse (« reporte à demain » touche deux jours) : annulés ensemble. */
	private static batch = 0;

	private static remember(date: string, record: PastPlan | undefined, batch?: number): void {
		// Le premier planning d'un jour à venir s'annule aussi : ce jour redevient vide
		const empty = date > this.currentDate() ? { date, none: true, constraints: undefined, removed: [], done: [], blocks: [] } : undefined;
		const past: PastPlan | undefined = record ?? empty;
		const kept = this.history.filter(r => r.date >= this.currentDate() && (past || r.date !== date));
		this.history = [...kept, ...(past ? [{ ...past, batch }] : [])].slice(-20);
	}

	public static canUndo(date = this.currentDate()): boolean {
		return this.history.some(r => r.date === date);
	}

	/** Heure de référence d'un jour : maintenant, ou le tout début pour un jour à venir. */
	private static clock(date: string): number {
		return date > this.currentDate() ? DAY_START : this.minutesOf(date);
	}

	/** Annule le dernier changement ; faux s'il n'y en a pas. */
	public static undo(plugin: SecondBrainPlugin, date = this.currentDate()): Promise<boolean> {
		return this.exclusive(async () => {
			const back = [...this.history].reverse().find(r => r.date === date);
			if (!back) return false;
			await this.keepingHistory(async () => {
				this.history = this.history.filter(r => r !== back);
				if (back.pending || back.none) await this.unplan(plugin, back);
				else await this.compute(plugin, { date, back, eventsAge: CHAT_EVENTS_AGE });
			});
			return true;
		});
	}

	/** Retour à un jour sans planning : ses lignes quittent la note, ce qui était retenu est gardé. */
	private static async unplan(plugin: SecondBrainPlugin, back: PastPlan): Promise<void> {
		const record = this.current(plugin, back.date);
		if (record?.blocks.some(b => b.raw)) {
			const daily = await new VaultContextService(plugin.app, plugin.settings).getOrCreateDailyNote(back.date, plugin.settings.dailyNoteTemplatePath);
			if (!daily.file) throw new Error(t('cal.dailyNotFound'));
			const parser = new DailyEntryParser(plugin.settings);
			await plugin.app.vault.process(daily.file, content =>
				writePlan(content, parser, readNote(content, parser, record.blocks, plugin.settings.dailyEntriesDefaultDuration, record.own).intact, [], true).content);
		}
		const empty = { left: [], taskTitles: [], understood: [], updatedAt: new Date().toISOString() };
		await this.save(plugin, back.none ? { ...empty, date: back.date, blocks: [], removed: [], done: [] } : { ...empty, ...back, updatedAt: empty.updatedAt });
	}

	/** Un changement qui échoue ne laisse pas d'étape à annuler, et n'en perd pas. */
	private static async keepingHistory<T>(action: () => Promise<T>): Promise<T> {
		const { history } = this;
		try {
			return await action();
		} catch (err) {
			this.history = history;
			throw err;
		}
	}

	/** Remet les blocs retirés aujourd'hui. */
	public static async bringBack(plugin: SecondBrainPlugin, date = this.currentDate()): Promise<void> {
		await this.run(plugin, { date, restart: true, undoable: true });
	}

	/**
	 * « /planning » attend-il encore son planning ? S'il en existe déjà un pour la suite de la
	 * journée, il est gardé, sauf demande claire de tout refaire, faite aujourd'hui et pas encore servie.
	 */
	public static isPlanningFresh(plugin: SecondBrainPlugin, messages: ChatMessage[], date = this.currentDate()): boolean {
		const asked = messages.map(m => m.role === 'user' && isPlanningCommand(m.content)).lastIndexOf(true);
		if (asked === -1 || messages.slice(asked + 1).some(m => m.dayPlan)) return false;
		const sentOn = this.dayOf(messages[asked]);
		if ((mentionedDay(messages[asked].content, sentOn) ?? this.currentDate()) !== date) return false;
		if (!this.hasPlanAhead(plugin, date)) return true;
		// Conversation rouverte, ou réponse supprimée : le planning lui-même dit quand il a été refait
		const at = messages[asked].timestamp;
		const served = this.current(plugin, date)?.restartedAt;
		if (at && ((served && served >= at) || sentOn !== this.currentDate())) return false;
		return messages.slice(asked).some(m => m.role === 'user' && wantsRestart(m.content));
	}

	private static dayOf(message: ChatMessage): string {
		return message.timestamp ? this.currentDate(new Date(message.timestamp)) : this.currentDate();
	}

	/** Jours dont parle la conversation : aujourd'hui, et le dernier jour à venir nommé depuis peu. */
	public static chatDays(plugin: SecondBrainPlugin, messages: ChatMessage[]): { fresh: boolean; other?: ChatDay; ask: ChatAsk } {
		return { ...this.daysOf(plugin, messages), ask: this.askOf(messages) };
	}

	private static askOf(messages: ChatMessage[]): ChatAsk {
		const today = this.currentDate();
		const said = messages.filter(m => m.role === 'user');
		const last = said[said.length - 1];
		if (!last) return { said: '', planning: false };
		// Une réponse à une question de l'IA se lit avec la demande de départ
		const served = messages.map(m => Boolean(m.dayPlan)).lastIndexOf(true);
		const open = messages.slice(served + 1).filter(m => m.role === 'user').slice(-3);
		const text = open.map(m => m.content.replace(/^\s*\/planning\b/i, '')).join('\n');
		const named = mentionedDay(last.content, this.dayOf(last));
		const now = /\b(?:aujourd.?hui|ce soir|cet apres-midi|ce matin|ce midi|maintenant|tout de suite|today|tonight|this (?:evening|afternoon|morning)|now)\b/.test(fold(last.content));
		const touched = served === -1 ? undefined : messages[served].planDates;
		const date = named ?? (now ? today : touched?.length === 1 ? touched[0] : undefined);
		const planning = messages.slice(-7).some(m => m.dayPlan || (m.role === 'user' && isPlanningCommand(m.content)));
		return { said: text, date, planning };
	}

	private static daysOf(plugin: SecondBrainPlugin, messages: ChatMessage[]): { fresh: boolean; other?: ChatDay } {
		const today = this.currentDate();
		const said = messages.filter(m => m.role === 'user');
		const last = said[said.length - 1];
		const age = (m: ChatMessage): number => (m === last ? 0 : Date.parse(last.timestamp ?? '') - Date.parse(m.timestamp ?? ''));
		const recent = said.filter(m => age(m) < DAY_TOPIC_AGE).reverse();
		const date = recent.map(m => mentionedDay(m.content, this.dayOf(m))).find(d => d !== undefined);
		const fresh = this.isPlanningFresh(plugin, messages);
		if (!date || date <= today || date > CalendarDate.addDays(today, MAX_DAYS_AHEAD)) return { fresh };
		const other = this.isPlanningFresh(plugin, messages, date);
		return { fresh, other: { date, fresh: other, asked: other || recent.some(m => mentionedDay(m.content, this.dayOf(m)) === date && asksPlan(m.content)) } };
	}

	/** « Demain, mardi 29 décembre » */
	public static dayTitle(date: string): string {
		const name = CalendarDate.fromISO(date).toLocaleDateString(dateLocale(), { weekday: 'long', day: 'numeric', month: 'long' });
		if (date === this.currentDate()) return t('planner.todayTitle');
		return CalendarDate.diffDays(this.currentDate(), date) === 1 ? t('planner.tomorrow', { date: name }) : name.charAt(0).toUpperCase() + name.slice(1);
	}

	private static exclusive<T>(action: () => Promise<T>): Promise<T> {
		const next = this.queue.then(action, action);
		this.queue = next.catch(() => undefined);
		return next;
	}

	/** Jour en cours : avant 5 h, on est encore dans la journée de la veille. */
	public static currentDate(now = new Date()): string {
		const today = localDateStr(now);
		return now.getHours() * 60 < DAY_START ? CalendarDate.addDays(today, -1) : today;
	}

	public static tomorrow(): string {
		return CalendarDate.addDays(this.currentDate(), 1);
	}

	/** Planning enregistré d'un jour, aujourd'hui par défaut. */
	public static current(plugin: SecondBrainPlugin, date = this.currentDate()): DayPlanRecord | undefined {
		if (!plugin.isFeatureEnabled('dayPlanner')) return undefined;
		return findDayPlan(plugin.pluginData, date);
	}

	/** Le planning a-t-il écrit des lignes dans une note, aujourd'hui ou pour un jour à venir ? */
	public static hasLines(plugin: SecondBrainPlugin): boolean {
		return this.written(plugin).length > 0;
	}

	private static written(plugin: SecondBrainPlugin): DayPlanRecord[] {
		const { dayPlan, dayPlansAhead = [] } = plugin.pluginData ?? {};
		const today = this.currentDate();
		return plugin.isFeatureEnabled('dayPlanner')
			? [dayPlan, ...dayPlansAhead].filter((r): r is DayPlanRecord => !!r && r.date >= today && r === findDayPlan(plugin.pluginData, r.date) && r.blocks.some(b => b.raw))
			: [];
	}

	/** Suit les lignes déplacées ou effacées dans la note, sans rien y écrire. */
	public static syncNote(plugin: SecondBrainPlugin): Promise<void> {
		return this.exclusive(async () => {
			for (const record of this.written(plugin)) await this.follow(plugin, record);
		});
	}

	private static async follow(plugin: SecondBrainPlugin, record: DayPlanRecord): Promise<void> {
		const daily = await new VaultContextService(plugin.app, plugin.settings).getDailyNote(record.date);
		if (daily.content === undefined) return;
		const { current } = readNote(daily.content, new DailyEntryParser(plugin.settings), record.blocks, plugin.settings.dailyEntriesDefaultDuration, record.own);
		if (current.every((b, i) => b === record.blocks[i])) return;
		// Gardé en mémoire, sans nouvelle date : la note fait foi, et un planning recalculé
		// sur un autre appareil doit rester le plus récent
		this.store(plugin, {
			...record,
			blocks: [...current].sort((a, b) => a.start - b.start || a.end - b.end),
			constraints: foldMoves(record.constraints, current.filter((b, i) => b !== record.blocks[i]))
		});
		plugin.refreshDayPlanViews();
	}

	/** Reste-t-il quelque chose de prévu ce jour-là ? */
	public static hasPlanAhead(plugin: SecondBrainPlugin, date = this.currentDate()): boolean {
		return Boolean(this.current(plugin, date)?.blocks.some(b => !b.gone && b.end > this.clock(date)));
	}

	/** Les tâches du briefing sont celles d'aujourd'hui : un autre jour garde les siennes. */
	private static taskTitles(record: DayPlanRecord | undefined, date: string): string[] {
		return this.briefing?.date === date && date === this.currentDate() ? this.briefing.titles : record?.taskTitles ?? [];
	}

	/** Ce que l'IA doit savoir d'un jour : ses blocs, ce qui est pris, son planning. */
	private static async dayContext(plugin: SecondBrainPlugin, date: string, asked: boolean): Promise<{ context: PlanningContext; pending: boolean }> {
		const today = date === this.currentDate();
		const now = this.clock(date);
		const saved = this.current(plugin, date);
		// Des choses seulement retenues pour ce jour restent valables quand son planning est demandé
		const fresh = asked && !saved?.pending;
		const record: DayPlanRecord | undefined = saved && fresh
			? { ...saved, constraints: saved.constraints?.done.length ? { ...emptyConstraints(), done: saved.constraints.done } : undefined, removed: saved.done, blocks: saved.blocks.filter(b => b.raw || b.end <= now) }
			: saved;
		const taskTitles = this.taskTitles(saved, date);
		const week = await this.readWeek(plugin, date);
		const blocks = withTasks(week?.blocks ?? [], taskTitles);
		const vault = new VaultContextService(plugin.app, plugin.settings);
		const daily = await vault.getDailyNote(date);
		const note = readNote(daily.content ?? '', new DailyEntryParser(plugin.settings), record?.blocks ?? [], plugin.settings.dailyEntriesDefaultDuration, record?.own);
		const busy = [...await this.readEvents(plugin, date, [], CHAT_EVENTS_AGE), ...await this.readLate(plugin, date), ...note.busy];
		const already = [...(record?.done ?? []), ...(record?.constraints?.done ?? [])];
		// Lignes de la note du jour, si l'IA a le droit de la lire ; jamais une activité privée
		const file = plugin.app.vault.getAbstractFileByPath(daily.path);
		const readable = file instanceof TFile && !vault.getFilterService().isFileExcluded(file, daily.content);
		const doneToday = [
			...(readable ? note.busy.filter(b => b.start < now && b.label && !blocks.some(x => x.private && sameActivity(x.label, b.label))).map(b => `${plainLinks(b.label ?? '')} (${blockTime(b)})`) : []),
			// Refait de zéro : les lignes passées du planning restent dans la note, l'IA doit les connaître
			...(readable && fresh ? note.intact.filter(b => b.raw && b.end <= now).map(b => `${b.label} (${blockTime(b)})`) : []),
			...(record?.done ?? []).filter(id => id.startsWith(ADD)).map(id => id.slice(ADD.length))
		];
		const input = { blocks, busy, now, constraints: record?.constraints, removed: [...(record?.removed ?? []), ...note.touched, ...already], done: already, previous: note.intact };
		return {
			pending: Boolean(saved?.pending),
			context: {
				blocks, busy, now,
				weekday: weekdayName(CalendarDate.fromISO(date).getDay()),
				meals: today ? mealsToAsk(input) : [],
				assumed: today ? planDay({ ...input, blocks: maskPrivate(blocks) }).assumed : [],
				constraints: record?.constraints,
				plan: fresh ? [] : note.intact,
				removed: input.removed.map(baseId),
				doneToday,
				fresh: asked,
				tasks: taskTitles.map(title => splitTitleTags(plainLinks(title)).text || title),
				noWeek: week === null,
				instructions: plugin.settings.dayPlanner.instructions
			}
		};
	}

	/** Prépare un autre jour pour le chat : ce que l'IA en saura, et ses identifiants. */
	private static async loadDay(plugin: SecondBrainPlugin, day: ChatDay, prefix: string): Promise<{ loaded: LoadedDay; other: OtherDayContext }> {
		const { context, pending } = await this.dayContext(plugin, day.date, day.fresh);
		return {
			loaded: { ...day, fresh: day.fresh && !pending, prefix, blocks: context.blocks, busy: context.busy },
			other: { ...context, date: day.date, title: this.dayTitle(day.date), prefix, pending }
		};
	}

	/**
	 * Consignes et outil du planning, ajoutés à toute conversation du chat. `fresh` : « /planning »
	 * vient d'être tapé, le premier appel repart de la semaine type (blocs retirés compris).
	 * `dates` reçoit les jours dont le planning a changé.
	 */
	public static async chatMode(plugin: SecondBrainPlugin, fresh = false, other?: ChatDay, ask: ChatAsk = { said: '', planning: false }): Promise<AgentMode & { dates: Set<string> }> {
		const today = this.currentDate();
		await this.syncNote(plugin);
		const { context, pending } = await this.dayContext(plugin, today, fresh);
		const week = await this.weekText(plugin);
		const catalog = await this.readCatalog(plugin);
		const days = new Map<string, LoadedDay>([[today, { date: today, fresh: fresh && !pending, asked: true, prefix: '', blocks: context.blocks, busy: context.busy }]]);
		const second = other && other.date > today ? await this.loadDay(plugin, other, 'x') : undefined;
		if (second) days.set(second.loaded.date, second.loaded);
		const dates = new Set<string>();
		const batch = ++this.batch;
		return {
			dates,
			day: today,
			tidy: dropImitations,
			undone: t('planner.notDone'),
			instructions: planningInstructions(week, context.instructions),
			context: planningContext(context, second?.other),
			tools: {
				[PLAN_TOOL]: { label: t('planner.building'), run: args => this.runCall(plugin, args, days, batch, dates, { ...ask, catalog }) },
				[DURATIONS_TOOL]: { label: t('durations.reading'), run: args => this.durations(plugin, args) }
			},
			// Demande de changement restée sans appel ni question : le planning n'a pas bougé non plus
			check: (text, silent) => (claimsPlanChange(text) || (silent && !text.includes('?') && asksChange(ask.said) && ((ask.planning && !/\b(?:notes?|texte|phrase|paragraphe|resume|tags?|liens?|fichier|sentence|paragraph|summary|file)\b/.test(fold(ask.said))) || this.aboutPlan(ask.said, context.plan, catalog))) ? CLAIM_FEEDBACK : undefined),
			// Le modèle a pu oublier l'enveloppe { tool, arguments }
			inferTool: args => (Array.isArray(args.ops) ? PLAN_TOOL : Array.isArray(args.apply) ? DURATIONS_TOOL : undefined)
		};
	}

	/** Hors d'une conversation de planning : une activité connue, avec une heure, un moment ou un décalage. */
	private static aboutPlan(said: string, plan: PlacedBlock[], catalog: PlanBlock[]): boolean {
		if (!plan.length) return false;
		const words = labelWords(said);
		return [...plan, ...catalog].some(b => !b.private && labelWords(b.label).some(w => words.includes(w)))
			&& (isPrecise(said) || momentFor('', said) !== undefined || /\b(?:decal|repouss|avanc|report|postpone|shift|reschedul)/.test(fold(said)));
	}

	/** Compare les durées de la semaine type au temps noté, ou écrit celles que l'utilisateur accepte. */
	private static async durations(plugin: SecondBrainPlugin, args: Record<string, unknown>): Promise<AgentToolResult> {
		const review = await DayPlannerDurations.review(plugin, this.currentDate());
		if (!review) return { output: t('planner.weekUnset'), answer: t('planner.weekUnset') };
		const gaps = review.gaps.filter(g => !g.private);
		const names = (Array.isArray(args.apply) ? args.apply : args.apply ? [args.apply] : []).map(x => fold(toText(x))).filter(Boolean);
		if (!names.length) {
			const answer = gaps.length
				? [...gaps.map(g => `- ${g.label} : ${t('durations.detail', { planned: g.planned, actual: g.actual, days: g.days })}`), '', t('durations.ask')].join('\n')
				: review.compared ? t('durations.allGood', { count: review.compared }) : t('durations.tooFew');
			return { output: answer, answer };
		}
		const wanted = gaps.filter(g => names.some(n => /^(tout|toutes|tous|all)$/.test(n) || fold(g.label).includes(n) || n.includes(fold(g.label))));
		if (!wanted.length) return { output: `Rien n'a été changé. Écarts trouvés : ${gaps.map(g => g.label).join(', ') || 'aucun'}. Pour changer seulement un planning, utilise ${PLAN_TOOL}.` };
		const applied = await DayPlannerDurations.apply(plugin, wanted);
		const answer = wanted.map(g => (applied.includes(g)
			? `- ${t('durations.applied', { label: g.label, planned: g.planned, actual: g.actual })}`
			: `- ${t('durations.notApplied', { label: g.label })}`)).join('\n');
		return { output: answer, answer };
	}

	/** Un appel de l'IA : chaque changement va au jour qu'il désigne, par "day" ou par son identifiant. */
	private static async runCall(plugin: SecondBrainPlugin, args: Record<string, unknown>, days: Map<string, LoadedDay>, batch: number, dates: Set<string>, ask: ChatAsk & { catalog: PlanBlock[] }): Promise<AgentToolResult> {
		const today = this.currentDate();
		const nothing = (why: string): AgentToolResult => ({ output: `Rien n'a été changé. ${why}` });
		const read = (value: unknown): string | null | undefined => {
			const text = toText(value).trim();
			if (!text) return undefined;
			if (/^(aujourd.?hui|today|ce jour)$/i.test(text) || text === today) return today;
			const date = mentionedDay(text, today);
			return date && date >= today && date <= CalendarDate.addDays(today, MAX_DAYS_AHEAD) ? date : null;
		};
		const others = [...days.values()].filter(d => d.date !== today);
		const common = read(args.day);
		const ops = (Array.isArray(args.ops) ? args.ops : args.ops ? [args.ops] : []) as unknown[];
		const fallback = !others.length ? today : others.length === 1 && others[0].fresh ? others[0].date
			: ask.date && days.has(ask.date) ? ask.date : undefined;
		const groups = new Map<string, unknown[]>();
		if (!ops.length) groups.set(common ?? fallback ?? today, []);
		if (common === null) return nothing(`Le jour « ${toText(args.day)} » n'est pas utilisable : "day" est "demain" ou une date AAAA-MM-JJ à venir.`);
		for (const raw of ops) {
			const op = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
			const id = toText(op.id).trim().toLowerCase();
			const own = read(op.day);
			const named = others.find(d => new RegExp(`^${d.prefix}[abm]\\d+$`).test(id))?.date ?? (/^[abm]\d+$/.test(id) ? today : undefined);
			const kind = toText(op.op).trim().toLowerCase();
			const lastChange = kind === 'undo' ? this.history[this.history.length - 1]?.date : undefined;
			const date = own ?? named ?? common ?? lastChange ?? fallback;
			const told = own ?? common;
			if (own === null || !date) return nothing(`Précise "day" pour ${kind || 'ce changement'} : "${today}" (aujourd'hui) ou ${others.map(d => `"${d.date}"`).join(', ')}.`);
			if (named === today && told && told !== today) {
				const loaded = days.get(told);
				return nothing(`${id} est un bloc d'aujourd'hui, pas du ${told}. ${loaded ? `Les identifiants de ce jour commencent par « ${loaded.prefix} ».` : 'Reprends sans "day" pour aujourd\'hui, ou avec l\'intitulé du bloc à la place de l\'identifiant.'}`);
			}
			if (kind === 'done' && date > today) return nothing(`${id || 'Ce bloc'} est prévu le ${date} : il ne peut pas déjà être fait. Utilise remove s'il n'a pas lieu.`);
			groups.set(date, [...(groups.get(date) ?? []), raw]);
		}

		const results: AgentToolResult[] = [];
		for (const [date, list] of groups) {
			let day = days.get(date);
			if (!day) {
				const next = await this.loadDay(plugin, { date, fresh: false, asked: !list.length || !this.onlyKeeps(list) }, String.fromCharCode('x'.charCodeAt(0) + others.length));
				day = next.loaded;
				days.set(date, day);
				// Des blocs habituels sont visés sans que l'IA ait vu ceux de ce jour
				if (list.length && !this.onlyKeeps(list)) {
					results.push({ output: `Rien n'a été changé pour ${this.dayTitle(date)} : voici ce jour, refais ton appel avec ses identifiants.\n${otherDaySection(next.other)}` });
					continue;
				}
			}
			const res = await this.planFromChat(plugin, { ...args, ops: list }, day, batch, dates, ask);
			const title = date === today ? '' : `**${this.dayTitle(date)}**\n`;
			results.push({ output: title + res.output, ...(res.answer !== undefined ? { answer: title + res.answer } : {}), ...(res.note ? { note: title + res.note } : {}) });
		}
		const answers = results.flatMap(r => (r.answer !== undefined ? [r.answer] : []));
		return { output: results.map(r => r.output).join('\n\n'), ...(answers.length === results.length
			? { answer: answers.join('\n\n') }
			: { note: results.flatMap(r => r.answer ?? r.note ?? []).join('\n\n') }) };
	}

	/** Seulement des choses à retenir (ajout, moment pris), sans toucher aux blocs habituels ? */
	private static onlyKeeps(ops: unknown[]): boolean {
		return ops.every(op => ['add', 'busy'].includes(toText((op as Record<string, unknown> | null)?.op).trim().toLowerCase()));
	}

	/** Retient des choses pour un jour à venir sans en faire le planning. */
	private static keepForLater(plugin: SecondBrainPlugin, date: string, constraints: DayConstraints, blocks: PlanBlock[], batch: number): Promise<void> {
		return this.exclusive(() => this.keepingHistory(async () => {
			this.remember(date, this.current(plugin, date), batch);
			await this.save(plugin, {
				date, pending: true, constraints, blocks: [], removed: [], done: [], left: [], taskTitles: [],
				understood: describeConstraints(constraints, blocks), forAi: describeConstraints(constraints, maskPrivate(blocks)), updatedAt: new Date().toISOString()
			});
		}));
	}

	/** Changements demandés par l'IA : planning recalculé, et ce qui a bougé en clair. */
	private static async planFromChat(plugin: SecondBrainPlugin, args: Record<string, unknown>, day: LoadedDay, batch: number, dates: Set<string>, ask: ChatAsk & { catalog: PlanBlock[] }): Promise<AgentToolResult> {
		const { date, blocks, fresh, prefix } = day;
		await this.syncNote(plugin);
		const last = this.current(plugin, date);
		// Des choses seulement retenues pour ce jour : son planning est nouveau
		let before = day.origin ? day.origin.record : last?.pending ? undefined : last;
		const { ops } = args;
		const undoing = !fresh && applyOps(last?.constraints, ops, blocks, false, prefix).undo;
		const undone = undoing ? [...this.history].reverse().find(x => x.date === date) : undefined;
		if (undoing && !(await this.undo(plugin, date))) return { output: 'Rien à annuler : aucun changement fait aujourd\'hui.' };
		// Tout ce que la même réponse avait changé revient, l'autre jour compris (« reporte à demain »)
		const twins = new Set<string>();
		for (let twin; undone?.batch && (twin = [...this.history].reverse().find(x => x.batch === undone.batch));) {
			await this.undo(plugin, twin.date);
			if (twin.date === date) continue;
			twins.add(twin.date);
			dates.add(twin.date);
		}
		const base = this.current(plugin, date);
		const facts = fresh ? undefined : base?.constraints;
		const settled = [...(base?.done ?? []), ...(base?.constraints?.done ?? [])];
		const active = new Set(activeWeek({ blocks, busy: day.busy, constraints: facts, removed: [...(fresh ? [] : base?.removed ?? []), ...settled], done: settled }).map(b => b.id));
		const about: AskContext = { active, said: ask.said, catalog: ask.catalog, plan: fresh ? [] : base?.blocks.filter(b => !b.gone), now: this.clock(date) };
		const applied = applyOps(base?.constraints, ops, blocks, fresh, prefix, about);
		const list = Array.isArray(ops) ? ops : [];
		const more = !undoing || list.length > 1;
		const misread = t('planner.notUnderstood', { items: applied.problems.map(p => /« (.+?) »/.exec(p)?.[1] ?? '…').join(', ') });
		// Rien d'utilisable : le planning ne bouge pas, l'IA corrige son appel
		if (applied.problems.length && applied.problems.length === list.length) {
			return { output: `Rien n'a été changé. ${applied.problems.join(' ; ')}.` };
		}
		if (date > this.currentDate() && !day.asked && !base?.blocks.length && list.length && (this.onlyKeeps(list) || applied.renamed.length === list.length)) {
			await this.keepForLater(plugin, date, applied.constraints, blocks, batch);
			const kept = describeConstraints(applied.constraints, maskPrivate(blocks)).join(' ; ');
			return { output: `RETENU pour ce jour, planning pas encore fait : ${kept}`, answer: `- ${t('planner.keptForLater', { items: kept })}` };
		}
		let warnings: string[] = [];
		if (more) {
			({ warnings } = await this.run(plugin, {
				date, batch, undoable: !undoing && !day.origin,
				constraints: applied.constraints, changed: applied.changed, restore: applied.restore, again: applied.again,
				finished: applied.finished, resized: applied.resized, redone: applied.redone, claimed: applied.claimed, edits: fresh || applied.reset ? undefined : applied.edits, restart: applied.reset, forget: applied.reset, eventsAge: CHAT_EVENTS_AGE
			}));
		}
		day.fresh = false;
		dates.add(date);
		const record = this.current(plugin, date) as DayPlanRecord;
		// Refait, ou reparti d'un planning dont toutes les lignes avaient été effacées : tout est nouveau
		if (applied.reset || !before?.blocks.some(b => !b.gone)) before = undefined;

		day.origin = applied.problems.length ? { record: before } : undefined;

		const shown = maskPrivate(record.blocks);
		// « Pas de place » : dit une fois, pas à chaque changement
		const left = maskLabels(record.left.filter(l => !before?.left.includes(l) || applied.edits.some(e => blocks.find(b => b.id === e.id)?.label === l)), blocks);
		const elsewhere = applied.wanted.flatMap(w => {
			const got = shown.find(b => baseId(b.id) === w.id);
			return got && Math.abs(got.start - w.start) > 10 ? [t('planner.notAtTime', { label: w.label, wanted: dayClock(w.start), got: dayClock(got.start) })] : [];
		});
		// À remettre, mais la note a déjà une ligne pour cette activité : le plugin n'y touche pas, il le dit
		const absent = planRefs(blocks, record.constraints, prefix)
			.filter(r => r.kind !== 'busy' && applied.restore.includes(r.id) && !applied.renamed.some(x => x.to === r.id) && !record.blocks.some(b => baseId(b.id) === r.id) && !left.includes(r.label))
			.map(r => t('planner.notPlaced', { label: r.label }));
		// Un ajout écarté parce qu'il est déjà fait : le dire, pour pouvoir le redemander avec une heure
		const dropped = applied.constraints.add.filter(a => a.start === undefined && !record.blocks.some(b => b.id === `${ADD}${fold(a.label)}`)
			&& record.understood.includes(t('planner.gotAlready', { label: a.label })) && applied.again.some(id => sameThing(id.slice(ADD.length), a.label)));
		// Le même bloc sous un autre nom : ni retiré, ni ajouté
		const renamed = applied.renamed.filter(r => !blocks.some(b => b.id === r.id && b.private));
		// Une annulation rend aussi les noms d'avant
		if (undoing) for (const b of maskPrivate(before?.blocks ?? [])) {
			const now = shown.find(x => x.id === b.id);
			if (now && now.label !== b.label && !renamed.some(r => r.id === baseId(b.id))) renamed.push({ id: baseId(b.id), to: baseId(b.id), from: b.label, label: now.label });
		}
		const names = renamed.map(r => {
			const b = shown.find(x => baseId(x.id) === r.to && x.end > this.clock(date)) ?? shown.find(x => baseId(x.id) === r.to);
			return b ? t('planner.diffNamed', { from: r.from, label: r.label, time: blockTime(b) }) : t('planner.notPlaced', { label: r.label });
		});
		const diff = before ? planDiff(maskPrivate(before.blocks.filter(b => !b.gone)).map(b => {
			const to = renamed.find(r => r.id === baseId(b.id))?.to;
			// Sa nouvelle heure est déjà dite avec son nom
			const now = to === undefined || b.id !== baseId(b.id) ? undefined : shown.find(x => x.id === to);
			return now ? { ...b, id: now.id, start: now.start, end: now.end } : b;
		}), shown, this.clock(record.date), [...applied.constraints.done, ...applied.finished], record.constraints?.names?.map(n => n.id)) : [];
		// Demandé mais déjà prévu : dire à quelle heure, sinon la réponse semble vide
		const was = new Set(before?.blocks.filter(b => !b.gone).map(b => `${b.id}|${b.start}|${b.end}`));
		const inPlace = shown.filter(b => was.has(`${b.id}|${b.start}|${b.end}`) && (b.kind !== 'filler' || record.constraints?.names?.some(n => n.id === b.id)) && (applied.restore.includes(b.id)
			|| applied.constraints.add.some(a => applied.again.includes(`${ADD}${fold(a.label)}`) && record.understood.includes(t('planner.gotCovered', { label: a.label, by: b.label })))));
		// Nouveau planning : rien d'autre ne dit ce que l'IA a écarté, ni qu'un repas passé a été gardé
		const skipped = before ? [] : maskPrivate(blocks).filter(b => record.constraints?.skip.includes(b.id)).map(b => b.label);
		const lateMeals = before || date !== this.currentDate() ? [] : shown.filter(b => isMeal(b.label) && !applied.restore.includes(b.id)
			&& blocks.some(w => w.id === b.id && b.start - w.start >= 60));
		const summary = [
			...[...twins].map(d => t('planner.undoneToo', { day: this.dayTitle(d) })),
			...dropped.map(a => t('planner.gotAlready', { label: a.label })),
			...elsewhere,
			...absent,
			...inPlace.map(b => t('planner.inPlace', { label: b.label, time: blockTime(b) })),
			...names,
			...diff,
			...(skipped.length ? [t('planner.skipped', { labels: skipped.join(', ') })] : []),
			...lateMeals.map(b => t('planner.mealLate', { label: b.label, time: blockTime(b) })),
			...(left.length ? [t('planner.left', { labels: left.join(', ') })] : []),
			// Les mêmes lignes mal lues ne sont pas redites à chaque changement
			...warnings.filter(w => !before || !w.startsWith(t('planner.unreadable', { lines: '' })))
		];
		return {
			output: [
				...(applied.problems.length ? [`NON APPLIQUÉ, à corriger ou à demander : ${applied.problems.join(' ; ')}`] : []),
				'PLANNING ENREGISTRÉ :',
				...planLines(record.blocks, planRefs(blocks, record.constraints, prefix)),
				...summary
			].join('\n'),
			// Tout est passé : le résultat s'affiche tout de suite, sans second appel à l'IA
			...(applied.problems.length ? { note: [...summary, misread].map(line => `- ${line}`).join('\n') } : { answer: summary.map(line => `- ${line}`).join('\n') || t(before && list.length && !undoing ? 'planner.nothingMoved' : 'planner.updated') })
		};
	}

	/** Calcule le planning du jour et l'enregistre (dans la note aussi, selon le réglage). */
	public static run(plugin: SecondBrainPlugin, options: DayPlanRequest = {}): Promise<DayPlanOutcome> {
		return this.exclusive(() => this.keepingHistory(() => {
			if (options.undoable) this.remember(options.date ?? this.currentDate(), this.current(plugin, options.date), options.batch);
			return this.compute(plugin, options);
		}));
	}

	private static async compute(plugin: SecondBrainPlugin, options: DayPlanRequest): Promise<DayPlanOutcome> {
		if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
		const date = options.date ?? this.currentDate();
		const ahead = date > this.currentDate();
		const now = () => this.clock(date);
		const settings = plugin.settings;
		const previous = this.current(plugin, date);
		const warnings: string[] = [];
		const taskTitles = this.taskTitles(previous, date);
		const asked = options.back ? options.back.constraints : options.constraints ?? previous?.constraints;
		const changed = new Set(options.changed ?? []);
		const restored = (id: string) => hasId(options.restore ?? [], id);

		const week = await this.readWeek(plugin, date);
		if (week?.unreadable.length) warnings.push(t('planner.unreadable', { lines: week.unreadable.map(line => (PRIVATE_LINE.test(fold(line)) ? PRIVATE_LABEL : line)).join(' ; ') }));
		if (!week && settings.dayPlanner.weekNotePath.trim()) warnings.push(t('planner.weekMissing', { path: settings.dayPlanner.weekNotePath.trim() }));
		const template = withTasks(week?.blocks ?? [], taskTitles);

		const events = [...await this.readEvents(plugin, date, warnings, options.eventsAge), ...await this.readLate(plugin, date)];
		const vault = new VaultContextService(plugin.app, settings);
		const parser = new DailyEntryParser(settings);
		const duration = settings.dailyEntriesDefaultDuration;
		const writing = settings.dayPlanner.output === 'note';
		const hasLines = Boolean(previous?.blocks.some(b => b.raw));
		const daily = writing || hasLines || options.back?.logged
			? await vault.getOrCreateDailyNote(date, settings.dailyNoteTemplatePath)
			: { ...(await vault.getDailyNote(date)), file: null };
		if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');

		// Tout se calcule sur le contenu au moment d'écrire : une ligne notée entre-temps compte aussi
		let record: DayPlanRecord | undefined;
		let unreadable = false;
		let notes: string[] = [];
		const build = (original: string): string => {
			const time = now();
			let content = original;
			const logged = options.back?.logged ? parser.parse(content, '', '').find(e => e.raw === options.back?.logged) : undefined;
			if (logged) content = content.split('\n').filter((_line, i) => i !== logged.line).join('\n');
			const before = previous?.blocks ?? [];
			let note = readNote(content, parser, before, duration, previous?.own);
			// Un bloc commencé garde son début : seule sa fin change, ou il redevient ce qu'il était avant l'annulation
			// Retouche d'un planning en cours : rien n'est recalculé depuis la semaine type
			const edits = !options.restart && !options.back ? options.edits : undefined;
			note = { ...note, intact: note.intact.map(b => {
				const was = b.moved ? undefined : options.back?.blocks.find(x => x.id === b.id && !x.gone && x.start < time);
				if (was) return { ...b, start: was.start, end: was.end };
				const asked = b.start < time && b.end > b.start ? options.resized?.find(r => r.id === baseId(b.id)) : undefined;
				if (!asked || edits) return b;
				changed.delete(asked.id);
				const { moved: _moved, ...rest } = b;
				return { ...rest, end: b.start + asked.duration, resized: true };
			}) };
			// Tout a été retiré, effacé ou fait : il ne reste rien à adapter, on repart de zéro
			const restart = options.restart || Boolean(previous && !options.back && !note.intact.some(b => b.raw || !hasLines));
			// Terminé : la ligne reste dans la note, et devient une ligne de l'utilisateur
			const over = note.intact.filter(b => b.raw && ((b.start < time && hasId([...(options.finished ?? []), ...(asked?.done ?? [])], baseId(b.id)))
				|| (b.end <= time && (options.redone ?? []).includes(b.id))));
			if (over.length) {
				for (const b of over) content = closeLine(content, parser, b, time);
				const rest = note.intact.filter(b => !over.includes(b));
				note = { ...note, intact: rest, busy: readNote(content, parser, rest, duration, previous?.own).busy };
			}
			// « Annule » après « c'est fait » : la ligne arrêtée redevient le bloc d'avant
			const reopened = (options.back?.blocks ?? []).filter(b => b.raw && !b.gone && !before.some(x => x.id === b.id)).flatMap(b => {
				const line = parser.parse(content, '', '').find(e => e.start === b.start && fold(e.text) === fold(b.label));
				return line ? [{ block: b, raw: line.raw }] : [];
			});
			if (reopened.length) {
				const all = [...note.intact, ...reopened.map(r => ({ ...r.block, raw: r.raw }))];
				note = { ...note, busy: readNote(content, parser, all, duration, previous?.own).busy };
			}
			const constraints = foldMoves(asked, options.forget ? [] : note.intact.filter(b => !changed.has(baseId(b.id)) && (!options.back || b.raw)));
			// « Pas de danse » : le film choisi suit la ligne « sans danse »
			if (constraints?.names) constraints.names = this.followNames(constraints.names, template, activeWeek({ blocks: template, busy: [...events, ...note.busy], constraints, removed: options.restart ? [] : previous?.removed, done: previous?.done }));
			const done = (options.back ?? previous)?.done.filter(id => !restored(id)) ?? [];
			const already = constraints?.done ?? [];
			const removed = restart ? done : [...new Set([...((options.back ?? previous)?.removed ?? []), ...note.touched])]
				.filter(id => !restored(id) && (hasId(done, id) || !hasId(options.again ?? [], id)));
			// De zéro ou en arrière, un bloc transparent en cours est recalculé lui aussi
			const kept = [
				...note.intact.filter(b => !changed.has(baseId(b.id)) && (!(restart || options.back) || b.raw || (b.moved && !options.back) || b.end <= time)
					&& !(b.moved && b.start >= time && (options.claimed ?? []).some(c => c.start < b.end && c.end > b.start)))
					.map(b => (options.forget ? { ...b, moved: undefined } : b)),
				...reopened.map(r => r.block),
				...(options.back?.blocks ?? []).filter(b => !b.raw && b.moved && b.kind === 'filler' && b.end > time)
			];
			const day = ahead ? openDay(template, constraints, [...events, ...note.busy]) : { open: time, blocks: template };
			const planned = planDay({ blocks: day.blocks, busy: [...events, ...note.busy], now: day.open, constraints, removed: [...removed, ...already], done: [...done, ...already], previous: kept });
			const input = { template, constraints, busy: [...events, ...note.busy], removed: [...removed, ...already], done: [...done, ...already] };
			const edited = edits && !restart ? this.retouch(edits, input, note.intact, previous as DayPlanRecord, time, events, planned.covered, planned.already) : undefined;
			const back = options.back && !options.back.none ? this.goBack(options.back, note.intact, removed) : undefined;
			const result = { ...planned, ...(edited ? { blocks: edited.blocks, left: edited.left } : back) };
			// « Le film du soir sera Dune » dans un trou trop court : il a le temps qu'il lui faut
			if (!edited && !back) for (const n of constraints?.names ?? []) {
				const room = roomFor(result.blocks.filter(b => baseId(b.id) === n.id && b.kind === 'filler' && b.start >= time), n.duration);
				if (!room) continue;
				const res = editPlan({ current: result.blocks, busy: input.busy, now: time, known: constrainedBlocks(template, constraints, time), edits: [room] });
				result.blocks = res.blocks;
				result.left = [...new Set([...result.left, ...res.left])];
			}
			result.blocks = withNames(result.blocks, template, constraints?.names, previous?.constraints?.names);
			notes = edited?.notes ?? [];
			const written = writePlan(content, parser, [...note.intact, ...reopened.map(r => ({ ...r.block, raw: r.raw }))], result.blocks, writing);
			unreadable = written.unreadable;
			const lines = new Set(written.blocks.map(b => b.raw));
			const names = new Set(written.blocks.map(b => fold(b.label)));
			const own = parser.parse(written.content, '', '').filter(e => !lines.has(e.raw) && names.has(fold(e.text))).map(e => e.raw);
			// Affiché seulement : la ligne citée peut venir d'une note ou d'un agenda que l'IA ne doit pas lire
			const doubtful = result.doubtful.map(x => t('planner.doubtful', { label: x.label, by: x.by }));
			const understood = (known: PlanBlock[]): string[] => {
				const name = (label: string) => (known === template ? label : maskLabels([label], template)[0]);
				return [
					...describeConstraints(constraints, known, result.covered.map(x => ({ label: x.label, by: name(x.by) })), result.already),
					...result.assumed.map(label => t('planner.assumedDone', { label: name(label) }))
				];
			};
			record = { date, constraints, blocks: written.blocks, removed, done, left: result.left, taskTitles, understood: [...understood(template), ...doubtful], forAi: understood(maskPrivate(template)), own, restartedAt: options.forget ? new Date().toISOString() : previous?.restartedAt, updatedAt: new Date().toISOString() };
			return written.content;
		};
		if (daily.file instanceof TFile) await plugin.app.vault.process(daily.file, build);
		else if (writing) throw new Error(t('cal.dailyNotFound'));
		else build(daily.content ?? '');
		if (unreadable) warnings.push(t('planner.lineFormat'));
		warnings.push(...notes);

		await this.save(plugin, record as unknown as DayPlanRecord);
		return { record: record as unknown as DayPlanRecord, warnings };
	}

	/**
	 * Retouche le planning en cours ; undefined s'il n'en reste rien : la journée est alors recalculée.
	 */
	private static retouch(
		asked: PlanEdit[],
		input: { template: PlanBlock[]; constraints?: DayConstraints; busy: BusyItem[]; removed: string[]; done: string[] },
		current: PlacedBlock[],
		previous: DayPlanRecord,
		now: number,
		events: BusyItem[],
		covered: Array<{ label: string; by: string }>,
		already: string[]
	): { blocks: PlacedBlock[]; left: string[]; notes: string[] } | undefined {
		if (!current.some(b => b.end > now)) return undefined;
		const { template, constraints, busy } = input;
		const week = (c: DayConstraints | undefined, removed: string[], done: string[]): Set<string> =>
			new Set(activeWeek({ blocks: template, busy, constraints: c, removed, done }).filter(b => !c?.skip.includes(b.id)).map(b => b.id));
		const was = week(previous.constraints, [...previous.removed, ...(previous.constraints?.done ?? [])], [...previous.done, ...(previous.constraints?.done ?? [])]);
		const is = week(constraints, input.removed, input.done);
		const has = (id: string): boolean => current.some(b => baseId(b.id) === id && b.end > now);
		const named = new Set(asked.map(e => e.id));

		const edits = asked.flatMap((e): PlanEdit[] => {
			if (!e.id.startsWith(ADD) || e.op !== 'fit') return [e];
			const label = constraints?.add.find(a => `${ADD}${fold(a.label)}` === e.id)?.label;
			if (!label || already.includes(label)) return [];
			// « Une lessive » quand « ménage : lessive » est prévu ce jour : c'est lui qui est remis ou gardé
			const by = template.find(b => b.label === covered.find(x => x.label === label)?.by);
			if (!by) return [e];
			return has(by.id) ? [] : [{ op: 'fit', id: by.id, around: Math.max(by.start, now) }];
		});
		// « Pas de danse » : ses trajets partent avec elle, et la soirée habituelle revient
		const rank = { fixed: 0, essential: 1, flexible: 2, filler: 3 };
		const solidFor = (b: PlanBlock): { duration?: number; solid?: boolean } => {
			const chosen = b.kind === 'filler' ? constraints?.names?.find(n => n.id === b.id)?.duration : undefined;
			return chosen ? { duration: chosen, solid: true } : {};
		};
		const linked = template.filter(b => (b.onlyWith || b.unless) && !named.has(b.id));
		edits.push(...linked.filter(b => was.has(b.id) && !is.has(b.id) && has(b.id)).map((b): PlanEdit => ({ op: 'remove', id: b.id })));
		edits.push(...linked.filter(b => is.has(b.id) && !was.has(b.id) && !has(b.id) && b.duration > 0 && b.start + b.duration > now)
			.sort((a, b) => rank[a.kind] - rank[b.kind] || a.start - b.start)
			.map((b): PlanEdit => (b.kind === 'fixed' ? { op: 'place', id: b.id, start: b.start } : { op: 'fit', id: b.id, around: b.start, ...(b.kind === 'filler' ? { duration: b.duration } : {}), ...solidFor(b) })));

		// Une sortie annulée rend sa place à ce qu'elle avait fait sauter
		if (asked.length && asked.every(e => e.op === 'remove') && asked.some(e => /^(?:add|busy):/.test(e.id))) {
			edits.push(...template.filter(b => previous.left.includes(b.label) && is.has(b.id) && !has(b.id) && b.kind !== 'filler' && b.duration > 0 && b.start + b.duration > now)
				.map((b): PlanEdit => (b.kind === 'fixed' ? { op: 'place', id: b.id, start: b.start } : { op: 'fit', id: b.id, around: b.start, from: b.earliest, to: b.latest, gentle: true })));
		}

		const defined = constrainedBlocks(template, constraints && { ...constraints, skip: [] }, now);
		const known = [
			...defined,
			...(constraints?.busy ?? []).map((b): PlanBlock => ({ id: `busy:${b.start}:${fold(b.label)}`, label: b.label, kind: 'fixed', start: b.start, duration: b.end - b.start, min: b.end - b.start }))
		];
		// Déjà dans l'agenda à cette heure, ou dans la note sous ce nom : pas de doublon
		const doubled = (e: PlanEdit): boolean => {
			if (e.op !== 'place' || !e.id.startsWith('busy:')) return false;
			const end = e.start + (e.duration ?? 0);
			const label = constraints?.busy.find(b => b.start === e.start && b.end === end)?.label ?? '';
			return busy.some(o => o.start < end && o.end > e.start && Math.abs(o.start - e.start) <= 15 && (events.includes(o) || sameThing(label, o.label)));
		};
		const res = editPlan({ current, busy, now, known, edits: edits.filter(e => !doubled(e)), fillers: template.filter(b => b.kind === 'filler' && is.has(b.id)).map(b => b.id) });
		const placed = new Set(res.blocks.filter(b => b.end > now).map(b => b.label));
		const dropped = new Set(asked.filter(e => e.op === 'remove').map(e => defined.find(b => b.id === e.id)?.label));
		const hits = (a: BusyItem, b: BusyItem): boolean => a.start < b.end && a.end > b.start && a.end > a.start && b.end > b.start;
		const name = (b: PlacedBlock): string => maskPrivate([b])[0].label;
		const notes = [
			...res.stuck.flatMap(id => { const b = res.blocks.find(x => baseId(x.id) === id); return b ? [t('planner.stuck', { label: name(b), time: blockTime(b) })] : []; }),
			// Voulu par l'utilisateur, donc fait, mais pas sans le dire
			...res.blocks.filter(b => b.kind !== 'filler' && b.end > now && !current.some(o => o.id === b.id && o.start === b.start && o.end === b.end)).flatMap(b => {
				const other = [...busy, ...res.blocks.filter(o => o !== b && o.kind === 'fixed' && !(b.kind === 'fixed' && o.id > b.id))].find(o => hits(b, o));
				return other ? [t('planner.clash', { label: name(b), time: blockTime(b), other: blockTime(other) })] : [];
			})
		];
		return { blocks: res.blocks, left: [...new Set([...previous.left.filter(l => !dropped.has(l)), ...res.left])].filter(l => !placed.has(l)), notes };
	}

	private static followNames(names: NonNullable<DayConstraints['names']>, week: PlanBlock[], active: PlanBlock[]): NonNullable<DayConstraints['names']> {
		return names.map(n => {
			const usual = week.find(b => b.id === n.id);
			const twin = !usual || active.includes(usual) ? undefined : active.find(b => fold(b.label) === fold(usual.label));
			return twin ? { ...n, id: twin.id } : n;
		});
	}

	/** Le planning exactement comme avant, sauf ce qui a été déplacé ou effacé à la main dans la note depuis. */
	private static goBack(back: PastPlan, current: PlacedBlock[], removed: string[]): { blocks: PlacedBlock[] } {
		const gone = new Set(removed.map(baseId));
		return { blocks: back.blocks.filter(b => !b.gone && !gone.has(baseId(b.id))).map(b => current.find(c => c.id === b.id && c.raw && c.moved) ?? b) };
	}

	/** Bloc transparent déplacé dans le calendrier ; faux s'il sort de la journée. Le reste ne bouge pas. */
	public static moveBlock(plugin: SecondBrainPlugin, id: string, start: number, end: number, date = this.currentDate()): Promise<boolean> {
		return this.exclusive(async () => {
			const record = this.current(plugin, date);
			const block = record?.blocks.find(b => b.id === id);
			if (!record || !block || block.raw || start < DAY_START || start >= DAY + DAY_START) return false;
			const settings = plugin.settings;
			let moved = atTime(block, start, end);
			if (settings.dayPlanner.output === 'note' && isWritable(moved)) {
				// Il rejoint les autres lignes de la note
				const parser = new DailyEntryParser(settings);
				const raw = planLine(moved, parser);
				const daily = await new VaultContextService(plugin.app, settings).getOrCreateDailyNote(record.date, settings.dailyNoteTemplatePath);
				if (!daily.file) throw new Error(t('cal.dailyNotFound'));
				let written = false;
				await plugin.app.vault.process(daily.file, content => {
					const next = insertPlanLine(content, parser, raw, moved.start);
					written = next !== null;
					return next ?? content;
				});
				if (written) moved = { ...moved, raw };
			}
			if (!moved.raw) this.remember(date, record);
			await this.save(plugin, {
				...record,
				blocks: record.blocks.map(b => (b === block ? moved : b)).sort((a, b) => a.start - b.start || a.end - b.end),
				constraints: foldMoves(record.constraints, [moved]),
				updatedAt: new Date().toISOString()
			});
			return true;
		});
	}

	/** Bloc transparent fait : il rejoint la note du jour. Un bloc privé disparaît sans être noté. */
	public static markDone(plugin: SecondBrainPlugin, id: string): Promise<void> {
		return this.exclusive(() => this.keepingHistory(() => this.logDone(plugin, id)));
	}

	private static async logDone(plugin: SecondBrainPlugin, id: string): Promise<void> {
		const record = this.current(plugin);
		const block = record?.blocks.find(b => b.id === id);
		if (!record || !block || block.raw) return;
		let logged: string | undefined;
		if (!block.private) {
			const settings = plugin.settings;
			const parser = new DailyEntryParser(settings);
			const vault = new VaultContextService(plugin.app, settings);
			const line = planLine(block, parser);
			const write = async (date: string, insert: (content: string) => string | null): Promise<boolean> => {
				const daily = await vault.getOrCreateDailyNote(date, settings.dailyNoteTemplatePath);
				if (!daily.file) throw new Error(t('cal.dailyNotFound'));
				let done = false;
				await plugin.app.vault.process(daily.file, content => {
					const next = insert(content);
					done = next !== null;
					return next ?? content;
				});
				return done;
			};
			// Après minuit sans rien d'écrit le soir : la ligne va au début de la note du lendemain
			if (await write(record.date, content => parser.insertInDay(content, line, block.start))) logged = line;
			else {
				await write(CalendarDate.addDays(record.date, 1), content => parser.insert(content, line, block.start - DAY));
			}
		}
		this.remember(record.date, { ...record, logged });
		await this.drop(plugin, id, block.kind !== 'filler', true);
	}

	/** Retire un bloc transparent : il n'est pas replacé aujourd'hui. */
	public static remove(plugin: SecondBrainPlugin, id: string, date = this.currentDate()): Promise<void> {
		return this.exclusive(() => {
			this.remember(date, this.current(plugin, date));
			return this.drop(plugin, id, true, false, date);
		});
	}

	private static async drop(plugin: SecondBrainPlugin, id: string, forToday: boolean, done = false, date = this.currentDate()): Promise<void> {
		const record = this.current(plugin, date);
		if (!record) return;
		await this.save(plugin, {
			...record,
			blocks: record.blocks.filter(b => b.id !== id),
			removed: forToday ? [...new Set([...record.removed, baseId(id)])] : record.removed,
			done: forToday && done ? [...new Set([...record.done, baseId(id)])] : record.done,
			updatedAt: new Date().toISOString()
		});
	}

	/** Crée la note de semaine type avec un exemple à adapter ; une note existante n'est jamais modifiée. */
	public static async createWeekNote(plugin: SecondBrainPlugin): Promise<TFile> {
		const { vault } = plugin.app;
		const configured = plugin.settings.dayPlanner.weekNotePath.trim();
		const path = normalizePath((configured || t('planner.weekNoteName')).replace(/(\.md)?$/i, '.md'));
		const existing = vault.getAbstractFileByPath(path);
		let file: TFile;
		if (existing instanceof TFile) file = existing;
		else {
			const folder = path.split('/').slice(0, -1).join('/');
			if (folder && !vault.getAbstractFileByPath(folder)) await vault.createFolder(folder);
			file = await vault.create(path, t('planner.weekNoteExample'));
		}
		plugin.settings.dayPlanner.weekNotePath = path;
		await plugin.saveSettings();
		return file;
	}

	private static async save(plugin: SecondBrainPlugin, record: DayPlanRecord): Promise<void> {
		this.store(plugin, record);
		plugin.refreshDayPlanViews();
		await plugin.savePluginData();
	}

	/** Range un planning à son jour ; les jours passés sont oubliés. */
	private static store(plugin: SecondBrainPlugin, record: DayPlanRecord): void {
		const data = plugin.pluginData;
		const today = this.currentDate();
		const ahead = (data.dayPlansAhead ?? []).filter(r => r.date >= today && r.date !== record.date);
		if (record.date <= today) data.dayPlan = record;
		else ahead.push(record);
		data.dayPlansAhead = ahead.length ? ahead.sort((a, b) => (a.date < b.date ? -1 : 1)) : undefined;
		// Lignes laissées comme le planning les a écrites : elles ne disent rien du temps vraiment passé
		const oldest = CalendarDate.addDays(today, -LINES_KEPT);
		const lines = Object.entries(data.dayPlanLines ?? {}).filter(([date]) => date >= oldest && date !== record.date);
		const own = record.blocks.filter(b => b.raw && !b.resized && !b.gone).map(b => b.raw as string);
		data.dayPlanLines = own.length || lines.length ? Object.fromEntries([...lines, ...(own.length ? [[record.date, own] as [string, string[]]] : [])]) : undefined;
	}

	private static async readWeek(plugin: SecondBrainPlugin, date: string): Promise<WeekDay | null> {
		const file = weekNoteFile(plugin);
		if (!file) return null;
		return parseWeekNote(await plugin.app.vault.cachedRead(file), CalendarDate.fromISO(date).getDay());
	}

	/** Activités de tous les jours de la semaine type, pour retrouver l'heure habituelle de l'une d'elles. */
	private static async readCatalog(plugin: SecondBrainPlugin): Promise<PlanBlock[]> {
		const file = weekNoteFile(plugin);
		if (!file) return [];
		const content = await plugin.app.vault.cachedRead(file);
		return [0, 1, 2, 3, 4, 5, 6].flatMap(day => parseWeekNote(content, day).blocks);
	}

	/** La note de semaine type entière pour l'IA, si les réglages de confidentialité le permettent. */
	private static async weekText(plugin: SecondBrainPlugin): Promise<string | undefined> {
		const file = weekNoteFile(plugin);
		if (!file) return undefined;
		const content = await plugin.app.vault.cachedRead(file);
		if (new VaultContextService(plugin.app, plugin.settings).getFilterService().isFileExcluded(file, content)) return undefined;
		return truncateText(weekNoteText(content, PRIVATE_LABEL), WEEK_TEXT_MAX, () => '… [suite non incluse]');
	}

	/** Fin de soirée notée dans la note du lendemain : le calendrier l'y range après minuit. */
	private static async readLate(plugin: SecondBrainPlugin, date: string): Promise<BusyItem[]> {
		const { content } = await new VaultContextService(plugin.app, plugin.settings).getDailyNote(CalendarDate.addDays(date, 1));
		return content ? lateBusy(content, new DailyEntryParser(plugin.settings), plugin.settings.dailyEntriesDefaultDuration) : [];
	}

	private static lastEvents = new Map<string, { items: BusyItem[]; at: number }>();

	private static async readEvents(plugin: SecondBrainPlugin, date: string, warnings: string[], maxAge = 0): Promise<BusyItem[]> {
		if (!plugin.settings.googleRefreshToken || !plugin.isFeatureEnabled('calendar')) return [];
		const last = this.lastEvents.get(date);
		if (last && Date.now() - last.at < maxAge) return last.items;
		try {
			const start = CalendarDate.fromISO(date);
			start.setHours(0, 0, 0, 0);
			const end = CalendarDate.fromISO(CalendarDate.addDays(date, 1));
			end.setHours(DAY_START / 60, 0, 0, 0);
			const events = await GoogleCalendarService.getEvents(plugin.settings, { timeMin: start.toISOString(), timeMax: end.toISOString() });
			const items = eventsBusy(events, date, ev => GoogleCalendarService.isOwnEvent(ev, plugin.settings));
			this.lastEvents.set(date, { items, at: Date.now() });
			return items;
		} catch (err) {
			console.warn('[Second Brain Manager] Agenda illisible pour le planning du jour :', err);
			warnings.push(t('planner.calendarFailed'));
			return [];
		}
	}
}

/**
 * Jour à venir : la journée s'ouvre au lever, à l'heure habituelle ou demandée, ou plus tôt si une chose
 * est voulue avant. Un travail à l'heure du petit-déjeuner avance le lever et les essentiels du matin.
 */
function openDay(blocks: PlanBlock[], constraints: DayConstraints | undefined, busy: BusyItem[]): { open: number; blocks: PlanBlock[] } {
	const marker = blocks.find(b => b.duration === 0 && b.start < DAY / 2);
	const up = marker ?? blocks.find(b => b.duration > 0);
	const asked = (id: string) => constraints?.changes.find(x => x.id === id)?.start;
	const usual = marker ? asked(marker.id) ?? marker.start : Math.min(up?.start ?? 8 * 60, 9 * 60);
	const wanted = [
		...(constraints?.add ?? []).map(a => a.start),
		...(constraints?.changes ?? []).filter(x => x.id !== marker?.id).map(x => x.start)
	].filter((s): s is number => s !== undefined);

	const starts = new Map<string, number>();
	const [taken] = [...busy, ...(constraints?.busy ?? [])].filter(b => b.end > usual && b.start >= DAY_START).sort((a, b) => a.start - b.start);
	if (taken && up && asked(up.id) === undefined) {
		const morning = blocks.filter(b => b.kind === 'essential' && b.duration > 0 && b.start >= usual && b.start < Math.min(taken.start + 120, 11 * 60)
			&& asked(b.id) === undefined && !constraints?.skip.includes(b.id));
		if (morning.some(b => b.start < taken.end && b.start + b.duration > taken.start)) {
			let cursor = Math.max(DAY_START, taken.start - morning.reduce((sum, b) => sum + b.duration, 0));
			for (const b of morning) {
				starts.set(b.id, cursor);
				cursor += b.duration;
			}
		}
	}
	const open = Math.floor(Math.min(usual, ...wanted, ...starts.values()) / 5) * 5;
	if (marker && open < marker.start && asked(marker.id) === undefined) starts.set(marker.id, open);
	return { open, blocks: starts.size ? blocks.map(b => ({ ...b, start: starts.get(b.id) ?? b.start })).sort((a, b) => a.start - b.start) : blocks };
}

/** Ce qui a bougé entre deux plannings, sans le remplissage ni ce qui est passé. */
export function planDiff(before: PlacedBlock[], after: PlacedBlock[], now: number, done: string[] = [], named: string[] = []): string[] {
	// Un remplissage qui porte un nom choisi (« Dune ») compte comme une vraie activité
	const counts = (b: PlacedBlock) => b.kind !== 'filler' || named.includes(baseId(b.id));
	const real = (list: PlacedBlock[]) => list.filter(b => counts(b) && b.end >= now);
	const same = (b: PlacedBlock) => before.some(o => o.id === b.id && o.start === b.start && o.end === b.end);
	// Une heure corrigée après coup compte aussi (« j'ai mangé à 11 h »)
	const [old, next] = [real(before), after.filter(b => counts(b) && (b.end >= now || !same(b)))];
	// Même intitulé sous un autre identifiant (moment pris déplacé, soirée avec ou sans un rendez-vous) : c'est un déplacement
	const twins = new Map<string, PlacedBlock>();
	const orphans = old.filter(o => !after.some(a => a.id === o.id));
	for (const b of next.filter(x => !before.some(o => o.id === x.id))) {
		const at = orphans.findIndex(o => fold(o.label) === fold(b.label));
		if (at >= 0) twins.set(b.id, orphans.splice(at, 1)[0]);
	}
	// Un remplissage n'est cité que s'il change de moment ou s'il n'en reste rien
	const spare = (list: PlacedBlock[], label: string) => list.filter(b => !counts(b) && b.end > now && fold(b.label) === fold(label));
	const fillers = [...new Map(before.filter(b => !counts(b) && b.end > now).map(b => [fold(b.label), b])).values()].flatMap(first => {
		if (after.some(b => counts(b) && baseId(b.id) === baseId(first.id))) return [];
		const [was, left] = [spare(before, first.label), spare(after, first.label)];
		if (!left.length) return [t('planner.diffRemoved', { label: first.label })];
		return left.some(a => was.some(b => a.start < b.end && b.start < a.end)) ? [] : [t('planner.diffMoved', { label: first.label, from: blockTime(was[0]), to: blockTime(left[0]) })];
	});
	const lines = [
		...next.flatMap(b => {
			const was = before.find(o => o.id === b.id) ?? twins.get(b.id);
			if (!was && b.id !== baseId(b.id) && before.some(o => baseId(o.id) === baseId(b.id))) return [t('planner.diffRest', { label: b.label, time: blockTime(b) })];
			if (!was) return [t('planner.diffAdded', { label: b.label, time: blockTime(b) })];
			return was.start !== b.start || was.end !== b.end ? [t('planner.diffMoved', { label: b.label, from: blockTime(was), to: blockTime(b) })] : [];
		}),
		...orphans.map(o => t(done.includes(baseId(o.id)) ? 'planner.gotDone' : 'planner.diffRemoved', { label: o.label })),
		...fillers
	];
	return lines.length > 14 ? [...lines.slice(0, 13), t('planner.diffMore', { count: lines.length - 13 })] : lines;
}

/** « 14:00 – 15:30 », ou « 09:00 » pour un repère. */
export const blockTime = (block: Pick<PlacedBlock, 'start' | 'end'>): string =>
	(block.end > block.start ? `${dayClock(block.start)} – ${dayClock(block.end)}` : dayClock(block.start));

/** Ce que l'IA a compris, à relire d'un coup d'œil. */
export function describeConstraints(c: DayConstraints | undefined, blocks: PlanBlock[], covered: Array<{ label: string; by: string }> = [], already: string[] = []): string[] {
	if (!c) return [];
	// Bloc disparu de la semaine type : son identifiant reprend l'intitulé, peut-être privé
	const label = (id: string) => blocks.find(b => b.id === id)?.label ?? '…';
	return [
		...c.busy.map(b => t('planner.gotBusy', { label: b.label, start: dayClock(b.start), end: dayClock(b.end) })),
		...c.done.map(id => t('planner.gotDone', { label: label(id) })),
		...c.skip.map(id => t('planner.gotSkip', { label: label(id) })),
		...c.changes.filter(x => x.start !== undefined || x.duration !== undefined).map(x => t('planner.gotChange', {
			label: label(x.id),
			detail: [x.start !== undefined ? dayClock(x.start) : '', x.duration !== undefined ? `${x.duration} min` : ''].filter(Boolean).join(', ')
		})),
		...(c.names ?? []).filter(n => blocks.some(b => b.id === n.id && !b.private)).map(n => t('planner.gotNamed', { from: label(n.id), label: n.label })),
		...covered.map(x => t('planner.gotCovered', { label: x.label, by: x.by })),
		...already.map(label => t('planner.gotAlready', { label })),
		...c.add.filter(a => !covered.some(x => x.label === a.label) && !already.includes(a.label)).map(a => t('planner.gotAdd', { label: a.label, minutes: a.duration })),
		...c.unclear.map(text => t('planner.gotUnclear', { text }))
	];
}

/** Noms du jour donnés aux blocs habituels ; un nom abandonné redevient l'intitulé de la semaine type. */
export function withNames(placed: PlacedBlock[], week: PlanBlock[], names: DayConstraints['names'] = [], before: DayConstraints['names'] = []): PlacedBlock[] {
	return placed.map(b => {
		const id = baseId(b.id);
		const old = before.find(n => n.id === id)?.label;
		const label = names.find(n => n.id === id)?.label ?? (b.label === old ? week.find(w => w.id === id)?.label : undefined);
		if (label === undefined || label === b.label) return b;
		// Sa ligne est à réécrire
		const { raw: _raw, ...rest } = b;
		return { ...rest, label };
	});
}

/** Les blocs « tâches » reçoivent les tâches du briefing, dans l'ordre. */
export function withTasks(blocks: PlanBlock[], titles: string[]): PlanBlock[] {
	const queue = [...titles];
	return blocks.map(b => {
		if (!b.tasks || !queue.length) return b;
		const title = queue.shift() as string;
		return { ...b, label: `${b.label} : ${splitTitleTags(plainLinks(title)).text || title}` };
	});
}
