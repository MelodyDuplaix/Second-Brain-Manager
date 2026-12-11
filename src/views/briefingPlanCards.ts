import { t, dateLocale } from '../i18n';
import { plainLinks, splitTitleTags } from '../utils/text';
import { App, Menu, Notice, TFile, normalizePath, setIcon } from 'obsidian';
import { ObsidianTask } from '../models/task';
import { ActionProposal } from '../models/actions';
import { TaskMutator } from '../mutators/taskMutator';
import { TaskCardWidget } from './taskCardWidget';
import { ActionExecutor } from '../services/actionExecutor';
import { AdvanceItem, DayPlan, deferOptions, groupUpcoming, humanTiming, rescheduleLine } from '../services/briefingPlan';
import { DaySlots, TimeSlot, slotText } from '../services/briefingSlots';
import { InboxItem, inboxActionText } from '../services/briefingInbox';
import { FolderPickerModal } from '../modals/folderPickerModal';
import { runChain } from '../services/prompts/chainRunner';
import { changeTaskLine, LineChange } from '../services/briefingDecisions';
import { taskTiming } from '../services/briefingContext';
import { MorningBriefingService, PreviousFocus } from '../services/morningBriefingService';
import { BriefingPreferences, parseClock } from '../models/briefingPreferences';
import { goalKey, noteKey, taskKey } from '../models/briefingMemory';
import { CalendarDate } from '../services/taskCalendarService';
import SecondBrainPlugin from '../main';

import { asyncHandler } from '../utils/asyncHandler';
/* ==========================================================================
   Cartes du briefing : priorité de la veille, agenda, plan du jour,
   décisions à prendre (une question, des réponses évidentes) et prochains jours.
   ========================================================================== */

export interface PlanCardsContext {
	app: App;
	plugin: SecondBrainPlugin;
	today: string;
	prefs: BriefingPreferences;
	/** Ouvre le chat avec une demande (ex. découper une tâche) */
	openChat: (prompt: string) => void;
	/** Créneaux libres du jour et créneau proposé pour chaque tâche (agenda connecté) */
	slots?: DaySlots | null;
}

/** Créneau proposé pour une tâche, à ajouter à son étiquette (« · 10:00–11:30 »). */
const slotSuffix = (task: ObsidianTask, ctx: PlanCardsContext): string => {
	const slot = ctx.slots?.byTask.get(`${task.filePath}:${task.lineNumber}`);
	return slot ? ` · ${slotText(slot)}` : '';
};

/** Nombre de décisions visibles à la fois ; les suivantes apparaissent quand on en tranche une. */
const VISIBLE_DECISIONS = 3;

const dayLabel = (date: string, today: string): string => {
	const diff = CalendarDate.diffDays(date, today);
	if (diff === 1) return t('date.yesterday');
	const name = CalendarDate.fromISO(date).toLocaleDateString(dateLocale(), { weekday: 'long' });
	return name.charAt(0).toUpperCase() + name.slice(1);
};

/** Titre d'une tâche : le texte, puis ses tags en petites étiquettes discrètes. */
const fillTitle = (el: HTMLElement, raw: string): void => {
	const { text, tags } = splitTitleTags(plainLinks(raw));
	el.createSpan({ text: text || plainLinks(raw) });
	for (const tag of tags) el.createSpan({ cls: 'sbm-tag-chip', text: tag });
};

/** Titre sans tags, pour une phrase (créneau, info-bulle). */
const bareTitle = (raw: string): string => splitTitleTags(plainLinks(raw)).text || plainLinks(raw);

const section = (parent: HTMLElement, icon: string, title: string, extraCls = ''): { el: HTMLElement; header: HTMLElement; body: HTMLElement } => {
	const el = parent.createDiv({ cls: `sbm-plan-section ${extraCls}`.trim() });
	const header = el.createDiv({ cls: 'sbm-plan-section-header' });
	const iconEl = header.createSpan({ cls: 'sbm-plan-section-icon' });
	setIcon(iconEl, icon);
	header.createSpan({ cls: 'sbm-plan-section-title', text: title });
	const body = el.createDiv({ cls: 'sbm-plan-section-body' });
	return { el, header, body };
};

/* ----- Priorité du briefing précédent ----- */

