import { t } from './i18n';
import { toText } from './utils/text';
import { Plugin, Notice, PluginSettingTab, App, TFile, normalizePath, Editor, MarkdownView, WorkspaceLeaf, setIcon, debounce, Command, MarkdownFileInfo } from 'obsidian';
import { localYmd } from './utils/date';
import { ColorRule, PriorityRule } from './services/displayRules';
import { TaskParser } from './parsers/taskParser';
import { CustomMatrixTagMapping, MatrixFeature } from './adapters/matrixAdapter';
import { TaskSyntaxConfig, DEFAULT_SYNTAX_CONFIG } from './models/syntaxConfig';
import { BriefingPreferences, DEFAULT_BRIEFING_PREFERENCES, normalizeBriefingPreferences } from './models/briefingPreferences';
import { BriefingMemory, normalizeBriefingMemory } from './models/briefingMemory';
import { DEFAULT_DAY_PLANNER_SETTINGS, DayPlanRecord, DayPlannerSettings, normalizeDayPlanStore, normalizeDayPlannerSettings } from './models/dayPlanner';
import { DayPlannerService } from './services/dayPlannerService';
import { DurationsModal } from './modals/durationsModal';
import { DashboardView, VIEW_TYPE_DASHBOARD } from './views/dashboardView';
import { GamificationHistoryView, VIEW_TYPE_GAMIFICATION_HISTORY } from './views/gamificationHistoryView';
import type { LLMProvider, LocalServer } from './models/llm';
import type { ModelChoice } from './services/modelChoice';
import { ChatView, VIEW_TYPE_CHAT } from './views/chatView';
import { BriefingView, VIEW_TYPE_BRIEFING } from './views/briefingView';
import { EveningReviewView, VIEW_TYPE_EVENING_REVIEW } from './views/eveningReviewView';
import { CalendarView, VIEW_TYPE_CALENDAR } from './views/calendarView';
import { TaskCalendarView, VIEW_TYPE_TASK_CALENDAR } from './views/taskCalendarView';
import { Wallet, Reward, CompletionEvent, StreakData, UserBadge, WorkflowCounts, RewardPurchase } from './models/gamification';
import { GamificationService, PluginData } from './services/gamificationService';
import { findDuplicateLeaves, LeafPlacement } from './services/viewLayout';
import { PluginDataSyncService, WalletBaseline } from './services/pluginDataSyncService';
import { SettingsPageManager, SettingsPageType } from './settings/settingsPageManager';
import { SettingGroup } from './settings/settingGroup';
import { MainPage } from './settings/pages/mainPage';
import { PromptsPage } from './settings/pages/promptsPage';
import { RewardsPage } from './settings/pages/rewardsPage';
import * as ObsidianApi from 'obsidian';
import type { SettingDefinitionItem, SettingPage } from 'obsidian';
import { EnergyLevelModal } from './modals/energyLevelModal';
import { GoogleCalendarSettings, DEFAULT_GOOGLE_CALENDAR_SETTINGS } from './models/googleCalendar';
import { ActionChain, normalizeChains } from './models/actionChain';
import { runChain } from './services/prompts/chainRunner';
import { ConfiguredPrompt, DEFAULT_CONFIGURED_PROMPTS, LEGACY_CORRECT_INSTRUCTIONS, localizeDefaultPrompts, normalizePrompt } from './models/prompt';
import { runPrompt, promptBlocker, editorContextInfo } from './services/prompts/promptRunner';
import { PromptLauncherModal } from './modals/promptLauncherModal';
import { VaultContextService } from './services/vaultContextService';
import { CalendarTaskSyncService } from './services/calendarTaskSyncService';
import { TaskStatusRegistry } from './models/taskStatusRegistry';
import { TaskExclusionSettings, DEFAULT_TASK_EXCLUSION_SETTINGS, getTaskExclusionRules } from './services/taskExclusionService';
import { DailyEntriesSettings, DEFAULT_DAILY_ENTRIES_SETTINGS } from './services/dailyEntriesService';
import { localizePresetNames, seedFilterPresets } from './services/calendarFilters';
import {
	FeatureKey,
	FeatureSettings,
	DEFAULT_FEATURE_SETTINGS,
	featureDefinition,
	isFeatureEnabled
} from './models/features';
import type { CalendarFilterPreset } from './services/calendarFilters';
import { DelegationFeature, DelegationSettings, DEFAULT_DELEGATION_SETTINGS } from './models/delegation';
import { AUTO_LIMIT } from './services/llmLimits';

import { asyncHandler } from './utils/asyncHandler';
/** Clé globale de l'instance active (voir `retirePreviousInstance`). */
const LIVE_INSTANCE_KEY = '__secondBrainManagerInstance';

/** Types de vue enregistrés par le plugin. */
const OWN_VIEW_TYPES = [
	VIEW_TYPE_DASHBOARD,
	VIEW_TYPE_GAMIFICATION_HISTORY,
	VIEW_TYPE_CHAT,
	VIEW_TYPE_BRIEFING,
	VIEW_TYPE_EVENING_REVIEW,
	VIEW_TYPE_CALENDAR,
	VIEW_TYPE_TASK_CALENDAR
];

export interface SecondBrainSettings extends TaskSyntaxConfig, GoogleCalendarSettings, TaskExclusionSettings, DailyEntriesSettings, FeatureSettings, DelegationSettings {
	energyLevel: number;
	defaultCoinsPerTask: number;
	/** Active la fonctionnalité des quadrants (matrice d'Eisenhower) dans tout le plugin */
	matrixEnabled: boolean;
	matrixProvider: 'focus-first' | 'task-matrix' | 'quad-tasks' | '4d-matrix' | 'custom';
	customMatrixMapping: CustomMatrixTagMapping;
	inboxFolder: string;
	templatesFolder: string;
	/** Dossiers des notes de projet et des fiches de personnes, séparés par des virgules ; vide : détection */
	projectFolders?: string;
	peopleFolders?: string;
	dailyNotesFolder: string;
	dailyNoteTemplatePath: string;
	autoOpenDailyNoteOnBriefing: boolean;

	// Vues ouvertes automatiquement (en arrière-plan) dans la barre latérale au démarrage
	startupSidebarViews: string[];

	// Densité visuelle de l'interface du plugin
	uiDensity: UiDensity;

	// Couleurs du calendrier (vide : couleur du thème)
	taskColorQ1: string;
	taskColorQ2: string;
	taskColorQ3: string;
	taskColorQ4: string;
	// Quadrants désactivés : couleur selon la priorité
	taskColorPrioHighest: string;
	taskColorPrioHigh: string;
	taskColorPrioMedium: string;
	taskColorPrioLow: string;
	taskColorPrioLowest: string;
	taskColorDefault: string;
	calendarTodayColor: string;

	// Préréglages de filtres du calendrier créés par l'utilisateur
	calendarFilterPresets: CalendarFilterPreset[];
	/** Vrai une fois les préréglages par défaut copiés dans la liste modifiable */
	calendarFilterPresetsSeeded: boolean;
	/** Préréglage appliqué à l'ouverture du calendrier (vide : derniers filtres utilisés) */
	calendarStartupPreset: string;
	/** Mode du calendrier étroit (barre latérale) à l'ouverture : dernier utilisé, liste ou grille horaire */
	calendarSidebarDefaultMode: 'last' | 'agenda' | 'day';
	/** Jauge d'énergie par jour dans le calendrier */
	calendarEnergyMeter: boolean;
	/** Capacité d'une journée normale, en points d'énergie */
	calendarEnergyCapacity: number;
	/** Aujourd'hui, la capacité suit le niveau d'énergie déclaré (5/10 = capacité normale) */
	calendarEnergyFollowLevel: boolean;
	/** Compter les événements Google minutés dans la charge */
	calendarEnergyCountEvents: boolean;
	/** Compter les entrées horodatées des notes quotidiennes dans la charge */
	calendarEnergyCountEntries: boolean;
	/** Points d'énergie par heure d'événement ou d'entrée */
	calendarEnergyPointsPerHour: number;
	/** Couleurs selon conditions : la première règle active qui correspond colore le bloc */
	colorRules: ColorRule[];
	/** Priorités dans les listes du calendrier : remonter, descendre ou masquer des blocs */
	priorityRules: PriorityRule[];

	// Titre de la section où l'IA ajoute les tâches acceptées (vide : détection automatique)
	taskInsertHeading: string;

	// Statuts de tâche lus dans les réglages du plugin Tasks (statuts personnalisés, statut suivant…)
	useTasksPluginStatuses: boolean;

	// Filtres de confidentialité & exclusion IA
	excludedFolders: string;
	excludedFiles: string;
	excludedTags: string;
	excludedProperties: string;

	// Éléments et règles de priorité IA (Briefing & planification)
	priorityTags: string;
	priorityProperties: string;

	// Instructions personnalisées pour les prompts du LLM
	customPromptInstructions: string;
	/** Profil, objectifs, rythme et forme souhaitée des briefings du matin et du soir. */
	briefingPrefs: BriefingPreferences;
	/** Planning de la journée (option) : semaine type et façon de l'afficher. */
	dayPlanner: DayPlannerSettings;
	/** Dossier des conversations du chat sauvegardées en notes. */
	chatFolder: string;

	// Paramètres de Reconnaissance Vocale (Voice-to-Text / STT)
	sttEngine: 'whisper-local' | 'web-speech';
	sttModel: 'whisper-tiny' | 'whisper-base' | 'whisper-small';
	sttLanguage: 'auto' | 'fr' | 'en';
	sttAutoSend: boolean;

	llmProvider: LLMProvider;
	llmEndpoint: string;
	llmModel: string;
	/** Adresses des serveurs locaux, retenues pendant qu'un autre fournisseur est actif */
	llmEndpoints?: Partial<Record<LLMProvider, string>>;
	/** Autres ordinateurs qui font tourner un modèle, en plus du premier de chaque sorte */
	localServers?: LocalServer[];
	/** Noms donnés aux serveurs locaux */
	serverNames?: Partial<Record<LLMProvider, string>>;
	/** Derniers modèles utilisés, le plus récent d'abord */
	recentModels?: ModelChoice[];
	/** Fenêtre de contexte du modèle (tokens), 0 = selon le fournisseur : fixe aussi la part des notes envoyées. */
	llmContextWindow: number;
	/** Longueur maximale d'une réponse du modèle (tokens), 0 = selon le fournisseur. */
	llmMaxOutputTokens: number;

	geminiSecretId?: string;
	openaiSecretId?: string;
	openrouterSecretId?: string;
	infomaniakSecretId?: string;
	unslothSecretId?: string;
	infomaniakProductId?: string;

	configuredPrompts?: ConfiguredPrompt[];
	/** Enchaînements d'étapes (actions IA, commandes, rangement) lancés d'un seul geste */
	actionChains?: ActionChain[];
}

