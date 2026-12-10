import { t } from '../i18n';
import { plainLinks } from '../utils/text';
import { ItemView, WorkspaceLeaf, Notice, TFile, normalizePath } from 'obsidian';
import { setIcon } from 'obsidian';
import { ObsidianTask, TaskPriority } from '../models/task';
import { TaskParser } from '../parsers/taskParser';
import { getTaskExclusionRules } from '../services/taskExclusionService';
import { TaskMutator } from '../mutators/taskMutator';
import { MatrixAdapterFactory, MatrixQuadrant, MatrixFeature } from '../adapters/matrixAdapter';
import { InlineMetaPopover } from './inlineMetaPopover';
import { TaskCardWidget } from './taskCardWidget';
import { colorTaskCard, prioritizeTasks } from '../services/ruleStyling';
import { GamificationService } from '../services/gamificationService';
import { DomUtils } from '../utils/domUtils';
import SecondBrainPlugin from '../main';

import { asyncHandler } from '../utils/asyncHandler';
export const VIEW_TYPE_DASHBOARD = 'sbm-dashboard-view';

export class DashboardView extends ItemView {
	private plugin: SecondBrainPlugin;
	private popover: InlineMetaPopover;
	private taskSearchQuery = '';
	private taskFilterMode: 'active' | 'paused' | 'all' = 'active';
	private showAllTodoTasks = false;
	/** Numéro du dernier rendu lancé : un rendu dépassé s'arrête après le chargement des tâches */
	private renderToken = 0;

	constructor(leaf: WorkspaceLeaf, plugin: SecondBrainPlugin) {
		super(leaf);
		this.plugin = plugin;
		this.popover = new InlineMetaPopover();
	}

	getViewType(): string {
		return VIEW_TYPE_DASHBOARD;
	}

	getDisplayText(): string {
		return t('view.dashboard');
	}

	getIcon(): string {
		return 'layout-dashboard';
	}

	async onOpen(): Promise<void> {
		await this.render();
	}

	onClose(): Promise<void> {
		this.popover.close();
		return super.onClose();
	}

	async render(): Promise<void> {
		const container: HTMLElement = this.contentEl ?? (this.containerEl.children[1] as HTMLElement | undefined) ?? this.containerEl;
		container.empty();
		container.addClass('sbm-dashboard-container');

		const currentEnergy = this.plugin.settings.energyLevel;
		const isEconomyMode = currentEnergy <= 3;

		// Header principal
		const headerEl = container.createDiv({ cls: 'sbm-dashboard-header' });
		headerEl.createEl('h2', { text: t('dash.title') });

		// Barre d'énergie
		const energyContainer = headerEl.createDiv({ cls: 'sbm-energy-bar' });
		energyContainer.createSpan({ text: t('dash.energy') });

		const energySelect = energyContainer.createEl('select');
		for (let i = 1; i <= 10; i++) {
			const option = energySelect.createEl('option', { value: i.toString(), text: `${i} / 10` });
			if (i === currentEnergy) option.selected = true;
		}

		energySelect.addEventListener('change', asyncHandler(async () => {
			const val = parseInt(energySelect.value, 10);
			this.plugin.settings.energyLevel = val;
			await this.plugin.saveSettings();
			await this.render();
		}));

		energyContainer.createSpan({
			cls: `sbm-mode-badge ${isEconomyMode ? 'economy' : 'full'}`,
			text: isEconomyMode ? t('dash.economyMode') : t('dash.fullMode')
		});

		// Carte de Gamification & Statistiques de pièces
		this.renderGamificationStatsCard(container);

		// Chargement de toutes les tâches : la lecture du coffre peut prendre quelques secondes.
		// Un rendu plus récent (pièces gagnées, tâche cochée…) rend celui-ci obsolète : il s'arrête
		// au lieu d'ajouter ses sections à la suite de l'autre.
		const token = ++this.renderToken;
		const loadingEl = container.createDiv({ cls: 'sbm-dashboard-loading', text: t('dash.loading') });
		let allTasks: ObsidianTask[];
		try {
			allTasks = await this.loadAllVaultTasks();
		} catch (err) {
			if (token !== this.renderToken) return;
			this.showRenderError(loadingEl, t('dash.loadFailed'), err);
			return;
		}
		if (token !== this.renderToken) return;
		loadingEl.remove();
		try {
			this.renderTaskArea(container, allTasks, isEconomyMode);
		} catch (err) {
			this.showRenderError(container.createDiv(), t('dash.renderFailed'), err);
		}
	}

