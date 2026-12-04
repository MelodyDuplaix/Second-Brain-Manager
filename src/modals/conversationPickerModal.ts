import { App, FuzzyMatch, FuzzySuggestModal, Platform, TFile, normalizePath, setIcon } from 'obsidian';
import { CONVERSATION_TYPE } from '../services/chatTranscript';

/** Notes de conversation : propriété `type: conversation-ia`, ou rangées dans le dossier du chat. */
export function conversationFiles(app: App, folder: string): TFile[] {
	const dir = normalizePath(folder || '');
	return app.vault.getMarkdownFiles()
		.filter(f => {
			const type = app.metadataCache.getFileCache(f)?.frontmatter?.type as unknown;
			return type === CONVERSATION_TYPE || (!!dir && dir !== '/' && f.path.startsWith(`${dir}/`));
		})
		.sort((a, b) => b.stat.mtime - a.stat.mtime);
}

function relativeDate(mtime: number): string {
	const d = new Date(mtime);
	const today = new Date();
	const days = Math.floor((new Date(today.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 86400000);
	const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
	if (days === 0) return `aujourd'hui ${time}`;
	if (days === 1) return `hier ${time}`;
	return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
}

/** Choix d'une conversation sauvegardée, la plus récente en premier. */
export class ConversationPickerModal extends FuzzySuggestModal<TFile> {
	constructor(app: App, private folder: string, private onChoose: (file: TFile) => void) {
		super(app);
		this.setPlaceholder('Charger une conversation sauvegardée…');
		this.emptyStateText = 'Aucune conversation sauvegardée pour l\'instant.';
		if (!Platform.isMobile) {
			this.setInstructions([
				{ command: '↵', purpose: 'charger' },
				{ command: 'échap', purpose: 'fermer' }
			]);
		}
	}

	private title(file: TFile): string {
		const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
		return typeof fm?.titre === 'string' && fm.titre.trim() ? fm.titre : file.basename;
	}

	getItems(): TFile[] {
		return conversationFiles(this.app, this.folder);
	}

	getItemText(file: TFile): string {
		return `${this.title(file)} ${file.basename}`;
	}

	renderSuggestion(match: FuzzyMatch<TFile>, el: HTMLElement): void {
		const file = match.item;
		el.addClass('sbm-launcher-item');
		setIcon(el.createSpan({ cls: 'sbm-launcher-icon' }), 'messages-square');
		const text = el.createDiv({ cls: 'sbm-launcher-text' });
		text.createDiv({ cls: 'sbm-launcher-name', text: this.title(file) });
		const meta = text.createDiv({ cls: 'sbm-launcher-meta' });
		const count = this.app.metadataCache.getFileCache(file)?.frontmatter?.messages as unknown;
		meta.createSpan({ text: relativeDate(file.stat.mtime) });
		if (typeof count === 'number') meta.createSpan({ text: `${count} message${count > 1 ? 's' : ''}` });
	}

	onChooseItem(file: TFile): void {
		this.onChoose(file);
	}
}
