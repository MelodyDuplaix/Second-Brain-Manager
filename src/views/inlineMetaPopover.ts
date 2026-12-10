import { t } from '../i18n';
import { asyncHandler } from '../utils/asyncHandler';

export interface PopoverFieldConfig {
	title: string;
	type: 'date' | 'number' | 'priority-select' | 'text';
	placeholder?: string;
	initialValue: string;
	min?: number;
	max?: number;
	options?: { label: string; value: string }[];
	/** Valeur choisie ; peut être asynchrone (l'erreur éventuelle est journalisée). */
	onSubmit: (value: string) => unknown;
	/** Champ texte : branche une autocomplétion (ex. liens et tags) ; isBusy() vrai quand Entrée/Échap lui reviennent */
	attachSuggest?: (input: HTMLInputElement) => { isBusy(): boolean; close(): void };
}

export class InlineMetaPopover {
	private popoverEl: HTMLElement | null = null;
	private listenerDoc: Document | null = null;
	private outsideClickListener: ((e: MouseEvent) => void) | null = null;
	private keyListener: ((e: KeyboardEvent) => void) | null = null;
	private suggest: { isBusy(): boolean; close(): void } | null = null;

	public open(targetEl: HTMLElement, config: PopoverFieldConfig): void {
		this.close();

		const rect = targetEl.getBoundingClientRect();

		const popover = createDiv();
		popover.className = 'sbm-inline-popover';
		const win = targetEl.win;
		popover.setCssStyles({
			top: `${rect.bottom + win.scrollY + 6}px`,
			left: `${Math.min(rect.left + win.scrollX, win.innerWidth - 220)}px`
		});

		popover.createDiv({ cls: 'sbm-popover-title', text: config.title });

		if (config.type === 'priority-select') {
			const optionsList = popover.createDiv({ cls: 'sbm-priority-options' });
			const priorities = [
				{ label: '🔺 Highest', value: 'highest' },
				{ label: '⏫ High', value: 'high' },
				{ label: '🔼 Medium', value: 'medium' },
				{ label: '⚪ Normal', value: 'normal' },
				{ label: '🔽 Low', value: 'low' },
				{ label: '⏬ Lowest', value: 'lowest' },
			];

			priorities.forEach(p => {
				const btn = optionsList.createEl('button', { cls: 'sbm-priority-btn', text: p.label });
				btn.addEventListener('click', () => {
					this.close();
					asyncHandler(config.onSubmit)(p.value);
				});
			});
		} else {
			const form = popover.createEl('form', { cls: 'sbm-popover-form' });

			if (config.type === 'date') {
				const quickRow = form.createDiv({ cls: 'sbm-popover-quick-dates' });
				const todayStr = new Date().toISOString().split('T')[0];
				const tomorrow = new Date();
				tomorrow.setDate(tomorrow.getDate() + 1);
				const tomorrowStr = tomorrow.toISOString().split('T')[0];

				const addQuickBtn = (label: string, val: string) => {
					const btn = quickRow.createEl('button', {
						type: 'button',
						cls: 'sbm-popover-quick-btn',
						text: label
					});
					btn.addEventListener('click', (e) => {
						e.preventDefault();
						this.close();
						asyncHandler(config.onSubmit)(val);
					});
				};

				addQuickBtn(t('date.today'), todayStr);
				addQuickBtn(t('date.tomorrow'), tomorrowStr);
			}

			const input = form.createEl('input', { 
				type: config.type === 'date' ? 'date' : config.type === 'text' ? 'text' : 'number',
				cls: 'sbm-popover-input'
			});
			input.value = config.initialValue;
			if (config.placeholder) input.placeholder = config.placeholder;

			if (config.type === 'text' && config.attachSuggest) this.suggest = config.attachSuggest(input);

			if (config.min !== undefined) input.min = config.min.toString();
			if (config.max !== undefined) input.max = config.max.toString();

			const buttonsRow = form.createDiv({ cls: 'sbm-popover-buttons-row' });

			buttonsRow.createEl('button', {
				type: 'submit',
				cls: 'sbm-popover-submit-btn mod-cta',
				text: 'OK'
			});

			if (config.type === 'date') {
				const clearBtn = buttonsRow.createEl('button', {
					type: 'button',
					cls: 'sbm-popover-clear-btn',
					text: t('inline.noDate')
				});
				clearBtn.title = t('inline.removeDue');
				clearBtn.addEventListener('click', (e) => {
					e.preventDefault();
					this.close();
					asyncHandler(config.onSubmit)('');
				});
			}

			form.addEventListener('submit', (e) => {
				e.preventDefault();
				if (this.suggest?.isBusy()) return;
				this.close();
				asyncHandler(config.onSubmit)(input.value);
			});

			window.setTimeout(() => input.focus(), 50);
		}

		targetEl.doc.body.appendChild(popover);
		const doc = targetEl.doc;
		this.listenerDoc = doc;
		this.popoverEl = popover;

		this.outsideClickListener = (e: MouseEvent) => {
			// Un clic dans la liste de suggestions ne ferme pas le popover
			if ((e.target as HTMLElement | null)?.closest?.('.suggestion-container')) return;
			if (this.popoverEl && !this.popoverEl.contains(e.target as Node) && !targetEl.contains(e.target as Node)) {
				this.close();
			}
		};

		this.keyListener = (e: KeyboardEvent) => {
			if (e.key === 'Escape') {
				// Échap ferme d'abord la liste de suggestions
				if (this.suggest?.isBusy()) return;
				this.close();
			}
		};

		doc.addEventListener('mousedown', this.outsideClickListener);
		doc.addEventListener('keydown', this.keyListener);
	}

	public close(): void {
		this.suggest?.close();
		this.suggest = null;
		if (this.popoverEl) {
			this.popoverEl.remove();
			this.popoverEl = null;
		}

		if (this.outsideClickListener) {
			this.listenerDoc?.removeEventListener('mousedown', this.outsideClickListener);
			this.outsideClickListener = null;
		}

		if (this.keyListener) {
			this.listenerDoc?.removeEventListener('keydown', this.keyListener);
			this.keyListener = null;
		}
	}
}
