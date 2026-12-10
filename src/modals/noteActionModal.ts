import { App, Menu, Modal, Platform, setIcon } from 'obsidian';
import type SecondBrainPlugin from '../main';
import { ModelPickerModal } from './modelPickerModal';
import type { LLMProvider } from '../models/llm';
import { REFERENCE_ICONS, REFERENCE_LABELS, ReferenceKind } from '../models/prompt';
import type { DestinationChoice, PromptSessionUI } from '../services/prompts/promptRunner';

import { asyncHandler } from '../utils/asyncHandler';
/** Sources proposées par le bouton « + » de la barre de contexte. */
const ADDABLE_REFERENCES: ReferenceKind[] = ['title', 'properties', 'note', 'open-notes', 'outlinks', 'backlinks', 'daily-note', 'clipboard', 'input'];

/**
 * Fenêtre de résultat d'une action IA : aperçu modifiable, ajustement par consigne de suivi,
 * contexte modifiable (cible et sources) et choix de la destination. Non bloquante sur
 * ordinateur (la note reste éditable dessous), panneau en bas de l'écran sur mobile.
 */
export class NoteActionModal extends Modal {
	private plugin: SecondBrainPlugin;
	private session: PromptSessionUI;
	private currentResult = '';
	private isLoading = false;
	private currentModel: string;
	private currentProvider?: LLMProvider;
	private generation = 0;
	private readonly touch = Platform.isMobile;

	private headerModelBadgeEl?: HTMLElement;
	private modelBtnEl?: HTMLButtonElement;
	private contextBarEl?: HTMLElement;
	private resultTextareaEl!: HTMLTextAreaElement;
	private loadingEl!: HTMLElement;
	private followupInputEl!: HTMLInputElement;
	private followupBtnEl!: HTMLButtonElement;
	private copyBtnEl!: HTMLButtonElement;
	private primaryBtnEl!: HTMLButtonElement;
	private moreBtnEl!: HTMLButtonElement;
	private errorEl!: HTMLElement;

	public readyPromise: Promise<void> | null = null;

	constructor(app: App, plugin: SecondBrainPlugin, session: PromptSessionUI) {
		super(app);
		this.plugin = plugin;
		this.session = session;
		this.currentModel = session.model || plugin.settings.llmModel || 'LLM';
		this.currentProvider = plugin.settings.llmProvider;
	}

	onOpen(): void {
		const { contentEl, modalEl } = this;
		contentEl.empty();
		modalEl.addClass('sbm-note-action-modal');
		if (this.touch) modalEl.addClass('sbm-note-action-modal--sheet');
		(this.containerEl as HTMLElement | undefined)?.addClass('sbm-note-action-container');

		// 1. En-tête : icône, titre, modèle
		const header = contentEl.createDiv({ cls: 'sbm-note-action-header' });
		const titleGroup = header.createDiv({ cls: 'sbm-note-action-title-group' });
		const iconSpan = titleGroup.createSpan({ cls: 'sbm-note-action-title-icon' });
		setIcon(iconSpan, this.session.icon);
		titleGroup.createSpan({ text: this.session.title, cls: 'sbm-note-action-title-text' });
		this.headerModelBadgeEl = titleGroup.createSpan({ cls: 'sbm-note-action-model-header-badge' });
		this.updateHeaderModelBadge();

		if (!this.touch) {
			this.makeDraggable(header);
			if (NoteActionModal.lastPosition) this.placeAt(NoteActionModal.lastPosition.left, NoteActionModal.lastPosition.top);
		}

		// 2. Contexte envoyé : cible + sources
		this.contextBarEl = contentEl.createDiv({ cls: 'sbm-note-action-context' });
		this.renderContextBar();

		// 3. Résultat
		const contentBox = contentEl.createDiv({ cls: 'sbm-note-action-content-box' });
		this.loadingEl = contentBox.createDiv({ cls: 'sbm-note-action-loading' });
		this.loadingEl.createDiv({ cls: 'sbm-note-action-spinner' });
		this.loadingEl.createSpan({ text: 'Génération en cours...' });

		this.errorEl = contentBox.createDiv({ cls: 'sbm-note-action-error sbm-hidden' });
		this.errorEl.style.display = 'none';

		this.resultTextareaEl = contentBox.createEl('textarea', {
			cls: 'sbm-note-action-textarea sbm-hidden',
			attr: { placeholder: 'Le résultat généré apparaîtra ici...', spellcheck: 'false' }
		});
		this.resultTextareaEl.style.display = 'none';
		this.resultTextareaEl.addEventListener('input', () => {
			this.currentResult = this.resultTextareaEl.value;
		});

		// 4. Consigne de suivi
		const followupRow = contentEl.createDiv({ cls: 'sbm-note-action-followup-row' });
		this.followupInputEl = followupRow.createEl('input', {
			cls: 'sbm-note-action-followup-input',
			attr: { type: 'text', placeholder: 'Ajuster : plus concis, ton formel…', enterkeyhint: 'send' }
		});
		this.followupBtnEl = followupRow.createEl('button', {
			cls: 'sbm-note-action-followup-btn',
			attr: { 'aria-label': 'Envoyer la consigne' }
		});
		setIcon(this.followupBtnEl, 'corner-down-left');
		const triggerFollowup = async () => {
			const instruction = this.followupInputEl.value.trim();
			if (!instruction || this.isLoading) return;
			await this.executeFollowUp(instruction);
		};
		this.followupBtnEl.addEventListener('click', asyncHandler(triggerFollowup));
		this.followupInputEl.addEventListener('keydown', (e) => {
			if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
				e.preventDefault();
				void triggerFollowup();
			}
		});