/** Variable CSS globale ↔ réglage de couleur. */
export const CALENDAR_COLOR_VARS: Array<[string, keyof SecondBrainSettings]> = [
	['--sbm-color-q1', 'taskColorQ1'],
	['--sbm-color-q2', 'taskColorQ2'],
	['--sbm-color-q3', 'taskColorQ3'],
	['--sbm-color-q4', 'taskColorQ4'],
	['--sbm-color-prio-highest', 'taskColorPrioHighest'],
	['--sbm-color-prio-high', 'taskColorPrioHigh'],
	['--sbm-color-prio-medium', 'taskColorPrioMedium'],
	['--sbm-color-prio-low', 'taskColorPrioLow'],
	['--sbm-color-prio-lowest', 'taskColorPrioLowest'],
	['--sbm-color-task', 'taskColorDefault'],
	['--sbm-color-entry', 'dailyEntriesColor'],
	['--sbm-color-today', 'calendarTodayColor']
];

export const DEFAULT_SETTINGS: SecondBrainSettings = {
	...DEFAULT_SYNTAX_CONFIG,
	...DEFAULT_GOOGLE_CALENDAR_SETTINGS,
	...DEFAULT_TASK_EXCLUSION_SETTINGS,
	...DEFAULT_DAILY_ENTRIES_SETTINGS,
	...DEFAULT_FEATURE_SETTINGS,
	...DEFAULT_DELEGATION_SETTINGS,
	energyLevel: 5,
	defaultCoinsPerTask: 1,
	matrixEnabled: true,
	matrixProvider: 'task-matrix',
	customMatrixMapping: {
		q1Tag: '#q1',
		q2Tag: '#q2',
		q3Tag: '#q3',
		q4Tag: '#q4',
	},
	inboxFolder: '00 - Inbox',
	templatesFolder: 'Templates',
	projectFolders: '',
	peopleFolders: '',
	dailyNotesFolder: '04 - Journal',
	dailyNoteTemplatePath: '',
	autoOpenDailyNoteOnBriefing: true,

	startupSidebarViews: [],

	uiDensity: 'compact',

	taskColorQ1: '',
	taskColorQ2: '',
	taskColorQ3: '',
	taskColorQ4: '',
	taskColorPrioHighest: '',
	taskColorPrioHigh: '',
	taskColorPrioMedium: '',
	taskColorPrioLow: '',
	taskColorPrioLowest: '',
	taskColorDefault: '',
	calendarTodayColor: '',

	calendarFilterPresets: [],
	calendarFilterPresetsSeeded: false,
	calendarStartupPreset: '',
	calendarSidebarDefaultMode: 'last',
	calendarEnergyMeter: true,
	calendarEnergyCapacity: 15,
	calendarEnergyFollowLevel: true,
	calendarEnergyCountEvents: true,
	calendarEnergyCountEntries: true,
	calendarEnergyPointsPerHour: 2,
	colorRules: [],
	priorityRules: [],

	taskInsertHeading: '',

	useTasksPluginStatuses: true,

	excludedFolders: '',
	excludedFiles: '',
	excludedTags: '',
	excludedProperties: '',

	priorityTags: '',
	priorityProperties: '',

	customPromptInstructions: '',
	briefingPrefs: DEFAULT_BRIEFING_PREFERENCES,
	dayPlanner: DEFAULT_DAY_PLANNER_SETTINGS,
	chatFolder: 'Conversations IA',

	sttEngine: 'whisper-local',
	sttModel: 'whisper-base',
	sttLanguage: 'fr',
	sttAutoSend: false,

	llmProvider: 'gemini',
	llmEndpoint: 'https://generativelanguage.googleapis.com',
	llmModel: 'gemini-1.5-flash',
	llmContextWindow: AUTO_LIMIT,
	llmMaxOutputTokens: AUTO_LIMIT,

	geminiSecretId: undefined,
	openaiSecretId: undefined,
	openrouterSecretId: undefined,
	infomaniakSecretId: undefined,
	unslothSecretId: undefined,
	infomaniakProductId: undefined,
	configuredPrompts: [],
	actionChains: [],
};

interface StoredData {
	settings: SecondBrainSettings;
	/** Horodatage du dernier enregistrement des réglages (arbitrage entre deux appareils) */
	settingsUpdatedAt?: string;
	wallet: Wallet;
	rewards: Reward[];
	completionEvents: Record<string, CompletionEvent>;
	streak?: StreakData;
	badges?: Record<string, UserBadge>;
	workflowCounts?: WorkflowCounts;
	lastActiveSession?: string;
	rewardPurchases?: RewardPurchase[];
	deletedCompletions?: Record<string, string>;
	deletedPurchases?: Record<string, string>;
	gamificationResetAt?: string;
	walletBaseline?: WalletBaseline;
	briefingMemory?: BriefingMemory;
	dayPlan?: DayPlanRecord;
	dayPlansAhead?: DayPlanRecord[];
	dayPlanLines?: Record<string, string[]>;
}

const DEFAULT_STORED_DATA: StoredData = {
	settings: DEFAULT_SETTINGS,
	wallet: { balance: 0, lifetimeEarned: 0, lifetimeSpent: 0 },
	rewards: [
		{ id: 'pause-jeu', name: t('rewards.default.game.name'), description: t('rewards.default.game.desc'), cost: 20, enabled: true },
		{ id: 'pause-cafe', name: t('rewards.default.coffee.name'), description: t('rewards.default.coffee.desc'), cost: 10, enabled: true }
	],
	completionEvents: {},
	streak: { currentStreak: 0, longestStreak: 0 },
	badges: {},
	workflowCounts: {
		morningBriefings: 0,
		eveningReviews: 0,
		recoveries: 0,
		notesMovedOrCleaned: 0
	}
};

export type UiDensity = 'comfortable' | 'compact' | 'dense';

/** Vues pouvant être ouvertes automatiquement dans la barre latérale au démarrage (ordre des onglets). */
export const STARTUP_SIDEBAR_VIEWS: Array<{ type: string; name: string; icon: string }> = [
	{ type: VIEW_TYPE_DASHBOARD, name: t('view.dashboard'), icon: 'layout-dashboard' },
	{ type: VIEW_TYPE_TASK_CALENDAR, name: t('view.calendarFull'), icon: 'calendar-check-2' },
	{ type: VIEW_TYPE_BRIEFING, name: t('view.morningBriefing'), icon: 'sun' },
	{ type: VIEW_TYPE_EVENING_REVIEW, name: t('view.eveningReview'), icon: 'moon' },
	{ type: VIEW_TYPE_CHAT, name: t('view.chatFull'), icon: 'bot' },
	{ type: VIEW_TYPE_GAMIFICATION_HISTORY, name: t('view.coinHistory'), icon: 'coins' },
];

/** Icône et titre de chaque vue du plugin, pour redessiner les onglets non chargés. */
const VIEW_TAB_HEADERS: Record<string, { icon: string; title: string }> = {
	[VIEW_TYPE_DASHBOARD]: { icon: 'layout-dashboard', title: t('view.dashboard') },
	[VIEW_TYPE_TASK_CALENDAR]: { icon: 'calendar-check-2', title: t('view.calendar') },
	[VIEW_TYPE_BRIEFING]: { icon: 'sun', title: t('view.morningBriefing') },
	[VIEW_TYPE_EVENING_REVIEW]: { icon: 'moon', title: t('view.eveningReview') },
	[VIEW_TYPE_CHAT]: { icon: 'bot', title: t('view.chat') },
	[VIEW_TYPE_CALENDAR]: { icon: 'calendar', title: t('view.googleCalendar') },
	[VIEW_TYPE_GAMIFICATION_HISTORY]: { icon: 'coins', title: t('view.gamification') },
};

export default class SecondBrainPlugin extends Plugin {
	settings!: SecondBrainSettings;
	pluginData!: PluginData;

	private lastUserCheckboxTime = 0;
	private lastUserCheckboxFilePath: string | null = null;
	private lastUserEditorChangeTime = 0;
	private lastUserEditorFilePath: string | null = null;
	public isPluginPerformingTaskAction = false;
	private registeredPromptCommandIds = new Set<string>();
	private statusBarItemEl: HTMLElement | null = null;
	/** Dernier contenu écrit dans `data.json` par cette instance : distingue nos écritures de celles d'un autre appareil. */
	private lastWrittenData: string | null = null;
	/** Horodatage du dernier enregistrement des réglages sur cet appareil. */
	private settingsUpdatedAt: string | undefined;
	/** Empreinte du dernier état de gamification affiché, pour ne rafraîchir qu'en cas de changement. */
	private lastGamificationSignature: string | null = null;
	/** Icônes du ruban créées pour une fonctionnalité (clé « fonctionnalité:icône ») */
	private featureRibbons = new Map<string, HTMLElement>();
	/** Identifiants courts des commandes de fonctionnalités actuellement enregistrées */
	private featureCommandIds = new Set<string>();
	/** Ouverture des vues de démarrage en cours : évite qu'un second appel n'ouvre des doublons. */
	private startupSidebarViewsRun: Promise<void> | null = null;
	/** Nettoyage des doublons en cours : `detach()` déclenche lui-même un événement de mise en page. */
	private pruningDuplicateViews = false;

	/** Prompts enregistrés dans les réglages (actions intégrées comprises), complétés et migrés. */
	public getSettingsPrompts(): ConfiguredPrompt[] {
		if (!this.settings.configuredPrompts || this.settings.configuredPrompts.length === 0) {
			this.settings.configuredPrompts = JSON.parse(JSON.stringify(DEFAULT_CONFIGURED_PROMPTS)) as ConfiguredPrompt[];
		} else {
			for (const def of DEFAULT_CONFIGURED_PROMPTS) {
				if (!this.settings.configuredPrompts.some(p => p.id === def.id)) {
					this.settings.configuredPrompts.push(JSON.parse(JSON.stringify(def)) as ConfiguredPrompt);
				}
			}
			// Migration : met à jour le prompt de correction s'il n'a jamais été personnalisé
			const correct = this.settings.configuredPrompts.find(p => p.id === 'correct');
			const newDefault = DEFAULT_CONFIGURED_PROMPTS.find(p => p.id === 'correct');
			if (correct && newDefault && LEGACY_CORRECT_INSTRUCTIONS.includes(correct.systemInstruction)) {
				correct.systemInstruction = newDefault.systemInstruction;
			}
			localizeDefaultPrompts(this.settings.configuredPrompts);
		}
		const prompts = this.settings.configuredPrompts ?? (this.settings.configuredPrompts = []);
		prompts.forEach(p => normalizePrompt(p));
		return prompts;
	}

	/** Tous les prompts (actions intégrées et personnalisées). */
	public getPrompts(): ConfiguredPrompt[] {
		return this.getSettingsPrompts();
	}

	/** Enchaînements des réglages, nettoyés. */
	public getChains(): ActionChain[] {
		this.settings.actionChains = normalizeChains(this.settings.actionChains);
		return this.settings.actionChains;
	}

	public getPrompt(id: string): ConfiguredPrompt | undefined {
		return this.getPrompts().find(p => p.id === id);
	}


