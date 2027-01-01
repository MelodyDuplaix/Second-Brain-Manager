import { t } from '../i18n';
import { VaultContextService } from './vaultContextService';
import { MatrixFeature, MatrixAdapterFactory } from '../adapters/matrixAdapter';
import { TaskParser } from '../parsers/taskParser';
import { ToolDefinition, ActionProposal } from '../models/actions';
import { TaskMutator } from '../mutators/taskMutator';
import { GoogleCalendarService } from './googleCalendarService';
import type { GoogleCalendarEvent } from '../models/googleCalendar';
import { CalendarTaskSyncService } from './calendarTaskSyncService';
import { normalizePath } from 'obsidian';
import { locateEdit } from './noteEdit';
import type { SecondBrainSettings } from '../main';
import { localYmd } from '../utils/date';

/** Argument texte d'un outil : chaîne, nombre ou booléen convertis, le reste ignoré. */
function str(value: unknown, fallback = ''): string {
	if (typeof value === 'string') return value;
	if (typeof value === 'number' || typeof value === 'boolean') return String(value);
	return fallback;
}

/** Argument texte facultatif : undefined s'il est absent ou vide. */
function optStr(value: unknown): string | undefined {
	const s = str(value);
	return s ? s : undefined;
}


export interface ToolCallRequest {
	name: string;
	arguments: Record<string, unknown>;
}

export interface ToolExecutionResult {
	output: string;
	actionProposals?: ActionProposal[];
}

/** Paramètre d'un outil ; une description n'est donnée que si le nom ne suffit pas. */
type ToolParam = ToolDefinition['parameters']['properties'][string];
const param = (type: string) => (description = '', options?: string[]): ToolParam => ({ type, description, ...(options ? { enum: options } : {}) });
const text = param('string');
const num = param('number');
const bool = param('boolean');
const list = (description = ''): ToolParam => ({ type: 'array', description, items: { type: 'string' } });
const tool = (name: string, description: string, properties: Record<string, ToolParam>, required: string[] = []): ToolDefinition =>
	({ name, description, parameters: { type: 'object', properties, required } });

const PRIORITIES = ['highest', 'high', 'medium', 'normal', 'low', 'lowest'];
const QUADRANTS = ['q1', 'q2', 'q3', 'q4'];

/** Outils sans objet tant que Google Calendar n'est pas connecté. */
const CALENDAR_TOOLS = new Set(['list_calendars', 'get_calendar_events', 'search_calendar_events', 'propose_create_calendar_event', 'propose_update_calendar_event', 'import_calendar_events_as_tasks']);
/** Ancien nom de search_calendar_events : toujours exécuté s'il est appelé, plus présenté. */
const UNLISTED_TOOLS = new Set(['get_calendar_events']);