		// 5. Pied : modèle à gauche ; copier et destination à droite
		const footer = contentEl.createDiv({ cls: 'sbm-note-action-footer' });
		this.modelBtnEl = footer.createEl('button', {
			cls: 'sbm-note-action-model-btn',
			attr: { type: 'button', title: 'Changer de modèle IA pour la réponse' }
		});
		this.updateModelBtn();
		this.modelBtnEl.addEventListener('click', (e) => {
			e.preventDefault();
			this.openModelPicker();
		});

		const buttonsGroup = footer.createDiv({ cls: 'sbm-note-action-buttons-group' });
		this.copyBtnEl = buttonsGroup.createEl('button', {
			cls: 'sbm-note-action-btn sbm-note-action-icon-btn',
			attr: { 'aria-label': 'Copier le résultat' }
		});
		setIcon(this.copyBtnEl, 'copy');
		this.copyBtnEl.addEventListener('click', () => void this.handleCopy());

		const split = buttonsGroup.createDiv({ cls: 'sbm-note-action-split' });
		this.primaryBtnEl = split.createEl('button', { cls: 'sbm-note-action-btn primary sbm-note-action-split-main' });
		this.primaryBtnEl.addEventListener('click', () => void this.applyPrimary());
		this.moreBtnEl = split.createEl('button', {
			cls: 'sbm-note-action-btn primary sbm-note-action-split-more',
			attr: { 'aria-label': 'Autres destinations' }
		});
		setIcon(this.moreBtnEl, 'chevron-down');
		this.moreBtnEl.addEventListener('click', (e) => this.openDestinationMenu(e));
		this.renderPrimaryButton();

		// Raccourcis actifs seulement quand le focus est dans la fenêtre
		this.scope.register(['Mod'], 'Enter', () => {
			if (!this.hasFocusInside()) return true;
			if (!this.isLoading && this.currentResult.trim()) void this.applyPrimary();
			return false;
		});
		this.scope.register(['Mod', 'Shift'], 'Enter', () => {
			if (!this.hasFocusInside()) return true;
			if (!this.isLoading && this.currentResult.trim()) this.openDestinationMenu();
			return false;
		});

