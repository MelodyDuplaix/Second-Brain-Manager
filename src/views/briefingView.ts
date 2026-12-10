import { ItemView, WorkspaceLeaf, Notice, MarkdownRenderer, setIcon } from 'obsidian';
import { ObsidianTask } from '../models/task';
import { MatrixFeature } from '../adapters/matrixAdapter';
import { MorningBriefingService, BriefingVaultData } from '../services/morningBriefingService';
import { SecretsManagementModal } from '../modals/secretsManagementModal';
import { ModelPickerModal } from '../modals/modelPickerModal';
import { ContextPickerModal, ContextItem } from '../modals/contextPickerModal';
import { VaultContextService } from '../services/vaultContextService';
import { CalendarTaskSyncService } from '../services/calendarTaskSyncService';
import { ChatMessage } from '../models/llm';
import SecondBrainPlugin from '../main';
import { renderBriefingTuneBar } from './briefingTuneBar';
import { visibleWhileStreaming } from '../utils/actionBlocks';
import { buildDayPlan, planToMarkdown } from '../services/briefingPlan';
import { localDateStr } from '../services/briefingContext';
import { DEFAULT_BRIEFING_PREFERENCES } from '../models/briefingPreferences';
import { DecisionList, PlanCardsContext, renderAgenda, renderPlan, renderPreviousFocus, renderUpcoming } from './briefingPlanCards';

import { asyncHandler } from '../utils/asyncHandler';
export const VIEW_TYPE_BRIEFING = 'sbm-briefing-view';

export class BriefingView extends ItemView {
	private plugin: SecondBrainPlugin;
	private isGenerating = false;
	private currentAbortController: AbortController | null = null;
	private generatedBriefingText = '';
	private briefingVaultData: BriefingVaultData | null = null;
	private vaultTasks: ObsidianTask[] = [];
	private selectedProject = 'all';

	private selectedEnergy = 5;
	private selectedPriorityFolders: string[] = [];
	private selectedPriorityFiles: string[] = [];
	private selectedPriorityTags: string[] = [];
	private customAdhocPriority = '';

	private contentElWrapper: HTMLElement | null = null;
	private responseAreaEl: HTMLElement | null = null;
	private energySelectEl: HTMLSelectElement | null = null;
	private modeBadgeEl: HTMLElement | null = null;
	private projectSelectEl: HTMLSelectElement | null = null;
	private regenBtnEl: HTMLButtonElement | null = null;

	constructor(leaf: WorkspaceLeaf, plugin: SecondBrainPlugin) {
		super(leaf);
		this.plugin = plugin;
		this.selectedEnergy = plugin.settings.energyLevel || 5;
	}

	getViewType(): string {
		return VIEW_TYPE_BRIEFING;
	}

	getDisplayText(): string {
		return 'Briefing du matin';
	}

	getIcon(): string {
		return 'sun';
	}

	async onOpen(): Promise<void> {
		this.selectedEnergy = this.plugin.settings.energyLevel || 5;
		await this.render();
	}

	public async launchBriefingWithEnergy(energy: number): Promise<void> {
		this.selectedEnergy = energy;
		this.plugin.settings.energyLevel = energy;
		await this.plugin.saveSettings();
		this.cancelCurrentGeneration();
		this.generatedBriefingText = '';
		await this.render();
		void this.triggerBriefingGeneration();
	}

	async onClose(): Promise<void> {
		this.cancelCurrentGeneration();
		return super.onClose();
	}

	private cancelCurrentGeneration(): void {
		if (this.currentAbortController) {
			this.currentAbortController.abort();
			this.currentAbortController = null;
		}
		this.isGenerating = false;
	}

