import { t } from '../i18n';
import { App, Modal, Setting, Notice } from 'obsidian';

import { asyncHandler } from '../utils/asyncHandler';
export class SecretSelectModal extends Modal {
	private onSelect: (secretId: string) => Promise<void>;
	private provider: string;

	constructor(app: App, provider: string, onSelect: (secretId: string) => Promise<void>) {
		super(app);
		this.provider = provider;
		this.onSelect = onSelect;
	}

	async onOpen(): Promise<void> {
		const { contentEl } = this;
		contentEl.empty();

		contentEl.createEl('h2', { text: t('secret.linkFor', { provider: this.provider.toUpperCase() }) });
		contentEl.createEl('p', {
			cls: 'setting-item-description',
			text: t('secret.desc')
		});

		// Liste des secrets existants dans le trousseau
		const secretStorage = (this.app as unknown as { secretStorage?: { listSecrets?: () => Promise<string[]> | string[]; setSecret?: (k: string, v: string) => Promise<void> } }).secretStorage;
		let existingSecrets: string[] = [];

		if (secretStorage && typeof secretStorage.listSecrets === 'function') {
			try {
				const res = await secretStorage.listSecrets();
				if (Array.isArray(res)) existingSecrets = res;
			} catch {
				// Ignorer silencieusement si la méthode n'est pas supportée
			}
		}

		if (existingSecrets.length > 0) {
			contentEl.createEl('h3', { text: t('secret.existing') });
			const listEl = contentEl.createDiv({ cls: 'sbm-secret-list' });

			existingSecrets.forEach(secretId => {
				const item = listEl.createDiv({ cls: 'sbm-secret-item' });
				item.createSpan({ cls: 'sbm-secret-id', text: secretId });
				const chooseBtn = item.createEl('button', { cls: 'sbm-secret-choose-btn', text: t('secret.select') });
				chooseBtn.addEventListener('click', asyncHandler(async () => {
					await this.onSelect(secretId);
					new Notice(t('secret.linked', { id: secretId }));
					this.close();
				}));
			});
		}

		// Option pour créer / lier un nouvel identifiant de secret
		contentEl.createEl('h3', { text: t('secret.new') });
		const formEl = contentEl.createDiv({ cls: 'sbm-new-secret-form' });

		let customSecretId = `${this.provider}-api-key`;
		let secretValue = '';

		new Setting(formEl)
			.setName(t('secret.id'))
			.setDesc(t('secret.idDesc'))
			.addText(text => text
				.setValue(customSecretId)
				.onChange(val => { customSecretId = val.trim(); }));

		new Setting(formEl)
			.setName(t('secret.value'))
			.setDesc(t('secret.valueDesc'))
			.addText(text => {
				text.inputEl.type = 'password';
				text.setPlaceholder(t('secret.valuePlaceholder'));
				text.onChange(val => { secretValue = val.trim(); });
			})
			.addButton(btn => btn
				.setButtonText(t('secret.link'))
				.setCta()
				.onClick(async () => {
					if (!customSecretId) {
						new Notice(t('secret.idRequired'));
						return;
					}

					// Si une valeur a été saisie, on l'enregistre dans le SecretStorage
					if (secretValue && secretStorage && typeof secretStorage.setSecret === 'function') {
						await secretStorage.setSecret(customSecretId, secretValue);
					} else if (secretValue) {
						window.localStorage.setItem(`sbm_secret_${customSecretId}`, secretValue);
					}

					await this.onSelect(customSecretId);
					new Notice(t('secret.linked2', { id: customSecretId }));
					this.close();
				}));
	}

	onClose(): void {
		const { contentEl } = this;
		contentEl.empty();
	}
}