	/** Message d'erreur visible dans la vue (et détaillé dans la console) plutôt qu'une vue tronquée. */
	private showRenderError(el: HTMLElement, title: string, err: unknown): void {
		console.error(`[Second Brain Manager] ${title} :`, err);
		el.empty();
		el.className = 'sbm-dashboard-error';
		el.createEl('strong', { text: `⚠️ ${title}` });
		el.createDiv({ text: err instanceof Error ? err.message : String(err) });
		const retry = el.createEl('button', { text: t('common.retry') });
		retry.addEventListener('click', () => void this.render());
	}

	private renderTaskArea(container: HTMLElement, allTasks: ObsidianTask[], isEconomyMode: boolean): void {
		const todoTasks = allTasks.filter(t => !t.completed && t.status !== 'cancelled');
		const pausedTasks = todoTasks.filter(t => Boolean(t.isPaused || t.status === 'paused'));
		const activeTasks = todoTasks.filter(t => !t.isPaused && t.status !== 'paused');

		// Badge récapitulatif global des tâches détectées (aide au debug)
		const summaryCard = container.createDiv({ cls: 'sbm-tasks-summary-card' });
		summaryCard.createSpan({
			cls: 'sbm-summary-badge total',
			text: t('dash.detected', { count: todoTasks.length })
		});
		summaryCard.createSpan({
			cls: 'sbm-summary-badge active',
			text: t('dash.active', { count: activeTasks.length })
		});
		if (pausedTasks.length > 0) {
			const pausedBadge = summaryCard.createSpan({
				cls: 'sbm-summary-badge paused sbm-clickable-link',
				text: t('dash.paused', { count: pausedTasks.length })
			});
			pausedBadge.title = t('dash.pausedFilter');
			pausedBadge.addEventListener('click', asyncHandler(async () => {
				this.taskFilterMode = this.taskFilterMode === 'paused' ? 'active' : 'paused';
				await this.render();
			}));
		}
		const dueCount = activeTasks.filter(t => !!t.dueDate || !!t.scheduledDate).length;
		if (dueCount > 0) {
			summaryCard.createSpan({ cls: 'sbm-summary-badge due', text: t('dash.withDue', { count: dueCount }) });
		}
		const energyCount = activeTasks.filter(t => t.energy !== undefined).length;
		if (energyCount > 0) {
			summaryCard.createSpan({ cls: 'sbm-summary-badge energy', text: t('dash.withEnergy', { count: energyCount }) });
		}

		// Barre de recherche et filtres de tâches
		const searchContainer = container.createDiv({ cls: 'sbm-task-search-container' });
		const searchInput = searchContainer.createEl('input', {
			type: 'text',
			placeholder: t('dash.search')
		});
		searchInput.value = this.taskSearchQuery;
		searchInput.addEventListener('input', () => {
			this.taskSearchQuery = searchInput.value.toLowerCase().trim();
			this.renderSections(sectionsContainer, allTasks, isEconomyMode);
		});

		// Filtres d'onglets (Actives / En pause / Toutes)
		const filterChipsContainer = container.createDiv({ cls: 'sbm-task-filter-chips' });
		const chips: { key: 'active' | 'paused' | 'all'; label: string }[] = [
			{ key: 'active', label: t('dash.tabActive', { count: activeTasks.length }) },
			{ key: 'paused', label: t('dash.tabPaused', { count: pausedTasks.length }) },
			{ key: 'all', label: t('dash.tabAll', { count: todoTasks.length }) }
		];

		chips.forEach(c => {
			const chip = filterChipsContainer.createEl('button', {
				cls: `sbm-filter-chip ${this.taskFilterMode === c.key ? 'is-active' : ''}`,
				text: c.label
			});
			chip.addEventListener('click', asyncHandler(async () => {
				this.taskFilterMode = c.key;
				await this.render();
			}));
		});

		const sectionsContainer = container.createDiv({ cls: 'sbm-sections-wrapper' });
		this.renderSections(sectionsContainer, allTasks, isEconomyMode);
	}

