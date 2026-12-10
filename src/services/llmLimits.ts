/**
 * Limites de taille des échanges avec le modèle : fenêtre de contexte, longueur maximale de la réponse,
 * et budget en caractères laissé au contenu des notes envoyées.
 */

/** Fenêtre de contexte par défaut (tokens) : tenue par tous les modèles récents, y compris locaux. */
export const DEFAULT_CONTEXT_WINDOW = 32768;
/** Longueur maximale par défaut d'une réponse (tokens). */
export const DEFAULT_MAX_OUTPUT_TOKENS = 8192;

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

export interface LLMLimits {
	contextWindow: number;
	maxOutputTokens: number;
}

interface LimitSettings {
	llmContextWindow?: number;
	llmMaxOutputTokens?: number;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
	const n = typeof value === 'number' ? value : Number(value);
	if (!Number.isFinite(n) || n <= 0) return fallback;
	return Math.min(max, Math.max(min, Math.round(n)));
}

/** Limites effectives : valeurs des réglages bornées, réponse toujours plus petite que la fenêtre. */
export function llmLimits(settings?: LimitSettings | null): LLMLimits {
	const contextWindow = clampInt(settings?.llmContextWindow, MIN_CONTEXT_WINDOW, MAX_CONTEXT_WINDOW, DEFAULT_CONTEXT_WINDOW);
	const maxOutputTokens = Math.min(
		clampInt(settings?.llmMaxOutputTokens, MIN_MAX_OUTPUT_TOKENS, MAX_MAX_OUTPUT_TOKENS, DEFAULT_MAX_OUTPUT_TOKENS),
		Math.floor(contextWindow / 2)
	);
	return { contextWindow, maxOutputTokens };
}

/**
 * Caractères de notes qu'une requête peut transporter : la fenêtre, moins la réponse attendue
 * et la réserve des consignes. `share` en donne une fraction (ex. 0.5 pour une source parmi d'autres).
 */
export function noteCharBudget(settings?: LimitSettings | null, share = 1): number {
	const { contextWindow, maxOutputTokens } = llmLimits(settings);
	const inputTokens = Math.max(0, contextWindow - maxOutputTokens - PROMPT_RESERVE_TOKENS);
	return Math.max(Math.floor(MIN_NOTES_CHARS * share), Math.floor(inputTokens * CHARS_PER_TOKEN * share));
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
