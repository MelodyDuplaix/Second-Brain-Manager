import { t } from '../i18n';
import { App, Notice, normalizePath, TFile, TFolder, setIcon } from 'obsidian';
import {
	ActionProposal,
	ActionResult,
	UpdateTaskActionProposal,
	MoveNoteActionProposal,
	RenameNoteActionProposal,
	EditNoteActionProposal
} from '../models/actions';
import { ActionExecutor } from '../services/actionExecutor';
import { TaskCardWidget } from './taskCardWidget';
import { FolderSuggest } from '../suggesters/folderSuggest';
import { FileSuggest } from '../suggesters/fileSuggest';
import { TaskPriority } from '../models/task';
import { MatrixQuadrant, MatrixFeature } from '../adapters/matrixAdapter';

import { asyncHandler } from '../utils/asyncHandler';
export class ActionPreviewWidget {
	public static render(
		containerEl: HTMLElement,
		proposals: ActionProposal[],
		executor: ActionExecutor,
		app?: App,
		onExecuted?: (results: ActionResult[]) => void
	): HTMLElement {
		const widgetEl = containerEl.createDiv({ cls: 'sbm-action-preview-card' });

		// Sauvegarde des propositions initiales pour pouvoir réinitialiser individuellement
		const initialProposalsMap = new Map<string, string>();
		proposals.forEach(p => {
			initialProposalsMap.set(p.id, JSON.stringify(p));
		});

		// En-tête de la carte d'actions
		const headerEl = widgetEl.createDiv({ cls: 'sbm-preview-header' });
		const titleRow = headerEl.createDiv({ cls: 'sbm-preview-title-row' });

		const titleEl = titleRow.createEl('h4', {
			text: t('preview.title', { count: proposals.length }),
			cls: 'sbm-preview-title'
		});

		// Boutons d'aide à la sélection rapide
		if (proposals.length > 1) {
			const selectToggles = titleRow.createDiv({ cls: 'sbm-preview-select-toggles' });
			const checkAllBtn = selectToggles.createEl('button', { cls: 'sbm-preview-toggle-btn', text: t('preview.checkAll') });
			const uncheckAllBtn = selectToggles.createEl('button', { cls: 'sbm-preview-toggle-btn', text: t('preview.uncheckAll') });

			checkAllBtn.addEventListener('click', (e) => {
				e.preventDefault();
				proposals.forEach(p => p.selected = true);
				rowMap.forEach(({ rowEl, checkbox }) => {
					checkbox.checked = true;
					rowEl.removeClass('is-deselected');
				});
			});

			uncheckAllBtn.addEventListener('click', (e) => {
				e.preventDefault();
				proposals.forEach(p => p.selected = false);
				rowMap.forEach(({ rowEl, checkbox }) => {
					checkbox.checked = false;
					rowEl.addClass('is-deselected');
				});
			});
		}

		const listEl = widgetEl.createDiv({ cls: 'sbm-preview-list' });
		const rowMap = new Map<string, { rowEl: HTMLElement; checkbox: HTMLInputElement }>();

		proposals.forEach(prop => {
			const itemRow = listEl.createDiv({ cls: 'sbm-preview-item' });

			const checkboxWrap = itemRow.createDiv({ cls: 'sbm-preview-checkbox-wrap' });
			const checkbox = checkboxWrap.createEl('input', { type: 'checkbox' });
			checkbox.checked = prop.selected;

			checkbox.addEventListener('change', () => {
				prop.selected = checkbox.checked;
				itemRow.toggleClass('is-deselected', !checkbox.checked);
			});

			const itemContent = itemRow.createDiv({ cls: 'sbm-preview-item-content' });

			// A. En-tête de l'item : Badges d'actions combinées + Titre + Fichier source + Bouton ouvrir
			const itemHeader = itemContent.createDiv({ cls: 'sbm-preview-item-header' });
			const badgesContainer = itemHeader.createSpan({ cls: 'sbm-preview-badge-container' });
			this.renderActionTypeBadges(badgesContainer, prop);

			// Extraction du titre et du nom de fichier
			const getTitleAndLine = () => {
				let title = '';
				let line = 0;
				if (prop.type === 'update_task') {
					const upProp = prop;
					title = upProp.taskTitle || upProp.diff?.taskTitle || prop.description;
					line = upProp.lineNumber;
				} else if (prop.type === 'create_task') {
					title = (prop).taskTitle;
				} else if (prop.type === 'move_note' || prop.type === 'rename_note') {
					const fn = prop.targetPath.split('/').pop()?.replace(/\.md$/, '') || prop.targetPath;
					title = prop.description || t('preview.noteLabel', { name: fn });
				} else {
					title = prop.description;
				}
				return { title, line };
			};

			const { title: initialTaskTitle, line: initialLineNumber } = getTitleAndLine();

			const openTaskLocation = async (targetLine?: number) => {
				if (!app) return;
				const normalized = normalizePath(prop.targetPath);
				const file = app.vault.getFileByPath(normalized) || app.vault.getAbstractFileByPath(normalized);
				if (file instanceof TFile) {
					const leaf = app.workspace.getLeaf(false);
					if (leaf) {
						const l = targetLine !== undefined ? targetLine : initialLineNumber;
						await leaf.openFile(file, { eState: { line: Math.max(0, l - 1) } });
					}
				} else {
					new Notice(t('preview.fileMissing', { path: prop.targetPath }));
				}
			};

			const titleSpan = itemHeader.createSpan({ cls: 'sbm-preview-task-title', text: initialTaskTitle });
			titleSpan.title = t('preview.openAt', { path: prop.targetPath, line: initialLineNumber ? t('preview.atLine', { line: initialLineNumber }) : '' });
			titleSpan.addEventListener('click', asyncHandler(async (e) => {
				e.stopPropagation();
				await openTaskLocation();
			}));

			const fileBasename = prop.targetPath.replace(/\.md$/, '').split('/').pop() || prop.targetPath;
			const filePill = itemHeader.createSpan({
				cls: 'sbm-preview-file-pill',
				text: `📁 [[${fileBasename}]]${initialLineNumber ? ` : L${initialLineNumber}` : ''}`
			});
			filePill.title = t('preview.openAt', { path: prop.targetPath, line: initialLineNumber ? t('preview.atLine', { line: initialLineNumber }) : '' });
			filePill.addEventListener('click', asyncHandler(async (e) => {
				e.stopPropagation();
				await openTaskLocation();
			}));

			// Bouton direct pour ouvrir la note source
			const openFileIconBtn = itemHeader.createEl('button', { cls: 'sbm-preview-open-file-btn' });
			setIcon(openFileIconBtn, 'external-link');
			openFileIconBtn.title = t('preview.openInEditor');
			openFileIconBtn.addEventListener('click', asyncHandler(async (e) => {
				e.stopPropagation();
				await openTaskLocation();
			}));

			// B. Ligne des Diffs & Métadonnées comparées
			const diffsRow = itemContent.createDiv({ cls: 'sbm-preview-diffs-row' });
			this.renderDiffsRow(diffsRow, prop);

			// C. Raison / Explication de l'IA
			const reasonText = (prop as UpdateTaskActionProposal).reason || (prop as UpdateTaskActionProposal).diff?.reason || (prop.description !== initialTaskTitle ? prop.description : '');
			if (reasonText && !reasonText.startsWith('Action sur') && !reasonText.startsWith('Modifier la')) {
				const reasonEl = itemContent.createDiv({ cls: 'sbm-preview-reason-box' });
				reasonEl.createSpan({ text: '💡 ' });
				reasonEl.createSpan({ text: reasonText });
			}

			// D. Barre de boutons rapides & Tiroir multi-actions combinées
			const quickBar = itemContent.createDiv({ cls: 'sbm-preview-quick-bar' });
			const editDrawer = itemContent.createDiv({ cls: 'sbm-preview-edit-drawer is-collapsed' });

			const updateUI = () => {
				prop.selected = true;
				checkbox.checked = true;
				itemRow.removeClass('is-deselected');
				this.renderActionTypeBadges(badgesContainer, prop);
				this.renderDiffsRow(diffsRow, prop);
				const currentInfo = getTitleAndLine();
				titleSpan.setText(currentInfo.title);
			};

			this.renderQuickButtons(
				quickBar,
				prop,
				editDrawer,
				updateUI,
				executor,
				itemRow,
				proposals,
				titleEl,
				app
			);

			// E. Tiroir de personnalisation multi-actions simultanées
			this.renderMultiActionEditDrawer(
				editDrawer,
				prop,
				initialProposalsMap.get(prop.id) || JSON.stringify(prop),
				updateUI,
				app
			);

			rowMap.set(prop.id, { rowEl: itemRow, checkbox });
		});

		// Barre d'actions en bas
		const actionsRow = widgetEl.createDiv({ cls: 'sbm-preview-actions-row' });

		const applyBtn = actionsRow.createEl('button', {
			cls: 'sbm-preview-apply-btn mod-cta',
			text: t('preview.applySelected')
		});

		const cancelBtn = actionsRow.createEl('button', {
			cls: 'sbm-preview-cancel-btn',
			text: t('common.close')
		});

		applyBtn.addEventListener('click', asyncHandler(async () => {
			const selectedProposals = proposals.filter(p => p.selected);
			if (selectedProposals.length === 0) {
				new Notice(t('preview.noneSelected'));
				return;
			}

			applyBtn.disabled = true;
			applyBtn.setText(t('preview.applying'));

			const results = await executor.executeProposals(selectedProposals);
			const successCount = results.filter(r => r.success).length;

			new Notice(t('preview.applied', { done: successCount, total: selectedProposals.length }));

			// Rendu des résultats avec boutons directs pour ouvrir les notes créées/modifiées
			this.renderExecutionResults(widgetEl, results, selectedProposals, app, onExecuted);
		}));

		cancelBtn.addEventListener('click', () => {
			widgetEl.remove();
		});

		return widgetEl;
	}