	private renderSections(container: Element, allTasks: ObsidianTask[], isEconomyMode: boolean): void {
		container.empty();

		const filteredTasks = allTasks.filter(t => {
			if (t.completed || t.status === 'cancelled') return false;
			if (!this.taskSearchQuery) return true;

			const matchTitle = t.title.toLowerCase().includes(this.taskSearchQuery);
			const matchPath = t.filePath.toLowerCase().includes(this.taskSearchQuery);
			const matchRaw = t.rawText.toLowerCase().includes(this.taskSearchQuery);
			const matchTags = t.domainTags && t.domainTags.some(tag => tag.toLowerCase().includes(this.taskSearchQuery));

			return matchTitle || matchPath || matchRaw || matchTags;
		});

		const pausedTasks = filteredTasks.filter(t => Boolean(t.isPaused || t.status === 'paused'));
		const activeTasks = filteredTasks.filter(t => !t.isPaused && t.status !== 'paused');

		if (this.taskFilterMode === 'paused') {
			this.renderSection(container, t('dash.pausedHeading', { count: pausedTasks.length }), pausedTasks, 'paused');
			return;
		}

		const matrixAdapter = MatrixAdapterFactory.createAdapter(
			this.plugin.settings.matrixProvider,
			this.plugin.settings.customMatrixMapping
		);

		const mainTask = activeTasks.find(t => matrixAdapter.getQuadrant(t) === 'q1' || (t.energy && t.energy >= 6));
		const secondaryTasks = activeTasks.filter(t => t !== mainTask && (matrixAdapter.getQuadrant(t) === 'q2' || (t.energy && t.energy <= 5)));
		const deadlines = activeTasks.filter(t => t !== mainTask && !secondaryTasks.includes(t) && (t.dueDate || t.scheduledDate));
		const unclassified = activeTasks.filter(t => t !== mainTask && !secondaryTasks.includes(t) && !deadlines.includes(t));

		this.renderSection(container, t('dash.mainTask'), mainTask ? [mainTask] : [], 'main');
		this.renderSection(container, t('dash.secondary'), isEconomyMode ? secondaryTasks.slice(0, 1) : secondaryTasks, 'secondary');
		this.renderSection(container, t('dash.urgent'), deadlines, 'deadlines');
		this.renderSection(container, t('dash.unqualified'), unclassified, 'unclassified', true);

		if (pausedTasks.length > 0) {
			this.renderSection(container, t('dash.pausedHeading', { count: pausedTasks.length }), pausedTasks, 'paused', true);
		}

		this.renderSection(container, t('dash.allActive', { count: activeTasks.length }), activeTasks, 'all-todo', true);
	}

