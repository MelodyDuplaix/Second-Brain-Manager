import { markInlineTaskLists } from '../utils/inlineTaskLists';
import { t } from '../i18n';
import { ItemView, WorkspaceLeaf, Notice, MarkdownRenderer, MarkdownView, Menu, normalizePath, TFile, TFolder, setIcon } from 'obsidian';
import { ChatMessage, LLMConfig } from '../models/llm';
import type { CreateNoteActionProposal } from '../models/actions';
import { AgentOrchestrator } from '../services/agentOrchestrator';
import { ActionExecutor } from '../services/actionExecutor';
import { ActionPreviewWidget } from './actionPreviewWidget';
import { TaskCardWidget } from './taskCardWidget';
import { TaskParser } from '../parsers/taskParser';
import { TaskMutator } from '../mutators/taskMutator';
import { VaultContextService } from '../services/vaultContextService';
import { ContextPickerModal, ContextItem } from '../modals/contextPickerModal';
import { IncludeExcludedFolderModal } from '../modals/includeExcludedFolderModal';
import { ModelPickerModal } from '../modals/modelPickerModal';
import { SecretsManagementModal } from '../modals/secretsManagementModal';
import { AudioRecorderService } from '../services/audioRecorderService';
import { SpeechToTextService } from '../services/speechToTextService';
import SecondBrainPlugin from '../main';
import type { ConfiguredPrompt } from '../models/prompt';
import { PromptSession } from '../services/prompts/promptRunner';
import { DayPlanCard } from './dayPlanCard';
import { DayPlannerService } from '../services/dayPlannerService';
import { INCLUDE_COMMANDS, InlineSuggest, SlashItem, matchSlashCommand, slashSuggestions } from './chatSlashCommands';
import { MentionTarget, citedLinks, matchMentions, mentionAt, mentionTargets, mentionText, replaceMention } from './chatNoteLinks';
import { conversationFileName, conversationTitle, parseConversation, replaceConversationBody, savableMessages, serializeConversation } from '../services/chatTranscript';
import { ConversationPickerModal } from '../modals/conversationPickerModal';
import { TaskMatchMode, isTaskMatch } from './chatTaskMatch';
import { llmLimits } from '../services/llmLimits';
import type { ObsidianTask } from '../models/task';


import { asyncHandler } from '../utils/asyncHandler';
import { cleanAiMarkdown } from '../utils/text';
import { keepInputAboveKeyboard } from '../utils/keyboardInset';
export const VIEW_TYPE_CHAT = 'sbm-chat-view';

export class ChatView extends ItemView {
	private plugin: SecondBrainPlugin;
	private messages: ChatMessage[] = [];
	private isGenerating = false;
	private messagesContainerEl: HTMLElement | null = null;
	/** Suit automatiquement la fin de la conversation (faux quand l'utilisateur lit plus haut) */
	private stickToBottom = true;
	private jumpToBottomEl: HTMLElement | null = null;
	private sendBtnEl: HTMLButtonElement | null = null;
	private textareaEl: HTMLTextAreaElement | null = null;
	private cardTopContextEl: HTMLElement | null = null;
	private currentAbortController: AbortController | null = null;

	private orchestrator: AgentOrchestrator;
	private actionExecutor: ActionExecutor;
	private audioRecorder: AudioRecorderService;
	private speechToText: SpeechToTextService;
	private recordingBannerEl: HTMLElement | null = null;
	private recordingTimerInterval: number | null = null;
	private recordingSeconds = 0;

	private attachedContexts: ContextItem[] = [];
	private temporaryIncludedFolders: Set<string> = new Set();
	private editingMessageIndex: number | null = null;
	private lastActiveFile: TFile | null = null;
	private voiceStatusPillEl: HTMLElement | null = null;
	private slashSuggest: InlineSuggest<SlashItem> | null = null;
	private noteSuggest: InlineSuggest<MentionTarget> | null = null;
	/** Plannings affichés sous la dernière réponse qui en a changé un */
	private planCards: DayPlanCard[] = [];
	/** Exécutions d'actions IA lancées par « / », pour appliquer leur résultat à la note. */
	private promptSessions = new WeakMap<ChatMessage, PromptSession>();
	/** Note où la conversation actuelle est sauvegardée (mise à jour aux sauvegardes suivantes). */
	private savedFile: TFile | null = null;

	constructor(leaf: WorkspaceLeaf, plugin: SecondBrainPlugin) {
		super(leaf);
		this.plugin = plugin;
		this.orchestrator = new AgentOrchestrator(this.app, this.plugin.settings);
		this.actionExecutor = new ActionExecutor(this.app, this.plugin.settings);
		this.audioRecorder = new AudioRecorderService();
		this.speechToText = new SpeechToTextService(this.plugin);

		this.messages = [
			{
				role: 'assistant',
				content: t('chat.welcome'),
				timestamp: new Date().toISOString()
			}
		];
	}

	getViewType(): string {
		return VIEW_TYPE_CHAT;
	}

	getDisplayText(): string {
		return t('view.chat');
	}

	getIcon(): string {
		return 'bot';
	}

	async onOpen(): Promise<void> {
		// Zone de saisie collée au clavier ; la conversation reste sur ses derniers messages
		keepInputAboveKeyboard(this, this.containerEl.children[1] as HTMLElement, () => this.scrollToBottom());
		this.registerEvent(this.app.workspace.on('file-open', (file) => {
			if (file instanceof TFile) {
				this.lastActiveFile = file;
				this.renderContextInsideCard();
			}
		}));
		this.registerEvent(this.app.workspace.on('active-leaf-change', (leaf) => {
			if (leaf && leaf.view instanceof MarkdownView && leaf.view.file instanceof TFile) {
				this.lastActiveFile = leaf.view.file;
				this.renderContextInsideCard();
			}
		}));
		await this.render();
	}

	async onClose(): Promise<void> {
		this.cancelCurrentGeneration();
		this.stopRecordingTimer();
		if (this.audioRecorder.isRecording()) {
			this.audioRecorder.cancelRecording();
		}
		return super.onClose();
	}

	/**
	 * Charge une conversation existante et lance automatiquement la génération si autoTrigger est vrai.
	 */
	public async setConversation(messages: ChatMessage[], autoTrigger = false): Promise<void> {
		this.cancelCurrentGeneration();
		this.savedFile = null;
		this.editingMessageIndex = null;
		this.messages = [...messages];
		this.renderFullMessages(true);
		if (autoTrigger) {
			await this.triggerAssistantGeneration();
		}
	}

