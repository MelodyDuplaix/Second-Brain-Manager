import { t } from '../i18n';
import { App, Modal, Notice, setIcon } from 'obsidian';
import SecondBrainPlugin from '../main';
import { InfomaniakService } from '../services/infomaniakService';
import { LLMProvider, providerKind } from '../models/llm';
import { providerInfo } from '../services/modelChoice';

import { asyncHandler } from '../utils/asyncHandler';
export interface ProviderSecretDef {
	id: LLMProvider;
	name: string;
	desc: string;
	icon: string;
	defaultSecretId: string;
	getSecretId: (plugin: SecondBrainPlugin) => string | undefined;
	setSecretId: (plugin: SecondBrainPlugin, id: string | undefined) => void;
}

const SUPPORTED_PROVIDERS: ProviderSecretDef[] = [
	{
		id: 'gemini',
		name: 'Google Gemini',
		desc: t('secrets.geminiDesc'),
		icon: 'sparkles',
		defaultSecretId: 'gemini-api-key',
		getSecretId: (p) => p.settings.geminiSecretId,
		setSecretId: (p, id) => { p.settings.geminiSecretId = id; }
	},
	{
		id: 'openai',
		name: 'OpenAI (ChatGPT)',
		desc: t('secrets.openaiDesc'),
		icon: 'bot',
		defaultSecretId: 'openai-api-key',
		getSecretId: (p) => p.settings.openaiSecretId,
		setSecretId: (p, id) => { p.settings.openaiSecretId = id; }
	},
	{
		id: 'openrouter',
		name: 'OpenRouter',
		desc: t('secrets.openrouterDesc'),
		icon: 'cpu',
		defaultSecretId: 'openrouter-api-key',
		getSecretId: (p) => p.settings.openrouterSecretId,
		setSecretId: (p, id) => { p.settings.openrouterSecretId = id; }
	},
	{
		id: 'infomaniak',
		name: 'Infomaniak AI Services',
		desc: t('secrets.infomaniakDesc'),
		icon: 'shield-check',
		defaultSecretId: 'infomaniak-api-key',
		getSecretId: (p) => p.settings.infomaniakSecretId,
		setSecretId: (p, id) => { p.settings.infomaniakSecretId = id; }
	},
	{
		id: 'unsloth',
		name: 'Unsloth (Local)',
		desc: t('secrets.unslothDesc'),
		icon: 'hard-drive',
		defaultSecretId: 'unsloth-api-key',
		getSecretId: (p) => p.settings.unslothSecretId,
		setSecretId: (p, id) => { p.settings.unslothSecretId = id; }
	}
];

/** Fournisseurs à clé, avec une clé par serveur Unsloth quand il y en a plusieurs. */
export function secretProviders(plugin: SecondBrainPlugin): ProviderSecretDef[] {
	const { settings } = plugin;
	const unsloth = SUPPORTED_PROVIDERS.find(p => p.id === 'unsloth') as ProviderSecretDef;
	const servers = (settings.localServers ?? []).filter(s => providerKind(s.id) === 'unsloth');
	if (servers.length === 0 && !settings.serverNames?.unsloth) return SUPPORTED_PROVIDERS;
	return [
		...SUPPORTED_PROVIDERS.map(p => p === unsloth ? { ...p, name: providerInfo('unsloth', settings).name } : p),
		...servers.map((server): ProviderSecretDef => ({
			...unsloth,
			id: server.id,
			name: providerInfo(server.id, settings).name,
			defaultSecretId: `unsloth-api-key-${server.id.split(':')[1]}`,
			getSecretId: p => p.settings.localServers?.find(s => s.id === server.id)?.secretId,
			setSecretId: (p, id) => {
				p.settings.localServers = p.settings.localServers?.map(s => s.id === server.id ? { ...s, secretId: id } : s);
			}
		}))
	];
}

export class SecretsManagementModal extends Modal {
	private plugin: SecondBrainPlugin;
	private onCloseCallback?: () => void;
	private targetProviderId?: string;

	constructor(app: App, plugin: SecondBrainPlugin, onCloseCallback?: () => void, targetProviderId?: string) {
		super(app);
		this.modalEl.addClass('sbm-modal');
		this.plugin = plugin;
		this.onCloseCallback = onCloseCallback;
		this.targetProviderId = targetProviderId;
	}