	/**
	 * Commandes de la palette des prompts personnalisés (réglages et notes). Resynchronisées à
	 * chaque appel : un prompt renommé, supprimé ou masqué met à jour sa commande.
	 */
	public registerCustomPromptCommands(): void {
		for (const id of this.registeredPromptCommandIds) this.removeCommandById(id);
		this.registeredPromptCommandIds.clear();
		if (!this.isFeatureEnabled('ai')) return;
		// Enchaînements : une commande chacun, sur la note active
		for (const chain of this.getChains()) {
			if (!chain.enabled || !chain.showInCommandPalette) continue;
			const commandId = `chain-${chain.id}`;
			this.registeredPromptCommandIds.add(commandId);
			this.addCommand({
				id: commandId,
				name: chain.name,
				icon: chain.icon || 'list-ordered',
				checkCallback: (checking: boolean) => {
					const file = this.app.workspace.getActiveFile();
					if (!file || file.extension !== 'md') return false;
					if (!checking) {
						const current = this.getChains().find(c => c.id === chain.id);
						if (current?.enabled) void runChain(this, current, file);
					}
					return true;
				}
			});
		}
		for (const prompt of this.getPrompts()) {
			if (prompt.actionType !== 'custom' || !prompt.enabled || !prompt.showInCommandPalette) continue;
			const commandId = `custom-prompt-${prompt.id}`;
			this.registeredPromptCommandIds.add(commandId);
			this.addCommand({
				id: commandId,
				name: prompt.name,
				icon: prompt.icon || 'sparkles',
				editorCallback: (editor: Editor, ctx: MarkdownView | MarkdownFileInfo) => {
					const current = this.getPrompt(prompt.id);
					if (current && current.enabled) void runPrompt(this, current, editor, ctx as MarkdownView);
				}
			});
		}
	}

	/** Lance une action (intégrée ou personnalisée) sur l'éditeur. */
	public executePromptAction(prompt: ConfiguredPrompt, editor: Editor, view: MarkdownView): void {
		void runPrompt(this, prompt, editor, view);
	}

	private runPromptById(id: string, editor: Editor, view: MarkdownView): void {
		const prompt = this.getPrompt(id);
		if (prompt) void runPrompt(this, prompt, editor, view);
	}

	async onload() {
		this.retirePreviousInstance();
		await this.loadPluginData();
		if (this.isSuperseded()) return;
		MatrixFeature.setEnabled(this.settings.matrixEnabled !== false);
		this.applyDelegationSettings();
		void this.touchActiveSession();
		this.registerCustomPromptCommands();
		await this.syncTasksPluginStatuses();
		if (this.isSuperseded()) return;
		this.applyUiDensity();
		this.register(() => this.forEachBody(body => body.removeClass('sbm-density-compact', 'sbm-density-dense')));
		this.applyCalendarColors();
		this.register(() => this.forEachBody(body => {
			CALENDAR_COLOR_VARS.forEach(([cssVar]) => body.style.removeProperty(cssVar));
			body.removeClass('sbm-tasks-by-priority');
		}));
		// Fenêtres détachées : leur <body> reçoit les mêmes classes et variables
		this.registerEvent(this.app.workspace.on('window-open', () => {
			this.applyUiDensity();
			this.applyCalendarColors();
		}));

		// Panneaux encore tenus par une instance précédente : reconstruits avec celle-ci
		this.app.workspace.onLayoutReady(() => void this.rebuildForeignViews());

		// Enregistrement des vues
		this.releaseLeftoverViewTypes();
		this.registerView(
			VIEW_TYPE_DASHBOARD,
			(leaf) => new DashboardView(leaf, this)
		);

		this.registerView(
			VIEW_TYPE_GAMIFICATION_HISTORY,
			(leaf) => new GamificationHistoryView(leaf, this)
		);

		this.registerView(
			VIEW_TYPE_CHAT,
			(leaf) => new ChatView(leaf, this)
		);

		this.registerView(
			VIEW_TYPE_BRIEFING,
			(leaf) => new BriefingView(leaf, this)
		);

		this.registerView(
			VIEW_TYPE_EVENING_REVIEW,
			(leaf) => new EveningReviewView(leaf, this)
		);

		this.registerView(
			VIEW_TYPE_CALENDAR,
			(leaf) => new CalendarView(leaf, this)
		);

		this.registerView(
			VIEW_TYPE_TASK_CALENDAR,
			(leaf) => new TaskCalendarView(leaf, this)
		);

		// Aperçu de la note au survol (Ctrl/Cmd) depuis le calendrier des tâches
		this.registerHoverLinkSource(VIEW_TYPE_TASK_CALENDAR, {
			display: t('view.taskCalendar'),
			defaultMod: true
		});

		// Icônes dans le ruban latéral
		this.addRibbonIcon('layout-dashboard', t('view.dashboard'), () => {
			void this.activateDashboardView();
		});

		// Icônes et commandes des fonctionnalités activables (calendrier, IA, briefings, gamification)
		this.syncFeatureUi();

		// Ouverture des vues choisies dans la barre latérale, en arrière-plan
		this.app.workspace.onLayoutReady(() => {
			this.closeDisabledFeatureViews();
			// En séquence : la fusion des anciens calendriers doit être terminée avant la vérification
			// des vues déjà ouvertes, sinon un calendrier converti serait ouvert une seconde fois.
			void (async () => {
				// Avant : un doublon resté dans `workspace.json` est restauré par Obsidian à chaque
				// démarrage ; on le retire pour repartir d'un onglet unique par vue.
				this.pruneDuplicateViewLeaves();
				await this.mergeLegacyCalendarLeaves();
				await this.openStartupSidebarViews();
				// Après : filet de sécurité si un onglet est apparu pendant les `await`.
				this.pruneDuplicateViewLeaves();
				this.watchDuplicateViewLeaves();
			})();
			// Après un rechargement du plugin, les onglets restés en arrière-plan perdent leur icône :
			// on la redessine tout de suite, puis une seconde fois une fois qu'Obsidian a reconstruit les onglets.
			this.restoreViewTabHeaders();
			window.setTimeout(() => this.restoreViewTabHeaders(), 400);
		});

		this.statusBarItemEl = this.addStatusBarItem();
		this.updateStatusBar();

		// Traçage des interactions utilisateur sur les cases à cocher dans l'interface Obsidian.
		// Écoute en phase de capture : le plugin Tasks arrête la propagation du clic sur les cases
		// de ses requêtes (stopPropagation), qui n'atteindrait donc jamais un écouteur classique.
		const onCheckboxEvent = (evt: Event) => {
			const target = evt.target as HTMLElement | null;
			if (!target || !target.classList) return;
			if (
				target.classList.contains('task-list-item-checkbox') ||
				target.classList.contains('cm-task-checkbox') ||
				(target.tagName === 'INPUT' && (target as HTMLInputElement).type === 'checkbox')
			) {
				this.recordUserCheckboxInteraction();
			}
		};
		const watchCheckboxes = (doc: Document) => {
			this.registerDomEvent(doc, 'click', onCheckboxEvent, { capture: true });
			this.registerDomEvent(doc, 'change', onCheckboxEvent, { capture: true });
		};
		watchCheckboxes(this.mainDocument());
		// Fenêtres détachées : leur document est distinct de celui de la fenêtre principale
		this.registerEvent(this.app.workspace.on('window-open', (win) => watchCheckboxes(win.doc)));

		// Traçage des modifications actives dans l'éditeur Markdown
		this.registerEvent(
			this.app.workspace.on('editor-change', (_editor, info) => {
				this.lastUserEditorChangeTime = Date.now();
				const activeFile = info?.file || this.app.workspace.getActiveFile();
				this.lastUserEditorFilePath = activeFile?.path || null;
			})
		);

		// Réglages du plugin Tasks modifiés (statuts personnalisés…) : on les relit et on actualise les vues
		const tasksSettingsChanged = debounce(async () => {
			await this.syncTasksPluginStatuses();
			this.refreshTaskViews();
		}, 800, true);
		// Nos propres données modifiées par un autre appareil (synchronisation des fichiers, plugin ouvert
		// des deux côtés) : on fusionne au lieu de laisser la dernière écriture écraser l'autre.
		const ownDataPath = normalizePath(`${this.app.vault.configDir}/plugins/${this.manifest.id}/data.json`);
		const ownDataChanged = debounce(() => {
			void this.reconcileExternalDataChange();
		}, 1500, true);
		this.registerEvent((this.app.vault as unknown as {
			on(name: 'raw', cb: (path: string) => void): import('obsidian').EventRef;
		}).on('raw', (path: string) => {
			if (path.endsWith('obsidian-tasks-plugin/data.json')) tasksSettingsChanged();
			else if (normalizePath(path) === ownDataPath) ownDataChanged();
		}));

		// Filet de sécurité : certains outils de synchronisation écrivent sans qu'Obsidian signale le
		// fichier. On revérifie donc à chaque retour sur la fenêtre (lecture de data.json, peu coûteuse).
		this.registerDomEvent(window, 'focus', () => ownDataChanged());

		// Planning écrit dans la note du jour : une ligne déplacée à la main se voit aussi dans le chat
		const planNoteChanged = debounce(() => void DayPlannerService.syncNote(this), 1500, true);
		// Écouteur automatique de complétion de tâches dans les fichiers Markdown
		this.registerEvent(
			this.app.vault.on('modify', async (file) => {
				if (file instanceof TFile && file.extension === 'md') {
					if (DayPlannerService.hasLines(this)) planNoteChanged();
					await this.checkFileForCompletedTasks(file);
				}
			})
		);

		// Commandes de la palette
		this.addCommand({
			id: 'ouvrir-dashboard',
			name: t('command.openDashboard'),
			callback: () => {
				void this.activateDashboardView();
			}
		});

		this.addCommand({
			id: 'indiquer-energie',
			name: t('command.setEnergy'),
			callback: () => {
				new EnergyLevelModal(this.app, this).open();
			}
		});

		this.addCommand({
			id: 'analyser-taches',
			name: t('command.scanTasks'),
			callback: async () => {
				const files = this.app.vault.getMarkdownFiles();
				const rules = getTaskExclusionRules(this.app, this.settings);
				let count = 0;
				let excluded = 0;
				for (const file of files) {
					const content = await this.app.vault.cachedRead(file);
					const tasks = TaskParser.parseAllTasks(content, file.path, this.settings);
					const kept = rules.filter(tasks).length;
					count += kept;
					excluded += tasks.length - kept;
				}
				new Notice(t('notice.scanDone', { count, excluded: excluded ? t('notice.scanExcluded', { excluded }) : '' }));
			}
		});

		// Commandes contextuelles d'édition IA sur les notes
		// Intégration dynamique des Prompts & Actions IA dans le menu contextuel clic-droit
		this.registerEvent(
			this.app.workspace.on('editor-menu', (menu, editor, view) => {
				if (!this.isFeatureEnabled('ai')) return;
				const info = editorContextInfo(this.app, editor, (view as MarkdownView).file ?? null);
				const prompts = this.getPrompts().filter(p => p.enabled && p.showInContextMenu && !promptBlocker(p, info));
				const chains = this.getChains().filter(c => c.enabled && c.showInContextMenu && c.steps.length);
				const file = (view as MarkdownView).file;
				if (prompts.length === 0 && (chains.length === 0 || !file)) return;
				menu.addSeparator();
				if (file) {
					for (const chain of chains) {
						menu.addItem(item => item
							.setTitle(`Second Brain: ${chain.name}`)
							.setIcon(chain.icon || 'list-ordered')
							.onClick(() => void runChain(this, chain, file)));
					}
				}
				for (const prompt of prompts) {
					menu.addItem((item) => {
						const title = prompt.name.startsWith('Second Brain') ? prompt.name : `Second Brain: ${prompt.name}`;
						item.setTitle(title)
							.setIcon(prompt.icon || 'sparkles')
							.onClick(() => this.executePromptAction(prompt, editor, view as MarkdownView));
					});
				}
			})
		);

		// Enchaînements aussi au clic droit sur une note (explorateur de fichiers, onglet)
		this.registerEvent(
			this.app.workspace.on('file-menu', (menu, file) => {
				if (!this.isFeatureEnabled('ai') || !(file instanceof TFile) || file.extension !== 'md') return;
				const chains = this.getChains().filter(c => c.enabled && c.showInContextMenu && c.steps.length);
				for (const chain of chains) {
					menu.addItem(item => item
						.setTitle(`Second Brain: ${chain.name}`)
						.setIcon(chain.icon || 'list-ordered')
						.onClick(() => void runChain(this, chain, file)));
				}
			})
		);

		this.addSettingTab(new SecondBrainSettingTab(this.app, this));
	}

