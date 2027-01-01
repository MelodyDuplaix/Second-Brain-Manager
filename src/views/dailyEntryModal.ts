import { t } from '../i18n';
import { App, Modal, Notice } from 'obsidian';
import { formatStart, parseClock } from '../services/dailyEntriesService';
import { LinkTagSuggest } from '../suggesters/linkTagSuggest';
import { addFormFooter, addFormSource } from './formParts';

export interface DailyEntryDraft {
	date: string;
	start: number;
	end: number | null;
	text: string;
	/** Création seulement : la ligne reçoit une case à cocher (tâche horodatée) */
	task?: boolean;
}

export interface DailyEntryModalOptions {
	title: string;
	draft: DailyEntryDraft;
	/** Note de l'entrée (affichée sous le titre) */
	fileLabel?: string;
	/** Chemin et ligne exacts, en infobulle */
	fileTitle?: string;
	/** Chemin de la note quotidienne : liens [[…]] proposés au plus court depuis cette note */
	sourcePath?: string;
	onSubmit: (draft: DailyEntryDraft) => unknown;
	onDelete?: () => unknown;
	onOpenNote?: () => void;
}

/** Saisie d'une entrée horodatée de note quotidienne (création ou modification). */
export class DailyEntryModal extends Modal {
	private suggest: LinkTagSuggest | null = null;

	constructor(app: App, private opts: DailyEntryModalOptions) {
		super(app);
		this.modalEl.addClass('sbm-modal', 'sbm-form-modal');
	}

	onOpen(): void {
		const { contentEl, opts } = this;
		contentEl.empty();
		contentEl.addClass('sbm-entry-modal');
		this.titleEl.setText(opts.title);
		if (opts.fileLabel) {
			addFormSource(contentEl, {
				icon: 'file-text',
				text: opts.fileLabel,
				title: opts.fileTitle,
				action: opts.onOpenNote && {
					text: t('entry.openNote'),
					onClick: () => {
						this.close();
						opts.onOpenNote?.();
					}
				}
			});
		}

		const form = contentEl.createEl('form', { cls: 'sbm-entry-form' });

		const textRow = form.createDiv({ cls: 'sbm-entry-field is-wide' });
		textRow.createEl('label', { text: t('entry.text') });
		const text = textRow.createEl('input', { type: 'text', value: opts.draft.text });
		text.placeholder = t('entry.placeholder');
		// Autocomplétion : [[ propose les notes, # propose les tags du coffre
		const suggest = new LinkTagSuggest(this.app, text, opts.sourcePath || '');
		this.suggest = suggest;

		const row = form.createDiv({ cls: 'sbm-entry-row' });
		const dateField = row.createDiv({ cls: 'sbm-entry-field' });
		dateField.createEl('label', { text: t('gcal.day') });
		const date = dateField.createEl('input', { type: 'date', value: opts.draft.date });

		const startField = row.createDiv({ cls: 'sbm-entry-field' });
		startField.createEl('label', { text: t('entry.start') });
		const start = startField.createEl('input', { type: 'time', value: formatStart(opts.draft.start) });

		const endField = row.createDiv({ cls: 'sbm-entry-field' });
		const endLabel = endField.createEl('label');
		const hasEnd = endLabel.createEl('input', { type: 'checkbox' });
		hasEnd.checked = opts.draft.end !== null;
		endLabel.appendText(t('entry.end'));
		const end = endField.createEl('input', { type: 'time', value: formatStart(opts.draft.end ?? opts.draft.start + 60) });
		end.disabled = !hasEnd.checked;
		hasEnd.addEventListener('change', () => {
			end.disabled = !hasEnd.checked;
			if (hasEnd.checked) end.focus();
		});

		const saveBtn = addFormFooter(form, {
			submit: t('common.save'),
			onCancel: () => this.close(),
			onDelete: opts.onDelete && (() => {
				this.close();
				void opts.onDelete?.();
			})
		});
		saveBtn.title = t('entry.saveKey');

		let saved = false;
		const save = () => {
			if (saved) return;
			const value = text.value.trim();
			if (!value) {
				new Notice(t('entry.empty'));
				text.focus();
				return;
			}
			const s = parseClock(start.value);
			if (s === null || !/^\d{4}-\d{2}-\d{2}$/.test(date.value)) {
				new Notice(t('entry.badTime'));
				return;
			}
			const en = hasEnd.checked ? parseClock(end.value) : null;
			saved = true;
			this.close();
			void opts.onSubmit({ date: date.value, start: s, end: en, text: value, task: opts.draft.task });
		};

		form.addEventListener('submit', (e) => {
			e.preventDefault();
			// Entrée sert à choisir une suggestion, pas à enregistrer
			if (suggest.isBusy()) return;
			save();
		});

		// Entrée enregistre depuis n'importe quel champ ; Ctrl/Cmd+Entrée enregistre même suggestions ouvertes
		form.addEventListener('keydown', (e: KeyboardEvent) => {
			if (e.key !== 'Enter' || e.isComposing) return;
			const mod = e.ctrlKey || e.metaKey;
			// Entrée sur un bouton déclenche ce bouton ; pendant les suggestions, elle en choisit une
			if (!mod && ((e.target as HTMLElement | null)?.tagName === 'BUTTON' || suggest.isBusy())) return;
			e.preventDefault();
			e.stopPropagation();
			suggest.close();
			save();
		}, true);
		const saveFromScope = (force: boolean) => {
			if (!force && suggest.isBusy()) return true;
			suggest.close();
			save();
			return false;
		};
		this.scope.register([], 'Enter', () => saveFromScope(false));
		this.scope.register(['Mod'], 'Enter', () => saveFromScope(true));

		window.setTimeout(() => {
			text.focus();
			text.setSelectionRange(text.value.length, text.value.length);
		}, 30);
	}

	onClose(): void {
		this.suggest?.close();
		this.suggest = null;
		this.contentEl.empty();
	}
}