export function renderPreviousFocus(parent: HTMLElement, previous: PreviousFocus | undefined, plan: DayPlan, ctx: PlanCardsContext): void {
	if (!previous || previous.cancelled) return;
	const card = parent.createDiv({ cls: 'sbm-plan-continuity' });
	const when = dayLabel(previous.date, ctx.today);
	if (previous.done) {
		card.addClass('is-done');
		card.createSpan({ cls: 'sbm-plan-continuity-text', text: t('plan.prevDone', { when, title: previous.title }) });
		return;
	}
	const carried = plan.focusCarried;
	const text = carried
		? t('plan.carried', { title: previous.title, when: when.toLowerCase(), streak: plan.focusCarry >= 2 ? t('plan.daysInRow', { count: plan.focusCarry }) : '' })
		: t('plan.prevNotDone', { when, title: previous.title });
	card.createSpan({ cls: 'sbm-plan-continuity-text', text });
	const actions = card.createDiv({ cls: 'sbm-plan-continuity-actions' });
	const task = previous.task;
	if (task) {
		const doneBtn = actions.createEl('button', { cls: 'sbm-decision-btn', text: t('eve.itsDone') });
		doneBtn.addEventListener('click', asyncHandler(async () => {
			await TaskCardWidget.setTaskCompleted(ctx.plugin, task, true);
			card.empty();
			card.addClass('is-done');
			card.createSpan({ cls: 'sbm-plan-continuity-text', text: t('eve.focusChecked', { title: previous.title }) });
		}));
	}
	if (carried && plan.focusCarry >= 2) {
		const splitBtn = actions.createEl('button', { cls: 'sbm-decision-btn mod-cta', text: t('plan.split') });
		splitBtn.addEventListener('click', () => ctx.openChat(
			t('plan.splitPrompt', { title: previous.title, count: plan.focusCarry + 1 })
		));
	}
}

/* ----- Tâche du plan : une ligne, le reste dans un menu ----- */

/**
 * Une tâche du briefing en une ligne : case à cocher, titre (ouvre la note) et « … »
 * (reporter, mettre en pause, découper avec l'IA, ouvrir). L'édition complète reste au tableau de bord.
 */
export function renderPlanTask(parent: HTMLElement, task: ObsidianTask, ctx: PlanCardsContext): HTMLElement {
	const { app, plugin, today, prefs } = ctx;
	const row = parent.createDiv({ cls: 'sbm-plan-row' });
	const checkbox = row.createEl('input', { type: 'checkbox', cls: 'sbm-plan-row-check' });
	checkbox.setAttribute('aria-label', t('plan.rowDone', { title: bareTitle(task.title) }));
	checkbox.addEventListener('change', asyncHandler(async () => {
		await TaskCardWidget.setTaskCompleted(plugin, task, checkbox.checked);
		row.toggleClass('is-done', checkbox.checked);
	}));

	const title = row.createSpan({ cls: 'sbm-plan-row-title' });
	fillTitle(title, task.title);
	title.title = t('card.openAt', { path: task.filePath, line: task.lineNumber });
	title.addEventListener('click', () => void TaskCardWidget.openTaskLocation(app, task));

	const status = row.createSpan({ cls: 'sbm-plan-row-status' });
	const more = row.createEl('button', { cls: 'sbm-plan-row-more clickable-icon' });
	setIcon(more, 'more-horizontal');
	more.setAttribute('aria-label', t('plan.rowMore'));
	more.addEventListener('click', (evt) => {
		const menu = new Menu();
		for (const opt of deferOptions(today, prefs)) {
			menu.addItem(item => item.setTitle(t('plan.deferTo', { when: opt.label.toLowerCase() })).setIcon('calendar').onClick(async () => {
				const change = await changeTaskLine(app, task, line => rescheduleLine(line, task, today, opt.date, plugin.settings));
				if (!change) {
					new Notice(t('plan.taskMissing', { path: task.filePath }));
					return;
				}
				row.addClass('is-moved');
				status.setText(t('plan.deferred', { when: opt.label.toLowerCase() }));
			}));
		}
		menu.addSeparator();
		menu.addItem(item => item.setTitle(t('preview.pause')).setIcon('pause').onClick(async () => {
			await TaskCardWidget.mutateTaskLine(plugin, task, line => TaskMutator.setPaused(line, true, plugin.settings));
			row.addClass('is-moved');
			status.setText(t('plan.rowPaused'));
		}));
		menu.addItem(item => item.setTitle(t('plan.split')).setIcon('list-tree').onClick(() => {
			ctx.openChat(t('plan.splitTaskPrompt', { title: task.title }));
		}));
		menu.addItem(item => item.setTitle(t('card.goTo')).setIcon('external-link').onClick(() => {
			void TaskCardWidget.openTaskLocation(app, task);
		}));
		menu.showAtMouseEvent(evt);
	});
	if (task.completed) {
		checkbox.checked = true;
		row.addClass('is-done');
	}
	return row;
}