	private renderGamificationStatsCard(container: Element): void {
		// Gamification désactivée : pas de carte des pièces
		if (!this.plugin.isFeatureEnabled('gamification')) return;
		try {
			const statsCard = container.createDiv({ cls: 'sbm-gamification-card' });

			const topRow = statsCard.createDiv({ cls: 'sbm-gamification-top-row' });

			const walletBox = topRow.createDiv({ cls: 'sbm-gamification-stat' });
			walletBox.createDiv({ cls: 'sbm-stat-label', text: t('dash.wallet') });
			walletBox.createDiv({ cls: 'sbm-stat-value gold', text: t('dash.coins', { count: this.plugin.pluginData.wallet.balance }) });

			const todayCoins = GamificationService.getTodayCoins(this.plugin.pluginData);
			const todayBox = topRow.createDiv({ cls: 'sbm-gamification-stat' });
			todayBox.createDiv({ cls: 'sbm-stat-label', text: t('dash.earnedToday') });
			todayBox.createDiv({ cls: 'sbm-stat-value green', text: `+${todayCoins} 🪙` });

			// Résumé et lien historique
			const historyLink = statsCard.createDiv({ cls: 'sbm-history-link-row' });
			const linkBtn = historyLink.createEl('button', { cls: 'sbm-history-btn', text: t('dash.history') });
			linkBtn.addEventListener('click', () => {
				void this.plugin.activateHistoryView();
			});

			// Répartition par catégorie
			const categoryCoins = GamificationService.getCoinsByCategory(this.plugin.pluginData);
			const categoryEntries = Object.entries(categoryCoins);

			if (categoryEntries.length > 0) {
				const catSection = statsCard.createDiv({ cls: 'sbm-category-breakdown' });
				catSection.createDiv({ cls: 'sbm-cat-title', text: t('dash.byCategory') });
				const catPills = catSection.createDiv({ cls: 'sbm-cat-pills' });

				categoryEntries.forEach(([cat, amount]) => {
					const pill = catPills.createSpan({ cls: 'sbm-cat-pill' });
					pill.setText(`${cat} : ${amount} 🪙`);
				});
			}

			// Graphique d'activité sur 7 jours (Sparkline SVG sécurisé sans innerHTML)
			const trend = GamificationService.getDailyTrend(this.plugin.pluginData, 7);
			this.renderTrendChart(statsCard, trend);
		} catch (err) {
			console.warn('[Second Brain Manager] Erreur affichage carte gamification:', err);
		}
	}

	private renderTrendChart(container: Element, trend: { date: string; coins: number }[]): void {
		const chartContainer = container.createDiv({ cls: 'sbm-trend-container' });
		chartContainer.createDiv({ cls: 'sbm-trend-title', text: t('dash.activity') });

		const svgContainer = chartContainer.createDiv({ cls: 'sbm-sparkline-wrapper' });
		svgContainer.empty();

		const maxCoins = Math.max(1, ...trend.map(t => t.coins));
		const width = 280;
		const height = 48;
		const barWidth = 28;
		const gap = (width - barWidth * trend.length) / (trend.length + 1);

		const svgEl = DomUtils.appendSvgChild(svgContainer, 'svg', {
			viewBox: `0 0 ${width} ${height}`,
			class: 'sbm-sparkline-svg'
		});

		trend.forEach((item, index) => {
			const x = gap + index * (barWidth + gap);
			const barHeight = Math.max(4, (item.coins / maxCoins) * (height - 16));
			const y = height - barHeight - 12;
			const dayLabel = item.date.slice(8);

			DomUtils.appendSvgChild(svgEl, 'rect', {
				x,
				y,
				width: barWidth,
				height: barHeight,
				rx: 4,
				class: `sbm-bar ${item.coins > 0 ? 'active' : 'empty'}`
			});

			DomUtils.appendSvgChild(svgEl, 'text', {
				x: x + barWidth / 2,
				y: height - 2,
				class: 'sbm-bar-label',
				'text-anchor': 'middle'
			}, dayLabel);

			if (item.coins > 0) {
				DomUtils.appendSvgChild(svgEl, 'text', {
					x: x + barWidth / 2,
					y: y - 3,
					class: 'sbm-bar-val',
					'text-anchor': 'middle'
				}, String(item.coins));
			}
		});
	}