export class ToolRegistry {
	private vaultContext: VaultContextService;
	private static tools: ToolDefinition[] = [
		// 1. Outils de Lecture & RAG
		tool('search_vault', 'Cherche des notes par mot-clé.', {
			query: text('mots du titre ou du contenu'), folder: text(), tags: text('ex: "#travail"'), limit: num('5 par défaut')
		}, ['query']),
		tool('search_tasks', 'Cherche des tâches existantes, avec leur fichier et leur ligne.', {
			query: text('texte de la tâche'), status: text('', ['todo', 'done', 'in-progress', 'cancelled', 'paused', 'all']), isPaused: bool(),
			dueBefore: text('échéance maximale, AAAA-MM-JJ'), quadrant: text('', QUADRANTS), energyMax: num('1 à 10'), folder: text()
		}),
		tool('read_note', 'Lit une note. Une note très longue est rendue par pages : si "truncated" vaut true, rappelle l\'outil avec "offset" = "nextOffset" avant de conclure.', {
			filePath: text('chemin ou nom'), offset: num('"nextOffset" de la page précédente')
		}, ['filePath']),
		tool('get_note_connections', 'Liens sortants, rétroliens et tags d\'une note.', { filePath: text() }, ['filePath']),
		tool('get_daily_note', 'Note quotidienne d\'une date.', { date: text('AAAA-MM-JJ, aujourd\'hui par défaut') }),
		tool('get_vault_structure', 'Décrit le coffre : dossiers, notes de projet, fiches de personnes et modèles.', {}),
		tool('list_calendars', 'Liste les agendas Google du compte.', {}),
		tool('get_calendar_events', 'Événements Google Calendar selon une période, un mot-clé, un lieu, un participant ou un agenda.', {
			startDate: text('AAAA-MM-JJ'), endDate: text('AAAA-MM-JJ'), query: text(), location: text(), attendee: text(), calendarId: text(), includePast: bool(), maxResults: num()
		}),
		tool('search_calendar_events', 'Cherche des événements dans tous les agendas Google à la fois.', {
			query: text('sujet, personne, lieu'), startDate: text('AAAA-MM-JJ'), endDate: text('AAAA-MM-JJ'), location: text(), attendee: text('participant'),
			calendarId: text('seulement si l\'utilisateur demande un seul agenda'), includePast: bool()
		}),
		tool('open_note', 'Ouvre tout de suite une note dans l\'éditeur.', { filePath: text('chemin ou nom'), newLeaf: bool('nouvel onglet'), lineNumber: num() }, ['filePath']),
		tool('search_commands', 'Cherche des commandes Obsidian et leur identifiant.', { query: text('mot-clé, souvent en anglais'), limit: num('30 par défaut') }),
		tool('execute_command', 'Exécute une commande Obsidian.', { commandId: text('identifiant ou intitulé exact') }, ['commandId']),
		tool('list_templates', 'Liste les modèles de note (Obsidian, Templater, QuickAdd).', { query: text('filtre sur le nom') }),
		tool('read_template', 'Lit un modèle : contenu, structure et variables.', { templateName: text('nom ou chemin') }, ['templateName']),

		// 2. Outils de Proposition d'Écriture (soumis à validation utilisateur)
		tool('propose_create_note', 'Propose une nouvelle note, à partir d\'un modèle si besoin.', {
			folder: text('dossier existant du coffre'), fileName: text('sans .md'), content: text('Markdown complet'), templateName: text('nom ou chemin du modèle'),
			variables: { type: 'object', description: 'valeurs pour les variables du modèle' }, tags: list()
		}, ['folder', 'fileName', 'content']),
		tool('propose_append_to_note', 'Propose d\'ajouter du texte à une note existante ou à la note quotidienne.', {
			filePath: text(), entryText: text('texte à ajouter'), section: text('titre sous lequel insérer')
		}, ['filePath', 'entryText']),
		tool('propose_edit_note', 'Propose de modifier le contenu existant d\'une note. Donne "section" pour remplacer tout ce qui est sous un titre, "find" pour un passage précis, ni l\'un ni l\'autre pour tout le corps (propriétés conservées).', {
			filePath: text(), section: text('titre sans les #, conservé'), find: text('passage exact recopié de la note, prioritaire sur section'), replacement: text('nouveau texte complet')
		}, ['filePath', 'replacement']),
		tool('propose_create_task', 'Propose une nouvelle tâche.', {
			filePath: text('note qui la reçoit'), taskTitle: text('intitulé seul'), dueDate: text('échéance, AAAA-MM-JJ'), startDate: text('AAAA-MM-JJ'), priority: text('', PRIORITIES),
			energy: num('1 à 10'), pieces: num('récompense, calculée par défaut'), matrixQuadrant: text('', QUADRANTS), domainTags: list('ex: ["#travail"]'), linkedNotes: list('noms de notes à lier')
		}, ['filePath', 'taskTitle']),
		tool('propose_update_task', 'Propose de modifier une tâche existante. Jamais pour en créer une.', {
			filePath: text(), lineNumber: num('ligne donnée par search_tasks'), taskTitle: text('nouvel intitulé'), newStatus: text('', ['todo', 'in-progress', 'done', 'cancelled']),
			newDueDate: text('AAAA-MM-JJ, ou "null" pour la retirer'), newPriority: text('', PRIORITIES), newEnergy: num('1 à 10'), newMatrixQuadrant: text('', QUADRANTS)
		}, ['filePath', 'lineNumber']),
		tool('propose_decompose_task', 'Propose de découper une tâche existante en sous-tâches ordonnées.', {
			filePath: text(), parentLineNumber: num('ligne de la tâche'), subtasks: list('intitulés seuls')
		}, ['filePath', 'parentLineNumber', 'subtasks']),
		tool('propose_link_notes', 'Propose de relier deux notes.', {
			sourceFilePath: text('note à compléter'), targetNoteName: text('note à lier'), contextExplanation: text('raison du lien')
		}, ['sourceFilePath', 'targetNoteName']),
		tool('propose_move_note', 'Propose de ranger une note dans un autre dossier.', {
			sourceFilePath: text(), destinationFolder: text('dossier existant du coffre')
		}, ['sourceFilePath', 'destinationFolder']),
		tool('propose_create_calendar_event', 'Propose un nouvel événement Google Calendar.', {
			title: text(), startDate: text('AAAA-MM-JJ'), startTime: text('HH:mm, absent pour toute la journée'), endDate: text('AAAA-MM-JJ'), endTime: text('HH:mm'),
			description: text(), location: text('lieu ou lien de visio'), calendarId: text()
		}, ['title', 'startDate']),
		tool('propose_update_calendar_event', 'Propose de modifier un événement Google Calendar. Ne donne que ce qui change.', {
			eventId: text(), title: text(), startDate: text('AAAA-MM-JJ'), startTime: text('HH:mm'), endDate: text('AAAA-MM-JJ'), endTime: text('HH:mm'),
			description: text(), location: text(), calendarId: text()
		}, ['eventId']),
		tool('propose_open_note', 'Propose d\'ouvrir une note.', { filePath: text('chemin ou nom'), newLeaf: bool('nouvel onglet'), lineNumber: num() }, ['filePath']),
		tool('propose_execute_command', 'Propose d\'exécuter une commande Obsidian.', { commandId: text() }, ['commandId']),
		tool('import_calendar_events_as_tasks', 'Inscrit les rendez-vous d\'un jour comme tâches dans la note quotidienne, sans doublon.', {
			date: text('AAAA-MM-JJ, aujourd\'hui par défaut'), calendarId: text('agendas personnels par défaut'), tag: text('"#rdv" par défaut'), includeOtherCalendars: bool('agendas partagés par d\'autres')
		})
	];