/* ----- Agenda ----- */

export function renderAgenda(parent: HTMLElement, items: Array<{ time: string; title: string }>, ctx?: PlanCardsContext, planTasks: ObsidianTask[] = []): void {
	if (!items.length) return;
	const { body } = section(parent, 'calendar-clock', t('plan.agenda'));
	const list = body.createDiv({ cls: 'sbm-plan-agenda' });
	// Rendez-vous et créneaux libres dans l'ordre de la journée (rendez-vous sur la journée entière d'abord)
	const taskBySlot = new Map<TimeSlot, ObsidianTask>();
	for (const tk of planTasks) {
		const slot = ctx?.slots?.byTask.get(`${tk.filePath}:${tk.lineNumber}`);
		if (slot) taskBySlot.set(slot, tk);
	}
	const rows = [
		...items.map(item => ({ at: parseClock(item.time) ?? -1, time: item.time, title: item.title, free: false })),
		...(ctx?.slots?.free ?? []).map(slot => {
			const tk = taskBySlot.get(slot);
			return { at: slot.start, time: slotText(slot), title: tk ? t('plan.freeSlotFor', { title: bareTitle(tk.title) }) : t('plan.freeSlot'), free: true };
		})
	].sort((a, b) => a.at - b.at);
	for (const item of rows) {
		const row = list.createDiv({ cls: `sbm-plan-agenda-row ${item.free ? 'is-free' : ''}`.trim() });
		row.createSpan({ cls: 'sbm-plan-agenda-time', text: item.time });
		row.createSpan({ cls: 'sbm-plan-agenda-title', text: item.title });
	}
}

/* ----- Plan du jour ----- */

/**
 * Plan du jour. Renvoie l'emplacement du « premier pas » sous la tâche principale (écrit par l'IA),
 * vide tant qu'elle n'a pas répondu.
 */
export function renderPlan(parent: HTMLElement, plan: DayPlan, ctx: PlanCardsContext): HTMLElement | undefined {
	const tasks = [plan.focus, ...plan.next].filter((tk): tk is ObsidianTask => Boolean(tk));
	const { header, body } = section(parent, 'list-checks', t('plan.today'));
	if (!tasks.length && !plan.starter) {
		body.createDiv({ cls: 'sbm-plan-empty', text: t('plan.free') });
		return undefined;
	}

	// Inscrire le plan à aujourd'hui (tâches sans date ou en retard)
	const toPlan = tasks.filter(tk => !tk.dueDate || tk.dueDate < ctx.today).filter(tk => tk.scheduledDate !== ctx.today);
	if (toPlan.length) {
		const planBtn = header.createEl('button', { cls: 'sbm-plan-header-btn', text: t('plan.schedule') });
		planBtn.title = t('plan.scheduleTooltip', { titles: toPlan.map(tk => tk.title).join(', ') });
		planBtn.addEventListener('click', asyncHandler(async () => {
			const count = await MorningBriefingService.planTasksForToday(ctx.app, ctx.plugin, toPlan, ctx.today);
			new Notice(t('plan.scheduled', { count }));
			planBtn.setText(t('plan.scheduledBtn'));
			planBtn.disabled = true;
		}));
	}

	const taskRow = (host: HTMLElement, tk: ObsidianTask, isFocus: boolean) => {
		const row = host.createDiv({ cls: `sbm-plan-task ${isFocus ? 'is-focus' : ''}`.trim() });
		const label = row.createDiv({ cls: 'sbm-plan-task-label' });
		const when = humanTiming(tk, ctx.today);
		label.setText((isFocus ? t('plan.mainTask', { when }) : when.charAt(0).toLocaleUpperCase() + when.slice(1)) + slotSuffix(tk, ctx));
		if (taskTiming(tk, ctx.today).kind === 'overdue') label.addClass('is-overdue');
		renderPlanTask(row, tk, ctx);
	};

	// La tâche principale et de quoi démarrer ; le reste du jour (souvent déjà dans la note du jour) est replié
	let firstStep: HTMLElement | undefined;
	if (plan.focus) {
		taskRow(body, plan.focus, true);
		// Premier pas : un geste de deux minutes pour lancer la tâche principale, proposé par l'IA
		firstStep = body.createDiv({ cls: 'sbm-plan-first-step is-loading' });
		setIcon(firstStep.createSpan({ cls: 'sbm-plan-first-step-icon' }), 'footprints');
		firstStep.createSpan({ cls: 'sbm-plan-first-step-label', text: t('plan.firstStep') });
		firstStep.createDiv({ cls: 'sbm-plan-first-step-text', text: '…' });
	}
	if (plan.starter) {
		const row = body.createDiv({ cls: 'sbm-plan-task is-starter' });
		row.createDiv({ cls: 'sbm-plan-task-label', text: t('plan.starter') });
		renderPlanTask(row, plan.starter, ctx);
	}
	const rest = plan.focus ? plan.next : tasks;
	if (rest.length) {
		const more = body.createEl('details', { cls: 'sbm-plan-more' });
		more.createEl('summary', { text: t('plan.alsoToday', { count: rest.length }) });
		rest.forEach(tk => taskRow(more, tk, false));
	}
	return firstStep;
}