	/**
	 * Lit les statuts de tâche définis dans le plugin Tasks (data.json de son dossier) pour les
	 * interpréter comme lui : statuts personnalisés, statut suivant, non-tâches, filtre global.
	 * Retourne le nombre de statuts chargés (0 si Tasks est absent ou l'option désactivée).
	 */
	public async syncTasksPluginStatuses(): Promise<number> {
		if (this.settings.useTasksPluginStatuses === false) {
			TaskStatusRegistry.reset();
			return 0;
		}
		try {
			const path = normalizePath(`${this.app.vault.configDir}/plugins/obsidian-tasks-plugin/data.json`);
			if (!(await this.app.vault.adapter.exists(path))) {
				TaskStatusRegistry.reset();
				return 0;
			}
			const conf = TaskStatusRegistry.parseTasksPluginData(JSON.parse(await this.app.vault.adapter.read(path)));
			if (!conf) {
				TaskStatusRegistry.reset();
				return 0;
			}
			TaskStatusRegistry.configure(conf);
			return conf.statuses.length;
		} catch (e) {
			console.warn('[Second Brain Manager] Lecture des réglages du plugin Tasks impossible :', e);
			TaskStatusRegistry.reset();
			return 0;
		}
	}

	/** Recharge les vues qui listent des tâches (après un changement de règles ou de statuts). */
	public refreshTaskViews(): void {
		this.app.workspace.getLeavesOfType(VIEW_TYPE_TASK_CALENDAR).forEach(leaf => {
			if (leaf.view instanceof TaskCalendarView) void leaf.view.refresh();
		});
		this.app.workspace.getLeavesOfType(VIEW_TYPE_DASHBOARD).forEach(leaf => {
			if (leaf.view instanceof DashboardView) void leaf.view.render();
		});
	}