	private renderSection(container: Element, title: string, tasks: ObsidianTask[], sectionType: string, allowExpand = false): void {
		const sectionEl = container.createDiv({ cls: `sbm-section sbm-section-${sectionType}` });
		sectionEl.createEl('h3', { text: title });

		if (tasks.length === 0) {
			sectionEl.createEl('p', { cls: 'sbm-empty-text', text: t('dash.noTasks') });
			return;
		}

		const listEl = sectionEl.createDiv({ cls: 'sbm-task-list' });

		// Règles de priorité des réglages : avant la limite, pour que les tâches prioritaires restent visibles
		tasks = prioritizeTasks(tasks, this.plugin.settings.priorityRules);
		const limit = (allowExpand && !this.showAllTodoTasks) ? 30 : tasks.length;
		const displayedTasks = tasks.slice(0, limit);

		displayedTasks.forEach(task => {
			const isPaused = Boolean(task.isPaused || task.status === 'paused');
			const cardEl = listEl.createDiv({ cls: `sbm-task-card ${isPaused ? 'is-paused' : ''}` });
			colorTaskCard(cardEl, task, this.plugin.settings.colorRules);

			const infoEl = cardEl.createDiv({ cls: 'sbm-task-info' });

			const titleRow = infoEl.createDiv({ cls: 'sbm-task-title-row' });
			const titleEl = titleRow.createSpan({ cls: 'sbm-task-title sbm-clickable-link', text: plainLinks(task.title) });
			titleEl.title = t('dash.openTask', { path: task.filePath, line: task.lineNumber });
			titleEl.addEventListener('click', asyncHandler(async () => {
				await this.openTaskLocation(task);
			}));

			if (isPaused) {
				const pauseBadge = titleRow.createSpan({ cls: 'sbm-task-pause-indicator', text: t('preview.badge.paused') });
				pauseBadge.title = t('dash.pausedTooltip');
			}

			const fileEl = infoEl.createSpan({ cls: 'sbm-task-file sbm-clickable-link', text: `📄 ${task.filePath.split('/').pop()}:${task.lineNumber}` });
			fileEl.addEventListener('click', asyncHandler(async () => {
				await this.openTaskLocation(task);
			}));

			const metaEl = infoEl.createDiv({ cls: 'sbm-task-meta' });

			const dueTag = metaEl.createSpan({ cls: 'sbm-meta-tag due sbm-editable-tag', text: task.dueDate ? `📅 ${task.dueDate}` : t('dash.addDate') });
			dueTag.addEventListener('click', (e) => this.editDateInline(e.currentTarget as HTMLElement, task));

			const energyTag = metaEl.createSpan({ cls: 'sbm-meta-tag energy sbm-editable-tag', text: task.energy ? `⚡ ${task.energy}/10` : t('dash.addEnergy') });
			energyTag.addEventListener('click', (e) => this.editEnergyInline(e.currentTarget as HTMLElement, task));

			const piecesTag = metaEl.createSpan({ cls: 'sbm-meta-tag pieces sbm-editable-tag', text: task.pieces ? `🪙 ${task.pieces}` : t('dash.addCoins') });
			piecesTag.addEventListener('click', (e) => this.editPiecesInline(e.currentTarget as HTMLElement, task));

			const priorityLabelMap: Record<string, string> = {
				highest: '🔺 Highest',
				high: '⏫ High',
				medium: '🔼 Medium',
				normal: '⚪ Normal',
				low: '🔽 Low',
				lowest: '⏬ Lowest',
			};

			const priorityText = task.prioritySignifier || task.priorityTag || (task.priority ? priorityLabelMap[task.priority] : t('dash.addPriority'));
			const priorityTag = metaEl.createSpan({ cls: 'sbm-meta-tag priority sbm-editable-tag', text: priorityText });
			priorityTag.addEventListener('click', (e) => this.editPriorityInline(e.currentTarget as HTMLElement, task));

			const matrixAdapter = MatrixAdapterFactory.createAdapter(this.plugin.settings.matrixProvider, this.plugin.settings.customMatrixMapping);
			const currentQuad = matrixAdapter.getQuadrant(task);
			const matrixLabel = currentQuad ? `#${currentQuad.toUpperCase()}` : t('dash.addQuadrant');
			const matrixTag = metaEl.createSpan({ cls: 'sbm-meta-tag matrix sbm-editable-tag', text: task.matrixTag || matrixLabel });
			matrixTag.addEventListener('click', asyncHandler(() => this.editMatrixInline(task)));
			if (!MatrixFeature.isEnabled()) matrixTag.hide();

			const actionGroup = cardEl.createDiv({ cls: 'sbm-action-group' });

			const pauseBtn = actionGroup.createEl('button', {
				cls: `sbm-action-btn pause ${isPaused ? 'active' : ''}`,
				text: isPaused ? t('dash.resume') : t('preview.pause')
			});
			pauseBtn.title = isPaused ? t('dash.resumeTooltip') : t('dash.pauseTooltip');
			pauseBtn.addEventListener('click', asyncHandler(async () => {
				await this.togglePauseTask(task);
			}));

			const completeBtn = actionGroup.createEl('button', { cls: 'sbm-action-btn complete', text: t('preview.badge.complete') });
			completeBtn.title = t('dash.completeTooltip');
			completeBtn.addEventListener('click', asyncHandler(async () => {
				await this.completeTask(task);
				await this.render();
			}));

			const deferBtn = actionGroup.createEl('button', { cls: 'sbm-action-btn defer', text: t('dash.postpone') });
			deferBtn.title = t('dash.postponeTooltip');
			deferBtn.addEventListener('click', asyncHandler(async () => {
				await this.deferTaskDate(task);
				new Notice(t('dash.postponed', { title: task.title }));
				await this.render();
			}));

			const decomposeBtn = actionGroup.createEl('button', { cls: 'sbm-action-btn decompose', text: t('preview.badge.decompose') });
			decomposeBtn.title = t('dash.addSubtask');
			decomposeBtn.addEventListener('click', asyncHandler(async () => {
				await this.decomposeTask(task);
				new Notice(t('dash.subtaskAdded', { title: task.title }));
				await this.render();
			}));

			const deleteBtn = actionGroup.createEl('button', { cls: 'sbm-action-btn delete' });
			setIcon(deleteBtn, 'trash-2');
			deleteBtn.title = t('dash.deleteTooltip');
			let armTimer: number | null = null;
			const disarm = () => {
				deleteBtn.removeClass('is-armed');
				deleteBtn.empty();
				setIcon(deleteBtn, 'trash-2');
				deleteBtn.title = t('dash.deleteTooltip');
				armTimer = null;
			};
			deleteBtn.addEventListener('click', asyncHandler(async () => {
				if (armTimer === null) {
					deleteBtn.addClass('is-armed');
					deleteBtn.setText(t('preview.confirm'));
					deleteBtn.title = t('dash.confirmDelete');
					armTimer = window.setTimeout(disarm, 4000);
					return;
				}
				window.clearTimeout(armTimer);
				armTimer = null;
				const removed = await TaskCardWidget.deleteTask(this.plugin, task);
				if (removed) {
					new Notice(t('cal.taskDeleted', { title: task.title }));
					await this.render();
				} else {
					new Notice(t('cal.taskGone', { title: task.title }));
					disarm();
				}
			}));
		});

		if (allowExpand && tasks.length > 30) {
			const expandContainer = sectionEl.createDiv({ cls: 'sbm-expand-container' });
			const toggleBtn = expandContainer.createEl('button', {
				cls: 'sbm-expand-btn',
				text: this.showAllTodoTasks ? t('dash.showLess', { count: tasks.length }) : t('dash.showAll', { count: tasks.length })
			});
			toggleBtn.addEventListener('click', asyncHandler(async () => {
				this.showAllTodoTasks = !this.showAllTodoTasks;
				await this.render();
			}));
		}
	}

