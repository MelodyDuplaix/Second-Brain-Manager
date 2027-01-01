import { t } from '../i18n';
import { App, Modal, Platform, setIcon } from 'obsidian';
import type SecondBrainPlugin from '../main';
import type { LLMProvider } from '../models/llm';
import { ModelDiscoveryService, ModelOption } from '../services/modelDiscoveryService';
import {
	ModelCatalog, ModelChoice, PROVIDERS, PickerRow, PickerSection, ProviderInfo,
	applyModelChoice, canonicalProvider, endpointFor, modelLabel, pickerSections, providerInfo, rememberModels, sameChoice
} from '../services/modelChoice';
import { SecretsManagementModal } from './secretsManagementModal';

/** Listes déjà obtenues, gardées d'une ouverture à l'autre : affichées tout de suite, actualisées ensuite. */
const catalogs = new Map<LLMProvider, ModelCatalog>();
/** Au-delà, le fournisseur est tenu pour muet (serveur local éteint derrière une adresse du réseau). */
const LOAD_TIMEOUT_MS = 12000;

interface PickerOptions {
	/** Modèle utilisé là où s'ouvre le sélecteur ; celui des réglages par défaut */
	current?: ModelChoice;
	/** Faux : le choix ne vaut que pour l'appelant, le modèle des réglages ne change pas */
	saveToSettings?: boolean;
}

/**
 * Choix du fournisseur et du modèle dans une seule fenêtre : les fournisseurs en haut, leurs modèles dessous.
 * Les modèles récents viennent en premier, et la recherche porte sur tous les fournisseurs configurés.
 */
export class ModelPickerModal extends Modal {
	private provider: LLMProvider;
	private readonly current: ModelChoice;
	private readonly saveToSettings: boolean;
	private showRecent = true;
	private query = '';
	/** Fournisseurs dont la clé est liée */
	private keys = new Map<LLMProvider, string>();
	private keysRead = false;
	private loading = new Set<LLMProvider>();
	private rows: Array<{ row: PickerRow; el: HTMLElement }> = [];
	private cursor = 0;
	private closed = false;

	private inputEl!: HTMLInputElement;
	private providersEl!: HTMLElement;
	private listEl!: HTMLElement;

	constructor(app: App, private plugin: SecondBrainPlugin, private onSelected: (choice: ModelChoice) => void, options: PickerOptions = {}) {
		super(app);
		const { llmProvider, llmModel } = plugin.settings;
		this.current = options.current ?? { provider: llmProvider, model: llmModel };
		this.saveToSettings = options.saveToSettings ?? true;
		this.provider = canonicalProvider(this.current.provider);
	}

	onOpen(): void {
		const { contentEl, modalEl } = this;
		modalEl.addClass('sbm-modal', 'sbm-model-picker');
		contentEl.empty();

		this.inputEl = contentEl.createEl('input', {
			cls: 'sbm-model-picker-search',
			type: 'text',
			attr: { placeholder: t('model.search'), 'aria-label': t('model.search'), role: 'combobox', 'aria-expanded': 'true', spellcheck: 'false' }
		});
		this.inputEl.addEventListener('input', () => {
			this.query = this.inputEl.value;
			this.cursor = 0;
			this.renderList();
			this.listEl.scrollTop = 0;
		});
		this.inputEl.addEventListener('keydown', e => this.onKeydown(e));

		this.providersEl = contentEl.createDiv({ cls: 'sbm-model-picker-providers', attr: { role: 'group', 'aria-label': t('model.providers') } });
		this.listEl = contentEl.createDiv({ cls: 'sbm-model-picker-list', attr: { role: 'listbox', 'aria-label': t('model.models') } });

		const footer = contentEl.createDiv({ cls: 'sbm-model-picker-footer' });
		if (!Platform.isMobile) footer.createSpan({ cls: 'sbm-model-picker-hint', text: t('model.hint') });
		const keysBtn = footer.createEl('button', { cls: 'sbm-model-picker-link', text: t('model.manageKeys') });
		keysBtn.addEventListener('click', () => this.openKeys());

		this.render();
		// Sur téléphone, le clavier cacherait la liste : il ne s'ouvre qu'en touchant la recherche
		if (!Platform.isMobile) this.inputEl.focus();
		void this.loadAll();
	}

	onClose(): void {
		this.closed = true;
		this.contentEl.empty();
	}

	/** Lit les clés, puis demande leurs modèles au fournisseur affiché et à tous ceux dont la clé est liée. */
	private async loadAll(): Promise<void> {
		await Promise.all(PROVIDERS.filter(p => p.key !== 'none').map(async p => {
			const key = await this.plugin.getSecretApiKey(p.id);
			if (key) this.keys.set(p.id, key);
			else this.keys.delete(p.id);
		}));
		this.keysRead = true;
		if (this.closed) return;
		for (const p of PROVIDERS) {
			if (this.keys.has(p.id) || p.id === this.provider) void this.load(p.id);
			// Clé retirée depuis : ses modèles ne doivent plus sortir dans la recherche
			else if (p.key === 'required') catalogs.delete(p.id);
		}
		this.render();
	}

