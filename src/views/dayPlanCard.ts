import { Menu, Notice, setIcon } from 'obsidian';
import { t } from '../i18n';
import type SecondBrainPlugin from '../main';
import { PlacedBlock } from '../models/dayPlanner';
import { plainLinks } from '../utils/text';
import { DurationsModal } from '../modals/durationsModal';
import { DayPlannerDurations } from '../services/dayPlannerDurations';
import { DayPlannerService, blockTime } from '../services/dayPlannerService';

/** Menu d'un bloc transparent : fait, retiré, ou journée à recalculer. */
export function openPlanBlockMenu(plugin: SecondBrainPlugin, block: PlacedBlock, date: string, evt: MouseEvent, createHere?: () => void): void {
	const run = (action: () => Promise<void>) => () => {
		action().catch((err: unknown) => new Notice(err instanceof Error ? err.message : String(err)));
	};
	const menu = new Menu();
	if (date === DayPlannerService.currentDate()) menu.addItem(item => item.setTitle(block.private ? t('planner.donePrivate') : t('planner.done')).setIcon('check')
		.onClick(run(() => DayPlannerService.markDone(plugin, block.id))));
	menu.addItem(item => item.setTitle(t('planner.remove')).setIcon('x')
		.onClick(run(() => DayPlannerService.remove(plugin, block.id, date))));
	menu.addSeparator();
	if (createHere) menu.addItem(item => item.setTitle(t('planner.createHere')).setIcon('plus').onClick(createHere));
	menu.addItem(item => item.setTitle(t('command.planDay')).setIcon('calendar-range')
		.onClick(() => void plugin.startDayPlanning()));
	menu.showAtMouseEvent(evt);
}

/** Carte du planning, dans le briefing ou sous une réponse du chat. */
export class DayPlanCard {
	private readonly el: HTMLElement;
	private readonly body: HTMLElement;
	private readonly undo: HTMLButtonElement;
	private hint: HTMLElement | null = null;

	constructor(parent: HTMLElement, private plugin: SecondBrainPlugin, inChat = false, private readonly date?: string) {
		const el = this.el = parent.createDiv({ cls: 'sbm-plan-section sbm-day-plan' });
		const header = el.createDiv({ cls: 'sbm-plan-section-header' });
		setIcon(header.createSpan({ cls: 'sbm-plan-section-icon' }), 'calendar-range');
		header.createSpan({ cls: 'sbm-plan-section-title', text: this.isToday() ? t('planner.title') : t('planner.titleOf', { day: DayPlannerService.dayTitle(date as string) }) });
		this.undo = header.createEl('button', { cls: 'sbm-plan-header-btn', text: t('planner.undo') });
		this.undo.setAttribute('aria-label', t('planner.undoDesc'));
		this.undo.addEventListener('click', () => void this.act(async () => { await DayPlannerService.undo(plugin, this.day()); }));
		if (!inChat) {
			header.createEl('button', { cls: 'sbm-plan-header-btn', text: t('command.planDay') })
				.addEventListener('click', () => void plugin.startDayPlanning());
		}
		this.body = el.createDiv({ cls: 'sbm-plan-section-body' });
		if (!inChat) {
			this.hint = el.createDiv({ cls: 'sbm-day-plan-hint' });
			void this.renderHint();
		}
	}

	/** Une ligne discrète quand des durées de la semaine type ne correspondent pas aux notes. */
	private async renderHint(): Promise<void> {
		const review = await DayPlannerDurations.review(this.plugin, DayPlannerService.currentDate()).catch(() => null);
		this.hint?.empty();
		if (!review?.gaps.length) return;
		this.hint?.createSpan({ text: t('durations.hint', { count: review.gaps.length }) });
		this.hint?.createEl('button', { cls: 'sbm-decision-btn is-quiet', text: t('durations.see') })
			.addEventListener('click', () => new DurationsModal(this.plugin.app, this.plugin, () => void this.renderHint()).open());
	}

	private async act(action: () => Promise<void>): Promise<void> {
		try {
			await action();
		} catch (err) {
			new Notice(t('planner.failed', { message: err instanceof Error ? err.message : String(err) }));
		}
	}

	/** Jour affiché ; sans date précise, la journée en cours. */
	private day(): string {
		return this.date ?? DayPlannerService.currentDate();
	}

	private isToday(): boolean {
		return this.day() === DayPlannerService.currentDate();
	}

	remove(): void {
		this.el.remove();
	}

	render(): void {
		this.body.empty();
		this.undo.toggle(DayPlannerService.canUndo(this.day()));
		const record = DayPlannerService.current(this.plugin, this.day());
		if (!record) {
			this.body.createDiv({ cls: 'sbm-plan-empty', text: t('planner.none') });
			return;
		}
		const notes = this.body.createDiv({ cls: 'sbm-day-plan-notes' });
		record.understood.forEach(line => notes.createDiv({ text: line }));
		const removed = record.removed.filter(id => !record.done.includes(id)).length;
		if (removed) {
			const row = notes.createDiv({ cls: 'sbm-day-plan-removed' });
			row.createSpan({ text: t('planner.removedCount', { count: removed }) });
			const back = row.createEl('button', { cls: 'sbm-decision-btn', text: t('planner.restore') });
			back.addEventListener('click', () => {
				back.disabled = true;
				void this.act(() => DayPlannerService.bringBack(this.plugin, this.day())).finally(() => { back.disabled = false; });
			});
		}

		const list = this.body.createDiv({ cls: 'sbm-plan-agenda' });
		const now = new Date();
		const minutes = now.getHours() * 60 + now.getMinutes() + (now.getHours() < 5 ? 24 * 60 : 0);
		for (const block of record.blocks.filter(b => !b.gone)) {
			const row = list.createDiv({ cls: 'sbm-plan-agenda-row' });
			row.toggleClass('is-past', this.isToday() && block.end < minutes);
			row.createSpan({ cls: 'sbm-plan-agenda-time', text: blockTime(block) });
			row.createSpan({ cls: 'sbm-plan-agenda-title', text: plainLinks(block.label) });
			if (block.raw) continue;
			const more = row.createEl('button', { cls: 'sbm-plan-row-more clickable-icon' });
			setIcon(more, 'more-horizontal');
			more.setAttribute('aria-label', t('planner.more', { label: plainLinks(block.label) }));
			more.addEventListener('click', (evt) => openPlanBlockMenu(this.plugin, block, this.day(), evt));
		}
		if (!record.blocks.length) this.body.createDiv({ cls: 'sbm-plan-empty', text: t('planner.empty') });
		if (record.left.length) this.body.createDiv({ cls: 'sbm-plan-empty', text: t('planner.left', { labels: record.left.join(', ') }) });
	}
}