	private settings?: SecondBrainSettings;

	constructor(vaultContext: VaultContextService, settings?: SecondBrainSettings) {
		this.vaultContext = vaultContext;
		this.settings = settings;
	}

	public static getToolDefinitions(): ToolDefinition[] {
		return this.activeTools();
	}

	/** Outils exposés à l'IA ; sans quadrants, les paramètres de matrice disparaissent des schémas. */
	private static activeTools(): ToolDefinition[] {
		if (MatrixFeature.isEnabled()) return this.tools;
		const matrixParams = ['quadrant', 'matrixQuadrant', 'newMatrixQuadrant'];
		return this.tools.map(t => {
			const props = { ...(t.parameters.properties || {}) } as Record<string, unknown>;
			matrixParams.forEach(k => delete props[k]);
			return {
				...t,
				parameters: { ...t.parameters, properties: props } as ToolDefinition['parameters']
			};
		});
	}

	/**
	 * Convertit la liste des outils au format JSON Schema attendu par OpenAI & Ollama.
	 */
	/**
	 * Outil dont les paramètres correspondent à un objet d'arguments émis sans nom :
	 * tous ses paramètres obligatoires présents, aucune clé inconnue, et un seul candidat.
	 */
	public static inferToolName(args: Record<string, unknown>): string | undefined {
		const keys = Object.keys(args);
		if (keys.length === 0) return undefined;
		const candidates = ToolRegistry.getToolDefinitions().filter(def => {
			const props = Object.keys(def.parameters.properties ?? {});
			const required = def.parameters.required ?? [];
			return required.length > 0
				&& required.every(r => keys.includes(r))
				&& keys.every(k => props.includes(k));
		});
		return candidates.length === 1 ? candidates[0].name : undefined;
	}

	public static getOpenAIToolsSchema(): Array<{ type: 'function'; function: ToolDefinition }> {
		return this.activeTools().map(t => ({
			type: 'function',
			function: t
		}));
	}

	/**
	 * Convertit la liste des outils au format attendu par l'API Google Gemini.
	 */
	public static getGeminiToolsSchema(): Array<{ functionDeclarations: ToolDefinition[] }> {
		return [{ functionDeclarations: this.activeTools() }];
	}

	/**
	 * Outils présentés à l'IA, une ligne chacun : un modèle local relit tout ce texte avant de répondre.
	 * Un astérisque marque les paramètres obligatoires.
	 */
	public static getSystemPromptToolDocumentation(withCalendar = true): string {
		const TYPES: Record<string, string> = { number: 'nombre', boolean: 'true/false', array: 'liste', object: 'objet' };
		return this.activeTools()
			.filter(t => !UNLISTED_TOOLS.has(t.name) && (withCalendar || !CALENDAR_TOOLS.has(t.name)))
			.map(t => {
				const params = Object.entries(t.parameters.properties).map(([name, p]) => {
					const hint = [p.enum?.join('|') ?? TYPES[p.type] ?? '', p.description].filter(Boolean).join(', ');
					return `${name}${t.parameters.required.includes(name) ? '*' : ''}${hint ? ` (${hint})` : ''}`;
				});
				return `- ${t.name} : ${t.description}${params.length ? ` Paramètres : ${params.join(' ; ')}.` : ''}`;
			})
			.join('\n');
	}

	/**
	 * Exécute un appel d'outil (lecture ou génération d'action).
	 */
	/** Tâche présente à une ligne d'une note (titre, échéance, quadrant…), ou null si la ligne n'en est pas une. */
	private async readTaskAt(filePath: string, lineNumber: number): Promise<{ title: string; dueDate?: string; quadrant?: string; priority?: string; energy?: number; status?: string } | null> {
		if (!this.settings) return null;
		const note = await this.vaultContext.readRawNote(filePath);
		const line = note?.content.split('\n')[lineNumber - 1];
		if (line === undefined) return null;
		const task = TaskParser.parseLine(line, filePath, lineNumber, this.settings);
		if (!task) return null;
		const quadrant = MatrixFeature.isEnabled()
			? MatrixAdapterFactory.createAdapter(this.settings.matrixProvider, this.settings.customMatrixMapping).getQuadrant(task) || undefined
			: undefined;
		return { title: task.title, dueDate: task.dueDate, quadrant, priority: task.priority, energy: task.energy, status: task.status };
	}