/* ----- Pour avancer ----- */

/** D'où vient la proposition : la note, depuis quand rien n'y avance, l'objectif servi. */
export function advanceLabel(item: AdvanceItem): string {
	const where = item.idleDays === undefined
		? t('plan.advanceNever', { source: item.source })
		: t('plan.advanceIdle', { source: item.source, count: item.idleDays });
	return item.goal ? `${where} · ${t('plan.advanceGoal', { goal: item.goal })}` : where;
}

export function renderAdvance(parent: HTMLElement, items: AdvanceItem[], ctx: PlanCardsContext): void {
	if (!items.length) return;
	const { header, body } = section(parent, 'trending-up', t('plan.advance'), 'sbm-plan-advance');
	header.createSpan({ cls: 'sbm-plan-section-hint', text: t('plan.advanceHint') });
	for (const item of items) {
		const row = body.createDiv({ cls: 'sbm-plan-task is-advance' });
		const labelRow = row.createDiv({ cls: 'sbm-plan-task-label' });
		labelRow.createSpan({ text: advanceLabel(item) + slotSuffix(item.task, ctx) });
		const later = labelRow.createEl('button', { cls: 'sbm-decision-undo', text: t('plan.later') });
		later.title = t('plan.laterTooltip');
		later.addEventListener('click', asyncHandler(async () => {
			await MorningBriefingService.dismissForDays(ctx.plugin, taskKey(item.task), 7, ctx.today);
			row.remove();
			new Notice(t('plan.setAside'));
		}));
		renderPlanTask(row, item.task, ctx);
	}
}

/* ----- Objectif sans tâche ----- */

/** Un objectif qu'aucune tâche ne sert : le chat aide à en définir la prochaine étape, ou « Plus tard ». */
export function renderStalledGoals(parent: HTMLElement, goals: string[], ctx: PlanCardsContext): void {
	if (!goals.length) return;
	const { body } = section(parent, 'target', t('plan.goal'), 'sbm-plan-goals');
	for (const goal of goals) {
		const card = body.createDiv({ cls: 'sbm-decision-card' });
		const main = card.createDiv({ cls: 'sbm-decision-main' });
		main.createSpan({ cls: 'sbm-decision-title is-static', text: goal });
		main.createDiv({ cls: 'sbm-decision-reason', text: t('plan.goalNoTask') });
		const actions = card.createDiv({ cls: 'sbm-decision-actions' });
		const stepBtn = actions.createEl('button', { cls: 'sbm-decision-btn mod-cta', text: t('plan.goalStep') });
		stepBtn.title = t('plan.goalStepTooltip');
		stepBtn.addEventListener('click', () => ctx.openChat(t('plan.goalStepPrompt', { goal })));
		const laterBtn = actions.createEl('button', { cls: 'sbm-decision-btn', text: t('plan.later') });
		laterBtn.title = t('plan.laterTooltip');
		laterBtn.addEventListener('click', asyncHandler(async () => {
			await MorningBriefingService.dismissForDays(ctx.plugin, goalKey(goal), 7, ctx.today);
			card.remove();
			new Notice(t('plan.setAside'));
		}));
	}
}

