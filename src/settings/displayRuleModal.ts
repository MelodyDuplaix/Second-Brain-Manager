import { t } from '../i18n';
import { App, Modal, Setting } from 'obsidian';
import {
	CONDITION_FIELDS,
	ColorRule,
	ConditionField,
	DATE_OPTIONS,
	DisplayRuleBase,
	KIND_OPTIONS,
	PRIORITY_LEVELS,
	PriorityLevel,
	PriorityRule,
	RuleCondition,
	STATUS_OPTIONS,
	describeConditions
} from '../services/displayRules';

type EditableRule = ColorRule | PriorityRule;

/** Valeur proposée quand on choisit un champ à liste fermée. */
const DEFAULT_VALUE: Partial<Record<ConditionField, string>> = {
	kind: 'task',
	date: 'today',
	status: 'open'
};

const CHOICES: Partial<Record<ConditionField, Array<{ value: string; label: string }>>> = {
	kind: KIND_OPTIONS,
	date: DATE_OPTIONS,
	status: STATUS_OPTIONS
};

const PLACEHOLDER: Partial<Record<ConditionField, string>> = {
	text: t('rules.placeholder.text'),
	tag: '#projet',
	path: t('rules.placeholder.path'),
	calendar: t('rules.placeholder.calendar')
};

/**
 * Fenêtre de modification d'une règle de couleur ou de priorité.
 * Travaille sur une copie : rien n'est enregistré avant « Enregistrer ».
 */
export class DisplayRuleModal extends Modal {
	private draft: EditableRule;

	constructor(
		app: App,
		rule: EditableRule,
		private readonly onSave: (rule: EditableRule) => void | Promise<void>
	) {
		super(app);
		this.modalEl.addClass('sbm-modal');
		this.draft = JSON.parse(JSON.stringify(rule)) as EditableRule;
	}

	onOpen(): void {
		this.render();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private get isColor(): boolean {
		return 'color' in this.draft;
	}

	private render(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('sbm-rule-modal');
		this.titleEl.setText(this.isColor ? t('rules.colorRule') : t('rules.priorityRule'));

		new Setting(contentEl)
			.setName(t('common.name'))
			.addText(text => text
				.setPlaceholder(t('rules.namePlaceholder'))
				.setValue(this.draft.name)
				.onChange(v => { this.draft.name = v; }));

		if (this.isColor) {
			const rule = this.draft as ColorRule;
			new Setting(contentEl)
				.setName(t('rules.color'))
				.setDesc(t('rules.colorDesc'))
				.addColorPicker(picker => picker
					.setValue(rule.color || '#e11d48')
					.onChange(v => { rule.color = v; }));
		} else {
			const rule = this.draft as PriorityRule;
			new Setting(contentEl)
				.setName(t('rules.placement'))
				.setDesc(t('rules.placementDesc'))
				.addDropdown(dd => {
					PRIORITY_LEVELS.forEach(l => { dd.addOption(l.value, l.label); });
					dd.setValue(rule.priority).onChange(v => { rule.priority = v as PriorityLevel; });
				});
		}

		new Setting(contentEl)
			.setName(t('rules.appliesIf'))
			.addDropdown(dd => dd
				.addOption('all', t('rules.all'))
				.addOption('any', t('rules.any'))
				.setValue(this.draft.match)
				.onChange(v => {
					this.draft.match = v as DisplayRuleBase['match'];
					this.refreshSummary();
				}));

		contentEl.createEl('h4', { text: t('prompts.conditions'), cls: 'sbm-rule-modal-heading' });
		this.draft.conditions.forEach((condition, index) => this.renderCondition(contentEl, condition, index));

		new Setting(contentEl).addButton(btn => btn
			.setButtonText(t('rules.addCondition'))
			.onClick(() => {
				this.draft.conditions.push({ field: 'text', value: '' });
				this.render();
			}));

		contentEl.createDiv({ cls: 'sbm-rule-modal-summary setting-item-description' });
		this.refreshSummary();

		new Setting(contentEl)
			.addButton(btn => btn.setButtonText(t('common.cancel')).onClick(() => this.close()))
			.addButton(btn => btn
				.setButtonText(t('common.save'))
				.setCta()
				.onClick(async () => {
					this.draft.name = this.draft.name.trim() || t('rules.unnamed');
					// Une condition texte vide ne filtre rien : on ne la garde pas
					this.draft.conditions = this.draft.conditions.filter(c => c.value.trim() !== '');
					await this.onSave(this.draft);
					this.close();
				}));
	}

	private renderCondition(container: HTMLElement, condition: RuleCondition, index: number): void {
		const choices = CHOICES[condition.field];
		const row = new Setting(container).setClass('sbm-rule-condition');

		row.addDropdown(dd => {
			CONDITION_FIELDS.forEach(f => { dd.addOption(f.value, f.label); });
			dd.setValue(condition.field).onChange(v => {
				condition.field = v as ConditionField;
				condition.value = DEFAULT_VALUE[condition.field] ?? '';
				this.render();
			});
		});

		row.addDropdown(dd => {
			const listed = Boolean(choices);
			dd.addOption('is', listed ? t('rules.is') : t('rules.contains'));
			dd.addOption('not', listed ? t('rules.isNot') : t('rules.notContains'));
			dd.setValue(condition.negate ? 'not' : 'is').onChange(v => {
				condition.negate = v === 'not';
				this.refreshSummary();
			});
		});

		if (choices) {
			row.addDropdown(dd => {
				choices.forEach(c => { dd.addOption(c.value, c.label); });
				dd.setValue(condition.value || choices[0].value).onChange(v => {
					condition.value = v;
					this.refreshSummary();
				});
				if (!condition.value) condition.value = choices[0].value;
			});
		} else {
			row.addText(text => text
				.setPlaceholder(PLACEHOLDER[condition.field] || '')
				.setValue(condition.value)
				.onChange(v => {
					condition.value = v;
					this.refreshSummary();
				}));
		}

		row.addExtraButton(btn => btn
			.setIcon('trash-2')
			.setTooltip(t('rules.removeCondition'))
			.onClick(() => {
				this.draft.conditions.splice(index, 1);
				this.render();
			}));
	}

	private refreshSummary(): void {
		const el = this.contentEl.querySelector('.sbm-rule-modal-summary');
		if (!el) return;
		const usable = { ...this.draft, conditions: this.draft.conditions.filter(c => c.value.trim() !== '') };
		el.setText(t('rules.summary', { conditions: describeConditions(usable) }));
	}
}