	/** Le planning de la journée a changé : calendrier, cartes du briefing et du chat. */
	public refreshDayPlanViews(): void {
		this.app.workspace.getLeavesOfType(VIEW_TYPE_TASK_CALENDAR).forEach(leaf => {
			if (leaf.view instanceof TaskCalendarView) leaf.view.refreshDayPlan();
		});
		this.app.workspace.getLeavesOfType(VIEW_TYPE_BRIEFING).forEach(leaf => {
			if (leaf.view instanceof BriefingView) leaf.view.refreshDayPlan();
		});
		this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT).forEach(leaf => {
			if (leaf.view instanceof ChatView) leaf.view.refreshDayPlan();
		});
	}

	/** Recharge la vue des pièces et trophées (ex. après activation / désactivation des quadrants). */
	public refreshGamificationViews(): void {
		this.app.workspace.getLeavesOfType(VIEW_TYPE_GAMIFICATION_HISTORY).forEach(leaf => {
			if (leaf.view instanceof GamificationHistoryView) void leaf.view.render();
		});
	}

	/**
	 * Empreinte de l'état de gamification affiché (solde, historique, série, trophées, échanges).
	 * Elle sert à ne rafraîchir les vues que lorsque l'affichage changerait vraiment.
	 */
	private getGamificationSignature(): string {
		if (!this.pluginData) return '';
		const w = this.pluginData.wallet;
		const unlocked = Object.values(this.pluginData.badges || {}).filter(b => b?.unlockedAt).length;
		return [
			w.balance,
			w.lifetimeEarned,
			w.lifetimeSpent,
			Object.keys(this.pluginData.completionEvents || {}).length,
			(this.pluginData.rewardPurchases || []).length,
			(this.pluginData.rewards || []).length,
			this.pluginData.streak?.currentStreak || 0,
			this.pluginData.streak?.longestStreak || 0,
			unlocked
		].join('|');
	}

	/** Rafraîchissement groupé des vues qui affichent des pièces (plusieurs changements rapprochés = un seul rendu). */
	private readonly refreshCoinViews = debounce(() => {
		this.updateStatusBar();
		this.refreshGamificationViews();
		this.app.workspace.getLeavesOfType(VIEW_TYPE_DASHBOARD).forEach(leaf => {
			if (leaf.view instanceof DashboardView) void leaf.view.render();
		});
	}, 120, false);

	/**
	 * À appeler après toute modification des pièces : barre d'état, vue « Gamification & Trophées » et
	 * tableau de bord sont remis à jour tout de suite, sans attendre une réouverture de la vue.
	 */
	public notifyGamificationChanged(force = false): void {
		if (!this.pluginData) return;
		const signature = this.getGamificationSignature();
		if (!force && signature === this.lastGamificationSignature) return;
		this.lastGamificationSignature = signature;
		this.updateStatusBar();
		this.refreshCoinViews();
	}

	/* ======================================================================
	   Fonctionnalités activables (calendrier, IA, briefings, gamification)
	   ====================================================================== */

	/** Vues propres à chaque fonctionnalité : fermées dès qu’elle est désactivée. */
	private static readonly FEATURE_VIEWS: Record<FeatureKey, string[]> = {
		calendar: [VIEW_TYPE_TASK_CALENDAR, VIEW_TYPE_CALENDAR],
		ai: [VIEW_TYPE_CHAT],
		briefings: [VIEW_TYPE_BRIEFING, VIEW_TYPE_EVENING_REVIEW],
		gamification: [VIEW_TYPE_GAMIFICATION_HISTORY],
		delegated: [],
		dayPlanner: []
	};

	public isFeatureEnabled(key: FeatureKey): boolean {
		return isFeatureEnabled(this.settings, key);
	}

	/**
	 * Personnes dans les tâches : active la lecture du jeton (et son sens) dans le parseur.
	 * Rien n'est lu (ni affiché) tant que la fonctionnalité est coupée.
	 */
	public applyDelegationSettings(): void {
		const before = DelegationFeature.signature();
		DelegationFeature.configure(
			this.isFeatureEnabled('delegated'),
			this.settings.delegatedTaskToken,
			this.settings.delegationMode,
			this.settings.delegationMyNames
		);
		const after = DelegationFeature.signature();
		// Les tâches déjà lues par le calendrier doivent être relues avec la nouvelle règle
		if (before !== after) this.app.workspace.trigger('sbm:delegation-changed');
	}

	/** Fonctionnalité dont dépend une vue (null : vue toujours disponible, ex. tableau de bord). */
	public featureOfViewType(viewType: string): FeatureKey | null {
		for (const [key, views] of Object.entries(SecondBrainPlugin.FEATURE_VIEWS)) {
			if (views.includes(viewType)) return key as FeatureKey;
		}
		return null;
	}

	public isViewTypeEnabled(viewType: string): boolean {
		const feature = this.featureOfViewType(viewType);
		return !feature || this.isFeatureEnabled(feature);
	}

	/** Vue d’une fonctionnalité désactivée : on prévient au lieu d’ouvrir. */
	private featureUnavailable(key: FeatureKey): boolean {
		if (this.isFeatureEnabled(key)) return false;
		const def = featureDefinition(key);
		new Notice(t('notice.featureDisabled', { name: def.name }));
		return true;
	}

	/** Icônes du ruban qui dépendent d’une fonctionnalité. */
	private featureRibbonDefs(): Array<{ feature: FeatureKey; icon: string; title: string; click: (evt: MouseEvent) => unknown }> {
		return [
			{ feature: 'briefings', icon: 'sun', title: t('ribbon.morningBriefing'), click: () => this.activateBriefingView() },
			{ feature: 'briefings', icon: 'moon', title: t('view.eveningReview'), click: () => this.activateEveningReviewView() },
			{
				feature: 'calendar',
				icon: 'calendar-check-2',
				title: t('view.calendarFull'),
				// Ctrl/Cmd + clic : ouverture en grand dans la vue principale
				click: (evt: MouseEvent) => this.activateTaskCalendarView(evt.ctrlKey || evt.metaKey ? 'main' : 'sidebar')
			},
			{ feature: 'gamification', icon: 'coins', title: t('view.coinHistory'), click: () => this.activateHistoryView() },
			{ feature: 'ai', icon: 'bot', title: t('view.chat'), click: () => this.activateChatView() }
		];
	}

	/** Commandes qui dépendent d’une fonctionnalité (retirées de la palette quand elle est désactivée). */
	private featureCommandDefs(): Array<{ feature: FeatureKey; command: Command }> {
		return [
			{ feature: 'briefings', command: { id: 'ouvrir-briefing', name: t('command.openBriefing'), callback: () => void this.activateBriefingView() } },
			{ feature: 'briefings', command: { id: 'ouvrir-revue-soir', name: t('command.openEveningReview'), callback: () => void this.activateEveningReviewView() } },
			{ feature: 'briefings', command: { id: 'ouvrir-reprise-pause', name: t('command.resumeAfterBreak'), callback: () => void this.activateRecoveryView() } },
			{ feature: 'dayPlanner', command: { id: 'planifier-ma-journee', name: t('command.planDay'), icon: 'calendar-range', callback: () => void this.startDayPlanning() } },
			{ feature: 'dayPlanner', command: { id: 'comparer-durees', name: t('durations.title'), icon: 'timer', callback: () => new DurationsModal(this.app, this).open() } },
			{ feature: 'dayPlanner', command: { id: 'planifier-demain', name: t('command.planTomorrow'), icon: 'calendar-plus', callback: () => void this.startDayPlanning(true) } },
			{ feature: 'ai', command: { id: 'ouvrir-chat-ia', name: t('command.openChat'), callback: () => void this.activateChatView() } },
			{
				feature: 'ai',
				command: {
					id: 'inclure-dossier-exclu-chat',
					name: t('command.includeExcludedFolder'),
					callback: async () => {
						await this.activateChatView();
						const chatLeaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT)[0];
						if (chatLeaf && chatLeaf.view instanceof ChatView) {
							chatLeaf.view.openIncludeExcludedFolderModal();
						}
					}
				}
			},
			{ feature: 'calendar', command: { id: 'ouvrir-calendrier-taches', name: t('command.openCalendarSidebar'), callback: () => void this.activateTaskCalendarView('sidebar') } },
			{ feature: 'calendar', command: { id: 'ouvrir-calendrier-taches-grand', name: t('command.openCalendarMain'), callback: () => void this.activateTaskCalendarView('main') } },
			{ feature: 'calendar', command: { id: 'ouvrir-agenda-google', name: t('command.openGoogleCalendar'), callback: () => void this.activateCalendarView() } },
			{
				feature: 'calendar',
				command: {
					id: 'importer-rdv-note-quotidienne',
					name: t('command.importEvents'),
					callback: async () => {
						const res = await CalendarTaskSyncService.syncCalendarEventsToDailyNote(this.app, this, { openDailyNote: true });
						if (!res.success) {
							new Notice(t('notice.importError', { error: res.error || t('notice.importErrorGeneric') }));
							return;
						}
						if (res.eventsFound === 0) {
							new Notice(t('notice.importNone', { date: res.date }));
							return;
						}
						if (res.tasksCreated === 0) {
							new Notice(t('notice.importAllPresent', { count: res.eventsFound }));
							return;
						}
						const alreadyText = res.tasksAlreadyExisting > 0 ? t('notice.importAlready', { count: res.tasksAlreadyExisting }) : '';
						new Notice(t('notice.importDone', { count: res.tasksCreated, already: alreadyText }));
					}
				}
			},
			{ feature: 'gamification', command: { id: 'ouvrir-historique-pieces', name: t('command.openCoinHistory'), callback: () => void this.activateHistoryView() } },
			// Commandes contextuelles d’édition IA sur les notes
			{ feature: 'ai', command: { id: 'lancer-action-ia', name: t('command.runAiAction'), icon: 'sparkles', editorCallback: (editor: Editor, ctx: MarkdownView | MarkdownFileInfo) => new PromptLauncherModal(this.app, this, editor, ctx as MarkdownView).open() } },
			{ feature: 'ai', command: { id: 'extraire-taches-note', name: t('command.extractTasks'), editorCallback: (editor: Editor, ctx: MarkdownView | MarkdownFileInfo) => this.runPromptById('extract_tasks', editor, ctx as MarkdownView) } },
			{ feature: 'ai', command: { id: 'decomposer-tache-curseur', name: t('command.breakdownTask'), editorCallback: (editor: Editor, ctx: MarkdownView | MarkdownFileInfo) => this.runPromptById('breakdown_task', editor, ctx as MarkdownView) } },
			{ feature: 'ai', command: { id: 'resumer-note-selection', name: t('command.summarize'), editorCallback: (editor: Editor, ctx: MarkdownView | MarkdownFileInfo) => this.runPromptById('summarize', editor, ctx as MarkdownView) } },
			{ feature: 'ai', command: { id: 'reformuler-selection', name: t('command.rephrase'), editorCallback: (editor: Editor, ctx: MarkdownView | MarkdownFileInfo) => this.runPromptById('rephrase', editor, ctx as MarkdownView) } },
			{ feature: 'ai', command: { id: 'corriger-sans-reformuler', name: t('command.correct'), editorCallback: (editor: Editor, ctx: MarkdownView | MarkdownFileInfo) => this.runPromptById('correct', editor, ctx as MarkdownView) } }
		];
	}

	/**
	 * Aligne l’interface sur les fonctionnalités actives : icônes du ruban, commandes de la palette,
	 * vues ouvertes et barre d’état. Appelée au chargement et à chaque changement de réglage.
	 */
	public syncFeatureUi(): void {
		this.applyDelegationSettings();
		for (const def of this.featureRibbonDefs()) {
			const key = `${def.feature}:${def.icon}`;
			const existing = this.featureRibbons.get(key);
			const enabled = this.isFeatureEnabled(def.feature);
			if (enabled && !existing) {
				this.featureRibbons.set(key, this.addRibbonIcon(def.icon, def.title, asyncHandler(def.click)));
			} else if (!enabled && existing) {
				existing.remove();
				this.featureRibbons.delete(key);
			}
		}

		for (const def of this.featureCommandDefs()) {
			const enabled = this.isFeatureEnabled(def.feature);
			const registered = this.featureCommandIds.has(def.command.id);
			if (enabled && !registered) {
				this.addCommand(def.command);
				this.featureCommandIds.add(def.command.id);
			} else if (!enabled && registered) {
				this.removeCommandById(def.command.id);
				this.featureCommandIds.delete(def.command.id);
			}
		}

		this.registerCustomPromptCommands();

		this.closeDisabledFeatureViews();
		this.updateStatusBar();
	}

	/** Retire une commande de la palette (API interne : absente des types publics d’Obsidian). */
	private removeCommandById(id: string): void {
		const commands = (this.app as unknown as { commands?: { removeCommand?: (fullId: string) => void } }).commands;
		commands?.removeCommand?.(`${this.manifest.id}:${id}`);
	}

	/**
	 * Onglets d'un type de vue donné, onglets non chargés compris (« deferred », Obsidian ≥ 1.7).
	 * `getLeavesOfType` interroge la vue instanciée et peut donc ignorer un onglet restauré mais pas
	 * encore chargé ; on lit l'état déclaré du volet, qui est renseigné dès la restauration.
	 */
	/** Charge un onglet resté en arrière-plan, pour que `leaf.view` soit la vue réelle et non `DeferredView`. */
	private async loadLeafIfDeferred(leaf: WorkspaceLeaf): Promise<void> {
		if (!leaf.isDeferred) return;
		try {
			await leaf.loadIfDeferred();
		} catch (e) {
			console.warn("[Second Brain Manager] Chargement de l'onglet impossible :", e);
		}
	}

	private getLeavesByViewType(viewType: string): WorkspaceLeaf[] {
		const leaves: WorkspaceLeaf[] = [];
		this.app.workspace.iterateAllLeaves(leaf => {
			if (leaf.getViewState()?.type === viewType) leaves.push(leaf);
		});
		return leaves;
	}

	/** Emplacement d'un onglet : les vues du plugin n'existent qu'en un exemplaire par emplacement. */
	private leafPlacement(leaf: WorkspaceLeaf): LeafPlacement {
		const root = leaf.getRoot();
		if (root === this.app.workspace.rightSplit) return 'right';
		if (root === this.app.workspace.leftSplit) return 'left';
		return 'main';
	}

	/**
	 * Ferme les onglets du plugin présents en double au même endroit, en conservant le premier
	 * (celui restauré par Obsidian, qui a gardé son état).
	 *
	 * Filet de sécurité nécessaire : un doublon créé une fois est enregistré dans
	 * `workspace.json`, puis restauré par Obsidian à chaque démarrage suivant. Vérifier
	 * avant d'ouvrir ne suffit donc pas : il faut aussi nettoyer l'existant.
	 * Le calendrier reste autorisé à la fois en barre latérale et en vue principale.
	 */
	private pruneDuplicateViewLeaves(): number {
		if (this.pruningDuplicateViews) return 0;
		this.pruningDuplicateViews = true;
		const all: WorkspaceLeaf[] = [];
		this.app.workspace.iterateAllLeaves(leaf => { all.push(leaf); });
		// Uniquement les vues du plugin : on ne touche ni aux onglets d'Obsidian ni à ceux des autres plugins
		const duplicates = findDuplicateLeaves(
			all,
			leaf => leaf.getViewState()?.type,
			leaf => this.leafPlacement(leaf),
			type => Boolean(VIEW_TAB_HEADERS[type])
		);
		try {
			for (const leaf of duplicates) leaf.detach();
		} finally {
			this.pruningDuplicateViews = false;
		}
		if (duplicates.length > 0) {
			console.debug(`[Second Brain Manager] ${duplicates.length} onglet(s) en double fermé(s).`);
		}
		return duplicates.length;
	}

	/**
	 * Surveille en continu l'apparition d'onglets du plugin en double.
	 *
	 * Une seule vérification au démarrage ne suffit pas : Obsidian construit les onglets d'une
	 * barre latérale repliée plus tard, parfois bien après `onLayoutReady` (quand elle est dépliée).
	 * Un doublon pourrait donc apparaître après notre vérification initiale.
	 *
	 * Fermer un onglet ainsi reste sûr : les vues du plugin sont des singletons, chaque commande et
	 * chaque icône réutilise l'onglet existant au lieu d'en créer un second au même endroit.
	 */
	private watchDuplicateViewLeaves(): void {
		const prune = debounce(() => this.pruneDuplicateViewLeaves(), 300, false);
		this.registerEvent(this.app.workspace.on('layout-change', () => prune()));
	}

	/** Ferme les vues des fonctionnalités désactivées (elles resteraient ouvertes après un changement). */
	private closeDisabledFeatureViews(): void {
		for (const [key, views] of Object.entries(SecondBrainPlugin.FEATURE_VIEWS)) {
			if (this.isFeatureEnabled(key as FeatureKey)) continue;
			for (const viewType of views) {
				this.getLeavesByViewType(viewType).forEach(leaf => leaf.detach());
			}
		}
	}

	/** Applique la densité choisie via une classe sur <body> (lue par styles.css). */
	public applyUiDensity(): void {
		const density = this.settings.uiDensity || 'compact';
		this.forEachBody(body => {
			body.toggleClass('sbm-density-compact', density === 'compact');
			body.toggleClass('sbm-density-dense', density === 'dense');
		});
	}

	/** Couleurs choisies dans les réglages, exposées en variables CSS (vues, aperçus et fantômes de glisser). */
	public applyCalendarColors(): void {
		const byPriority = this.settings.matrixEnabled === false;
		this.forEachBody(body => {
			for (const [cssVar, key] of CALENDAR_COLOR_VARS) {
				const value = toText(this.settings[key]).trim();
				if (value) body.style.setProperty(cssVar, value);
				else body.style.removeProperty(cssVar);
			}
			// Sans quadrants, les tâches sont colorées selon leur priorité
			body.toggleClass('sbm-tasks-by-priority', byPriority);
		});
	}

	/** Document de la fenêtre principale. */
	private mainDocument(): Document {
		return this.app.workspace.containerEl?.doc ?? activeDocument;
	}

	/** <body> de la fenêtre principale et de chaque fenêtre détachée ouverte. */
	private forEachBody(fn: (body: HTMLElement) => void): void {
		const docs = new Set<Document>([this.mainDocument()]);
		this.app.workspace.iterateAllLeaves(leaf => {
			const doc = leaf.view?.containerEl?.doc;
			if (doc) docs.add(doc);
		});
		docs.forEach(doc => fn(doc.body));
	}

	/** Applique un changement de couleur : variables CSS et couleurs des agendas, sans recharger les événements. */
	public refreshCalendarColors(): void {
		this.applyCalendarColors();
		this.app.workspace.getLeavesOfType(VIEW_TYPE_TASK_CALENDAR).forEach(leaf => {
			if (leaf.view instanceof TaskCalendarView) leaf.view.recolor();
		});
	}

	/**
	 * Deux rechargements simultanés (ex. developer-toolbox et un rechargement manuel) peuvent
	 * laisser l'instance précédente active : ses vues restent enregistrées (la nouvelle échoue
	 * alors avec « existing view type ») et ses menus agissent avec ses anciens réglages.
	 * On la décharge avant de s'installer.
	 */
	private retirePreviousInstance(): void {
		const registry = window as unknown as Record<string, SecondBrainPlugin | undefined>;
		const previous = registry[LIVE_INSTANCE_KEY];
		if (previous && previous !== this) {
			try {
				previous.unload();
			} catch (err) {
				console.warn('[Second Brain Manager] Ancienne instance non déchargée :', err);
			}
		}
		registry[LIVE_INSTANCE_KEY] = this;
		this.register(() => {
			if (registry[LIVE_INSTANCE_KEY] === this) delete registry[LIVE_INSTANCE_KEY];
		});
	}

	/**
	 * Une autre instance a démarré pendant un `await` de ce chargement (rechargements
	 * simultanés) : celle-ci a été déchargée et ne doit plus rien enregistrer.
	 */
	private isSuperseded(): boolean {
		return (window as unknown as Record<string, unknown>)[LIVE_INSTANCE_KEY] !== this;
	}

	/** Types de vue encore tenus par une instance qui n'a pas été déchargée (anciennes versions). */
	private releaseLeftoverViewTypes(): void {
		const views = (this.app as unknown as { viewRegistry?: { viewByType: Record<string, unknown>; unregisterView(type: string): void } }).viewRegistry;
		for (const type of OWN_VIEW_TYPES) {
			if (views?.viewByType[type]) views.unregisterView(type);
		}
	}

	/** Recrée les panneaux du plugin rattachés à une autre instance (boutons inactifs, anciens réglages). */
	private async rebuildForeignViews(): Promise<void> {
		for (const type of OWN_VIEW_TYPES) {
			for (const leaf of this.app.workspace.getLeavesOfType(type)) {
				if ((leaf as WorkspaceLeaf & { isDeferred?: boolean }).isDeferred) continue;
				const owner = (leaf.view as unknown as { plugin?: unknown }).plugin;
				if (!owner || owner === this) continue;
				const state = leaf.getViewState();
				await leaf.setViewState({ type: 'empty' });
				await leaf.setViewState(state);
			}
		}
	}

	onunload() {
		// Nettoyage automatique assuré par Obsidian pour les vues et événements enregistrés
	}

	public recordUserCheckboxInteraction(filePath?: string): void {
		this.lastUserCheckboxTime = Date.now();
		const targetPath = filePath || this.app.workspace.getActiveFile()?.path;
		this.lastUserCheckboxFilePath = targetPath || null;
	}

	public isLocalUserTaskCheck(filePath: string): boolean {
		const now = Date.now();
		const isRecentPluginAction = this.isPluginPerformingTaskAction;
		const isRecentCheckbox = (now - this.lastUserCheckboxTime < 3500);
		const isRecentEditor = (now - this.lastUserEditorChangeTime < 3500) && (!this.lastUserEditorFilePath || this.lastUserEditorFilePath === filePath);
		return isRecentPluginAction || isRecentCheckbox || isRecentEditor;
	}

	public async checkFileForCompletedTasks(file: TFile): Promise<void> {
		// Gamification désactivée : aucune pièce distribuée, aucun historique enregistré
		if (!this.isFeatureEnabled('gamification')) return;
		// Tâches exclues par les règles (chemin, tag, mot, statut, sous-tâche d'une exclue) : aucune pièce
		const exclusionRules = getTaskExclusionRules(this.app, this.settings);
		if (exclusionRules.isPathExcluded(file.path)) return;
		const isLocal = this.isLocalUserTaskCheck(file.path);
		const content = await this.app.vault.read(file);
		const tasks = exclusionRules.filter(TaskParser.parseAllTasks(content, file.path, this.settings));

		let dataModified = false;
		let awardedTasks = 0;
		let awardedCoins = 0;
		const unlockedBadges = new Map<string, { name: string; description: string }>();
		// Doublons exacts (même titre, même date ✅) dans le fichier : numérotés pour rester distincts
		const seen = new Map<string, number>();

		for (const task of tasks) {
			// Tâche attribuée à quelqu'un d'autre : ses pièces ne sont pas les miennes
			if (task.forOthers && DelegationFeature.hidesOthers()) continue;
			if (task.completed || task.status === 'done') {
				const baseId = GamificationService.getStableTaskId(task);
				const occurrence = seen.get(baseId) || 0;
				seen.set(baseId, occurrence + 1);
				if (isLocal) {
					const res = GamificationService.processCompletion(task, this.pluginData, this.settings.matrixProvider, undefined, occurrence);
					if (res.rewardGranted) {
						dataModified = true;
						awardedTasks++;
						awardedCoins += res.coinsEarned;
						// Les notifications attendent l'enregistrement : le solde annoncé est alors celui
						// qui tient compte des pièces arrivées d'un autre appareil.
						for (const badge of res.newlyUnlockedBadges || []) {
							unlockedBadges.set(badge.id, { name: badge.name, description: badge.description });
						}
					}
				} else {
					// Tâche cochée hors Obsidian (ex: synchronisation depuis un autre appareil / sync distant)
					// On enregistre silencieusement pour éviter de distribuer des pièces ou notifications en double
					const syncRes = GamificationService.recordSyncCompletion(task, this.pluginData, this.settings.matrixProvider, occurrence);
					if (syncRes.newlyRecorded) {
						dataModified = true;
					}
				}
			}
		}

		if (dataModified) {
			await this.savePluginData();
		}

		if (awardedTasks > 0) {
			const label = awardedTasks > 1 ? t('notice.tasksDone', { count: awardedTasks }) : t('notice.taskDone');
			new Notice(t('notice.coinsAwarded', { label, coins: awardedCoins, balance: this.pluginData.wallet.balance, streak: this.pluginData.streak.currentStreak }));
			for (const badge of unlockedBadges.values()) {
				new Notice(t('notice.badgeUnlocked', { name: badge.name, description: badge.description }), 7000);
			}
		}
	}

	async activateDashboardView() {
		const { workspace } = this.app;
		let leaf = this.getLeavesByViewType(VIEW_TYPE_DASHBOARD)[0];

		if (!leaf) {
			const rightLeaf = workspace.getRightLeaf(false);
			if (rightLeaf) {
				leaf = rightLeaf;
				await leaf.setViewState({ type: VIEW_TYPE_DASHBOARD, active: true });
			}
		}

		if (leaf) {
			await workspace.revealLeaf(leaf);
			await this.loadLeafIfDeferred(leaf);
			if (leaf.view instanceof DashboardView) {
				await (leaf.view).render();
			}
		}
	}

	async activateBriefingView(requestedEnergy?: number) {
		if (this.featureUnavailable('briefings')) return;
		const { workspace } = this.app;
		let leaf = this.getLeavesByViewType(VIEW_TYPE_BRIEFING)[0];

		if (!leaf) {
			const rightLeaf = workspace.getRightLeaf(false);
			if (rightLeaf) {
				leaf = rightLeaf;
				await leaf.setViewState({ type: VIEW_TYPE_BRIEFING, active: true });
			}
		}

		if (leaf) {
			await workspace.revealLeaf(leaf);
			await this.loadLeafIfDeferred(leaf);
			if (leaf.view instanceof BriefingView) {
				if (requestedEnergy !== undefined) {
					await (leaf.view).launchBriefingWithEnergy(requestedEnergy);
				}
			}
		}

		if (this.settings.autoOpenDailyNoteOnBriefing !== false) {
			try {
				const vaultContext = new VaultContextService(this.app, this.settings);
				const dailyRes = await vaultContext.getOrCreateDailyNote(localYmd(), this.settings.dailyNoteTemplatePath);
				if (dailyRes.file) {
					await vaultContext.openDailyNoteInWorkspace(dailyRes.file);
				}
			} catch (e) {
				console.warn('[Second Brain Manager] Impossible d\'ouvrir la note quotidienne:', e);
			}
		}
	}

	async activateEveningReviewView() {
		if (this.featureUnavailable('briefings')) return;
		const { workspace } = this.app;
		let leaf = this.getLeavesByViewType(VIEW_TYPE_EVENING_REVIEW)[0];

		if (!leaf) {
			const rightLeaf = workspace.getRightLeaf(false);
			if (rightLeaf) {
				leaf = rightLeaf;
				await leaf.setViewState({ type: VIEW_TYPE_EVENING_REVIEW, active: true });
			}
		}

		if (leaf) {
			void workspace.revealLeaf(leaf);
		}
	}

	async activateRecoveryView() {
		if (this.featureUnavailable('briefings')) return;
		// La reprise après pause est un mode du briefing du matin : la commande le force pour aujourd'hui
		await this.activateBriefingView();
		const view = this.getLeavesByViewType(VIEW_TYPE_BRIEFING)[0]?.view;
		if (view instanceof BriefingView) await view.requestRecovery();
	}

	async activateHistoryView() {
		if (this.featureUnavailable('gamification')) return;
		const { workspace } = this.app;
		let leaf = this.getLeavesByViewType(VIEW_TYPE_GAMIFICATION_HISTORY)[0];

		if (!leaf) {
			const rightLeaf = workspace.getRightLeaf(false);
			if (rightLeaf) {
				leaf = rightLeaf;
				await leaf.setViewState({ type: VIEW_TYPE_GAMIFICATION_HISTORY, active: true });
			}
		}

		if (leaf) {
			void workspace.revealLeaf(leaf);
		}
	}

	/**
	 * Fusion des calendriers : chaque onglet de l'ancien « Agenda Google » est remplacé par le
	 * calendrier unifié, ou fermé si un calendrier unifié existe déjà au même endroit.
	 */
	private async mergeLegacyCalendarLeaves(): Promise<void> {
		const { workspace } = this.app;
		const isSide = (leaf: WorkspaceLeaf) => {
			const root = leaf.getRoot();
			return root === workspace.rightSplit || root === workspace.leftSplit;
		};
		for (const leaf of this.getLeavesByViewType(VIEW_TYPE_CALENDAR)) {
			const side = isSide(leaf);
			const duplicate = this.getLeavesByViewType(VIEW_TYPE_TASK_CALENDAR).some(l => isSide(l) === side);
			if (duplicate) {
				leaf.detach();
			} else {
				await leaf.setViewState({ type: VIEW_TYPE_TASK_CALENDAR, active: false });
			}
		}
	}

	/**
	 * Redessine l'icône et le titre des onglets du plugin.
	 * Les onglets non chargés (« deferred », Obsidian ≥ 1.7) ne sont pas réaffichés par Obsidian
	 * après un rechargement du plugin : on corrige leur en-tête sans charger la vue,
	 * pour ne pas déclencher ses traitements (lecture du coffre, synchronisation…).
	 */
	private restoreViewTabHeaders(): void {
		this.app.workspace.iterateAllLeaves((leaf) => {
			const header = VIEW_TAB_HEADERS[leaf.getViewState().type];
			if (!header) return;

			const internal = leaf as unknown as {
				tabHeaderInnerIconEl?: HTMLElement;
				tabHeaderInnerTitleEl?: HTMLElement;
				tabHeaderEl?: HTMLElement;
				updateHeader?: () => void;
			};

			if (!leaf.isDeferred) {
				internal.updateHeader?.();
				return;
			}

			if (internal.tabHeaderInnerIconEl) {
				internal.tabHeaderInnerIconEl.empty();
				setIcon(internal.tabHeaderInnerIconEl, header.icon);
				internal.tabHeaderInnerTitleEl?.setText(header.title);
				internal.tabHeaderEl?.setAttribute('aria-label', header.title);
			} else {
				// API interne absente : on charge la vue en dernier recours
				void leaf.loadIfDeferred();
			}
		});
	}

	/**
	 * Ouvre dans la barre latérale droite les vues cochées dans les réglages, sans les afficher
	 * ni leur donner le focus. Les vues déjà présentes (restaurées par Obsidian) sont ignorées.
	 */
	async openStartupSidebarViews(): Promise<void> {
		// Un appel déjà en cours : on attend son résultat au lieu d'ouvrir une seconde série d'onglets.
		if (this.startupSidebarViewsRun) return this.startupSidebarViewsRun;
		this.startupSidebarViewsRun = this.doOpenStartupSidebarViews()
			.finally(() => { this.startupSidebarViewsRun = null; });
		return this.startupSidebarViewsRun;
	}

	private async doOpenStartupSidebarViews(): Promise<void> {
		const { workspace } = this.app;
		const wanted = (this.settings.startupSidebarViews || [])
			.filter(type => STARTUP_SIDEBAR_VIEWS.some(v => v.type === type))
			// Une vue dont la fonctionnalité est désactivée ne s'ouvre pas au démarrage
			.filter(type => this.isViewTypeEnabled(type));
		const ordered = STARTUP_SIDEBAR_VIEWS.filter(v => wanted.includes(v.type));
		if (ordered.length === 0) return;

		// Mémorise l'onglet visible de chaque groupe de la barre droite pour le restaurer ensuite
		type TabGroup = { currentTab?: number; children?: WorkspaceLeaf[]; selectTabIndex?: (i: number) => void };
		const visibleBefore = new Map<TabGroup, number>();
		const rememberTabs = () => {
			workspace.iterateAllLeaves(leaf => {
				if (leaf.getRoot() !== workspace.rightSplit) return;
				const group = leaf.parent as unknown as TabGroup;
				if (group && typeof group.currentTab === 'number' && !visibleBefore.has(group)) {
					visibleBefore.set(group, group.currentTab);
				}
			});
		};
		rememberTabs();

		for (const view of ordered) {
			// Vérification réévaluée à chaque tour : l'état de l'espace de travail peut avoir changé
			// pendant les `await` précédents (restauration, fusion des anciens calendriers…).
			if (this.getLeavesByViewType(view.type).length > 0) continue;
			try {
				const leaf = workspace.getRightLeaf(false);
				if (!leaf) continue;
				await leaf.setViewState({ type: view.type, active: false });
			} catch (e) {
				console.warn(`[Second Brain Manager] Ouverture au démarrage impossible : ${view.name}`, e);
			}
		}

		visibleBefore.forEach((index, group) => {
			if (group.currentTab !== index && typeof group.selectTabIndex === 'function') {
				group.selectTabIndex(index);
			}
		});
	}

	/**
	 * Ouvre le calendrier des tâches dans la barre latérale droite ou dans la zone principale.
	 * Réutilise une vue existante au même emplacement plutôt que d'en créer une seconde.
	 */
	async activateTaskCalendarView(location: 'sidebar' | 'main' = 'sidebar') {
		if (this.featureUnavailable('calendar')) return;
		const { workspace } = this.app;
		const isSide = (leaf: WorkspaceLeaf) => {
			const root = leaf.getRoot();
			return root === workspace.rightSplit || root === workspace.leftSplit;
		};
		const existing = this.getLeavesByViewType(VIEW_TYPE_TASK_CALENDAR);
		let leaf: WorkspaceLeaf | null = existing.find(l => (location === 'sidebar') === isSide(l)) || null;

		if (!leaf) {
			const previousState = existing[0]?.view?.getState();
			leaf = location === 'sidebar' ? workspace.getRightLeaf(false) : workspace.getLeaf('tab');
			if (!leaf) return;
			await leaf.setViewState({ type: VIEW_TYPE_TASK_CALENDAR, active: true, state: previousState });
		}

		await workspace.revealLeaf(leaf);
	}

	/** L'agenda Google est désormais intégré au calendrier unifié. */
	async activateCalendarView() {
		if (this.featureUnavailable('calendar')) return;
		await this.activateTaskCalendarView('sidebar');
	}

	/** Planning de la journée : conversation « /planning », ou calcul direct si l'IA est désactivée. */
	public async startDayPlanning(tomorrow = false): Promise<void> {
		if (!this.isFeatureEnabled('ai')) {
			try {
				const { warnings } = await DayPlannerService.run(this, { undoable: true, ...(tomorrow ? { date: DayPlannerService.tomorrow() } : {}) });
				if (!this.settings.dayPlanner.weekNotePath.trim()) warnings.push(t('planner.weekUnset'));
				new Notice([t('planner.updated'), ...warnings].join('\n'), warnings.length ? 10000 : undefined);
			} catch (err) {
				new Notice(t('planner.failed', { message: err instanceof Error ? err.message : String(err) }));
			}
			return;
		}
		await this.activateChatView();
		const view = this.getLeavesByViewType(VIEW_TYPE_CHAT)[0]?.view;
		if (view instanceof ChatView) await view.startPlanning(tomorrow ? t('planner.tomorrowCommand') : '/planning');
	}

	async activateChatView() {
		if (this.featureUnavailable('ai')) return;
		const { workspace } = this.app;
		let leaf = this.getLeavesByViewType(VIEW_TYPE_CHAT)[0];

		if (!leaf) {
			const rightLeaf = workspace.getRightLeaf(false);
			if (rightLeaf) {
				leaf = rightLeaf;
				await leaf.setViewState({ type: VIEW_TYPE_CHAT, active: true });
			}
		}

		if (leaf) {
			void workspace.revealLeaf(leaf);
		}
	}

	/**
	 * Ouvre le chat avec une conversation prédéfinie et déclenche la suite de la discussion.
	 */
	async openChatWithConversation(messages: Array<{ role: 'user' | 'assistant' | 'system'; content: string; timestamp?: string }>, autoTrigger = false): Promise<void> {
		await this.activateChatView();
		const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT)[0];
		if (leaf && leaf.view instanceof ChatView) {
			await (leaf.view).setConversation(messages, autoTrigger);
		}
	}

	/**
	 * Récupération sécurisée des clés d'API via le Secret Storage d'Obsidian (docs.obsidian.md/plugins/guides/secret-storage)
	 */
	async getSecretApiKey(provider: string): Promise<string | undefined> {
		let secretId: string | undefined;
		if (provider === 'gemini') {
			secretId = this.settings.geminiSecretId;
		} else if (provider === 'openai') {
			secretId = this.settings.openaiSecretId;
		} else if (provider === 'openrouter') {
			secretId = this.settings.openrouterSecretId;
		} else if (provider === 'infomaniak') {
			secretId = this.settings.infomaniakSecretId;
		} else if (provider === 'unsloth') {
			secretId = this.settings.unslothSecretId;
		} else {
			secretId = this.settings.localServers?.find(s => s.id === provider)?.secretId;
		}

		if (!secretId) {
			return undefined;
		}

		// Les clés ne vivent que dans le trousseau d'Obsidian (SecretStorage, Obsidian 1.11.4+)
		return this.app.secretStorage.getSecret(secretId) || undefined;
	}

	async loadPluginData() {
		const stored = (await this.loadData()) as Partial<StoredData> | null;
		this.lastWrittenData = stored ? JSON.stringify(stored) : null;
		const raw: StoredData = Object.assign({}, DEFAULT_STORED_DATA, stored);
		this.settingsUpdatedAt = raw.settingsUpdatedAt;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, raw.settings);
		// Préréglages de filtres par défaut copiés une fois dans la liste, pour pouvoir les modifier
		if (!this.settings.calendarFilterPresetsSeeded) {
			this.settings.calendarFilterPresets = seedFilterPresets(this.settings.calendarFilterPresets);
			this.settings.calendarFilterPresetsSeeded = true;
		}
		// Préréglages intégrés jamais renommés : affichés dans la langue actuelle d'Obsidian
		this.settings.calendarFilterPresets = localizePresetNames(this.settings.calendarFilterPresets);
		if (Array.isArray(this.settings.startupSidebarViews) && this.settings.startupSidebarViews.includes(VIEW_TYPE_CALENDAR)) {
			const merged = new Set(this.settings.startupSidebarViews.map(t => t === VIEW_TYPE_CALENDAR ? VIEW_TYPE_TASK_CALENDAR : t));
			this.settings.startupSidebarViews = [...merged];
		}
		this.settings.briefingPrefs = normalizeBriefingPreferences(this.settings.briefingPrefs);
		this.settings.dayPlanner = normalizeDayPlannerSettings(this.settings.dayPlanner);
		// Les premières valeurs fixes (32 768 / 8 192, version de développement) deviennent « auto » selon le fournisseur
		if (this.settings.llmContextWindow === 32768 && this.settings.llmMaxOutputTokens === 8192) {
			this.settings.llmContextWindow = AUTO_LIMIT;
			this.settings.llmMaxOutputTokens = AUTO_LIMIT;
		}
		if (this.settings.autoOpenDailyNoteOnBriefing === undefined) {
			this.settings.autoOpenDailyNoteOnBriefing = true;
		}

		// Normalisation des chemins configurés
		if (this.settings.inboxFolder) {
			this.settings.inboxFolder = normalizePath(this.settings.inboxFolder);
		}
		if (this.settings.dailyNotesFolder) {
			this.settings.dailyNotesFolder = normalizePath(this.settings.dailyNotesFolder);
		}

		this.pluginData = {
			wallet: raw.wallet || DEFAULT_STORED_DATA.wallet,
			rewards: raw.rewards || DEFAULT_STORED_DATA.rewards,
			completionEvents: raw.completionEvents || DEFAULT_STORED_DATA.completionEvents,
			streak: raw.streak || DEFAULT_STORED_DATA.streak || { currentStreak: 0, longestStreak: 0 },
			badges: raw.badges || DEFAULT_STORED_DATA.badges || {},
			workflowCounts: raw.workflowCounts || DEFAULT_STORED_DATA.workflowCounts || {
				morningBriefings: 0,
				eveningReviews: 0,
				recoveries: 0,
				notesMovedOrCleaned: 0
			},
			lastActiveSession: raw.lastActiveSession,
			rewardPurchases: raw.rewardPurchases || [],
			deletedCompletions: raw.deletedCompletions || {},
			deletedPurchases: raw.deletedPurchases || {},
			gamificationResetAt: raw.gamificationResetAt,
			walletBaseline: raw.walletBaseline,
			briefingMemory: raw.briefingMemory ? normalizeBriefingMemory(raw.briefingMemory) : undefined,
			...normalizeDayPlanStore(raw)
		};

		GamificationService.ensureDataStructures(this.pluginData);
		// Nettoyage des anciennes tâches cochées enregistrées en masse à 0 pièce (identifiants liés aux numéros de ligne)
		const pruned = GamificationService.pruneHistoricalSyncEvents(this.pluginData);
		PluginDataSyncService.recomputeWallet(this.pluginData);
		GamificationService.checkAndUnlockBadges(this.pluginData);
		if (pruned > 0 || raw.walletBaseline === undefined) {
			if (pruned > 0) {
				console.debug(`[Second Brain Manager] ${pruned} complétion(s) historique(s) en double retirée(s) de l'historique.`);
			}
			await this.savePluginData();
		}
		this.getPrompts();
	}

	/** État complet du plugin tel qu'il serait écrit dans `data.json`. */
	private buildStoredData(): StoredData {
		return {
			settings: this.settings,
			settingsUpdatedAt: this.settingsUpdatedAt,
			wallet: this.pluginData.wallet,
			rewards: this.pluginData.rewards,
			completionEvents: this.pluginData.completionEvents,
			streak: this.pluginData.streak,
			badges: this.pluginData.badges,
			workflowCounts: this.pluginData.workflowCounts,
			lastActiveSession: this.pluginData.lastActiveSession,
			rewardPurchases: this.pluginData.rewardPurchases || [],
			deletedCompletions: this.pluginData.deletedCompletions || {},
			deletedPurchases: this.pluginData.deletedPurchases || {},
			gamificationResetAt: this.pluginData.gamificationResetAt,
			walletBaseline: this.pluginData.walletBaseline,
			briefingMemory: this.pluginData.briefingMemory,
			dayPlan: this.pluginData.dayPlan,
			dayPlansAhead: this.pluginData.dayPlansAhead,
			dayPlanLines: this.pluginData.dayPlanLines
		};
	}

	/**
	 * Applique un état fusionné à l'instance. Les champs de `pluginData` sont remplacés sur place :
	 * les vues gardent ainsi leur référence à l'objet.
	 */
	private applyStoredData(data: StoredData): void {
		// Un appareil resté sur une version plus ancienne n'a pas les réglages récents : ceux d'ici restent
		this.settings = Object.assign({}, this.settings, data.settings);
		this.settings.dayPlanner = normalizeDayPlannerSettings(this.settings.dayPlanner);
		const plans = (d: Pick<StoredData, 'dayPlan' | 'dayPlansAhead'>) => [d.dayPlan, ...(d.dayPlansAhead ?? [])].map(r => r?.updatedAt).join();
		const planChanged = plans(data) !== plans(this.pluginData);
		this.settingsUpdatedAt = data.settingsUpdatedAt;
		this.pluginData.wallet = data.wallet;
		this.pluginData.rewards = data.rewards;
		this.pluginData.completionEvents = data.completionEvents;
		if (data.streak) this.pluginData.streak = data.streak;
		if (data.badges) this.pluginData.badges = data.badges;
		if (data.workflowCounts) this.pluginData.workflowCounts = data.workflowCounts;
		this.pluginData.lastActiveSession = data.lastActiveSession;
		this.pluginData.rewardPurchases = data.rewardPurchases || [];
		this.pluginData.deletedCompletions = data.deletedCompletions || {};
		this.pluginData.deletedPurchases = data.deletedPurchases || {};
		this.pluginData.gamificationResetAt = data.gamificationResetAt;
		this.pluginData.walletBaseline = data.walletBaseline;
		this.pluginData.briefingMemory = data.briefingMemory;
		Object.assign(this.pluginData, normalizeDayPlanStore(data));
		GamificationService.ensureDataStructures(this.pluginData);
		if (planChanged) this.refreshDayPlanViews();
	}

	/**
	 * Enregistre les données. Le fichier `data.json` est d'abord relu : s'il a été modifié par un autre
	 * appareil (plugin ouvert des deux côtés, synchronisation des fichiers), les deux états sont fusionnés
	 * au lieu d'être écrasés. C'est ce qui garantit le même nombre de pièces partout.
	 */
	async savePluginData() {
		let dataToStore = this.buildStoredData();
		try {
			const onDisk = (await this.loadData()) as StoredData | null;
			if (onDisk && JSON.stringify(onDisk) !== this.lastWrittenData) {
				dataToStore = PluginDataSyncService.merge(
					dataToStore,
					Object.assign({}, DEFAULT_STORED_DATA, onDisk)
				);
				GamificationService.pruneHistoricalSyncEvents(dataToStore as unknown as PluginData);
				PluginDataSyncService.recomputeWallet(dataToStore);
				this.applyStoredData(dataToStore);
				GamificationService.checkAndUnlockBadges(this.pluginData);
				dataToStore = this.buildStoredData();
			}
		} catch (e) {
			console.warn('[Second Brain Manager] Fusion des données synchronisées impossible, écriture directe :', e);
		}
		this.lastWrittenData = JSON.stringify(dataToStore);
		await this.saveData(dataToStore);
		// Toute modification des pièces passe par ici : les vues se mettent à jour immédiatement.
		this.notifyGamificationChanged();
	}

	/**
	 * `data.json` modifié en dehors de cette instance (autre appareil + synchronisation de fichiers) :
	 * on fusionne les deux états, on réécrit le résultat pour que les deux appareils convergent, puis on
	 * rafraîchit l'affichage.
	 */
	private async reconcileExternalDataChange(): Promise<void> {
		if (!this.pluginData) return;
		let onDisk: StoredData | null;
		try {
			onDisk = (await this.loadData()) as StoredData | null;
		} catch (e) {
			console.warn('[Second Brain Manager] Relecture de data.json impossible :', e);
			return;
		}
		if (!onDisk) return;
		const diskSerialized = JSON.stringify(onDisk);
		// Modification provoquée par notre propre écriture : rien à faire
		if (diskSerialized === this.lastWrittenData) return;

		const local = this.buildStoredData();
		const merged = PluginDataSyncService.merge(
			local,
			Object.assign({}, DEFAULT_STORED_DATA, onDisk)
		) as StoredData;
		GamificationService.pruneHistoricalSyncEvents(merged as unknown as PluginData);
		PluginDataSyncService.recomputeWallet(merged);

		const previousBalance = this.pluginData.wallet.balance;
		this.applyStoredData(merged);
		GamificationService.checkAndUnlockBadges(this.pluginData);

		const mergedSerialized = JSON.stringify(this.buildStoredData());
		if (mergedSerialized !== diskSerialized) {
			// L'autre appareil n'a pas (encore) tout : on republie l'état fusionné.
			await this.savePluginData();
		} else {
			this.lastWrittenData = mergedSerialized;
		}

		// Réglages venus de l'autre appareil : fonctionnalités activées ou coupées là-bas
		this.syncFeatureUi();
		// Données venues d'un autre appareil : on réaffiche même si l'empreinte semble identique
		// (l'historique peut avoir changé sans que le solde bouge).
		this.notifyGamificationChanged(true);
		this.refreshTaskViews();
		if (this.pluginData.wallet.balance !== previousBalance) {
			console.debug(`[Second Brain Manager] Données synchronisées depuis un autre appareil : solde ${previousBalance} → ${this.pluginData.wallet.balance} 🪙.`);
		}
	}

	/** Barre d'état : énergie et solde de pièces courants. */
	public updateStatusBar(): void {
		if (!this.statusBarItemEl || !this.pluginData) return;
		const energy = t('statusBar.energy', { level: this.settings.energyLevel });
		this.statusBarItemEl.setText(this.isFeatureEnabled('gamification')
			? `${energy} | 🪙 ${this.pluginData.wallet.balance}`
			: energy);
	}

	/** Session précédente, lue avant que celle-ci ne l'écrase : c'est elle qui mesure la durée d'absence. */
	public previousActiveSession: string | undefined;

	public async touchActiveSession(): Promise<void> {
		if (this.pluginData) {
			if (this.previousActiveSession === undefined) this.previousActiveSession = this.pluginData.lastActiveSession ?? '';
			this.pluginData.lastActiveSession = new Date().toISOString();
			await this.savePluginData();
		}
	}

	async saveSettings() {
		this.applyDelegationSettings();
		// Les réglages modifiés ici sont les plus récents : ce sont eux qui gagneront en cas de conflit
		// avec ceux d'un autre appareil.
		this.settingsUpdatedAt = new Date().toISOString();
		await this.savePluginData();
		this.app.workspace.trigger('sbm:settings-saved');
	}
}

