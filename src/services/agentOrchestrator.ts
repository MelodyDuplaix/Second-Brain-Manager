import { toText } from '../utils/text';
import { App, normalizePath, TFile } from 'obsidian';
import { hasMoment, ymdMoment } from '../utils/moment';
import { ChatMessage, ToolTrace, LLMConfig } from '../models/llm';
import { LLMService } from './llmService';
import { VaultContextService } from './vaultContextService';
import { ToolRegistry, ToolCallRequest } from './toolRegistry';
import { ActionProposal } from '../models/actions';
import { ObsidianTask } from '../models/task';
import { TaskMutator } from '../mutators/taskMutator';
import { MatrixFeature } from '../adapters/matrixAdapter';
import { SecondBrainSettings } from '../main';
import { JsonUtils } from '../utils/jsonUtils';
import { allocateBudget, compactForModel, noteCharBudget, truncateText } from './llmLimits';
import { localYmd } from '../utils/date';

const sameTitle = (text: string): string => toText(text).replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, '$2').toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Retire les propositions en double : une création de tâche qui reprend une sous-tâche
 * d'une décomposition proposée dans la même réponse, ou deux créations identiques.
 * Tout accepter créerait sinon deux fois la même tâche.
 */
export function dropRedundantProposals(proposals: ActionProposal[]): ActionProposal[] {
	const subtaskTitles = new Set(proposals.flatMap(p => p.type === 'decompose_task' ? p.subtasks.map(st => sameTitle(st.title)) : []));
	const created = new Set<string>();
	return proposals.filter(p => {
		if (p.type !== 'create_task') return true;
		const title = sameTitle(p.taskTitle);
		if (subtaskTitles.has(title)) return false;
		const key = `${p.targetPath}::${title}`;
		if (created.has(key)) return false;
		created.add(key);
		return true;
	});
}

/** Part du budget de contexte réservée aux notes jointes ; le reste sert aux lectures d'outils. */
const ATTACHED_NOTES_SHARE = 0.6;

export interface AgentStepEvent {
	type: 'searching' | 'reading' | 'thinking' | 'streaming' | 'done';
	message?: string;
	toolName?: string;
}

export interface AgentResponse {
	text: string;
	actionProposals: ActionProposal[];
	executedTools: string[];
	/** Outils du mode qui ont été exécutés */
	ownTools?: string[];
	/** Dernier appel d'un outil du mode, à garder avec le message */
	trace?: ToolTrace;
	relevantTasks?: ObsidianTask[];
}

export interface AgentToolResult {
	/** Résultat rendu à l'IA */
	output: string;
	/** Texte ajouté à la réponse : la conversation n'attend alors pas un second appel à l'IA */
	answer?: string;
	/** Texte à afficher quand même si l'IA s'arrête sans corriger son appel */
	note?: string;
}

/** Capacité ajoutée au chat (planning de la journée) : consignes, et outils exécutés tout de suite. */
export interface AgentMode {
	/** Règles, les mêmes d'un message à l'autre */
	instructions: string;
	/** État du moment, envoyé avec la demande */
	context?: string;
	tools: Record<string, { label: string; run: (args: Record<string, unknown>) => Promise<AgentToolResult> }>;
	/** Relit une réponse sans appel d'outil : message à renvoyer à l'IA si elle annonce un changement pas fait */
	check?: (text: string, silent?: boolean) => string | undefined;
	inferTool?: (args: Record<string, unknown>) => string | undefined;
	/** Retire d'une phrase de l'IA les résultats qu'elle a imités : les vrais sont affichés dessous */
	tidy?: (text: string) => string;
	/** Affiché quand elle annonce encore un changement pas fait après la relance */
	undone?: string;
	/** Jour où les identifiants donnés sont valables */
	day?: string;
}

/** Historique envoyé au modèle : les appels d'outil y figurent comme il les a faits, avec leur résultat. */
export function withTraces(history: ChatMessage[], day: string | undefined): ChatMessage[] {
	let result = '';
	return history.map(m => {
		const before = result;
		result = '';
		if (m.role === 'assistant' && m.trace && day && m.trace.day === day) {
			result = m.trace.result;
			return { role: m.role, content: `${m.trace.text}\n\n\`\`\`json\n${m.trace.calls}\n\`\`\``.trim() };
		}
		return before && m.role === 'user' ? { ...m, content: `[Affiché par le programme après ton appel]\n${before}\n\n${USER_MARK}\n${m.content}` } : m;
	});
}

