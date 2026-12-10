import type { App, TFile, WorkspaceLeaf } from 'obsidian';

/**
 * Parties d'Obsidian absentes de l'API publique, utilisées en lecture par le plugin :
 * réglages des notes quotidiennes, plugins installés, palette de commandes, onglet des réglages.
 * Chaque accès est facultatif : l'absence d'un élément ne doit jamais faire échouer le plugin.
 */
/** Partie de Templater utilisée : exécution d'un modèle et dossier des modèles. */
export interface TemplaterPlugin {
	templater?: {
		overwrite_file_commands?: (file: TFile) => Promise<void>;
		parse_template?: (config: { target_file: TFile; run_mode: number }, content: string) => Promise<string>;
	};
	settings?: { templates_folder?: string; template_folder?: string };
}

export interface ObsidianCommand {
	id: string;
	name: string;
}

interface InternalPlugin {
	enabled?: boolean;
	instance?: { options?: Record<string, unknown> };
}

interface AppInternals {
	internalPlugins?: {
		plugins?: Record<string, InternalPlugin | undefined>;
		getPluginById?: (id: string) => InternalPlugin | null | undefined;
	};
	plugins?: {
		plugins?: Record<string, unknown>;
		enabledPlugins?: Set<string>;
	};
	commands?: {
		commands?: Record<string, ObsidianCommand>;
		executeCommandById?: (id: string) => boolean;
	};
	setting?: {
		open?: () => void;
		openTabById?: (id: string) => unknown;
	};
}

function internals(app: App): AppInternals {
	return app as unknown as AppInternals;
}

/** Options du plugin cœur indiqué (ex. « daily-notes »), s'il est activé. */
export function corePluginOptions(app: App, id: string): Record<string, unknown> | undefined {
	const plugin = internals(app).internalPlugins?.plugins?.[id] ?? internals(app).internalPlugins?.getPluginById?.(id) ?? undefined;
	return plugin?.instance?.options;
}

/** Instance d'un plugin communautaire installé (ex. « templater-obsidian »), typée par l'appelant. */
export function communityPlugin<T = unknown>(app: App, id: string): T | undefined {
	return internals(app).plugins?.plugins?.[id] as T | undefined;
}

/** Vrai si le plugin communautaire est activé. */
export function isCommunityPluginEnabled(app: App, id: string): boolean {
	const p = internals(app).plugins;
	return !!(p?.enabledPlugins?.has(id) || p?.plugins?.[id]);
}

/** Commandes enregistrées dans la palette. */
export function listCommands(app: App): ObsidianCommand[] {
	return Object.values(internals(app).commands?.commands ?? {});
}

/** Exécute une commande de la palette ; faux si elle n'existe pas. */
export function executeCommand(app: App, id: string): boolean {
	return internals(app).commands?.executeCommandById?.(id) ?? false;
}

/** Ouvre les réglages d'Obsidian sur l'onglet indiqué (celui du plugin par défaut). */
export function openSettingsTab(app: App, tabId: string): void {
	const setting = internals(app).setting;
	setting?.open?.();
	setting?.openTabById?.(tabId);
}

/** Nombre d'occurrences de chaque tag du coffre (« #tag » → n). */
export function vaultTagCounts(app: App): Record<string, number> {
	const cache = app.metadataCache as unknown as { getTags?: () => Record<string, number> };
	return cache.getTags?.() ?? {};
}

/** Vrai si l'onglet est dans la zone principale (et non dans une barre latérale). */
export function isInRootSplit(app: App, leaf: WorkspaceLeaf): boolean {
	return typeof leaf.getRoot === 'function' && leaf.getRoot() === app.workspace.rootSplit;
}
