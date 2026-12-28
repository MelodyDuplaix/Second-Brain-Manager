import { TFile, normalizePath } from 'obsidian';
import { t, weekdayName } from '../i18n';
import type SecondBrainPlugin from '../main';
import { GoogleCalendarEvent } from '../models/googleCalendar';
import { DAY_START, DayConstraints, DayPlanRecord, PlacedBlock, PlanBlock, WeekDay, baseId, dayClock, emptyConstraints, fold, parseWeekNote } from '../models/dayPlanner';
import { plainLinks, splitTitleTags } from '../utils/text';
import { localDateStr } from './briefingContext';
import { DailyEntryParser } from './dailyEntriesService';
import { ADD, BusyItem, hasId, mealsToAsk, planDay, sameActivity, sameThing } from './dayPlannerEngine';
import { CLAIM_FEEDBACK, PLAN_TOOL, applyOps, claimsPlanChange, isPlanningCommand, PRIVATE_LABEL, maskLabels, maskPrivate, planLines, planRefs, planningInstructions, wantsRestart } from './dayPlannerPrompt';
import type { ChatMessage } from '../models/llm';
import type { AgentMode, AgentToolResult } from './agentOrchestrator';
import { atTime, closeLine, foldMoves, insertPlanLine, isWritable, lateBusy, planLine, readNote, writePlan } from './dayPlannerNote';
import { GoogleCalendarService } from './googleCalendarService';
import { CalendarDate } from './taskCalendarService';
import { VaultContextService } from './vaultContextService';

const DAY = 24 * 60;
/** Ligne de la semaine type marquée privée, même mal écrite */
const PRIVATE_LINE = /\b(?:privee?|private)\b/;
/** Dans une conversation, l'agenda n'est pas relu à chaque message */
const CHAT_EVENTS_AGE = 3 * 60 * 1000;

/** État précédent, et la ligne ajoutée à la note par « c'est fait », à retirer si on annule. */
type PastPlan = Pick<DayPlanRecord, 'date' | 'constraints' | 'removed' | 'done' | 'blocks'> & { logged?: string };

export interface DayPlanRequest {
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
	/** Moments pris qui viennent d'être annoncés */
	claimed?: Array<{ start: number; end: number }>;
	/** Oublier aussi les lignes déplacées à la main */
	forget?: boolean;
	/** Retour à un état précédent */
	back?: PastPlan;
	/** Le changement pourra être annulé */
	undoable?: boolean;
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

	private static remember(record: PastPlan | undefined): void {
		this.history = [...this.history.filter(r => r.date === record?.date), ...(record ? [record] : [])].slice(-20);
	}

	public static canUndo(): boolean {
		return this.history.some(r => r.date === this.currentDate());
	}

