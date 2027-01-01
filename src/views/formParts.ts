/**
 * Parties communes des fenêtres de saisie du calendrier (entrée, événement, tâche) : d'où vient
 * l'élément, en tête, et les boutons du bas. Une seule présentation pour les trois.
 */
import { t } from '../i18n';
import { setIcon } from 'obsidian';

/** Ligne sous le titre : l'origine de l'élément et, si besoin, un bouton à droite. */
export function addFormSource(
	container: HTMLElement,
	source: { icon: string; text: string; title?: string; action?: { text: string; onClick: () => void } }
): void {
	const row = container.createDiv({ cls: 'sbm-form-source' });
	setIcon(row.createSpan({ cls: 'sbm-form-source-icon' }), source.icon);
	const text = row.createSpan({ cls: 'sbm-form-source-text', text: source.text });
	if (source.title) text.title = source.title;
	if (!source.action) return;
	const { text: label, onClick } = source.action;
	row.createEl('button', { type: 'button', cls: 'sbm-form-source-btn', text: label }).addEventListener('click', onClick);
}

/** Bas de fenêtre : supprimer à gauche, annuler et enregistrer à droite. Renvoie le bouton d'envoi. */
export function addFormFooter(
	form: HTMLElement,
	opts: { submit: string; onCancel: () => void; onDelete?: () => void }
): HTMLButtonElement {
	const row = form.createDiv({ cls: 'sbm-form-footer' });
	if (opts.onDelete) {
		const del = row.createEl('button', { type: 'button', cls: 'sbm-form-delete' });
		setIcon(del.createSpan({ cls: 'sbm-form-delete-icon' }), 'trash-2');
		del.createSpan({ text: t('common.delete') });
		del.addEventListener('click', opts.onDelete);
	}
	row.createEl('button', { type: 'button', cls: 'sbm-form-cancel', text: t('common.cancel') }).addEventListener('click', opts.onCancel);
	return row.createEl('button', { type: 'submit', cls: 'mod-cta', text: opts.submit });
}