	private missingKey(p: ProviderInfo): boolean {
		return this.keysRead && p.key === 'required' && !this.keys.has(p.id);
	}

	private async load(provider: LLMProvider): Promise<void> {
		if (this.loading.has(provider) || this.missingKey(providerInfo(provider))) return;
		this.loading.add(provider);
		if (!catalogs.has(provider)) catalogs.set(provider, { status: 'loading', models: [] });
		const found = await Promise.race([
			ModelDiscoveryService.fetchLiveModels(
				provider,
				this.keys.get(provider),
				endpointFor(this.plugin.settings, provider),
				this.plugin.settings.infomaniakProductId
			),
			new Promise<ModelOption[]>(resolve => window.setTimeout(() => resolve(ModelDiscoveryService.getFallbackForProvider(provider)), LOAD_TIMEOUT_MS))
		]);
		this.loading.delete(provider);
		// Sans réponse, fetchLiveModels rend des modèles courants : utiles en ligne, trompeurs pour un serveur local
		const live = found.some(m => m.isLive);
		catalogs.set(provider, { status: live ? 'live' : 'offline', models: live || !providerInfo(provider).local ? found : [] });
		if (!this.closed) this.renderList();
	}

	private selectProvider(provider: LLMProvider): void {
		this.provider = provider;
		this.showRecent = false;
		this.cursor = 0;
		this.render();
		this.listEl.scrollTop = 0;
		if (this.keysRead) void this.load(provider);
	}

	private openKeys(provider?: LLMProvider): void {
		new SecretsManagementModal(this.app, this.plugin, () => {
			if (!this.closed) void this.loadAll();
		}, provider).open();
	}

