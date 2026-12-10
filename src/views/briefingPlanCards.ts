import { App, Menu, Notice, setIcon } from 'obsidian';
import { ObsidianTask } from '../models/task';
import { ActionProposal } from '../models/actions';
import { TaskMutator } from '../mutators/taskMutator';
import { TaskCardWidget } from './taskCardWidget';
import { ActionExecutor } from '../services/actionExecutor';
import { DayPlan, deferOptions, humanTiming, rescheduleLine } from '../services/briefingPlan';
import { changeTaskLine, LineChange } from '../services/briefingDecisions';
import { taskTiming } from '../services/briefingContext';
import { MorningBriefingService, PreviousFocus } from '../services/morningBriefingService';
import { BriefingPreferences } from '../models/briefingPreferences';
import { noteKey } from '../models/briefingMemory';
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
}

/** Nombre de décisions visibles à la fois ; les suivantes apparaissent quand on en tranche une. */
const VISIBLE_DECISIONS = 3;

const dayLabel = (date: string, today: string): string => {
	const diff = CalendarDate.diffDays(date, today);
	if (diff === 1) return 'Hier';
	const name = CalendarDate.fromISO(date).toLocaleDateString('fr-FR', { weekday: 'long' });
	return name.charAt(0).toUpperCase() + name.slice(1);
};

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
		card.createSpan({ cls: 'sbm-plan-continuity-text', text: `✓ ${when}, ta priorité « ${previous.title} » a été faite.` });
		return;
	}
	const carried = plan.focusCarried;
	const text = carried
		? `« ${previous.title} » était déjà ta priorité ${when === 'Hier' ? 'hier' : when.toLowerCase()}${plan.focusCarry >= 2 ? ` (${plan.focusCarry} jours d'affilée)` : ''} : elle reste en tête aujourd'hui.`
		: `${when}, ta priorité était « ${previous.title} » : pas encore faite.`;
	card.createSpan({ cls: 'sbm-plan-continuity-text', text });
	const actions = card.createDiv({ cls: 'sbm-plan-continuity-actions' });
	const task = previous.task;
	if (task) {
		const doneBtn = actions.createEl('button', { cls: 'sbm-decision-btn', text: '✓ C’est fait' });
		doneBtn.addEventListener('click', asyncHandler(async () => {
			await TaskCardWidget.setTaskCompleted(ctx.plugin, task, true);
			card.empty();
			card.addClass('is-done');
			card.createSpan({ cls: 'sbm-plan-continuity-text', text: `✓ « ${previous.title} » cochée.` });
		}));
	}
	if (carried && plan.focusCarry >= 2) {
		const splitBtn = actions.createEl('button', { cls: 'sbm-decision-btn mod-cta', text: 'La découper en petites étapes' });
		splitBtn.addEventListener('click', () => ctx.openChat(
			`La tâche « ${previous.title} » est ma priorité depuis ${plan.focusCarry + 1} jours et je ne l'ai pas encore faite. Aide-moi à la découper en 3 à 5 petites étapes concrètes, la première faisable en moins de 15 minutes, puis propose de les ajouter comme sous-tâches.`
		));
	}
}

/* ----- Agenda ----- */

export function renderAgenda(parent: HTMLElement, items: Array<{ time: string; title: string }>): void {
	if (!items.length) return;
	const { body } = section(parent, 'calendar-clock', 'Agenda');
	const list = body.createDiv({ cls: 'sbm-plan-agenda' });
	for (const item of items) {
		const row = list.createDiv({ cls: 'sbm-plan-agenda-row' });
		row.createSpan({ cls: 'sbm-plan-agenda-time', text: item.time });
		row.createSpan({ cls: 'sbm-plan-agenda-title', text: item.title });
	}
}

/* ----- Plan du jour ----- */

