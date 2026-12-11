import { t } from '../i18n';
import { App, Notice, normalizePath, TFile } from 'obsidian';
import { ObsidianTask } from '../models/task';
import { TaskParser } from '../parsers/taskParser';
import { getTaskExclusionRules } from './taskExclusionService';
import { TaskMutator } from '../mutators/taskMutator';
import { LLMService } from './llmService';
import { LLMConfig, ChatMessage } from '../models/llm';
import { DailyNoteFormatter } from './dailyNoteFormatter';
import { VaultContextService } from './vaultContextService';
import { GamificationService } from './gamificationService';
import { TaskSyntaxConfig, DEFAULT_SYNTAX_CONFIG } from '../models/syntaxConfig';
import { GoogleCalendarEvent } from '../models/googleCalendar';
import { GoogleCalendarService } from './googleCalendarService';
import SecondBrainPlugin from '../main';
import { CalendarDate } from './taskCalendarService';
import {
	EVENING_SECTION_HEADER,
	MORNING_SECTION_HEADER,
	UserRhythm,
	DayContext,
	buildDelegatedSection,
	clip,
	computeDayContext,
	computeUserRhythm,
	customInstructionsBlock,
	describeDayContext,
	describeProfile,
	describeVaultConventions,
	extractDailySection,
	localDateStr,
	readProfileNote,
	sameIntent,
	sharedStyleGuidelines,
	stripGeneratedSections,
	timingLabel
} from './briefingContext';
import { BriefingPreferences, DEFAULT_BRIEFING_PREFERENCES, goalList, normalizeBriefingPreferences } from '../models/briefingPreferences';
import { normalizeBriefingMemory } from '../models/briefingMemory';
import { llmLimits } from './llmLimits';

export interface EveningVaultData {
	dateStr: string;
	formattedDate: string;
	completedTodayTasks: ObsidianTask[];
	coinsEarnedToday: number;
	unfinishedTodayTasks: ObsidianTask[];
	overdueTasks: ObsidianTask[];
	inboxNotes: string[];
	projects: string[];
	contacts: string[];
	dailyNoteContent?: string;
	calendarEvents?: GoogleCalendarEvent[];
	calendarEventsText?: string;
	customPromptInstructions?: string;
	/** Ce que le briefing du matin avait prévu (continuité matin → soir) */
	morningBriefing?: string;
	/** Tâches déjà prévues pour demain */
	tomorrowTasks?: ObsidianTask[];
	/** Tâches données par d'autres qui arrivent à échéance (fonctionnalité optionnelle) */
	delegatedTasks?: ObsidianTask[];
	rhythm?: UserRhythm | null;
	folders?: string[];
	inboxFolder?: string;
	googleConnected?: boolean;
	gamificationEnabled?: boolean;
	/** Profil, objectifs, rythme et forme souhaitée (réglages des briefings) */
	prefs?: BriefingPreferences;
	profileNote?: string;
	dayContext?: DayContext;
	/** Tâche principale choisie par le briefing de ce matin */
	morningFocus?: MorningFocus;
	/** Plan affiché ce matin (intitulés) */
	morningPlanTitles?: string[];
}

export interface MorningFocus {
	title: string;
	done: boolean;
	/** Réponse déjà donnée ce soir */
	outcome?: 'done' | 'notDone';
	/** La tâche telle qu'elle est maintenant */
	task?: ObsidianTask;
}