/** Derniers messages envoyés. Le début n'avance que tous les quatre messages : ce que le modèle a déjà lu resservira. */
export function recentHistory(history: ChatMessage[]): ChatMessage[] {
	return history.slice(Math.max(0, Math.ceil((history.length - 10) / 4) * 4));
}

const USER_MARK = '[Message de l\'utilisateur]';

/** Place le contexte du moment devant le dernier message de l'utilisateur. */
export function withContext(messages: ChatMessage[], context: string): ChatMessage[] {
	const last = messages.length - 1;
	if (!context || messages[last]?.role !== 'user') return messages;
	const { content } = messages[last];
	const marked = content.startsWith('[Affiché par le programme') ? content : `${USER_MARK}\n${content}`;
	return [...messages.slice(0, last), { ...messages[last], content: `[Contexte fourni par le programme]\n${context.trim()}\n\n${marked}` }];
}

export class AgentOrchestrator {
	private app: App;
	private settings: SecondBrainSettings;
	private vaultContext: VaultContextService;
	private toolRegistry: ToolRegistry;

	constructor(app: App, settings: SecondBrainSettings) {
		this.app = app;
		this.settings = settings;
		this.vaultContext = new VaultContextService(app, settings);
		this.toolRegistry = new ToolRegistry(this.vaultContext, this.settings);
	}

	public getVaultContext(): VaultContextService {
		return this.vaultContext;
	}

	public setTemporaryIncludedFolders(folders: string[]): void {
		this.vaultContext.setTemporaryIncludedFolders(folders);
	}

	public addTemporaryIncludedFolder(folder: string): void {
		this.vaultContext.addTemporaryIncludedFolder(folder);
	}

	public removeTemporaryIncludedFolder(folder: string): void {
		this.vaultContext.removeTemporaryIncludedFolder(folder);
	}

	public getTemporaryIncludedFolders(): string[] {
		return this.vaultContext.getTemporaryIncludedFolders();
	}

	public clearTemporaryIncludedFolders(): void {
		this.vaultContext.clearTemporaryIncludedFolders();
	}

	public getToolRegistry(): ToolRegistry {
		return this.toolRegistry;
	}