	private async openTaskLocation(task: ObsidianTask): Promise<void> {
		const normalized = normalizePath(task.filePath);
		const file = this.app.vault.getFileByPath(normalized) || this.app.vault.getAbstractFileByPath(normalized);
		if (file instanceof TFile) {
			const leaf = this.app.workspace.getLeaf(false);
			await leaf.openFile(file, { eState: { line: task.lineNumber - 1 } });
		}
	}

	private editDateInline(targetEl: HTMLElement, task: ObsidianTask): void {
		const current = task.dueDate || new Date().toISOString().split('T')[0];
		this.popover.open(targetEl, {
			title: t('dash.due'),
			type: 'date',
			initialValue: current,
			onSubmit: async (val) => {
				await this.mutateTaskLine(task, (line) => TaskMutator.setDueDate(line, val.trim() || null, this.plugin.settings));
				await this.render();
			}
		});
	}

	private editEnergyInline(targetEl: HTMLElement, task: ObsidianTask): void {
		const current = (task.energy || 5).toString();
		this.popover.open(targetEl, {
			title: t('dash.energyLevel'),
			type: 'number',
			initialValue: current,
			min: 1,
			max: 10,
			onSubmit: async (val) => {
				const parsed = parseInt(val, 10);
				if (isNaN(parsed)) return;
				await this.mutateTaskLine(task, (line) => TaskMutator.setControlledTag(line, 'energie', parsed, this.plugin.settings));
				await this.render();
			}
		});
	}

