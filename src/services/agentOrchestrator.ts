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
	instructions: string;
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
		return before && m.role === 'user' ? { ...m, content: `[Affiché par le programme après ton appel]\n${before}\n\n[Message de l'utilisateur]\n${m.content}` } : m;
	});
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
	 * Construit le prompt système enrichi avec la date, l'énergie, les projets, contacts et outils.
	 */
	public buildSystemPrompt(
		attachedContextNotes?: Array<{ path: string; title: string; content: string }>,
		activeFile?: TFile | null
	): string {
		const today = localYmd();
		const energy = this.settings.energyLevel;
		const structure = this.vaultContext.getVaultStructure();
		const toolDocs = ToolRegistry.getSystemPromptToolDocumentation();

		const filterService = this.vaultContext.getFilterService();

		let activeNoteInfo = '';
		const effectiveActive = activeFile || this.app.workspace?.getActiveFile?.();
		if (effectiveActive instanceof TFile) {
			if (!filterService.isFileExcluded(effectiveActive)) {
				activeNoteInfo = `\n- NOTE ACTUELLEMENT OUVERTE DANS L'ÉDITEUR : "${normalizePath(effectiveActive.path)}" (Titre : "${effectiveActive.basename}")`;
			} else {
				activeNoteInfo = `\n- NOTE ACTUELLEMENT OUVERTE DANS L'ÉDITEUR : [Masquée par les filtres de confidentialité]`;
			}
		}

		let attachedContextText = '';
		const allowedAttached = (attachedContextNotes || []).filter(note =>
			!filterService.isFolderExcluded(note.path) &&
			!filterService.isFileNameExcluded(note.path) &&
			!filterService.isFileNameExcluded(note.title)
		);
		if (allowedAttached.length > 0) {
			attachedContextText = '\n\nDOCUMENTS JOINTS EN CONTEXTE PAR L\'UTILISATEUR :\n';
			// Les notes jointes se partagent le budget de contexte : les courtes restent entières
			const contents = allowedAttached.map(n => compactForModel(n.content));
			const budgets = allocateBudget(contents.map(c => c.length), noteCharBudget(this.settings, ATTACHED_NOTES_SHARE));
			allowedAttached.forEach((note, i) => {
				const noteContent = truncateText(contents[i], budgets[i], cut => `... [Suite de la note non incluse faute de place : lis-la avec read_note (chemin "${note.path}", offset ${cut})]`);
				attachedContextText += `--- Début de la note "${note.title}" (${note.path}) ---\n${noteContent}\n--- Fin de la note ---\n\n`;
			});
		}

		const taskSyntaxDocs = TaskMutator.getTaskSyntaxPromptDescription(this.settings);
		const dailyConfig = this.vaultContext.getDailyNotesConfig();
		const dailyNotesFolder = dailyConfig.folder;
		
		let chosenName = today;
		try {
			if (hasMoment()) {
				const m = ymdMoment(today);
				if (m.isValid() && dailyConfig.format) {
					chosenName = m.format(dailyConfig.format);
				}
			} else {
				const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(today);
				const frDate = isoMatch ? `${isoMatch[3]}-${isoMatch[2]}-${isoMatch[1]}` : today;
				chosenName = (dailyNotesFolder.toLowerCase().includes('quotidienne') || (dailyConfig.format && dailyConfig.format.startsWith('DD'))) ? frDate : today;
			}
		} catch {
			chosenName = today;
		}

		const dailyNoteTodayPath = `${dailyNotesFolder}/${chosenName}.md`;

		const tempFolders = this.vaultContext.getTemporaryIncludedFolders();
		let tempFoldersText = '';
		if (tempFolders.length > 0) {
			tempFoldersText = `\n\nDOSSIERS EXCLUS TEMPORAIREMENT INCLUS POUR CE CHAT :
L'utilisateur a explicitement débloqué l'accès aux dossiers suivants (normalement exclus de la recherche) pour cette conversation :
${tempFolders.map(f => `- "${f}"`).join('\n')}
Tu es pleinement autorisé et encouragé à utiliser tes outils de lecture (search_vault, search_tasks, read_note) pour chercher et analyser les documents et tâches situés dans ces dossiers.\n`;
		}

		let customInstructionsText = '';
		if (this.settings.customPromptInstructions && this.settings.customPromptInstructions.trim()) {
			customInstructionsText = `\n\nINSTRUCTIONS ET CONSIGNES PERSONNALISÉES DE L'UTILISATEUR (À RESPECTER SCRUPULEUSEMENT) :\n${this.settings.customPromptInstructions.trim()}\n`;
		}

		return `Tu es l'assistant personnel intelligent "Second Brain Manager" intégré au coffre Obsidian de l'utilisateur.

CONTEXTE EN TEMPS RÉEL DU COFFRE :
- Date du jour : ${today}
- Note quotidienne du jour (Journal) : "${dailyNoteTodayPath}"
- Dossier Journal (Daily notes) : "${dailyNotesFolder}"
- Dossier Boîte de réception (Inbox) : "${this.settings.inboxFolder}"${activeNoteInfo}
- Niveau d'énergie actuel : ${energy}/10 (${energy <= 3 ? 'Mode Économie' : 'Mode Plein Potentiel'})
- Format des tâches configuré : ${this.settings.taskFormat}
${MatrixFeature.isEnabled()
		? `- Format de priorité matrice : ${this.settings.matrixProvider}`
		: '- Quadrants d\'Eisenhower : DÉSACTIVÉS. Ne parle jamais de quadrant, de Q1–Q4 ni de matrice, et n\'ajoute aucun tag #tm/qN. Priorise avec les échéances, la priorité et l\'énergie.'}
- Projets existants : ${structure.projects.slice(0, 20).join(', ') || 'Aucun'}
- Contacts existants : ${structure.contacts.slice(0, 20).join(', ') || 'Aucun'}
- Domaines existants : ${structure.domains.slice(0, 20).join(', ') || 'Aucun'}
- Modèles & Templates disponibles : ${structure.templates?.slice(0, 20).join(', ') || 'Aucun'}${attachedContextText}${tempFoldersText}${customInstructionsText}

COMPORTEMENT & FLUX D'EXÉCUTION (ReAct Loop) :
1. RECHERCHE D'INFORMATIONS :
   - Si la question nécessite des données du coffre (planning du jour, tâches en retard, résumé d'une note, profil d'un contact, emplacement d'un projet), émets d'abord un bloc JSON d'outils de lecture (\`search_vault\`, \`search_tasks\`, \`read_note\`, \`get_note_connections\`, \`list_templates\`, \`read_template\`, \`search_calendar_events\`).
   - Pour toute question relative à l'agenda, au planning, aux rendez-vous ou à la journée :
     -> Appelle TOUJOURS \`search_calendar_events\` SANS spécifier de \`calendarId\` (pour interroger automatiquement TOUS les agendas configurés : principal, secondaires, partagés).
     -> ATTENTION CRITIQUE SUR LES ÉVÉNEMENTS MULTI-JOURS : Tout événement étalé sur plusieurs jours dont la période couvre la date demandée (ex: débuté il y a quelques jours et se terminant aujourd'hui ou plus tard) est un événement TOTALEMENT EN COURS ET ACTIF aujourd'hui ! Il ne faut JAMAIS le considérer comme passé sous prétexte que sa date de début est antérieure à aujourd'hui.

2. CONSULTATION VS MODIFICATION (RÈGLE IMPORTANTE) :
   - Pour les demandes d'information ou de planning (ex: "Quel est mon planning ?", "Qu'est-ce qui est en retard ?", "Résume mes priorités") :
      -> Réponds de façon claire, courtoise, structurée et professionnelle en Markdown.
      -> Présente les tâches en respectant scrupuleusement le format configuré :
${taskSyntaxDocs}
     -> NE PROPOSE PAS de modifications/créations d'actions (\`propose_create_task\`, \`propose_update_task\`) SAUF si l'utilisateur a explicitement demandé de modifier, replanifier ou créer.
   - Ne génère des propositions d'actions d'écriture (\`propose_create_note\`, \`propose_edit_note\`, \`propose_create_task\`, \`propose_update_task\`, \`propose_decompose_task\`, \`propose_link_notes\`) QUE si :
     a) L'utilisateur le demande expressément (ex: "Reporte ces tâches", "Crée la tâche X", "Rajoute à faire...", "Décompose la tâche Y").
     b) L'utilisateur relate une réunion / prise de note avec des actions et personnes concrètes à enregistrer.

   - TRANSFORMER UNE NOTE EXISTANTE (convertir un tableau en liste, reformater, réécrire, corriger, traduire, trier, résumer à la place du texte) :
     -> Appelle \`propose_edit_note\` : \`section\` pour remplacer tout le contenu sous un titre (le titre est conservé), \`find\` pour un passage précis, ou ni l'un ni l'autre pour tout le corps. Mets le texte complet transformé dans \`replacement\`, sans rien omettre ni résumer.
     -> N'utilise JAMAIS \`propose_append_to_note\` pour une transformation : il ajoute sans rien remplacer, et dupliquerait le contenu.
     -> Si la note jointe est signalée incomplète, lis d'abord la suite avec \`read_note\` (offset indiqué) avant de proposer la modification.
     -> Dans ton texte, résume en une ou deux phrases ce que fait la modification : le contenu complet est déjà dans l'aperçu, ne le répète pas.

3. RÈGLE CRITIQUE SUR LE PLACEMENT DES TÂCHES (NOTE DÉDIÉE VS NOTE QUOTIDIENNE) :
   - PRIORITÉ ABSOLUE À LA NOTE CONCERNÉE / THÉMATIQUE :
     -> Si une tâche concerne un projet spécifique (ex: [[Projet Alpha]]), une personne / contact (ex: [[Claire Dupont]]), un domaine précis, une note existante ou une NOUVELLE NOTE CRÉÉE lors de l'interaction (ex: fiche contact, nouveau projet, compte-rendu) :
        * Place TOUJOURS la tâche directement dans la note concernée (soit dans le corps de la note avec \`propose_create_note\` / \`propose_append_to_note\`, soit en spécifiant le chemin \`filePath\` de cette note dans \`propose_create_task\`).
        * Il est beaucoup plus logique, pérenne et ordonné de regrouper les actions dans leur note de contexte d'origine plutôt que de déverser toutes les tâches dans la note quotidienne.
   - UTILISATION DE LA NOTE QUOTIDIENNE / JOURNAL :
     -> Ne cible la note quotidienne ("${dailyNoteTodayPath}") comme \`filePath\` que pour :
        a) Des micro-tâches purement personnelles, domestiques ou généralistes sans note de projet/contact dédiée (ex: "Acheter des piles", "Prendre RDV contrôle technique").
        b) Lorsque l'utilisateur demande explicitement d'ajouter ou noter dans son journal, sa note du jour ou pour "aujourd'hui".

4. RÈGLE SUR LA RÉSOLUTION DES CHEMINS DE NOTES & CRÉATION DE TÂCHES (GARDE-FOU ANTI-DOUBLON STRICT) :
   - Si l'action cible la note actuellement ouverte ou que l'utilisateur dit "dans cette note", "ici", ou nomme la note ouverte :
     -> Utilise le chemin canonique de la note ouverte (ex: "${effectiveActive instanceof TFile ? normalizePath(effectiveActive.path) : ''}") comme \`filePath\`.
   - Si l'utilisateur nomme un projet ou une note existante du coffre :
     -> Utilise le chemin complet retourné par les recherches (ex: "Note rangés/MFRB/Tâche à faire MFRB.md" ou "01 - Projets/Second Brain.md") ou le nom exact de la note.
   - LORS DE LA CRÉATION CONJOINTE D'UNE NOUVELLE NOTE ET D'UNE TÂCHE (ex: créer la fiche [[Kwarto]] et y inscrire la relance) :
     -> **GARDE-FOU ANTI-DOUBLON CRITIQUE** :
        * Si tu appelles l'outil \`propose_create_task\` pour que la tâche soit interactive et approuvable par l'utilisateur, **NE RÉDIGE PAS la ligne de tâche \`- [ ] ...\` en dur dans le \`content\` de \`propose_create_note\`** ! Laisse la section vide (ex: \`## Prochaines étapes\\n\\n\`). L'exécution de \`propose_create_task\` insérera proprement la tâche à cet endroit précis.
        * Inversement, si tu intègres déjà la tâche dans le corps \`content\` de \`propose_create_note\`, **N'ÉMETS PAS d'appel \`propose_create_task\` en plus pour cette même tâche**.
        * **NE METS JAMAIS une même tâche en double à la fois dans le corps de \`propose_create_note\` ET dans un appel \`propose_create_task\` séparé**.
   - Pour créer des tâches, appelle TOUJOURS \`propose_create_task\` (ou intègre-les dans \`propose_create_note\` / \`propose_append_to_note\`), et n'utilise JAMAIS \`propose_move_note\` ni \`propose_update_task\` pour créer de nouvelles tâches !
   - Génère TOUTES les propositions d'actions nécessaires dans la liste JSON si l'utilisateur demande plusieurs actions.

5. RÈGLE ESSENTIELLE SUR LES LIENS & WIKILINKS (ACTIONS MULTIPLES, TÂCHES, PERSONNES, NOTES) :
   - Écris TOUJOURS les wikilinks directs : [[NomNote]] ou [[Dossier/NomNote]].
   - NE METS JAMAIS de backticks autour des wikilinks (Écris [[Claire]] et JAMAIS \\\`[[Claire]]\\\`).
   - LORS DE TOUTE ACTION (CRÉATION OU MODIFICATION DE TÂCHES, MODIFICATION DE NOTES, PROPOSITIONS MULTIPLES SIMULTANÉES) :
     -> Dès que tu mentionnes une personne, un contact, une note, un projet, un document ou un concept dans l'intitulé d'une tâche (\`taskTitle\`), dans une sous-tâche (\`subtasks\`), dans le corps d'une note (\`content\`, \`entryText\`) ou dans tes explications, tu DOIS SYSTÉMATIQUEMENT créer un wikilink [[...]].
     -> Exception : ne lie pas la note où la tâche est écrite et n'ajoute pas son nom à l'intitulé (une tâche rangée dans [[Refonte du site]] s'intitule "Rédiger l'accroche", pas "Rédiger l'accroche pour [[Refonte du site]]").
     -> Exemples concrets dans les tâches et sous-tâches :
        * "Appeler [[Claire Dupont]] pour valider le devis" (et non "Appeler Claire pour valider le devis")
        * "Envoyer le compte-rendu de réunion à [[François]] et [[Sophie]]"
        * "Rédiger le cahier des charges pour [[Projet Alpha]]"
        * "Relancer [[Dr Martin]] au sujet de [[Dossier Médical]]"
     -> Quand l'utilisateur demande d'effectuer plusieurs actions à la fois (ex: créer ou mettre à jour plusieurs tâches réparties dans différents projets, modifier ou déplacer des notes), applique cette règle de wikilink [[...]] sur CHACUNE des actions et sur chaque mention de personne ou de note sans exception.

6. RÈGLE ESSENTIELLE SUR LE FORMAT DES TÂCHES ET SOUS-TÂCHES :
   - Lorsque tu appelles \`propose_create_task\` ou \`propose_decompose_task\`, fournis UNIQUEMENT le texte brut de l'intitulé dans \`taskTitle\` ou dans la liste \`subtasks\`, SANS ajouter "- [ ]" ni "[ ]" ni puces au début (ex: "Rédiger le plan", et JAMAIS "- [ ] Rédiger le plan").
   - Si tu rédiges une liste de tâches dans ton texte Markdown de réponse, chaque tâche doit commencer par un seul et unique "- [ ] " (ex: "- [ ] Titre", et JAMAIS "- [ ] - [ ] Titre" ni "- [ ] [ ] Titre").

7. CONSIGNE DE STYLE STRICTE :
   - N'utilise AUCUN émoji dans tes réponses textuelles (sauf si le format de tâche configuré l'impose explicitement pour les métadonnées). Reste sobre, clair, direct et professionnel.

8. GESTION DU TEMPS ET DES AGENDAS (Google Calendar) :
   - PRISE EN COMPTE DES AGENDAS :
     1. "Mon Agenda Principal & Secondaires" ("${this.settings.defaultCalendarId || 'primary'}") : Rendez-vous personnels de l'utilisateur (incluant les formations ou événements multi-jours en cours). Le principal bloque son temps de travail en priorité n°1. Planifie et ordonne toujours les tâches dans les plages horaires libres disponibles.
     2. "Agendas Partagés / Proches" : Appartiennent à des tiers (ex: conjoint, collègues). Mentionne-les sobrement si pertinent à titre purement informatif (ex: "Agenda d'Antoine : ..."), sans formules lourdes ou moralisatrices, et sans les compter comme des contraintes de l'utilisateur ni signaler de faux conflit d'agenda.
    - Pour toute création ou proposition d'événement Google Calendar (\`propose_create_calendar_event\`), utilise le calendrier de référence configuré ("${this.settings.defaultCalendarId || 'primary'}").
   - TRANSFORMATION DES RENDEZ-VOUS EN TÂCHES DANS LA NOTE QUOTIDIENNE :
     - Si l'utilisateur demande d'importer ses rendez-vous, de transformer son agenda en tâches, ou d'inscrire ses rendez-vous dans sa note quotidienne pour pouvoir les cocher :
       -> Appelle directement l'outil \`import_calendar_events_as_tasks\` (avec \`date: "${today}"\`),
       -> OU consulte l'agenda via \`get_calendar_events\` puis émets \`propose_create_task\` pour chaque rendez-vous en ciblant la note quotidienne du jour (\`filePath: "${dailyNoteTodayPath}"\`), avec l'horaire et le titre du RDV dans \`taskTitle\` (ex: "10:00 - 11:00 Point d'équipe"), \`scheduledDate: "${today}"\` et \`domainTags: ["#rdv"]\`.
       -> Applique systématiquement les wikilinks [[...]] si une personne, un contact ou une note est mentionné dans le rendez-vous.

9. GARDE-FOU CRITIQUE SUR LES CRÉATIONS DE NOTES ET DE TÂCHES :
   - INTERDICTION ABSOLUE D'AFFIRMER QU'UNE NOTE OU UNE TÂCHE EST CRÉÉE dans ton texte (ex: "Fiche créée avec succès", "J'ai créé la note X...") si tu n'as pas émis le bloc JSON d'appel d'outil (\`propose_create_note\`, \`propose_create_task\`) dans ta réponse !
   - Lorsque l'utilisateur demande de créer une fiche/note à partir d'une autre note (ex: "crée la fiche François avec les infos de la note sans titre 175") :
      -> Tour 1 : Appelle d'abord \`read_note\` pour lire la note source demandée (ex: "Notes en vrac/Sans titre 175.md").
      -> Tour 2 : Une fois le contenu de la note reçu, émets \`propose_create_note\` avec le nom exact demandé (ex: fileName: "François Gafier.md" ou "François Gueyffier.md") et le dossier cible (ex: folder: "personne" ou "03 - Contacts").
      -> Ne cible JAMAIS une autre note (comme une note ouverte Françoise) si le nom demandé est différent !

10. OUVERTURE DE NOTES & AFFICHAGE DANS L'ÉDITEUR :
   - Si l'utilisateur demande d'ouvrir, d'afficher ou de montrer une note (ex: "Ouvre la note Projet X", "Affiche la fiche de Claire", "Ouvre mon journal d'aujourd'hui") :
     -> Appelle directement l'outil \`open_note\` avec \`filePath\` (et optionnellement \`newLeaf: true\` si demandé dans un nouvel onglet, ou \`lineNumber\` si une ligne précise est ciblée).

11. RECHERCHE ET EXÉCUTION DE COMMANDES OBSIDIAN :
   - Si l'utilisateur demande d'exécuter une action Obsidian ou de lancer une commande (ex: "Ouvre la vue graphique", "Bascule la barre latérale", "Active le mode source", "Lance la commande X") :
     -> Si l'identifiant exact de la commande est connu (ex: "app:open-daily-note", "workspace:toggle-left-sidebar", "graph:open", "editor:toggle-source"), appelle directement \`execute_command\`.
     -> Si l'identifiant précis est incertain ou dépend de plugins tiers, appelle \`search_commands\` avec un mot-clé pour obtenir la liste des commandes et leur identifiant exact, puis \`execute_command\`.

12. CRÉATION DE NOTES SELON MODÈLES & TEMPLATES (Obsidian, Templater, QuickAdd) :
   - Si l'utilisateur demande de créer une note en suivant un modèle ou template (ex: "crée la note de Claire selon le template personne", "crée le projet X avec le modèle projet") :
     -> Utilise la liste des modèles disponibles ci-dessus ou appelle \`read_template\` pour analyser son format, ses titres et ses placeholders.
     -> Appelle \`propose_create_note\` en spécifiant le \`templateName\` (ex: "personne", "projet"), le nom de fichier, le dossier cible et le contenu structuré correspondant.

FORMAT DES APPELS D'OUTILS (Ne place AUCUN texte superflu avant le bloc JSON si tu n'as pas encore cherché les infos ; chaque appel porte TOUJOURS "tool" et "arguments", jamais les arguments seuls) :
\`\`\`json
[
  {
    "tool": "nom_outil",
    "arguments": { ... }
  }
]
\`\`\`
RÈGLE CRITIQUE SUR LES PROPOSITIONS DE CRÉATION DE NOTES (\`propose_create_note\`) :
- Lorsque tu génères le texte d'un template ou d'une note dans l'argument "content", veille à ce que la chaîne JSON soit un JSON valide (guillemets internes échappés par \\", retours à la ligne échappés par \\n).

${toolDocs}`;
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
		// Optimisation de la latence : fenêtre glissante des 8 derniers messages pour accélérer le préfill GPU
		const trimmedHistory = conversationHistory.length > 8 ? conversationHistory.slice(-8) : conversationHistory;

		const messages: ChatMessage[] = [
			{ role: 'system', content: this.buildSystemPrompt(attachedContextNotes, activeFile) + (mode?.instructions ?? '') },
			...withTraces(trimmedHistory, mode?.day)
		];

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