		this.readyPromise = this.executeInitialGeneration();
	}

	/* ---------- Contexte ---------- */

	private renderContextBar(): void {
		const bar = this.contextBarEl;
		if (!bar) return;
		bar.empty();

		const target = this.session.targetInfo();
		const targetChip = bar.createEl('button', {
			cls: 'sbm-note-action-chip sbm-note-action-chip--target',
			attr: { 'aria-label': 'Changer le texte traité' }
		});
		setIcon(targetChip.createSpan({ cls: 'sbm-note-action-chip-icon' }), target.icon);
		targetChip.createSpan({ text: target.label });
		if (target.detail) targetChip.createSpan({ cls: 'sbm-note-action-chip-detail', text: target.detail });
		setIcon(targetChip.createSpan({ cls: 'sbm-note-action-chip-chevron' }), 'chevron-down');
		targetChip.addEventListener('click', (e) => this.openTargetMenu(e));

		this.session.referenceChips().forEach((chip, index) => {
			const el = bar.createSpan({ cls: 'sbm-note-action-chip' });
			setIcon(el.createSpan({ cls: 'sbm-note-action-chip-icon' }), chip.icon);
			el.createSpan({ text: chip.label });
			const remove = el.createEl('button', { cls: 'sbm-note-action-chip-remove', attr: { 'aria-label': `Retirer ${chip.label}` } });
			setIcon(remove, 'x');
			remove.addEventListener('click', () => {
				this.session.removeReference(index);
				this.renderContextBar();
				void this.regenerate();
			});
		});

		const add = bar.createEl('button', { cls: 'sbm-note-action-chip sbm-note-action-chip--add', attr: { 'aria-label': 'Ajouter du contexte' } });
		setIcon(add.createSpan({ cls: 'sbm-note-action-chip-icon' }), 'plus');
		add.createSpan({ text: 'Contexte' });
		add.addEventListener('click', (e) => this.openAddContextMenu(e));
	}

	private showMenu(menu: Menu, evt?: MouseEvent, anchor?: HTMLElement): void {
		if (evt && evt.detail > 0) {
			menu.showAtMouseEvent(evt);
			return;
		}
		const rect = (anchor ?? this.moreBtnEl)?.getBoundingClientRect?.();
		menu.showAtPosition(rect ? { x: rect.left, y: rect.bottom } : { x: 0, y: 0 });
	}

	private openTargetMenu(evt: MouseEvent): void {
		const menu = new Menu();
		for (const option of this.session.targetOptions()) {
			menu.addItem(item => item
				.setTitle(option.label)
				.setIcon(option.icon)
				.setChecked(option.active)
				.onClick(() => {
					if (option.active || !this.session.setTarget(option.kind)) return;
					this.renderContextBar();
					this.renderPrimaryButton();
					void this.regenerate();
				}));
		}
		this.showMenu(menu, evt, evt.currentTarget as HTMLElement);
	}

	private openAddContextMenu(evt: MouseEvent): void {
		const menu = new Menu();
		for (const kind of ADDABLE_REFERENCES) {
			menu.addItem(item => item
				.setTitle(REFERENCE_LABELS[kind])
				.setIcon(REFERENCE_ICONS[kind])
				.onClick(() => void this.addReference(kind)));
		}
		menu.addSeparator();
		menu.addItem(item => item
			.setTitle('Note, dossier ou tag…')
			.setIcon('search')
			.onClick(() => void this.addReference('pick')));
		this.showMenu(menu, evt, evt.currentTarget as HTMLElement);
	}

	private async addReference(kind: ReferenceKind | 'pick'): Promise<void> {
		const changed = await this.session.addReference(kind);
		if (!changed) return;
		this.renderContextBar();
		await this.regenerate();
	}

	/* ---------- Destinations ---------- */

	private renderPrimaryButton(): void {
		if (!this.primaryBtnEl) return;
		const primary = this.session.primary();
		this.primaryBtnEl.empty();
		setIcon(this.primaryBtnEl.createSpan({ cls: 'sbm-note-action-btn-icon' }), primary.icon);
		this.primaryBtnEl.createSpan({ text: primary.label });
		if (!this.touch) this.primaryBtnEl.createSpan({ text: 'Ctrl ↵', cls: 'sbm-note-action-shortcut-hint' });
		this.moreBtnEl?.setAttribute('title', this.touch ? 'Autres destinations' : 'Autres destinations (Ctrl ⇧ ↵)');
	}

	private openDestinationMenu(evt?: MouseEvent): void {
		if (this.isLoading || !this.currentResult.trim()) return;
		const menu = new Menu();
		const choices = this.session.destinations();
		choices.forEach((choice, i) => {
			if (i === 1) menu.addSeparator();
			menu.addItem(item => item
				.setTitle(choice.label)
				.setIcon(choice.icon)
				.onClick(() => void this.applyDestination(choice)));
		});
		this.showMenu(menu, evt, this.moreBtnEl);
	}

	public async applyPrimary(): Promise<boolean> {
		return this.applyDestination(this.session.primary());
	}

	public async applyDestination(choice: DestinationChoice): Promise<boolean> {
		if (this.isLoading || !this.currentResult.trim()) return false;
		const ok = await this.session.apply(choice.spec, this.currentResult);
		if (ok) this.close();
		return ok;
	}

	public async handleCopy(): Promise<void> {
		if (!this.currentResult) return;
		try {
			await navigator.clipboard.writeText(this.currentResult);
			this.copyBtnEl.addClass('is-done');
			setIcon(this.copyBtnEl, 'check');
			window.setTimeout(() => {
				this.copyBtnEl?.removeClass('is-done');
				if (this.copyBtnEl) setIcon(this.copyBtnEl, 'copy');
			}, 1500);
		} catch {
			this.showErrorState('Impossible d\'écrire dans le presse-papier.', () => this.showResultState());
		}
	}

	/* ---------- Génération ---------- */

	private async runGeneration(task: () => Promise<string>, onRetry: () => void, focusResult: boolean): Promise<void> {
		const id = ++this.generation;
		this.isLoading = true;
		this.showLoadingState();
		try {
			const result = await task();
			if (id !== this.generation) return;
			this.currentResult = result;
			if (this.resultTextareaEl) this.resultTextareaEl.value = result;
			this.showResultState();
			if (!this.touch) (focusResult ? this.resultTextareaEl : this.followupInputEl)?.focus();
		} catch (err: unknown) {
			if (id !== this.generation) return;
			this.showErrorState(err instanceof Error ? err.message : String(err), onRetry);
		} finally {
			if (id === this.generation) this.isLoading = false;
		}
	}

	public executeInitialGeneration(): Promise<void> {
		return this.runGeneration(
			() => this.session.generate(this.currentModel, this.currentProvider),
			() => void this.executeInitialGeneration(),
			false
		);
	}

	private regenerate(): Promise<void> {
		this.readyPromise = this.executeInitialGeneration();
		return this.readyPromise;
	}

	public async executeFollowUp(instruction: string): Promise<void> {
		const current = this.currentResult;
		await this.runGeneration(
			async () => {
				const refined = await this.session.refine(current, instruction, this.currentModel, this.currentProvider);
				if (this.followupInputEl) this.followupInputEl.value = '';
				return refined;
			},
			() => void this.executeFollowUp(instruction),
			true
		);
	}

	/* ---------- Fenêtre flottante ---------- */

	private floating = false;
	private scopePushed = false;

	private get keymap(): { pushScope(s: unknown): void; popScope(s: unknown): void } | undefined {
		return (this.app as unknown as { keymap?: { pushScope(s: unknown): void; popScope(s: unknown): void } })?.keymap;
	}

	private pushScope(): void {
		if (this.scopePushed || !this.keymap) return;
		this.keymap.pushScope(this.scope);
		this.scopePushed = true;
	}

	private popScope(): void {
		if (!this.scopePushed || !this.keymap) return;
		this.keymap.popScope(this.scope);
		this.scopePushed = false;
	}

	/**
	 * Ouverture en fenêtre flottante non modale : la `Modal` d'Obsidian ramène le focus dans la fenêtre
	 * dès qu'on clique ailleurs, ce qui rend la sélection dans la note impossible (scintillement).
	 * On attache donc nous-mêmes la fenêtre, et ses raccourcis ne sont actifs que si le focus y est.
	 */
	open(): void {
		if (!this.keymap || !this.containerEl) {
			super.open();
			return;
		}
		if (this.floating) return;
		this.floating = true;
		activeDocument.body.appendChild(this.containerEl);
		this.modalEl.addEventListener('focusin', () => this.pushScope());
		this.modalEl.addEventListener('focusout', (e: FocusEvent) => {
			const next = e.relatedTarget as Node | null;
			if (!next || !this.modalEl.contains(next)) this.popScope();
		});
		// Croix de fermeture : `.modal-close-button` jusqu'à Obsidian 1.12, `.modal-header-button` ensuite
		const closeBtn = this.modalEl.querySelector('.modal-close-button') ?? this.modalEl.querySelector(':scope > .modal-header-button');
		closeBtn?.addEventListener('click', () => this.close());
		this.scope.register([], 'Escape', () => {
			this.close();
			return false;
		});
		this.modalEl.tabIndex = -1;
		this.onOpen();
		if (!this.touch && !this.modalEl.contains(activeDocument.activeElement)) this.modalEl.focus();
	}

	close(): void {
		if (!this.floating) {
			super.close();
			return;
		}
		this.floating = false;
		this.generation++;
		this.popScope();
		this.containerEl.detach();
		this.onClose();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private hasFocusInside(): boolean {
		const doc = this.modalEl.doc ?? activeDocument;
		const active = doc.activeElement;
		return !active || active === doc.body || this.modalEl.contains(active);
	}

	/** Dernière position choisie par glisser-déposer, réutilisée à la prochaine ouverture (durée de la session). */
	private static lastPosition: { left: number; top: number } | null = null;

	/** Positionne la fenêtre en coordonnées écran, en la gardant au moins en partie visible. */
	private placeAt(left: number, top: number): void {
		const { modalEl } = this;
		const win = modalEl.win ?? window;
		const width = modalEl.offsetWidth || 300;
		const margin = 40;
		const x = Math.min(Math.max(left, margin - width), win.innerWidth - margin);
		const y = Math.min(Math.max(top, 0), win.innerHeight - margin);
		modalEl.addClass('sbm-note-action-modal--moved');
		modalEl.style.left = `${x}px`;
		modalEl.style.top = `${y}px`;
	}

	/** Permet de déplacer la fenêtre en tirant son en-tête ; double-clic pour la recentrer. */
	private makeDraggable(handle: HTMLElement): void {
		const { modalEl } = this;
		handle.addClass('sbm-note-action-drag-handle');
		handle.setAttribute('title', 'Glisser pour déplacer · double-clic pour recentrer');
		handle.addEventListener('pointerdown', (e: PointerEvent) => {
			if (e.button !== 0 || (e.target as HTMLElement).closest('button, input, textarea, a')) return;
			e.preventDefault();
			const rect = modalEl.getBoundingClientRect();
			const offsetX = e.clientX - rect.left;
			const offsetY = e.clientY - rect.top;
			this.placeAt(rect.left, rect.top);
			modalEl.addClass('is-dragging');
			handle.setPointerCapture(e.pointerId);
			const onMove = (ev: PointerEvent) => this.placeAt(ev.clientX - offsetX, ev.clientY - offsetY);
			const onUp = () => {
				handle.removeEventListener('pointermove', onMove);
				handle.removeEventListener('pointerup', onUp);
				handle.removeEventListener('pointercancel', onUp);
				modalEl.removeClass('is-dragging');
				const r = modalEl.getBoundingClientRect();
				NoteActionModal.lastPosition = { left: r.left, top: r.top };
			};
			handle.addEventListener('pointermove', onMove);
			handle.addEventListener('pointerup', onUp);
			handle.addEventListener('pointercancel', onUp);
		});
		handle.addEventListener('dblclick', () => {
			NoteActionModal.lastPosition = null;
			modalEl.removeClass('sbm-note-action-modal--moved');
			modalEl.style.left = '';
			modalEl.style.top = '';
		});
	}

	/* ---------- États ---------- */

	private setButtonsDisabled(disabled: boolean): void {
		for (const el of [this.copyBtnEl, this.primaryBtnEl, this.moreBtnEl, this.followupBtnEl, this.followupInputEl]) {
			if (el) el.disabled = disabled;
		}
	}

	private toggle(el: HTMLElement | undefined, visible: boolean, display = 'block'): void {
		if (!el) return;
		if (visible) el.removeClass('sbm-hidden');
		else el.addClass('sbm-hidden');
		el.style.display = visible ? display : 'none';
	}

	private showLoadingState(): void {
		this.setButtonsDisabled(true);
		this.toggle(this.loadingEl, true, 'flex');
		this.toggle(this.resultTextareaEl, false);
		this.toggle(this.errorEl, false);
	}

	private showResultState(): void {
		this.setButtonsDisabled(false);
		this.toggle(this.loadingEl, false);
		this.toggle(this.resultTextareaEl, true);
		this.toggle(this.errorEl, false);
	}

	private showErrorState(message: string, onRetry: () => void): void {
		this.setButtonsDisabled(false);
		this.toggle(this.loadingEl, false);
		this.toggle(this.resultTextareaEl, false);
		if (!this.errorEl) return;
		this.errorEl.empty();
		this.toggle(this.errorEl, true, 'flex');
		const msgRow = this.errorEl.createDiv({ cls: 'sbm-note-action-error-msg' });
		setIcon(msgRow.createSpan(), 'alert-triangle');
		msgRow.createSpan({ text: `Erreur : ${message}` });
		const retryBtn = this.errorEl.createEl('button', { cls: 'sbm-note-action-btn', text: 'Réessayer' });
		retryBtn.addEventListener('click', onRetry);
	}

	/* ---------- Modèle ---------- */

	private updateModelBtn(): void {
		if (!this.modelBtnEl) return;
		this.modelBtnEl.empty();
		setIcon(this.modelBtnEl.createSpan({ cls: 'sbm-model-badge-icon' }), 'bot');
		this.modelBtnEl.createSpan({ cls: 'sbm-model-btn-name' }).textContent = this.currentModel;
		this.modelBtnEl.createSpan({ cls: 'sbm-model-btn-chevron' }).textContent = ' ▾';
	}

	private updateHeaderModelBadge(): void {
		if (!this.headerModelBadgeEl) return;
		this.headerModelBadgeEl.textContent = `⚡ ${this.currentModel}`;
	}

	private openModelPicker(): void {
		new ModelPickerModal(
			this.app,
			this.plugin,
			(selected) => {
				this.currentModel = selected.name;
				this.currentProvider = selected.provider;
				this.updateModelBtn();
				this.updateHeaderModelBadge();
			},
			false
		).open();
	}
}