export class SecondBrainSettingTab extends PluginSettingTab {
	plugin: SecondBrainPlugin;
	private settingsPageManager: SettingsPageManager | null = null;
	private lastPage: SettingsPageType = 'main-page';
	/** Page principale réutilisée d'une collecte à l'autre (elle garde son état, ex. agendas chargés) */
	private declarativeMain: MainPage | null = null;

	constructor(app: App, plugin: SecondBrainPlugin) {
		super(app, plugin);
		this.plugin = plugin;
		this.containerEl.addClass('sbm-settings-tab');
	}

	/**
	 * Obsidian ≥ 1.13 : réglages déclaratifs, indexés par la recherche des réglages.
	 * Chaque réglage garde son rendu actuel ; seuls son nom et sa description sont déclarés.
	 * En cas d'erreur, on renvoie une liste vide et Obsidian se rabat sur display().
	 */
	getSettingDefinitions(): SettingDefinitionItem[] {
		try {
			if (!this.declarativeMain) {
				const main = new MainPage(createDiv(), this.plugin, 'main-page', () => this.refreshDeclarative(), () => {});
				main.declarativeRefresh = () => this.refreshDeclarative();
				this.declarativeMain = main;
			}
			const main = this.declarativeMain;
			return SettingGroup.collect(() => main.render(), (pageType, title) => this.createSubPage(pageType as SettingsPageType, title));
		} catch (e) {
			console.error('[Second Brain Manager] Réglages déclaratifs indisponibles, affichage classique utilisé :', e);
			return [];
		}
	}