	async onOpen(): Promise<void> {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('sbm-secrets-modal');

		// Header
		const headerEl = contentEl.createDiv({ cls: 'sbm-secrets-modal-header' });
		const titleRow = headerEl.createDiv({ cls: 'sbm-secrets-modal-title-row' });
		const iconEl = titleRow.createSpan({ cls: 'sbm-secrets-modal-icon' });
		setIcon(iconEl, 'key');
		titleRow.createEl('h2', { text: t('secrets.title') });

		headerEl.createEl('p', {
			cls: 'sbm-secrets-modal-desc',
			text: t('secrets.desc')
		});

		// Liste des secrets existants dans le trousseau Obsidian
		const secretStorage = this.app.secretStorage;
		const keyringSecrets: string[] = secretStorage.listSecrets();

		// Cartes par fournisseur
		const listContainer = contentEl.createDiv({ cls: 'sbm-secrets-providers-list' });

		const providersToShow = this.targetProviderId
			? secretProviders(this.plugin).filter(p => p.id === this.targetProviderId)
			: secretProviders(this.plugin);

		for (const provider of providersToShow) {
			const currentSecretId = provider.getSecretId(this.plugin);
			const isLinked = !!currentSecretId;

			const card = listContainer.createDiv({ cls: `sbm-secret-provider-card ${isLinked ? 'is-linked' : 'not-linked'}` });

			// En-tête de carte
			const cardHeader = card.createDiv({ cls: 'sbm-secret-card-header' });
			const cardTitleLeft = cardHeader.createDiv({ cls: 'sbm-secret-card-title-left' });
			const pIcon = cardTitleLeft.createSpan({ cls: 'sbm-provider-icon' });
			setIcon(pIcon, provider.icon);

			const pTitleGroup = cardTitleLeft.createDiv();
			pTitleGroup.createEl('h3', { text: provider.name, cls: 'sbm-provider-name' });
			pTitleGroup.createSpan({ text: provider.desc, cls: 'sbm-provider-desc' });

			// Badge de statut
			cardHeader.createSpan({
				cls: `sbm-secret-status-badge ${isLinked ? 'linked' : 'unlinked'}`,
				text: isLinked ? t('secrets.linkedTo', { id: currentSecretId }) : t('secrets.notSet')
			});

			// Champs de formulaire
			const formArea = card.createDiv({ cls: 'sbm-secret-card-form' });

			// Pour Infomaniak : Statut d'auto-détection et champ de secours pour Product ID
			let prodInput: HTMLInputElement | null = null;
			if (provider.id === 'infomaniak') {
				const prodRow = formArea.createDiv({ cls: 'sbm-secret-input-row' });
				prodRow.createEl('label', {
					text: t('secrets.productId'),
					cls: 'sbm-secret-input-label'
				});
				prodInput = prodRow.createEl('input', {
					cls: 'sbm-secret-input-text',
					type: 'text',
					placeholder: t('secrets.productIdPh'),
					value: this.plugin.settings.infomaniakProductId || ''
				});
				prodInput.addEventListener('change', asyncHandler(async () => {
					this.plugin.settings.infomaniakProductId = prodInput?.value.trim() || undefined;
					await this.plugin.saveSettings();
				}));
			}

			// Champ de saisie directe de clé API
			const keyRow = formArea.createDiv({ cls: 'sbm-secret-input-row' });
			keyRow.createEl('label', { text: t('secrets.key'), cls: 'sbm-secret-input-label' });

			const inputWrap = keyRow.createDiv({ cls: 'sbm-secret-input-wrapper' });
			const keyInput = inputWrap.createEl('input', {
				cls: 'sbm-secret-input-text',
				type: 'password',
				placeholder: isLinked ? t('secrets.keyReplacePh') : t('secrets.keyPh')
			});

			// Bouton Afficher/Masquer le mot de passe
			const toggleShowBtn = inputWrap.createEl('button', { cls: 'sbm-secret-toggle-visibility-btn' });
			setIcon(toggleShowBtn, 'eye');
			toggleShowBtn.title = t('secrets.toggle');
			toggleShowBtn.addEventListener('click', (e) => {
				e.preventDefault();
				if (keyInput.type === 'password') {
					keyInput.type = 'text';
					setIcon(toggleShowBtn, 'eye-off');
				} else {
					keyInput.type = 'password';
					setIcon(toggleShowBtn, 'eye');
				}
			});

			// Boutons d'actions
			const actionsRow = formArea.createDiv({ cls: 'sbm-secret-actions-row' });

			// Bouton Enregistrer
			const saveBtn = actionsRow.createEl('button', {
				cls: 'sbm-secret-btn mod-cta',
				text: isLinked ? t('secrets.update') : t('secrets.saveLink')
			});

			saveBtn.addEventListener('click', asyncHandler(async () => {
				const keyValue = keyInput.value.trim();
				if (!keyValue && !isLinked) {
					new Notice(t('secrets.paste', { provider: provider.name }));
					return;
				}

				if (provider.id === 'infomaniak' && prodInput && prodInput.value.trim()) {
					this.plugin.settings.infomaniakProductId = prodInput.value.trim();
				}

				if (keyValue) {
					const secretIdToUse = currentSecretId || provider.defaultSecretId;
					secretStorage.setSecret(secretIdToUse, keyValue);
					provider.setSecretId(this.plugin, secretIdToUse);

					if (provider.id === 'infomaniak') {
						saveBtn.disabled = true;
						saveBtn.setText(t('secrets.testing'));
						const check = await InfomaniakService.testConnection(keyValue, this.plugin.settings.llmProvider === 'infomaniak' ? this.plugin.settings.llmEndpoint : undefined);
						if (check.success && check.productId) {
							this.plugin.settings.infomaniakProductId = check.productId;
							new Notice(t('secrets.infomaniakOk', { id: check.productId ?? '' }));
						} else if (!this.plugin.settings.infomaniakProductId) {
							new Notice(t('secrets.infomaniakFail', { error: check.error || t('secrets.detectFailed') }));
						} else {
							new Notice(t('secrets.savedInfomaniak', { id: secretIdToUse }));
						}
					} else {
						new Notice(t('secrets.saved', { provider: provider.name, id: secretIdToUse }));
					}

					await this.plugin.saveSettings();
				} else if (provider.id === 'infomaniak') {
					await this.plugin.saveSettings();
					new Notice(t('secrets.infomaniakSaved'));
				}

				void this.onOpen();
			}));

			// Bouton Délier
			if (isLinked) {
				const unlinkBtn = actionsRow.createEl('button', {
					cls: 'sbm-secret-btn mod-warning',
					text: t('secrets.unlink')
				});
				unlinkBtn.addEventListener('click', asyncHandler(async () => {
					provider.setSecretId(this.plugin, undefined);
					await this.plugin.saveSettings();
					new Notice(t('secrets.unlinked', { provider: provider.name }));
					void this.onOpen();
				}));
			}

			// Menu déroulant pour lier un secret existant du trousseau Obsidian si disponible
			if (keyringSecrets.length > 0) {
				const keyringRow = formArea.createDiv({ cls: 'sbm-secret-keyring-row' });
				keyringRow.createSpan({ cls: 'sbm-keyring-label', text: t('secrets.orLink') });
				const keyringSelect = keyringRow.createEl('select', { cls: 'dropdown sbm-keyring-select' });
				keyringSelect.createEl('option', { value: '', text: t('secrets.pick') });
				keyringSecrets.forEach(sec => {
					const opt = keyringSelect.createEl('option', { value: sec, text: sec });
					if (sec === currentSecretId) opt.selected = true;
				});

				keyringSelect.addEventListener('change', asyncHandler(async () => {
					const selectedSec = keyringSelect.value;
					if (selectedSec) {
						provider.setSecretId(this.plugin, selectedSec);
						if (provider.id === 'infomaniak' && prodInput) {
							this.plugin.settings.infomaniakProductId = prodInput.value.trim() || undefined;
						}
						await this.plugin.saveSettings();
						new Notice(t('secrets.linkedProvider', { id: selectedSec, provider: provider.name }));
						void this.onOpen();
					}
				}));
			}
		}

		// Bouton Fermer en bas
		const footerEl = contentEl.createDiv({ cls: 'sbm-secrets-modal-footer' });
		const closeBtn = footerEl.createEl('button', { cls: 'sbm-secrets-close-btn mod-cta', text: t('secrets.finish') });
		closeBtn.addEventListener('click', () => {
			this.close();
		});
	}

	onClose(): void {
		const { contentEl } = this;
		contentEl.empty();
		if (this.onCloseCallback) {
			this.onCloseCallback();
		}
	}
}