	/**
	 * Rendu des badges d'actions combinées (affiche tous les changements actifs à la fois).
	 */
	private static renderActionTypeBadges(parentEl: HTMLElement, prop: ActionProposal): void {
		parentEl.empty();

		if (prop.type === 'update_task') {
			const up = prop;
			let hasAny = false;

			// Statut
			if (up.newStatus === 'cancelled' || up.newStatus === '-') {
				const badge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge type-cancel' });
				badge.setText(t('preview.badge.cancel'));
				hasAny = true;
			} else if (up.newStatus === 'done' || up.newStatus === 'completed' || up.newStatus === 'x') {
				const badge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge type-promote' });
				badge.setText(t('preview.badge.complete'));
				hasAny = true;
			} else if (up.newStatus === 'in_progress' || up.newStatus === 'in-progress' || up.newStatus === '/') {
				const badge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge type-postpone' });
				badge.setText(t('preview.badge.inProgress'));
				hasAny = true;
			} else if (up.newStatus === 'paused') {
				const badge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge type-pause' });
				badge.setText(t('preview.badge.paused'));
				hasAny = true;
			}

			// Échéance
			if (up.newDueDate === null) {
				const badge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge type-remove-due' });
				badge.setText(t('preview.badge.removeDate'));
				hasAny = true;
			} else if (up.newDueDate) {
				const badge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge type-postpone' });
				badge.setText(`📅 ${up.newDueDate}`);
				hasAny = true;
			}

			// Quadrant
			if (up.newMatrixQuadrant === 'q1') {
				const badge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge type-promote' });
				badge.setText(t('preview.badge.prioritize'));
				hasAny = true;
			} else if (up.newMatrixQuadrant === 'q2') {
				const badge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge type-promote' });
				badge.setText(t('preview.badge.focus'));
				hasAny = true;
			} else if (up.newMatrixQuadrant === 'q3' || up.newMatrixQuadrant === 'q4') {
				const badge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge type-demote' });
				badge.setText(`🔽 ${up.newMatrixQuadrant.toUpperCase()}`);
				hasAny = true;
			}

			// Énergie
			if (up.newEnergy !== undefined && up.newEnergy !== null) {
				const badge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge type-energy' });
				badge.setText(`⚡ ${up.newEnergy}/10`);
				hasAny = true;
			}

			// Priorité
			if (up.newPriority) {
				const badge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge type-promote' });
				badge.setText(`🔺 ${up.newPriority}`);
				hasAny = true;
			}

			if (!hasAny) {
				const badge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge' });
				badge.setText(t('preview.badge.editTask'));
			}
		} else if (prop.type === 'create_task') {
			const cr = prop;
			const badge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge type-create' });
			badge.setText(t('preview.badge.createTask'));
			if (cr.dueDate) {
				const dateBadge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge type-postpone' });
				dateBadge.setText(`📅 ${cr.dueDate}`);
			} else {
				const noDateBadge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge type-remove-due' });
				noDateBadge.setText(t('preview.badge.noDate'));
			}
		} else if (prop.type === 'decompose_task') {
			const badge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge type-decompose' });
			badge.setText(t('preview.badge.decompose'));
		} else if (prop.type === 'move_note' || prop.type === 'rename_note') {
			const move = prop as MoveNoteActionProposal;
			const rename = prop as RenameNoteActionProposal;
			let hasAny = false;

			if (move.destinationFolder) {
				const badge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge type-move' });
				badge.setText(t('preview.badge.moveTo', { folder: move.destinationFolder }));
				hasAny = true;
			}
			if (move.newFileName || rename.newFileName) {
				const name = move.newFileName || rename.newFileName;
				const badge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge type-rename' });
				badge.setText(t('preview.badge.rename', { name: name.replace(/\.md$/, '') }));
				hasAny = true;
			}
			if (move.targetNoteName) {
				const dirIcon = move.linkDirection === 'backward' ? '⬅️' : move.linkDirection === 'both' ? '⇄' : '➔';
				const badge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge type-link' });
				badge.setText(`🔗 ${dirIcon} [[${move.targetNoteName}]]`);
				hasAny = true;
			}
			if (move.appendContent) {
				const badge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge type-append' });
				badge.setText(t('preview.badge.addText'));
				hasAny = true;
			}

			if (!hasAny) {
				const badge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge type-move' });
				badge.setText(t('preview.badge.note'));
			}
		} else if (prop.type === 'link_notes') {
			const link = prop;
			const dirIcon = link.linkDirection === 'backward' ? '⬅️' : link.linkDirection === 'both' ? '⇄' : '➔';
			const badge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge type-link' });
			badge.setText(`🔗 ${dirIcon} [[${link.targetNoteName}]]`);
		} else if (prop.type === 'create_note') {
			const badge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge type-create-note' });
			badge.setText(t('preview.badge.createNote'));
		} else if (prop.type === 'append_to_note') {
			const badge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge type-append' });
			badge.setText(t('preview.badge.appendNote'));
		} else if (prop.type === 'edit_note') {
			const badge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge type-append' });
			badge.setText(t('preview.badge.editNote'));
		} else if (prop.type === 'create_calendar_event') {
			const calProp = prop;
			const badge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge type-create' });
			badge.setText(t('preview.badge.calendar', { date: calProp.startDate || '', time: calProp.startTime ? t('preview.atTime', { time: calProp.startTime }) : '' }));
		} else if (prop.type === 'update_calendar_event') {
			const calProp = prop;
			const badge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge type-postpone' });
			badge.setText(t('preview.badge.editCalendar', { title: calProp.title || calProp.eventId }));
		} else {
			const badge = parentEl.createSpan({ cls: 'sbm-preview-action-type-badge' });
			badge.setText(t('preview.badge.noteAction'));
		}
	}