	private editPiecesInline(targetEl: HTMLElement, task: ObsidianTask): void {
		const current = (task.pieces || 1).toString();
		this.popover.open(targetEl, {
			title: t('dash.coinAmount'),
			type: 'number',
			initialValue: current,
			min: 1,
			max: 100,
			onSubmit: async (val) => {
				const parsed = parseInt(val, 10);
				if (isNaN(parsed)) return;
				await this.mutateTaskLine(task, (line) => TaskMutator.setControlledTag(line, 'pieces', parsed, this.plugin.settings));
				await this.render();
			}
		});
	}

	private editPriorityInline(targetEl: HTMLElement, task: ObsidianTask): void {
		this.popover.open(targetEl, {
			title: t('cal.priority'),
			type: 'priority-select',
			initialValue: task.priority || 'normal',
			onSubmit: async (val) => {
				await this.mutateTaskLine(task, (line) => TaskMutator.setPriority(line, val as TaskPriority, this.plugin.settings));
				await this.render();
			}
		});
	}

	private async editMatrixInline(task: ObsidianTask): Promise<void> {
		const matrixAdapter = MatrixAdapterFactory.createAdapter(this.plugin.settings.matrixProvider, this.plugin.settings.customMatrixMapping);
		const currentQuad = matrixAdapter.getQuadrant(task);

		const cycle: Record<string, MatrixQuadrant> = {
			q1: 'q2',
			q2: 'q3',
			q3: 'q4',
			q4: null,
			null: 'q1'
		};

		const nextQuad = cycle[currentQuad || 'null'];
		await this.mutateTaskLine(task, (line) => matrixAdapter.setQuadrant(line, nextQuad));
		await this.render();
	}

	private async togglePauseTask(task: ObsidianTask): Promise<void> {
		const isCurrentlyPaused = Boolean(task.isPaused || task.status === 'paused');
		const newPaused = !isCurrentlyPaused;
		await this.mutateTaskLine(task, (line) => TaskMutator.setPaused(line, newPaused, this.plugin.settings));
		new Notice(newPaused ? t('dash.pausedNotice', { title: task.title }) : t('dash.resumedNotice', { title: task.title }));
		await this.render();
	}

