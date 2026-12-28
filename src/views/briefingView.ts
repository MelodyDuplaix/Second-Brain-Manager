import { t, dateLocale } from '../i18n';
import { localYmd } from '../utils/date';
import { ItemView, WorkspaceLeaf, Notice, MarkdownRenderer, setIcon } from 'obsidian';
import { ObsidianTask } from '../models/task';
import { MatrixFeature } from '../adapters/matrixAdapter';
import { MorningBriefingService, BriefingVaultData, RECOVERY_THRESHOLDS, isNothingToSay, mayBeLabel, mayBeNothingToSay, splitBriefingWord } from '../services/morningBriefingService';
import { SecretsManagementModal } from '../modals/secretsManagementModal';
import { ModelPickerModal } from '../modals/modelPickerModal';
import { ContextPickerModal, ContextItem } from '../modals/contextPickerModal';
import { VaultContextService } from '../services/vaultContextService';
import { CalendarTaskSyncService } from '../services/calendarTaskSyncService';
import { ChatMessage } from '../models/llm';
import SecondBrainPlugin from '../main';
import { renderBriefingTuneBar } from './briefingTuneBar';
import { visibleWhileStreaming } from '../utils/actionBlocks';
import { buildDayPlan, planSlots, planToMarkdown } from '../services/briefingPlan';
import { localDateStr } from '../services/briefingContext';
import { DEFAULT_BRIEFING_PREFERENCES } from '../models/briefingPreferences';
import { DecisionList, PlanCardsContext, renderAdvance, renderAgenda, renderInbox, renderPlan, renderPreviousFocus, renderStalledGoals, renderUpcoming } from './briefingPlanCards';

