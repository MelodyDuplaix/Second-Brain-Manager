import { t } from '../i18n';
import { App, Modal } from 'obsidian';

/** Demande de confirmation avant une action irréversible. */
export class ConfirmModal extends Modal {
	constructor(
		app: App,
		private heading: string,
		private message: string,
		private onConfirm: () => void,
		/** Libellé du bouton de confirmation ; par défaut une suppression */
		private confirmLabel = t('common.delete'),
		/** Bouton rouge (suppression) plutôt que bouton principal */
		private destructive = confirmLabel === t('common.delete')
	) {
		super(app);
		this.modalEl.addClass('sbm-modal');
	}

	onOpen(): void {
		this.titleEl.setText(this.heading);
		this.contentEl.createEl('p', { text: this.message });
		const row = this.contentEl.createDiv({ cls: 'modal-button-container' });
		const cancel = row.createEl('button', { text: t('common.cancel') });
		cancel.addEventListener('click', () => this.close());
		const ok = row.createEl('button', { text: this.confirmLabel, cls: this.destructive ? 'mod-warning' : 'mod-cta' });
		ok.addEventListener('click', () => {
			this.close();
			this.onConfirm();
		});
		window.setTimeout(() => ok.focus(), 30);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
