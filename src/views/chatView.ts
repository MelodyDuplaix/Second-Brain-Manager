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
import { INCLUDE_COMMANDS, SlashItem, SlashSuggest, matchSlashCommand } from './chatSlashCommands';
import { conversationFileName, conversationTitle, parseConversation, replaceConversationBody, savableMessages, serializeConversation } from '../services/chatTranscript';
import { ConversationPickerModal } from '../modals/conversationPickerModal';
import { TaskMatchMode, isTaskMatch } from './chatTaskMatch';
import { llmLimits } from '../services/llmLimits';
import type { ObsidianTask } from '../models/task';

import { asyncHandler } from '../utils/asyncHandler';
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
	private slashSuggest: SlashSuggest | null = null;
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
				content: 'Bonjour ! Je suis votre assistant Second Brain. Vous pouvez me poser des questions sur votre coffre, me raconter une réunion pour créer automatiquement des fiches et des tâches, ou me demander un briefing.',
				timestamp: new Date().toISOString()
			}
		];
	}

	getViewType(): string {
		return VIEW_TYPE_CHAT;
	}

	getDisplayText(): string {
		return 'Assistant IA';
	}

	getIcon(): string {
		return 'bot';
	}

	async onOpen(): Promise<void> {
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
		titleLeft.createEl('h2', { text: 'Assistant IA' });

		const headerActions = titleRow.createDiv({ cls: 'sbm-chat-header-actions' });
		const saveBtn = headerActions.createEl('button', { cls: 'sbm-chat-clear-btn', attr: { 'aria-label': 'Sauvegarder la conversation dans une note' } });
		setIcon(saveBtn, 'save');
		saveBtn.title = 'Sauvegarder la conversation dans une note';
		saveBtn.addEventListener('click', () => void this.saveConversation());
		const historyBtn = headerActions.createEl('button', { cls: 'sbm-chat-clear-btn', attr: { 'aria-label': 'Charger une conversation sauvegardée' } });
		setIcon(historyBtn, 'history');
		historyBtn.title = 'Charger une conversation sauvegardée';
		historyBtn.addEventListener('click', () => {
			new ConversationPickerModal(this.app, this.plugin.settings.chatFolder, file => void this.loadConversation(file)).open();
		});

		const clearBtn = headerActions.createEl('button', { cls: 'sbm-chat-clear-btn', attr: { 'aria-label': 'Effacer la conversation' } });
		setIcon(clearBtn, 'trash-2');
		clearBtn.title = 'Effacer la conversation';
		clearBtn.addEventListener('click', () => {
			this.cancelCurrentGeneration();
			this.savedFile = null;
			this.messages = [
				{
					role: 'assistant',
					content: 'Conversation réinitialisée. En quoi puis-je vous être utile ?',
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
		this.jumpToBottomEl.title = 'Revenir en bas';
		this.jumpToBottomEl.setAttribute('aria-label', 'Revenir en bas');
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
			placeholder: 'Votre assistant IA pour Obsidian • @ pour ajouter du contexte • / pour les commandes'
		});

		this.textareaEl.addEventListener('input', () => {
			this.adjustTextareaHeight();
			this.slashSuggest?.update();
		});
		const textarea = this.textareaEl;
		this.slashSuggest = new SlashSuggest(inputCard, textarea, () => this.slashItems(), item => {
			textarea.value = `/${item.name} `;
			textarea.focus();
			textarea.setSelectionRange(textarea.value.length, textarea.value.length);
			this.adjustTextareaHeight();
		});
		textarea.addEventListener('blur', () => window.setTimeout(() => this.slashSuggest?.close(), 150));

		// 3. Barre d'outils inférieure intégrée DANS le cadre
		const inputBottomBar = inputCard.createDiv({ cls: 'sbm-input-bottom-bar' });

		const inputLeftActions = inputBottomBar.createDiv({ cls: 'sbm-input-left-actions' });

		const currentModelBtn = inputLeftActions.createEl('button', {
			cls: 'sbm-input-model-btn',
			text: `⚡ ${this.plugin.settings.llmModel || this.plugin.settings.llmProvider} ▾`
		});
		currentModelBtn.title = 'Cliquer pour changer de modèle ou de fournisseur IA';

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
		voiceBtn.title = 'Parler à l\'assistant (Dictée vocale)';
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
		this.sendBtnEl.title = 'Envoyer (Entrée)';

		this.sendBtnEl.addEventListener('click', asyncHandler(() => this.handleSendMessage()));

		this.textareaEl.addEventListener('keydown', (e: KeyboardEvent) => {
			if (this.slashSuggest?.handleKey(e)) return;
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
			} else if (e.key === '@') {
				window.setTimeout(() => {
					new ContextPickerModal(this.app, (item) => {
						this.addContextItem(item);
						if (this.textareaEl) {
							this.textareaEl.value = this.textareaEl.value.replace(/@\s*$/, '');
							this.adjustTextareaHeight();
							this.textareaEl.focus();
						}
					}, this.plugin.settings).open();
				}, 10);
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

		// Bouton "+ @ Add context"
		const addContextBtn = leftPills.createEl('button', {
			cls: 'sbm-card-add-context-btn',
			text: '@ Add context'
		});
		addContextBtn.title = 'Joindre une note, un contact, un projet ou un dossier';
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
					text: `+ Note active (${activeFile.basename})`
				});
				activeNoteBtn.title = `Cliquer pour inclure [[${activeFile.basename}]] dans le contexte`;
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
				text: '📂 + Dossier exclu'
			});
			includeExcludedBtn.title = 'Inclure temporairement un dossier exclu dans la recherche de ce chat (/include)';
			includeExcludedBtn.addEventListener('click', () => {
				this.openIncludeExcludedFolderModal();
			});
		}

		// Rendu des pilules des dossiers temporairement inclus
		this.temporaryIncludedFolders.forEach((folder) => {
			const pill = leftPills.createSpan({ cls: 'sbm-context-pill sbm-context-pill-temp-included' });
			const folderName = folder.split('/').pop() || folder;
			pill.title = `Dossier exclu temporairement inclus dans la recherche : "${folder}" (Cliquer sur ✕ pour révoquer l'accès)`;
			pill.createSpan({ text: `📂 [Inclus] ${folderName}`, cls: 'sbm-pill-text' });

			const removeBtn = pill.createSpan({ cls: 'sbm-pill-remove' });
			setIcon(removeBtn, 'x');
			removeBtn.title = 'Exclure à nouveau ce dossier';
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
			removeBtn.title = 'Retirer ce contexte';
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
			new Notice(`Dossier "${norm}" temporairement inclus dans la recherche du chat`);
		}
	}

	public removeTemporaryIncludedFolder(folder: string): void {
		const norm = normalizePath(folder);
		if (this.temporaryIncludedFolders.has(norm)) {
			this.temporaryIncludedFolders.delete(norm);
			this.orchestrator.setTemporaryIncludedFolders(Array.from(this.temporaryIncludedFolders));
			this.attachedContexts = this.attachedContexts.filter(c => normalizePath(c.path).toLowerCase() !== norm.toLowerCase());
			this.renderContextInsideCard();
			new Notice(`Dossier "${norm}" retiré des inclusions temporaires`);
		}
	}

	private addContextItem(item: ContextItem): void {
		if (item.type === 'folder') {
			this.addTemporaryIncludedFolder(item.path);
		}
		if (!this.attachedContexts.some(c => c.path === item.path)) {
			this.attachedContexts.push(item);
			this.renderContextInsideCard();
			new Notice(`Contexte joint : ${item.title}`);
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

	private renderSuggestedPrompts(container: HTMLElement): void {
		const suggestionsBox = container.createDiv({ cls: 'sbm-suggested-prompts-box' });
		suggestionsBox.createDiv({ cls: 'sbm-suggested-title', text: 'Suggested Prompts' });

		const prompts = [
			{
				title: 'Active Note Insights',
				desc: 'Analyse en détail la note ouverte et propose des actions concrètes',
				prompt: 'Analyse la note actuellement ouverte dans mon coffre, extrais les points clés, décisions et tâches à prévoir.'
			},
			{
				title: 'Contacts & Meeting Review',
				desc: 'Retrouve les interactions passées et propose des synthèses',
				prompt: 'Fais-moi un récapitulatif de mes contacts récents et des réunions enregistrées dans mon coffre.'
			},
			{
				title: 'Daily Focus & Priorities',
				desc: 'Organise ma journée selon mon niveau d\'énergie actuel',
				prompt: 'Quel est mon programme prioritaire pour aujourd\'hui selon mon énergie et mes échéances ?'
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

	private cleanWikilinkSyntax(rawText: string): string {
		// Supprime les accents graves/backticks autour des wikilinks (ex: `[[Claire]]` -> [[Claire]])
		return rawText.replace(/`(\[\[[^`\]]+\]\])`/g, '$1');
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
				text: 'Enregistrer et soumettre'
			});

			const cancelBtn = editActions.createEl('button', {
				cls: 'sbm-inline-cancel-btn',
				text: 'Annuler'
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
							const cleanName = createProp.fileName?.replace(/\.md$/, '') || targetPath.split('/').pop()?.replace(/\.md$/, '') || 'Note';
							const btn = directButtonsContainer.createEl('button', {
								cls: 'sbm-direct-open-note-btn',
								text: `📄 Ouvrir la note : ${cleanName}`
							});
							btn.title = `Ouvrir ${targetPath} directement dans l'éditeur`;
							btn.addEventListener('click', asyncHandler(async () => {
								await ActionPreviewWidget.openNote(this.app, targetPath);
							}));
						});
					}
				}
			}
		}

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
		copyBtn.title = 'Copier le message';
		copyBtn.addEventListener('click', asyncHandler(async () => {
			await navigator.clipboard.writeText(msg.content);
			new Notice('Message copié dans le presse-papier !');
			setIcon(copyBtn, 'check');
			window.setTimeout(() => setIcon(copyBtn, 'copy'), 1500);
		}));

		// 2. Bouton Éditer (pour messages utilisateur -> édition in-place)
		if (msg.role === 'user') {
			const editBtn = actionsGroup.createEl('button', { cls: 'sbm-msg-action-icon-btn' });
			setIcon(editBtn, 'pencil');
			editBtn.title = 'Modifier ce message à cet emplacement';
			editBtn.addEventListener('click', () => {
				this.editingMessageIndex = msgIndex;
				this.renderFullMessages();
			});
		}

		// 3. Bouton Réessayer / Régénérer (pour TOUS les messages assistant)
		if (msg.role === 'assistant') {
			const retryBtn = actionsGroup.createEl('button', { cls: 'sbm-msg-action-icon-btn sbm-msg-retry-btn' });
			setIcon(retryBtn, 'rotate-cw');
			retryBtn.title = 'Réessayer / Régénérer la réponse';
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
		delBtn.title = 'Supprimer ce message';
		delBtn.addEventListener('click', () => {
			this.messages.splice(msgIndex, 1);
			if (this.messages.length === 0) {
				this.messages = [
					{
						role: 'assistant',
						content: 'Conversation réinitialisée. En quoi puis-je vous être utile ?',
						timestamp: new Date().toISOString()
					}
				];
			}
			this.renderFullMessages();
			new Notice('Message supprimé.');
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
					text.includes('#energie/');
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
			new Notice('Rien à sauvegarder : posez d’abord une question.');
			return;
		}
		if (this.isGenerating) {
			new Notice('Attendez la fin de la réponse pour sauvegarder.');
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
				const folder = normalizePath(this.plugin.settings.chatFolder?.trim() || 'Conversations IA');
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
				f.appendText(`${updated ? '💾 Conversation mise à jour' : '💾 Conversation sauvegardée'} : ${saved.basename} `);
				const open = f.createEl('button', { text: 'Ouvrir' });
				open.addEventListener('click', () => void this.app.workspace.getLeaf('tab').openFile(saved));
			});
			new Notice(frag, 6000);
		} catch (err) {
			new Notice(`⚠️ Sauvegarde impossible : ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	/** Recharge une conversation sauvegardée (les retouches faites dans la note sont reprises). */
	private async loadConversation(file: TFile): Promise<void> {
		const messages = parseConversation(await this.app.vault.read(file));
		if (!messages) {
			new Notice(`« ${file.basename} » ne contient pas de conversation du chat.`);
			return;
		}
		await this.setConversation(messages);
		this.savedFile = file;
		new Notice(`Conversation chargée : ${file.basename}`);
	}

	private enabledPrompts(): ConfiguredPrompt[] {
		return this.plugin.getPrompts().filter(p => p.enabled);
	}

	private slashItems(): SlashItem[] {
		const prompts: SlashItem[] = this.enabledPrompts().map(p => ({
			name: p.name,
			icon: p.icon || 'sparkles',
			detail: p.description?.trim() || 'Action IA',
			prompt: p
		}));
		return [...prompts, { name: 'inclure', icon: 'folder-open', detail: 'Inclure temporairement un dossier exclu' }];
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
				new Notice(`Ouvrez une note, ou tapez le texte à traiter après /${prompt.name}.`);
				return;
			}
			session = await PromptSession.create(this.plugin, prompt, view.editor, view);
		}
		if (!session) return;
		session.destinationOptions = { inChat: true };

		const target = session.targetInfo();
		const where = rest ? '' : ` _(${target.label.toLowerCase()}${session.noteName ? ` de ${session.noteName}` : ''})_`;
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
			msg = { role: 'assistant', content: `⚠️ ${session.title} : ${err instanceof Error ? err.message : String(err)}`, timestamp: new Date().toISOString() };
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
		const more = split.createEl('button', { cls: 'sbm-note-action-btn primary sbm-note-action-split-more', attr: { 'aria-label': 'Autres destinations' } });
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
			this.sendBtnEl.title = 'Arrêter la génération';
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
			text: 'Réflexion en cours...'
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
			for (const ctx of this.attachedContexts) {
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

			const agentResponse = await this.orchestrator.executeAgentLoop(
				this.messages.slice(0, -1),
				config,
				attachedNotesData,
				(status) => {
					if (status.type === 'searching' && status.message) {
						thinkingLabel.setText(`🔍 ${status.message}`);
					} else if (status.type === 'thinking') {
						thinkingLabel.setText('🧠 Synthèse des informations...');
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
				currentActiveFile
			);

			bubbleEl.removeClass('sbm-msg-streaming');
			thinkingBox.remove();

			if (agentResponse.executedTools && agentResponse.executedTools.length > 0) {
				const toolBadge = bubbleEl.createDiv({ cls: 'sbm-executed-tools-badge' });
				toolBadge.createSpan({ text: `🔍 ${agentResponse.executedTools.length} recherche(s) effectuée(s)` });
				toolBadge.title = agentResponse.executedTools.join('\n');
			}

			textContentEl.empty();
			if (!agentResponse.text.trim() && agentResponse.actionProposals.length === 0) {
				// Réponse vide (filtrée, interrompue ou refusée par le fournisseur) : le dire plutôt qu'afficher une bulle vide
				agentResponse.text = '_Le modèle n’a renvoyé aucune réponse exploitable. Réessayez, reformulez la demande ou choisissez un autre modèle._';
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
						const cleanName = createProp.fileName?.replace(/\.md$/, '') || targetPath.split('/').pop()?.replace(/\.md$/, '') || 'Note';
						const btn = directButtonsContainer.createEl('button', {
							cls: 'sbm-direct-open-note-btn',
							text: `📄 Ouvrir la note : ${cleanName}`
						});
						btn.title = `Ouvrir ${targetPath} directement dans l'éditeur`;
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
			copyBtn.title = 'Copier la réponse';
			copyBtn.addEventListener('click', asyncHandler(async () => {
				await navigator.clipboard.writeText(agentResponse.text);
				new Notice('Réponse copiée dans le presse-papier !');
				setIcon(copyBtn, 'check');
				window.setTimeout(() => setIcon(copyBtn, 'copy'), 1500);
			}));

			const retryBtn = actionsGroup.createEl('button', { cls: 'sbm-msg-action-icon-btn sbm-msg-retry-btn' });
			setIcon(retryBtn, 'rotate-cw');
			retryBtn.title = 'Réessayer / Régénérer la réponse';
			retryBtn.addEventListener('click', asyncHandler(async () => {
				const idx = this.messages.indexOf(assistantMsg);
				if (idx !== -1) {
					this.messages.splice(idx);
				}
				this.renderFullMessages();
				await this.triggerAssistantGeneration();
			}));

			const delBtn = actionsGroup.createEl('button', { cls: 'sbm-msg-action-icon-btn' });
			setIcon(delBtn, 'trash');
			delBtn.title = 'Supprimer cette réponse';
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
				textContentEl.setText('Génération interrompue.');
				assistantMsg.content = 'Génération interrompue.';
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
					text: `Erreur (${this.plugin.settings.llmProvider.toUpperCase()})`
				});

				const closeBtn = errorHeader.createEl('button', { cls: 'sbm-error-dismiss-btn' });
				setIcon(closeBtn, 'x');
				closeBtn.title = 'Fermer cette alerte';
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
					text: '🔄 Réessayer'
				});
				retryBtn.title = 'Relancer la génération de la réponse';
				retryBtn.addEventListener('click', asyncHandler(async () => {
					msgEl.remove();
					await this.triggerAssistantGeneration();
				}));

				// Bouton Gérer les clés d'API
				const secretsBtn = actionsBar.createEl('button', {
					cls: 'sbm-error-action-btn',
					text: '🔑 Gérer les clés d\'API'
				});
				secretsBtn.title = 'Ouvrir le gestionnaire de clés API et secrets';
				secretsBtn.addEventListener('click', () => {
					const curProv = this.plugin.settings.llmProvider;
					const target = (curProv === 'gemini' || curProv === 'openai' || curProv === 'openrouter' || curProv === 'infomaniak')
						? curProv
						: undefined;
					new SecretsManagementModal(this.app, this.plugin, () => {}, target).open();
				});

				// Bouton Copier l'erreur
				const copyErrorBtn = actionsBar.createEl('button', {
					cls: 'sbm-error-action-btn',
					text: '📋 Copier l\'erreur'
				});
				copyErrorBtn.title = 'Copier le message d\'erreur dans le presse-papier';
				copyErrorBtn.addEventListener('click', asyncHandler(async () => {
					await navigator.clipboard.writeText(errorMsg);
					new Notice('Erreur copiée dans le presse-papier !');
					copyErrorBtn.setText('✓ Copié !');
					window.setTimeout(() => copyErrorBtn.setText('📋 Copier l\'erreur'), 2000);
				}));

				new Notice(`Erreur IA : ${errorMsg.slice(0, 80)}...`);
			}
		} finally {
			this.isGenerating = false;
			this.currentAbortController = null;
			if (this.sendBtnEl) {
				setIcon(this.sendBtnEl, 'arrow-up');
				this.sendBtnEl.title = 'Envoyer';
			}
			this.scrollToBottom();
			if (this.textareaEl) this.textareaEl.focus();
		}
	}

	private adjustTextareaHeight(): void {
		if (!this.textareaEl) return;
		this.textareaEl.addClass('sbm-autosize-measuring');
		const scrollH = this.textareaEl.scrollHeight;
		this.textareaEl.removeClass('sbm-autosize-measuring');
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
			voiceBtn.title = 'Arrêter l\'enregistrement et transcrire';

			this.recordingSeconds = 0;
			this.updateVoiceInlineStatus({ text: 'Écoute 00:00', isRecording: true });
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
				this.updateVoiceInlineStatus({ text: `Écoute ${mins}:${secs}`, isRecording: true });
				const timerEl = this.recordingBannerEl?.querySelector('.sbm-voice-timer');
				if (timerEl) {
					timerEl.textContent = `${mins}:${secs}`;
				}
			}, 1000);
		} catch (err: unknown) {
			this.stopRecordingTimer();
			voiceBtn.removeClass('is-recording');
			setIcon(voiceBtn, 'mic');
			voiceBtn.title = 'Parler à l\'assistant (Dictée vocale)';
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
		voiceBtn.title = 'Transcription en cours...';

		this.clearRecordingBanner();

		this.updateVoiceInlineStatus({ text: '⏳ Initialisation...', isTranscribing: true });

		try {
			const result = await this.audioRecorder.stopRecording();
			const sttResult = await this.speechToText.transcribeAudio(result.blob, (update) => {
				if (update.stage === 'loading') {
					this.updateVoiceInlineStatus({ text: '⏳ Modèle Whisper...', isTranscribing: true });
				} else if (update.stage === 'progress') {
					this.updateVoiceInlineStatus({ text: `⏳ Téléchargement ${update.percent ?? 0}%`, isTranscribing: true });
				} else if (update.stage === 'transcribing') {
					this.updateVoiceInlineStatus({ text: '🧠 Transcription...', isTranscribing: true });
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
			this.updateVoiceInlineStatus({ text: '⚠️ Erreur transcription', isTranscribing: false });
			window.setTimeout(() => this.updateVoiceInlineStatus(null), 3000);
			new Notice(`Erreur transcription : ${msg}`);
		} finally {
			voiceBtn.removeClass('is-transcribing');
			setIcon(voiceBtn, 'mic');
			voiceBtn.title = 'Parler à l\'assistant (Dictée vocale)';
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
		left.createSpan({ cls: 'sbm-voice-banner-label', text: 'Écoute active...' });
		left.createSpan({ cls: 'sbm-voice-timer', text: '00:00' });

		const waveContainer = this.recordingBannerEl.createDiv({ cls: 'sbm-voice-wave-container' });
		for (let i = 0; i < 5; i++) {
			waveContainer.createSpan({ cls: 'sbm-voice-wave-bar' });
		}

		const stopBtn = this.recordingBannerEl.createEl('button', {
			cls: 'sbm-voice-stop-btn',
			text: 'Terminer'
		});
		stopBtn.addEventListener('click', () => {
			void this.stopVoiceRecording(voiceBtn);
		});
	}
}