import { DayPlanCard } from './dayPlanCard';
import { DayPlannerService } from '../services/dayPlannerService';
import { asyncHandler } from '../utils/asyncHandler';
import { cleanAiMarkdown } from '../utils/text';
import { keepInputAboveKeyboard } from '../utils/keyboardInset';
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
	private dayPlanCard: DayPlanCard | null = null;
	/** Jour pour lequel le mode reprise a été demandé (commande « Reprendre après une pause ») */
	private recoveryRequestedFor: string | null = null;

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
		return t('view.morningBriefing');
	}

	getIcon(): string {
		return 'sun';
	}

	async onOpen(): Promise<void> {
		this.selectedEnergy = this.plugin.settings.energyLevel || 5;
		keepInputAboveKeyboard(this, this.containerEl.children[1] as HTMLElement);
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

	/** Mode reprise forcé pour aujourd'hui : on revient à l'écran de préparation pour le lancer. */
	public async requestRecovery(): Promise<void> {
		this.recoveryRequestedFor = localYmd();
		this.cancelCurrentGeneration();
		this.generatedBriefingText = '';
		this.briefingVaultData = null;
		await this.render();
	}

	/** Le planning a changé ailleurs (calendrier, commande) : la carte suit. */
	public refreshDayPlan(): void {
		this.dayPlanCard?.render();
	}

	private isRecoveryRequested(): boolean {
		return this.recoveryRequestedFor === localYmd();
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
		const todayFormatted = new Date().toLocaleDateString(dateLocale(), {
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
		titleTextGroup.createEl('h2', { text: t('view.morningBriefing'), cls: 'sbm-briefing-main-title' });
		titleTextGroup.createSpan({ text: `📅 ${capDate}`, cls: 'sbm-briefing-date-sub' });

		// Actions en haut à droite : Focus Projet + Énergie compacte + Bouton actualiser
		const headerActions = titleRow.createDiv({ cls: 'sbm-briefing-header-actions' });

		// Sélecteur de Projet Prioritaire du Jour
		const projectGroup = headerActions.createDiv({ cls: 'sbm-briefing-project-compact' });
		const projectIconSpan = projectGroup.createSpan({ cls: 'sbm-project-icon-span' });
		setIcon(projectIconSpan, 'target');

		this.projectSelectEl = projectGroup.createEl('select', { cls: 'dropdown sbm-project-dropdown' });
		const allOpt = this.projectSelectEl.createEl('option', { value: 'all', text: t('brief.allProjects') });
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
				? t('brief.focusGlobal')
				: t('brief.focusProject', { project: this.selectedProject })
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
				? t('brief.mode.economy')
				: currentEnergy <= 7
					? t('brief.mode.balanced')
					: t('brief.mode.full')
		});

		this.energySelectEl.addEventListener('change', asyncHandler(async () => {
			const val = parseInt(this.energySelectEl?.value || '5', 10);
			this.selectedEnergy = val;
			this.plugin.settings.energyLevel = val;
			await this.plugin.saveSettings();

			if (this.modeBadgeEl) {
				this.modeBadgeEl.className = `sbm-mode-badge ${val <= 3 ? 'economy' : val <= 7 ? 'balanced' : 'full'}`;
				this.modeBadgeEl.setText(
					val <= 3 ? t('brief.mode.economy') : val <= 7 ? t('brief.mode.balanced') : t('brief.mode.full')
				);
			}

			if (this.generatedBriefingText) {
				new Notice(t('brief.energyRefresh', { level: val }));
				await this.triggerBriefingGeneration();
			}
		}));

		this.regenBtnEl = headerActions.createEl('button', { cls: 'sbm-briefing-regen-btn' });
		setIcon(this.regenBtnEl, 'rotate-cw');
		this.regenBtnEl.createSpan({ text: t('brief.refresh') });
		this.regenBtnEl.title = t('brief.refreshTooltip');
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
		heroTitleRow.createSpan({ text: t('brief.preparing'), cls: 'sbm-preflight-hero-title' });

		// 2. Section Niveau d'Énergie Compact
		const energySection = preflightCard.createDiv({ cls: 'sbm-preflight-section' });
		const energyHeader = energySection.createDiv({ cls: 'sbm-preflight-section-header' });
		
		const energyLeft = energyHeader.createDiv({ cls: 'sbm-preflight-section-header-left' });
		const energyIcon = energyLeft.createSpan({ cls: 'sbm-preflight-icon' });
		setIcon(energyIcon, 'zap');
		energyLeft.createSpan({ text: t('settings.section.energy'), cls: 'sbm-preflight-section-title' });

		const modeBadgeSpan = energyHeader.createSpan({
			cls: `sbm-mode-badge ${this.selectedEnergy <= 3 ? 'economy' : this.selectedEnergy <= 7 ? 'balanced' : 'full'}`,
			text: this.selectedEnergy <= 3 ? t('brief.mode.economy') : this.selectedEnergy <= 7 ? t('brief.mode.balanced') : t('brief.mode.full')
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
				this.modeBadgeEl.setText(val <= 3 ? t('brief.mode.economy') : val <= 7 ? t('brief.mode.balanced') : t('brief.mode.full'));
			}

			modeBadgeSpan.className = `sbm-mode-badge ${val <= 3 ? 'economy' : val <= 7 ? 'balanced' : 'full'}`;
			modeBadgeSpan.setText(val <= 3 ? t('brief.mode.economy') : val <= 7 ? t('brief.mode.balanced') : t('brief.mode.full'));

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
		priorityLeft.createSpan({ text: t('brief.focusTitle'), cls: 'sbm-preflight-section-title' });

		const addContextBtn = priorityHeader.createEl('button', {
			cls: 'sbm-preflight-add-btn',
			text: t('brief.add')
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
				chipsContainer.createSpan({ cls: 'sbm-preflight-empty-chips', text: t('brief.noFocus') });
			} else {
				this.selectedPriorityFolders.forEach((folderPath) => {
					const chip = chipsContainer.createDiv({ cls: 'sbm-preflight-chip is-folder' });
					const iconSpan = chip.createSpan({ cls: 'sbm-chip-icon' });
					setIcon(iconSpan, 'folder');
					chip.createSpan({ cls: 'sbm-chip-text', text: folderPath });
					const delBtn = chip.createSpan({ cls: 'sbm-chip-remove', text: '×' });
					delBtn.title = t('brief.removeFolder');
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
					delBtn.title = t('brief.removeFile');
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
					delBtn.title = t('brief.removeTag');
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
		adhocLeft.createSpan({ text: t('brief.instruction'), cls: 'sbm-preflight-section-title' });

		const adhocInputWrapper = adhocSection.createDiv({ cls: 'sbm-preflight-adhoc-wrapper' });
		const adhocInput = adhocInputWrapper.createEl('textarea', {
			cls: 'sbm-preflight-adhoc-textarea',
			// Obsidian n'applique l'option `placeholder` qu'aux champs d'une ligne
			attr: { placeholder: t('brief.instructionPlaceholder') }
		});
		adhocInput.value = this.customAdhocPriority;
		adhocInput.rows = 2;
		adhocInput.addEventListener('input', () => {
			this.customAdhocPriority = adhocInput.value;
		});

		// Mode reprise demandé par la commande : visible, et annulable
		if (this.isRecoveryRequested()) {
			const notice = preflightCard.createDiv({ cls: 'sbm-preflight-recovery' });
			notice.createSpan({ text: t('brief.recoveryForced') });
			const off = notice.createEl('button', { cls: 'mod-muted sbm-preflight-recovery-off', text: t('brief.recoveryForcedOff') });
			off.addEventListener('click', asyncHandler(async () => {
				this.recoveryRequestedFor = null;
				await this.render();
			}));
		}

		// 5. Bouton Principal de Démarrage
		const startActionSection = preflightCard.createDiv({ cls: 'sbm-preflight-cta-section' });
		const startBtn = startActionSection.createEl('button', {
			cls: 'sbm-preflight-start-btn',
			text: t('brief.start')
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
		const focusText = this.selectedProject !== 'all' ? t('brief.focusSuffix', { project: this.selectedProject }) : '';
		thinkingBox.createSpan({ cls: 'sbm-thinking-label', text: t('brief.preparingPlan', { focus: focusText }) });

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
				energy: this.selectedEnergy,
				forceRecovery: this.isRecoveryRequested()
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
				openChat: (prompt) => void this.continueInChat(prompt),
				slots: planSlots(data, plan)
			};
			const planTasks = [plan.focus, ...plan.next, ...plan.advance.map(a => a.task)].filter((tk): tk is ObsidianTask => Boolean(tk));

			if (data.isRecoveryMode || data.isCluttered) {
				const parts = [
					plan.decisions.length ? t('brief.decisions', { count: plan.decisions.length }) : '',
					data.inactivityDays && data.inactivityDays >= RECOVERY_THRESHOLDS.inactivityDays ? (data.inactivityText || '') : ''
				].filter(Boolean);
				const banner = display.createDiv({ cls: 'sbm-clutter-alert-banner is-recovery-active' });
				const infoBox = banner.createDiv({ cls: 'sbm-clutter-info' });
				infoBox.createSpan({ cls: 'sbm-clutter-title', text: t('brief.recovery') });
				infoBox.createSpan({
					cls: 'sbm-clutter-desc',
					text: t('brief.recoveryDesc', { parts: parts.join(', ') || t('brief.recoveryFallback') })
				});
			}

			renderPreviousFocus(display, data.previousFocus, plan, ctx);

			renderAgenda(display, agenda, ctx, planTasks);
			this.dayPlanCard = null;
			if (this.plugin.isFeatureEnabled('dayPlanner')) {
				DayPlannerService.setBriefingTasks(planTasks.map(tk => tk.title));
				this.dayPlanCard = new DayPlanCard(display, this.plugin);
				this.dayPlanCard.render();
			}
			const firstStepEl = renderPlan(display, plan, ctx);
			const firstStepText = firstStepEl?.querySelector<HTMLElement>('.sbm-plan-first-step-text') ?? null;
			// Avec une tâche principale, la réponse a deux parties : « PREMIER PAS : … » puis « À NOTER : … »
			const wordParts = (text: string): { firstStep: string; note: string } => {
				if (!firstStepEl) return { firstStep: '', note: text };
				const labelled = /premier\s+pas\s*[*_]*\s*:|[àa]\s+noter\s*[*_]*\s*:/i.test(text);
				if (!labelled && mayBeLabel(text)) return { firstStep: '', note: '' };
				return splitBriefingWord(text);
			};
			renderAdvance(display, plan.advance, ctx);
			renderStalledGoals(display, plan.stalledGoals, ctx);
			renderInbox(display, plan.inbox, plan.inboxTotal, ctx);

			// Point d'attention (IA), sous le plan : seulement s'il y a quelque chose que les cartes ne montrent pas
			const wordEl = display.createDiv({ cls: 'sbm-briefing-word sbm-msg-streaming' });
			const wordHeader = wordEl.createDiv({ cls: 'sbm-briefing-word-header' });
			setIcon(wordHeader.createSpan({ cls: 'sbm-briefing-word-icon' }), 'eye');
			wordHeader.createSpan({ text: t('brief.watchPoint') });
			const wordBody = wordEl.createDiv({ cls: 'sbm-briefing-word-body', text: '…' });
			const decisions = new DecisionList(display, ctx);
			decisions.addTasks(plan.decisions);
			renderUpcoming(display, plan.upcoming, ctx, plan.capacity);

			const actionBar = display.createDiv({ cls: 'sbm-briefing-document-actions' });
			const tuneHost = display.createDiv();
			this.generatedBriefingText = planToMarkdown(plan, '', data.dateStr, agenda, ctx.slots);
			this.renderDocumentActions(actionBar, data);
			renderBriefingTuneBar(tuneHost, this.plugin, 'morning', () => void this.triggerBriefingGeneration());

			// 2. Mot du jour
			try {
				const text = await MorningBriefingService.streamBriefingText(this.plugin, data, signal, (_chunk, fullText) => {
					const clean = visibleWhileStreaming(fullText).replace(/`(\[\[[^`\]]+\]\])`/g, '$1');
					const { firstStep, note } = wordParts(clean);
					firstStepText?.setText(firstStep || '…');
					// « RIEN » en cours d'écriture : rien à montrer
					wordEl.toggleClass('sbm-hidden', mayBeNothingToSay(note));
					wordBody.setText(note || '…');
				});
				const { cleanText, proposals, unreadable } = MorningBriefingService.extractProposalsFromResponse(
					text,
					this.vaultTasks,
					data.dateStr,
					(data.calendarEvents || []).map(ev => ev.summary || '').filter(Boolean),
					MorningBriefingService.allowedActionTypes(data)
				);
				if (unreadable > 0) {
					new Notice(t('brief.unreadable'), 7000);
				}
				wordEl.removeClass('sbm-msg-streaming');
				wordBody.empty();
				const { firstStep, note } = wordParts(cleanAiMarkdown(cleanText).trim());
				const cleaned = isNothingToSay(note) ? '' : note.trim();
				if (firstStepEl && firstStepText) {
					firstStepEl.removeClass('is-loading');
					firstStepText.empty();
					if (firstStep) await MarkdownRenderer.render(this.app, firstStep, firstStepText, '', this);
					else firstStepEl.remove();
				}
				if (cleaned) {
					wordEl.removeClass('sbm-hidden');
					await MarkdownRenderer.render(this.app, cleaned, wordBody, '', this);
				} else {
					wordEl.remove();
				}
				decisions.addNotes(proposals);
				this.generatedBriefingText = planToMarkdown(plan, cleaned, data.dateStr, agenda, ctx.slots, firstStep);
			} catch (err: unknown) {
				firstStepEl?.remove();
				wordEl.removeClass('sbm-msg-streaming');
				wordBody.empty();
				if (err instanceof DOMException && err.name === 'AbortError') {
					wordEl.remove();
					return;
				}
				// Le plan reste utilisable : seule la partie écrite par l'IA manque
				const errorMsg = err instanceof Error ? err.message : String(err);
				wordEl.removeClass('sbm-hidden');
				wordEl.addClass('is-error');
				wordBody.createSpan({ text: t('brief.wordFailed', { provider: this.plugin.settings.llmProvider, message: errorMsg.slice(0, 140) }) });
				const retry = wordBody.createEl('button', { cls: 'sbm-decision-undo', text: t('common.retry') });
				retry.addEventListener('click', () => void this.triggerBriefingGeneration());
				const keys = wordBody.createEl('button', { cls: 'sbm-decision-undo', text: t('brief.apiKeys') });
				keys.addEventListener('click', () => {
					new SecretsManagementModal(this.app, this.plugin, asyncHandler(() => this.triggerBriefingGeneration()), this.plugin.settings.llmProvider).open();
				});
			}
		} catch (err: unknown) {
			thinkingBox.remove();
			if (err instanceof DOMException && err.name === 'AbortError') {
				this.contentElWrapper.createEl('p', { cls: 'sbm-empty-text', text: t('chat.stopped') });
				return;
			}
			const errorMsg = err instanceof Error ? err.message : String(err);
			const errorCard = this.contentElWrapper.createDiv({ cls: 'sbm-msg-bubble sbm-msg-error-bubble' });
			const errorHeader = errorCard.createDiv({ cls: 'sbm-error-card-header' });
			const titleLeft = errorHeader.createDiv({ cls: 'sbm-error-title-left' });
			const warnIcon = titleLeft.createSpan({ cls: 'sbm-error-warn-icon' });
			setIcon(warnIcon, 'alert-triangle');
			titleLeft.createSpan({ text: t('brief.readFailed') });
			errorCard.createDiv({ cls: 'sbm-error-message-box', text: errorMsg });
			const actionsBar = errorCard.createDiv({ cls: 'sbm-error-actions-bar' });
			const retryBtn = actionsBar.createEl('button', { cls: 'sbm-error-action-btn mod-cta', text: t('chat.retryButton') });
			retryBtn.addEventListener('click', () => void this.triggerBriefingGeneration());
			new Notice(t('brief.prepFailed', { message: errorMsg.slice(0, 80) }));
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
		const copyBtn = bar.createEl('button', { cls: 'sbm-doc-action-btn', text: t('brief.copy') });
		copyBtn.title = t('brief.copyTooltip');
		copyBtn.addEventListener('click', asyncHandler(async () => {
			try {
				await navigator.clipboard.writeText(this.generatedBriefingText);
				new Notice(t('brief.copied'));
			} catch {
				new Notice(t('brief.copyFailed'));
			}
		}));

		const saveDailyBtn = bar.createEl('button', { cls: 'sbm-doc-action-btn', text: t('brief.saveDaily') });
		saveDailyBtn.title = t('brief.saveDailyTooltip');
		saveDailyBtn.addEventListener('click', asyncHandler(async () => {
			const path = await MorningBriefingService.saveBriefingToDailyNote(this.app, this.plugin, this.generatedBriefingText, data.dateStr);
			new Notice(t('brief.savedDaily', { path }));
			saveDailyBtn.setText(t('brief.openDaily'));
			saveDailyBtn.addClass('is-saved');
			saveDailyBtn.onclick = async () => {
				await this.app.workspace.openLinkText(path, '', false);
			};
		}));

		if (data.calendarEvents && data.calendarEvents.length > 0) {
			const syncRdvBtn = bar.createEl('button', { cls: 'sbm-doc-action-btn', text: t('brief.importEvents') });
			syncRdvBtn.title = t('brief.importEventsTooltip');
			syncRdvBtn.addEventListener('click', asyncHandler(async () => {
				const syncRes = await CalendarTaskSyncService.syncCalendarEventsToDailyNote(this.app, this.plugin, { targetDate: data.dateStr });
				if (!syncRes.success) {
					new Notice(t('brief.importError', { error: syncRes.error || t('notice.importErrorGeneric') }));
					return;
				}
				new Notice(syncRes.tasksCreated === 0
					? t('brief.importAllPresent', { count: syncRes.eventsFound })
					: t('brief.imported', { count: syncRes.tasksCreated }));
				syncRdvBtn.setText(t('brief.importedButton'));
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
			{ label: t('brief.chip.accept'), prompt: t('brief.chip.acceptPrompt') },
			{ label: t('brief.chip.lighten'), prompt: t('brief.chip.lightenPrompt') },
			{ label: t('brief.chip.postpone'), prompt: MatrixFeature.isEnabled()
				? t('brief.chip.postponeQPrompt')
				: t('brief.chip.postponePrompt') },
			{ label: t('brief.chip.journal'), prompt: t('brief.chip.journalPrompt') },
			{ label: t('brief.chip.decompose'), prompt: t('brief.chip.decomposePrompt') }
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
			attr: { placeholder: t('brief.reply') }
		});
		const adjustHeight = () => {
			// Sans hauteur imposée, scrollHeight donne la hauteur naturelle du texte
			textarea.style.removeProperty('height');
			const natural = textarea.scrollHeight;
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
		modelBtn.title = t('brief.modelTooltip');
		modelBtn.addEventListener('click', () => {
			new ModelPickerModal(this.app, this.plugin, (selected) => {
				modelBtn.setText(`⚡ ${selected.name} ▾`);
			}).open();
		});

		const submitBtn = bottomBar.createEl('button', {
			cls: 'sbm-chat-send-btn mod-cta'
		});
		setIcon(submitBtn, 'arrow-up');
		submitBtn.title = t('brief.continueChat');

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
				content: t('brief.welcome'),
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
		new Notice(t('brief.toChat'));
	}
}