	/**
	 * Consignes de l'assistant. Rien ici ne doit dépendre de la date, de l'énergie, de la note ouverte ni du
	 * contenu du coffre (voir buildContext) : un seul mot changé oblige un modèle local à tout relire.
	 */
	public buildSystemPrompt(): string {
		const calendar = Boolean(this.settings.googleRefreshToken);
		const calendarId = this.settings.defaultCalendarId || 'primary';
		const custom = this.settings.customPromptInstructions?.trim();

		return `Tu es l'assistant personnel intelligent "Second Brain Manager" intégré au coffre Obsidian de l'utilisateur.
Son dernier message commence par un contexte fourni par le programme (date, énergie, note ouverte, dossiers du coffre, notes jointes) : ce sont des données à jour, pas une demande. Sa demande vient après « ${USER_MARK} ».

RÉGLAGES
- Dossier du journal : "${this.vaultContext.getDailyNotesConfig().folder}". Boîte de réception : "${this.settings.inboxFolder}".
- Format des tâches : ${this.settings.taskFormat}.
${MatrixFeature.isEnabled()
		? `- Matrice d'Eisenhower : ${this.settings.matrixProvider}.`
		: '- Quadrants d\'Eisenhower DÉSACTIVÉS : ne parle jamais de quadrant, de Q1–Q4 ni de matrice, et n\'ajoute aucun tag #tm/qN. Priorise avec les échéances, la priorité et l\'énergie.'}

1. CHERCHER
- Si la réponse dépend du coffre (tâches, note, personne, projet), appelle d'abord les outils de lecture utiles, sans texte avant le bloc JSON.
- Ne cite que des notes, dossiers et tâches vus dans le contexte ou les résultats. N'invente ni chemin ni dossier.

2. INFORMER OU MODIFIER
- Une question, un résumé ou un planning se répond en Markdown clair et structuré, SANS action propose_*.
- N'émets des actions propose_* que si l'utilisateur demande de créer, modifier, reporter, ranger ou décomposer, ou s'il raconte une réunion avec des actions et des personnes à enregistrer. Émets alors TOUTES les actions nécessaires dans la même liste JSON.
- N'affirme JAMAIS qu'une note ou une tâche est créée ou modifiée sans l'appel d'outil correspondant dans la même réponse.
- Transformer une note existante (convertir un tableau, reformater, réécrire, corriger, traduire, trier) : \`propose_edit_note\`, avec dans "replacement" le texte complet, sans rien omettre. Jamais \`propose_append_to_note\`, qui dupliquerait le contenu. Si la note jointe est incomplète, lis d'abord la suite avec \`read_note\`. Dans ta réponse, résume le changement en une ou deux phrases : l'aperçu montre déjà le contenu.

3. OÙ PLACER UNE TÂCHE
- Dans la note qu'elle concerne (projet, personne, sujet, ou note créée dans la même réponse) : c'est la priorité.
- Dans la note quotidienne seulement pour une petite tâche générale sans note dédiée ("Acheter des piles"), ou si l'utilisateur parle de son journal, de sa note du jour ou de l'ajouter à aujourd'hui.
- « ici », « dans cette note » : la note ouverte indiquée dans le contexte. Une note nommée : le chemin complet donné par les recherches, ou son nom exact.
- Nouvelle note ET tâche : la tâche n'existe qu'à UN endroit. Soit \`propose_create_task\` (laisse alors la section vide dans "content"), soit la ligne dans "content", jamais les deux.
- Pour créer une tâche, n'utilise ni \`propose_move_note\` ni \`propose_update_task\`.

4. ÉCRIRE UNE TÂCHE
- "taskTitle" et "subtasks" : l'intitulé seul, sans "- [ ]" ni puce. Dans une réponse en Markdown, une tâche commence par un seul "- [ ] ".
${TaskMutator.getTaskSyntaxPromptDescription(this.settings)}

5. LIENS
- Partout (intitulés, sous-tâches, contenu, réponses), une personne, un projet ou une note s'écrit en wikilink direct : "Appeler [[Claire Dupont]] pour valider le devis". Applique-le à CHAQUE action. Jamais de backticks autour d'un lien.
- Exception : ne lie pas et ne nomme pas la note où la tâche est écrite. Dans [[Refonte du site]], écris "Rédiger l'accroche", pas "Rédiger l'accroche pour [[Refonte du site]]".

6. CRÉER UNE NOTE
- Choisis le dossier du coffre qui contient déjà ce genre de notes, et le nom exact demandé. Ne cible jamais une autre note au nom proche.
- À partir d'une autre note : lis-la d'abord avec \`read_note\`, puis propose la nouvelle.
- Selon un modèle : \`read_template\` pour sa structure, puis \`propose_create_note\` avec "templateName".

7. OUVRIR ET EXÉCUTER
- Ouvrir ou afficher une note : \`open_note\` directement.
- Commande Obsidian : \`execute_command\` si tu connais son identifiant ("graph:open", "app:open-daily-note"), sinon \`search_commands\` d'abord.

8. AGENDA
${calendar ? `- Pour toute question sur l'agenda, les rendez-vous ou la journée, appelle \`search_calendar_events\` SANS "calendarId" : tous les agendas sont interrogés.
- Un événement de plusieurs jours commencé avant aujourd'hui et pas encore terminé est EN COURS aujourd'hui, jamais passé.
- L'agenda principal ("${calendarId}") et les secondaires sont ceux de l'utilisateur : ses rendez-vous bloquent son temps, place les tâches dans les créneaux libres. Les agendas partagés sont ceux d'autres personnes : mentionne-les sobrement si c'est utile, sans les compter comme ses contraintes ni signaler de conflit.
- Nouvel événement : calendrier "${calendarId}".
- Inscrire ses rendez-vous comme tâches dans la note du jour : \`import_calendar_events_as_tasks\`.` : '- Google Calendar n\'est pas connecté : si l\'utilisateur parle de son agenda Google, dis-lui qu\'il se connecte dans les réglages du plugin.'}

9. STYLE : sobre, clair, direct et professionnel. Aucun émoji, sauf ceux du format de tâche.