export class EveningReviewService {
	/**
	 * Récupère l'ensemble des données du coffre pour dresser le bilan du soir.
	 */
	public static async collectEveningData(app: App, plugin: SecondBrainPlugin): Promise<EveningVaultData> {
		const today = new Date();
		// Date locale : après minuit, toISOString() donnerait encore la veille
		const dateStr = localDateStr(today);
		const tomorrowStr = CalendarDate.addDays(dateStr, 1);

		const formattedDate = today.toLocaleDateString('fr-FR', {
			weekday: 'long',
			year: 'numeric',
			month: 'long',
			day: 'numeric'
		});
		const capitalizedDate = formattedDate.charAt(0).toUpperCase() + formattedDate.slice(1);

		const vaultContext = new VaultContextService(app, plugin.settings);
		const filterService = vaultContext.getFilterService();
		const structure = vaultContext.getVaultStructure();

		// Lecture de toutes les tâches du coffre
		const allFiles = (typeof app.vault.getMarkdownFiles === 'function') ? app.vault.getMarkdownFiles() : [];
		const files = allFiles.filter(f => !filterService.isFolderExcluded(f.path) && !filterService.isFileNameExcluded(f.path));
		const completedTodayTasks: ObsidianTask[] = [];
		const unfinishedTodayTasks: ObsidianTask[] = [];
		const overdueTasks: ObsidianTask[] = [];
		const tomorrowTasks: ObsidianTask[] = [];
		const delegatedTasks: ObsidianTask[] = [];

		// Complétions enregistrées aujourd'hui (historique du plugin)
		const completionsToday = Object.values(plugin.pluginData?.completionEvents || {})
			.filter(ev => ev?.completedAt && localDateStr(new Date(ev.completedAt)) === dateStr);
		const completedTextsToday = completionsToday.map(ev => ev.taskText || '').filter(Boolean);

		// Note quotidienne du jour (tous formats de nom pris en charge)
		const dailyRes = await vaultContext.getDailyNote(dateStr);
		const dailyFile = dailyRes.exists ? (app.vault.getFileByPath(dailyRes.path) || app.vault.getAbstractFileByPath(dailyRes.path)) : null;
		const dailyAllowed = dailyFile instanceof TFile && !filterService.isFileExcluded(dailyFile);

		const results = await Promise.all(
			files.map(async (file) => {
				try {
					const content = (typeof app.vault.cachedRead === 'function')
						? await app.vault.cachedRead(file)
						: await app.vault.read(file);
					// Un tag exclu sur la note protège son contenu, pas ses tâches (sauf celles qui portent le tag)
					if (filterService.excludesTasksOf(file, content)) {
						return [];
					}
					return TaskParser.parseAllTasks(content, file.path, plugin.settings);
				} catch {
					return [];
				}
			})
		);

		// Priorité choisie ce matin par le briefing (mémoire des briefings)
		const memory = normalizeBriefingMemory(plugin.pluginData?.briefingMemory);
		const focusRecord = memory.focus?.date === dateStr ? memory.focus : undefined;
		let morningFocus: MorningFocus | undefined;

		for (const t of getTaskExclusionRules(app, plugin.settings).filter(results.flat())) {
			if (focusRecord && t.filePath === focusRecord.filePath && t.title.trim() === focusRecord.title.trim()) {
				const done = Boolean(t.completed || t.status === 'done');
				if (!morningFocus || !done) morningFocus = { title: focusRecord.title, done, outcome: focusRecord.outcome, task: t };
			}
			if (filterService.hasExcludedTaskTag(t)) {
				continue;
			}
			if (t.completed || t.status === 'done') {
				// Sans date de complétion, une tâche cochée ne compte que si elle est dans la note du jour
				// ou dans l'historique des complétions d'aujourd'hui (sinon : toutes les anciennes tâches cochées)
				const doneToday = t.completedDate
					? t.completedDate === dateStr
					: t.filePath === dailyRes.path || completedTextsToday.some(txt => txt.includes(t.title) || sameIntent(txt, t.title));
				if (doneToday) completedTodayTasks.push(t);
			} else if (t.status !== 'cancelled' && !t.isPaused && t.status !== 'paused') {
				if (t.dueDate === dateStr || t.scheduledDate === dateStr) {
					unfinishedTodayTasks.push(t);
				} else if (t.dueDate && t.dueDate < dateStr) {
					overdueTasks.push(t);
				} else if (t.dueDate === tomorrowStr || t.scheduledDate === tomorrowStr) {
					tomorrowTasks.push(t);
				}
				if (t.person && ((t.dueDate && t.dueDate <= tomorrowStr) || (t.scheduledDate && t.scheduledDate <= tomorrowStr))) {
					delegatedTasks.push(t);
				}
			}
		}

		// Calcul des pièces gagnées aujourd'hui depuis l'historique
		const gamificationEnabled = plugin.isFeatureEnabled?.('gamification') !== false;
		let coinsEarnedToday = completionsToday.reduce((acc, ev) => acc + (Number(ev.coins) || 0), 0);
		if (gamificationEnabled && coinsEarnedToday === 0 && completedTodayTasks.length > 0) {
			coinsEarnedToday = completedTodayTasks.reduce((acc, t) => acc + (t.pieces || plugin.settings.defaultCoinsPerTask || 1), 0);
		}

		// Fichiers présents dans la boîte de réception (Inbox) non exclus
		const inboxFolder = normalizePath(plugin.settings.inboxFolder);
		const inboxNotes = files
			.filter(f => f.path.startsWith(inboxFolder) && f.basename && !filterService.isFileExcluded(f))
			.map(f => f.basename);

		// Note quotidienne du jour et plan du matin (continuité)
		const dailyNoteContent = dailyAllowed ? dailyRes.content : undefined;
		const morningBriefing = extractDailySection(dailyNoteContent, MORNING_SECTION_HEADER);

		// Lecture des événements Google Calendar du jour si configuré
		let calendarEventsText = '';
		let calendarEvents: GoogleCalendarEvent[] = [];
		const googleConnected = Boolean(plugin.settings.googleRefreshToken) && plugin.isFeatureEnabled?.('calendar') !== false;
		if (googleConnected) {
			try {
				const startOfToday = new Date(today);
				startOfToday.setHours(0, 0, 0, 0);
				const endOfToday = new Date(today);
				endOfToday.setHours(23, 59, 59, 999);

				calendarEvents = await GoogleCalendarService.getEvents(plugin.settings, {
					timeMin: startOfToday.toISOString(),
					timeMax: endOfToday.toISOString()
				});
				calendarEventsText = GoogleCalendarService.formatEventsForPrompt(
					calendarEvents,
					dateStr,
					plugin.settings
				);
			} catch (calErr) {
				console.warn('[Second Brain Manager] Erreur récupération événements Google Calendar pour la revue du soir:', calErr);
			}
		}

		const prefs = normalizeBriefingPreferences(plugin.settings.briefingPrefs);
		const profileNote = await readProfileNote(app, prefs.profileNotePath, (file, raw) => filterService.isFileExcluded(file, raw));

		return {
			dateStr,
			formattedDate: capitalizedDate,
			prefs,
			profileNote,
			dayContext: computeDayContext(prefs, today),
			completedTodayTasks,
			coinsEarnedToday,
			unfinishedTodayTasks,
			overdueTasks,
			inboxNotes,
			projects: structure.projects,
			contacts: structure.contacts,
			dailyNoteContent,
			calendarEvents,
			calendarEventsText,
			customPromptInstructions: plugin.settings.customPromptInstructions,
			morningBriefing,
			tomorrowTasks,
			delegatedTasks,
			rhythm: computeUserRhythm(plugin.pluginData?.completionEvents, dateStr),
			folders: structure.folders,
			inboxFolder: plugin.settings.inboxFolder,
			googleConnected,
			gamificationEnabled,
			morningFocus,
			morningPlanTitles: memory.plan?.date === dateStr && memory.plan.titles.length ? memory.plan.titles : undefined
		};
	}