	/** Annule le dernier changement ; faux s'il n'y en a pas. */
	public static undo(plugin: SecondBrainPlugin): Promise<boolean> {
		return this.exclusive(async () => {
			const back = this.canUndo() ? this.history[this.history.length - 1] : undefined;
			if (!back) return false;
			await this.keepingHistory(async () => {
				this.history = this.history.slice(0, -1);
				await this.compute(plugin, { back, eventsAge: CHAT_EVENTS_AGE });
			});
			return true;
		});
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
	public static async bringBack(plugin: SecondBrainPlugin): Promise<void> {
		await this.run(plugin, { restart: true, undoable: true });
	}

	/**
	 * « /planning » attend-il encore son planning ? S'il en existe déjà un pour la suite de la
	 * journée, il est gardé, sauf demande claire de tout refaire, faite aujourd'hui et pas encore servie.
	 */
	public static isPlanningFresh(plugin: SecondBrainPlugin, messages: ChatMessage[]): boolean {
		const asked = messages.map(m => m.role === 'user' && isPlanningCommand(m.content)).lastIndexOf(true);
		if (asked === -1 || messages.slice(asked + 1).some(m => m.dayPlan)) return false;
		if (!this.hasPlanAhead(plugin)) return true;
		// Conversation rouverte, ou réponse supprimée : le planning lui-même dit quand il a été refait
		const at = messages[asked].timestamp;
		const served = this.current(plugin)?.restartedAt;
		if (at && ((served && served >= at) || this.currentDate(new Date(at)) !== this.currentDate())) return false;
		return messages.slice(asked).some(m => m.role === 'user' && wantsRestart(m.content));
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

	/** Planning enregistré, s'il concerne la journée en cours. */
	public static current(plugin: SecondBrainPlugin, date = this.currentDate()): DayPlanRecord | undefined {
		if (!plugin.isFeatureEnabled('dayPlanner')) return undefined;
		const record = plugin.pluginData?.dayPlan;
		return record?.date === date ? record : undefined;
	}

	/** Suit les lignes déplacées ou effacées dans la note, sans rien y écrire. */
	public static syncNote(plugin: SecondBrainPlugin): Promise<void> {
		return this.exclusive(() => this.follow(plugin));
	}

	private static async follow(plugin: SecondBrainPlugin): Promise<void> {
		const record = this.current(plugin);
		if (!record?.blocks.some(b => b.raw)) return;
		const daily = await new VaultContextService(plugin.app, plugin.settings).getDailyNote(record.date);
		if (daily.content === undefined) return;
		const { current } = readNote(daily.content, new DailyEntryParser(plugin.settings), record.blocks, plugin.settings.dailyEntriesDefaultDuration, record.own);
		if (current.every((b, i) => b === record.blocks[i])) return;
		// Gardé en mémoire, sans nouvelle date : la note fait foi, et un planning recalculé
		// sur un autre appareil doit rester le plus récent
		plugin.pluginData.dayPlan = {
			...record,
			blocks: [...current].sort((a, b) => a.start - b.start || a.end - b.end),
			constraints: foldMoves(record.constraints, current.filter((b, i) => b !== record.blocks[i]))
		};
		plugin.refreshDayPlanViews();
	}

	/** Reste-t-il quelque chose de prévu aujourd'hui ? */
	public static hasPlanAhead(plugin: SecondBrainPlugin): boolean {
		const record = this.current(plugin);
		return Boolean(record?.blocks.some(b => !b.gone && b.end > this.minutesOf(record.date)));
	}

	private static taskTitles(record: DayPlanRecord | undefined): string[] {
		return this.briefing?.date === this.currentDate() ? this.briefing.titles : record?.taskTitles ?? [];
	}

	/**
	 * Consignes et outil du planning, ajoutés à toute conversation du chat. `fresh` : « /planning »
	 * vient d'être tapé, le premier appel repart de la semaine type (blocs retirés compris).
	 */
	public static async chatMode(plugin: SecondBrainPlugin, fresh = false): Promise<AgentMode> {
		const date = this.currentDate();
		const now = this.minutesOf(date);
		await this.syncNote(plugin);
		const saved = this.current(plugin, date);
		const record: DayPlanRecord | undefined = saved && fresh
			? { ...saved, constraints: saved.constraints?.done.length ? { ...emptyConstraints(), done: saved.constraints.done } : undefined, removed: saved.done, blocks: saved.blocks.filter(b => b.raw || b.end <= now) }
			: saved;
		const taskTitles = this.taskTitles(saved);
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
			instructions: planningInstructions({
				blocks, busy, now,
				weekday: weekdayName(CalendarDate.fromISO(date).getDay()),
				meals: mealsToAsk(input),
				assumed: planDay({ ...input, blocks: maskPrivate(blocks) }).assumed,
				constraints: record?.constraints,
				plan: fresh ? [] : note.intact,
				removed: input.removed.map(baseId),
				doneToday,
				fresh,
				tasks: taskTitles.map(title => splitTitleTags(plainLinks(title)).text || title),
				noWeek: week === null,
				instructions: plugin.settings.dayPlanner.instructions
			}),
			tools: { [PLAN_TOOL]: { label: t('planner.building'), run: args => this.planFromChat(plugin, args, blocks, fresh, () => { fresh = false; }) } },
			check: text => (claimsPlanChange(text) ? CLAIM_FEEDBACK : undefined),
			// Le modèle a pu oublier l'enveloppe { tool, arguments }
			inferTool: args => (Array.isArray(args.ops) ? PLAN_TOOL : undefined)
		};
	}

	/** Changements demandés par l'IA : planning recalculé, et ce qui a bougé en clair. */
	private static async planFromChat(plugin: SecondBrainPlugin, args: Record<string, unknown>, blocks: PlanBlock[], fresh: boolean, onApplied: () => void): Promise<AgentToolResult> {
		await this.syncNote(plugin);
		let before = this.current(plugin);
		const { ops } = args;
		const undoing = !fresh && applyOps(before?.constraints, ops, blocks).undo;
		if (undoing && !(await this.undo(plugin))) return { output: 'Rien à annuler : aucun changement fait aujourd\'hui.' };
		const base = this.current(plugin);
		const applied = applyOps(base?.constraints, ops, blocks, fresh);
		const list = Array.isArray(ops) ? ops : [];
		const more = !undoing || list.length > 1;
		// Rien d'utilisable : le planning ne bouge pas, l'IA corrige son appel
		if (applied.problems.length && applied.problems.length === list.length) {
			return { output: `Rien n'a été changé. ${applied.problems.join(' ; ')}.` };
		}
		let warnings: string[] = [];
		if (more) {
			({ warnings } = await this.run(plugin, {
				undoable: !undoing,
				constraints: applied.constraints, changed: applied.changed, restore: applied.restore, again: applied.again,
				finished: applied.finished, redone: applied.redone, claimed: applied.claimed, restart: applied.reset, forget: applied.reset, eventsAge: CHAT_EVENTS_AGE
			}));
		}
		onApplied();
		const record = this.current(plugin) as DayPlanRecord;
		if (applied.reset) before = undefined;

		const shown = maskPrivate(record.blocks);
		const left = maskLabels(record.left, blocks);
		const elsewhere = applied.wanted.flatMap(w => {
			const got = shown.find(b => baseId(b.id) === w.id);
			return got && Math.abs(got.start - w.start) > 10 ? [t('planner.notAtTime', { label: w.label, wanted: dayClock(w.start), got: dayClock(got.start) })] : [];
		});
		// À remettre, mais la note a déjà une ligne pour cette activité : le plugin n'y touche pas, il le dit
		const absent = planRefs(blocks, record.constraints)
			.filter(r => r.kind !== 'busy' && applied.restore.includes(r.id) && !record.blocks.some(b => baseId(b.id) === r.id) && !left.includes(r.label))
			.map(r => t('planner.notPlaced', { label: r.label }));
		// Un ajout écarté parce qu'il est déjà fait : le dire, pour pouvoir le redemander avec une heure
		const dropped = applied.constraints.add.filter(a => a.start === undefined && !record.blocks.some(b => b.id === `${ADD}${fold(a.label)}`)
			&& record.understood.includes(t('planner.gotAlready', { label: a.label })) && applied.again.some(id => sameThing(id.slice(ADD.length), a.label)));
		const diff = before ? planDiff(maskPrivate(before.blocks.filter(b => !b.gone)), shown, this.minutesOf(record.date), [...applied.constraints.done, ...applied.finished]) : [];
		// Demandé mais déjà prévu : dire à quelle heure, sinon la réponse semble vide
		const was = new Set(before?.blocks.filter(b => !b.gone).map(b => `${b.id}|${b.start}|${b.end}`));
		const inPlace = shown.filter(b => was.has(`${b.id}|${b.start}|${b.end}`) && b.kind !== 'filler' && (applied.restore.includes(b.id)
			|| applied.constraints.add.some(a => applied.again.includes(`${ADD}${fold(a.label)}`) && record.understood.includes(t('planner.gotCovered', { label: a.label, by: b.label })))));
		const summary = [
			...dropped.map(a => t('planner.gotAlready', { label: a.label })),
			...elsewhere,
			...absent,
			...inPlace.map(b => t('planner.inPlace', { label: b.label, time: blockTime(b) })),
			...diff,
			...(left.length ? [t('planner.left', { labels: left.join(', ') })] : []),
			...warnings
		];
		return {
			output: [
				...(applied.problems.length ? [`NON APPLIQUÉ, à corriger ou à demander : ${applied.problems.join(' ; ')}`] : []),
				'PLANNING ENREGISTRÉ :',
				...planLines(record.blocks, planRefs(blocks, record.constraints)),
				...summary
			].join('\n'),
			// Tout est passé : le résultat s'affiche tout de suite, sans second appel à l'IA
			...(applied.problems.length ? {} : { answer: summary.map(line => `- ${line}`).join('\n') || t('planner.updated') })
		};
	}

	/** Calcule le planning du jour et l'enregistre (dans la note aussi, selon le réglage). */
	public static run(plugin: SecondBrainPlugin, options: DayPlanRequest = {}): Promise<DayPlanOutcome> {
		return this.exclusive(() => this.keepingHistory(() => {
			if (options.undoable) this.remember(this.current(plugin));
			return this.compute(plugin, options);
		}));
	}

	private static async compute(plugin: SecondBrainPlugin, options: DayPlanRequest): Promise<DayPlanOutcome> {
		if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
		const date = this.currentDate();
		const now = () => this.minutesOf(date);
		const settings = plugin.settings;
		const previous = this.current(plugin, date);
		const warnings: string[] = [];
		const taskTitles = this.taskTitles(previous);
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
		const build = (original: string): string => {
			const time = now();
			let content = original;
			const logged = options.back?.logged ? parser.parse(content, '', '').find(e => e.raw === options.back?.logged) : undefined;
			if (logged) content = content.split('\n').filter((_line, i) => i !== logged.line).join('\n');
			const before = previous?.blocks ?? [];
			let note = readNote(content, parser, before, duration, previous?.own);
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
			const result = planDay({ blocks: template, busy: [...events, ...note.busy], now: time, constraints, removed: [...removed, ...already], done: [...done, ...already], previous: kept });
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

		await this.save(plugin, record as unknown as DayPlanRecord);
		return { record: record as unknown as DayPlanRecord, warnings };
	}

	/** Bloc transparent déplacé dans le calendrier ; faux s'il sort de la journée. Le reste ne bouge pas. */
	public static moveBlock(plugin: SecondBrainPlugin, id: string, start: number, end: number): Promise<boolean> {
		return this.exclusive(async () => {
			const record = this.current(plugin);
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
			if (!moved.raw) this.remember(record);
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
		this.remember({ ...record, logged });
		await this.drop(plugin, id, block.kind !== 'filler', true);
	}

	/** Retire un bloc transparent : il n'est pas replacé aujourd'hui. */
	public static remove(plugin: SecondBrainPlugin, id: string): Promise<void> {
		return this.exclusive(() => {
			this.remember(this.current(plugin));
			return this.drop(plugin, id, true);
		});
	}

	private static async drop(plugin: SecondBrainPlugin, id: string, forToday: boolean, done = false): Promise<void> {
		const record = this.current(plugin);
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
		plugin.pluginData.dayPlan = record;
		plugin.refreshDayPlanViews();
		await plugin.savePluginData();
	}

	private static async readWeek(plugin: SecondBrainPlugin, date: string): Promise<WeekDay | null> {
		const path = plugin.settings.dayPlanner.weekNotePath.trim();
		const file = path ? plugin.app.vault.getAbstractFileByPath(normalizePath(path.replace(/(\.md)?$/i, '.md'))) : null;
		if (!(file instanceof TFile)) return null;
		return parseWeekNote(await plugin.app.vault.cachedRead(file), CalendarDate.fromISO(date).getDay());
	}

	/** Fin de soirée notée dans la note du lendemain : le calendrier l'y range après minuit. */
	private static async readLate(plugin: SecondBrainPlugin, date: string): Promise<BusyItem[]> {
		const { content } = await new VaultContextService(plugin.app, plugin.settings).getDailyNote(CalendarDate.addDays(date, 1));
		return content ? lateBusy(content, new DailyEntryParser(plugin.settings), plugin.settings.dailyEntriesDefaultDuration) : [];
	}

	private static lastEvents: { date: string; items: BusyItem[]; at: number } | null = null;

	private static async readEvents(plugin: SecondBrainPlugin, date: string, warnings: string[], maxAge = 0): Promise<BusyItem[]> {
		if (!plugin.settings.googleRefreshToken || !plugin.isFeatureEnabled('calendar')) return [];
		const last = this.lastEvents;
		if (last?.date === date && Date.now() - last.at < maxAge) return last.items;
		try {
			const start = CalendarDate.fromISO(date);
			start.setHours(0, 0, 0, 0);
			const end = CalendarDate.fromISO(CalendarDate.addDays(date, 1));
			end.setHours(DAY_START / 60, 0, 0, 0);
			const events = await GoogleCalendarService.getEvents(plugin.settings, { timeMin: start.toISOString(), timeMax: end.toISOString() });
			const items = eventsBusy(events, date, ev => GoogleCalendarService.isOwnEvent(ev, plugin.settings));
			this.lastEvents = { date, items, at: Date.now() };
			return items;
		} catch (err) {
			console.warn('[Second Brain Manager] Agenda illisible pour le planning du jour :', err);
			warnings.push(t('planner.calendarFailed'));
			return [];
		}
	}
}

/** Ce qui a bougé entre deux plannings, sans le remplissage ni ce qui est passé. */
export function planDiff(before: PlacedBlock[], after: PlacedBlock[], now: number, done: string[] = []): string[] {
	const real = (list: PlacedBlock[]) => list.filter(b => b.kind !== 'filler' && b.end >= now);
	const [old, next] = [real(before), real(after)];
	const lines = [
		...next.flatMap(b => {
			const was = old.find(o => o.id === b.id);
			if (!was) return [t('planner.diffAdded', { label: b.label, time: blockTime(b) })];
			return was.start !== b.start || was.end !== b.end ? [t('planner.diffMoved', { label: b.label, from: blockTime(was), to: blockTime(b) })] : [];
		}),
		...old.filter(o => !after.some(b => b.id === o.id)).map(o => t(done.includes(baseId(o.id)) ? 'planner.gotDone' : 'planner.diffRemoved', { label: o.label }))
	];
	return lines.length > 8 ? [...lines.slice(0, 7), t('planner.diffMore', { count: lines.length - 7 })] : lines;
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
		...covered.map(x => t('planner.gotCovered', { label: x.label, by: x.by })),
		...already.map(label => t('planner.gotAlready', { label })),
		...c.add.filter(a => !covered.some(x => x.label === a.label) && !already.includes(a.label)).map(a => t('planner.gotAdd', { label: a.label, minutes: a.duration })),
		...c.unclear.map(text => t('planner.gotUnclear', { text }))
	];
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