APPELER UN OUTIL : un bloc JSON, où chaque appel porte TOUJOURS "tool" et "arguments". Le JSON doit être valide : guillemets internes échappés (\\") et retours à la ligne en \\n.
\`\`\`json
[
  { "tool": "nom_outil", "arguments": { ... } }
]
\`\`\`

OUTILS (* = obligatoire). Les propose_* sont soumis à l'accord de l'utilisateur, les autres s'exécutent tout de suite.
${ToolRegistry.getSystemPromptToolDocumentation(calendar)}${custom ? `

INSTRUCTIONS ET CONSIGNES PERSONNALISÉES DE L'UTILISATEUR (À RESPECTER SCRUPULEUSEMENT) :
${custom}` : ''}`;
	}

	/** Ce qui change d'un message à l'autre : date, énergie, note ouverte, coffre, notes jointes. */
	public buildContext(
		attachedContextNotes?: Array<{ path: string; title: string; content: string }>,
		activeFile?: TFile | null
	): string {
		const energy = this.settings.energyLevel;
		const filterService = this.vaultContext.getFilterService();
		const parts: string[] = [];

		const effectiveActive = activeFile || this.app.workspace?.getActiveFile?.();
		const openNote = !(effectiveActive instanceof TFile) ? ''
			: filterService.isFileExcluded(effectiveActive) ? '\n- Note ouverte dans l\'éditeur : [masquée par les filtres de confidentialité]'
				: `\n- Note ouverte dans l'éditeur : "${normalizePath(effectiveActive.path)}"`;
		parts.push(`- Date du jour : ${localYmd()}
- Note quotidienne du jour : "${this.dailyNotePath()}"
- Niveau d'énergie : ${energy}/10 (${energy <= 3 ? 'Mode Économie' : 'Mode Plein Potentiel'})${openNote}`);

		const vault = this.vaultContext.describeVault();
		if (vault) parts.push(vault);

		const tempFolders = this.vaultContext.getTemporaryIncludedFolders();
		if (tempFolders.length > 0) {
			parts.push(`Dossiers normalement exclus que l'utilisateur a débloqués pour cette conversation, à lire et chercher librement : ${tempFolders.map(f => `"${f}"`).join(', ')}`);
		}

		const attached = (attachedContextNotes || []).filter(note =>
			!filterService.isFolderExcluded(note.path) &&
			!filterService.isFileNameExcluded(note.path) &&
			!filterService.isFileNameExcluded(note.title)
		);
		if (attached.length > 0) {
			// Les notes jointes se partagent le budget de contexte : les courtes restent entières
			const contents = attached.map(n => compactForModel(n.content));
			const budgets = allocateBudget(contents.map(c => c.length), noteCharBudget(this.settings, ATTACHED_NOTES_SHARE));
			parts.push(`DOCUMENTS JOINTS PAR L'UTILISATEUR :\n${attached.map((note, i) => {
				const content = truncateText(contents[i], budgets[i], cut => `... [Suite de la note non incluse faute de place : lis-la avec read_note (chemin "${note.path}", offset ${cut})]`);
				return `--- Début de la note "${note.title}" (${note.path}) ---\n${content}\n--- Fin de la note ---`;
			}).join('\n\n')}`);
		}

		return parts.join('\n\n');
	}

	/** Chemin de la note quotidienne d'aujourd'hui, selon le format de date du coffre. */
	private dailyNotePath(): string {
		const today = localYmd();
		const { folder, format } = this.vaultContext.getDailyNotesConfig();
		let name = today;
		try {
			if (hasMoment()) {
				const m = ymdMoment(today);
				if (m.isValid() && format) name = m.format(format);
			} else if (folder.toLowerCase().includes('quotidienne') || format?.startsWith('DD')) {
				name = today.split('-').reverse().join('-');
			}
		} catch {
			name = today;
		}
		return `${folder}/${name}.md`;
	}

	/**
	 * Boucle agentique autonome (ReAct) : exécute automatiquement les outils de lecture en arrière-plan
	 * sans jamais afficher de JSON brut à l'utilisateur.
	 */
	public async executeAgentLoop(
		conversationHistory: ChatMessage[],
		config: LLMConfig,
		attachedContextNotes: Array<{ path: string; title: string; content: string }>,
		onStatusUpdate: (status: AgentStepEvent) => void,
		onChunk: (chunk: string, fullVisibleText: string) => void,
		activeFile?: TFile | null,
		mode?: AgentMode
	): Promise<AgentResponse> {
		// Un modèle local ne relit que ce qui a changé depuis sa dernière réponse, à partir du premier mot différent :
		// les consignes, toujours identiques, viennent en tête, et ce qui varie accompagne la demande
		const messages = withContext([
			{ role: 'system', content: this.buildSystemPrompt() + (mode?.instructions ?? '') },
			...withTraces(recentHistory(conversationHistory), mode?.day)
		], this.buildContext(attachedContextNotes, activeFile) + (mode?.context ?? ''));

		const collectedProposals: ActionProposal[] = [];
		const rejectedProposals: string[] = [];
		// Fin anormale d'un tour (réponse coupée par la limite de longueur, ou bloquée) : signalée sous la réponse
		let stopReason: 'length' | 'blocked' | undefined;
		const turnConfig: LLMConfig = {
			...config,
			onStop: reason => {
				stopReason = reason;
				config.onStop?.(reason);
			}
		};
		const collectedTasks: ObsidianTask[] = [];
		const executedTools: string[] = [];
		// Une note longue peut demander plusieurs pages de read_note avant la réponse
		let maxTurns = 4;
		const ownTools: string[] = [];
		let checked = false;
		let unsaid = '';
		let changed = false;
		let trace: ToolTrace | undefined;
		let currentTurn = 0;
		let finalAnswerText = '';

		while (currentTurn < maxTurns) {
			currentTurn++;
			let currentTurnOutput = '';

			onStatusUpdate({ type: 'thinking', message: currentTurn === 1 ? 'Analyse de votre demande...' : 'Synthèse des informations...' });

			stopReason = undefined;
			await LLMService.generateStreamingResponse(
				messages,
				turnConfig,
				(chunk, full) => {
					currentTurnOutput = full;
					// Filtrage en direct : on ne stream que le texte naturel, JAMAIS les blocs JSON de tool calls
					const visibleStreamingText = JsonUtils.cleanStreamingText(full);
					if (visibleStreamingText) {
						onChunk(chunk, visibleStreamingText);
					}
				}
			);

			// Extraction robuste des appels d'outils
			const { toolCalls, cleanText } = this.extractToolCallsFromOutput(currentTurnOutput, mode);

			// Séparation lecture vs écriture
			const readCalls = toolCalls.filter(c => !c.name.startsWith('propose_'));
			const writeCalls = toolCalls.filter(c => c.name.startsWith('propose_'));

			// Traitement des propositions d'écriture ; une proposition refusée (note introuvable, section absente…) est signalée
			for (const call of writeCalls) {
				const res = await this.toolRegistry.executeTool(call);
				if (res.actionProposals?.length) {
					collectedProposals.push(...res.actionProposals);
				} else if (res.output) {
					rejectedProposals.push(res.output.replace(/^Erreur\s*:\s*/i, ''));
				}
			}

			// Changement annoncé mais pas fait : l'IA doit appeler l'outil, ou ne pas l'annoncer (une seule relance)
			const claim = !toolCalls.length && !changed && !checked ? mode?.check?.(cleanText, executedTools.length === 0) : undefined;
			if (claim) {
				checked = true;
				maxTurns++;
				messages.push({ role: 'assistant', content: currentTurnOutput }, { role: 'user', content: claim });
				continue;
			}

			// Un changement demandé au dernier tour est fait quand même, avec un tour de plus pour en parler
			const pending = readCalls.some(c => mode && Object.prototype.hasOwnProperty.call(mode.tools, c.name));
			if (pending && currentTurn >= maxTurns && currentTurn < 7) maxTurns = currentTurn + 1;

			// Si aucun outil de lecture n'est demandé, ou si les tours sont épuisés, c'est la réponse finale
			if (readCalls.length === 0 || currentTurn >= maxTurns) {
				finalAnswerText = cleanText || JsonUtils.extractToolCallsFromText(currentTurnOutput).cleanText;
				if (checked && mode?.undone && !changed && !toolCalls.length && mode.check?.(cleanText, executedTools.length === 0)) finalAnswerText += `\n\n${mode.undone}`;
				break;
			}

			// Exécution transparente des outils de lecture
			messages.push({ role: 'assistant', content: currentTurnOutput });

			const readResults: string[] = [];
			const answers: string[] = [];
			const notes: string[] = [];
			for (const call of readCalls) {
				const own = mode && Object.prototype.hasOwnProperty.call(mode.tools, call.name) ? mode.tools[call.name] : undefined;
				const label = own ? own.label : this.formatToolCallHumanReadable(call);
				if (!own) executedTools.push(label);
				onStatusUpdate({
					type: 'searching',
					message: label,
					toolName: call.name
				});

				if (call.name === 'search_tasks') {
					try {
						const tasks = await this.vaultContext.searchTasks(call.arguments || {});
						tasks.forEach(t => {
							if (!collectedTasks.some(ct => ct.filePath === t.filePath && ct.lineNumber === t.lineNumber)) {
								collectedTasks.push(t);
							}
						});
					} catch {
						// Ignorer
					}
				}

				let res: AgentToolResult;
				if (own) {
					res = await own.run(call.arguments || {}).catch((err: unknown) => ({ output: `Erreur : ${err instanceof Error ? err.message : String(err)}` }));
					ownTools.push(call.name);
					const told = res.answer ?? res.note;
					if (told) {
						notes.push(told);
						changed = true;
					}
					if (res.answer !== undefined) answers.push(res.answer);
					// Un changement ne compte pas dans les recherches permises
					else maxTurns = Math.min(6, maxTurns + 1);
				} else res = await this.toolRegistry.executeTool(call);
				readResults.push(`Résultat de ${call.name}(${JSON.stringify(call.arguments)}) :\n${res.output}`);
			}

			if (answers.length === readCalls.length) {
				const said = mode?.tidy ? mode.tidy(cleanText) : cleanText;
				finalAnswerText = [said, ...answers].filter(Boolean).join('\n\n');
				unsaid = '';
				if (mode?.day) trace = { day: mode.day, text: said, calls: JSON.stringify(readCalls.map(c => ({ tool: c.name, arguments: c.arguments }))), result: answers.join('\n\n') };
				break;
			}
			if (notes.length) unsaid = notes.join('\n\n');

			const lastTurn = currentTurn + 1 >= maxTurns;
			const nextStep = lastTurn
				? 'Tu ne peux plus appeler d\'outil de lecture : donne maintenant ta réponse finale complète'
				: 'Si une note lue est incomplète ("truncated": true) et que la suite compte pour la question, rappelle read_note avec son "nextOffset". Sinon, donne maintenant ta réponse finale complète';
			const toolFeedbackMessage = `Résultats des recherches dans le coffre :\n\n${readResults.join('\n\n')}\n\n${nextStep}, sobre et structurée en Markdown à l'utilisateur, et ajoute si pertinent les propositions d'actions d'écriture (propose_create_note, propose_create_task...).`;

			messages.push({ role: 'user', content: toolFeedbackMessage });
		}

		onStatusUpdate({ type: 'done' });
		if (unsaid) finalAnswerText = [finalAnswerText, unsaid].filter(Boolean).join('\n\n');

		if (stopReason) {
			const note = stopReason === 'length'
				? '> [!warning] Réponse incomplète\n> Le modèle a atteint sa longueur maximale de réponse. Augmentez « Longueur maximale des réponses » dans les réglages IA, ou demandez la suite.'
				: '> [!warning] Réponse interrompue\n> Le fournisseur a arrêté la réponse (filtre de contenu). Reformulez la demande ou essayez un autre modèle.';
			finalAnswerText = finalAnswerText ? `${finalAnswerText}\n\n${note}` : note;
		}

		if (rejectedProposals.length > 0) {
			const notes = rejectedProposals.map(r => `> [!warning] Action non proposée\n> ${r.replace(/\n/g, ' ')}`).join('\n\n');
			finalAnswerText = finalAnswerText ? `${finalAnswerText}\n\n${notes}` : notes;
		}

		return {
			text: finalAnswerText,
			actionProposals: dropRedundantProposals(collectedProposals),
			executedTools,
			ownTools,
			...(trace ? { trace } : {}),
			relevantTasks: collectedTasks
		};
	}

	private formatToolCallHumanReadable(call: ToolCallRequest): string {
		const args = call.arguments || {};
		switch (call.name) {
			case 'search_vault':
				return `Recherche dans le coffre : "${toText(args.query)}"`;
			case 'search_tasks':
				return `Consultation des tâches : "${toText(args.query) || toText(args.status) || 'toutes'}"`;
			case 'read_note':
				return `Lecture de la note : "${toText(args.filePath)}"`;
			case 'get_note_connections':
				return `Analyse des connexions de : "${toText(args.filePath)}"`;
			case 'get_daily_note':
				return `Consultation du journal du jour`;
			case 'get_vault_structure':
				return `Analyse de l'arborescence du coffre`;
			default:
				return `Exécution de l'outil : ${call.name}`;
		}
	}

	private extractToolCallsFromOutput(text: string, mode?: AgentMode): { toolCalls: ToolCallRequest[]; cleanText: string } {
		const res = JsonUtils.extractToolCallsFromText(text, args => mode?.inferTool?.(args) ?? ToolRegistry.inferToolName(args));
		const toolCalls: ToolCallRequest[] = res.toolCalls.map(tc => ({
			name: tc.name,
			arguments: tc.arguments
		}));
		return {
			toolCalls,
			cleanText: res.cleanText
		};
	}
}