/* ----- À traiter (boîte de réception) ----- */

/**
 * Les plus anciennes notes de la boîte, une carte chacune : ce qu'il y a à en faire,
 * puis « Traitée, la ranger… » (choix du dossier), « Plus tard » ; « … » pour la laisser ici ou la supprimer.
 */
export function renderInbox(parent: HTMLElement, items: InboxItem[], total: number, ctx: PlanCardsContext): void {
	if (!items.length) return;
	const { app, plugin, today } = ctx;
	const { header, body } = section(parent, 'inbox', t('plan.inbox'), 'sbm-plan-inbox');
	header.createSpan({ cls: 'sbm-plan-section-hint', text: t('plan.inboxHint', { count: total }) });

	for (const item of items) {
		const card = body.createDiv({ cls: 'sbm-decision-card' });
		const main = card.createDiv({ cls: 'sbm-decision-main' });
		const title = main.createSpan({ cls: 'sbm-decision-title', text: item.name });
		title.title = t('plan.openNote', { path: item.path });
		title.addEventListener('click', () => void app.workspace.openLinkText(item.path, '', false));
		main.createSpan({ cls: 'sbm-decision-when', text: item.ageDays ? t('plan.inboxAge', { count: item.ageDays }) : t('plan.inboxNew') });
		main.createDiv({ cls: 'sbm-decision-reason', text: inboxActionText(item.action) });
		const actions = card.createDiv({ cls: 'sbm-decision-actions' });

		const done = (text: string) => {
			card.addClass('is-resolved');
			actions.empty();
			actions.createSpan({ cls: 'sbm-decision-result', text });
		};
		const fileOf = (): TFile | null => {
			const file = app.vault.getAbstractFileByPath(item.path);
			if (file instanceof TFile) return file;
			new Notice(t('plan.inboxMissing', { path: item.path }));
			return null;
		};

		// Ranger : choix du dossier, puis déplacement
		const fileNote = () => {
			const file = fileOf();
			if (!file) return;
			new FolderPickerModal(app, plugin, t('plan.inboxWhere', { name: item.name }), file.parent?.path ?? '', asyncHandler(async (folder) => {
				const folderPath = folder.isRoot() ? '' : folder.path;
				const target = normalizePath(folderPath ? `${folderPath}/${file.name}` : file.name);
				if (app.vault.getAbstractFileByPath(target)) {
					new Notice(t('plan.inboxExists', { folder: folderPath || '/' }));
					return;
				}
				await app.fileManager.renameFile(file, target);
				done(t('plan.inboxFiled', { folder: folderPath || '/' }));
			})).open();
		};

		// Le post ou la page d'origine, pour en copier les textes à la main
		if (item.source) {
			const source = item.source;
			const openKey = item.kind === 'social' ? 'plan.inboxOpenPost' : item.kind === 'video' ? 'plan.inboxOpenVideo' : 'plan.inboxOpenSource';
			const openBtn = actions.createEl('button', { cls: 'sbm-decision-btn', text: t(openKey) });
			openBtn.title = source;
			openBtn.addEventListener('click', () => window.open(source));
		}

		// Traiter : un des enchaînements de l'utilisateur ; sans enchaînement, simplement ranger
		const chains = plugin.getChains().filter(c => c.enabled && c.steps.length);
		if (chains.length) {
			const processBtn = actions.createEl('button', { cls: 'sbm-decision-btn mod-cta', text: t('plan.inboxProcess') });
			processBtn.title = t('plan.inboxProcessTooltip');
			processBtn.addEventListener('click', (evt) => {
				const menu = new Menu();
				for (const chain of chains) {
					menu.addItem(mi => mi.setTitle(chain.name).setIcon(chain.icon || 'list-ordered').onClick(async () => {
						const file = fileOf();
						if (file && await runChain(plugin, chain, file)) done(t('plan.inboxProcessed'));
					}));
				}
				menu.showAtMouseEvent(evt);
			});
		} else {
			const fileBtn = actions.createEl('button', { cls: 'sbm-decision-btn mod-cta', text: t('plan.inboxDone') });
			fileBtn.title = t('plan.inboxDoneTooltip');
			fileBtn.addEventListener('click', fileNote);
		}

		const laterBtn = actions.createEl('button', { cls: 'sbm-decision-btn', text: t('plan.later') });
		laterBtn.title = t('plan.laterTooltip');
		laterBtn.addEventListener('click', asyncHandler(async () => {
			await MorningBriefingService.dismissForDays(plugin, noteKey(item.path), 7, today);
			done(t('plan.setAside'));
		}));

		const more = actions.createEl('button', { cls: 'sbm-plan-row-more clickable-icon' });
		setIcon(more, 'more-horizontal');
		more.setAttribute('aria-label', t('plan.rowMore'));
		more.addEventListener('click', (evt) => {
			const menu = new Menu();
			if (chains.length) menu.addItem(mi => mi.setTitle(t('plan.inboxFile')).setIcon('folder-input').onClick(fileNote));
			menu.addItem(mi => mi.setTitle(t('plan.inboxKeepHere')).setIcon('check').onClick(async () => {
				// Traitée mais gardée dans la boîte : le briefing ne la repropose plus
				await MorningBriefingService.dismissForDays(plugin, noteKey(item.path), 3650, today);
				done(t('plan.inboxKept'));
			}));
			menu.addItem(mi => mi.setTitle(t('plan.inboxDelete')).setIcon('trash-2').onClick(async () => {
				const file = fileOf();
				if (!file) return;
				await app.fileManager.trashFile(file);
				done(t('plan.inboxDeleted'));
			}));
			menu.showAtMouseEvent(evt);
		});
	}
}