	/**
	 * Rendu des diffs comparés pour toutes les actions actives.
	 */
	private static renderDiffsRow(diffsRow: HTMLElement, prop: ActionProposal): void {
		diffsRow.empty();

		const fileBasename = prop.targetPath.replace(/\.md$/, '').split('/').pop() || prop.targetPath;

		if (prop.type === 'update_task') {
			const upProp = prop;
			const diff = upProp.diff;

			// 1. Échéance
			if (upProp.newDueDate !== undefined || diff?.newDueDate !== undefined) {
				const oldDue = diff?.oldDueDate || t('preview.notSet');
				const newDue = upProp.newDueDate !== undefined ? upProp.newDueDate : diff?.newDueDate;
				const dueDiffPill = diffsRow.createDiv({ cls: 'sbm-preview-diff-pill' });
				dueDiffPill.createSpan({ text: '📅 ' });
				if (newDue) {
					dueDiffPill.createSpan({ text: `${oldDue} ➔ `, cls: 'sbm-diff-old' });
					dueDiffPill.createSpan({ text: `${newDue}`, cls: 'sbm-diff-new' });
				} else {
					dueDiffPill.createSpan({ text: `${oldDue} ➔ `, cls: 'sbm-diff-old' });
					dueDiffPill.createSpan({ text: t('preview.removed'), cls: 'sbm-diff-removed' });
				}
			}

			// 2. Quadrant / Matrice
			if (MatrixFeature.isEnabled() && (upProp.newMatrixQuadrant !== undefined || diff?.newQuadrant !== undefined)) {
				const oldQ = diff?.oldQuadrant ? diff.oldQuadrant.toUpperCase() : t('preview.unclassified');
				const newQ = (upProp.newMatrixQuadrant || diff?.newQuadrant || '').toUpperCase();
				if (newQ) {
					const quadPill = diffsRow.createDiv({ cls: 'sbm-preview-diff-pill' });
					quadPill.createSpan({ text: '🎯 ' });
					quadPill.createSpan({ text: `${oldQ} ➔ `, cls: 'sbm-diff-old' });
					quadPill.createSpan({ text: `#${newQ}`, cls: 'sbm-diff-new' });
				}
			}

			// 3. Priorité
			if (upProp.newPriority !== undefined || diff?.newPriority !== undefined) {
				const oldP = diff?.oldPriority || t('preview.normal');
				const newP = upProp.newPriority || diff?.newPriority || t('preview.normal');
				const prioPill = diffsRow.createDiv({ cls: 'sbm-preview-diff-pill' });
				prioPill.createSpan({ text: '🔺 ' });
				prioPill.createSpan({ text: `${oldP} ➔ `, cls: 'sbm-diff-old' });
				prioPill.createSpan({ text: `${newP}`, cls: 'sbm-diff-new' });
			}

			// 4. Énergie
			if (upProp.newEnergy !== undefined || diff?.newEnergy !== undefined) {
				const oldE = diff?.oldEnergy ? `#energie/${diff.oldEnergy}` : t('preview.notSet');
				const newE = upProp.newEnergy !== undefined ? upProp.newEnergy : diff?.newEnergy;
				if (newE !== undefined) {
					const energyPill = diffsRow.createDiv({ cls: 'sbm-preview-diff-pill' });
					energyPill.createSpan({ text: '⚡ ' });
					energyPill.createSpan({ text: `${oldE} ➔ `, cls: 'sbm-diff-old' });
					energyPill.createSpan({ text: `#energie/${newE}`, cls: 'sbm-diff-new' });
				}
			}

			// 5. Statut
			if (upProp.newStatus !== undefined || diff?.newStatus !== undefined) {
				const newS = upProp.newStatus || diff?.newStatus;
				if (newS === 'cancelled' || newS === '-') {
					const statusPill = diffsRow.createDiv({ cls: 'sbm-preview-diff-pill is-cancelled-diff' });
					statusPill.createSpan({ text: t('preview.status.cancelled') });
				} else if (newS === 'done' || newS === 'completed' || newS === 'x') {
					const statusPill = diffsRow.createDiv({ cls: 'sbm-preview-diff-pill is-done-diff' });
					statusPill.createSpan({ text: t('preview.status.done') });
				} else if (newS === 'in-progress' || newS === 'in_progress' || newS === '/') {
					const statusPill = diffsRow.createDiv({ cls: 'sbm-preview-diff-pill is-progress-diff' });
					statusPill.createSpan({ text: t('preview.status.inProgress') });
				} else if (newS === 'paused') {
					const statusPill = diffsRow.createDiv({ cls: 'sbm-preview-diff-pill is-paused-diff' });
					statusPill.createSpan({ text: t('preview.status.paused') });
				}
			}
		} else if (prop.type === 'move_note' || prop.type === 'rename_note') {
			const moveProp = prop as MoveNoteActionProposal;
			const renameProp = prop as RenameNoteActionProposal;

			if (moveProp.destinationFolder) {
				const movePill = diffsRow.createDiv({ cls: 'sbm-preview-diff-pill' });
				movePill.createSpan({ text: t('preview.folder') });
				movePill.createSpan({ text: moveProp.destinationFolder, cls: 'sbm-diff-new' });
			}

			const newName = moveProp.newFileName || renameProp.newFileName;
			if (newName) {
				const renamePill = diffsRow.createDiv({ cls: 'sbm-preview-diff-pill' });
				renamePill.createSpan({ text: t('preview.name') });
				renamePill.createSpan({ text: `${fileBasename} ➔ `, cls: 'sbm-diff-old' });
				renamePill.createSpan({ text: newName.replace(/\.md$/, ''), cls: 'sbm-diff-new' });
			}

			if (moveProp.targetNoteName) {
				const dirLabel = moveProp.linkDirection === 'backward' ? t('preview.link.backward') : moveProp.linkDirection === 'both' ? t('preview.link.both') : t('preview.link.forward');
				const linkPill = diffsRow.createDiv({ cls: 'sbm-preview-diff-pill' });
				linkPill.createSpan({ text: t('preview.link', { direction: dirLabel }) });
				linkPill.createSpan({ text: `[[${moveProp.targetNoteName}]]`, cls: 'sbm-diff-new' });
			}

			if (moveProp.appendContent) {
				const appendPill = diffsRow.createDiv({ cls: 'sbm-preview-diff-pill' });
				appendPill.createSpan({ text: t('preview.textInserted'), cls: 'sbm-diff-new' });
			}
		} else if (prop.type === 'create_task') {
			const crProp = prop;
			const dueDiffPill = diffsRow.createDiv({ cls: 'sbm-preview-diff-pill' });
			dueDiffPill.createSpan({ text: '📅 ' });
			if (crProp.dueDate) {
				dueDiffPill.createSpan({ text: t('preview.due', { date: crProp.dueDate }), cls: 'sbm-diff-new' });
			} else {
				dueDiffPill.createSpan({ text: t('cal.undated'), cls: 'sbm-diff-removed' });
			}
			if (crProp.matrixQuadrant && MatrixFeature.isEnabled()) {
				const quadPill = diffsRow.createDiv({ cls: 'sbm-preview-diff-pill' });
				quadPill.createSpan({ text: '🎯 ' });
				quadPill.createSpan({ text: `#${crProp.matrixQuadrant.toUpperCase()}`, cls: 'sbm-diff-new' });
			}
			if (crProp.energy !== undefined) {
				const energyPill = diffsRow.createDiv({ cls: 'sbm-preview-diff-pill' });
				energyPill.createSpan({ text: '⚡ ' });
				energyPill.createSpan({ text: `#energie/${crProp.energy}`, cls: 'sbm-diff-new' });
			}
			if (crProp.priority) {
				const prioPill = diffsRow.createDiv({ cls: 'sbm-preview-diff-pill' });
				prioPill.createSpan({ text: '🔺 ' });
				prioPill.createSpan({ text: crProp.priority, cls: 'sbm-diff-new' });
			}
		} else if (prop.type === 'link_notes') {
			const linkProp = prop;
			const linkPill = diffsRow.createDiv({ cls: 'sbm-preview-diff-pill' });
			linkPill.createSpan({ text: t('preview.linkWith') });
			linkPill.createSpan({ text: `[[${linkProp.targetNoteName}]]`, cls: 'sbm-diff-new' });
		} else if (prop.type === 'edit_note') {
			this.renderEditNoteDiff(diffsRow, prop);
		} else if (prop.type === 'create_note') {
			const createProp = prop;
			const notePill = diffsRow.createDiv({ cls: 'sbm-preview-diff-pill' });
			notePill.createSpan({ text: t('preview.creation') });
			notePill.createSpan({ text: `${createProp.folder || 'Inbox'}/${createProp.fileName || 'Note.md'}`, cls: 'sbm-diff-new' });
		} else if (prop.type === 'create_calendar_event') {
			const calProp = prop;
			const calPill = diffsRow.createDiv({ cls: 'sbm-preview-diff-pill' });
			calPill.createSpan({ text: t('preview.event') });
			calPill.createSpan({ text: t('preview.eventTime', { date: calProp.startDate, time: calProp.startTime ? t('preview.atTime', { time: calProp.startTime }) : t('preview.allDay') }), cls: 'sbm-diff-new' });
			if (calProp.location) {
				const locPill = diffsRow.createDiv({ cls: 'sbm-preview-diff-pill' });
				locPill.createSpan({ text: '📍 ' });
				locPill.createSpan({ text: calProp.location, cls: 'sbm-diff-new' });
			}
		} else if (prop.type === 'update_calendar_event') {
			const calProp = prop;
			const calPill = diffsRow.createDiv({ cls: 'sbm-preview-diff-pill' });
			calPill.createSpan({ text: t('preview.editEvent') });
			calPill.createSpan({ text: calProp.title || calProp.eventId, cls: 'sbm-diff-new' });
		}
	}

