import { t } from '../i18n';
import { App, MarkdownView, Platform, TFile, TFolder, WorkspaceLeaf, normalizePath } from 'obsidian';
import { hasMoment, ymdMoment } from '../utils/moment';
import { TemplaterPlugin, communityPlugin, corePluginOptions, executeCommand, isInRootSplit, listCommands } from '../utils/obsidianInternals';

/** Ce que le plugin utilise de Templater pour appliquer un modèle à une note créée. */
import { TaskParser } from '../parsers/taskParser';
import { getTaskExclusionRules } from './taskExclusionService';
import { DynamicRegexBuilder } from '../parsers/regexBuilder';
import { ObsidianTask } from '../models/task';
import { MatrixAdapterFactory } from '../adapters/matrixAdapter';
import { SecondBrainSettings } from '../main';
import { VaultFilterService } from './vaultFilterService';
import { folderOverview, isInboxNote, landmarkKind } from './vaultLandmarks';

export interface NoteSearchResult {
	path: string;
	title: string;
	snippet: string;
	score: number;
	tags: string[];
	folder: string;
}

export interface NoteConnections {
	path: string;
	title: string;
	outgoingLinks: string[];
	backlinks: string[];
	tags: string[];
}

import { TemplateService, TemplateInfo, TemplateDetails } from './templateService';
import { compactForModel, cutIndex, noteCharBudget } from './llmLimits';
import { localYmd } from '../utils/date';

/** Part du budget de notes pour une page lue par l'outil read_note (plusieurs lectures par tour sont courantes). */
const READ_NOTE_SHARE = 0.35;

/** Noms de notes sans doublon, la plus récemment modifiée d'abord : ce sont celles dont on parle. */
function recentNames(files: TFile[]): string[] {
	const sorted = [...files].sort((a, b) => (b.stat?.mtime ?? 0) - (a.stat?.mtime ?? 0) || a.basename.localeCompare(b.basename));
	return [...new Set(sorted.map(f => f.basename))];
}

export interface VaultStructureSummary {
	folders: string[];
	/** Dossiers du premier niveau et leurs principaux sous-dossiers, avec leur nombre de notes */
	overview: string[];
	/** Notes de projet, la plus récemment modifiée d'abord */
	projects: string[];
	/** Fiches de personnes, la plus récemment modifiée d'abord */
	contacts: string[];
	inboxFiles: string[];
	templates: string[];
	totalMarkdownFiles: number;
}

/**
 * Normalise une chaîne en clé canonique alphanumérique sans accents ni ponctuation ni espaces.
 * "Note rangés/MFRB/Tâche à faire MFRB.md" -> "noterangesmfrbtacheafairemfrb"
 */
export function normalizeCanonicalKey(input: string): string {
	if (!input || typeof input !== 'string') return '';
	return input
		.replace(/^\[\[/, '')
		.replace(/\]\]$/, '')
		.replace(/\.md$/i, '')
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.toLowerCase()
		.replace(/[^a-z0-9]/g, '');
}

/**
 * Supprime les accents et diacritiques d'une chaîne tout en conservant les séparateurs.
 */
export function stripAccents(str: string): string {
	if (!str || typeof str !== 'string') return '';
	return str
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.toLowerCase()
		.trim();
}

/**
 * Vérifie de manière robuste et cross-realm si un objet est un fichier TFile.
 */
export function isTFile(file: unknown): file is TFile {
	if (!file || typeof file !== 'object') return false;
	const f = file as { path?: unknown; extension?: unknown };
	return typeof f.path === 'string' && f.extension !== undefined;
}

/** Une page du contenu d'une note lue pour le modèle. */
export interface NoteReadResult {
	path: string;
	title: string;
	content: string;
	/** Vrai si la note continue après cette page. */
	truncated: boolean;
	/** Longueur totale de la note, en caractères. */
	totalLength: number;
	/** Début de cette page, quand ce n'est pas le début de la note. */
	offset?: number;
	/** Où reprendre la lecture, si la note continue. */
	nextOffset?: number;
}

export class VaultContextService {
	private app: App;
	private settings: SecondBrainSettings;
	private filterService: VaultFilterService;

	constructor(app: App, settings: SecondBrainSettings) {
		this.app = app;
		this.settings = settings;
		this.filterService = new VaultFilterService(app, settings);
	}

	public setTemporaryIncludedFolders(folders: string[]): void {
		this.filterService.setTemporaryIncludedFolders(folders);
	}

	public addTemporaryIncludedFolder(folder: string): void {
		this.filterService.addTemporaryIncludedFolder(folder);
	}

	public removeTemporaryIncludedFolder(folder: string): void {
		this.filterService.removeTemporaryIncludedFolder(folder);
	}

	public getTemporaryIncludedFolders(): string[] {
		return this.filterService.getTemporaryIncludedFolders();
	}

	public clearTemporaryIncludedFolders(): void {
		this.filterService.clearTemporaryIncludedFolders();
	}

	public isFolderTemporarilyIncluded(folder: string): boolean {
		return this.filterService.isFolderTemporarilyIncluded(folder);
	}

	public getFilterService(): VaultFilterService {
		return this.filterService;
	}

	public getApp(): App {
		return this.app;
	}

	public getSettings(): SecondBrainSettings {
		return this.settings;
	}