/* ----- Décisions ----- */

interface DecisionHandle {
	el: HTMLElement;
	resolved: boolean;
}

export class DecisionList {
	private handles: DecisionHandle[] = [];
	private showAll = false;
	private readonly el: HTMLElement;
	private readonly body: HTMLElement;
	private readonly moreBtn: HTMLButtonElement;
	private readonly countEl: HTMLElement;

	constructor(parent: HTMLElement, private readonly ctx: PlanCardsContext) {
		const s = section(parent, 'split', t('plan.decide'), 'sbm-decisions');
		this.el = s.el;
		this.countEl = s.header.createSpan({ cls: 'sbm-plan-section-count' });
		s.header.createSpan({ cls: 'sbm-plan-section-hint', text: t('plan.decideHint') });
		this.body = s.body;
		this.moreBtn = this.el.createEl('button', { cls: 'sbm-decisions-more' });
		this.moreBtn.addEventListener('click', () => {
			this.showAll = !this.showAll;
			this.refresh();
		});
		this.refresh();
	}

	addTasks(tasks: ObsidianTask[]): void {
		tasks.forEach(tk => this.addTask(tk));
		this.refresh();
	}

	addNotes(proposals: ActionProposal[]): void {
		proposals.filter(p => p.type === 'move_note').forEach(p => this.addNote(p));
		this.refresh();
	}

	private refresh(): void {
		const pending = this.handles.filter(h => !h.resolved);
		let shown = 0;
		for (const h of this.handles) {
			const visible = h.resolved || this.showAll || shown < VISIBLE_DECISIONS;
			if (!h.resolved && visible) shown++;
			h.el.toggleClass('sbm-hidden', !visible);
		}
		const hidden = pending.length - shown;
		this.moreBtn.toggleClass('sbm-hidden', hidden <= 0 && !this.showAll);
		this.moreBtn.setText(this.showAll ? t('plan.showLess') : t('plan.showMore', { count: hidden }));
		this.countEl.setText(pending.length ? String(pending.length) : '');
		this.el.toggleClass('sbm-hidden', this.handles.length === 0);
	}

	private card(): { handle: DecisionHandle; main: HTMLElement; actions: HTMLElement } {
		const el = this.body.createDiv({ cls: 'sbm-decision-card' });
		const handle: DecisionHandle = { el, resolved: false };
		this.handles.push(handle);
		const main = el.createDiv({ cls: 'sbm-decision-main' });
		const actions = el.createDiv({ cls: 'sbm-decision-actions' });
		return { handle, main, actions };
	}

