import { t } from '../i18n';
import { App, Modal, Platform, SuggestModal } from 'obsidian';

/**
 * Petites fenêtres de saisie des actions IA, sous forme de promesses : `null` si l'utilisateur
 * ferme la fenêtre sans valider.
 */

class TextInputModal extends Modal {
	private done = false;
	constructor(
		app: App,
		private opts: { title: string; placeholder?: string; value?: string; multiline?: boolean; cta?: string },
		private resolve: (value: string | null) => void
	) {
		super(app);
		this.modalEl.addClass('sbm-modal');
	}

	onOpen(): void {
		const { contentEl } = this;
		this.modalEl.addClass('sbm-prompt-input-modal');
		this.titleEl?.setText?.(this.opts.title);
		const field = this.opts.multiline
			? contentEl.createEl('textarea', { cls: 'sbm-prompt-input-field', attr: { rows: '4', placeholder: this.opts.placeholder ?? '' } })
			: contentEl.createEl('input', { cls: 'sbm-prompt-input-field', attr: { type: 'text', placeholder: this.opts.placeholder ?? '' } });
		field.value = this.opts.value ?? '';
		const footer = contentEl.createDiv({ cls: 'sbm-prompt-input-footer' });
		const ok = footer.createEl('button', { cls: 'mod-cta', text: this.opts.cta ?? t('common.ok') });
		const submit = () => {
			const v = field.value.trim();
			if (!v) return;
			this.done = true;
			this.resolve(v);
			this.close();
		};
		ok.addEventListener('click', submit);
		(field as HTMLElement).addEventListener('keydown', (e: KeyboardEvent) => {
			if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
				e.preventDefault();
				submit();
			}
		});
		window.setTimeout(() => field.focus(), 10);
	}

	onClose(): void {
		this.contentEl.empty();
		if (!this.done) this.resolve(null);
	}
}

/** Demande un texte (une question posée au lancement d'un prompt, par exemple). */
export function askText(app: App, opts: { title: string; placeholder?: string; value?: string; multiline?: boolean; cta?: string }): Promise<string | null> {
	return new Promise(resolve => new TextInputModal(app, opts, resolve).open());
}

interface PickItem {
	value: string;
	label: string;
	create?: boolean;
}

class PickOrCreateModal extends SuggestModal<PickItem> {
	private chosen = false;
	constructor(
		app: App,
		private opts: { placeholder: string; items: string[]; createLabel?: (query: string) => string },
		private resolve: (value: string | null) => void
	) {
		super(app);
		this.modalEl.addClass('sbm-modal');
		this.setPlaceholder(opts.placeholder);
	}

	getSuggestions(query: string): PickItem[] {
		const q = query.trim().toLowerCase();
		const matches: PickItem[] = this.opts.items
			.filter(i => !q || i.toLowerCase().includes(q))
			.map(i => ({ value: i, label: i }));
		if (q && this.opts.createLabel && !this.opts.items.some(i => i.toLowerCase() === q)) {
			matches.push({ value: query.trim(), label: this.opts.createLabel(query.trim()), create: true });
		}
		return matches;
	}

	renderSuggestion(item: PickItem, el: HTMLElement): void {
		el.setText(item.label);
		if (item.create) el.addClass('sbm-pick-create');
	}

	onChooseSuggestion(item: PickItem): void {
		this.chosen = true;
		this.resolve(item.value);
	}

	onClose(): void {
		// Obsidian ferme la fenêtre avant d'appeler onChooseSuggestion : on attend un tour.
		window.setTimeout(() => {
			if (!this.chosen) this.resolve(null);
		}, 0);
	}
}

/** Choisit une valeur dans une liste, ou en crée une nouvelle à partir de la saisie. */
export function pickOrCreate(app: App, opts: { placeholder: string; items: string[]; createLabel?: (query: string) => string }): Promise<string | null> {
	return new Promise(resolve => new PickOrCreateModal(app, opts, resolve).open());
}

/** Vrai sur téléphone ou tablette : les fenêtres passent en panneau bas, sans raccourcis. */
export function isTouchLayout(): boolean {
	return Platform.isMobile;
}
