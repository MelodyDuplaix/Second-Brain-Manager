/**
 * Limites de taille des échanges avec le modèle : fenêtre de contexte, longueur maximale de la réponse,
 * et budget en caractères laissé au contenu des notes envoyées.
 */

/** Valeur des réglages qui laisse le plugin choisir selon le fournisseur. */
export const AUTO_LIMIT = 0;

export const MIN_CONTEXT_WINDOW = 4096;
export const MAX_CONTEXT_WINDOW = 2_000_000;
export const MIN_MAX_OUTPUT_TOKENS = 512;
export const MAX_MAX_OUTPUT_TOKENS = 131072;

/** Estimation prudente : un token vaut au moins 3 caractères de texte français ou Markdown. */
export const CHARS_PER_TOKEN = 3;
/** Tokens réservés aux consignes système, à l'historique et aux résultats d'outils. */
const PROMPT_RESERVE_TOKENS = 6000;
/** Plancher du budget des notes, même avec une petite fenêtre (ancienne limite fixe). */
const MIN_NOTES_CHARS = 6000;

interface ProviderDefaults {
	contextWindow: number;
	/** Plafond de réponse envoyé au fournisseur ; 0 : rien n'est envoyé, le fournisseur garde le sien. */
	maxOutputTokens: number;
	/** Longueur de réponse supposée pour réserver sa place quand rien n'est envoyé. */
	expectedOutputTokens: number;
}

/**
 * Valeurs « auto » : ce que les modèles courants de chaque fournisseur acceptent sans erreur.
 * Les modèles locaux restent modestes, une grande fenêtre leur coûte beaucoup de mémoire.
 */
const PROVIDER_DEFAULTS: Record<string, ProviderDefaults> = {
	gemini: { contextWindow: 1_000_000, maxOutputTokens: 65536, expectedOutputTokens: 65536 },
	openai: { contextWindow: 128_000, maxOutputTokens: 16384, expectedOutputTokens: 16384 },
	openrouter: { contextWindow: 128_000, maxOutputTokens: 0, expectedOutputTokens: 16384 },
	infomaniak: { contextWindow: 32768, maxOutputTokens: 8192, expectedOutputTokens: 8192 },
	ollama: { contextWindow: 16384, maxOutputTokens: 0, expectedOutputTokens: 4096 },
	lmstudio: { contextWindow: 16384, maxOutputTokens: 0, expectedOutputTokens: 4096 },
	'lm-studio': { contextWindow: 16384, maxOutputTokens: 0, expectedOutputTokens: 4096 },
	unsloth: { contextWindow: 16384, maxOutputTokens: 0, expectedOutputTokens: 4096 }
};
const FALLBACK_DEFAULTS: ProviderDefaults = { contextWindow: 32768, maxOutputTokens: 8192, expectedOutputTokens: 8192 };

export interface LLMLimits {
	contextWindow: number;
	/** Plafond de réponse à envoyer au fournisseur ; absent : celui du fournisseur s'applique. */
	maxOutputTokens?: number;
}

interface LimitSettings {
	llmProvider?: string;
	llmContextWindow?: number;
	llmMaxOutputTokens?: number;
}

function providerDefaults(settings?: LimitSettings | null): ProviderDefaults {
	return PROVIDER_DEFAULTS[(settings?.llmProvider ?? '').split(':')[0]] ?? FALLBACK_DEFAULTS;
}

/** Valeur fixée par l'utilisateur, bornée ; undefined pour « auto » (vide, 0 ou invalide). */
function userValue(value: unknown, min: number, max: number): number | undefined {
	const n = typeof value === 'number' ? value : Number(value);
	if (!Number.isFinite(n) || n <= 0) return undefined;
	return Math.min(max, Math.max(min, Math.round(n)));
}

/** Fenêtre et réponse retenues, et la place réservée à la réponse dans la fenêtre. */
function resolveLimits(settings?: LimitSettings | null): { contextWindow: number; maxOutputTokens: number; reservedOutput: number } {
	const defaults = providerDefaults(settings);
	const contextWindow = userValue(settings?.llmContextWindow, MIN_CONTEXT_WINDOW, MAX_CONTEXT_WINDOW) ?? defaults.contextWindow;
	const half = Math.floor(contextWindow / 2);
	const chosen = userValue(settings?.llmMaxOutputTokens, MIN_MAX_OUTPUT_TOKENS, MAX_MAX_OUTPUT_TOKENS);
	const maxOutputTokens = Math.min(chosen ?? defaults.maxOutputTokens, half);
	const reservedOutput = Math.min(maxOutputTokens || defaults.expectedOutputTokens, half);
	return { contextWindow, maxOutputTokens, reservedOutput };
}