	/**
	 * Construit le prompt système et utilisateur de la revue du soir.
	 * Seules les rubriques qui ont du contenu sont envoyées et demandées.
	 */
	public static buildEveningMessages(data: EveningVaultData, config: TaskSyntaxConfig = DEFAULT_SYNTAX_CONFIG): ChatMessage[] {
		// Étiquette d'échéance devant les tâches ouvertes : le modèle n'a pas à calculer les dates
		const formatTaskLine = (t: ObsidianTask): string => {
			const line = TaskMutator.formatTaskForPrompt(t, config);
			return t.completed || t.status === 'done' ? line : `${timingLabel(t, data.dateStr)} ${line}`;
		};
		const gamificationOn = data.gamificationEnabled !== false;
		const hasCalendar = Boolean(data.calendarEventsText && data.calendarEventsText.trim() && !data.calendarEventsText.startsWith('Aucun'));
		const googleConnected = data.googleConnected ?? hasCalendar;
		const block = (title: string, tasks: ObsidianTask[], limit: number) => tasks.length
			? `${title} :\n${tasks.slice(0, limit).map(formatTaskLine).join('\n')}${tasks.length > limit ? `\n… et ${tasks.length - limit} autre(s)` : ''}\n`
			: '';

		const completedSection = data.completedTodayTasks.length
			? block(`TACHES TERMINEES AUJOURD'HUI (${data.completedTodayTasks.length})`, data.completedTodayTasks, 25)
			: `TACHES TERMINEES AUJOURD'HUI : aucune tâche cochée aujourd'hui.\n`;
		const coinsLine = gamificationOn && data.coinsEarnedToday > 0 ? `Pieces gagnees aujourd'hui : +${data.coinsEarnedToday} pieces\n` : '';

		const morningPlan = data.morningBriefing
			? `CE QUE LE BRIEFING DE CE MATIN AVAIT PRÉVU :\n${clip(data.morningBriefing, 1500)}\n`
			: data.morningPlanTitles?.length
				? `PLAN AFFICHÉ CE MATIN : ${data.morningPlanTitles.map(t => `« ${t} »`).join(', ')}\n`
				: '';
		const focus = data.morningFocus;
		const focusDone = Boolean(focus && (focus.done || focus.outcome === 'done'));
		const focusLine = focus
			? `PRIORITÉ CHOISIE CE MATIN : « ${focus.title} » — ${focusDone ? 'faite' : 'pas faite'}${!focusDone && focus.outcome === 'notDone' ? ' (l\'utilisateur a répondu « pas encore »)' : ''}.\n`
			: '';
		const calendarSectionText = hasCalendar
			? `AGENDA DU JOUR (rendez-vous qui ont occupé la journée) :\n${data.calendarEventsText}\n`
			: '';

		const delegated = buildDelegatedSection(
			(data.delegatedTasks || []).filter(t => !data.unfinishedTodayTasks.includes(t) && !data.overdueTasks.includes(t)),
			data.contacts || [],
			formatTaskLine
		);

		const prefs = data.prefs ?? DEFAULT_BRIEFING_PREFERENCES;
		const sections = prefs.eveningSections;
		const goals = goalList(prefs);

		const inboxMode = prefs.inboxMode;
		const filing = inboxMode === 'file';
		const inboxText = data.inboxNotes.length && sections.inbox && inboxMode !== 'ignore'
			? `${filing ? 'NOTES EN BOITE DE RECEPTION' : 'NOTES EN BOITE DE RECEPTION, A TRAITER AVANT D\'ETRE RANGEES'} (${data.inboxNotes.length}) :\n${data.inboxNotes.slice(0, 20).map(n => `- [[${n}]]`).join('\n')}\n`
			: '';
		const foldersText = inboxText && filing && data.folders?.length
			? `Dossiers existants (pour ranger) : ${data.folders.slice(0, 30).join(', ')}\n`
			: '';

		const dailyNoteBody = stripGeneratedSections(data.dailyNoteContent);
		const dailyNoteSnippet = dailyNoteBody
			? `NOTE QUOTIDIENNE DU JOUR (écrite par l'utilisateur) :\n${clip(dailyNoteBody, 1500)}\n`
			: '';

		const userMessage = [
			`Voici le bilan de mon coffre pour ce ${data.formattedDate}.`,
			[morningPlan, focusLine, calendarSectionText].filter(Boolean).map(s => s.trim()).join('\n\n'),
			[
				completedSection + coinsLine,
				block(`TACHES PREVUES AUJOURD'HUI ET NON TERMINEES (${data.unfinishedTodayTasks.length})`, data.unfinishedTodayTasks, 20),
				block(`AUTRES TACHES EN RETARD (${data.overdueTasks.length})`, data.overdueTasks, 8),
				delegated.section.trim() ? `${delegated.section.trim()}\n` : '',
				block(`DEJA PREVU POUR DEMAIN (${(data.tomorrowTasks || []).length})`, data.tomorrowTasks || [], 10),
				inboxText,
				foldersText
			].filter(Boolean).map(s => s.trim()).join('\n\n'),
			dailyNoteSnippet,
			'Dresse le bilan de ma journée et aide-moi à libérer mon esprit pour ce soir.'
		].filter(s => s && s.trim()).map(s => s.trim()).join('\n\n');

		const customInstructionsSection = customInstructionsBlock(data.customPromptInstructions, prefs.eveningInstructions, 'la revue du soir');

		const agendaRules = hasCalendar
			? `\nAGENDAS : les rendez-vous de l'agenda personnel ont occupé du temps réel : tiens-en compte pour juger la journée avec justesse. Les agendas d'autres personnes ne concernent pas l'utilisateur.\n`
			: '';

		const rhythm = data.rhythm;
		const rhythmLine = rhythm && rhythm.activeDays >= 3
			? `- D'habitude, l'utilisateur termine environ ${rhythm.avgPerActiveDay.toFixed(1).replace('.', ',').replace(',0', '')} tâche(s) les jours actifs ; aujourd'hui : ${data.completedTodayTasks.length}. Situe la journée avec justesse, sans flatterie ni reproche.`
			: '';

		const hasLeftovers = data.unfinishedTodayTasks.length > 0 || data.overdueTasks.length > 0;
		const tomorrowCount = (data.tomorrowTasks || []).length;
		const tomorrowOff = data.dayContext?.tomorrowIsWorkDay === false;
		const steps = [
			`   - **Bilan de la Journée** : ce qui a avancé (tâches terminées${hasCalendar ? ', rendez-vous tenus' : ''}${gamificationOn ? ', pièces gagnées' : ''}), en reconnaissant l'effort réel.${data.morningBriefing || data.morningPlanTitles?.length ? ' Compare honnêtement avec le plan du matin : ce qui est fait, ce qui a glissé et pourquoi c\'est acceptable.' : ''}${focus ? ` Dis en une phrase où en est la priorité du matin (« ${focus.title} »)${focusDone ? ', faite' : ', pas faite : sans reproche, dis si elle doit rester en tête demain ou être découpée'}.` : ''}`,
			goals.length && sections.goals
				? `   - **Objectifs** (facultatif) : ce que la journée a fait avancer parmi ses objectifs, seulement si c'est visible dans les tâches terminées ou la note du jour.`
				: '',
			hasLeftovers && sections.triage
				? `   - **Triage des Tâches Restantes** : pour chaque tâche restante importante, une décision simple (${tomorrowOff ? 'prochain jour travaillé' : 'demain'}, plus tard, à abandonner). Un bouton « Reporter les tâches restantes à demain » existe : ne détaille pas un report qui va de soi, concentre-toi sur les vrais choix. Ne surcharge pas demain${tomorrowCount ? ` (déjà ${tomorrowCount} tâche(s) prévue(s))` : ''}.`
				: '',
			delegated.count && sections.commitments
				? `   - **Engagements envers les autres** : les tâches données par quelqu'un qui arrivent à échéance ; suggère de prévenir la personne si un délai est nécessaire.`
				: '',
			inboxText
				? filing
					? `   - **Boîte de Réception** : suggère brièvement où ranger les notes, dans les dossiers existants du coffre.`
					: `   - **Boîte de Réception** (facultatif) : si une note mérite d'être traitée demain, nomme-la avec l'action concrète qu'elle appelle. Ne propose jamais de la déplacer ni de la classer : l'utilisateur la range lui-même une fois traitée.`
				: '',
			sections.tomorrow
				? `   - **Demain en bref** : une à trois choses qui compteront ${tomorrowOff ? 'au prochain jour travaillé' : 'demain'}, parmi les tâches déjà prévues ou restantes. N'en ajoute pas de nouvelles.`
				: '',
			sections.reflection
				? `   - **Question du Soir** : une seule question ouverte, tirée de ce qui s'est réellement passé aujourd'hui (pas une question générique), pour écrire quelques lignes dans son journal.`
				: '',
			sections.closing ? `   - **Mot de Clôture** : une phrase pour fermer la journée et passer à la soirée.` : ''
		];
		const structure = `DÉROULÉ DE LA REVUE (dans cet ordre, en omettant toute partie sans contenu utile) :\n${steps.filter(Boolean).join('\n')}`;

		const systemPrompt = `Tu es "Second Brain Manager", le copilote d'organisation personnelle de l'utilisateur, à l'aise avec la méthode GTD.
Tu rédiges sa Revue du Soir : un bilan juste et apaisant de la journée, qui décharge l'esprit et prépare demain sans le surcharger.

CE QUE TU SAIS DE L'UTILISATEUR :
${[
	rhythmLine,
	data.dayContext ? describeDayContext(data.dayContext, 'evening') : '',
	describeProfile(prefs, data.profileNote),
	'- Le soir, l\'objectif est de clore la journée : pas de nouvelles résolutions ni de liste d\'efforts supplémentaires.'
].filter(Boolean).join('\n')}${customInstructionsSection}

SON COFFRE :
${describeVaultConventions({
	inboxFolder: data.inboxFolder,
	projects: data.projects,
	contacts: data.contacts,
	googleConnected,
	gamificationEnabled: gamificationOn
})}
${agendaRules}
${sharedStyleGuidelines(prefs)}

${structure}

TÂCHES CITÉES :
Pour une tâche existante, reprends son intitulé exact (sans chemin, numéro de ligne ni étiquette d'échéance) afin qu'elle reste cochable.
Ne crée pas de nouvelles tâches et n'ajoute pas de bloc json:actions : si un élément de la journée appelle vraiment une action nouvelle, mentionne-le simplement comme suggestion.`;

		return [
			{ role: 'system', content: systemPrompt },
			{ role: 'user', content: userMessage }
		];
	}