	/** Carte tranchée : le résultat et, si possible, « Annuler ». */
	private resolve(handle: DecisionHandle, actions: HTMLElement, text: string, undo?: () => Promise<boolean>, restore?: () => void): void {
		handle.resolved = true;
		handle.el.addClass('is-resolved');
		actions.empty();
		actions.createSpan({ cls: 'sbm-decision-result', text });
		if (undo && restore) {
			const undoBtn = actions.createEl('button', { cls: 'sbm-decision-undo', text: t('common.cancel') });
			undoBtn.addEventListener('click', asyncHandler(async () => {
				if (await undo()) {
					handle.resolved = false;
					handle.el.removeClass('is-resolved');
					restore();
					this.refresh();
				} else {
					new Notice(t('plan.undoFailed'));
				}
			}));
		}
		this.refresh();
	}

	private addTask(task: ObsidianTask): void {
		const { handle, main, actions } = this.card();
		const { today, app, plugin, prefs } = this.ctx;
		const title = main.createSpan({ cls: 'sbm-decision-title' });
		fillTitle(title, task.title);
		title.title = t('card.open', { path: task.filePath });
		title.addEventListener('click', () => void TaskCardWidget.openTaskLocation(app, task));
		const when = main.createSpan({ cls: 'sbm-decision-when', text: humanTiming(task, today) });
		const isOverdue = taskTiming(task, today).kind === 'overdue';
		if (isOverdue) when.addClass('is-overdue');

		const apply = async (mutate: (line: string) => string): Promise<LineChange | null> => {
			const change = await changeTaskLine(app, task, mutate);
			if (!change) new Notice(t('plan.taskMissing', { path: task.filePath }));
			return change;
		};

		const buildButtons = () => {
			actions.empty();
			const keepBtn = actions.createEl('button', { cls: 'sbm-decision-btn mod-cta', text: isOverdue ? t('plan.todayBtn') : t('plan.keep') });
			keepBtn.title = isOverdue ? t('plan.doToday') : t('plan.keepToday');
			keepBtn.addEventListener('click', asyncHandler(async () => {
				if (!isOverdue) {
					this.resolve(handle, actions, t('plan.keptToday'));
					return;
				}
				const change = await apply(line => rescheduleLine(line, task, today, today, plugin.settings));
				if (change) this.resolve(handle, actions, t('plan.forToday'), change.undo, buildButtons);
			}));

			const deferBtn = actions.createEl('button', { cls: 'sbm-decision-btn', text: t('plan.defer') });
			deferBtn.addEventListener('click', (evt) => {
				const menu = new Menu();
				for (const opt of deferOptions(today, prefs)) {
					menu.addItem(item => item.setTitle(opt.label).onClick(async () => {
						const change = await apply(line => rescheduleLine(line, task, today, opt.date, plugin.settings));
						if (change) this.resolve(handle, actions, t('plan.deferred', { when: opt.label.toLowerCase() }), change.undo, buildButtons);
					}));
				}
				menu.showAtMouseEvent(evt);
			});

			const dropBtn = actions.createEl('button', { cls: 'sbm-decision-btn is-quiet', text: t('plan.drop') });
			dropBtn.title = t('plan.dropTooltip');
			dropBtn.addEventListener('click', asyncHandler(async () => {
				const change = await apply(line => TaskMutator.setStatus(line, 'cancelled', plugin.settings));
				if (change) this.resolve(handle, actions, t('plan.dropped'), change.undo, buildButtons);
			}));
		};
		buildButtons();
	}