	private onKeydown(e: KeyboardEvent): void {
		if (e.isComposing) return;
		if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
			e.preventDefault();
			if (this.rows.length === 0) return;
			const step = e.key === 'ArrowDown' ? 1 : -1;
			this.moveCursor((this.cursor + step + this.rows.length) % this.rows.length);
		} else if (e.key === 'Enter') {
			e.preventDefault();
			const target = this.rows[this.cursor];
			if (target) void this.choose(target.row);
		} else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !this.query) {
			// Champ vide : les flèches n'ont pas de texte à parcourir, elles passent d'un fournisseur à l'autre
			e.preventDefault();
			const index = PROVIDERS.findIndex(p => p.id === this.provider);
			const step = e.key === 'ArrowRight' ? 1 : -1;
			this.selectProvider(PROVIDERS[(index + step + PROVIDERS.length) % PROVIDERS.length].id);
		}
	}

	private moveCursor(index: number, scroll = true): void {
		this.cursor = index;
		this.rows.forEach(({ el }, i) => {
			el.toggleClass('is-selected', i === index);
			if (i === index && scroll) el.scrollIntoView({ block: 'nearest' });
		});
	}

	private render(): void {
		this.renderProviders();
		this.renderList();
	}

	private renderProviders(): void {
		const scroll = this.providersEl.scrollLeft;
		this.providersEl.empty();
		for (const p of PROVIDERS) {
			const active = p.id === this.provider;
			const missing = this.missingKey(p);
			const chip = this.providersEl.createEl('button', {
				cls: `sbm-model-provider-chip${active ? ' is-active' : ''}${missing ? ' is-missing-key' : ''}`,
				attr: { 'aria-pressed': String(active), type: 'button' }
			});
			setIcon(chip.createSpan({ cls: 'sbm-model-provider-icon' }), missing ? 'key' : p.icon);
			chip.createSpan({ text: p.name });
			if (missing) chip.title = t('model.needsKey', { provider: p.name });
			// Le champ garde le focus : on peut enchaîner souris et clavier
			chip.addEventListener('mousedown', e => e.preventDefault());
			chip.addEventListener('click', () => this.selectProvider(p.id));
			if (active) chip.win.requestAnimationFrame(() => chip.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
		}
		this.providersEl.scrollLeft = scroll;
	}

	private renderList(): void {
		const kept = this.rows[this.cursor]?.row;
		const scroll = this.listEl.scrollTop;
		this.listEl.empty();
		this.rows = [];
		const sections = pickerSections({
			query: this.query,
			provider: this.provider,
			current: this.current,
			recent: this.plugin.settings.recentModels ?? [],
			showRecent: this.showRecent,
			catalogs
		});
		for (const section of sections) this.renderSection(section);
		this.listEl.scrollTop = scroll;

		// Une liste qui s'actualise ne doit pas déplacer la sélection sous les doigts
		const index = this.cursor > 0 && kept ? this.rows.findIndex(({ row }) => sameChoice(row, kept) && !!row.custom === !!kept.custom) : 0;
		this.moveCursor(Math.max(0, index), false);
	}

	private renderSection(section: PickerSection): void {
		const info = section.provider ? providerInfo(section.provider) : null;
		const selected = section.provider === this.provider;
		if (section.kind !== 'custom') {
			const head = this.listEl.createDiv({ cls: 'sbm-model-picker-section' });
			head.createSpan({ text: info ? info.name : t('model.recent') });
			if (info && selected && !this.missingKey(info)) {
				const refresh = head.createEl('button', { cls: 'sbm-model-picker-refresh clickable-icon', attr: { 'aria-label': t('model.refresh'), type: 'button' } });
				setIcon(refresh, 'refresh-cw');
				refresh.toggleClass('is-loading', this.loading.has(info.id));
				refresh.addEventListener('mousedown', e => e.preventDefault());
				refresh.addEventListener('click', () => {
					void this.load(info.id);
					refresh.addClass('is-loading');
				});
			}
		}
		for (const row of section.rows) this.renderRow(row, section.kind);
		if (section.hidden > 0) {
			this.listEl.createDiv({ cls: 'sbm-model-picker-note', text: t('model.more', { count: section.hidden }) });
		}
		if (info && selected) this.renderProviderNote(info, section.rows.length);
	}

	private renderRow(row: PickerRow, kind: PickerSection['kind']): void {
		const active = !row.custom && sameChoice(row, this.current);
		const el = this.listEl.createDiv({ cls: `sbm-model-picker-row${active ? ' is-current' : ''}`, attr: { role: 'option', 'aria-selected': String(active) } });
		setIcon(el.createSpan({ cls: 'sbm-model-picker-row-icon' }), row.custom ? 'pencil' : kind === 'recent' ? 'history' : providerInfo(row.provider).icon);
		const text = el.createDiv({ cls: 'sbm-model-picker-row-text' });
		const name = row.custom ? t('model.useCustom', { name: row.model, provider: providerInfo(row.provider).name }) : modelLabel(row);
		text.createDiv({ cls: 'sbm-model-picker-row-name', text: name });
		// Nom complet quand il est raccourci, utile pour distinguer deux éditeurs
		const desc = [row.custom || name === row.model || row.model.indexOf('/') < 0 ? '' : row.model, row.desc].filter(Boolean).join(' · ');
		if (desc) text.createDiv({ cls: 'sbm-model-picker-row-desc', text: desc });
		el.title = [row.model, row.desc].filter(Boolean).join('\n');
		if (active) setIcon(el.createSpan({ cls: 'sbm-model-picker-row-check' }), 'check');

		const index = this.rows.push({ row, el }) - 1;
		el.addEventListener('mousemove', () => {
			if (this.cursor !== index) this.moveCursor(index, false);
		});
		el.addEventListener('mousedown', e => e.preventDefault());
		el.addEventListener('click', () => void this.choose(row));
	}

	/** Sous les modèles du fournisseur affiché : chargement, clé manquante ou serveur muet, avec de quoi y remédier. */
	private renderProviderNote(info: ProviderInfo, shown: number): void {
		const status = catalogs.get(info.id)?.status;
		let text = '';
		let canRetry = false;
		if (this.missingKey(info)) text = t('model.needsKey', { provider: info.name });
		else if (!status || status === 'loading') text = t('model.loading');
		else if (status === 'offline') {
			text = t(info.local ? 'model.localOffline' : 'model.offline', { provider: info.name, url: endpointFor(this.plugin.settings, info.id) });
			canRetry = true;
		} else if (shown === 0) text = t('model.noMatch', { provider: info.name });
		if (!text) return;

		const note = this.listEl.createDiv({ cls: 'sbm-model-picker-note' });
		note.createDiv({ text });
		const actions = note.createDiv({ cls: 'sbm-model-picker-note-actions' });
		if (canRetry) {
			const retry = actions.createEl('button', { text: t('common.retry') });
			retry.addEventListener('click', () => {
				catalogs.delete(info.id);
				void this.load(info.id);
				this.renderList();
			});
		}
		if (this.missingKey(info) || (canRetry && info.key !== 'none')) {
			const key = actions.createEl('button', { text: t('model.setKey'), cls: this.missingKey(info) ? 'mod-cta' : '' });
			key.addEventListener('click', () => this.openKeys(info.id));
		}
	}

	private async choose(row: PickerRow): Promise<void> {
		const choice: ModelChoice = { provider: row.provider, model: row.model };
		const { settings } = this.plugin;
		if (this.saveToSettings) applyModelChoice(settings, choice);
		else settings.recentModels = rememberModels(settings.recentModels, choice, this.current);
		this.close();
		this.onSelected(choice);
		await this.plugin.saveSettings();
	}
}