	/**
	 * Exécute la génération de la revue du soir en streaming.
	 */
	public static async generateEveningReview(
		app: App,
		plugin: SecondBrainPlugin,
		signal: AbortSignal,
		onChunk: (chunk: string, fullText: string) => void
	): Promise<{ text: string; data: EveningVaultData; allTasks: ObsidianTask[] }> {
		const data = await this.collectEveningData(app, plugin);
		const messages = this.buildEveningMessages(data, plugin.settings);

		const apiKey = await plugin.getSecretApiKey(plugin.settings.llmProvider);
		const config: LLMConfig = {
			provider: plugin.settings.llmProvider,
			endpoint: plugin.settings.llmEndpoint,
			model: plugin.settings.llmModel,
			productId: plugin.settings.infomaniakProductId,
			...llmLimits(plugin.settings),
			apiKey,
			signal
		};

		let generatedText = '';
		await LLMService.generateStreamingResponse(
			messages,
			config,
			(chunk, full) => {
				generatedText = full;
				onChunk(chunk, full);
			}
		);

		const allTasks = [
			...data.unfinishedTodayTasks,
			...data.overdueTasks,
			...(data.delegatedTasks || []),
			...(data.tomorrowTasks || []),
			...data.completedTodayTasks
		];

		return {
			text: generatedText,
			data,
			allTasks
		};
	}

