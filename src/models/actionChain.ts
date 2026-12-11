/* ==========================================================================
   Enchaînements : plusieurs étapes lancées d'un seul geste sur une note
   (actions IA, commandes d'Obsidian ou d'autres plugins, rangement).
   ========================================================================== */

export type ChainStep =
	/** Action IA du plugin (aperçu à valider, ou application directe, selon son réglage) */
	| { kind: 'action'; promptId: string }
	/** Commande d'Obsidian ou d'un plugin (ex. une macro QuickAdd), lancée sur la note ouverte */
	| { kind: 'command'; commandId: string; name?: string }
	/** Ranger la note dans un dossier ; dossier vide : demandé à chaque fois */
	| { kind: 'move'; folder: string };

export interface ActionChain {
	id: string;
	name: string;
	icon: string;
	enabled: boolean;
	showInContextMenu: boolean;
	showInCommandPalette: boolean;
	steps: ChainStep[];
}

export function createActionChain(name: string): ActionChain {
	return {
		id: `chain-${Date.now()}`,
		name,
		icon: 'list-ordered',
		enabled: true,
		showInContextMenu: true,
		showInCommandPalette: true,
		steps: []
	};
}

/** Enchaînements valides des réglages (les entrées abîmées sont écartées). */
export function normalizeChains(raw: unknown): ActionChain[] {
	if (!Array.isArray(raw)) return [];
	return raw
		.filter((c): c is ActionChain => Boolean(c) && typeof c === 'object' && typeof (c as ActionChain).id === 'string' && typeof (c as ActionChain).name === 'string')
		.map(c => ({
			id: c.id,
			name: c.name,
			icon: c.icon || 'list-ordered',
			enabled: c.enabled !== false,
			showInContextMenu: c.showInContextMenu !== false,
			showInCommandPalette: c.showInCommandPalette !== false,
			steps: (Array.isArray(c.steps) ? c.steps : []).filter(isStep)
		}));
}

function isStep(s: unknown): s is ChainStep {
	if (!s || typeof s !== 'object') return false;
	const step = s as Record<string, unknown>;
	if (step.kind === 'action') return typeof step.promptId === 'string';
	if (step.kind === 'command') return typeof step.commandId === 'string';
	if (step.kind === 'move') return typeof step.folder === 'string';
	return false;
}

/** Déplace une étape d'un cran (vers le haut : -1, vers le bas : +1). */
export function moveStep(steps: ChainStep[], index: number, delta: -1 | 1): ChainStep[] {
	const to = index + delta;
	if (index < 0 || index >= steps.length || to < 0 || to >= steps.length) return steps;
	const out = [...steps];
	[out[index], out[to]] = [out[to], out[index]];
	return out;
}
