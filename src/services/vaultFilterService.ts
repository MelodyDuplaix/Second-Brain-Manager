import { toText } from '../utils/text';
import { App, normalizePath, TFile } from 'obsidian';
import { ObsidianTask } from '../models/task';
import { SecondBrainSettings } from '../main';

export interface ParsedFilters {
	excludedFolders: string[];
	excludedFiles: string[];
	excludedTags: string[];
	excludedProperties: Array<{ key: string; value?: string }>;
}

export class VaultFilterService {
	private app: App;
	private settings: SecondBrainSettings;
	private temporaryIncludedFolders: Set<string> = new Set();

	constructor(app: App, settings: SecondBrainSettings) {
		this.app = app;
		this.settings = settings;
	}

	/**
	 * Découpe une chaîne en liste d'éléments nettoyés (séparateurs: virgules, points-virgules, retours à la ligne).
	 */
	/**
	 * Configure les dossiers exclus à inclure temporairement (ex: dans une session de chat).
	 */
	public setTemporaryIncludedFolders(folders: string[]): void {
		this.temporaryIncludedFolders = new Set(
			folders.map(f => normalizePath(f).toLowerCase())
		);
	}

	/**
	 * Ajoute un dossier exclu à la liste des inclusions temporaires.
	 */
	public addTemporaryIncludedFolder(folder: string): void {
		if (!folder) return;
		this.temporaryIncludedFolders.add(normalizePath(folder).toLowerCase());
	}

	/**
	 * Retire un dossier exclu des inclusions temporaires.
	 */
	public removeTemporaryIncludedFolder(folder: string): void {
		if (!folder) return;
		this.temporaryIncludedFolders.delete(normalizePath(folder).toLowerCase());
	}

	/**
	 * Retourne la liste des dossiers exclus temporairement inclus.
	 */
	public getTemporaryIncludedFolders(): string[] {
		return Array.from(this.temporaryIncludedFolders);
	}

	/**
	 * Réinitialise la liste des dossiers temporairement inclus.
	 */
	public clearTemporaryIncludedFolders(): void {
		this.temporaryIncludedFolders.clear();
	}

	/**
	 * Vérifie si un chemin de dossier ou fichier fait partie des dossiers temporairement inclus.
	 */
	public isFolderTemporarilyIncluded(folderOrFilePath: string): boolean {
		if (!folderOrFilePath || this.temporaryIncludedFolders.size === 0) return false;
		const norm = normalizePath(folderOrFilePath).toLowerCase();
		for (const included of this.temporaryIncludedFolders) {
			if (!included) continue;
			if (norm === included || norm.startsWith(included + '/') || norm.startsWith(included + '\\')) {
				return true;
			}
			const segments = norm.split('/');
			if (segments.some(seg => seg === included)) {
				return true;
			}
		}
		return false;
	}

	public static parseList(raw?: string): string[] {
		if (!raw || typeof raw !== 'string') return [];
		return raw
			.split(/[\n,;]+/)
			.map(s => s.trim())
			.filter(s => s.length > 0);
	}

	/**
	 * Découpe une chaîne de propriétés en paires clé / valeur ou clés seules.
	 * Ex: "private, publish: false, secret: true, no-ai"
	 */
	public static parseProperties(raw?: string): Array<{ key: string; value?: string }> {
		const items = this.parseList(raw);
		const props: Array<{ key: string; value?: string }> = [];
		for (const item of items) {
			const colonIndex = item.indexOf(':');
			if (colonIndex !== -1) {
				const key = item.slice(0, colonIndex).trim().toLowerCase();
				const val = item.slice(colonIndex + 1).trim().toLowerCase();
				if (key) {
					props.push({ key, value: val });
				}
			} else {
				props.push({ key: item.toLowerCase() });
			}
		}
		return props;
	}