	/**
	 * Enregistre ou met à jour la section Revue du soir dans la Daily Note du jour.
	 */
	public static async saveReviewToDailyNote(
		app: App,
		plugin: SecondBrainPlugin,
		reviewText: string,
		dateStr: string
	): Promise<string> {
		const vaultContext = new VaultContextService(app, plugin.settings);
		const dailyRes = await vaultContext.getDailyNote(dateStr);
		const filePath = dailyRes.path;

		const folderPath = filePath.includes('/') ? filePath.substring(0, filePath.lastIndexOf('/')) : '';
		if (folderPath) {
			const folder = app.vault.getFolderByPath(folderPath);
			if (!folder) {
				await app.vault.createFolder(folderPath);
			}
		}

		const cleanText = DailyNoteFormatter.formatForDailyNote(reviewText);
		const sectionHeader = EVENING_SECTION_HEADER;
		const sectionContent = `${sectionHeader}\n\n*Clôturé à ${new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}*\n\n${cleanText}\n`;

		const existingFile = app.vault.getFileByPath(filePath) || app.vault.getAbstractFileByPath(filePath);

		if (existingFile instanceof TFile) {
			await app.vault.process(existingFile, (content) => {
				if (content.includes(sectionHeader)) {
					const regex = new RegExp(`## 🌙 Revue du Soir & Bilan[\\s\\S]*?(?=\\n## |$)`, 'g');
					return content.replace(regex, sectionContent.trim());
				} else {
					return `${content.trim()}\n\n${sectionContent.trim()}\n`;
				}
			});
			return filePath;
		} else {
			const initialContent = `---\ndate: ${dateStr}\ntags: [journal, daily-note]\n---\n\n# Journal du ${dateStr}\n\n${sectionContent}\n## 📝 Notes & Pensées\n\n`;
			await app.vault.create(filePath, initialContent);
		}

		// Trophées de régularité : seulement quand la gamification est active
		if (plugin?.pluginData && typeof plugin.savePluginData === 'function' && plugin.isFeatureEnabled?.('gamification') !== false) {
			const newlyUnlocked = GamificationService.recordWorkflowEvent(plugin.pluginData, 'evening_review');
			await plugin.savePluginData();
			if (newlyUnlocked && newlyUnlocked.length > 0) {
				for (const b of newlyUnlocked) {
					new Notice(t('gam.newTrophy', { name: b.name, description: b.description }), 7000);
				}
			}
		}

		return filePath;
	}