	/** Lance « /planning » dans la conversation en cours. */
	public async startPlanning(command = '/planning'): Promise<void> {
		if (this.isGenerating) {
			new Notice(t('chat.waitToSave'));
			return;
		}
		this.messages.push({ role: 'user', content: command, timestamp: new Date().toISOString() });
		this.renderFullMessages(true);
		await this.triggerAssistantGeneration();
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
		container.addClass('sbm-chat-container');

		// Header avec titre et bouton d'effacement
		const headerEl = container.createDiv({ cls: 'sbm-chat-header' });
		const titleRow = headerEl.createDiv({ cls: 'sbm-chat-title-row' });
		
		const titleLeft = titleRow.createDiv({ cls: 'sbm-chat-title-left' });
		titleLeft.createEl('h2', { text: t('view.chat') });

		const headerActions = titleRow.createDiv({ cls: 'sbm-chat-header-actions' });
		const saveBtn = headerActions.createEl('button', { cls: 'sbm-chat-clear-btn', attr: { 'aria-label': t('chat.save') } });
		setIcon(saveBtn, 'save');
		saveBtn.title = t('chat.save');
		saveBtn.addEventListener('click', () => void this.saveConversation());
		const historyBtn = headerActions.createEl('button', { cls: 'sbm-chat-clear-btn', attr: { 'aria-label': t('chat.load') } });
		setIcon(historyBtn, 'history');
		historyBtn.title = t('chat.load');
		historyBtn.addEventListener('click', () => {
			new ConversationPickerModal(this.app, this.plugin.settings.chatFolder, file => void this.loadConversation(file)).open();
		});

		const clearBtn = headerActions.createEl('button', { cls: 'sbm-chat-clear-btn', attr: { 'aria-label': t('chat.clear') } });
		setIcon(clearBtn, 'trash-2');
		clearBtn.title = t('chat.clear');
		clearBtn.addEventListener('click', () => {
			this.cancelCurrentGeneration();
			this.savedFile = null;
			this.messages = [
				{
					role: 'assistant',
					content: t('chat.cleared'),
					timestamp: new Date().toISOString()
				}
			];
			this.attachedContexts = [];
			this.temporaryIncludedFolders.clear();
			this.orchestrator.clearTemporaryIncludedFolders();

			this.editingMessageIndex = null;
			this.renderFullMessages();
			this.renderContextInsideCard();
		});

		// Zone de messages scrollable (le bouton « revenir en bas » flotte au-dessus)
		const messagesWrapEl = container.createDiv({ cls: 'sbm-messages-wrap' });
		this.messagesContainerEl = messagesWrapEl.createDiv({ cls: 'sbm-messages-area' });
		const messagesEl = this.messagesContainerEl;
		this.jumpToBottomEl = messagesWrapEl.createEl('button', { cls: 'sbm-chat-jump-bottom' });
		setIcon(this.jumpToBottomEl, 'arrow-down');
		this.jumpToBottomEl.title = t('chat.scrollBottom');
		this.jumpToBottomEl.setAttribute('aria-label', t('chat.scrollBottom'));
		this.jumpToBottomEl.addEventListener('click', () => {
			this.stickToBottom = true;
			messagesEl.scrollTo({ top: messagesEl.scrollHeight, behavior: 'smooth' });
			this.updateJumpButton();
		});
		// Défiler vers le haut suspend le suivi automatique ; revenir en bas le rétablit
		messagesEl.addEventListener('scroll', () => {
			const gap = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
			this.stickToBottom = gap < 40;
			this.updateJumpButton();
		}, { passive: true });

		// Délégation globale de clics : résout les wikilinks cliquables sans bloquer la sélection de texte
		this.messagesContainerEl.addEventListener('click', asyncHandler(async (e: MouseEvent) => {
			// Si l'utilisateur est en train de sélectionner du texte avec la souris, ne rien faire
			const selection = window.getSelection();
			if (selection && selection.toString().trim().length > 0) {
				return;
			}

			const target = e.target as HTMLElement;
			const linkEl = target.closest('a.internal-link, .sbm-clickable-link, a');

			if (linkEl) {
				let href = linkEl.getAttribute('data-href') || linkEl.getAttribute('href') || linkEl.textContent || '';
				const wikiMatch = href.match(/\[\[([^\]|#]+)(?:[|#][^\]]+)?\]\]/);
				if (wikiMatch) {
					href = wikiMatch[1];
				}

				if (href && !href.startsWith('http://') && !href.startsWith('https://')) {
					e.preventDefault();
					const cleanPath = href.replace(/^\[\[/, '').replace(/\]\]$/, '').split('|')[0].split('#')[0].trim();
					await this.app.workspace.openLinkText(cleanPath, '', false);
				}
			}
		}));

		this.renderFullMessages();

		// Conteneur de saisie unifié Copilot (cadre fluide et intégré)
		const inputCard = container.createDiv({ cls: 'sbm-chat-input-card' });

		// 1. Barre de contexte intégrée DANS le cadre en haut
		this.cardTopContextEl = inputCard.createDiv({ cls: 'sbm-card-top-context' });
		this.renderContextInsideCard();

		// 2. Zone de texte fluide avec auto-agrandissement dynamique
		this.textareaEl = inputCard.createEl('textarea', {
			cls: 'sbm-chat-textarea',
			// L'option placeholder de createEl est ignorée pour un textarea
			attr: { placeholder: t('chat.placeholder') }
		});

		this.textareaEl.addEventListener('input', () => {
			this.adjustTextareaHeight();
			this.slashSuggest?.update();
			this.noteSuggest?.update();
		});
		const textarea = this.textareaEl;
		const setText = (value: string, caret: number) => {
			textarea.value = value;
			textarea.focus();
			textarea.setSelectionRange(caret, caret);
			this.adjustTextareaHeight();
		};
		this.slashSuggest = new InlineSuggest(inputCard, textarea,
			(value, caret) => slashSuggestions(value.slice(0, caret), this.slashItems()),
			item => ({ icon: item.icon, label: `/${item.name}`, detail: item.detail }),
			item => setText(`/${item.name} `, item.name.length + 2));
		// Les notes du coffre ne sont relues qu'à l'ouverture de la liste, pas à chaque lettre
		let targets: MentionTarget[] | null = null;
		this.noteSuggest = new InlineSuggest(inputCard, textarea,
			(value, caret) => {
				const mention = mentionAt(value, caret);
				if (!mention) {
					targets = null;
					return null;
				}
				targets ??= mentionTargets(this.app, this.orchestrator.getVaultContext().getFilterService(), this.lastActiveFile ?? this.app.workspace.getActiveFile());
				return matchMentions(targets, mention.query);
			},
			target => ({
				icon: target.kind === 'folder' ? 'folder' : 'file-text',
				label: target.alias ?? target.name,
				detail: target.path
			}),
			target => {
				const next = replaceMention(textarea.value, textarea.selectionStart ?? textarea.value.length, target.kind === 'folder' ? '' : mentionText(target));
				setText(next.value, next.caret);
				targets = null;
				// Un dossier n'a pas de lien : il reste joint au-dessus du message
				if (target.kind === 'folder') this.addContextItem({ type: 'folder', path: normalizePath(target.path), title: target.name, desc: target.path });
			});
		textarea.addEventListener('blur', () => window.setTimeout(() => {
			this.slashSuggest?.close();
			this.noteSuggest?.close();
		}, 150));

		// 3. Barre d'outils inférieure intégrée DANS le cadre
		const inputBottomBar = inputCard.createDiv({ cls: 'sbm-input-bottom-bar' });

		const inputLeftActions = inputBottomBar.createDiv({ cls: 'sbm-input-left-actions' });

		const currentModelBtn = inputLeftActions.createEl('button', {
			cls: 'sbm-input-model-btn',
			text: `⚡ ${this.plugin.settings.llmModel || this.plugin.settings.llmProvider} ▾`
		});
		currentModelBtn.title = t('chat.modelTooltip');

		const openModelModal = () => {
			new ModelPickerModal(this.app, this.plugin, (selected) => {
				currentModelBtn.setText(`⚡ ${selected.name} ▾`);
			}).open();
		};

		currentModelBtn.addEventListener('click', openModelModal);

		const voiceBtn = inputLeftActions.createEl('button', {
			cls: 'sbm-input-voice-btn'
		});
		setIcon(voiceBtn, 'mic');
		voiceBtn.title = t('chat.dictate');
		voiceBtn.addEventListener('click', () => {
			void this.toggleVoiceRecording(voiceBtn, inputCard);
		});

		// Pastille de progression vocale in-situ (à côté du micro)
		this.voiceStatusPillEl = inputLeftActions.createDiv({ cls: 'sbm-voice-inline-status' });
		this.voiceStatusPillEl.hide();

		this.sendBtnEl = inputBottomBar.createEl('button', {
			cls: 'sbm-chat-send-btn mod-cta'
		});
		setIcon(this.sendBtnEl, 'arrow-up');
		this.sendBtnEl.title = t('chat.send');

		this.sendBtnEl.addEventListener('click', asyncHandler(() => this.handleSendMessage()));

		this.textareaEl.addEventListener('keydown', (e: KeyboardEvent) => {
			if (this.slashSuggest?.handleKey(e) || this.noteSuggest?.handleKey(e)) return;
			if (e.key === 'Enter' && !e.shiftKey) {
				const val = this.textareaEl?.value?.trim() || '';
				if (INCLUDE_COMMANDS.some(c => val === `/${c}`)) {
					e.preventDefault();
					if (this.textareaEl) {
						this.textareaEl.value = '';
						this.adjustTextareaHeight();
					}
					this.openIncludeExcludedFolderModal();
					return;
				}
				e.preventDefault();
				void this.handleSendMessage();
			}
		});

		window.setTimeout(() => {
			if (this.textareaEl) {
				this.adjustTextareaHeight();
				this.textareaEl.focus();
			}
		}, 30);
	}

	private renderContextInsideCard(): void {
		if (!this.cardTopContextEl) return;
		this.cardTopContextEl.empty();

		const leftPills = this.cardTopContextEl.createDiv({ cls: 'sbm-card-context-left' });
		const filterService = this.orchestrator.getVaultContext().getFilterService();

		// Bouton « + Ajouter du contexte »
		const addContextBtn = leftPills.createEl('button', {
			cls: 'sbm-card-add-context-btn',
			text: t('chat.addContext')
		});
		addContextBtn.title = t('chat.addContextTooltip');
		addContextBtn.addEventListener('click', () => {
			new ContextPickerModal(this.app, (item) => {
				this.addContextItem(item);
			}, this.plugin.settings).open();
		});


		// Recherche de la note active ou de la dernière note ouverte
		let activeFile: TFile | null = this.lastActiveFile || this.app.workspace.getActiveFile();
		if (!activeFile) {
			const mdLeaves = this.app.workspace.getLeavesOfType('markdown');
			for (const leaf of mdLeaves) {
				const view = leaf.view as MarkdownView;
				if (view && view.file instanceof TFile) {
					activeFile = view.file;
					break;
				}
			}
		}
		if (!activeFile) {
			const recentFiles = this.app.vault.getMarkdownFiles();
			if (recentFiles.length > 0) {
				activeFile = recentFiles.sort((a, b) => b.stat.mtime - a.stat.mtime)[0];
			}
		}

		if (activeFile && !filterService.isFileExcluded(activeFile)) {
			const isAlreadyAttached = this.attachedContexts.some(c => c.path === activeFile?.path);
			if (!isAlreadyAttached) {
				const activeNoteBtn = leftPills.createEl('button', {
					cls: 'sbm-card-active-note-pill',
					text: t('chat.addActiveNote', { name: activeFile.basename })
				});
				activeNoteBtn.title = t('chat.addActiveNoteTooltip', { name: activeFile.basename });
				const fileToAdd = activeFile;
				activeNoteBtn.addEventListener('click', () => {
					this.addContextItem({
						type: 'active-note',
						path: normalizePath(fileToAdd.path),
						title: fileToAdd.basename,
						desc: fileToAdd.path
					});
				});
			}
		}

		// Bouton discret "📂 + Dossier exclu" (placé après le bouton de note active)
		const hasExcludedFolders = filterService.getParsedFilters().excludedFolders.length > 0;
		if (hasExcludedFolders) {
			const includeExcludedBtn = leftPills.createEl('button', {
				cls: 'sbm-card-include-folder-btn',
				text: t('chat.excludedFolder')
			});
			includeExcludedBtn.title = t('chat.excludedFolderTooltip');
			includeExcludedBtn.addEventListener('click', () => {
				this.openIncludeExcludedFolderModal();
			});
		}

		// Rendu des pilules des dossiers temporairement inclus
		this.temporaryIncludedFolders.forEach((folder) => {
			const pill = leftPills.createSpan({ cls: 'sbm-context-pill sbm-context-pill-temp-included' });
			const folderName = folder.split('/').pop() || folder;
			pill.title = t('chat.includedFolderTooltip', { folder });
			pill.createSpan({ text: t('chat.includedFolder', { name: folderName }), cls: 'sbm-pill-text' });

			const removeBtn = pill.createSpan({ cls: 'sbm-pill-remove' });
			setIcon(removeBtn, 'x');
			removeBtn.title = t('chat.excludeAgain');
			removeBtn.addEventListener('click', (e) => {
				e.stopPropagation();
				this.removeTemporaryIncludedFolder(folder);
			});
		});

		// Rendu des pilules de contexte sélectionnées
		this.attachedContexts.forEach((ctx, index) => {
			const pill = leftPills.createSpan({ cls: 'sbm-context-pill' });
			const icon = ctx.type === 'folder' ? '📁' : ctx.type === 'active-note' ? '⚡' : '📄';
			pill.createSpan({ text: `${icon} ${ctx.title}`, cls: 'sbm-pill-text' });

			const removeBtn = pill.createSpan({ cls: 'sbm-pill-remove' });
			setIcon(removeBtn, 'x');
			removeBtn.title = t('chat.removeContext');
			removeBtn.addEventListener('click', (e) => {
				e.stopPropagation();
				this.attachedContexts.splice(index, 1);
				this.renderContextInsideCard();
			});
		});
	}

	public openIncludeExcludedFolderModal(): void {
		new IncludeExcludedFolderModal(
			this.app,
			this.plugin.settings,
			Array.from(this.temporaryIncludedFolders),
			(chosenFolder) => {
				this.toggleTemporaryIncludedFolder(chosenFolder);
			}
		).open();
	}

	public toggleTemporaryIncludedFolder(folder: string): void {
		const norm = normalizePath(folder);
		if (this.temporaryIncludedFolders.has(norm)) {
			this.removeTemporaryIncludedFolder(norm);
		} else {
			this.addTemporaryIncludedFolder(norm);
		}
	}

	public addTemporaryIncludedFolder(folder: string): void {
		const norm = normalizePath(folder);
		if (!this.temporaryIncludedFolders.has(norm)) {
			this.temporaryIncludedFolders.add(norm);
			this.orchestrator.setTemporaryIncludedFolders(Array.from(this.temporaryIncludedFolders));
			this.renderContextInsideCard();
			new Notice(t('chat.folderIncluded', { folder: norm }));
		}
	}

	public removeTemporaryIncludedFolder(folder: string): void {
		const norm = normalizePath(folder);
		if (this.temporaryIncludedFolders.has(norm)) {
			this.temporaryIncludedFolders.delete(norm);
			this.orchestrator.setTemporaryIncludedFolders(Array.from(this.temporaryIncludedFolders));
			this.attachedContexts = this.attachedContexts.filter(c => normalizePath(c.path).toLowerCase() !== norm.toLowerCase());
			this.renderContextInsideCard();
			new Notice(t('chat.folderRemoved', { folder: norm }));
		}
	}

	private addContextItem(item: ContextItem): void {
		if (item.type === 'folder') {
			this.addTemporaryIncludedFolder(item.path);
		}
		if (!this.attachedContexts.some(c => c.path === item.path)) {
			this.attachedContexts.push(item);
			this.renderContextInsideCard();
			new Notice(t('chat.contextAttached', { title: item.title }));
		}
	}

	/** Redessine la conversation. `forceBottom` : action de l'utilisateur qui ramène en bas (envoi, nouvelle conversation). */
	private renderFullMessages(forceBottom = false): void {
		if (!this.messagesContainerEl) return;
		if (forceBottom) this.stickToBottom = true;
		const previousTop = this.messagesContainerEl.scrollTop;
		this.messagesContainerEl.empty();

		if (this.messages.length <= 1) {
			this.renderSuggestedPrompts(this.messagesContainerEl);
		}

		this.messages.forEach((msg, idx) => {
			if (msg.role === 'system') return;
			this.renderSingleMessageElement(msg, idx);
		});

		// Lecture plus haut dans la conversation : on garde la position au lieu de sauter en bas
		if (this.stickToBottom) this.scrollToBottom();
		else this.messagesContainerEl.scrollTop = previousTop;
		this.updateJumpButton();
	}

	/** Planning des jours changés, sous un seul message à la fois, toujours à jour. */
	private renderPlanCards(bubbleEl: HTMLElement, msg: ChatMessage): void {
		this.planCards.forEach(card => card.remove());
		const today = DayPlannerService.currentDate();
		const dates = (msg.planDates ?? [today]).filter(date => date >= today);
		this.planCards = (dates.length ? dates : [today]).map(date => new DayPlanCard(bubbleEl, this.plugin, true, date));
		this.refreshDayPlan();
	}

	public refreshDayPlan(): void {
		this.planCards.forEach(card => card.render());
	}

	private renderSuggestedPrompts(container: HTMLElement): void {
		const suggestionsBox = container.createDiv({ cls: 'sbm-suggested-prompts-box' });
		suggestionsBox.createDiv({ cls: 'sbm-suggested-title', text: t('chat.suggested') });

		const prompts = [
			{
				title: t('chat.suggest.note.title'),
				desc: t('chat.suggest.note.desc'),
				prompt: t('chat.suggest.note.prompt')
			},
			{
				title: t('chat.suggest.contacts.title'),
				desc: t('chat.suggest.contacts.desc'),
				prompt: t('chat.suggest.contacts.prompt')
			},
			{
				title: t('chat.suggest.focus.title'),
				desc: t('chat.suggest.focus.desc'),
				prompt: t('chat.suggest.focus.prompt')
			}
		];

		const grid = suggestionsBox.createDiv({ cls: 'sbm-suggested-grid' });
		prompts.forEach(p => {
			const card = grid.createDiv({ cls: 'sbm-suggested-card' });
			const topRow = card.createDiv({ cls: 'sbm-suggested-card-header' });
			topRow.createDiv({ cls: 'sbm-suggested-card-title', text: p.title });
			const iconSpan = topRow.createSpan({ cls: 'sbm-suggested-card-icon' });
			setIcon(iconSpan, 'plus-circle');

			card.createDiv({ cls: 'sbm-suggested-card-desc', text: p.desc });

			card.addEventListener('click', () => {
				if (this.textareaEl) {
					this.textareaEl.value = p.prompt;
					void this.handleSendMessage();
				}
			});
		});
	}

	/** Notes en lien dans le message envoyé, sauf celles que l'IA n'a pas le droit de lire. */
	private async citedNotes(): Promise<Array<{ path: string }>> {
		const asked = [...this.messages].reverse().find(m => m.role === 'user')?.content ?? '';
		const filter = this.orchestrator.getVaultContext().getFilterService();
		const notes: Array<{ path: string }> = [];
		for (const link of citedLinks(asked)) {
			const file = this.app.metadataCache.getFirstLinkpathDest(link, '');
			if (!file || file.extension !== 'md' || [...notes, ...this.attachedContexts].some(n => n.path === file.path)) continue;
			if (filter.isFileExcluded(file, await this.app.vault.cachedRead(file))) new Notice(t('chat.linkExcluded', { name: file.basename }));
			else notes.push({ path: file.path });
		}
		return notes;
	}

	private cleanWikilinkSyntax(rawText: string): string {
		// Supprime les accents graves/backticks autour des wikilinks (ex: `[[Claire]]` -> [[Claire]])
		return cleanAiMarkdown(rawText);
	}

	private renderSingleMessageElement(msg: ChatMessage, msgIndex: number): HTMLElement {
		if (!this.messagesContainerEl) return createDiv();

		const msgEl = this.messagesContainerEl.createDiv({
			cls: `sbm-chat-msg ${msg.role}`
		});

		const bubbleEl = msgEl.createDiv({ cls: 'sbm-msg-bubble' });

		// Mode Édition In-Place
		if (this.editingMessageIndex === msgIndex) {
			const editBox = bubbleEl.createDiv({ cls: 'sbm-inline-edit-box' });
			const editTextarea = editBox.createEl('textarea', { cls: 'sbm-inline-edit-textarea' });
			editTextarea.value = msg.content;

			const editActions = editBox.createDiv({ cls: 'sbm-inline-edit-actions' });
			
			const saveBtn = editActions.createEl('button', {
				cls: 'sbm-inline-save-btn mod-cta',
				text: t('chat.saveAndSubmit')
			});

			const cancelBtn = editActions.createEl('button', {
				cls: 'sbm-inline-cancel-btn',
				text: t('common.cancel')
			});

			saveBtn.addEventListener('click', asyncHandler(async () => {
				const newText = editTextarea.value.trim();
				if (!newText) return;

				this.messages[msgIndex].content = newText;
				// Tronque l'historique après ce message pour regénérer la suite
				this.messages.splice(msgIndex + 1);


			this.editingMessageIndex = null;
				this.renderFullMessages(true);

				// Relance la génération de l'assistant à partir de cette modification
				await this.triggerAssistantGeneration();
			}));

			cancelBtn.addEventListener('click', () => {


			this.editingMessageIndex = null;
				this.renderFullMessages();
			});

			window.setTimeout(() => editTextarea.focus(), 30);
			return bubbleEl;
		}

		// Contenu Markdown normal (nettoyé de tout backtick parasite autour des liens)
		const textContentEl = bubbleEl.createDiv({ cls: 'sbm-msg-text-content' });
		if (msg.content) {
			const cleanedContent = this.cleanWikilinkSyntax(msg.content);
			void MarkdownRenderer.render(this.app, cleanedContent, textContentEl, '', this);

			// Intégration in-place des widgets de tâches au cœur du message
			const promptSession = this.promptSessions.get(msg);
			if (promptSession) {
				this.renderApplyBar(bubbleEl, msg, promptSession);
			} else if (msg.role === 'assistant') {
				void this.upgradeTaskElementsInPlace(textContentEl, msg.content, msg.tasks);

				if (msg.proposals && msg.proposals.length > 0) {
					ActionPreviewWidget.render(bubbleEl, msg.proposals, this.actionExecutor, this.app);

					const noteCreations = msg.proposals.filter((p): p is CreateNoteActionProposal => p.type === 'create_note');
					if (noteCreations.length > 0) {
						const directButtonsContainer = bubbleEl.createDiv({ cls: 'sbm-direct-open-note-container' });
						noteCreations.forEach(nc => {
							const createProp = nc;
							const targetPath = createProp.targetPath || (createProp.folder ? `${createProp.folder}/${createProp.fileName}` : createProp.fileName);
							const cleanName = createProp.fileName?.replace(/\.md$/, '') || targetPath.split('/').pop()?.replace(/\.md$/, '') || t('chat.noteFallback');
							const btn = directButtonsContainer.createEl('button', {
								cls: 'sbm-direct-open-note-btn',
								text: t('chat.openNote', { name: cleanName })
							});
							btn.title = t('chat.openNoteTooltip', { path: targetPath });
							btn.addEventListener('click', asyncHandler(async () => {
								await ActionPreviewWidget.openNote(this.app, targetPath);
							}));
						});
					}
				}
			}
		}

		if (msg.dayPlan && this.plugin.isFeatureEnabled('dayPlanner') && !this.messages.slice(msgIndex + 1).some(m => m.dayPlan)) this.renderPlanCards(bubbleEl, msg);

		// Barre de métadonnées et actions (Copilot-like)
		const metaBar = bubbleEl.createDiv({ cls: 'sbm-msg-meta-bar' });

		const timeText = msg.timestamp
			? new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
			: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
		metaBar.createSpan({ cls: 'sbm-msg-time', text: timeText });

		const actionsGroup = metaBar.createDiv({ cls: 'sbm-msg-actions-group' });

		// 1. Bouton Copier
		const copyBtn = actionsGroup.createEl('button', { cls: 'sbm-msg-action-icon-btn' });
		setIcon(copyBtn, 'copy');
		copyBtn.title = t('chat.copyMessage');
		copyBtn.addEventListener('click', asyncHandler(async () => {
			await navigator.clipboard.writeText(msg.content);
			new Notice(t('chat.messageCopied'));
			setIcon(copyBtn, 'check');
			window.setTimeout(() => setIcon(copyBtn, 'copy'), 1500);
		}));

		// 2. Bouton Éditer (pour messages utilisateur -> édition in-place)
		if (msg.role === 'user') {
			const editBtn = actionsGroup.createEl('button', { cls: 'sbm-msg-action-icon-btn' });
			setIcon(editBtn, 'pencil');
			editBtn.title = t('chat.editMessage');
			editBtn.addEventListener('click', () => {
				this.editingMessageIndex = msgIndex;
				this.renderFullMessages();
			});
		}

		// 3. Bouton Réessayer / Régénérer, sauf si la réponse a changé le planning : le changement serait refait
		if (msg.role === 'assistant' && !msg.dayPlan) {
			const retryBtn = actionsGroup.createEl('button', { cls: 'sbm-msg-action-icon-btn sbm-msg-retry-btn' });
			setIcon(retryBtn, 'rotate-cw');
			retryBtn.title = t('chat.retry');
			retryBtn.addEventListener('click', asyncHandler(async () => {
				const session = this.promptSessions.get(msg);
				if (session) {
					this.messages.splice(msgIndex);
					await this.generatePromptResult(session);
					return;
				}
				this.messages.splice(msgIndex); // Retire cette réponse et les suivantes
				this.renderFullMessages(true);
				await this.triggerAssistantGeneration();
			}));
		}

		// 4. Bouton Supprimer (Actif sur TOUS les messages : utilisateur ET assistant)
		const delBtn = actionsGroup.createEl('button', { cls: 'sbm-msg-action-icon-btn' });
		setIcon(delBtn, 'trash');
		delBtn.title = t('chat.deleteMessage');
		delBtn.addEventListener('click', () => {
			this.messages.splice(msgIndex, 1);
			if (this.messages.length === 0) {
				this.messages = [
					{
						role: 'assistant',
						content: t('chat.cleared'),
						timestamp: new Date().toISOString()
					}
				];
			}
			this.renderFullMessages();
			new Notice(t('chat.messageDeleted'));
		});

		return bubbleEl;
	}

	private async upgradeTaskElementsInPlace(
		textContentEl: HTMLElement,
		content: string,
		attachedTasks?: ObsidianTask[]
	): Promise<void> {
		// 1. Récupère les tâches du coffre. Rapprochement tolérant pour les tâches renvoyées par
		// l'assistant, strict quand on compare à tout le coffre.
		const matchMode: TaskMatchMode = attachedTasks && attachedTasks.length > 0 ? 'attached' : 'vault';
		let vaultTasks: ObsidianTask[] = attachedTasks && attachedTasks.length > 0 ? attachedTasks : [];
		if (vaultTasks.length === 0) {
			try {
				const vaultContext = new VaultContextService(this.app, this.plugin.settings);
				vaultTasks = await vaultContext.searchTasks({});
			} catch {
				vaultTasks = [];
			}
		}

		let upgradedCount = 0;
		const usedTaskIds = new Set<string>();

		// A. Traitement des blocs de code <pre> contenant des tâches Markdown
		const preElements = Array.from(textContentEl.querySelectorAll('pre'));
		preElements.forEach(pre => {
			if (pre.closest('.sbm-inline-task-wrapper') || pre.closest('.sbm-chat-task-card') || pre.closest('.sbm-chat-tasks-container')) return;
			const rawText = pre.textContent || '';
			const lines = rawText.split('\n').map(l => l.trim()).filter(Boolean);

			const taskLines: ObsidianTask[] = [];
			lines.forEach(line => {
				// Recherche match dans les tâches du coffre
				const matched = vaultTasks.find(vt => {
					const taskId = `${vt.filePath}:${vt.lineNumber}`;
					if (usedTaskIds.has(taskId)) return false;
					return isTaskMatch(line, vt.title, matchMode);
				});

				if (matched) {
					usedTaskIds.add(`${matched.filePath}:${matched.lineNumber}`);
					taskLines.push(matched);
				} else if (/^\[[ xX/]\]|^[-*0-9.]+\s*\[[ xX/]\]/.test(line) || (line.includes('📅') && line.includes('#tm/'))) {
					const cleanLine = TaskMutator.cleanTaskPrefix(line);
					const parsed = TaskParser.parseLine(`- [ ] ${cleanLine}`, 'Coffre', 1, this.plugin.settings);
					if (parsed) taskLines.push(parsed);
				}
			});

			if (taskLines.length > 0) {
				const tasksContainer = createDiv();
				tasksContainer.className = 'sbm-chat-tasks-container';
				taskLines.forEach(t => {
					TaskCardWidget.render(tasksContainer, t, this.plugin, () => {
						this.renderFullMessages();
					});
					upgradedCount++;
				});
				pre.replaceWith(tasksContainer);
			}
		});

		// B. Traitement des tableaux markdown <table> contenant des tâches
		const tableElements = Array.from(textContentEl.querySelectorAll('table'));
		tableElements.forEach(table => {
			if (table.closest('.sbm-inline-task-wrapper') || table.closest('.sbm-chat-task-card') || table.closest('.sbm-chat-tasks-container')) return;
			const rows = Array.from(table.querySelectorAll('tbody tr, tr')).filter(r => !r.closest('thead'));
			if (rows.length === 0) return;

			const rowTasks: ObsidianTask[] = [];
			rows.forEach(row => {
				const cells = Array.from(row.querySelectorAll('td, th'));
				if (cells.length === 0) return;
				const rowText = cells.map(c => c.textContent || '').join(' ');

				const matched = vaultTasks.find(vt => {
					const taskId = `${vt.filePath}:${vt.lineNumber}`;
					if (usedTaskIds.has(taskId)) return false;
					return isTaskMatch(rowText, vt.title, matchMode);
				});

				if (matched) {
					usedTaskIds.add(`${matched.filePath}:${matched.lineNumber}`);
					rowTasks.push(matched);
				}
			});

			// Si au moins une ligne du tableau correspond à une tâche du coffre
			if (rowTasks.length > 0) {
				const tasksContainer = createDiv();
				tasksContainer.className = 'sbm-chat-tasks-container';
				rowTasks.forEach(t => {
					TaskCardWidget.render(tasksContainer, t, this.plugin, () => {
						this.renderFullMessages();
					});
					upgradedCount++;
				});
				table.replaceWith(tasksContainer);
			}
		});

		// C. Recherche dans tous les <li> et <p> candidats
		const candidateElements = Array.from(textContentEl.querySelectorAll('li, p'));

		candidateElements.forEach(el => {
			if (el.closest('.sbm-inline-task-wrapper') || el.closest('.sbm-chat-task-card') || el.closest('.sbm-chat-tasks-container')) return;

			// Si c'est un parent <li> contenant d'autres <li>, ignorer (on ne traite que les feuilles)
			if (el.tagName.toLowerCase() === 'li' && el.querySelector('li') !== null) return;

			const text = el.textContent || '';
			if (!text.trim()) return;

			// Si c'est un paragraphe <p>, on n'analyse QUE s'il commence par une puce ou contient des marqueurs explicites de tâche
			if (el.tagName.toLowerCase() === 'p') {
				const isTaskLike =
					/^[-*0-9.]+\s*\[[ xX/]\]/.test(text.trim()) ||
					text.includes('📅') ||
					text.includes('⚡') ||
					text.includes('#tm/') ||
					text.includes(`#${this.plugin.settings.energyTagPrefix || 'energie'}/`);
				if (!isTaskLike) return;
			}

			// Recherche par similarité floue avec les tâches du coffre
			const matched = vaultTasks.find(vt => {
				const taskId = `${vt.filePath}:${vt.lineNumber}`;
				if (usedTaskIds.has(taskId)) return false;
				return isTaskMatch(text, vt.title, matchMode);
			});

			if (matched) {
				const taskId = `${matched.filePath}:${matched.lineNumber}`;
				usedTaskIds.add(taskId);

				const wrapper = createDiv();
				wrapper.className = 'sbm-inline-task-wrapper';
				TaskCardWidget.render(wrapper, matched, this.plugin, () => {
					this.renderFullMessages();
				});
				el.replaceWith(wrapper);
				markInlineTaskLists(wrapper);
				upgradedCount++;
			} else if (
				/^\[[ xX/]\]/.test(text.trim()) ||
				el.classList.contains('task-list-item') ||
				el.querySelector('input[type="checkbox"]') !== null ||
				(text.includes('📅') && (text.includes('⚡') || text.includes('#tm/')))
			) {
				const cleanLine = TaskMutator.cleanTaskPrefix(text);
				const parsed = TaskParser.parseLine(`- [ ] ${cleanLine}`, 'Coffre', 1, this.plugin.settings);
				if (parsed) {
					const wrapper = createDiv();
					wrapper.className = 'sbm-inline-task-wrapper';
					TaskCardWidget.render(wrapper, parsed, this.plugin, () => {
						this.renderFullMessages();
					});
					el.replaceWith(wrapper);
					markInlineTaskLists(wrapper);
					upgradedCount++;
				}
			}
		});

		// D. Fallback : Si des tâches spécifiques ont été trouvées mais qu'aucune n'a été matchée
		if (upgradedCount === 0 && attachedTasks && attachedTasks.length > 0) {
			const tasksContainer = textContentEl.createDiv({ cls: 'sbm-chat-tasks-container' });
			attachedTasks.forEach(task => {
				TaskCardWidget.render(tasksContainer, task, this.plugin, () => {
					this.renderFullMessages();
				});
			});
		}
	}

	/** Suit la fin de la conversation, sauf si l'utilisateur lit plus haut. */
	private scrollToBottom(): void {
		if (this.messagesContainerEl && this.stickToBottom) {
			this.messagesContainerEl.scrollTop = this.messagesContainerEl.scrollHeight;
		}
		this.updateJumpButton();
	}

	private updateJumpButton(): void {
		this.jumpToBottomEl?.toggleClass('is-visible', !this.stickToBottom);
		this.jumpToBottomEl?.toggleClass('has-new', !this.stickToBottom && this.isGenerating);
	}

	private async handleSendMessage(): Promise<void> {
		if (!this.textareaEl) return;

		if (this.isGenerating) {
			this.cancelCurrentGeneration();
			if (this.sendBtnEl) setIcon(this.sendBtnEl, 'arrow-up');
			return;
		}

		const text = this.textareaEl.value.trim();
		if (!text) return;

		const slash = matchSlashCommand(text, this.enabledPrompts());
		if (slash) {
			this.textareaEl.value = '';
			this.adjustTextareaHeight();
			this.slashSuggest?.close();
			await this.runSlashPrompt(slash.prompt, slash.rest, text);
			return;
		}

		// 1. Ajouter le message utilisateur
		this.messages.push({ role: 'user', content: text, timestamp: new Date().toISOString() });
		this.renderFullMessages(true);

		this.textareaEl.value = '';
		this.adjustTextareaHeight();
		await this.triggerAssistantGeneration();
	}

	/**
	 * Sauvegarde la conversation en note Markdown. La première fois une note est créée dans le
	 * dossier des conversations ; ensuite la même note est mise à jour (ses propriétés sont gardées).
	 */
	private async saveConversation(): Promise<void> {
		const messages = savableMessages(this.messages);
		if (!messages.length) {
			new Notice(t('chat.nothingToSave'));
			return;
		}
		if (this.isGenerating) {
			new Notice(t('chat.waitToSave'));
			return;
		}
		const vault = this.app.vault;
		const now = new Date();
		const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}T${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
		try {
			let file = this.savedFile && vault.getAbstractFileByPath(this.savedFile.path) === this.savedFile ? this.savedFile : null;
			const updated = !!file;
			if (file) {
				await vault.process(file, content => replaceConversationBody(content, this.messages));
				await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
					fm.messages = messages.length;
					fm.modifie = stamp;
				});
			} else {
				const folder = normalizePath(this.plugin.settings.chatFolder?.trim() || t('settings.ai.conversationsPlaceholder'));
				if (!vault.getAbstractFileByPath(folder)) await vault.createFolder(folder);
				const base = conversationFileName(this.messages, now);
				let path = normalizePath(`${folder}/${base}.md`);
				for (let i = 2; vault.getAbstractFileByPath(path); i++) path = normalizePath(`${folder}/${base} ${i}.md`);
				file = await vault.create(path, serializeConversation(this.messages, {
					title: conversationTitle(this.messages),
					created: stamp,
					model: this.plugin.settings.llmModel || undefined
				}));
			}
			this.savedFile = file;
			const saved = file;
			const frag = createFragment(f => {
				f.appendText(t('chat.saved', { status: updated ? t('chat.savedUpdated') : t('chat.savedNew'), name: saved.basename }));
				const open = f.createEl('button', { text: t('common.open') });
				open.addEventListener('click', () => void this.app.workspace.getLeaf('tab').openFile(saved));
			});
			new Notice(frag, 6000);
		} catch (err) {
			new Notice(t('chat.saveFailed', { message: err instanceof Error ? err.message : String(err) }));
		}
	}

	/** Recharge une conversation sauvegardée (les retouches faites dans la note sont reprises). */
	private async loadConversation(file: TFile): Promise<void> {
		const messages = parseConversation(await this.app.vault.read(file));
		if (!messages) {
			new Notice(t('chat.notAConversation', { name: file.basename }));
			return;
		}
		await this.setConversation(messages);
		this.savedFile = file;
		new Notice(t('chat.loaded', { name: file.basename }));
	}

	private enabledPrompts(): ConfiguredPrompt[] {
		return this.plugin.getPrompts().filter(p => p.enabled);
	}

	private slashItems(): SlashItem[] {
		const prompts: SlashItem[] = this.enabledPrompts().map(p => ({
			name: p.name,
			icon: p.icon || 'sparkles',
			detail: p.description?.trim() || t('chat.slash.aiAction'),
			prompt: p
		}));
		const planning: SlashItem[] = this.plugin.isFeatureEnabled('dayPlanner')
			? [{ name: 'planning', icon: 'calendar-range', detail: t('chat.slash.planning') }]
			: [];
		return [...planning, ...prompts, { name: 'inclure', icon: 'folder-open', detail: t('chat.slash.include') }];
	}

	/** Vue Markdown de la note de travail : la dernière note active, sinon la plus récente. */
	private workingNoteView(): MarkdownView | null {
		const file = this.lastActiveFile;
		let found: MarkdownView | null = null;
		if (file) {
			this.app.workspace.iterateAllLeaves(leaf => {
				if (!found && leaf.view instanceof MarkdownView && leaf.view.file?.path === file.path) found = leaf.view;
			});
		}
		if (found) return found;
		const recent = this.app.workspace.getMostRecentLeaf();
		if (recent?.view instanceof MarkdownView) return recent.view;
		const leaf = this.app.workspace.getLeavesOfType('markdown')[0];
		return leaf?.view instanceof MarkdownView ? leaf.view : null;
	}

	/**
	 * `/Nom texte` : l'action traite le texte tapé. `/Nom` seul : elle traite la note de travail
	 * (sélection, paragraphe… selon sa cible). Le résultat arrive dans la conversation, avec un
	 * bouton pour l'appliquer à la note.
	 */
	private async runSlashPrompt(prompt: ConfiguredPrompt, rest: string, typed: string): Promise<void> {
		let session: PromptSession | null;
		if (rest) {
			const file = this.lastActiveFile ?? this.workingNoteView()?.file ?? null;
			session = await PromptSession.createDetached(this.plugin, prompt, rest, file);
		} else {
			const view = this.workingNoteView();
			if (!view) {
				new Notice(t('chat.promptNeedsText', { name: prompt.name }));
				return;
			}
			session = await PromptSession.create(this.plugin, prompt, view.editor, view);
		}
		if (!session) return;
		session.destinationOptions = { inChat: true };

		const target = session.targetInfo();
		const where = rest ? '' : t('chat.promptWhere', { target: target.label.toLowerCase(), note: session.noteName ? t('chat.promptWhereNote', { name: session.noteName }) : '' });
		this.messages.push({ role: 'user', content: rest ? typed : `${typed}${where}`, timestamp: new Date().toISOString() });
		this.renderFullMessages(true);
		await this.generatePromptResult(session);
	}

	/** Génère le résultat d'une action IA et l'ajoute à la conversation. */
	private async generatePromptResult(session: PromptSession): Promise<void> {
		this.renderFullMessages(true);
		if (!this.messagesContainerEl) return;
		const pending = this.messagesContainerEl.createDiv({ cls: 'sbm-chat-msg assistant' });
		const box = pending.createDiv({ cls: 'sbm-msg-bubble sbm-msg-streaming' }).createDiv({ cls: 'sbm-thinking-box' });
		const spinner = box.createDiv({ cls: 'sbm-thinking-spinner' });
		for (let i = 0; i < 3; i++) spinner.createSpan({ cls: 'sbm-dot' });
		box.createSpan({ cls: 'sbm-thinking-label', text: `${session.title}…` });
		this.scrollToBottom();

		let msg: ChatMessage;
		try {
			const result = await session.generate();
			msg = { role: 'assistant', content: result, timestamp: new Date().toISOString() };
			this.promptSessions.set(msg, session);
		} catch (err) {
			msg = { role: 'assistant', content: t('chat.promptError', { title: session.title, message: err instanceof Error ? err.message : String(err) }), timestamp: new Date().toISOString() };
		}
		pending.remove();
		this.messages.push(msg);
		this.renderFullMessages();
	}

	/** Bouton « appliquer » sous un résultat d'action IA : destination prévue + menu ▾. */
	private renderApplyBar(bubbleEl: HTMLElement, msg: ChatMessage, session: PromptSession): void {
		const bar = bubbleEl.createDiv({ cls: 'sbm-chat-apply-bar' });
		const split = bar.createDiv({ cls: 'sbm-note-action-split' });
		const primary = session.primary();
		const main = split.createEl('button', { cls: 'sbm-note-action-btn primary sbm-note-action-split-main' });
		setIcon(main.createSpan({ cls: 'sbm-note-action-btn-icon' }), primary.icon);
		main.createSpan({ text: primary.label });
		const more = split.createEl('button', { cls: 'sbm-note-action-btn primary sbm-note-action-split-more', attr: { 'aria-label': t('chat.otherDestinations') } });
		setIcon(more, 'chevron-down');

		const apply = async (spec: typeof primary.spec) => {
			const ok = await session.apply(spec, msg.content);
			if (ok) {
				main.addClass('is-applied');
				window.setTimeout(() => main.removeClass('is-applied'), 1500);
			}
		};
		main.addEventListener('click', () => void apply(primary.spec));
		more.addEventListener('click', (evt) => {
			const menu = new Menu();
			for (const choice of session.destinations()) {
				menu.addItem(item => item.setTitle(choice.label).setIcon(choice.icon).onClick(() => void apply(choice.spec)));
			}
			menu.showAtMouseEvent(evt);
		});
	}

	private async triggerAssistantGeneration(): Promise<void> {
		this.isGenerating = true;
		if (this.sendBtnEl) {
			setIcon(this.sendBtnEl, 'square');
			this.sendBtnEl.title = t('chat.stop');
		}

		// Préparation de la bulle assistant avec spinner animé
		const assistantMsg: ChatMessage = { role: 'assistant', content: '', timestamp: new Date().toISOString() };
		this.messages.push(assistantMsg);

		if (!this.messagesContainerEl) return;
		const msgEl = this.messagesContainerEl.createDiv({ cls: 'sbm-chat-msg assistant' });
		const bubbleEl = msgEl.createDiv({ cls: 'sbm-msg-bubble sbm-msg-streaming' });

		const thinkingBox = bubbleEl.createDiv({ cls: 'sbm-thinking-box' });
		const spinnerIcon = thinkingBox.createDiv({ cls: 'sbm-thinking-spinner' });
		spinnerIcon.createSpan({ cls: 'sbm-dot' });
		spinnerIcon.createSpan({ cls: 'sbm-dot' });
		spinnerIcon.createSpan({ cls: 'sbm-dot' });

		const thinkingLabel = thinkingBox.createSpan({
			cls: 'sbm-thinking-label',
			text: t('chat.thinking')
		});

		const textContentEl = bubbleEl.createDiv({ cls: 'sbm-msg-text-content' });
		this.scrollToBottom();

		this.currentAbortController = new AbortController();

		try {
			const apiKey = await this.plugin.getSecretApiKey(this.plugin.settings.llmProvider);
			const config: LLMConfig = {
				provider: this.plugin.settings.llmProvider,
				endpoint: this.plugin.settings.llmEndpoint,
				model: this.plugin.settings.llmModel,
				productId: this.plugin.settings.infomaniakProductId,
				...llmLimits(this.plugin.settings),
				apiKey,
				signal: this.currentAbortController.signal
			};

			const attachedNotesData: Array<{ path: string; title: string; content: string }> = [];
			for (const ctx of [...this.attachedContexts, ...await this.citedNotes()]) {
				const file = this.app.vault.getFileByPath(ctx.path) || this.app.vault.getAbstractFileByPath(ctx.path);
				if (file instanceof TFolder) {
					const mdFiles = this.app.vault.getMarkdownFiles().filter(f => f.path.startsWith(file.path + '/'));
					const fileListStr = mdFiles.slice(0, 15).map(f => `- [[${f.basename}]] (${f.path})`).join('\n');
					attachedNotesData.push({
						path: ctx.path,
						title: `Dossier : ${file.name}`,
						content: `Dossier "${ctx.path}" (${mdFiles.length} note(s) Markdown) :\n${fileListStr}${mdFiles.length > 15 ? '\n... [autres fichiers du dossier consultables via search_vault]' : ''}`
					});
					continue;
				}
				if (file instanceof TFile) {
					const content = await this.app.vault.read(file);
					attachedNotesData.push({
						path: ctx.path,
						title: file.basename,
						// Note entière : l'orchestrateur la coupe au besoin selon la fenêtre de contexte, en signalant la suite
						content
					});
				}
			}

			let currentActiveFile: TFile | null = this.lastActiveFile || this.app.workspace.getActiveFile();
			if (!currentActiveFile) {
				const mdLeaves = this.app.workspace.getLeavesOfType('markdown');
				for (const leaf of mdLeaves) {
					const view = leaf.view as MarkdownView;
					if (view && view.file instanceof TFile) {
						currentActiveFile = view.file;
						break;
					}
				}
			}

			// Planning de la journée modifiable dans toute conversation ; son échec ne bloque pas le chat
			// Lignes effacées dans la note depuis : le planning est alors à refaire, pas à retoucher
			if (this.plugin.isFeatureEnabled('dayPlanner')) await DayPlannerService.syncNote(this.plugin).catch(() => undefined);
			const about = DayPlannerService.chatDays(this.plugin, this.messages);
			const planning = this.plugin.isFeatureEnabled('dayPlanner')
				? await DayPlannerService.chatMode(this.plugin, about.fresh, about.other, about.ask).catch((err: unknown) => {
					console.warn('[Second Brain Manager] Planning indisponible dans le chat :', err);
					return undefined;
				})
				: undefined;

			const agentResponse = await this.orchestrator.executeAgentLoop(
				this.messages.slice(0, -1),
				config,
				attachedNotesData,
				(status) => {
					if (status.type === 'searching' && status.message) {
						thinkingLabel.setText(`🔍 ${status.message}`);
					} else if (status.type === 'thinking') {
						thinkingLabel.setText(t('chat.synthesizing'));
					} else if (status.type === 'done') {
						thinkingBox.remove();
					}
					this.scrollToBottom();
				},
				(_chunk, fullVisibleText) => {
					const cleaned = this.cleanWikilinkSyntax(fullVisibleText);
					textContentEl.setText(cleaned);
					this.scrollToBottom();
				},
				currentActiveFile,
				planning
			);

			bubbleEl.removeClass('sbm-msg-streaming');
			thinkingBox.remove();

			if (agentResponse.executedTools && agentResponse.executedTools.length > 0) {
				const toolBadge = bubbleEl.createDiv({ cls: 'sbm-executed-tools-badge' });
				toolBadge.createSpan({ text: t('chat.searchesDone', { count: agentResponse.executedTools.length }) });
				toolBadge.title = agentResponse.executedTools.join('\n');
			}

			textContentEl.empty();
			if (!agentResponse.text.trim() && agentResponse.actionProposals.length === 0) {
				// Réponse vide (filtrée, interrompue ou refusée par le fournisseur) : le dire plutôt qu'afficher une bulle vide
				agentResponse.text = t('chat.emptyAnswer');
			}
			if (agentResponse.text) {
				const cleanedText = this.cleanWikilinkSyntax(agentResponse.text);
				await MarkdownRenderer.render(this.app, cleanedText, textContentEl, '', this);
				assistantMsg.content = cleanedText;
			}

			if (agentResponse.relevantTasks && agentResponse.relevantTasks.length > 0) {
				assistantMsg.tasks = agentResponse.relevantTasks;
			}
			if (agentResponse.actionProposals.length > 0) {
				assistantMsg.proposals = agentResponse.actionProposals;
			}

			if (agentResponse.trace) assistantMsg.trace = agentResponse.trace;
			if (planning?.dates.size) {
				assistantMsg.dayPlan = true;
				assistantMsg.planDates = [...planning.dates].sort();
				this.renderPlanCards(bubbleEl, assistantMsg);
			}

			// Rendu in-place des widgets de tâches interactifs
			await this.upgradeTaskElementsInPlace(textContentEl, agentResponse.text, assistantMsg.tasks);

			if (agentResponse.actionProposals.length > 0) {
				ActionPreviewWidget.render(bubbleEl, agentResponse.actionProposals, this.actionExecutor, this.app);

				const noteCreations = agentResponse.actionProposals.filter((p): p is CreateNoteActionProposal => p.type === 'create_note');
				if (noteCreations.length > 0) {
					const directButtonsContainer = bubbleEl.createDiv({ cls: 'sbm-direct-open-note-container' });
					noteCreations.forEach(nc => {
						const createProp = nc;
						const targetPath = createProp.targetPath || (createProp.folder ? `${createProp.folder}/${createProp.fileName}` : createProp.fileName);
						const cleanName = createProp.fileName?.replace(/\.md$/, '') || targetPath.split('/').pop()?.replace(/\.md$/, '') || t('chat.noteFallback');
						const btn = directButtonsContainer.createEl('button', {
							cls: 'sbm-direct-open-note-btn',
							text: t('chat.openNote', { name: cleanName })
						});
						btn.title = t('chat.openNoteTooltip', { path: targetPath });
						btn.addEventListener('click', asyncHandler(async () => {
							await ActionPreviewWidget.openNote(this.app, targetPath);
						}));
					});
				}
			}

			const metaBar = bubbleEl.createDiv({ cls: 'sbm-msg-meta-bar' });
			const timeText = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
			metaBar.createSpan({ cls: 'sbm-msg-time', text: timeText });

			const actionsGroup = metaBar.createDiv({ cls: 'sbm-msg-actions-group' });

			const copyBtn = actionsGroup.createEl('button', { cls: 'sbm-msg-action-icon-btn' });
			setIcon(copyBtn, 'copy');
			copyBtn.title = t('chat.copyAnswer');
			copyBtn.addEventListener('click', asyncHandler(async () => {
				await navigator.clipboard.writeText(agentResponse.text);
				new Notice(t('chat.answerCopied'));
				setIcon(copyBtn, 'check');
				window.setTimeout(() => setIcon(copyBtn, 'copy'), 1500);
			}));

			const retryBtn = actionsGroup.createEl('button', { cls: 'sbm-msg-action-icon-btn sbm-msg-retry-btn' });
			setIcon(retryBtn, 'rotate-cw');
			retryBtn.title = t('chat.retry');
			retryBtn.addEventListener('click', asyncHandler(async () => {
				const idx = this.messages.indexOf(assistantMsg);
				if (idx !== -1) {
					this.messages.splice(idx);
				}
				this.renderFullMessages();
				await this.triggerAssistantGeneration();
			}));
			// Le changement du planning est déjà fait : réessayer le referait
			if (assistantMsg.dayPlan) retryBtn.remove();

			const delBtn = actionsGroup.createEl('button', { cls: 'sbm-msg-action-icon-btn' });
			setIcon(delBtn, 'trash');
			delBtn.title = t('chat.deleteAnswer');
			delBtn.addEventListener('click', () => {
				const idx = this.messages.indexOf(assistantMsg);
				if (idx !== -1) {
					this.messages.splice(idx, 1);
					this.renderFullMessages();
				}
			});

			this.attachedContexts = [];
			this.renderContextInsideCard();
		} catch (err: unknown) {
			thinkingBox.remove();
			bubbleEl.removeClass('sbm-msg-streaming');

			const errorMsg = err instanceof Error ? err.message : String(err);
			const isAborted = err instanceof DOMException && err.name === 'AbortError';

			if (isAborted) {
				textContentEl.setText(t('chat.stopped'));
				assistantMsg.content = t('chat.stopped');
			} else {
				// 1. Intégrité de l'historique : Retirer le message d'erreur de this.messages
				const idx = this.messages.indexOf(assistantMsg);
				if (idx !== -1) {
					this.messages.splice(idx, 1);
				}

				// 2. Transformer la bulle en carte d'alerte stylisée
				msgEl.addClass('sbm-chat-msg-error');
				bubbleEl.empty();
				bubbleEl.className = 'sbm-msg-bubble sbm-msg-error-bubble';

				// Header de l'erreur
				const errorHeader = bubbleEl.createDiv({ cls: 'sbm-error-card-header' });
				const titleLeft = errorHeader.createDiv({ cls: 'sbm-error-title-left' });
				const warnIcon = titleLeft.createSpan({ cls: 'sbm-error-warn-icon' });
				setIcon(warnIcon, 'alert-triangle');
				titleLeft.createSpan({
					cls: 'sbm-error-title-text',
					text: t('chat.errorTitle', { provider: this.plugin.settings.llmProvider.toUpperCase() })
				});

				const closeBtn = errorHeader.createEl('button', { cls: 'sbm-error-dismiss-btn' });
				setIcon(closeBtn, 'x');
				closeBtn.title = t('chat.dismissError');
				closeBtn.addEventListener('click', () => {
					msgEl.remove();
				});

				// Corps du message d'erreur (sélectionnable à 100%)
				const errorBody = bubbleEl.createDiv({ cls: 'sbm-error-message-box' });
				errorBody.setText(errorMsg);

				// Barre d'actions correctives contextuelles
				const actionsBar = bubbleEl.createDiv({ cls: 'sbm-error-actions-bar' });

				// Bouton Réessayer
				const retryBtn = actionsBar.createEl('button', {
					cls: 'sbm-error-action-btn mod-cta',
					text: t('chat.retryButton')
				});
				retryBtn.title = t('chat.retryTooltip');
				retryBtn.addEventListener('click', asyncHandler(async () => {
					msgEl.remove();
					await this.triggerAssistantGeneration();
				}));

				// Bouton Gérer les clés d'API
				const secretsBtn = actionsBar.createEl('button', {
					cls: 'sbm-error-action-btn',
					text: t('chat.manageKeys')
				});
				secretsBtn.title = t('chat.manageKeysTooltip');
				secretsBtn.addEventListener('click', () => {
					const curProv = this.plugin.settings.llmProvider;
					const target = (curProv === 'gemini' || curProv === 'openai' || curProv === 'openrouter' || curProv === 'infomaniak' || curProv === 'unsloth')
						? curProv
						: undefined;
					new SecretsManagementModal(this.app, this.plugin, () => {}, target).open();
				});

				// Bouton Copier l'erreur
				const copyErrorBtn = actionsBar.createEl('button', {
					cls: 'sbm-error-action-btn',
					text: t('chat.copyError')
				});
				copyErrorBtn.title = t('chat.copyErrorTooltip');
				copyErrorBtn.addEventListener('click', asyncHandler(async () => {
					await navigator.clipboard.writeText(errorMsg);
					new Notice(t('chat.errorCopied'));
					copyErrorBtn.setText(t('chat.copied'));
					window.setTimeout(() => copyErrorBtn.setText(t('chat.copyError')), 2000);
				}));

				new Notice(t('chat.aiError', { message: errorMsg.slice(0, 80) }));
			}
		} finally {
			this.isGenerating = false;
			this.currentAbortController = null;
			if (this.sendBtnEl) {
				setIcon(this.sendBtnEl, 'arrow-up');
				this.sendBtnEl.title = t('chat.sendShort');
			}
			this.scrollToBottom();
			if (this.textareaEl) this.textareaEl.focus();
		}
	}

	private adjustTextareaHeight(): void {
		if (!this.textareaEl) return;
		// Sans hauteur imposée, scrollHeight donne la hauteur naturelle du texte
		this.textareaEl.style.removeProperty('height');
		const scrollH = this.textareaEl.scrollHeight;
		const targetHeight = Math.min(Math.max(scrollH, 44), 220);
		this.textareaEl.setCssStyles({ height: `${targetHeight}px` });
	}

	private updateVoiceInlineStatus(status: { text: string; isRecording?: boolean; isTranscribing?: boolean } | null): void {
		if (!this.voiceStatusPillEl) return;

		if (!status) {
			this.voiceStatusPillEl.empty();
			this.voiceStatusPillEl.hide();
			return;
		}

		this.voiceStatusPillEl.empty();
		this.voiceStatusPillEl.show();
		this.voiceStatusPillEl.className = 'sbm-voice-inline-status';

		if (status.isRecording) {
			this.voiceStatusPillEl.addClass('is-recording');
			this.voiceStatusPillEl.createSpan({ cls: 'sbm-voice-dot-live' });
		} else if (status.isTranscribing) {
			this.voiceStatusPillEl.addClass('is-transcribing');
			this.voiceStatusPillEl.createSpan({ cls: 'sbm-voice-inline-spinner' });
		}

		this.voiceStatusPillEl.createSpan({ text: status.text, cls: 'sbm-voice-status-text' });
	}

	private async toggleVoiceRecording(voiceBtn: HTMLButtonElement, inputCard: HTMLElement): Promise<void> {
		if (this.audioRecorder.isRecording()) {
			await this.stopVoiceRecording(voiceBtn);
		} else {
			await this.startVoiceRecording(voiceBtn, inputCard);
		}
	}

	private async startVoiceRecording(voiceBtn: HTMLButtonElement, inputCard: HTMLElement): Promise<void> {
		try {
			voiceBtn.addClass('is-recording');
			setIcon(voiceBtn, 'square');
			voiceBtn.title = t('chat.stopRecording');

			this.recordingSeconds = 0;
			this.updateVoiceInlineStatus({ text: t('chat.listening'), isRecording: true });
			this.renderRecordingBanner(inputCard, voiceBtn);

			await this.audioRecorder.startRecording((volume) => {
				if (this.recordingBannerEl) {
					const waveBars = this.recordingBannerEl.querySelectorAll('.sbm-voice-wave-bar');
					waveBars.forEach((bar, idx) => {
						const height = Math.max(4, Math.min(22, Math.round(volume * 24 * (1 + idx * 0.25))));
						(bar as HTMLElement).style.height = `${height}px`;
					});
				}
			});

			this.recordingTimerInterval = window.setInterval(() => {
				this.recordingSeconds++;
				const mins = Math.floor(this.recordingSeconds / 60).toString().padStart(2, '0');
				const secs = (this.recordingSeconds % 60).toString().padStart(2, '0');
				this.updateVoiceInlineStatus({ text: t('chat.listeningTime', { time: `${mins}:${secs}` }), isRecording: true });
				const timerEl = this.recordingBannerEl?.querySelector('.sbm-voice-timer');
				if (timerEl) {
					timerEl.textContent = `${mins}:${secs}`;
				}
			}, 1000);
		} catch (err: unknown) {
			this.stopRecordingTimer();
			voiceBtn.removeClass('is-recording');
			setIcon(voiceBtn, 'mic');
			voiceBtn.title = t('chat.dictate');
			this.updateVoiceInlineStatus(null);
			this.clearRecordingBanner();
			const msg = err instanceof Error ? err.message : String(err);
			new Notice(msg);
		}
	}

	private async stopVoiceRecording(voiceBtn: HTMLButtonElement): Promise<void> {
		this.stopRecordingTimer();
		voiceBtn.removeClass('is-recording');
		voiceBtn.addClass('is-transcribing');
		setIcon(voiceBtn, 'loader');
		voiceBtn.title = t('chat.transcribing');

		this.clearRecordingBanner();

		this.updateVoiceInlineStatus({ text: t('chat.initializing'), isTranscribing: true });

		try {
			const result = await this.audioRecorder.stopRecording();
			const sttResult = await this.speechToText.transcribeAudio(result.blob, (update) => {
				if (update.stage === 'loading') {
					this.updateVoiceInlineStatus({ text: t('chat.whisperModel'), isTranscribing: true });
				} else if (update.stage === 'progress') {
					this.updateVoiceInlineStatus({ text: t('chat.downloading', { percent: update.percent ?? 0 }), isTranscribing: true });
				} else if (update.stage === 'transcribing') {
					this.updateVoiceInlineStatus({ text: t('chat.transcribingShort'), isTranscribing: true });
				}
			});

			if (sttResult.text) {
				if (this.textareaEl) {
					const curVal = this.textareaEl.value.trim();
					this.textareaEl.value = curVal ? `${curVal} ${sttResult.text}` : sttResult.text;
					this.adjustTextareaHeight();
					this.textareaEl.focus();

					if (this.plugin.settings.sttAutoSend) {
						await this.handleSendMessage();
					}
				}
			}
		} catch (err: unknown) {
			const msg = err instanceof Error ? err.message : String(err);
			this.updateVoiceInlineStatus({ text: t('chat.transcriptionError'), isTranscribing: false });
			window.setTimeout(() => this.updateVoiceInlineStatus(null), 3000);
			new Notice(t('chat.transcriptionErrorNotice', { message: msg }));
		} finally {
			voiceBtn.removeClass('is-transcribing');
			setIcon(voiceBtn, 'mic');
			voiceBtn.title = t('chat.dictate');
			this.updateVoiceInlineStatus(null);
			this.clearRecordingBanner();
		}
	}

	private clearRecordingBanner(): void {
		this.recordingBannerEl?.remove();
		this.recordingBannerEl = null;
	}

	private stopRecordingTimer(): void {
		if (this.recordingTimerInterval !== null) {
			window.clearInterval(this.recordingTimerInterval);
			this.recordingTimerInterval = null;
		}
	}

	private renderRecordingBanner(inputCard: HTMLElement, voiceBtn: HTMLButtonElement): void {
		if (this.recordingBannerEl) {
			this.recordingBannerEl.remove();
		}

		this.recordingBannerEl = inputCard.createDiv({ cls: 'sbm-voice-recording-banner' });
		const left = this.recordingBannerEl.createDiv({ cls: 'sbm-voice-banner-left' });
		left.createSpan({ cls: 'sbm-voice-dot-live' });
		left.createSpan({ cls: 'sbm-voice-banner-label', text: t('chat.listeningActive') });
		left.createSpan({ cls: 'sbm-voice-timer', text: '00:00' });

		const waveContainer = this.recordingBannerEl.createDiv({ cls: 'sbm-voice-wave-container' });
		for (let i = 0; i < 5; i++) {
			waveContainer.createSpan({ cls: 'sbm-voice-wave-bar' });
		}

		const stopBtn = this.recordingBannerEl.createEl('button', {
			cls: 'sbm-voice-stop-btn',
			text: t('chat.finish')
		});
		stopBtn.addEventListener('click', () => {
			void this.stopVoiceRecording(voiceBtn);
		});
	}
}