	private async mutateTaskLine(task: ObsidianTask, mutatorFn: (line: string) => string): Promise<void> {
		const normalized = normalizePath(task.filePath);
		const file = this.app.vault.getFileByPath(normalized) || this.app.vault.getAbstractFileByPath(normalized);
		if (!(file instanceof TFile)) return;

		await this.app.vault.process(file, (content) => {
			const isCRLF = content.includes('\r\n');
			const lines = isCRLF ? content.split('\r\n') : content.split('\n');
			let lineIdx = task.lineNumber - 1;

			if (lines[lineIdx] === undefined || !lines[lineIdx].includes(task.title)) {
				const cleanSearch = task.title.trim().toLowerCase();
				const found = lines.findIndex(l => l.includes('- [') && l.toLowerCase().includes(cleanSearch));
				if (found !== -1) lineIdx = found;
			}

			if (lines[lineIdx] !== undefined) {
				lines[lineIdx] = mutatorFn(lines[lineIdx]);
			}
			return isCRLF ? lines.join('\r\n') : lines.join('\n');
		});
	}

	private async loadAllVaultTasks(): Promise<ObsidianTask[]> {
		const files = (typeof this.app.vault.getMarkdownFiles === 'function') ? this.app.vault.getMarkdownFiles() : [];
		const results = await Promise.all(
			files.map(async (file) => {
				try {
					const content = (typeof this.app.vault.cachedRead === 'function')
						? await this.app.vault.cachedRead(file)
						: await this.app.vault.read(file);
					return TaskParser.parseAllTasks(content, file.path, this.plugin.settings);
				} catch {
					return [];
				}
			})
		);

		return getTaskExclusionRules(this.app, this.plugin.settings).filter(results.flat());
	}

	private async updateTaskStatus(task: ObsidianTask, inProgress: boolean): Promise<void> {
		await this.mutateTaskLine(task, (line) => TaskMutator.setCompleted(line, inProgress, undefined, this.plugin.settings));
	}

	private async completeTask(task: ObsidianTask): Promise<void> {
		const todayStr = new Date().toISOString().split('T')[0];
		try {
			this.plugin.isPluginPerformingTaskAction = true;
			this.plugin.recordUserCheckboxInteraction(task.filePath);
			await this.mutateTaskLine(task, (line) => TaskMutator.setCompleted(line, true, todayStr, this.plugin.settings));

			// Sans gamification, la tâche est cochée mais ne rapporte rien
			if (!this.plugin.isFeatureEnabled('gamification')) return;
			const res = GamificationService.processCompletion(task, this.plugin.pluginData, this.plugin.settings.matrixProvider);
			if (res.rewardGranted) {
				await this.plugin.savePluginData();
				// Solde lu après l'enregistrement : il inclut les pièces venues d'un autre appareil.
				new Notice(t('dash.doneNotice', { coins: res.coinsEarned, balance: this.plugin.pluginData.wallet.balance }));
			}
		} finally {
			this.plugin.isPluginPerformingTaskAction = false;
		}
	}

	private async deferTaskDate(task: ObsidianTask): Promise<void> {
		const tomorrow = new Date();
		tomorrow.setDate(tomorrow.getDate() + 1);
		const tomorrowStr = tomorrow.toISOString().split('T')[0];

		await this.mutateTaskLine(task, (line) => TaskMutator.setDueDate(line, tomorrowStr, this.plugin.settings));
	}

	private async decomposeTask(task: ObsidianTask): Promise<void> {
		const normalized = normalizePath(task.filePath);
		const file = this.app.vault.getFileByPath(normalized) || this.app.vault.getAbstractFileByPath(normalized);
		if (!(file instanceof TFile)) return;

		await this.app.vault.process(file, (content) => {
			const lines = content.split('\n');
			const lineIdx = task.lineNumber - 1;

			if (lines[lineIdx] !== undefined) {
				const subtaskLine = TaskMutator.createSubtaskLine(task.indentLevel, t('dash.newSubtask'));
				lines.splice(lineIdx + 1, 0, subtaskLine);
			}
			return lines.join('\n');
		});
	}
}