	/**
	 * Reporte à demain toutes les tâches non terminées d'aujourd'hui dans leurs notes sources.
	 */
	public static async deferUnfinishedTasksToTomorrow(
		app: App,
		plugin: SecondBrainPlugin,
		tasks: ObsidianTask[]
	): Promise<number> {
		const tomorrowStr = CalendarDate.addDays(localDateStr(), 1);

		let updatedCount = 0;
		const tasksByFile = new Map<string, ObsidianTask[]>();

		for (const task of tasks) {
			if (!task.completed && task.status !== 'cancelled') {
				const list = tasksByFile.get(task.filePath) || [];
				list.push(task);
				tasksByFile.set(task.filePath, list);
			}
		}

		for (const [filePath, fileTasks] of tasksByFile.entries()) {
			const normPath = normalizePath(filePath);
			const file = app.vault.getFileByPath(normPath) || app.vault.getAbstractFileByPath(normPath);
			if (!(file instanceof TFile)) continue;

			await app.vault.process(file, (content) => {
				const lines = content.split('\n');
				for (const t of fileTasks) {
					const idx = t.lineNumber - 1;
					if (lines[idx] !== undefined) {
						lines[idx] = TaskMutator.setDueDate(lines[idx], tomorrowStr, plugin.settings);
						updatedCount++;
					}
				}
				return lines.join('\n');
			});
		}

		return updatedCount;
	}
}
