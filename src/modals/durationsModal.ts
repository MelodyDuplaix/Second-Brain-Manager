import { App, Modal, Notice } from 'obsidian';
import { t } from '../i18n';
import type SecondBrainPlugin from '../main';
import { DayPlannerDurations, DurationGap } from '../services/dayPlannerDurations';
import { DayPlannerService } from '../services/dayPlannerService';

/** Durées de la semaine type à côté du temps noté : adapter ou garder, une par une. */
export class DurationsModal extends Modal {
	constructor(app: App, private plugin: SecondBrainPlugin, private onChange?: () => void) {
		super(app);
		this.modalEl.addClass('sbm-modal');
	}

	onOpen(): void {
		this.titleEl.setText(t('durations.title'));
		void this.render();
	}

	onClose(): void {
		this.contentEl.empty();
		this.onChange?.();
	}

	private async render(): Promise<void> {
		const { contentEl } = this;
		let review;
		try {
			review = await DayPlannerDurations.review(this.plugin, DayPlannerService.currentDate());
		} catch (err) {
			new Notice(err instanceof Error ? err.message : String(err));
			return;
		}
		contentEl.empty();
		if (!review) {
			contentEl.createEl('p', { text: t('planner.weekUnset') });
			return;
		}
		if (!review.gaps.length) {
			contentEl.createEl('p', { text: review.compared ? t('durations.allGood', { count: review.compared }) : t('durations.tooFew') });
			return;
		}
		contentEl.createEl('p', { cls: 'sbm-durations-intro', text: t('durations.intro') });
		for (const gap of review.gaps) this.renderGap(contentEl, gap);
	}

	private renderGap(parent: HTMLElement, gap: DurationGap): void {
		const row = parent.createDiv({ cls: 'sbm-durations-row' });
		const text = row.createDiv({ cls: 'sbm-durations-text' });
		text.createDiv({ cls: 'sbm-durations-label', text: gap.label });
		text.createDiv({ cls: 'sbm-durations-detail', text: t('durations.detail', { planned: gap.planned, actual: gap.actual, days: gap.days }) });
		const buttons = [
			row.createEl('button', { cls: 'sbm-decision-btn mod-cta', text: t('durations.adapt', { minutes: gap.actual }) }),
			row.createEl('button', { cls: 'sbm-decision-btn is-quiet', text: t('durations.keep') })
		];
		const act = (action: () => Promise<void>) => () => {
			buttons.forEach(b => { b.disabled = true; });
			action()
				.catch((err: unknown) => new Notice(err instanceof Error ? err.message : String(err)))
				.finally(() => void this.render());
		};
		buttons[0].addEventListener('click', act(async () => {
			if (!(await DayPlannerDurations.apply(this.plugin, [gap])).length) new Notice(t('durations.notApplied', { label: gap.label }));
		}));
		buttons[1].addEventListener('click', act(() => DayPlannerDurations.keep(this.plugin, gap)));
	}
}
