import { setIcon } from 'obsidian';
import type { ConfiguredPrompt } from '../models/prompt';

/** Commande « / » proposée dans le chat. */
export interface SlashItem {
	/** Texte inséré après « / ». */
	name: string;
	icon: string;
	detail: string;
	prompt?: ConfiguredPrompt;
}

export const INCLUDE_COMMANDS = ['inclure', 'include'];

function fold(text: string): string {
	return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/**
 * Reconnaît `/Nom du prompt texte…` (casse et accents ignorés, nom le plus long d'abord).
 * `rest` est le texte à traiter, vide pour traiter la note active.
 */
export function matchSlashCommand(text: string, prompts: ConfiguredPrompt[]): { prompt: ConfiguredPrompt; rest: string } | null {
	const value = text.trimStart();
	if (!value.startsWith('/')) return null;
	const body = value.slice(1);
	const sorted = [...prompts].sort((a, b) => b.name.length - a.name.length);
	for (const prompt of sorted) {
		const name = prompt.name.trim();
		if (!name) continue;
		const head = body.slice(0, name.length);
		const next = body.charAt(name.length);
		if (fold(head) === fold(name) && (next === '' || /\s/.test(next))) {
			return { prompt, rest: body.slice(name.length).trim() };
		}
	}
	return null;
}

/** Suggestions pour le texte tapé avant le curseur, ou `null` si la liste ne doit pas s'afficher. */
export function slashSuggestions(beforeCursor: string, items: SlashItem[]): SlashItem[] | null {
	const match = /^\/([^\n]*)$/.exec(beforeCursor);
	if (!match) return null;
	const query = fold(match[1]);
	// Commande déjà complète suivie d'un espace : on laisse taper le texte.
	if (items.some(i => query.startsWith(`${fold(i.name)} `) || query.startsWith(`${fold(i.name)}\t`))) return null;
	const starts = items.filter(i => fold(i.name).startsWith(query));
	const contains = items.filter(i => !starts.includes(i) && fold(`${i.name} ${i.detail}`).includes(query));
	const list = [...starts, ...contains];
	return list.length ? list : null;
}

/**
 * Liste de suggestions « / » au-dessus de la zone de saisie du chat : flèches, Entrée/Tab,
 * Échap au clavier ; tap sur mobile. Créée dans le document de la vue (barre latérale mobile).
 */
export class SlashSuggest {
	private el: HTMLElement;
	private items: SlashItem[] = [];
	private selected = 0;

	constructor(
		parent: HTMLElement,
		private textarea: HTMLTextAreaElement,
		private source: () => SlashItem[],
		private onChoose: (item: SlashItem) => void
	) {
		this.el = parent.createDiv({ cls: 'sbm-slash-suggest' });
		this.el.hide();
	}

	get isOpen(): boolean {
		return this.items.length > 0;
	}

	/** À appeler à chaque saisie. */
	update(): void {
		const before = this.textarea.value.slice(0, this.textarea.selectionStart ?? this.textarea.value.length);
		const list = slashSuggestions(before, this.source());
		if (!list) {
			this.close();
			return;
		}
		this.items = list;
		this.selected = Math.min(this.selected, list.length - 1);
		this.render();
	}

	close(): void {
		this.items = [];
		this.selected = 0;
		this.el.empty();
		this.el.hide();
	}

	/** Gère la touche si la liste est ouverte ; `true` si elle l'a consommée. */
	handleKey(e: KeyboardEvent): boolean {
		if (!this.isOpen) return false;
		if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
			const delta = e.key === 'ArrowDown' ? 1 : -1;
			this.selected = (this.selected + delta + this.items.length) % this.items.length;
			this.render();
		} else if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
			this.choose(this.items[this.selected]);
		} else if (e.key === 'Escape') {
			this.close();
		} else {
			return false;
		}
		e.preventDefault();
		e.stopPropagation();
		return true;
	}

	private choose(item: SlashItem): void {
		this.close();
		this.onChoose(item);
	}

	private render(): void {
		this.el.empty();
		this.el.show();
		this.items.forEach((item, idx) => {
			const row = this.el.createDiv({ cls: 'sbm-slash-item' });
			if (idx === this.selected) row.addClass('is-selected');
			setIcon(row.createSpan({ cls: 'sbm-slash-icon' }), item.icon);
			const text = row.createDiv({ cls: 'sbm-slash-text' });
			text.createSpan({ cls: 'sbm-slash-name', text: `/${item.name}` });
			if (item.detail) text.createSpan({ cls: 'sbm-slash-detail', text: item.detail });
			// mousedown : garder le focus dans la zone de saisie.
			row.addEventListener('mousedown', e => e.preventDefault());
			row.addEventListener('click', () => this.choose(item));
			row.addEventListener('mousemove', () => {
				if (this.selected === idx) return;
				this.selected = idx;
				this.el.querySelectorAll('.sbm-slash-item').forEach((r, i) => r.toggleClass('is-selected', i === idx));
			});
		});
		(this.el.children[this.selected] as HTMLElement | undefined)?.scrollIntoView({ block: 'nearest' });
	}
}
