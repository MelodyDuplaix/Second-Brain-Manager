import { t } from '../i18n';
import { App, Editor, FuzzyMatch, FuzzySuggestModal, MarkdownView, Platform, setIcon } from 'obsidian';
import type { ConfiguredPrompt } from '../models/prompt';
import type SecondBrainPlugin from '../main';
import { defaultDestinationLabel, editorContextInfo, promptBlocker, runPrompt } from '../services/prompts/promptRunner';

/**
 * Lanceur des actions IA : ne montre que les actions applicables ici (sélection, ligne de
 * tâche, dossier, tag). Maj+Entrée force l'aperçu d'une action réglée en mode direct.
 */
export class PromptLauncherModal extends FuzzySuggestModal<ConfiguredPrompt> {
	constructor(app: App, private plugin: SecondBrainPlugin, private editor: Editor, private view: MarkdownView) {
		super(app);
		this.modalEl.addClass('sbm-modal');
		this.setPlaceholder(t('launcher.placeholder'));
		if (!Platform.isMobile) {
			this.setInstructions([
				{ command: '↵', purpose: t('launcher.run') },
				{ command: '⇧ ↵', purpose: t('launcher.runPreview') },
				{ command: t('picker.esc'), purpose: t('picker.close') }
			]);
		}
		this.scope.register(['Shift'], 'Enter', (evt: KeyboardEvent) => {
			(this as unknown as { chooser?: { useSelectedItem(e: KeyboardEvent): void } }).chooser?.useSelectedItem(evt);
			return false;
		});
	}

	getItems(): ConfiguredPrompt[] {
		const info = editorContextInfo(this.app, this.editor, this.view.file ?? null);
		return this.plugin.getPrompts().filter(p => p.enabled && !promptBlocker(p, info));
	}

	getItemText(item: ConfiguredPrompt): string {
		return `${item.name} ${item.description ?? ''}`;
	}

	renderSuggestion(match: FuzzyMatch<ConfiguredPrompt>, el: HTMLElement): void {
		const prompt = match.item;
		el.addClass('sbm-launcher-item');
		setIcon(el.createSpan({ cls: 'sbm-launcher-icon' }), prompt.icon || 'sparkles');
		const text = el.createDiv({ cls: 'sbm-launcher-text' });
		text.createDiv({ cls: 'sbm-launcher-name', text: prompt.name });
		const meta = text.createDiv({ cls: 'sbm-launcher-meta' });
		meta.createSpan({ text: `→ ${defaultDestinationLabel(prompt, this.editor)}` });
		if (prompt.applyMode === 'direct') meta.createSpan({ cls: 'sbm-launcher-direct', text: t('launcher.direct') });
	}

	onChooseItem(item: ConfiguredPrompt, evt: MouseEvent | KeyboardEvent): void {
		void runPrompt(this.plugin, item, this.editor, this.view, { forcePreview: evt.shiftKey });
	}
}