	/** Avant / après d'une modification de note : début des deux textes et nombre de lignes. */
	private static renderEditNoteDiff(diffsRow: HTMLElement, prop: EditNoteActionProposal): void {
		const excerpt = (text: string) => {
			const clean = text.trim();
			const lines = clean ? clean.split('\n').length : 0;
			const head = clean.length > 600 ? `${clean.slice(0, 600).replace(/\s+\S*$/, '')}…` : clean;
			return { head, lines };
		};
		const box = diffsRow.createDiv({ cls: 'sbm-edit-note-diff' });
		const before = excerpt(prop.previousText ?? '');
		const after = excerpt(prop.replacement);
		const oldEl = box.createDiv({ cls: 'sbm-edit-note-diff-side is-old' });
		oldEl.createDiv({ cls: 'sbm-edit-note-diff-label', text: t('preview.before', { count: before.lines }) });
		oldEl.createEl('pre', { cls: 'sbm-edit-note-diff-text', text: before.head || t('preview.empty') });
		const newEl = box.createDiv({ cls: 'sbm-edit-note-diff-side is-new' });
		newEl.createDiv({ cls: 'sbm-edit-note-diff-label', text: t('preview.after', { count: after.lines }) });
		newEl.createEl('pre', { cls: 'sbm-edit-note-diff-text', text: after.head || t('preview.empty') });
	}

	/**
	 * Boutons d'action rapide permettant d'appliquer ou combiner des actions d'un seul clic.
	 */
	private static renderQuickButtons(
		quickBar: HTMLElement,
		prop: ActionProposal,
		editDrawer: HTMLElement,
		updateUI: () => void,
		executor?: ActionExecutor,
		itemRow?: HTMLElement,
		proposals?: ActionProposal[],
		titleHeaderEl?: HTMLElement,
		app?: App
	): void {
		quickBar.empty();

		const todayStr = new Date().toISOString().split('T')[0];
		const tomorrow = new Date();
		tomorrow.setDate(tomorrow.getDate() + 1);
		const tomorrowStr = tomorrow.toISOString().split('T')[0];

		const isTask = prop.type === 'update_task' || prop.type === 'create_task' || prop.type === 'decompose_task';

		// Bouton Valider / Appliquer cette action seule de manière séparée
		if (executor && itemRow) {
			const applySingleBtn = quickBar.createEl('button', {
				cls: 'sbm-preview-quick-btn btn-apply-single mod-cta',
				text: t('preview.apply')
			});
			applySingleBtn.title = t('preview.applyOneTooltip');
			applySingleBtn.addEventListener('click', asyncHandler(async (e) => {
				e.preventDefault();
				e.stopPropagation();
				applySingleBtn.disabled = true;
				applySingleBtn.setText(t('preview.applyingShort'));

				try {
					const results = await executor.executeProposals([prop]);
					const result = results[0];

					if (result && result.success) {
						new Notice(t('preview.actionApplied', { message: result.message }));
						itemRow.empty();
						itemRow.className = 'sbm-preview-item is-applied';
						const appliedBox = itemRow.createDiv({ cls: 'sbm-preview-applied-box' });
						appliedBox.createSpan({ cls: 'sbm-preview-applied-icon', text: '✅' });
						appliedBox.createSpan({ cls: 'sbm-preview-applied-text', text: result.message });
						if (result.createdOrModifiedPath && app) {
							const openBtn = appliedBox.createEl('button', {
								cls: 'sbm-preview-open-applied-btn',
								text: t('preview.open')
							});
							openBtn.title = t('preview.openPath', { path: result.createdOrModifiedPath ?? '' });
							openBtn.addEventListener('click', asyncHandler(async () => {
								await ActionPreviewWidget.openNote(app, result.createdOrModifiedPath!);
							}));
						}

						if (proposals) {
							const idx = proposals.indexOf(prop);
							if (idx !== -1) {
								proposals.splice(idx, 1);
							}
							if (titleHeaderEl) {
								if (proposals.length === 0) {
									titleHeaderEl.setText(t('preview.allApplied'));
								} else {
									titleHeaderEl.setText(t('preview.remaining', { count: proposals.length }));
								}
							}
						}
					} else {
						const errMsg = result?.message || t('preview.execError');
						new Notice(t('preview.actionFailed', { message: errMsg }));
						applySingleBtn.disabled = false;
						applySingleBtn.setText(t('preview.apply'));
					}
				} catch (err: unknown) {
					const errMsg = err instanceof Error ? err.message : String(err);
					new Notice(t('preview.error', { message: errMsg }));
					applySingleBtn.disabled = false;
					applySingleBtn.setText(t('preview.apply'));
				}
			}));
		}

		if (isTask) {
			// Bouton Reporter à Demain (conserve les autres actions configurées)
			const deferBtn = quickBar.createEl('button', {
				cls: 'sbm-preview-quick-btn',
				text: t('preview.tomorrow')
			});
			deferBtn.title = t('preview.tomorrowTooltip', { date: tomorrowStr });
			deferBtn.addEventListener('click', (e) => {
				e.preventDefault();
				if (prop.type === 'create_task') {
					(prop).dueDate = tomorrowStr;
				} else if (prop.type === 'update_task') {
					const up = prop;
					up.newDueDate = tomorrowStr;
					if (up.newStatus === 'cancelled') up.newStatus = undefined;
				}
				updateUI();
			});

			// Bouton Reporter à Aujourd'hui
			const todayBtn = quickBar.createEl('button', {
				cls: 'sbm-preview-quick-btn',
				text: t('preview.today')
			});
			todayBtn.title = t('preview.todayTooltip', { date: todayStr });
			todayBtn.addEventListener('click', (e) => {
				e.preventDefault();
				if (prop.type === 'create_task') {
					(prop).dueDate = todayStr;
				} else if (prop.type === 'update_task') {
					const up = prop;
					up.newDueDate = todayStr;
					if (up.newStatus === 'cancelled') up.newStatus = undefined;
				}
				updateUI();
			});

			// Bouton Retirer échéance (Sans date)
			const removeDueBtn = quickBar.createEl('button', {
				cls: 'sbm-preview-quick-btn',
				text: t('preview.badge.noDate')
			});
			removeDueBtn.title = t('preview.noDateTooltip');
			removeDueBtn.addEventListener('click', (e) => {
				e.preventDefault();
				if (prop.type === 'create_task') {
					const cr = prop;
					cr.dueDate = undefined;
					cr.scheduledDate = null;
					cr.startDate = undefined;
				} else if (prop.type === 'update_task') {
					const up = prop;
					up.newDueDate = null;
					up.newScheduledDate = null;
					up.newStartDate = null;
				}
				updateUI();
			});

			// Bouton Annuler / Obsolète (uniquement pertinent pour tâche existante)
			if (prop.type === 'update_task') {
				const up = prop;
				const cancelTaskBtn = quickBar.createEl('button', {
					cls: 'sbm-preview-quick-btn btn-danger',
					text: t('preview.badge.cancel')
				});
				cancelTaskBtn.title = t('preview.cancelTooltip');
				cancelTaskBtn.addEventListener('click', (e) => {
					e.preventDefault();
					up.newStatus = up.newStatus === 'cancelled' ? undefined : 'cancelled';
					updateUI();
				});

				if (app && itemRow && up.targetPath && up.lineNumber) {
					const deleteTaskBtn = quickBar.createEl('button', {
						cls: 'sbm-preview-quick-btn btn-danger',
						text: t('preview.delete')
					});
					deleteTaskBtn.title = t('preview.deleteTooltip');
					let armTimer: number | null = null;
					const disarm = () => {
						deleteTaskBtn.removeClass('is-armed');
						deleteTaskBtn.setText(t('preview.delete'));
						armTimer = null;
					};
					deleteTaskBtn.addEventListener('click', asyncHandler(async (e) => {
						e.preventDefault();
						e.stopPropagation();
						if (armTimer === null) {
							deleteTaskBtn.addClass('is-armed');
							deleteTaskBtn.setText(t('preview.confirm'));
							armTimer = window.setTimeout(disarm, 4000);
							return;
						}
						window.clearTimeout(armTimer);
						armTimer = null;
						const title = up.taskTitle || up.diff?.taskTitle || '';
						const removed = await TaskCardWidget.deleteTask({ app }, {
							filePath: up.targetPath,
							lineNumber: up.lineNumber,
							title
						});
						if (!removed) {
							new Notice(t('preview.deleteMissing'));
							disarm();
							return;
						}
						new Notice(t('preview.deletedIcon', { title: title ? `: ${title}` : '' }));
						itemRow.empty();
						itemRow.className = 'sbm-preview-item is-applied';
						const box = itemRow.createDiv({ cls: 'sbm-preview-applied-box' });
						box.createSpan({ cls: 'sbm-preview-applied-icon', text: '🗑️' });
						box.createSpan({ cls: 'sbm-preview-applied-text', text: t('preview.deleted', { title: title ? `: ${title}` : '' }) });
						if (proposals) {
							const idx = proposals.indexOf(prop);
							if (idx !== -1) proposals.splice(idx, 1);
							if (titleHeaderEl) {
								titleHeaderEl.setText(proposals.length === 0
									? t('preview.allApplied')
									: t('preview.remaining', { count: proposals.length }));
							}
						}
					}));
				}

				const isPausedProposal = up.newStatus === 'paused';
				const pauseTaskBtn = quickBar.createEl('button', {
					cls: `sbm-preview-quick-btn ${isPausedProposal ? 'is-active' : ''}`,
					text: isPausedProposal ? t('preview.badge.paused') : t('preview.pause')
				});
				pauseTaskBtn.title = isPausedProposal ? t('preview.unpauseTooltip') : t('preview.pauseTooltip');
				pauseTaskBtn.addEventListener('click', (e) => {
					e.preventDefault();
					up.newStatus = up.newStatus === 'paused' ? undefined : 'paused';
					updateUI();
				});
			}

			// Bouton Prioriser (Q1) - peut se combiner avec la date et l'énergie
			const q1Btn = quickBar.createEl('button', {
				cls: 'sbm-preview-quick-btn',
				text: '🔺 Q1'
			});
			q1Btn.title = t('preview.q1Tooltip');
			if (!MatrixFeature.isEnabled()) q1Btn.hide();
			q1Btn.addEventListener('click', (e) => {
				e.preventDefault();
				if (prop.type === 'create_task') {
					const cr = prop;
					cr.matrixQuadrant = cr.matrixQuadrant === 'q1' ? undefined : 'q1';
				} else if (prop.type === 'update_task') {
					const up = prop;
					up.newMatrixQuadrant = up.newMatrixQuadrant === 'q1' ? undefined : 'q1';
				}
				updateUI();
			});
		}

		// Bouton "⚙️ Modifier l'action" (Point unique et complet de configuration)
		const customizeBtn = quickBar.createEl('button', {
			cls: 'sbm-preview-quick-btn btn-customize',
			text: t('preview.edit')
		});
		customizeBtn.title = t('preview.editTooltip');
		customizeBtn.addEventListener('click', (e) => {
			e.preventDefault();
			const isCollapsed = editDrawer.classList.contains('is-collapsed');
			this.toggleDrawer(editDrawer, isCollapsed);
		});
	}