	/** Reconstruit l'onglet (définitions ajoutées ou retirées) sans perdre la position de défilement. */
	private refreshDeclarative(): void {
		const scroller = this.containerEl;
		const top = scroller.scrollTop;
		(this as unknown as { update?: () => void }).update?.();
		scroller.scrollTop = top;
		window.requestAnimationFrame(() => { scroller.scrollTop = top; });
	}

	/** Sous-page native (Prompts, Récompenses) qui réutilise le rendu existant de ces pages. */
	private createSubPage(pageType: SettingsPageType, title: string): SettingPage {
		const Base = (ObsidianApi as unknown as { SettingPage?: new () => { containerEl: HTMLElement; title: string } }).SettingPage;
		if (!Base) throw new Error('SettingPage indisponible');
		const plugin = this.plugin;
		class EmbeddedSettingsPage extends Base {
			display(): void {
				this.renderPage();
			}

			renderPage(): void {
				this.containerEl.empty();
				this.containerEl.addClass('sbm-settings-tab');
				const PageClass = pageType === 'prompts-page' ? PromptsPage : RewardsPage;
				const page = new PageClass(this.containerEl, plugin, pageType, () => this.renderPage(), () => {});
				page.embedded = true;
				page.render();
			}
		}
		const page = new EmbeddedSettingsPage();
		page.title = title;
		return page as unknown as SettingPage;
	}

	/** Obsidian < 1.13 : affichage classique avec navigation interne entre pages. */
	display(): void {
		this.renderLegacy();
	}

	private renderLegacy(): void {
		this.containerEl.empty();
		this.settingsPageManager = new SettingsPageManager(
			this.containerEl,
			this.plugin,
			this.lastPage,
			() => this.renderLegacy()
		);
	}

	hide(): void {
		if (this.settingsPageManager) {
			this.settingsPageManager.destroy();
			this.settingsPageManager = null;
		}
		const base = (PluginSettingTab.prototype as unknown as { hide?: () => void }).hide;
		base?.call(this);
	}
}