	public async executeTool(toolCall: ToolCallRequest): Promise<ToolExecutionResult> {
		const { name, arguments: args } = toolCall;

		switch (name) {
			// --- Outils de Lecture & RAG ---
			case 'search_vault': {
				const query = str(args.query);
				const folder = optStr(args.folder);
				const tags = optStr(args.tags);
				const limit = typeof args.limit === 'number' ? args.limit : 5;
				const res = await this.vaultContext.searchNotes(query, limit, folder, tags);
				return { output: JSON.stringify(res) };
			}

			case 'search_tasks': {
				const res = await this.vaultContext.searchTasks({
					query: optStr(args.query),
					status: args.status as 'todo' | 'done' | 'in-progress' | 'cancelled' | 'paused' | 'all',
					isPaused: typeof args.isPaused === 'boolean' ? args.isPaused : undefined,
					dueBefore: optStr(args.dueBefore),
					quadrant: optStr(args.quadrant),
					energyMax: typeof args.energyMax === 'number' ? args.energyMax : undefined,
					folder: optStr(args.folder),
					limit: typeof args.limit === 'number' ? args.limit : 20
				});
				return { output: JSON.stringify(res.map(t => ({
					file: t.filePath,
					line: t.lineNumber,
					title: t.title,
					completed: t.completed,
					isPaused: t.isPaused,
					status: t.status,
					dueDate: t.dueDate,
					energy: t.energy,
					pieces: t.pieces,
					matrixTag: t.matrixTag,
					domainTags: t.domainTags
				}))) };
			}

			case 'read_note': {
				const filePath = str(args.filePath);
				const offset = Number(args.offset) || 0;
				const res = await this.vaultContext.readNote(filePath, undefined, offset);
				if (!res) return { output: `Erreur: Note introuvable ou protégée par vos règles de confidentialité à l'emplacement "${filePath}".` };
				// Texte brut plutôt que JSON : pas de \n échappés à recopier, et moins de volume
				const from = res.offset ?? 0;
				const to = res.nextOffset ?? res.totalLength;
				const range = res.truncated || from > 0 ? ` (caractères ${from} à ${to} sur ${res.totalLength}, "truncated": ${res.truncated}${res.nextOffset !== undefined ? `, "nextOffset": ${res.nextOffset}` : ''})` : '';
				return { output: `Note "${res.title}" — chemin "${res.path}"${range}\n<<<\n${res.content}\n>>>` };
			}

			case 'get_note_connections': {
				const filePath = str(args.filePath);
				const res = await this.vaultContext.getNoteConnections(filePath);
				if (!res) return { output: `Erreur: Note introuvable ou protégée par vos règles de confidentialité pour "${filePath}".` };
				return { output: JSON.stringify(res) };
			}

			case 'get_daily_note': {
				const date = optStr(args.date);
				const res = await this.vaultContext.getDailyNote(date);
				return { output: JSON.stringify(res) };
			}

			case 'get_vault_structure': {
				return { output: this.vaultContext.describeVault(60) || 'Le coffre est vide.' };
			}

			case 'list_templates': {
				const query = optStr(args.query);
				const templates = this.vaultContext.listTemplates(query);
				if (templates.length === 0) {
					return { output: `Aucun modèle/template trouvé${query ? ` pour "${query}"` : ''} dans le coffre.` };
				}
				const lines = templates.map(t => `- **${t.name}** (Chemin: \`${t.path}\`)`);
				return { output: `Modèles / Templates disponibles (${templates.length}) :\n${lines.join('\n')}` };
			}

			case 'read_template': {
				const templateName = str(args.templateName) || str(args.name);
				if (!templateName) return { output: 'Erreur: Veuillez spécifier le nom ou le chemin du modèle à lire.' };
				const tpl = await this.vaultContext.readTemplate(templateName);
				if (!tpl) {
					return { output: `Modèle introuvable pour "${templateName}". Utilisez list_templates pour voir les modèles disponibles.` };
				}
				return { output: JSON.stringify({
					name: tpl.name,
					path: tpl.path,
					placeholders: tpl.placeholders,
					content: tpl.content
				}) };
			}

			case 'list_calendars': {
				if (!this.settings || !this.settings.googleRefreshToken) {
					return {
						output: 'Google Calendar n\'est pas connecté. Veuillez renseigner votre Client ID et Client Secret puis lancer l\'approbation dans les réglages.'
					};
				}
				try {
					const cals = await GoogleCalendarService.listCalendars(this.settings);
					const lines = cals.map(c => `- **${c.summary}** (ID: \`${c.id}\`)${c.primary ? ' [Principal]' : ''}${c.description ? ` : ${c.description}` : ''}`);
					return {
						output: `Agendas Google disponibles (${cals.length}) :\n${lines.join('\n')}`
					};
				} catch (err: unknown) {
					const errorMsg = err instanceof Error ? err.message : String(err);
					return { output: `Erreur récupération agendas Google : ${errorMsg}` };
				}
			}

			case 'search_calendar_events':
			case 'get_calendar_events': {
				if (!this.settings || !this.settings.googleRefreshToken) {
					return {
						output: 'Google Calendar n\'est pas encore connecté. Vous pouvez renseigner vos identifiants dans les paramètres du plugin Second Brain.'
					};
				}
				try {
					const startDate = optStr(args.startDate);
					const endDate = optStr(args.endDate);
					const query = optStr(args.query);
					const location = optStr(args.location);
					const attendee = optStr(args.attendee);
					const calendarId = optStr(args.calendarId);
					const includePast = typeof args.includePast === 'boolean' ? args.includePast : undefined;
					const maxResults = typeof args.maxResults === 'number' ? args.maxResults : undefined;

					// Si startDate est spécifié (ex: "2026-08-28"), on élargit timeMin pour capturer les événements multi-jours démarrés plus tôt
					let timeMin: string | undefined = undefined;
					if (startDate) {
						const d = new Date(`${startDate}T00:00:00`);
						d.setDate(d.getDate() - 7);
						timeMin = d.toISOString();
					}
					const timeMax = endDate ? new Date(`${endDate}T23:59:59.999`).toISOString() : undefined;

					let events = await GoogleCalendarService.getEvents(this.settings, {
						timeMin,
						timeMax,
						query,
						location,
						attendee,
						calendarIds: (calendarId && calendarId !== 'all') ? [calendarId] : undefined,
						includePast,
						maxResults
					});

					// Filtrer précisément selon la date demandée (avec support multi-jours) si pas de recherche plein texte
					if (startDate && !query) {
						events = events.filter(ev => {
							if (endDate && endDate !== startDate) {
								const evStart = ev.start?.date || (ev.start?.dateTime ? ev.start.dateTime.split('T')[0] : '');
								const evEnd = ev.end?.date || (ev.end?.dateTime ? ev.end.dateTime.split('T')[0] : '');
								if (!evStart) return false;
								return (evEnd ? evEnd >= startDate : evStart >= startDate) && evStart <= endDate;
							}
							return GoogleCalendarService.isEventOnDate(ev, startDate);
						});
					}

					if (events.length === 0) {
						return {
							output: 'Aucun événement Google Calendar trouvé correspondant aux critères spécifiés.'
						};
					}

					const calendarsConfig = this.settings?.calendarsConfig || {};
					const refCalId = this.settings?.defaultCalendarId || 'primary';

					const getRole = (ev: GoogleCalendarEvent): { role: string; ownerName?: string } => {
						const calId = ev.calendarId;
						if (calId && calendarsConfig[calId]) {
							const conf = calendarsConfig[calId];
							return { role: conf.role, ownerName: conf.ownerName };
						}
						if (calId === refCalId || (!calId && refCalId === 'primary') || (refCalId === 'primary' && (ev.calendarName?.toLowerCase().includes('principal') ?? false))) {
							return { role: 'primary' };
						}
						return { role: 'other_person' };
					};

					const primaryEvents: GoogleCalendarEvent[] = [];
					const secondaryEvents: GoogleCalendarEvent[] = [];
					const otherEvents: Array<{ event: GoogleCalendarEvent; ownerName?: string }> = [];

					for (const ev of events) {
						const { role, ownerName } = getRole(ev);
						if (role === 'ignore') continue;
						if (role === 'primary') primaryEvents.push(ev);
						else if (role === 'secondary') secondaryEvents.push(ev);
						else otherEvents.push({ event: ev, ownerName });
					}

					const formatEvent = (ev: GoogleCalendarEvent): string => {
						const startDateTime = ev.start?.dateTime;
						const endDateTime = ev.end?.dateTime;
						const startDateVal = ev.start?.date || (startDateTime ? startDateTime.split('T')[0] : '');
						const endDateVal = ev.end?.date || (endDateTime ? endDateTime.split('T')[0] : '');

						let timeInfo = 'Toute la journée';
						const isMultiDay = startDateVal && endDateVal && startDateVal !== endDateVal && (!ev.start?.date || !ev.end?.date || ev.end.date > ev.start.date);

						if (startDateTime && endDateTime) {
							const startTime = new Date(startDateTime).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
							const endTime = new Date(endDateTime).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
							if (startDateVal === endDateVal) {
								timeInfo = `${startTime} - ${endTime}`;
							} else {
								timeInfo = `Du ${startDateVal} ${startTime} au ${endDateVal} ${endTime} (En cours / actif aujourd'hui)`;
							}
						} else if (isMultiDay && startDateVal && endDateVal) {
							timeInfo = `Multi-jours : du ${startDateVal} au ${endDateVal} (Événement en cours / actif aujourd'hui)`;
						}

						const dateDisplay = (startDateVal && endDateVal && startDateVal !== endDateVal)
							? `Du ${startDateVal} au ${endDateVal}`
							: (startDateVal || 'Date non spécifiée');

						let line = `- [Agenda: ${ev.calendarName || 'Principal'}] ${dateDisplay} (${timeInfo}) : **${ev.summary}** (ID: \`${ev.id}\`)`;
						if (ev.location) line += ` | 📍 Lieu : ${ev.location}`;
						if (ev.description) line += ` | 📝 Notes : ${ev.description.replace(/\n+/g, ' ').slice(0, 150)}`;
						if (ev.attendees && ev.attendees.length > 0) {
							const attNames = ev.attendees.map(a => a.displayName || a.email).join(', ');
							line += ` | 👥 Participants : ${attNames}`;
						}
						return line;
					};

					const sections: string[] = [];
					if (primaryEvents.length > 0) {
						sections.push(`👤 1. MON AGENDA PRINCIPAL DE RÉFÉRENCE (Contraintes prioritaires de l'utilisateur) :\n` + primaryEvents.map(formatEvent).join('\n'));
					}
					if (secondaryEvents.length > 0) {
						sections.push(`🎯 2. MES AGENDAS SECONDAIRES (Événements perso/flexibles de l'utilisateur) :\n` + secondaryEvents.map(formatEvent).join('\n'));
					}
					if (otherEvents.length > 0) {
						sections.push(`👥 3. AGENDAS D'AUTRES PERSONNES / CALENDRIERS PARTAGÉS (Concernent d'autres personnes - Ne bloquent pas la disponibilité de l'utilisateur) :\n` + otherEvents.map(o => {
							const ownerTag = o.ownerName ? `[Propriétaire: ${o.ownerName}] ` : '';
							return `${ownerTag}${formatEvent(o.event)}`;
						}).join('\n'));
					}

					return {
						output: `Événements Google Calendar trouvés (${primaryEvents.length + secondaryEvents.length + otherEvents.length}) :\n\n${sections.join('\n\n')}`
					};
				} catch (err: unknown) {
					const errorMsg = err instanceof Error ? err.message : String(err);
					return {
						output: `Erreur lors de la récupération des événements Google Calendar : ${errorMsg}`
					};
				}
			}

			case 'import_calendar_events_as_tasks': {
				const app = this.vaultContext.getApp();
				const settings = this.settings || this.vaultContext.getSettings();
				if (!settings || !settings.googleRefreshToken) {
					return {
						output: 'Google Calendar n\'est pas encore connecté. Vous pouvez renseigner vos identifiants dans les paramètres du plugin Second Brain.'
					};
				}

				const date = optStr(args.date);
				const calendarId = optStr(args.calendarId);
				const tag = optStr(args.tag);
				const includeOtherCalendars = typeof args.includeOtherCalendars === 'boolean' ? args.includeOtherCalendars : undefined;

				const res = await CalendarTaskSyncService.syncCalendarEventsToDailyNote(app, settings, {
					targetDate: date,
					calendarId,
					tag,
					includeOtherCalendars
				});

				if (!res.success) {
					return { output: `Échec de la transformation de l'agenda en tâches : ${res.error || 'Erreur inconnue'}` };
				}
				if (res.eventsFound === 0) {
					return { output: `Aucun événement ou rendez-vous trouvé dans l'agenda pour le ${res.date}.` };
				}
				if (res.tasksCreated === 0) {
					return {
						output: `Tous les rendez-vous (${res.eventsFound}) du ${res.date} sont déjà présents sous forme de tâches dans votre note quotidienne "${res.dailyNotePath}". Aucun doublon créé.`
					};
				}

				const lines = res.createdTasks.map(t => `  * ${t}`);
				const skippedInfo = res.skippedTasks.length > 0 ? `\n(Rendez-vous déjà présents ignorés : ${res.skippedTasks.join(', ')})` : '';
				return {
					output: `Succès : ${res.tasksCreated} rendez-vous transformé(s) en tâche(s) dans votre note quotidienne "${res.dailyNotePath}" pour le ${res.date} :\n${lines.join('\n')}${skippedInfo}`
				};
			}

			// --- Outils d'Écriture (Propositions) ---
			case 'propose_create_note': {
				const folder = normalizePath(str(args.folder) || '00 - Inbox');
				const rawName = str(args.fileName) || 'Sans titre';
				const fileName = rawName.endsWith('.md') ? rawName : `${rawName}.md`;
				const targetPath = normalizePath(`${folder}/${fileName}`);
				const content = str(args.content);
				const templateName = optStr(args.templateName);
				const variables = (args.variables && typeof args.variables === 'object') ? args.variables as Record<string, string> : undefined;
				const tags = Array.isArray(args.tags) ? args.tags.map(String) : undefined;

				const templateLabel = templateName ? ` (Modèle: ${templateName})` : '';

				const proposal: ActionProposal = {
					id: `action-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
					type: 'create_note',
					description: t('tool.createNote', { name: fileName, folder }) + (templateName ? t('tool.templateSuffix', { name: templateName }) : ''),
					selected: true,
					targetPath,
					folder,
					fileName,
					content,
					templateName,
					variables,
					tags
				};

				return {
					output: `Proposition de création enregistrée pour "${targetPath}"${templateLabel}.`,
					actionProposals: [proposal]
				};
			}

			case 'propose_edit_note': {
				const targetPath = normalizePath(str(args.filePath));
				const replacement = str(args.replacement) || str(args.content) || str(args.entryText);
				const section = optStr(args.section);
				const find = optStr(args.find);
				const note = await this.vaultContext.readRawNote(targetPath);
				if (!note) return { output: `Erreur : note introuvable ou protégée par vos règles de confidentialité à l'emplacement "${targetPath}".` };
				const located = locateEdit(note.content, { section, find });
				if ('error' in located) return { output: `Erreur : modification impossible dans "${targetPath}", ${located.error}.` };

				const proposal: ActionProposal = {
					id: `action-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
					type: 'edit_note',
					description: find ? t('tool.editPassage', { note: note.file.basename }) : section ? t('tool.editSection', { section, note: note.file.basename }) : t('tool.editContent', { note: note.file.basename }),
					selected: true,
					targetPath: normalizePath(note.file.path),
					section,
					find,
					replacement,
					previousText: located.previous
				};
				return {
					output: `Proposition de modification enregistrée pour "${targetPath}".`,
					actionProposals: [proposal]
				};
			}

			case 'propose_append_to_note': {
				const targetPath = normalizePath(str(args.filePath));
				const entryText = str(args.entryText);
				const section = optStr(args.section);

				const proposal: ActionProposal = {
					id: `action-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
					type: 'append_to_note',
					description: section ? t('tool.appendSection', { path: targetPath, section }) : t('tool.append', { path: targetPath }),
					selected: true,
					targetPath,
					entryText,
					section
				};

				return {
					output: `Proposition d'ajout de texte enregistrée pour "${targetPath}".`,
					actionProposals: [proposal]
				};
			}

			case 'propose_create_task': {
				const targetPath = normalizePath(str(args.filePath));
				const rawTitle = str(args.taskTitle);
				const taskTitle = TaskMutator.cleanTaskPrefix(rawTitle);
				const dueDate = optStr(args.dueDate);
				const startDate = optStr(args.startDate);
				const priority = args.priority as 'highest' | 'high' | 'medium' | 'normal' | 'low' | 'lowest' | undefined;
				const energy = typeof args.energy === 'number' ? args.energy : undefined;
				const pieces = typeof args.pieces === 'number' ? args.pieces : undefined;
				const matrixQuadrant = args.matrixQuadrant as 'q1' | 'q2' | 'q3' | 'q4' | undefined;
				const domainTags = Array.isArray(args.domainTags) ? args.domainTags.map(String) : undefined;
				const linkedNotes = Array.isArray(args.linkedNotes) ? args.linkedNotes.map(String) : undefined;

				const proposal: ActionProposal = {
					id: `action-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
					type: 'create_task',
					description: t('preview.createIn', { title: taskTitle, path: targetPath }),
					selected: true,
					targetPath,
					taskTitle,
					dueDate,
					startDate,
					priority,
					energy,
					pieces,
					matrixQuadrant,
					domainTags,
					linkedNotes
				};

				return {
					output: `Proposition de tâche enregistrée : "${taskTitle}" dans "${targetPath}".`,
					actionProposals: [proposal]
				};
			}

			case 'propose_update_task': {
				const targetPath = normalizePath(str(args.filePath));
				const lineNumber = Number(args.lineNumber || 1);
				const newDueDate = optStr(args.newDueDate);
				const newPriority = args.newPriority as 'highest' | 'high' | 'medium' | 'normal' | 'low' | 'lowest' | undefined;
				const newEnergy = typeof args.newEnergy === 'number' ? args.newEnergy : undefined;
				const newMatrixQuadrant = args.newMatrixQuadrant as 'q1' | 'q2' | 'q3' | 'q4' | undefined;
				const newStatus = optStr(args.newStatus);

				// Valeurs actuelles de la tâche, pour que l'aperçu montre un vrai avant → après
				const current = await this.readTaskAt(targetPath, lineNumber);

				const proposal: ActionProposal = {
					id: `action-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
					type: 'update_task',
					description: t('tool.updateTask', { line: lineNumber, path: targetPath }),
					selected: true,
					targetPath,
					lineNumber,
					taskTitle: current?.title,
					newStatus,
					newDueDate,
					newPriority,
					newEnergy,
					newMatrixQuadrant,
					diff: current ? {
						taskTitle: current.title,
						filePath: targetPath,
						lineNumber,
						oldDueDate: current.dueDate ?? null,
						oldQuadrant: current.quadrant ?? null,
						oldPriority: current.priority ?? null,
						oldEnergy: current.energy ?? null,
						oldStatus: current.status ?? null
					} : undefined
				};

				return {
					output: `Proposition de modification de tâche enregistrée (ligne ${lineNumber}).`,
					actionProposals: [proposal]
				};
			}

			case 'propose_decompose_task': {
				const targetPath = normalizePath(str(args.filePath));
				const parentLineNumber = Number(args.parentLineNumber || 1);
				const subtaskStrings = Array.isArray(args.subtasks) ? args.subtasks.map(String) : [];

				const subtasks = subtaskStrings
					.map(title => ({ title: TaskMutator.cleanTaskPrefix(title) }))
					.filter(st => st.title.length > 0);

				const proposal: ActionProposal = {
					id: `action-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
					type: 'decompose_task',
					description: t('tool.breakDown', { line: parentLineNumber, count: subtasks.length }),
					selected: true,
					targetPath,
					parentLineNumber,
					subtasks
				};

				return {
					output: `Proposition de décomposition enregistrée (${subtasks.length} sous-tâches).`,
					actionProposals: [proposal]
				};
			}

			case 'propose_link_notes': {
				const targetPath = normalizePath(str(args.sourceFilePath));
				const targetNoteName = str(args.targetNoteName);
				const contextExplanation = optStr(args.contextExplanation);

				const proposal: ActionProposal = {
					id: `action-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
					type: 'link_notes',
					description: t('tool.link', { path: targetPath, target: targetNoteName }),
					selected: true,
					targetPath,
					targetNoteName,
					contextExplanation
				};

				return {
					output: `Proposition de liaison avec "[[${targetNoteName}]]" enregistrée.`,
					actionProposals: [proposal]
				};
			}

			case 'propose_move_note': {
				const targetPath = normalizePath(str(args.sourceFilePath));
				const destinationFolder = normalizePath(str(args.destinationFolder));

				const proposal: ActionProposal = {
					id: `action-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
					type: 'move_note',
					description: t('tool.move', { path: targetPath, folder: destinationFolder }),
					selected: true,
					targetPath,
					destinationFolder
				};

				return {
					output: `Proposition de déplacement vers "${destinationFolder}" enregistrée.`,
					actionProposals: [proposal]
				};
			}

			case 'propose_create_calendar_event': {
				const title = str(args.title) || 'Nouvel événement';
				const startDate = str(args.startDate) || localYmd();
				const startTime = optStr(args.startTime);
				const endDate = optStr(args.endDate);
				const endTime = optStr(args.endTime);
				const description = optStr(args.description);
				const location = optStr(args.location);
				const calendarId = optStr(args.calendarId) ?? (this.settings?.defaultCalendarId || 'primary');

				const timeLabel = startTime ? ` à ${startTime}${endTime ? `-${endTime}` : ''}` : ' (toute la journée)';
				const proposal: ActionProposal = {
					id: `action-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
					type: 'create_calendar_event',
					description: t('tool.calCreate', { title, date: startDate }) + (startTime ? t('tool.calAt', { time: endTime ? `${startTime}-${endTime}` : startTime }) : t('tool.calAllDay')),
					selected: true,
					targetPath: 'Google Calendar',
					title,
					startDate,
					startTime,
					endDate,
					endTime,
					eventDescription: description,
					location,
					calendarId
				};

				return {
					output: `Proposition de création d'événement dans l'agenda Google enregistrée : "${title}" le ${startDate}${timeLabel}.`,
					actionProposals: [proposal]
				};
			}

			case 'propose_update_calendar_event': {
				const eventId = str(args.eventId);
				const title = optStr(args.title);
				const startDate = optStr(args.startDate);
				const startTime = optStr(args.startTime);
				const endDate = optStr(args.endDate);
				const endTime = optStr(args.endTime);
				const description = optStr(args.description);
				const location = optStr(args.location);
				const calendarId = optStr(args.calendarId) ?? (this.settings?.defaultCalendarId || 'primary');

				const proposal: ActionProposal = {
					id: `action-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
					type: 'update_calendar_event',
					description: t('tool.calUpdate', { title: title || eventId }),
					selected: true,
					targetPath: 'Google Calendar',
					eventId,
					title,
					startDate,
					startTime,
					endDate,
					endTime,
					eventDescription: description,
					location,
					calendarId
				};

				return {
					output: `Proposition de mise à jour de l'événement "${title || eventId}" enregistrée.`,
					actionProposals: [proposal]
				};
			}

			// --- Outils d'Interaction Workspace & Commandes Obsidian ---
			case 'open_note': {
				const filePath = str(args.filePath);
				const newLeaf = Boolean(args.newLeaf);
				const lineNumber = typeof args.lineNumber === 'number' ? args.lineNumber : undefined;

				const opened = await this.vaultContext.openNoteInWorkspace(filePath, { newLeaf, lineNumber });
				if (opened) {
					return {
						output: `Note "${filePath}" ouverte avec succès dans l'espace de travail Obsidian${lineNumber ? ` (ligne ${lineNumber})` : ''}${newLeaf ? ' (nouvel onglet)' : ''}.`
					};
				} else {
					return {
						output: `Impossible d'ouvrir la note : fichier introuvable ou inaccessible pour "${filePath}".`
					};
				}
			}

			case 'search_commands': {
				const query = optStr(args.query);
				const limit = typeof args.limit === 'number' ? args.limit : 30;

				const cmds = this.vaultContext.searchObsidianCommands(query, limit);
				if (cmds.length === 0) {
					return {
						output: `Aucune commande Obsidian trouvée${query ? ` pour "${query}"` : ''}.`
					};
				}
				const lines = cmds.map(c => `- **${c.name}** (ID: \`${c.id}\`)`);
				return {
					output: `Commandes Obsidian trouvées (${cmds.length}) :\n${lines.join('\n')}`
				};
			}

			case 'execute_command': {
				const commandId = str(args.commandId);
				if (!commandId) {
					return { output: 'Erreur: Identifiant ou nom de commande non spécifié.' };
				}

				const res = this.vaultContext.executeObsidianCommand(commandId);
				if (res.success) {
					return {
						output: `Commande "${res.commandName || commandId}" exécutée avec succès dans Obsidian.`
					};
				} else {
					return {
						output: `Échec de l'exécution de la commande "${commandId}" : ${res.error || 'Commande introuvable ou inactive.'}`
					};
				}
			}

			case 'propose_open_note': {
				const filePath = str(args.filePath);
				const newLeaf = Boolean(args.newLeaf);
				const lineNumber = typeof args.lineNumber === 'number' ? args.lineNumber : undefined;

				const proposal: ActionProposal = {
					id: `action-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
					type: 'open_note',
					description: t(newLeaf ? 'tool.openNoteTab' : 'tool.openNote', { path: filePath }),
					selected: true,
					targetPath: filePath,
					newLeaf,
					lineNumber
				};

				return {
					output: `Proposition d'ouverture enregistrée pour "[[${filePath}]]".`,
					actionProposals: [proposal]
				};
			}

			case 'propose_execute_command': {
				const commandId = str(args.commandId);

				const proposal: ActionProposal = {
					id: `action-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
					type: 'execute_command',
					description: t('tool.runCommand', { id: commandId }),
					selected: true,
					targetPath: commandId,
					commandId
				};

				return {
					output: `Proposition d'exécution de commande enregistrée pour "${commandId}".`,
					actionProposals: [proposal]
				};
			}

			default:
				return { output: `Outil inconnu : "${name}".` };
		}
	}
}