export function renderPlan(parent: HTMLElement, plan: DayPlan, ctx: PlanCardsContext): void {
	const tasks = [plan.focus, ...plan.next].filter((t): t is ObsidianTask => Boolean(t));
	const { header, body } = section(parent, 'list-checks', 'Plan du jour');
	if (!tasks.length && !plan.starter) {
		body.createDiv({ cls: 'sbm-plan-empty', text: 'Rien ne presse aujourd’hui : la journée est libre pour avancer sur ce qui compte pour toi.' });
		return;
	}

	// Inscrire le plan à aujourd'hui (tâches sans date ou en retard)
	const toPlan = tasks.filter(t => !t.dueDate || t.dueDate < ctx.today).filter(t => t.scheduledDate !== ctx.today);
	if (toPlan.length) {
		const planBtn = header.createEl('button', { cls: 'sbm-plan-header-btn', text: 'Inscrire à aujourd’hui' });
		planBtn.title = `Mettre la date d'aujourd'hui sur : ${toPlan.map(t => t.title).join(', ')}`;
		planBtn.addEventListener('click', asyncHandler(async () => {
			const count = await MorningBriefingService.planTasksForToday(ctx.app, ctx.plugin, toPlan, ctx.today);
			new Notice(`${count} tâche(s) inscrite(s) à aujourd’hui.`);
			planBtn.setText('✓ Inscrit');
			planBtn.disabled = true;
		}));
	}

	tasks.forEach((t, i) => {
		const row = body.createDiv({ cls: `sbm-plan-task ${i === 0 && plan.focus ? 'is-focus' : ''}`.trim() });
		const label = row.createDiv({ cls: 'sbm-plan-task-label' });
		label.setText(i === 0 && plan.focus ? `★ Tâche principale · ${humanTiming(t, ctx.today)}` : humanTiming(t, ctx.today));
		const timing = taskTiming(t, ctx.today).kind;
		if (timing === 'overdue') label.addClass('is-overdue');
		TaskCardWidget.render(row, t, ctx.plugin, () => {});
	});

	if (plan.starter) {
		const row = body.createDiv({ cls: 'sbm-plan-task is-starter' });
		row.createDiv({ cls: 'sbm-plan-task-label', text: 'Pour démarrer · quelques minutes' });
		TaskCardWidget.render(row, plan.starter, ctx.plugin, () => {});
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
		const s = section(parent, 'split', 'À décider', 'sbm-decisions');
		this.el = s.el;
		this.countEl = s.header.createSpan({ cls: 'sbm-plan-section-count' });
		s.header.createSpan({ cls: 'sbm-plan-section-hint', text: 'Ce qui presse et n’entre pas dans le plan' });
		this.body = s.body;
		this.moreBtn = this.el.createEl('button', { cls: 'sbm-decisions-more' });
		this.moreBtn.addEventListener('click', () => {
			this.showAll = !this.showAll;
			this.refresh();
		});
		this.refresh();
	}

	addTasks(tasks: ObsidianTask[]): void {
		tasks.forEach(t => this.addTask(t));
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
		this.moreBtn.setText(this.showAll ? 'Afficher moins' : `Voir les ${hidden} autre(s)`);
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
			const undoBtn = actions.createEl('button', { cls: 'sbm-decision-undo', text: 'Annuler' });
			undoBtn.addEventListener('click', asyncHandler(async () => {
				if (await undo()) {
					handle.resolved = false;
					handle.el.removeClass('is-resolved');
					restore();
					this.refresh();
				} else {
					new Notice('Impossible d’annuler : la ligne a été modifiée entre-temps.');
				}
			}));
		}
		this.refresh();
	}

	private addTask(task: ObsidianTask): void {
		const { handle, main, actions } = this.card();
		const { today, app, plugin, prefs } = this.ctx;
		const title = main.createSpan({ cls: 'sbm-decision-title', text: task.title });
		title.title = `Ouvrir ${task.filePath}`;
		title.addEventListener('click', () => void TaskCardWidget.openTaskLocation(app, task));
		const when = main.createSpan({ cls: 'sbm-decision-when', text: humanTiming(task, today) });
		const isOverdue = taskTiming(task, today).kind === 'overdue';
		if (isOverdue) when.addClass('is-overdue');

		const apply = async (mutate: (line: string) => string): Promise<LineChange | null> => {
			const change = await changeTaskLine(app, task, mutate);
			if (!change) new Notice(`Tâche introuvable dans ${task.filePath} : rien n’a été modifié.`);
			return change;
		};

		const buildButtons = () => {
			actions.empty();
			const keepBtn = actions.createEl('button', { cls: 'sbm-decision-btn mod-cta', text: isOverdue ? 'Aujourd’hui' : 'Garder' });
			keepBtn.title = isOverdue ? 'La faire aujourd’hui (la date passe à aujourd’hui)' : 'La garder pour aujourd’hui';
			keepBtn.addEventListener('click', asyncHandler(async () => {
				if (!isOverdue) {
					this.resolve(handle, actions, '✓ Gardée pour aujourd’hui');
					return;
				}
				const change = await apply(line => rescheduleLine(line, task, today, today, plugin.settings));
				if (change) this.resolve(handle, actions, '✓ Pour aujourd’hui', change.undo, buildButtons);
			}));

			const deferBtn = actions.createEl('button', { cls: 'sbm-decision-btn', text: 'Reporter ▾' });
			deferBtn.addEventListener('click', (evt) => {
				const menu = new Menu();
				for (const opt of deferOptions(today, prefs)) {
					menu.addItem(item => item.setTitle(opt.label).onClick(async () => {
						const change = await apply(line => rescheduleLine(line, task, today, opt.date, plugin.settings));
						if (change) this.resolve(handle, actions, `→ Reportée : ${opt.label.toLowerCase()}`, change.undo, buildButtons);
					}));
				}
				menu.showAtMouseEvent(evt);
			});

			const dropBtn = actions.createEl('button', { cls: 'sbm-decision-btn is-quiet', text: 'Abandonner' });
			dropBtn.title = 'Marquer la tâche comme annulée';
			dropBtn.addEventListener('click', asyncHandler(async () => {
				const change = await apply(line => TaskMutator.setStatus(line, 'cancelled', plugin.settings));
				if (change) this.resolve(handle, actions, '✕ Abandonnée', change.undo, buildButtons);
			}));
		};
		buildButtons();
	}

	private addNote(proposal: ActionProposal & { destinationFolder?: string }): void {
		const { handle, main, actions } = this.card();
		const { app, plugin, today } = this.ctx;
		const name = proposal.targetPath.split('/').pop()?.replace(/\.md$/, '') || proposal.targetPath;
		const title = main.createSpan({ cls: 'sbm-decision-title', text: name });
		title.title = `Ouvrir ${proposal.targetPath}`;
		title.addEventListener('click', () => void app.workspace.openLinkText(proposal.targetPath, '', false));
		main.createSpan({ cls: 'sbm-decision-when', text: `→ ${proposal.destinationFolder || 'dossier proposé'}` });
		if (proposal.description) main.createDiv({ cls: 'sbm-decision-reason', text: proposal.description });

		const fileBtn = actions.createEl('button', { cls: 'sbm-decision-btn mod-cta', text: 'Ranger' });
		fileBtn.addEventListener('click', asyncHandler(async () => {
			const [result] = await new ActionExecutor(app, plugin.settings).executeProposals([{ ...proposal, selected: true }]);
			if (result?.success) this.resolve(handle, actions, `✓ Rangée dans ${proposal.destinationFolder}`);
			else new Notice(result?.message || 'La note n’a pas pu être rangée.');
		}));
		const laterBtn = actions.createEl('button', { cls: 'sbm-decision-btn', text: 'Plus tard' });
		laterBtn.title = 'Ne plus la proposer pendant une semaine';
		laterBtn.addEventListener('click', asyncHandler(async () => {
			await MorningBriefingService.dismissForDays(plugin, noteKey(proposal.targetPath), 7, today);
			this.resolve(handle, actions, 'Mise de côté pour une semaine');
		}));
	}
}

/* ----- Prochains jours ----- */

export function renderUpcoming(parent: HTMLElement, tasks: ObsidianTask[], ctx: PlanCardsContext): void {
	if (!tasks.length) return;
	const { body } = section(parent, 'calendar-range', 'Bientôt');
	for (const t of tasks) {
		const row = body.createDiv({ cls: 'sbm-plan-upcoming-row' });
		row.createSpan({ cls: 'sbm-plan-upcoming-when', text: humanTiming(t, ctx.today) });
		const title = row.createSpan({ cls: 'sbm-plan-upcoming-title', text: t.title });
		title.title = `Ouvrir ${t.filePath}`;
		title.addEventListener('click', () => void TaskCardWidget.openTaskLocation(ctx.app, t));
	}
}