	private static toggleDrawer(drawerEl: HTMLElement, open: boolean): void {
		drawerEl.toggleClass('is-collapsed', !open);
		drawerEl.toggleClass('is-expanded', open);
	}

	/**
	 * Rendu du tiroir multi-actions permettant de combiner simultanément TOUTES les actions et paramètres souhaités.
	 */
	private static renderMultiActionEditDrawer(
		drawerEl: HTMLElement,
		prop: ActionProposal,
		initialJson: string,
		updateUI: () => void,
		app?: App
	): void {
		drawerEl.empty();

		const drawerHeader = drawerEl.createDiv({ cls: 'sbm-edit-drawer-header' });
		const titleWrap = drawerHeader.createDiv({ cls: 'sbm-edit-drawer-title-wrap' });
		titleWrap.createSpan({ cls: 'sbm-edit-drawer-title', text: t('preview.editAction') });
		titleWrap.createEl('small', { cls: 'sbm-edit-drawer-subtitle', text: t('preview.editActionDesc') });

		const closeBtn = drawerHeader.createEl('button', { cls: 'sbm-edit-drawer-close' });
		setIcon(closeBtn, 'x');
		closeBtn.title = t('preview.closeEdit');
		closeBtn.addEventListener('click', () => {
			this.toggleDrawer(drawerEl, false);
		});

		const drawerBody = drawerEl.createDiv({ cls: 'sbm-edit-drawer-body' });

		if (prop.type === 'create_task') {
			const crProp = prop;
			const grid = drawerBody.createDiv({ cls: 'sbm-multi-action-grid' });

			// 1. Action Échéance
			const dateCard = grid.createDiv({ cls: 'sbm-action-facet-card' });
			const dateHeader = dateCard.createDiv({ cls: 'sbm-facet-header' });
			dateHeader.createSpan({ cls: 'sbm-facet-title', text: t('preview.dueLabel') });

			const dateInput = dateCard.createEl('input', {
				type: 'date',
				cls: 'sbm-edit-input'
			});
			dateInput.value = crProp.dueDate || '';
			dateInput.addEventListener('change', () => {
				const val = dateInput.value.trim();
				crProp.dueDate = val || undefined;
				if (!val) {
					crProp.scheduledDate = null;
					crProp.startDate = undefined;
				}
				updateUI();
			});

			const dateChips = dateCard.createDiv({ cls: 'sbm-edit-chips-row' });
			const todayStr = new Date().toISOString().split('T')[0];
			const tomorrow = new Date();
			tomorrow.setDate(tomorrow.getDate() + 1);
			const tomorrowStr = tomorrow.toISOString().split('T')[0];
			const nextWeek = new Date();
			nextWeek.setDate(nextWeek.getDate() + 7);
			const nextWeekStr = nextWeek.toISOString().split('T')[0];

			const addChip = (label: string, val: string | undefined) => {
				const chip = dateChips.createEl('button', { cls: 'sbm-edit-chip-btn', text: label });
				chip.addEventListener('click', (e) => {
					e.preventDefault();
					crProp.dueDate = val;
					if (!val) {
						crProp.scheduledDate = null;
						crProp.startDate = undefined;
					}
					dateInput.value = val || '';
					updateUI();
				});
			};

			addChip(t('date.today'), todayStr);
			addChip(t('date.tomorrow'), tomorrowStr);
			addChip(t('preview.plus7'), nextWeekStr);
			addChip(t('preview.badge.noDate'), undefined);

			// 2. Action Quadrant Matrice Eisenhower
			const quadCard = grid.createDiv({ cls: 'sbm-action-facet-card' });
			const quadHeader = quadCard.createDiv({ cls: 'sbm-facet-header' });
			quadHeader.createSpan({ cls: 'sbm-facet-title', text: t('preview.quadrantLabel') });
			if (!MatrixFeature.isEnabled()) quadCard.hide();

			const quadChips = quadCard.createDiv({ cls: 'sbm-edit-chips-row' });
			const quadrants: Array<{ val: MatrixQuadrant | undefined; label: string }> = [
				{ val: 'q1', label: t('preview.q1') },
				{ val: 'q2', label: t('preview.q2') },
				{ val: 'q3', label: t('preview.q3') },
				{ val: 'q4', label: t('preview.q4') },
				{ val: undefined, label: t('preview.clear') }
			];

			quadrants.forEach(q => {
				const chip = quadChips.createEl('button', {
					cls: `sbm-edit-chip-btn ${crProp.matrixQuadrant === q.val ? 'is-active' : ''}`,
					text: q.label
				});
				chip.addEventListener('click', (e) => {
					e.preventDefault();
					crProp.matrixQuadrant = q.val;
					quadChips.querySelectorAll('.sbm-edit-chip-btn').forEach(c => c.removeClass('is-active'));
					if (q.val) chip.addClass('is-active');
					updateUI();
				});
			});

			// 3. Actions Énergie & Priorité
			const metaRow = grid.createDiv({ cls: 'sbm-action-facet-card sbm-two-col-facet' });

			const energyCol = metaRow.createDiv({ cls: 'sbm-facet-col' });
			energyCol.createEl('label', { cls: 'sbm-edit-label', text: t('preview.energyLabel') });
			const energySelect = energyCol.createEl('select', { cls: 'dropdown sbm-edit-select' });
			const defaultEnergyOpt = energySelect.createEl('option', { value: '', text: t('preview.notSet') });
			if (crProp.energy === undefined) defaultEnergyOpt.selected = true;

			for (let i = 1; i <= 10; i++) {
				const opt = energySelect.createEl('option', { value: i.toString(), text: `⚡ ${i}/10` });
				if (crProp.energy === i) opt.selected = true;
			}

			energySelect.addEventListener('change', () => {
				const val = energySelect.value ? parseInt(energySelect.value, 10) : undefined;
				crProp.energy = val;
				updateUI();
			});

			const prioCol = metaRow.createDiv({ cls: 'sbm-facet-col' });
			prioCol.createEl('label', { cls: 'sbm-edit-label', text: t('preview.priorityLabel') });
			const prioSelect = prioCol.createEl('select', { cls: 'dropdown sbm-edit-select' });

			const priorities: Array<{ val: TaskPriority | ''; label: string }> = [
				{ val: '', label: t('preview.priorityNone') },
				{ val: 'highest', label: '🔺 Highest' },
				{ val: 'high', label: '⏫ High' },
				{ val: 'medium', label: '🔼 Medium' },
				{ val: 'low', label: '🔽 Low' },
				{ val: 'lowest', label: '⏬ Lowest' }
			];

			priorities.forEach(p => {
				const opt = prioSelect.createEl('option', { value: p.val, text: p.label });
				if (crProp.priority === p.val) opt.selected = true;
			});

			prioSelect.addEventListener('change', () => {
				crProp.priority = (prioSelect.value || undefined) as TaskPriority | undefined;
				updateUI();
			});

			// 4. Intitulé de la tâche
			const titleCard = grid.createDiv({ cls: 'sbm-action-facet-card' });
			const titleHeader = titleCard.createDiv({ cls: 'sbm-facet-header' });
			titleHeader.createSpan({ cls: 'sbm-facet-title', text: t('preview.taskTitle') });

			const titleInput = titleCard.createEl('input', {
				type: 'text',
				cls: 'sbm-edit-input',
				placeholder: t('preview.taskTitlePlaceholder')
			});
			titleInput.value = crProp.taskTitle || '';
			titleInput.addEventListener('input', () => {
				crProp.taskTitle = titleInput.value.trim();
				crProp.description = t('preview.createIn', { title: crProp.taskTitle, path: crProp.targetPath });
				updateUI();
			});

			// 5. Note cible
			const targetCard = grid.createDiv({ cls: 'sbm-action-facet-card' });
			const targetHeader = targetCard.createDiv({ cls: 'sbm-facet-header' });
			targetHeader.createSpan({ cls: 'sbm-facet-title', text: t('preview.targetNote') });

			const targetInput = targetCard.createEl('input', {
				type: 'text',
				cls: 'sbm-edit-input',
				placeholder: t('preview.targetNotePlaceholder')
			});
			targetInput.value = crProp.targetPath || '';
			if (app) new FileSuggest(app, targetInput);
			targetInput.addEventListener('input', () => {
				crProp.targetPath = targetInput.value.trim();
				crProp.description = t('preview.createIn', { title: crProp.taskTitle, path: crProp.targetPath });
				updateUI();
			});

		} else if (prop.type === 'update_task') {
			const upProp = prop;

			// Grille des actions simultanées pour tâche
			const grid = drawerBody.createDiv({ cls: 'sbm-multi-action-grid' });

			// 1. Action Échéance
			const dateCard = grid.createDiv({ cls: 'sbm-action-facet-card' });
			const dateHeader = dateCard.createDiv({ cls: 'sbm-facet-header' });
			dateHeader.createSpan({ cls: 'sbm-facet-title', text: t('preview.action1Due') });
			
			const dateInput = dateCard.createEl('input', {
				type: 'date',
				cls: 'sbm-edit-input'
			});
			dateInput.value = upProp.newDueDate || '';
			dateInput.addEventListener('change', () => {
				const val = dateInput.value.trim();
				upProp.newDueDate = val || null;
				if (!val) {
					upProp.newScheduledDate = null;
					upProp.newStartDate = null;
				}
				updateUI();
			});

			const dateChips = dateCard.createDiv({ cls: 'sbm-edit-chips-row' });
			const todayStr = new Date().toISOString().split('T')[0];
			const tomorrow = new Date();
			tomorrow.setDate(tomorrow.getDate() + 1);
			const tomorrowStr = tomorrow.toISOString().split('T')[0];
			const nextWeek = new Date();
			nextWeek.setDate(nextWeek.getDate() + 7);
			const nextWeekStr = nextWeek.toISOString().split('T')[0];

			const addChip = (label: string, val: string | null) => {
				const chip = dateChips.createEl('button', { cls: 'sbm-edit-chip-btn', text: label });
				chip.addEventListener('click', (e) => {
					e.preventDefault();
					upProp.newDueDate = val;
					if (val === null) {
						upProp.newScheduledDate = null;
						upProp.newStartDate = null;
					}
					dateInput.value = val || '';
					updateUI();
				});
			};

			addChip(t('date.today'), todayStr);
			addChip(t('date.tomorrow'), tomorrowStr);
			addChip(t('preview.plus7'), nextWeekStr);
			addChip(t('preview.badge.noDate'), null);

			// 2. Action Quadrant Matrice Eisenhower
			const quadCard = grid.createDiv({ cls: 'sbm-action-facet-card' });
			const quadHeader = quadCard.createDiv({ cls: 'sbm-facet-header' });
			quadHeader.createSpan({ cls: 'sbm-facet-title', text: t('preview.action2Quadrant') });
			if (!MatrixFeature.isEnabled()) quadCard.hide();

			const quadChips = quadCard.createDiv({ cls: 'sbm-edit-chips-row' });
			const quadrants: Array<{ val: MatrixQuadrant | undefined; label: string }> = [
				{ val: 'q1', label: t('preview.q1') },
				{ val: 'q2', label: t('preview.q2') },
				{ val: 'q3', label: t('preview.q3') },
				{ val: 'q4', label: t('preview.q4') },
				{ val: undefined, label: t('preview.clear') }
			];

			quadrants.forEach(q => {
				const chip = quadChips.createEl('button', {
					cls: `sbm-edit-chip-btn ${upProp.newMatrixQuadrant === q.val ? 'is-active' : ''}`,
					text: q.label
				});
				chip.addEventListener('click', (e) => {
					e.preventDefault();
					upProp.newMatrixQuadrant = q.val;
					quadChips.querySelectorAll('.sbm-edit-chip-btn').forEach(c => c.removeClass('is-active'));
					if (q.val) chip.addClass('is-active');
					updateUI();
				});
			});

			// 3. Actions Énergie & Priorité (2 colonnes)
			const metaRow = grid.createDiv({ cls: 'sbm-action-facet-card sbm-two-col-facet' });

			const energyCol = metaRow.createDiv({ cls: 'sbm-facet-col' });
			energyCol.createEl('label', { cls: 'sbm-edit-label', text: t('preview.action3Energy') });
			const energySelect = energyCol.createEl('select', { cls: 'dropdown sbm-edit-select' });
			const defaultEnergyOpt = energySelect.createEl('option', { value: '', text: t('preview.notSet') });
			if (upProp.newEnergy === undefined) defaultEnergyOpt.selected = true;

			for (let i = 1; i <= 10; i++) {
				const opt = energySelect.createEl('option', { value: i.toString(), text: `⚡ ${i}/10` });
				if (upProp.newEnergy === i) opt.selected = true;
			}

			energySelect.addEventListener('change', () => {
				const val = energySelect.value ? parseInt(energySelect.value, 10) : undefined;
				upProp.newEnergy = val;
				updateUI();
			});

			const prioCol = metaRow.createDiv({ cls: 'sbm-facet-col' });
			prioCol.createEl('label', { cls: 'sbm-edit-label', text: t('preview.action4Priority') });
			const prioSelect = prioCol.createEl('select', { cls: 'dropdown sbm-edit-select' });

			const priorities: Array<{ val: TaskPriority | ''; label: string }> = [
				{ val: '', label: t('preview.priorityNone') },
				{ val: 'highest', label: '🔺 Highest' },
				{ val: 'high', label: '⏫ High' },
				{ val: 'medium', label: '🔼 Medium' },
				{ val: 'low', label: '🔽 Low' },
				{ val: 'lowest', label: '⏬ Lowest' }
			];

			priorities.forEach(p => {
				const opt = prioSelect.createEl('option', { value: p.val, text: p.label });
				if (upProp.newPriority === p.val) opt.selected = true;
			});

			prioSelect.addEventListener('change', () => {
				upProp.newPriority = (prioSelect.value || null) as TaskPriority | null;
				updateUI();
			});

			// 4. Action Statut
			const statusCard = grid.createDiv({ cls: 'sbm-action-facet-card' });
			const statusHeader = statusCard.createDiv({ cls: 'sbm-facet-header' });
			statusHeader.createSpan({ cls: 'sbm-facet-title', text: t('preview.action5Status') });

			const statusChips = statusCard.createDiv({ cls: 'sbm-edit-chips-row' });
			const statuses = [
				{ value: 'todo', label: t('preview.statusTodo') },
				{ value: 'in_progress', label: t('preview.statusInProgress') },
				{ value: 'done', label: t('preview.statusDone') },
				{ value: 'cancelled', label: t('preview.statusCancelled') },
				{ value: '', label: t('preview.unchanged') }
			];

			statuses.forEach(s => {
				const chip = statusChips.createEl('button', {
					cls: `sbm-edit-chip-btn ${upProp.newStatus === s.value || (!upProp.newStatus && s.value === '') ? 'is-active' : ''}`,
					text: s.label
				});
				chip.addEventListener('click', (e) => {
					e.preventDefault();
					upProp.newStatus = s.value || undefined;
					statusChips.querySelectorAll('.sbm-edit-chip-btn').forEach(c => c.removeClass('is-active'));
					chip.addClass('is-active');
					updateUI();
				});
			});

		} else if (prop.type === 'create_note') {
			// Pour la création de note : personnalisation du dossier, nom de fichier et contenu
			const createProp = prop;
			const grid = drawerBody.createDiv({ cls: 'sbm-multi-action-grid' });

			// 1. Dossier cible
			const folderCard = grid.createDiv({ cls: 'sbm-action-facet-card' });
			const folderHeader = folderCard.createDiv({ cls: 'sbm-facet-header' });
			folderHeader.createSpan({ cls: 'sbm-facet-title', text: t('preview.targetFolder') });

			const folderInput = folderCard.createEl('input', {
				type: 'text',
				cls: 'sbm-edit-input',
				placeholder: t('preview.targetFolderPlaceholder')
			});
			folderInput.value = createProp.folder || '';
			if (app) new FolderSuggest(app, folderInput);
			folderInput.addEventListener('input', () => {
				createProp.folder = folderInput.value.trim();
				createProp.targetPath = `${createProp.folder}/${createProp.fileName || 'Note.md'}`;
				updateUI();
			});

			const folderChips = folderCard.createDiv({ cls: 'sbm-edit-chips-row' });
			const vaultFolders = this.getVaultTopFolders(app);
			vaultFolders.slice(0, 6).forEach(f => {
				const chip = folderChips.createEl('button', { cls: 'sbm-edit-chip-btn', text: `📁 ${f}` });
				chip.addEventListener('click', (e) => {
					e.preventDefault();
					createProp.folder = f;
					folderInput.value = f;
					createProp.targetPath = `${f}/${createProp.fileName || 'Note.md'}`;
					updateUI();
				});
			});

			// 2. Nom de la note
			const nameCard = grid.createDiv({ cls: 'sbm-action-facet-card' });
			const nameHeader = nameCard.createDiv({ cls: 'sbm-facet-header' });
			nameHeader.createSpan({ cls: 'sbm-facet-title', text: t('preview.newNoteName') });

			const nameInput = nameCard.createEl('input', {
				type: 'text',
				cls: 'sbm-edit-input',
				placeholder: t('preview.fileNamePlaceholder')
			});
			nameInput.value = (createProp.fileName || createProp.targetPath.split('/').pop() || '').replace(/\.md$/, '');
			nameInput.addEventListener('input', () => {
				const val = nameInput.value.trim();
				createProp.fileName = val ? (val.endsWith('.md') ? val : `${val}.md`) : 'Note.md';
				createProp.targetPath = `${createProp.folder || '00 - Inbox'}/${createProp.fileName}`;
				updateUI();
			});

			// 3. Contenu de la note
			const contentCard = grid.createDiv({ cls: 'sbm-action-facet-card' });
			const contentHeader = contentCard.createDiv({ cls: 'sbm-facet-header' });
			contentHeader.createSpan({ cls: 'sbm-facet-title', text: t('preview.initialContent') });

			const contentTextarea = contentCard.createEl('textarea', {
				cls: 'sbm-edit-textarea',
				placeholder: t('preview.contentPlaceholder')
			});
			contentTextarea.value = createProp.content || '';
			contentTextarea.addEventListener('input', () => {
				createProp.content = contentTextarea.value;
				updateUI();
			});
		} else if (prop.type === 'edit_note') {
			// Modification de note : le texte de remplacement reste ajustable avant d'appliquer
			const card = drawerBody.createDiv({ cls: 'sbm-action-facet-card' });
			const header = card.createDiv({ cls: 'sbm-facet-header' });
			header.createSpan({ cls: 'sbm-facet-title', text: prop.section ? t('preview.newSectionContent', { section: prop.section ?? '' }) : t('preview.newText') });
			const textarea = card.createEl('textarea', { cls: 'sbm-edit-textarea sbm-edit-note-textarea' });
			textarea.value = prop.replacement;
			textarea.addEventListener('input', () => {
				prop.replacement = textarea.value;
				updateUI();
			});
		} else if (prop.type === 'move_note' || prop.type === 'rename_note' || prop.type === 'link_notes' || prop.type === 'append_to_note') {
			// Pour les Notes existantes : Configuration multi-actions (Dossier + Renommage + Liaison + Ajout texte)
			const moveProp = prop as MoveNoteActionProposal;

			const grid = drawerBody.createDiv({ cls: 'sbm-multi-action-grid' });

			// 1. Action Déplacer
			const folderCard = grid.createDiv({ cls: 'sbm-action-facet-card' });
			const folderHeader = folderCard.createDiv({ cls: 'sbm-facet-header' });
			folderHeader.createSpan({ cls: 'sbm-facet-title', text: t('preview.action1Move') });

			const folderInput = folderCard.createEl('input', {
				type: 'text',
				cls: 'sbm-edit-input',
				placeholder: t('preview.movePlaceholder')
			});
			folderInput.value = moveProp.destinationFolder || '';
			if (app) new FolderSuggest(app, folderInput);
			folderInput.addEventListener('input', () => {
				moveProp.destinationFolder = folderInput.value.trim() || undefined;
				updateUI();
			});

			const folderChips = folderCard.createDiv({ cls: 'sbm-edit-chips-row' });
			const vaultFolders = this.getVaultTopFolders(app);
			vaultFolders.slice(0, 6).forEach(f => {
				const chip = folderChips.createEl('button', { cls: 'sbm-edit-chip-btn', text: `📁 ${f}` });
				chip.addEventListener('click', (e) => {
					e.preventDefault();
					moveProp.destinationFolder = f;
					folderInput.value = f;
					updateUI();
				});
			});

			// 2. Action Renommer
			const renameCard = grid.createDiv({ cls: 'sbm-action-facet-card' });
			const renameHeader = renameCard.createDiv({ cls: 'sbm-facet-header' });
			renameHeader.createSpan({ cls: 'sbm-facet-title', text: t('preview.action2Rename') });

			const nameInput = renameCard.createEl('input', {
				type: 'text',
				cls: 'sbm-edit-input',
				placeholder: t('preview.newFileName')
			});
			const curName = moveProp.newFileName || moveProp.targetPath.split('/').pop()?.replace(/\.md$/, '') || '';
			nameInput.value = curName.replace(/\.md$/, '');
			nameInput.addEventListener('input', () => {
				const val = nameInput.value.trim();
				moveProp.newFileName = val ? (val.endsWith('.md') ? val : `${val}.md`) : undefined;
				updateUI();
			});

			// 3. Action Lier avec une autre note
			const linkCard = grid.createDiv({ cls: 'sbm-action-facet-card' });
			const linkHeader = linkCard.createDiv({ cls: 'sbm-facet-header' });
			linkHeader.createSpan({ cls: 'sbm-facet-title', text: t('preview.action3Link') });

			const linkInput = linkCard.createEl('input', {
				type: 'text',
				cls: 'sbm-edit-input',
				placeholder: t('preview.linkSearch')
			});
			linkInput.value = moveProp.targetNoteName || '';
			if (app) new FileSuggest(app, linkInput);
			linkInput.addEventListener('input', () => {
				const clean = linkInput.value.replace(/^\[\[/, '').replace(/\]\]$/, '').trim();
				moveProp.targetNoteName = clean ? (clean.split('/').pop()?.replace(/\.md$/, '') || clean) : undefined;
				updateUI();
			});

			// Sélecteur de direction du lien (Sens normal, Inverse ou Bidirectionnel)
			const dirRow = linkCard.createDiv({ cls: 'sbm-edit-chips-row' });
			const currentDir = moveProp.linkDirection || 'forward';
			const directions: Array<{ val: 'forward' | 'backward' | 'both'; label: string; title: string }> = [
				{ val: 'forward', label: t('preview.link.forward'), title: t('preview.inThisNoteDesc') },
				{ val: 'backward', label: t('preview.inTargetNote'), title: t('preview.inTargetNoteDesc') },
				{ val: 'both', label: t('preview.link.both'), title: t('preview.bothDesc') }
			];

			directions.forEach(d => {
				const chip = dirRow.createEl('button', {
					cls: `sbm-edit-chip-btn ${currentDir === d.val ? 'is-active' : ''}`,
					text: d.label
				});
				chip.title = d.title;
				chip.addEventListener('click', (e) => {
					e.preventDefault();
					moveProp.linkDirection = d.val;
					dirRow.querySelectorAll('.sbm-edit-chip-btn').forEach(c => c.removeClass('is-active'));
					chip.addClass('is-active');
					updateUI();
				});
			});

			const explInput = linkCard.createEl('input', {
				type: 'text',
				cls: 'sbm-edit-input',
				placeholder: t('preview.linkContext')
			});
			explInput.value = moveProp.contextExplanation || '';
			explInput.addEventListener('input', () => {
				moveProp.contextExplanation = explInput.value.trim() || undefined;
				updateUI();
			});

			// 4. Action Ajouter du contenu / Section
			const appendCard = grid.createDiv({ cls: 'sbm-action-facet-card' });
			const appendHeader = appendCard.createDiv({ cls: 'sbm-facet-header' });
			appendHeader.createSpan({ cls: 'sbm-facet-title', text: t('preview.action4Insert') });

			const sectionInput = appendCard.createEl('input', {
				type: 'text',
				cls: 'sbm-edit-input',
				placeholder: t('preview.sectionPlaceholder')
			});
			sectionInput.value = moveProp.section || '';
			sectionInput.addEventListener('input', () => {
				moveProp.section = sectionInput.value.trim() || undefined;
				updateUI();
			});

			const appendTextarea = appendCard.createEl('textarea', {
				cls: 'sbm-edit-textarea',
				placeholder: t('preview.textPlaceholder')
			});
			appendTextarea.value = moveProp.appendContent || '';
			appendTextarea.addEventListener('input', () => {
				moveProp.appendContent = appendTextarea.value.trim() || undefined;
				updateUI();
			});
		}

		// Footer du tiroir avec boutons Appliquer / Réinitialiser
		const drawerFooter = drawerEl.createDiv({ cls: 'sbm-edit-drawer-footer' });

		const saveBtn = drawerFooter.createEl('button', {
			cls: 'sbm-edit-apply-btn mod-cta',
			text: t('preview.validateAll')
		});
		saveBtn.addEventListener('click', (e) => {
			e.preventDefault();
			updateUI();
			this.toggleDrawer(drawerEl, false);
			new Notice(t('preview.combinedSaved'));
		});

		const resetBtn = drawerFooter.createEl('button', {
			cls: 'sbm-edit-reset-btn',
			text: t('preview.reset')
		});
		resetBtn.title = t('preview.resetTooltip');
		resetBtn.addEventListener('click', (e) => {
			e.preventDefault();
			try {
				const parsed = JSON.parse(initialJson) as Partial<ActionProposal>;
				Object.assign(prop, parsed);
				updateUI();
				this.renderMultiActionEditDrawer(drawerEl, prop, initialJson, updateUI, app);
				new Notice(t('preview.resetDone'));
			} catch {
				// ignore
			}
		});
	}





