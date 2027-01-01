import { t } from '../i18n';
import { Events, ItemView, setIcon } from 'obsidian';
import type SecondBrainPlugin from '../main';
import { ModelPickerModal } from '../modals/modelPickerModal';
import { ModelChoice, buttonLabel, providerInfo } from '../services/modelChoice';

/** Icône du fournisseur, nom du modèle et chevron. */
export function renderModelButton(btn: HTMLElement, choice: ModelChoice, settings: SecondBrainPlugin['settings']): void {
	const info = providerInfo(choice.provider, settings);
	btn.empty();
	setIcon(btn.createSpan({ cls: 'sbm-model-btn-icon' }), info.icon);
	btn.createSpan({ cls: 'sbm-model-btn-name', text: buttonLabel(choice, settings) });
	setIcon(btn.createSpan({ cls: 'sbm-model-btn-chevron' }), 'chevron-down');
	btn.title = t('model.buttonTooltip', { provider: info.name, model: choice.model || '—' });
}

/** Bouton du modèle actif sous une zone de saisie ; il suit les changements faits ailleurs (réglages, autre vue). */
export function addModelButton(view: ItemView, parent: HTMLElement, plugin: SecondBrainPlugin, onPicked?: () => void): void {
	const btn = parent.createEl('button', { cls: 'sbm-input-model-btn' });
	const update = () => renderModelButton(btn, { provider: plugin.settings.llmProvider, model: plugin.settings.llmModel }, plugin.settings);
	update();
	btn.addEventListener('click', () => new ModelPickerModal(view.app, plugin, () => {
		update();
		onPicked?.();
	}).open());
	view.registerEvent((view.app.workspace as Events).on('sbm:settings-saved', update));
}