	private addNote(proposal: ActionProposal & { destinationFolder?: string }): void {
		const { handle, main, actions } = this.card();
		const { app, plugin, today } = this.ctx;
		const name = proposal.targetPath.split('/').pop()?.replace(/\.md$/, '') || proposal.targetPath;
		const title = main.createSpan({ cls: 'sbm-decision-title', text: name });
		title.title = t('plan.openNote', { path: proposal.targetPath });
		title.addEventListener('click', () => void app.workspace.openLinkText(proposal.targetPath, '', false));
		main.createSpan({ cls: 'sbm-decision-when', text: `→ ${proposal.destinationFolder || t('plan.proposedFolder')}` });
		if (proposal.description) main.createDiv({ cls: 'sbm-decision-reason', text: proposal.description });

		const fileBtn = actions.createEl('button', { cls: 'sbm-decision-btn mod-cta', text: t('plan.file') });
		fileBtn.addEventListener('click', asyncHandler(async () => {
			const [result] = await new ActionExecutor(app, plugin.settings).executeProposals([{ ...proposal, selected: true }]);
			if (result?.success) this.resolve(handle, actions, t('plan.filed', { folder: proposal.destinationFolder ?? '' }));
			else new Notice(result?.message || t('plan.fileFailed'));
		}));
		const laterBtn = actions.createEl('button', { cls: 'sbm-decision-btn', text: t('plan.later') });
		laterBtn.title = t('plan.laterTooltip');
		laterBtn.addEventListener('click', asyncHandler(async () => {
			await MorningBriefingService.dismissForDays(plugin, noteKey(proposal.targetPath), 7, today);
			this.resolve(handle, actions, t('plan.setAside'));
		}));
	}
}

/* ----- Prochains jours ----- */

/** Tâches visibles par jour dans « Bientôt » ; les suivantes sont repliées. */
const VISIBLE_PER_DAY = 3;

/**
 * « Bientôt » jour par jour. Un jour chargé le dit, et chacune de ses tâches peut être avancée
 * à aujourd'hui (date prévue mise à aujourd'hui, l'échéance ne bouge pas).
 */
export function renderUpcoming(parent: HTMLElement, tasks: ObsidianTask[], ctx: PlanCardsContext, capacity = 3): void {
	if (!tasks.length) return;
	const { app, plugin, today } = ctx;
	const { body } = section(parent, 'calendar-range', t('plan.soon'));
	for (const day of groupUpcoming(tasks, today, capacity)) {
		const dayEl = body.createDiv({ cls: `sbm-plan-upcoming-day ${day.busy ? 'is-busy' : ''}`.trim() });
		const head = dayEl.createDiv({ cls: 'sbm-plan-upcoming-head' });
		head.createSpan({ cls: 'sbm-plan-upcoming-when', text: day.label.charAt(0).toLocaleUpperCase() + day.label.slice(1) });
		head.createSpan({ cls: 'sbm-plan-upcoming-count', text: t('plan.soonCount', { count: day.tasks.length }) });
		if (day.busy) {
			head.createSpan({ cls: 'sbm-plan-upcoming-busy', text: t('plan.soonBusy') });
			dayEl.createDiv({ cls: 'sbm-plan-upcoming-hint', text: t('plan.soonBusyHint') });
		}

		const row = (host: HTMLElement, tk: ObsidianTask) => {
			const r = host.createDiv({ cls: 'sbm-plan-upcoming-row' });
			const title = r.createSpan({ cls: 'sbm-plan-upcoming-title' });
			fillTitle(title, tk.title);
			title.title = t('plan.openTask', { path: tk.filePath });
			title.addEventListener('click', () => void TaskCardWidget.openTaskLocation(app, tk));
			if (!day.busy) return;
			const bring = r.createEl('button', { cls: 'sbm-decision-undo', text: t('plan.bringToday') });
			bring.title = t('plan.bringTodayTooltip');
			bring.addEventListener('click', asyncHandler(async () => {
				const change = await changeTaskLine(app, tk, line => TaskMutator.setScheduledDate(line, today, plugin.settings));
				if (!change) {
					new Notice(t('plan.taskMissing', { path: tk.filePath }));
					return;
				}
				r.addClass('is-moved');
				bring.remove();
				r.createSpan({ cls: 'sbm-plan-row-status', text: t('plan.forToday') });
			}));
		};

		day.tasks.slice(0, VISIBLE_PER_DAY).forEach(tk => row(dayEl, tk));
		const rest = day.tasks.slice(VISIBLE_PER_DAY);
		if (rest.length) {
			const more = dayEl.createEl('details', { cls: 'sbm-plan-more' });
			more.createEl('summary', { text: t('plan.showMore', { count: rest.length }) });
			rest.forEach(tk => row(more, tk));
		}
	}
}