	/**
	 * Résolution canonique déterministe d'un fichier dans le coffre (sans devinette ni sensibilité aux accents/casse/chemins relatifs).
	 */
	public resolveFileCanonically(
		rawPath: string,
		activeFile?: TFile | null,
		options?: { allowFuzzy?: boolean }
	): TFile | null {
		if (!rawPath || typeof rawPath !== 'string') return null;

		let clean = rawPath
			.replace(/^\[\[/, '')
			.replace(/\]\]$/, '')
			.replace(/[\r\n]+/g, ' ')
			.trim();
		clean = clean.replace(/^["']/, '').replace(/["']$/, '').trim();
		if (!clean) return null;

		const lowerClean = clean.toLowerCase();

		// 1. Si la recherche cible explicitement la note active
		if (lowerClean === 'active' || lowerClean === 'current' || lowerClean === 'note active' || lowerClean === 'cette note') {
			const active = activeFile || this.app.workspace?.getActiveFile?.();
			if (isTFile(active)) return active;
		}

		// 2. Recherche exacte directe via Vault
		const directNorm = normalizePath(clean.endsWith('.md') ? clean : `${clean}.md`);
		let file = this.app.vault.getFileByPath(directNorm) || this.app.vault.getAbstractFileByPath(directNorm);
		if (isTFile(file)) return file;

		const directWithoutExt = normalizePath(clean);
		file = this.app.vault.getFileByPath(directWithoutExt) || this.app.vault.getAbstractFileByPath(directWithoutExt);
		if (isTFile(file)) return file;

		// 3. Comparaison avec la note active
		const effectiveActive = activeFile || this.app.workspace?.getActiveFile?.();
		if (isTFile(effectiveActive)) {
			const activeKey = normalizeCanonicalKey(effectiveActive.basename);
			const queryKey = normalizeCanonicalKey(clean);
			if (activeKey === queryKey || normalizeCanonicalKey(effectiveActive.path) === queryKey) {
				return effectiveActive;
			}
		}

		// 4. Moteur de liens natif Obsidian (metadataCache)
		const baseOnly = clean.split('/').pop()?.replace(/\.md$/, '').trim() || clean;
		if (this.app.metadataCache && typeof this.app.metadataCache.getFirstLinkpathDest === 'function') {
			try {
				const dest = this.app.metadataCache.getFirstLinkpathDest(baseOnly, '');
				if (isTFile(dest)) return dest;
				const destFull = this.app.metadataCache.getFirstLinkpathDest(clean, '');
				if (isTFile(destFull)) return destFull;
			} catch {
				// ignore
			}
		}

		// 5. Index canonique (Normalisation sans accents, ponctuation, espaces)
		if (typeof this.app.vault.getMarkdownFiles === 'function') {
			const mdFiles = this.app.vault.getMarkdownFiles();
			const queryKey = normalizeCanonicalKey(clean);
			const baseKey = normalizeCanonicalKey(baseOnly);

			// Match A : Correspondance exacte clé normalisée sur le nom de fichier (basename)
			const exactBase = mdFiles.find(f => normalizeCanonicalKey(f.basename) === baseKey || normalizeCanonicalKey(f.basename) === queryKey);
			if (exactBase && isTFile(exactBase)) return exactBase;

			// Match B : Correspondance exacte clé normalisée sur le chemin complet
			const exactPath = mdFiles.find(f => normalizeCanonicalKey(f.path) === queryKey);
			if (exactPath && isTFile(exactPath)) return exactPath;

			// Match C : Fin de chemin (ex: "mfrb/tacheafairemfrb")
			const endPath = mdFiles.find(f => normalizeCanonicalKey(f.path).endsWith(queryKey));
			if (endPath && isTFile(endPath)) return endPath;

			// Match D : Intersection stricte de mots-clés entiers (Fuzzy whole-word tokens)
			// Uniquement si le mode fuzzy est autorisé (désactivé lors des créations de notes pour éviter d'écraser une note homonyme)
			if (options?.allowFuzzy !== false) {
				const queryTokens = stripAccents(clean).split(/[^a-z0-9]+/).filter(w => w.length >= 2);
				if (queryTokens.length > 0) {
					let bestFile: TFile | null = null;
					let bestScore = 0;

					for (const f of mdFiles) {
						// Utilisation de Sets de mots entiers pour interdire les faux positifs (ex: "francois" matchant "francoise")
						const baseWords = new Set(stripAccents(f.basename).split(/[^a-z0-9]+/).filter(w => w.length >= 2));
						const pathWords = new Set(stripAccents(f.path).split(/[^a-z0-9]+/).filter(w => w.length >= 2));
						let matchedTokens = 0;

						for (const token of queryTokens) {
							if (baseWords.has(token)) {
								matchedTokens += 2; // Priorité élevée si mot entier dans le nom de fichier
							} else if (pathWords.has(token)) {
								matchedTokens += 1;
							}
						}

						const maxPossible = queryTokens.length * 2;
						const score = matchedTokens / maxPossible;

						// Exigence stricte : tous les mots clés doivent matcher dans le basename ou score >= 0.85
						if (score > bestScore && ((matchedTokens >= maxPossible) || (matchedTokens >= queryTokens.length && score >= 0.85))) {
							bestScore = score;
							bestFile = f;
						}
					}

					if (bestFile) return bestFile;
				}
			}
		}

		return null;
	}

	/**
	 * Recherche textuelle et contextuelle (RAG) dans les notes du coffre avec pondération de pertinence.
	 */
	public async searchNotes(query: string, limit = 5, folderFilter?: string, tagFilter?: string): Promise<NoteSearchResult[]> {
		const files = this.app.vault.getMarkdownFiles();
		const results: NoteSearchResult[] = [];
		const lowerQuery = query.toLowerCase().trim();
		const queryWords = lowerQuery.split(/\s+/).filter(w => w.length > 1);

		const normalizedFolderFilter = folderFilter ? normalizePath(folderFilter).toLowerCase() : undefined;
		const normalizedTagFilter = tagFilter ? tagFilter.toLowerCase() : undefined;

		for (const file of files) {
			const normalizedPath = normalizePath(file.path);
			const lowerPath = normalizedPath.toLowerCase();

			// 1. Filtre de confidentialité rapide (dossier / nom)
			if (this.filterService.isFolderExcluded(normalizedPath) || this.filterService.isFileNameExcluded(normalizedPath)) {
				continue;
			}

			if (normalizedFolderFilter && !lowerPath.startsWith(normalizedFolderFilter)) {
				continue;
			}

			const content = await this.app.vault.read(file);

			// 2. Filtre de confidentialité approfondi (tags / propriétés YAML)
			if (this.filterService.isFileExcluded(file, content)) {
				continue;
			}

			const lowerContent = content.toLowerCase();

			if (normalizedTagFilter && !lowerContent.includes(normalizedTagFilter)) {
				continue;
			}

			const fileName = file.basename;
			const lowerFileName = fileName.toLowerCase();

			let score = 0;

			// Titre exact ou partiel (Pondération forte : 10x)
			if (lowerFileName === lowerQuery) {
				score += 50;
			} else if (lowerFileName.includes(lowerQuery)) {
				score += 25;
			}

			// Mots du titre (Pondération : 5x par mot)
			queryWords.forEach(w => {
				if (lowerFileName.includes(w)) score += 5;
			});

			// Tags dans le contenu (Pondération : 3x)
			queryWords.forEach(w => {
				if (lowerContent.includes(`#${w}`)) score += 3;
			});

			// Contenu texte (Pondération : 1x par occurrence)
			queryWords.forEach(w => {
				const occurrences = (lowerContent.match(new RegExp(w, 'g')) || []).length;
				score += Math.min(occurrences, 10);
			});

			if (score > 0 || !queryWords.length) {
				const tagsMatch = content.match(/#([\p{L}\p{N}_/-]+)/gu) || [];
				const tags = Array.from(new Set(tagsMatch.map(t => t.toLowerCase())));

				// Extraction d'un extrait pertinent autour de la première occurrence
				let snippet = '';
				if (queryWords.length > 0) {
					const firstIndex = lowerContent.indexOf(queryWords[0]);
					if (firstIndex !== -1) {
						const start = Math.max(0, firstIndex - 60);
						const end = Math.min(content.length, firstIndex + 140);
						snippet = (start > 0 ? '...' : '') + content.slice(start, end).replace(/\n+/g, ' ') + (end < content.length ? '...' : '');
					}
				}
				if (!snippet) {
					snippet = content.slice(0, 160).replace(/\n+/g, ' ') + (content.length > 160 ? '...' : '');
				}

				results.push({
					path: normalizedPath,
					title: fileName,
					snippet,
					score,
					tags,
					folder: file.parent ? file.parent.path : ''
				});
			}
		}

		return results.sort((a, b) => b.score - a.score).slice(0, limit);
	}

	/**
	 * Recherche ciblée de tâches dans tout le coffre avec filtres avancés.
	 */
	public async searchTasks(filter: {
		query?: string;
		status?: 'todo' | 'done' | 'in-progress' | 'cancelled' | 'paused' | 'all';
		isPaused?: boolean;
		dueBefore?: string;
		quadrant?: string;
		energyMax?: number;
		folder?: string;
		limit?: number;
	} = {}): Promise<ObsidianTask[]> {
		const files = this.app.vault.getMarkdownFiles();
		const matchedTasks: ObsidianTask[] = [];
		const limit = filter.limit || 20;

		const matrixAdapter = MatrixAdapterFactory.createAdapter(
			this.settings.matrixProvider,
			this.settings.customMatrixMapping
		);

		const normFolder = filter.folder ? normalizePath(filter.folder).toLowerCase() : undefined;
		const lowerQuery = filter.query ? filter.query.toLowerCase().trim() : undefined;

		for (const file of files) {
			const normPath = normalizePath(file.path);

			// 1. Filtre rapide de dossier / fichier exclu
			if (this.filterService.isFolderExcluded(normPath) || this.filterService.isFileNameExcluded(normPath)) {
				continue;
			}

			if (normFolder && !normPath.toLowerCase().startsWith(normFolder)) {
				continue;
			}

			const content = (typeof this.app.vault.cachedRead === 'function')
				? await this.app.vault.cachedRead(file)
				: await this.app.vault.read(file);

			// 2. Filtre de note complète par tags / frontmatter
			if (this.filterService.isFileExcluded(file, content)) {
				continue;
			}

			const tasks = getTaskExclusionRules(this.app, this.settings).filter(TaskParser.parseAllTasks(content, normPath, this.settings));

			for (const task of tasks) {
				// 3. Filtre spécifique de la tâche
				if (this.filterService.isTaskExcluded(task, content)) {
					continue;
				}

				// Par défaut, le LLM et les recherches régulières n'ingèrent JAMAIS les tâches en pause (sauf demande explicite)
				const isTaskPaused = Boolean(task.isPaused || task.status === 'paused');
				if (filter.isPaused === undefined && filter.status !== 'paused' && filter.status !== 'all') {
					if (isTaskPaused) continue;
				}

				// Filtre explicite isPaused
				if (filter.isPaused !== undefined) {
					if (isTaskPaused !== filter.isPaused) continue;
				}

				// Filtre statut
				if (filter.status && filter.status !== 'all') {
					if (filter.status === 'paused' && !isTaskPaused) continue;
					if (filter.status === 'done' && !task.completed && task.status !== 'done') continue;
					if (filter.status === 'todo' && (task.completed || task.status === 'cancelled' || isTaskPaused)) continue;
					if (filter.status === 'in-progress' && task.status !== 'in-progress' && task.status !== 'in_progress') continue;
					if (filter.status === 'cancelled' && task.status !== 'cancelled') continue;
				}

				// Filtre échéance
				if (filter.dueBefore && task.dueDate && task.dueDate > filter.dueBefore) {
					continue;
				}

				// Filtre énergie
				if (filter.energyMax !== undefined && task.energy && task.energy > filter.energyMax) {
					continue;
				}

				// Filtre matrice
				if (filter.quadrant) {
					const taskQuad = matrixAdapter.getQuadrant(task);
					if (taskQuad !== filter.quadrant.toLowerCase()) continue;
				}

				// Filtre texte
				if (lowerQuery) {
					const matchTitle = task.title.toLowerCase().includes(lowerQuery);
					const matchRaw = task.rawText.toLowerCase().includes(lowerQuery);
					const matchTags = task.domainTags && Array.isArray(task.domainTags) && task.domainTags.some(t => t.toLowerCase().includes(lowerQuery));
					if (!matchTitle && !matchRaw && !matchTags) continue;
				}

				matchedTasks.push(task);
				if (matchedTasks.length >= limit) break;
			}

			if (matchedTasks.length >= limit) break;
		}

		return matchedTasks;
	}

	/** Contenu exact d'une note, si les règles de confidentialité permettent de la lire. */
	public async readRawNote(filePath: string): Promise<{ file: TFile; content: string } | null> {
		const file = this.resolveFileCanonically(filePath);
		if (!(file instanceof TFile)) return null;

		// Filtre rapide dossier / nom
		if (this.filterService.isFolderExcluded(file.path) || this.filterService.isFileNameExcluded(file.path)) return null;

		const content = await this.app.vault.read(file);
		// Filtre complet frontmatter / tags
		if (this.filterService.isFileExcluded(file, content)) return null;
		return { file, content };
	}

	/**
	 * Lecture sécurisée du contenu d'une note, par pages quand elle dépasse le budget de contexte :
	 * `offset` reprend la lecture où la page précédente s'est arrêtée (`nextOffset`).
	 */
	public async readNote(filePath: string, maxCharacters = noteCharBudget(this.settings, READ_NOTE_SHARE), offset = 0): Promise<NoteReadResult | null> {
		const raw = await this.readRawNote(filePath);
		if (!raw) return null;
		const { file, content: rawContent } = raw;

		// Les positions (offset, nextOffset) se rapportent au texte compacté, identique d'une page à l'autre
		const fullContent = compactForModel(rawContent);
		const start = Math.min(Math.max(0, Math.floor(offset) || 0), fullContent.length);
		// Coupe en fin de ligne plutôt qu'au milieu d'une phrase
		const end = start + cutIndex(fullContent.slice(start), Math.max(1, maxCharacters));
		const truncated = end < fullContent.length;
		const page = fullContent.slice(start, end);
		const content = truncated
			? `${page}\n\n... [Suite de la note non incluse : appelle read_note avec offset ${end} pour lire la suite]`
			: page;

		return {
			path: normalizePath(file.path),
			title: file.basename,
			content,
			truncated,
			totalLength: fullContent.length,
			...(start > 0 ? { offset: start } : {}),
			...(truncated ? { nextOffset: end } : {})
		};
	}

	/**
	 * Analyse des liens entrants (backlinks) et sortants (outlinks) d'une note.
	 */
	public async getNoteConnections(filePath: string): Promise<NoteConnections | null> {
		const file = this.resolveFileCanonically(filePath);

		if (!(file instanceof TFile)) {
			return null;
		}

		if (this.filterService.isFileExcluded(file)) {
			return null;
		}

		const content = await this.app.vault.read(file);
		const baseName = file.basename;

		// 1. Liens sortants [[Nom de la note]]
		const outgoingMatches = content.match(/\[\[([^\]|#]+)(?:[|#][^\]]+)?\]\]/g) || [];
		const outgoingLinks = Array.from(new Set(outgoingMatches.map(m => {
			const clean = m.replace(/^\[\[/, '').replace(/\]\]$/, '');
			return clean.split('|')[0].split('#')[0].trim();
		})));

		// 2. Tags
		const tagsMatch = content.match(/#([\p{L}\p{N}_/-]+)/gu) || [];
		const tags = Array.from(new Set(tagsMatch.map(t => t.toLowerCase())));

		// 3. Backlinks (Recherche des autres fichiers qui pointent vers cette note)
		const backlinks: string[] = [];
		const allFiles = this.app.vault.getMarkdownFiles();
		const linkRegex = new RegExp(`\\[\\[${baseName}(?:[|#][^\\]]+)?\\]\\]`, 'i');

		for (const otherFile of allFiles) {
			if (otherFile.path === file.path) continue;
			if (this.filterService.isFileExcluded(otherFile)) continue;
			const otherContent = await this.app.vault.read(otherFile);
			if (linkRegex.test(otherContent)) {
				backlinks.push(normalizePath(otherFile.path));
			}
		}

		return {
			path: normalizePath(file.path),
			title: baseName,
			outgoingLinks,
			backlinks,
			tags
		};
	}

	/**
	 * Détecte dynamiquement la configuration des notes quotidiennes du coffre :
	 * - Vérifie le plugin Obsidian natif "Daily Notes" (daily-notes)
	 * - Vérifie le plugin communautaire "Periodic Notes" (periodic-notes)
	 * - Vérifie les réglages du plugin Second Brain Manager
	 * - Analyse les notes existantes dans le coffre pour déduire le format et le dossier réel
	 */
	public getDailyNotesConfig(): { folder: string; format: string; template?: string } {
		let folder = this.settings.dailyNotesFolder || '';
		let format = this.settings.dateFormat || 'YYYY-MM-DD';
		let template = this.settings.dailyNoteTemplatePath || '';

		// 1. Détection via plugin officiel Daily Notes d'Obsidian
		const text = (v: unknown) => (typeof v === 'string' ? v : '');
		const defaultFormat = !this.settings.dateFormat || this.settings.dateFormat === 'YYYY-MM-DD';
		const coreDaily = corePluginOptions(this.app, 'daily-notes');
		if (coreDaily) {
			if (text(coreDaily.folder) && !folder) folder = text(coreDaily.folder);
			if (text(coreDaily.format) && defaultFormat) format = text(coreDaily.format);
			if (text(coreDaily.template) && !template) template = text(coreDaily.template);
		}

		// 2. Détection via plugin Periodic Notes
		const periodicDaily = communityPlugin<{ settings?: { daily?: { enabled?: boolean; folder?: string; format?: string; template?: string } } }>(this.app, 'periodic-notes')?.settings?.daily;
		if (periodicDaily && periodicDaily.enabled) {
			if (periodicDaily.folder && !folder) folder = periodicDaily.folder;
			if (periodicDaily.format && defaultFormat) format = periodicDaily.format;
			if (periodicDaily.template && !template) template = periodicDaily.template;
		}

		if (!folder) {
			folder = '04 - Journal';
		}

		return { folder: normalizePath(folder), format, template: template ? normalizePath(template) : undefined };
	}

	/**
	 * Récupération de la note quotidienne pour une date donnée (par défaut aujourd'hui).
	 * Prend en charge tous les formats de date (YYYY-MM-DD, DD-MM-YYYY, formats personnalisés) et tous les dossiers de coffre.
	 */
	public async getDailyNote(dateStr?: string): Promise<{ path: string; exists: boolean; content?: string }> {
		const targetIso = dateStr ? (DynamicRegexBuilder.normalizeDate(dateStr) || dateStr) : localYmd();
		const config = this.getDailyNotesConfig();

		const nameVariants = new Set<string>();
		nameVariants.add(targetIso);

		let frDate = targetIso;
		const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(targetIso);
		if (isoMatch) {
			frDate = `${isoMatch[3]}-${isoMatch[2]}-${isoMatch[1]}`;
			nameVariants.add(frDate);
			nameVariants.add(`${isoMatch[1]}${isoMatch[2]}${isoMatch[3]}`);
			nameVariants.add(`${isoMatch[3]}.${isoMatch[2]}.${isoMatch[1]}`);
			nameVariants.add(`${isoMatch[1]}_${isoMatch[2]}_${isoMatch[3]}`);
		}

		try {
			if (hasMoment()) {
				const m = ymdMoment(targetIso);
				if (m.isValid()) {
					if (config.format) nameVariants.add(m.format(config.format));
					nameVariants.add(m.format('YYYY-MM-DD'));
					nameVariants.add(m.format('DD-MM-YYYY'));
				}
			}
		} catch {
			// ignore
		}

		const variantsList = Array.from(nameVariants);
		const dailyFolder = config.folder;

		// 1. Recherche dans le dossier configuré
		for (const name of variantsList) {
			const dailyPath = normalizePath(`${dailyFolder}/${name}.md`);
			const file = this.app.vault.getFileByPath(dailyPath) || this.app.vault.getAbstractFileByPath(dailyPath);
			if (file instanceof TFile) {
				const content = (typeof this.app.vault.cachedRead === 'function')
					? await this.app.vault.cachedRead(file)
					: await this.app.vault.read(file);
				return { path: dailyPath, exists: true, content };
			}
		}

		// 2. Recherche globale dans tout le coffre
		if (typeof this.app.vault.getMarkdownFiles === 'function') {
			const markdownFiles = this.app.vault.getMarkdownFiles();
			for (const f of markdownFiles) {
				if (variantsList.includes(f.basename)) {
					const content = (typeof this.app.vault.cachedRead === 'function')
						? await this.app.vault.cachedRead(f)
						: await this.app.vault.read(f);
					return { path: normalizePath(f.path), exists: true, content };
				}
			}
		}

		const defaultName = (config.format && config.format !== 'YYYY-MM-DD')
			? frDate
			: targetIso;

		return { path: normalizePath(`${dailyFolder}/${defaultName}.md`), exists: false };
	}

	/**
	 * Récupère ou crée la note quotidienne en appliquant le modèle (template) et en exécutant Templater si disponible.
	 */
	public async getOrCreateDailyNote(
		dateStr?: string,
		templatePath?: string
	): Promise<{ file: TFile | null; path: string; created: boolean; content: string }> {
		const targetIso = dateStr ? (DynamicRegexBuilder.normalizeDate(dateStr) || dateStr) : localYmd();
		const config = this.getDailyNotesConfig();

		// 1. Vérification si la note existe déjà
		const existingCheck = await this.getDailyNote(targetIso);
		if (existingCheck.exists) {
			const file = this.app.vault.getFileByPath(existingCheck.path) || this.app.vault.getAbstractFileByPath(existingCheck.path);
			if (file instanceof TFile) {
				return { file, path: existingCheck.path, created: false, content: existingCheck.content || '' };
			}
		}

		// 2. Détermination du nom de fichier cible
		let chosenName = targetIso;
		const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(targetIso);
		const frDate = isoMatch ? `${isoMatch[3]}-${isoMatch[2]}-${isoMatch[1]}` : targetIso;

		try {
			if (hasMoment()) {
				const m = ymdMoment(targetIso);
				if (m.isValid() && config.format) {
					chosenName = m.format(config.format);
				}
			} else if (config.folder.toLowerCase().includes('quotidienne') || (config.format && config.format.startsWith('DD'))) {
				chosenName = frDate;
			}
		} catch {
			chosenName = targetIso;
		}

		const dailyFolder = config.folder;
		const targetPath = normalizePath(`${dailyFolder}/${chosenName}.md`);
		// Le format peut contenir des sous-dossiers (ex. « YYYY/MM/DD-MM-YYYY ») : le nom de la note
		// est son dernier segment, les segments précédents sont des dossiers.
		const chosenBase = chosenName.split('/').pop() || chosenName;

		// Création de l'arborescence complète du dossier cible (dossier du journal + sous-dossiers du format)
		const parentFolder = targetPath.split('/').slice(0, -1).join('/');
		if (parentFolder && parentFolder !== '/' && parentFolder !== '.' && typeof this.app.vault.createFolder === 'function') {
			let current = '';
			for (const segment of parentFolder.split('/').filter(Boolean)) {
				current = current ? `${current}/${segment}` : segment;
				if (this.app.vault.getAbstractFileByPath(current)) continue;
				try {
					await this.app.vault.createFolder(current);
				} catch {
					// Dossier déjà créé entre-temps
				}
			}
		}

		let initialContent = `# Note du ${chosenBase}

`;
		let rawTemplate = '';
		const effectiveTemplatePath = templatePath || config.template;

		if (effectiveTemplatePath) {
			const normTemplate = normalizePath(effectiveTemplatePath);
			const templateFile = this.app.vault.getFileByPath(normTemplate) || this.app.vault.getAbstractFileByPath(normTemplate);
			if (templateFile instanceof TFile) {
				rawTemplate = await this.app.vault.read(templateFile);
			}
		}

		if (rawTemplate) {
			initialContent = rawTemplate;
		}

		let createdFile: TFile | null = null;
		if (typeof this.app.vault.create === 'function') {
			try {
				createdFile = await this.app.vault.create(targetPath, initialContent);
			} catch {
				const existing = this.app.vault.getFileByPath(targetPath) || this.app.vault.getAbstractFileByPath(targetPath);
				if (existing instanceof TFile) createdFile = existing;
			}
		}

		if (!createdFile) {
			const fileObj = this.app.vault.getFileByPath(targetPath) || this.app.vault.getAbstractFileByPath(targetPath);
			if (fileObj instanceof TFile) createdFile = fileObj;
		}

		// Exécution de Templater ou remplacement des placeholders
		if (createdFile) {
			const templaterPlugin = communityPlugin<TemplaterPlugin>(this.app, 'templater-obsidian');
			if (templaterPlugin && rawTemplate) {
				try {
					if (templaterPlugin.templater?.overwrite_file_commands) {
						await templaterPlugin.templater.overwrite_file_commands(createdFile);
					} else if (templaterPlugin.templater?.parse_template) {
						const parsed = await templaterPlugin.templater.parse_template({ target_file: createdFile, run_mode: 0 }, rawTemplate);
						if (parsed) {
							await this.app.vault.modify(createdFile, parsed);
						}
					}
				} catch (tpErr) {
					console.warn('[Second Brain Manager] Erreur lors de l\'exécution de Templater:', tpErr);
				}
			} else if (rawTemplate) {
				// Templater absent : rendu des placeholders par le service de modèles, qui remplit
				// {{date}} au format ISO (2026-11-13) et non avec le nom de fichier formaté.
				const parsedContent = TemplateService.renderTemplate(rawTemplate, {
					title: chosenBase,
					date: targetIso,
					folder: parentFolder
				}, this.app);

				if (parsedContent !== rawTemplate) {
					await this.app.vault.modify(createdFile, parsedContent);
				}
			}
		}

		let finalContent = initialContent;
		if (createdFile) {
			if (typeof this.app.vault.cachedRead === 'function') {
				try {
					finalContent = await this.app.vault.cachedRead(createdFile);
				} catch {
					// Fallback
				}
			} else if (typeof this.app.vault.read === 'function') {
				try {
					finalContent = await this.app.vault.read(createdFile);
				} catch {
					// Fallback
				}
			}
		}
		return { file: createdFile, path: targetPath, created: true, content: finalContent };
	}

	/**
	 * Ouvre proprement la note quotidienne dans la zone éditeur principale d'Obsidian (rootSplit),
	 * sans écraser ni fermer le briefing du matin ou d'autres vues du panneau latéral.
	 */
	public async openDailyNoteInWorkspace(dailyFile: TFile): Promise<void> {
		if (!dailyFile) return;

		// Sur mobile, activer la zone centrale replie le tiroir latéral : le briefing qui
		// vient d'être lancé disparaîtrait. La note s'ouvre alors en arrière-plan.
		const mobile = Platform.isMobile;
		const { leftSplit, rightSplit } = this.app.workspace;
		const openDrawer = mobile ? [leftSplit, rightSplit].find(split => split && !split.collapsed) : undefined;

		try {
			// 1. Vérifie si la note est déjà ouverte dans un onglet markdown existant
			const markdownLeaves = this.app.workspace.getLeavesOfType('markdown');
			for (const leaf of markdownLeaves) {
				const view = leaf.view;
				if (view instanceof MarkdownView && view.file?.path === dailyFile.path) {
					if (!mobile) this.app.workspace.setActiveLeaf(leaf, { focus: true });
					return;
				}
			}

			// 2. Recherche un onglet dans la zone centrale principale (rootSplit)
			const rootMarkdownLeaves = markdownLeaves.filter(l => isInRootSplit(this.app, l));
			const targetLeaf: WorkspaceLeaf | null = rootMarkdownLeaves[0] ?? this.app.workspace.getLeaf(false);

			if (targetLeaf && typeof targetLeaf.openFile === 'function') {
				await targetLeaf.openFile(dailyFile, { active: !mobile });
			} else if (typeof this.app.workspace.openLinkText === 'function') {
				await this.app.workspace.openLinkText(dailyFile.path, '', false);
			}
			if (openDrawer?.collapsed) openDrawer.expand();
		} catch (err) {
			console.warn('[Second Brain Manager] Erreur lors de l\'ouverture de la note quotidienne:', err);
		}
	}

	/**
	 * Synthèse de la structure du coffre pour l'agent (dossiers, projets, personnes, inbox).
	 */
	public getVaultStructure(): VaultStructureSummary {
		const allFiles = (typeof this.app.vault.getAllLoadedFiles === 'function') ? this.app.vault.getAllLoadedFiles() : [];
		const folders: string[] = [];
		const projects: TFile[] = [];
		const contacts: TFile[] = [];
		const notePaths: string[] = [];
		const landmarks = {
			projects: VaultFilterService.parseList(this.settings.projectFolders),
			people: VaultFilterService.parseList(this.settings.peopleFolders)
		};
		const inboxFiles: string[] = [];
		let totalMarkdownFiles = 0;

		const inboxFolder = normalizePath(this.settings.inboxFolder || '00 - Inbox');

		for (const f of allFiles) {
			if (f instanceof TFolder) {
				const normFolder = normalizePath(f.path);
				if (!this.filterService.isFolderExcluded(normFolder)) {
					folders.push(normFolder);
				}
			} else if (f instanceof TFile && f.extension === 'md') {
				const normPath = normalizePath(f.path);
				if (this.filterService.isFileExcluded(f)) {
					continue;
				}

				totalMarkdownFiles++;
				notePaths.push(normPath);
				const kind = landmarkKind(normPath, this.app.metadataCache?.getFileCache?.(f)?.frontmatter, landmarks);
				if (kind === 'project') projects.push(f);
				else if (kind === 'person') contacts.push(f);

				if (isInboxNote(normPath, inboxFolder)) inboxFiles.push(normPath);
			}
		}

		const templates = TemplateService.listTemplates(this.app, this.settings).map(t => t.name);

		return {
			folders: folders.sort(),
			overview: folderOverview(notePaths),
			projects: recentNames(projects),
			contacts: recentNames(contacts),
			inboxFiles: Array.from(new Set(inboxFiles)).sort(),
			templates: Array.from(new Set(templates)).sort(),
			totalMarkdownFiles
		};
	}

	/** Le coffre décrit à l'IA en quelques lignes ; une ligne sans contenu n'est pas écrite. */
	public describeVault(limit = 20): string {
		const s = this.getVaultStructure();
		const list = (items: string[] | undefined): string => `${(items ?? []).slice(0, limit).join(', ')}${(items?.length ?? 0) > limit ? '…' : ''}`;
		return [
			s.overview?.length ? `Dossiers du coffre (nombre de notes) :\n${s.overview.map(l => `- ${l}`).join('\n')}` : '',
			s.projects.length ? `Notes de projet, les plus récentes : ${list(s.projects)}` : '',
			s.contacts.length ? `Fiches de personnes, les plus récentes : ${list(s.contacts)}` : '',
			s.templates?.length ? `Modèles de note : ${list(s.templates)}` : ''
		].filter(Boolean).join('\n');
	}

	/**
	 * Ouvre une note dans l'espace de travail Obsidian avec options (nouvel onglet, ligne spécifique).
	 */
	public async openNoteInWorkspace(
		fileOrPath: TFile | string,
		options?: { newLeaf?: boolean; lineNumber?: number }
	): Promise<boolean> {
		try {
			let tfile: TFile | null = null;
			if (fileOrPath instanceof TFile) {
				tfile = fileOrPath;
			} else {
				tfile = this.resolveFileCanonically(fileOrPath);
			}

			if (!tfile || !(tfile instanceof TFile)) {
				return false;
			}

			const openInNewLeaf = options?.newLeaf ?? false;
			const openState = options?.lineNumber
				? { eState: { line: Math.max(0, options.lineNumber - 1) }, active: true }
				: { active: true };

			if (openInNewLeaf) {
				const leaf = this.app.workspace?.getLeaf ? this.app.workspace.getLeaf('tab') : null;
				if (leaf && typeof leaf.openFile === 'function') {
					await leaf.openFile(tfile, openState);
					return true;
				}
			} else {
				// Vérifie si le fichier est déjà ouvert dans un onglet existant
				const markdownLeaves = this.app.workspace?.getLeavesOfType ? this.app.workspace.getLeavesOfType('markdown') : [];
				for (const leaf of markdownLeaves) {
					const view = leaf.view;
					if (view instanceof MarkdownView && view.file?.path === tfile.path) {
						this.app.workspace.setActiveLeaf(leaf, { focus: true });
						if (options?.lineNumber) {
							view.setEphemeralState({ line: Math.max(0, options.lineNumber - 1) });
						}
						return true;
					}
				}

				const rootMarkdownLeaves = markdownLeaves.filter(l => isInRootSplit(this.app, l));
				const targetLeaf: WorkspaceLeaf | null = rootMarkdownLeaves[0] ?? (this.app.workspace?.getLeaf ? this.app.workspace.getLeaf(false) : null);

				if (targetLeaf && typeof targetLeaf.openFile === 'function') {
					await targetLeaf.openFile(tfile, openState);
					return true;
				} else if (typeof this.app.workspace?.openLinkText === 'function') {
					await this.app.workspace.openLinkText(tfile.path, '', openInNewLeaf);
					return true;
				}
			}
			return true;
		} catch (err) {
			console.warn('[Second Brain Manager] Erreur lors de l\'ouverture de la note:', err);
			return false;
		}
	}

	/**
	 * Recherche les commandes Obsidian disponibles (core + plugins) par mot-clé.
	 */
	public searchObsidianCommands(query?: string, limit = 30): Array<{ id: string; name: string }> {
		try {
			const allCmds = listCommands(this.app);
			if (!query || !query.trim()) {
				return allCmds.slice(0, limit);
			}
			const cleanQuery = query.toLowerCase().trim();
			const filtered = allCmds.filter(cmd =>
				Boolean(cmd && (
					(cmd.name && cmd.name.toLowerCase().includes(cleanQuery)) ||
					(cmd.id && cmd.id.toLowerCase().includes(cleanQuery))
				))
			);
			return filtered.slice(0, limit);
		} catch (err) {
			console.warn('[Second Brain Manager] Erreur lors de la recherche de commandes Obsidian:', err);
			return [];
		}
	}

	/**
	 * Exécute une commande Obsidian par son identifiant ou par recherche de nom.
	 */
	public executeObsidianCommand(commandIdOrName: string): { success: boolean; commandName?: string; error?: string } {
		try {
			const commands = listCommands(this.app);
			if (commands.length === 0) {
				return { success: false, error: 'Gestionnaire de commandes Obsidian indisponible.' };
			}

			// Identifiant exact, sinon recherche insensible à la casse ou par intitulé partiel
			const query = commandIdOrName.toLowerCase().trim();
			const targetCmd = commands.find(c => c.id === commandIdOrName)
				?? commands.find(c => c.name?.toLowerCase() === query || c.id?.toLowerCase() === query || c.name?.toLowerCase().includes(query));

			if (!targetCmd) {
				return { success: false, error: `Commande "${commandIdOrName}" introuvable dans Obsidian.` };
			}

			return executeCommand(this.app, targetCmd.id)
				? { success: true, commandName: targetCmd.name }
				: { success: false, error: t('vctx.cmdFailed') };
		} catch (err) {
			console.warn('[Second Brain Manager] Erreur lors de l\'exécution de la commande Obsidian:', err);
			return { success: false, error: String(err) };
		}
	}

	/**
	 * Liste les modèles et templates disponibles dans le coffre.
	 */
	public listTemplates(query?: string): TemplateInfo[] {
		return TemplateService.listTemplates(this.app, this.settings, query);
	}

	/**
	 * Lit le contenu d'un modèle et extrait ses placeholders.
	 */
	public async readTemplate(templateNameOrPath: string): Promise<TemplateDetails | null> {
		return TemplateService.readTemplate(this.app, this.settings, templateNameOrPath);
	}
}