	async render(): Promise<void> {
		const container = this.containerEl.children[1] as HTMLElement;
		container.empty();
		container.addClass('sbm-briefing-view-container');

		const currentEnergy = this.selectedEnergy;
		const todayFormatted = new Date().toLocaleDateString('fr-FR', {
			weekday: 'long',
			day: 'numeric',
			month: 'long',
			year: 'numeric'
		});
		const capDate = todayFormatted.charAt(0).toUpperCase() + todayFormatted.slice(1);

		// 1. Header fixe en haut
		const headerEl = container.createDiv({ cls: 'sbm-briefing-view-header' });
		
		const titleRow = headerEl.createDiv({ cls: 'sbm-briefing-title-row' });
		const titleLeft = titleRow.createDiv({ cls: 'sbm-briefing-title-left' });
		
		const titleIcon = titleLeft.createSpan({ cls: 'sbm-briefing-header-icon' });
		setIcon(titleIcon, 'sun');
		
		const titleTextGroup = titleLeft.createDiv({ cls: 'sbm-briefing-title-group' });
		titleTextGroup.createEl('h2', { text: 'Briefing du matin', cls: 'sbm-briefing-main-title' });
		titleTextGroup.createSpan({ text: `📅 ${capDate}`, cls: 'sbm-briefing-date-sub' });

		// Actions en haut à droite : Focus Projet + Énergie compacte + Bouton actualiser
		const headerActions = titleRow.createDiv({ cls: 'sbm-briefing-header-actions' });

		// Sélecteur de Projet Prioritaire du Jour
		const projectGroup = headerActions.createDiv({ cls: 'sbm-briefing-project-compact' });
		const projectIconSpan = projectGroup.createSpan({ cls: 'sbm-project-icon-span' });
		setIcon(projectIconSpan, 'target');

		this.projectSelectEl = projectGroup.createEl('select', { cls: 'dropdown sbm-project-dropdown' });
		const allOpt = this.projectSelectEl.createEl('option', { value: 'all', text: '🎯 Tous les projets' });
		if (this.selectedProject === 'all') allOpt.selected = true;

		const vaultContext = new VaultContextService(this.app, this.plugin.settings);
		const vaultStructure = vaultContext.getVaultStructure();
		vaultStructure.projects.forEach(p => {
			const opt = this.projectSelectEl?.createEl('option', { value: p, text: `📁 ${p}` });
			if (opt && this.selectedProject === p) opt.selected = true;
		});

		this.projectSelectEl.addEventListener('change', asyncHandler(async () => {
			this.selectedProject = this.projectSelectEl?.value || 'all';
			new Notice(this.selectedProject === 'all'
				? 'Focus global activé.'
				: `Focus projet activé : [[${this.selectedProject}]]`
			);
			if (this.generatedBriefingText) {
				await this.triggerBriefingGeneration();
			}
		}));

		// Jauge d'énergie compacte
		const energyGroup = headerActions.createDiv({ cls: 'sbm-briefing-energy-compact' });
		const energyIconSpan = energyGroup.createSpan({ cls: 'sbm-energy-icon-span' });
		setIcon(energyIconSpan, 'zap');

		this.energySelectEl = energyGroup.createEl('select', { cls: 'dropdown sbm-energy-dropdown' });
		for (let i = 1; i <= 10; i++) {
			const opt = this.energySelectEl.createEl('option', { value: i.toString(), text: `${i}/10` });
			if (i === currentEnergy) opt.selected = true;
		}

		this.modeBadgeEl = energyGroup.createDiv({
			cls: `sbm-mode-badge ${currentEnergy <= 3 ? 'economy' : currentEnergy <= 7 ? 'balanced' : 'full'}`,
			text: currentEnergy <= 3
				? 'Économie'
				: currentEnergy <= 7
					? 'Équilibré'
					: 'Plein Potentiel'
		});

		this.energySelectEl.addEventListener('change', asyncHandler(async () => {
			const val = parseInt(this.energySelectEl?.value || '5', 10);
			this.selectedEnergy = val;
			this.plugin.settings.energyLevel = val;
			await this.plugin.saveSettings();

			if (this.modeBadgeEl) {
				this.modeBadgeEl.className = `sbm-mode-badge ${val <= 3 ? 'economy' : val <= 7 ? 'balanced' : 'full'}`;
				this.modeBadgeEl.setText(
					val <= 3 ? 'Économie' : val <= 7 ? 'Équilibré' : 'Plein Potentiel'
				);
			}

			if (this.generatedBriefingText) {
				new Notice(`Énergie : ${val}/10. Actualisation du briefing...`);
				await this.triggerBriefingGeneration();
			}
		}));

		this.regenBtnEl = headerActions.createEl('button', { cls: 'sbm-briefing-regen-btn' });
		setIcon(this.regenBtnEl, 'rotate-cw');
		this.regenBtnEl.createSpan({ text: 'Actualiser' });
		this.regenBtnEl.title = 'Relancer la génération du briefing';
		this.regenBtnEl.addEventListener('click', asyncHandler(async () => {
			await this.triggerBriefingGeneration();
		}));

		// 2. Corps central scrollable du Briefing (Document fluide et aéré)
		const scrollBody = container.createDiv({ cls: 'sbm-briefing-scroll-body' });
		this.contentElWrapper = scrollBody.createDiv({ cls: 'sbm-briefing-content-flow' });

		if (!this.generatedBriefingText) {
			this.renderPreflightCard();
		}

		// Délégation globale de clics : résout les wikilinks dans le briefing
		scrollBody.addEventListener('click', asyncHandler(async (e: MouseEvent) => {
			const target = e.target as HTMLElement;
			const linkEl = target.closest('a.internal-link, .sbm-clickable-link, a, code');

			if (linkEl) {
				let href = linkEl.getAttribute('data-href') || linkEl.getAttribute('href') || linkEl.textContent || '';
				const wikiMatch = href.match(/\[\[([^\]|#]+)(?:[|#][^\]]+)?\]\]/);
				if (wikiMatch) {
					href = wikiMatch[1];
				}

				if (href) {
					e.preventDefault();
					const cleanPath = href.replace(/^\[\[/, '').replace(/\]\]$/, '').split('|')[0].split('#')[0].trim();
					await this.app.workspace.openLinkText(cleanPath, '', false);
				}
			}
		}));

		// 3. Footer fixe en bas pour la transition fluide vers le Chat
		this.responseAreaEl = container.createDiv({ cls: 'sbm-briefing-footer-dock' });
		this.renderResponseArea();
	}

	private renderPreflightCard(): void {
		if (!this.contentElWrapper) return;
		this.contentElWrapper.empty();

		const preflightCard = this.contentElWrapper.createDiv({ cls: 'sbm-briefing-preflight-card' });

		// 1. Titre & Présentation Ultra-Compact
		const heroSection = preflightCard.createDiv({ cls: 'sbm-preflight-hero' });
		const heroTitleRow = heroSection.createDiv({ cls: 'sbm-preflight-hero-title-row' });
		const heroIcon = heroTitleRow.createSpan({ cls: 'sbm-preflight-hero-icon' });
		setIcon(heroIcon, 'sun');
		heroTitleRow.createSpan({ text: 'Préparation du Briefing', cls: 'sbm-preflight-hero-title' });

		// 2. Section Niveau d'Énergie Compact
		const energySection = preflightCard.createDiv({ cls: 'sbm-preflight-section' });
		const energyHeader = energySection.createDiv({ cls: 'sbm-preflight-section-header' });
		
		const energyLeft = energyHeader.createDiv({ cls: 'sbm-preflight-section-header-left' });
		const energyIcon = energyLeft.createSpan({ cls: 'sbm-preflight-icon' });
		setIcon(energyIcon, 'zap');
		energyLeft.createSpan({ text: 'Énergie', cls: 'sbm-preflight-section-title' });

		const modeBadgeSpan = energyHeader.createSpan({
			cls: `sbm-mode-badge ${this.selectedEnergy <= 3 ? 'economy' : this.selectedEnergy <= 7 ? 'balanced' : 'full'}`,
			text: this.selectedEnergy <= 3 ? 'Économie' : this.selectedEnergy <= 7 ? 'Équilibré' : 'Plein Potentiel'
		});

		const buttonsRow = energySection.createDiv({ cls: 'sbm-preflight-energy-buttons' });
		const energyButtons: HTMLElement[] = [];

		const updateEnergyUI = (val: number) => {
			this.selectedEnergy = val;
			this.plugin.settings.energyLevel = val;
			void this.plugin.saveSettings();

			if (this.energySelectEl) this.energySelectEl.value = val.toString();
			if (this.modeBadgeEl) {
				this.modeBadgeEl.className = `sbm-mode-badge ${val <= 3 ? 'economy' : val <= 7 ? 'balanced' : 'full'}`;
				this.modeBadgeEl.setText(val <= 3 ? 'Économie' : val <= 7 ? 'Équilibré' : 'Plein Potentiel');
			}

			modeBadgeSpan.className = `sbm-mode-badge ${val <= 3 ? 'economy' : val <= 7 ? 'balanced' : 'full'}`;
			modeBadgeSpan.setText(val <= 3 ? 'Économie' : val <= 7 ? 'Équilibré' : 'Plein Potentiel');

			energyButtons.forEach((b, idx) => {
				if (idx + 1 === val) b.addClass('is-selected');
				else b.removeClass('is-selected');
			});
		};

		for (let i = 1; i <= 10; i++) {
			const btn = buttonsRow.createEl('button', {
				cls: `sbm-preflight-energy-btn ${i === this.selectedEnergy ? 'is-selected' : ''}`,
				text: `${i}`
			});
			btn.addEventListener('click', () => updateEnergyUI(i));
			energyButtons.push(btn);
		}

		updateEnergyUI(this.selectedEnergy);

		// 3. Section Dossiers & Fichiers Prioritaires Compacte
		const prioritySection = preflightCard.createDiv({ cls: 'sbm-preflight-section' });
		const priorityHeader = prioritySection.createDiv({ cls: 'sbm-preflight-section-header' });
		
		const priorityLeft = priorityHeader.createDiv({ cls: 'sbm-preflight-section-header-left' });
		const priorityIcon = priorityLeft.createSpan({ cls: 'sbm-preflight-icon' });
		setIcon(priorityIcon, 'target');
		priorityLeft.createSpan({ text: 'Focus & Priorités (Dossiers, Fichiers, Tags)', cls: 'sbm-preflight-section-title' });

		const addContextBtn = priorityHeader.createEl('button', {
			cls: 'sbm-preflight-add-btn',
			text: '+ Ajouter...'
		});
		addContextBtn.addEventListener('click', () => {
			new ContextPickerModal(this.app, (item: ContextItem) => {
				if (item.type === 'folder') {
					if (!this.selectedPriorityFolders.includes(item.path)) {
						this.selectedPriorityFolders.push(item.path);
					}
				} else if (item.type === 'tag') {
					const cleanTag = item.path.replace(/^#/, '');
					if (!this.selectedPriorityTags.includes(cleanTag)) {
						this.selectedPriorityTags.push(cleanTag);
					}
				} else {
					if (!this.selectedPriorityFiles.includes(item.path)) {
						this.selectedPriorityFiles.push(item.path);
					}
				}
				renderChips();
			}, this.plugin.settings).open();
		});

		const chipsContainer = prioritySection.createDiv({ cls: 'sbm-preflight-chips-container' });

		const renderChips = () => {
			chipsContainer.empty();
			const hasNoContext = this.selectedPriorityFolders.length === 0 &&
				this.selectedPriorityFiles.length === 0 &&
				this.selectedPriorityTags.length === 0;

			if (hasNoContext) {
				chipsContainer.createSpan({ cls: 'sbm-preflight-empty-chips', text: 'Aucun focus spécifique sélectionné (analyse globale du coffre).' });
			} else {
				this.selectedPriorityFolders.forEach((folderPath) => {
					const chip = chipsContainer.createDiv({ cls: 'sbm-preflight-chip is-folder' });
					const iconSpan = chip.createSpan({ cls: 'sbm-chip-icon' });
					setIcon(iconSpan, 'folder');
					chip.createSpan({ cls: 'sbm-chip-text', text: folderPath });
					const delBtn = chip.createSpan({ cls: 'sbm-chip-remove', text: '×' });
					delBtn.title = 'Retirer ce dossier';
					delBtn.addEventListener('click', () => {
						this.selectedPriorityFolders = this.selectedPriorityFolders.filter(f => f !== folderPath);
						renderChips();
					});
				});

				this.selectedPriorityFiles.forEach((filePath) => {
					const chip = chipsContainer.createDiv({ cls: 'sbm-preflight-chip is-file' });
					const iconSpan = chip.createSpan({ cls: 'sbm-chip-icon' });
					setIcon(iconSpan, 'file-text');
					chip.createSpan({ cls: 'sbm-chip-text', text: filePath.split('/').pop() || filePath });
					const delBtn = chip.createSpan({ cls: 'sbm-chip-remove', text: '×' });
					delBtn.title = 'Retirer ce fichier';
					delBtn.addEventListener('click', () => {
						this.selectedPriorityFiles = this.selectedPriorityFiles.filter(f => f !== filePath);
						renderChips();
					});
				});

				this.selectedPriorityTags.forEach((tag) => {
					const chip = chipsContainer.createDiv({ cls: 'sbm-preflight-chip is-tag' });
					const iconSpan = chip.createSpan({ cls: 'sbm-chip-icon' });
					setIcon(iconSpan, 'tag');
					chip.createSpan({ cls: 'sbm-chip-text', text: `#${tag}` });
					const delBtn = chip.createSpan({ cls: 'sbm-chip-remove', text: '×' });
					delBtn.title = 'Retirer ce tag';
					delBtn.addEventListener('click', () => {
						this.selectedPriorityTags = this.selectedPriorityTags.filter(t => t !== tag);
						renderChips();
					});
				});
			}
		};

		renderChips();

		// 4. Section Priorité ou Consigne Spécifique (Hors Note)
		const adhocSection = preflightCard.createDiv({ cls: 'sbm-preflight-section' });
		const adhocHeader = adhocSection.createDiv({ cls: 'sbm-preflight-section-header' });
		const adhocLeft = adhocHeader.createDiv({ cls: 'sbm-preflight-section-header-left' });
		const adhocIcon = adhocLeft.createSpan({ cls: 'sbm-preflight-icon' });
		setIcon(adhocIcon, 'sparkles');
		adhocLeft.createSpan({ text: 'Priorité ou consigne spécifique (hors note)', cls: 'sbm-preflight-section-title' });

		const adhocInputWrapper = adhocSection.createDiv({ cls: 'sbm-preflight-adhoc-wrapper' });
		const adhocInput = adhocInputWrapper.createEl('textarea', {
			cls: 'sbm-preflight-adhoc-textarea',
			placeholder: 'Ex: Préparer l\'intervention de 14h, finaliser la release avant midi, appeler le comptable...'
		});
		adhocInput.value = this.customAdhocPriority;
		adhocInput.rows = 2;
		adhocInput.addEventListener('input', () => {
			this.customAdhocPriority = adhocInput.value;
		});

		// 5. Bouton Principal de Démarrage
		const startActionSection = preflightCard.createDiv({ cls: 'sbm-preflight-cta-section' });
		const startBtn = startActionSection.createEl('button', {
			cls: 'sbm-preflight-start-btn',
			text: '🚀 Lancer le Briefing'
		});
		startBtn.addEventListener('click', asyncHandler(async () => {
			await this.triggerBriefingGeneration();
		}));
	}

	private async triggerBriefingGeneration(): Promise<void> {
		if (this.isGenerating) {
			this.cancelCurrentGeneration();
		}

		this.isGenerating = true;
		if (this.regenBtnEl) {
			this.regenBtnEl.disabled = true;
			this.regenBtnEl.addClass('is-loading');
		}

		if (!this.contentElWrapper) return;
		this.contentElWrapper.empty();

		// Indicateur de chargement pendant la lecture du coffre
		const thinkingBox = this.contentElWrapper.createDiv({ cls: 'sbm-thinking-box sbm-briefing-loading' });
		const spinnerIcon = thinkingBox.createDiv({ cls: 'sbm-thinking-spinner' });
		spinnerIcon.createSpan({ cls: 'sbm-dot' });
		spinnerIcon.createSpan({ cls: 'sbm-dot' });
		spinnerIcon.createSpan({ cls: 'sbm-dot' });
		const focusText = this.selectedProject !== 'all' ? ` (Focus : ${this.selectedProject})` : '';
		thinkingBox.createSpan({ cls: 'sbm-thinking-label', text: `Préparation du plan du jour${focusText}…` });

		// Ouverture et création immédiate de la note quotidienne du jour si configurée
		if (this.plugin.settings.autoOpenDailyNoteOnBriefing !== false) {
			try {
				const vaultContext = new VaultContextService(this.app, this.plugin.settings);
				const dailyRes = await vaultContext.getOrCreateDailyNote(localDateStr(), this.plugin.settings.dailyNoteTemplatePath);
				if (dailyRes.file) {
					await vaultContext.openDailyNoteInWorkspace(dailyRes.file);
				}
			} catch (e) {
				console.warn('[Second Brain Manager] Impossible de créer ou d\'ouvrir la note quotidienne:', e);
			}
		}

		this.currentAbortController = new AbortController();
		const signal = this.currentAbortController.signal;

		try {
			// 1. Données et plan du jour : calculés sans IA, affichés tout de suite
			const data = await MorningBriefingService.collectBriefingData(this.app, this.plugin, {
				focusProject: this.selectedProject,
				priorityFolders: this.selectedPriorityFolders,
				priorityFiles: this.selectedPriorityFiles,
				priorityTags: this.selectedPriorityTags,
				adhocPriority: this.customAdhocPriority,
				energy: this.selectedEnergy
			});
			if (signal.aborted) return;
			const plan = buildDayPlan(data);
			const agenda = data.agendaItems || [];
			this.briefingVaultData = data;
			this.vaultTasks = MorningBriefingService.knownTasks(data);
			void MorningBriefingService.rememberPlan(this.plugin, plan, data.dateStr);

			thinkingBox.remove();
			const display = this.contentElWrapper.createDiv({ cls: 'sbm-briefing-text-display sbm-briefing-plan-layout' });
			const ctx: PlanCardsContext = {
				app: this.app,
				plugin: this.plugin,
				today: data.dateStr,
				prefs: data.prefs ?? DEFAULT_BRIEFING_PREFERENCES,
				openChat: (prompt) => void this.continueInChat(prompt)
			};

			if (data.isRecoveryMode || data.isCluttered) {
				const parts = [
					plan.decisions.length ? `${plan.decisions.length} tâche(s) à trancher` : '',
					data.inactivityDays && data.inactivityDays >= 3 ? (data.inactivityText || '') : ''
				].filter(Boolean);
				const banner = display.createDiv({ cls: 'sbm-clutter-alert-banner is-recovery-active' });
				const infoBox = banner.createDiv({ cls: 'sbm-clutter-info' });
				infoBox.createSpan({ cls: 'sbm-clutter-title', text: '🧹 Reprise' });
				infoBox.createSpan({
					cls: 'sbm-clutter-desc',
					text: `${parts.join(', ') || 'Quelques éléments à remettre en ordre'}. Tranche les cartes « À décider » une par une : rien n'est modifié sans ton clic.`
				});
			}

			renderPreviousFocus(display, data.previousFocus, plan, ctx);

			// Mot du jour (IA), écrit pendant que le reste est déjà utilisable
			const wordEl = display.createDiv({ cls: 'sbm-briefing-word sbm-msg-streaming' });
			const wordBody = wordEl.createDiv({ cls: 'sbm-briefing-word-body', text: '…' });

			renderAgenda(display, agenda);
			renderPlan(display, plan, ctx);
			const decisions = new DecisionList(display, ctx);
			decisions.addTasks(plan.decisions);
			renderUpcoming(display, plan.upcoming, ctx);

			const actionBar = display.createDiv({ cls: 'sbm-briefing-document-actions' });
			const tuneHost = display.createDiv();
			this.generatedBriefingText = planToMarkdown(plan, '', data.dateStr, agenda);
			this.renderDocumentActions(actionBar, data);
			renderBriefingTuneBar(tuneHost, this.plugin, 'morning', () => void this.triggerBriefingGeneration());

			// 2. Mot du jour
			try {
				const text = await MorningBriefingService.streamBriefingText(this.plugin, data, signal, (_chunk, fullText) => {
					const clean = visibleWhileStreaming(fullText).replace(/`(\[\[[^`\]]+\]\])`/g, '$1');
					wordBody.setText(clean || '…');
				});
				const { cleanText, proposals, unreadable } = MorningBriefingService.extractProposalsFromResponse(
					text,
					this.vaultTasks,
					data.dateStr,
					(data.calendarEvents || []).map(ev => ev.summary || '').filter(Boolean),
					MorningBriefingService.allowedActionTypes(data)
				);
				if (unreadable > 0) {
					new Notice('Les rangements proposés par l’IA n’ont pas pu être lus. Le briefing reste utilisable.', 7000);
				}
				wordEl.removeClass('sbm-msg-streaming');
				wordBody.empty();
				const cleaned = cleanText.replace(/`(\[\[[^`\]]+\]\])`/g, '$1').trim();
				if (cleaned) {
					await MarkdownRenderer.render(this.app, cleaned, wordBody, '', this);
				} else {
					wordEl.remove();
				}
				decisions.addNotes(proposals);
				this.generatedBriefingText = planToMarkdown(plan, cleaned, data.dateStr, agenda);
			} catch (err: unknown) {
				wordEl.removeClass('sbm-msg-streaming');
				wordBody.empty();
				if (err instanceof DOMException && err.name === 'AbortError') {
					wordEl.remove();
					return;
				}
				// Le plan reste utilisable : seule la partie écrite par l'IA manque
				const errorMsg = err instanceof Error ? err.message : String(err);
				wordEl.addClass('is-error');
				wordBody.createSpan({ text: `Le mot du jour n’a pas pu être écrit (${this.plugin.settings.llmProvider}) : ${errorMsg.slice(0, 140)} ` });
				const retry = wordBody.createEl('button', { cls: 'sbm-decision-undo', text: 'Réessayer' });
				retry.addEventListener('click', () => void this.triggerBriefingGeneration());
				const keys = wordBody.createEl('button', { cls: 'sbm-decision-undo', text: 'Clés d’API' });
				keys.addEventListener('click', () => {
					new SecretsManagementModal(this.app, this.plugin, asyncHandler(() => this.triggerBriefingGeneration()), this.plugin.settings.llmProvider).open();
				});
			}
		} catch (err: unknown) {
			thinkingBox.remove();
			if (err instanceof DOMException && err.name === 'AbortError') {
				this.contentElWrapper.createEl('p', { cls: 'sbm-empty-text', text: 'Génération interrompue.' });
				return;
			}
			const errorMsg = err instanceof Error ? err.message : String(err);
			const errorCard = this.contentElWrapper.createDiv({ cls: 'sbm-msg-bubble sbm-msg-error-bubble' });
			const errorHeader = errorCard.createDiv({ cls: 'sbm-error-card-header' });
			const titleLeft = errorHeader.createDiv({ cls: 'sbm-error-title-left' });
			const warnIcon = titleLeft.createSpan({ cls: 'sbm-error-warn-icon' });
			setIcon(warnIcon, 'alert-triangle');
			titleLeft.createSpan({ text: 'Lecture du coffre impossible' });
			errorCard.createDiv({ cls: 'sbm-error-message-box', text: errorMsg });
			const actionsBar = errorCard.createDiv({ cls: 'sbm-error-actions-bar' });
			const retryBtn = actionsBar.createEl('button', { cls: 'sbm-error-action-btn mod-cta', text: '🔄 Réessayer' });
			retryBtn.addEventListener('click', () => void this.triggerBriefingGeneration());
			new Notice(`Erreur lors de la préparation du briefing : ${errorMsg.slice(0, 80)}`);
		} finally {
			this.isGenerating = false;
			this.currentAbortController = null;
			if (this.regenBtnEl) {
				this.regenBtnEl.disabled = false;
				this.regenBtnEl.removeClass('is-loading');
			}
		}
	}

	/** Copier, enregistrer dans la note du jour, importer les rendez-vous. */
	private renderDocumentActions(bar: HTMLElement, data: BriefingVaultData): void {
		const copyBtn = bar.createEl('button', { cls: 'sbm-doc-action-btn', text: '📋 Copier' });
		copyBtn.title = 'Copier le briefing (mot du jour et plan) dans le presse-papier';
		copyBtn.addEventListener('click', asyncHandler(async () => {
			try {
				await navigator.clipboard.writeText(this.generatedBriefingText);
				new Notice('Briefing copié dans le presse-papier !');
			} catch {
				new Notice('Impossible de copier automatiquement dans le presse-papier.');
			}
		}));

		const saveDailyBtn = bar.createEl('button', { cls: 'sbm-doc-action-btn', text: '📝 Enregistrer dans ma Daily Note' });
		saveDailyBtn.title = 'Inscrire le mot du jour et le plan dans la note quotidienne';
		saveDailyBtn.addEventListener('click', asyncHandler(async () => {
			const path = await MorningBriefingService.saveBriefingToDailyNote(this.app, this.plugin, this.generatedBriefingText, data.dateStr);
			new Notice(`Briefing enregistré dans [[${path}]] !`);
			saveDailyBtn.setText('📄 Ouvrir la Daily Note');
			saveDailyBtn.addClass('is-saved');
			saveDailyBtn.onclick = async () => {
				await this.app.workspace.openLinkText(path, '', false);
			};
		}));

		if (data.calendarEvents && data.calendarEvents.length > 0) {
			const syncRdvBtn = bar.createEl('button', { cls: 'sbm-doc-action-btn', text: '⏰ Importer les RDV dans ma Daily Note' });
			syncRdvBtn.title = 'Transformer les rendez-vous d\'agenda en tâches dans la note quotidienne pour pouvoir les cocher';
			syncRdvBtn.addEventListener('click', asyncHandler(async () => {
				const syncRes = await CalendarTaskSyncService.syncCalendarEventsToDailyNote(this.app, this.plugin, { targetDate: data.dateStr });
				if (!syncRes.success) {
					new Notice(`[Second Brain] ${syncRes.error || 'Erreur importation agenda.'}`);
					return;
				}
				new Notice(syncRes.tasksCreated === 0
					? `Tous les rendez-vous (${syncRes.eventsFound}) sont déjà présents dans votre note quotidienne.`
					: `📅 ${syncRes.tasksCreated} rendez-vous importé(s) en tâche(s) dans votre note quotidienne !`);
				syncRdvBtn.setText('✅ RDV importés');
				syncRdvBtn.addClass('is-saved');
			}));
		}
	}

	private renderResponseArea(): void {
		if (!this.responseAreaEl) return;
		this.responseAreaEl.empty();

		const footerCard = this.responseAreaEl.createDiv({ cls: 'sbm-briefing-chat-dock-card' });

		// Même cadre de saisie que la vue Chat : suggestions en haut, zone de texte, barre d'outils en bas
		const inputCard = footerCard.createDiv({ cls: 'sbm-chat-input-card sbm-briefing-chat-input' });

		// 1. Réponses rapides suggérées, intégrées en haut du cadre
		const chipsRow = inputCard.createDiv({ cls: 'sbm-card-top-context sbm-briefing-chips-row' });

		const suggestions = [
			{ label: '🎯 Valider ce plan', prompt: 'Ce plan me convient parfaitement ! Aide-moi à démarrer la toute première tâche prioritaire.' },
			{ label: '⚡ Alléger mon planning', prompt: 'Je me sens plus fatigué que prévu, allège mon planning pour ne garder que le strict minimum vital.' },
			{ label: '⏩ Reporter le non urgent', prompt: MatrixFeature.isEnabled()
				? 'Peux-tu me proposer de reporter à demain toutes les tâches non urgentes (Q3/Q4) ?'
				: 'Peux-tu me proposer de reporter à demain toutes les tâches non urgentes ?' },
			{ label: '📝 Noter dans mon journal', prompt: 'Résume mon focus et mes tâches principales dans le journal de ma note quotidienne du jour.' },
			{ label: '🧩 Décomposer la priorité', prompt: 'Peux-tu décomposer la tâche prioritaire du jour en sous-tâches simples et rapides ?' }
		];

		suggestions.forEach(s => {
			const chipBtn = chipsRow.createEl('button', { cls: 'sbm-briefing-chip-btn', text: s.label });
			chipBtn.addEventListener('click', asyncHandler(async () => {
				await this.continueInChat(s.prompt);
			}));
		});

		// 2. Zone de texte qui s'agrandit avec le contenu
		const textarea = inputCard.createEl('textarea', {
			cls: 'sbm-chat-textarea',
			placeholder: 'Répondre au briefing, demander un ajustement ou affiner votre programme…'
		});
		const adjustHeight = () => {
			textarea.addClass('sbm-autosize-measuring');
			const natural = textarea.scrollHeight;
			textarea.removeClass('sbm-autosize-measuring');
			textarea.setCssStyles({ height: `${Math.min(Math.max(natural, 44), 220)}px` });
		};
		textarea.addEventListener('input', adjustHeight);

		// 3. Barre d'outils inférieure : modèle utilisé et envoi
		const bottomBar = inputCard.createDiv({ cls: 'sbm-input-bottom-bar' });
		const leftActions = bottomBar.createDiv({ cls: 'sbm-input-left-actions' });
		const modelBtn = leftActions.createEl('button', {
			cls: 'sbm-input-model-btn',
			text: `⚡ ${this.plugin.settings.llmModel || this.plugin.settings.llmProvider} ▾`
		});
		modelBtn.title = 'Changer de modèle ou de fournisseur IA';
		modelBtn.addEventListener('click', () => {
			new ModelPickerModal(this.app, this.plugin, (selected) => {
				modelBtn.setText(`⚡ ${selected.name} ▾`);
			}).open();
		});

		const submitBtn = bottomBar.createEl('button', {
			cls: 'sbm-chat-send-btn mod-cta'
		});
		setIcon(submitBtn, 'arrow-up');
		submitBtn.title = 'Poursuivre la discussion dans le Chat (Entrée)';

		const handleSubmit = async () => {
			const userText = textarea.value.trim();
			if (!userText) return;
			await this.continueInChat(userText);
		};

		submitBtn.addEventListener('click', asyncHandler(handleSubmit));

		textarea.addEventListener('keydown', (e: KeyboardEvent) => {
			if (e.key === 'Enter' && !e.shiftKey) {
				e.preventDefault();
				void handleSubmit();
			}
		});
	}

	/**
	 * Transfère la conversation générée et la réponse de l'utilisateur directement dans la ChatView.
	 */
	private async continueInChat(userMessage: string): Promise<void> {
		const conversation: ChatMessage[] = [];

		// 1. Message assistant du Briefing du Matin
		if (this.generatedBriefingText) {
			conversation.push({
				role: 'assistant',
				content: this.generatedBriefingText,
				timestamp: new Date().toISOString()
			});
		} else {
			conversation.push({
				role: 'assistant',
				content: 'Bonjour ! Voici votre espace de travail Second Brain.',
				timestamp: new Date().toISOString()
			});
		}

		// 2. Message utilisateur
		conversation.push({
			role: 'user',
			content: userMessage,
			timestamp: new Date().toISOString()
		});

		// 3. Bascule instantanée vers la vue Chat et déclenchement automatique de l'IA
		await this.plugin.openChatWithConversation(conversation, true);
		new Notice('Transition vers l\'Assistant IA...');
	}
}