	private static getVaultTopFolders(app?: App): string[] {
		if (!app) return ['01 - Projets', '02 - Domaines', '03 - Contacts', '04 - Journal', '00 - Boîte de réception'];
		const folders: string[] = [];
		const all = app.vault.getAllLoadedFiles();
		all.forEach(f => {
			if (f instanceof TFolder && f.path && f.path !== '/') {
				folders.push(f.path);
			}
		});
		return folders.sort();
	}

	/**
	 * Affiche l'écran de confirmation et les boutons directs d'ouverture de note.
	 */
	private static renderExecutionResults(
		widgetEl: HTMLElement,
		results: ActionResult[],
		selectedProposals: ActionProposal[],
		app?: App,
		onExecuted?: (results: ActionResult[]) => void
	): void {
		widgetEl.empty();
		widgetEl.addClass('sbm-preview-results-view');

		const successResults = results.filter(r => r.success);
		const errorResults = results.filter(r => !r.success);

		const resHeader = widgetEl.createDiv({ cls: 'sbm-results-header' });
		resHeader.createEl('h4', {
			text: t('preview.resultsTitle', { icon: successResults.length > 0 ? '🎉' : '⚠️', count: successResults.length }),
			cls: 'sbm-results-title'
		});

		if (errorResults.length > 0) {
			const errBox = widgetEl.createDiv({ cls: 'sbm-results-error-box' });
			errBox.createSpan({ text: t('preview.failures', { count: errorResults.length }) });
			const errList = errBox.createDiv({ cls: 'sbm-results-error-list' });
			errorResults.forEach(r => {
				errList.createDiv({ cls: 'sbm-result-error-msg', text: `• ${r.message}` });
			});
		}

		// Liste des notes créées ou modifiées avec succès avec boutons directs pour les ouvrir
		const successfulPaths = Array.from(new Set(
			successResults
				.map(r => r.createdOrModifiedPath)
				.filter((p): p is string => Boolean(p) && p !== 'Google Calendar')
		));

		if (successfulPaths.length > 0 && app) {
			const notesSection = widgetEl.createDiv({ cls: 'sbm-results-notes-section' });
			notesSection.createSpan({ cls: 'sbm-results-notes-label', text: t('preview.notesTouched') });

			const notesList = notesSection.createDiv({ cls: 'sbm-results-notes-list' });

			successfulPaths.forEach(finalPath => {
				const basename = finalPath.split('/').pop()?.replace(/\.md$/, '') || finalPath;

				const noteCard = notesList.createDiv({ cls: 'sbm-result-note-card' });
				
				const noteInfo = noteCard.createDiv({ cls: 'sbm-result-note-info' });
				noteInfo.createSpan({ cls: 'sbm-result-note-title', text: `📝 [[${basename}]]` });
				noteInfo.createSpan({ cls: 'sbm-result-note-path', text: finalPath });

				const openBtn = noteCard.createEl('button', {
					cls: 'sbm-result-note-btn mod-cta',
					text: t('preview.openNote')
				});
				openBtn.title = t('preview.openNoteTooltip', { name: basename });
				openBtn.addEventListener('click', asyncHandler(async () => {
					await this.openNote(app, finalPath);
				}));
			});
		}

		const closeRow = widgetEl.createDiv({ cls: 'sbm-results-close-row' });
		const doneBtn = closeRow.createEl('button', {
			cls: 'sbm-results-done-btn',
			text: t('common.close')
		});
		doneBtn.addEventListener('click', () => {
			widgetEl.remove();
		});

		if (onExecuted) {
			onExecuted(results);
		}
	}

	public static async openNote(app: App, filePath: string): Promise<void> {
		const normalized = normalizePath(filePath);
		const file = app.vault.getFileByPath(normalized) || app.vault.getAbstractFileByPath(normalized);
		if (file instanceof TFile) {
			const leaf = app.workspace.getLeaf(false);
			if (leaf) {
				await leaf.openFile(file);
			}
		} else {
			await app.workspace.openLinkText(normalized, '', false);
		}
		new Notice(t('preview.noteOpened', { name: filePath.split('/').pop()?.replace('.md', '') ?? '' }));
	}
}