/** Limites à transmettre au fournisseur : réglages de l'utilisateur, sinon valeurs adaptées au fournisseur. */
export function llmLimits(settings?: LimitSettings | null): LLMLimits {
	const { contextWindow, maxOutputTokens } = resolveLimits(settings);
	return maxOutputTokens ? { contextWindow, maxOutputTokens } : { contextWindow };
}

/** Valeurs « auto » du fournisseur, pour les afficher dans les réglages. */
export function autoLimits(provider: string): { contextWindow: number; maxOutputTokens: number } {
	const d = PROVIDER_DEFAULTS[provider.split(':')[0]] ?? FALLBACK_DEFAULTS;
	return { contextWindow: d.contextWindow, maxOutputTokens: d.maxOutputTokens };
}

/**
 * Caractères de notes qu'une requête peut transporter : la fenêtre, moins la réponse attendue
 * et la réserve des consignes. `share` en donne une fraction (ex. 0.5 pour une source parmi d'autres).
 */
export function noteCharBudget(settings?: LimitSettings | null, share = 1): number {
	const { contextWindow, reservedOutput } = resolveLimits(settings);
	const inputTokens = Math.max(0, contextWindow - reservedOutput - PROMPT_RESERVE_TOKENS);
	return Math.max(Math.floor(MIN_NOTES_CHARS * share), Math.floor(inputTokens * CHARS_PER_TOKEN * share));
}

/**
 * Allège un texte de note pour le modèle sans rien en perdre : les espaces qui alignent
 * les colonnes des tableaux Markdown (souvent la moitié de la note) sont retirés.
 */
export function compactForModel(text: string): string {
	if (!text.includes('|')) return text;
	return text.split('\n').map(line => {
		if (!/^\s*\|.*\|\s*$/.test(line)) return line;
		const cells = line.trim().slice(1, -1).split('|').map(c => c.trim());
		const separator = cells.every(c => /^:?-+:?$/.test(c));
		return separator
			? `|${cells.map(c => `${c.startsWith(':') ? ':' : ''}---${c.endsWith(':') ? ':' : ''}`).join('|')}|`
			: `| ${cells.join(' | ')} |`;
	}).join('\n');
}

/**
 * Répartit un budget entre plusieurs textes : les courts sont gardés entiers,
 * ce qu'ils laissent revient aux plus longs.
 */
export function allocateBudget(lengths: number[], total: number): number[] {
	const result = new Array<number>(lengths.length).fill(0);
	const order = lengths.map((len, i) => ({ len, i })).sort((a, b) => a.len - b.len);
	let remaining = Math.max(0, total);
	order.forEach(({ len, i }, k) => {
		const fair = Math.floor(remaining / (order.length - k));
		result[i] = Math.min(len, fair);
		remaining -= result[i];
	});
	return result;
}

/** Où couper un texte pour tenir en `max` caractères : de préférence juste après une fin de ligne. */
export function cutIndex(text: string, max: number): number {
	if (text.length <= max) return text.length;
	const limit = Math.max(0, Math.floor(max));
	const lastBreak = text.lastIndexOf('\n', limit - 1);
	return lastBreak >= 0 && lastBreak + 1 > limit * 0.8 ? lastBreak + 1 : limit;
}

/**
 * Coupe un texte trop long (voir `cutIndex`) et signale la coupure.
 * `marker` reçoit la position de la coupure, pour indiquer où reprendre la lecture.
 * Sans coupure, le texte est rendu tel quel.
 */
export function truncateText(text: string, max: number, marker: string | ((cut: number) => string) = '[…tronqué]'): string {
	if (text.length <= max) return text;
	const cut = cutIndex(text, max);
	const note = typeof marker === 'function' ? marker(cut) : marker;
	return `${text.slice(0, cut).replace(/\n$/, '')}\n${note}`;
}