	/**
	 * Renvoie la configuration des 4 filtres sous forme normalisée.
	 */
	public getParsedFilters(): ParsedFilters {
		return {
			excludedFolders: VaultFilterService.parseList(this.settings.excludedFolders).map(f => normalizePath(f).toLowerCase()),
			excludedFiles: VaultFilterService.parseList(this.settings.excludedFiles),
			excludedTags: VaultFilterService.parseList(this.settings.excludedTags).map(t => t.replace(/^#/, '').toLowerCase()),
			excludedProperties: VaultFilterService.parseProperties(this.settings.excludedProperties)
		};
	}

	/**
	 * Indique si au moins une règle d'exclusion est active.
	 */
	public hasActiveFilters(): boolean {
		const f = this.getParsedFilters();
		return f.excludedFolders.length > 0 || f.excludedFiles.length > 0 || f.excludedTags.length > 0 || f.excludedProperties.length > 0;
	}

	/**
	 * Vérifie si un chemin de dossier ou fichier correspond à la liste des dossiers exclus.
	 */
	public isFolderExcluded(folderOrFilePath: string): boolean {
		if (this.isFolderTemporarilyIncluded(folderOrFilePath)) return false;
		if (!folderOrFilePath) return false;
		const norm = normalizePath(folderOrFilePath).toLowerCase();
		const filters = this.getParsedFilters();
		if (filters.excludedFolders.length === 0) return false;

		for (const excluded of filters.excludedFolders) {
			if (!excluded) continue;
			// 1. Correspondance exacte ou préfixe de dossier
			if (norm === excluded || norm.startsWith(excluded + '/') || norm.startsWith(excluded + '\\')) {
				return true;
			}
			// 2. Vérification par segments de dossiers
			const segments = norm.split('/');
			if (segments.some(seg => seg === excluded)) {
				return true;
			}
		}
		return false;
	}

	/**
	 * Vérifie si un nom de fichier ou chemin correspond aux motifs de fichiers exclus (supporte les wildcards * et ?).
	 */
	public isFileNameExcluded(filePathOrName: string): boolean {
		if (!filePathOrName) return false;
		const norm = normalizePath(filePathOrName);
		const baseName = norm.split('/').pop() || norm;
		const baseWithoutMd = baseName.replace(/\.md$/i, '');
		const lowerBase = baseName.toLowerCase();
		const lowerBaseNoMd = baseWithoutMd.toLowerCase();
		const lowerPath = norm.toLowerCase();

		const filters = this.getParsedFilters();
		if (filters.excludedFiles.length === 0) return false;

		for (const pattern of filters.excludedFiles) {
			if (!pattern) continue;
			const cleanPattern = pattern.trim();
			const lowerPattern = cleanPattern.toLowerCase();
			const patternNoMd = lowerPattern.replace(/\.md$/i, '');

			// Match exact sur basename ou chemin
			if (lowerBase === lowerPattern || lowerBaseNoMd === patternNoMd || lowerPath === lowerPattern) {
				return true;
			}

			// Match avec jokers / wildcards (* ou ?)
			if (cleanPattern.includes('*') || cleanPattern.includes('?')) {
				const regexStr = '^' + cleanPattern
					.replace(/[.+^${}()|[\]\\]/g, '\\$&')
					.replace(/\*/g, '.*')
					.replace(/\?/g, '.') + '$';
				try {
					const regex = new RegExp(regexStr, 'i');
					if (regex.test(baseName) || regex.test(baseWithoutMd) || regex.test(norm)) {
						return true;
					}
				} catch {
					// En cas d'expression invalide, ignorer
				}
			}
		}
		return false;
	}

	/**
	 * Vérifie si une liste de tags contient l'un des tags exclus (supporte les tags hiérarchiques).
	 */
	public isTagExcluded(tags: string[]): boolean {
		if (!tags || tags.length === 0) return false;
		const filters = this.getParsedFilters();
		if (filters.excludedTags.length === 0) return false;

		for (const rawTag of tags) {
			const tag = rawTag.replace(/^#/, '').toLowerCase().trim();
			for (const excluded of filters.excludedTags) {
				if (!excluded) continue;
				// Match exact ou tag parent hiérarchique (ex: excluded 'prive' match '#prive' et '#prive/sante')
				if (tag === excluded || tag.startsWith(excluded + '/')) {
					return true;
				}
			}
		}
		return false;
	}

	/**
	 * Vérifie si les propriétés YAML du frontmatter contiennent l'une des propriétés exclues.
	 */
	public isPropertyExcluded(frontmatter: Record<string, unknown> | undefined | null): boolean {
		if (!frontmatter || typeof frontmatter !== 'object') return false;
		const filters = this.getParsedFilters();
		if (filters.excludedProperties.length === 0) return false;

		for (const { key, value } of filters.excludedProperties) {
			// Recherche insensible à la casse de la clé
			const fmKey = Object.keys(frontmatter).find(k => k.toLowerCase().trim() === key);
			if (fmKey !== undefined) {
				const fmVal = frontmatter[fmKey];
				if (value === undefined) {
					// Clé seule : exclue si la propriété est présente et truthy
					if (fmVal !== false && fmVal !== null && fmVal !== undefined && fmVal !== '' && fmVal !== 'false') {
						return true;
					}
				} else {
					// Clé-valeur : compare la valeur
					const fmValStr = String(fmVal).toLowerCase().trim();
					if (fmValStr === value || (Array.isArray(fmVal) && fmVal.map(v => String(v).toLowerCase().trim()).includes(value))) {
						return true;
					}
				}
			}
		}
		return false;
	}

	/**
	 * Extrait les métadonnées (frontmatter et tags) d'un fichier soit via metadataCache soit par parsing du contenu.
	 */
	public getFileMetadata(file: TFile, content?: string): { frontmatter?: Record<string, unknown>; tags: string[] } {
		let frontmatter: Record<string, unknown> | undefined;
		const tags: string[] = [];

		// 1. Essai via metadataCache natif d'Obsidian
		if (this.app && this.app.metadataCache && typeof this.app.metadataCache.getFileCache === 'function') {
			try {
				const cache = this.app.metadataCache.getFileCache(file);
				if (cache) {
					if (cache.frontmatter) {
						frontmatter = cache.frontmatter;
						if (cache.frontmatter.tags) {
							if (Array.isArray(cache.frontmatter.tags)) {
								tags.push(...cache.frontmatter.tags.map(t => String(t)));
							} else if (typeof cache.frontmatter.tags === 'string') {
								tags.push(...cache.frontmatter.tags.split(/[\s,]+/));
							}
						}
						if (cache.frontmatter.tag) {
							if (Array.isArray(cache.frontmatter.tag)) {
								tags.push(...cache.frontmatter.tag.map(t => String(t)));
							} else if (typeof cache.frontmatter.tag === 'string') {
								tags.push(...cache.frontmatter.tag.split(/[\s,]+/));
							}
						}
					}
					if (cache.tags && Array.isArray(cache.tags)) {
						tags.push(...cache.tags.map(t => t.tag));
					}
				}
			} catch {
				// ignore
			}
		}

		// 2. Parsing du contenu si nécessaire (ex: si pas de cache ou si content fourni)
		if (content) {
			// Extraction frontmatter YAML : ^---\r?\n([\s\S]*?)\r?\n---
			const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
			if (fmMatch && !frontmatter) {
				frontmatter = {};
				const fmLines = fmMatch[1].split('\n');
				for (const line of fmLines) {
					const colonIdx = line.indexOf(':');
					if (colonIdx !== -1) {
						const k = line.slice(0, colonIdx).trim();
						let v = line.slice(colonIdx + 1).trim();
						// Nettoyage guillemets
						v = v.replace(/^["']/, '').replace(/["']$/, '');
						if (v === 'true') frontmatter[k] = true;
						else if (v === 'false') frontmatter[k] = false;
						else frontmatter[k] = v;

						// Si c'est un champ tags ou tag dans le frontmatter
						if (k.toLowerCase() === 'tags' || k.toLowerCase() === 'tag') {
							const rawTags = v.replace(/^\[/, '').replace(/\]$/, '').split(/[\s,]+/);
							tags.push(...rawTags.filter(t => t.length > 0));
						}
					}
				}
			}

			// Extraction des tags inline : #tag
			const inlineTags = content.match(/#([\p{L}\p{N}_/-]+)/gu) || [];
			tags.push(...inlineTags);
		}

		return { frontmatter, tags };
	}

	/**
	 * Vérifie de façon exhaustive si un fichier TFile est exclu (Dossier, Nom, Tags, Propriétés).
	 */
	public isFileExcluded(file: TFile, content?: string): boolean {
		if (!file) return false;

		// 1. Filtre dossier
		if (this.isFolderExcluded(file.path)) {
			return true;
		}

		// 2. Filtre nom de fichier
		if (this.isFileNameExcluded(file.path) || this.isFileNameExcluded(file.basename)) {
			return true;
		}

		// Si aucun filtre de tag ou propriété n'est configuré, gain de performance
		const filters = this.getParsedFilters();
		if (filters.excludedTags.length === 0 && filters.excludedProperties.length === 0) {
			return false;
		}

		// 3. Métadonnées (Tags et Propriétés)
		const { frontmatter, tags } = this.getFileMetadata(file, content);

		if (this.isTagExcluded(tags)) {
			return true;
		}

		if (this.isPropertyExcluded(frontmatter)) {
			return true;
		}

		return false;
	}

	/**
	 * Vérifie si une tâche est exclue (par dossier hôte, nom de fichier hôte, tags de tâche ou métadonnées de note).
	 */
	public isTaskExcluded(task: ObsidianTask, fileContent?: string): boolean {
		if (!task) return false;

		// 1. Filtre par le dossier du fichier
		if (task.filePath && this.isFolderExcluded(task.filePath)) {
			return true;
		}

		// 2. Filtre par le nom du fichier
		if (task.filePath && this.isFileNameExcluded(task.filePath)) {
			return true;
		}

		// 3. Filtre par les tags de la tâche
		if (this.hasExcludedTaskTag(task)) {
			return true;
		}

		// 4. Si la tâche appartient à un fichier, vérifie si le fichier hôte a des tags/propriétés exclus
		if (task.filePath && this.app?.vault) {
			const file = (typeof this.app.vault.getFileByPath === 'function' ? this.app.vault.getFileByPath(task.filePath) : null)
				|| (typeof this.app.vault.getAbstractFileByPath === 'function' ? this.app.vault.getAbstractFileByPath(task.filePath) : null);
			if (file instanceof TFile) {
				return this.isFileExcluded(file, fileContent);
			}
		}

		return false;
	}

	/** Tags d'une tâche : ses tags de domaine et ceux écrits sur sa ligne. */
	private taskTags(task: ObsidianTask): string[] {
		const tags: string[] = [];
		if (task.domainTags && Array.isArray(task.domainTags)) {
			tags.push(...task.domainTags);
		}
		if (task.rawText) {
			tags.push(...(task.rawText.match(/#([\p{L}\p{N}_/-]+)/gu) || []));
		}
		return tags;
	}

	/** La tâche porte elle-même un tag exclu (sur sa ligne ou dans ses tags). */
	public hasExcludedTaskTag(task: ObsidianTask): boolean {
		return Boolean(task) && this.isTagExcluded(this.taskTags(task));
	}

	/**
	 * Les tâches de cette note sont-elles à écarter (briefing, revue du soir) ? Un tag exclu sur la note
	 * protège son contenu, pas ses tâches : seuls le dossier, le nom de fichier et les propriétés exclues
	 * écartent toute la note. Les tâches qui portent elles-mêmes le tag restent écartées (hasExcludedTaskTag).
	 */
	public excludesTasksOf(file: TFile, content?: string): boolean {
		if (!file) return false;
		if (this.isFolderExcluded(file.path)) return true;
		if (this.isFileNameExcluded(file.path) || this.isFileNameExcluded(file.basename)) return true;
		if (this.getParsedFilters().excludedProperties.length === 0) return false;
		return this.isPropertyExcluded(this.getFileMetadata(file, content).frontmatter);
	}

	public filterFiles(files: TFile[]): TFile[] {
		if (!this.hasActiveFilters()) return files;
		return files.filter(f => !this.isFileExcluded(f));
	}

	public filterTasks(tasks: ObsidianTask[]): ObsidianTask[] {
		if (!this.hasActiveFilters()) return tasks;
		return tasks.filter(t => !this.isTaskExcluded(t));
	}

	/**
	 * Renvoie la liste normalisée des tags prioritaires configurés.
	 */
	public getPriorityTags(): string[] {
		return VaultFilterService.parseList(this.settings.priorityTags).map(t => t.replace(/^#/, '').toLowerCase());
	}

	/**
	 * Renvoie la liste normalisée des propriétés frontmatter prioritaires configurées.
	 */
	public getPriorityProperties(): Array<{ key: string; value?: string }> {
		return VaultFilterService.parseProperties(this.settings.priorityProperties);
	}

	/**
	 * Indique si des règles de priorité sont configurées.
	 */
	public hasActivePriorityRules(): boolean {
		return this.getPriorityTags().length > 0 || this.getPriorityProperties().length > 0;
	}

	/**
	 * Vérifie si un tag ou une liste de tags correspond aux tags prioritaires.
	 */
	public isTagPrioritized(tagOrTags?: string | string[]): boolean {
		if (!tagOrTags) return false;
		const priorityTags = this.getPriorityTags();
		if (priorityTags.length === 0) return false;

		const list = Array.isArray(tagOrTags) ? tagOrTags : [tagOrTags];
		for (const t of list) {
			if (!t) continue;
			const clean = t.replace(/^#/, '').trim().toLowerCase();
			for (const pTag of priorityTags) {
				if (clean === pTag || clean.startsWith(pTag + '/') || clean.startsWith(pTag + '-')) {
					return true;
				}
			}
		}
		return false;
	}

	/**
	 * Vérifie si les propriétés frontmatter correspondent aux règles prioritaires.
	 */
	public isPropertiesPrioritized(frontmatter?: Record<string, unknown>): boolean {
		if (!frontmatter || typeof frontmatter !== 'object') return false;
		const priorityProps = this.getPriorityProperties();
		if (priorityProps.length === 0) return false;

		const lowerKeys = Object.keys(frontmatter).reduce((acc, k) => {
			acc[k.toLowerCase()] = frontmatter[k];
			return acc;
		}, {} as Record<string, unknown>);

		for (const propRule of priorityProps) {
			const val = lowerKeys[propRule.key];
			if (val !== undefined && val !== null) {
				if (propRule.value === undefined) {
					return true;
				}
				const strVal = toText(val).trim().toLowerCase();
				if (strVal === propRule.value || (Array.isArray(val) && val.map(v => toText(v).trim().toLowerCase()).includes(propRule.value))) {
					return true;
				}
			}
		}
		return false;
	}

	/**
	 * Vérifie si un fichier est prioritaire (par ses tags ou son frontmatter).
	 */
	public isFilePrioritized(file: TFile, fileContent?: string): boolean {
		if (!file) return false;
		if (!this.hasActivePriorityRules()) return false;

		if (this.app?.metadataCache) {
			const cache = this.app.metadataCache.getFileCache(file);
			if (cache) {
				if (cache.frontmatter) {
					if (this.isPropertiesPrioritized(cache.frontmatter)) {
						return true;
					}
					if (cache.frontmatter.tags) {
						const tags = Array.isArray(cache.frontmatter.tags)
							? cache.frontmatter.tags
							: String(cache.frontmatter.tags).split(/[\s,]+/);
						if (this.isTagPrioritized(tags)) {
							return true;
						}
					}
				}
				if (cache.tags && cache.tags.length > 0) {
					if (this.isTagPrioritized(cache.tags.map(t => t.tag))) {
						return true;
					}
				}
			}
		}

		if (fileContent) {
			const inlineTags = fileContent.match(/#([\p{L}\p{N}_/-]+)/gu) || [];
			if (inlineTags.length > 0 && this.isTagPrioritized(inlineTags)) {
				return true;
			}
		}

		return false;
	}

	/**
	 * Vérifie si une tâche est prioritaire (par ses tags ou son fichier hôte).
	 */
	public isTaskPrioritized(task: ObsidianTask, fileContent?: string): boolean {
		if (!task) return false;
		if (!this.hasActivePriorityRules()) return false;

		const taskTags: string[] = [];
		if (task.domainTags && Array.isArray(task.domainTags)) {
			taskTags.push(...task.domainTags);
		}
		if (task.rawText) {
			const inline = task.rawText.match(/#([\p{L}\p{N}_/-]+)/gu) || [];
			taskTags.push(...inline);
		}
		if (this.isTagPrioritized(taskTags)) {
			return true;
		}

		if (task.filePath && this.app?.vault) {
			const file = (typeof this.app.vault.getFileByPath === 'function' ? this.app.vault.getFileByPath(task.filePath) : null)
				|| (typeof this.app.vault.getAbstractFileByPath === 'function' ? this.app.vault.getAbstractFileByPath(task.filePath) : null);
			if (file instanceof TFile) {
				return this.isFilePrioritized(file, fileContent);
			}
		}

		return false;
	}
}
