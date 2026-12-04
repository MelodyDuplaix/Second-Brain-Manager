/**
 * Rapprochement d'une ligne de réponse du chat avec le titre d'une tâche du coffre.
 *
 * - `vault` : la ligne est comparée à toutes les tâches du coffre ; seuls des titres
 *   quasi identiques correspondent (sinon « 4. Idée D » devenait « Idée d'article… »).
 * - `attached` : tâches renvoyées par l'assistant pour cette réponse ; on tolère une
 *   reformulation (mots en plus, ordre différent).
 */
export type TaskMatchMode = 'vault' | 'attached';

const STOP_WORDS = new Set([
	'le', 'la', 'les', 'de', 'du', 'des', 'un', 'une', 'a', 'à', 'au', 'aux', 'pour', 'dans', 'en', 'par',
	'sur', 'et', 'ou', 'ce', 'cette', 'ces', 'mon', 'ma', 'mes', 'ton', 'ta', 'tes', 'son', 'sa', 'ses',
	'avec', 'qui', 'que', 'est', 'il', 'elle', 'on', 'nous', 'vous',
	'the', 'of', 'in', 'to', 'for', 'with', 'on', 'at', 'from', 'by', 'about', 'and', 'or'
]);

/** Texte comparable : sans lien, tag, date, énergie, numéro de liste ni ponctuation. */
export function normalizeTaskText(text: string): string {
	return text
		.toLowerCase()
		.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
		.replace(/\[\[([^\]]+)\]\]/g, '$1')
		.replace(/#[\p{L}\p{N}_/-]+/gu, ' ')
		.replace(/📅\s*\S+|⚡\s*\S+|⏳\s*\S+|🛫\s*\S+|✅\s*\S+|\(énergie\s*:[^)]+\)/giu, ' ')
		.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')
		.replace(/^\s*\[[ xX/-]\]\s*/, '')
		.replace(/[^\p{L}\p{N}]+/gu, ' ')
		.trim();
}

function significantWords(text: string): string[] {
	return text.split(/\s+/).filter(w => w.length >= 2 && !STOP_WORDS.has(w) && !/^\d+$/.test(w));
}

/** Même tâche, avec au plus quelques mots en plus autour (métadonnées, précision). */
function strictMatch(wordsA: string[], wordsB: string[]): boolean {
	const setB = new Set(wordsB);
	const common = new Set(wordsA.filter(w => setB.has(w))).size;
	return common >= 2 && common / setB.size >= 0.8 && common / new Set(wordsA).size >= 0.6;
}

export function isTaskMatch(text: string, title: string, mode: TaskMatchMode = 'vault'): boolean {
	const a = normalizeTaskText(text);
	const b = normalizeTaskText(title);
	if (!a || !b) return false;
	if (a === b) return true;

	const wordsA = significantWords(a);
	const wordsB = significantWords(b);
	if (wordsA.length === 0 || wordsB.length === 0) return false;

	// Long paragraphe explicatif : ce n'est pas une ligne de tâche
	if (wordsA.length > 25 && wordsA.length > wordsB.length * 3) return false;

	if (mode === 'vault') {
		if (strictMatch(wordsA, wordsB)) return true;
		// Tâche citée sans ses liens (« … [[Idées vrac]] » dans le coffre)
		const withoutLinks = normalizeTaskText(title.replace(/\[\[[^\]]*\]\]/g, ' '));
		if (withoutLinks === a) return true;
		const wordsC = significantWords(withoutLinks);
		return withoutLinks !== b && wordsC.length >= 2 && strictMatch(wordsA, wordsC);
	}

	// Tâches renvoyées par l'assistant : inclusion sur des mots entiers, ou reformulation proche
	const setB = new Set(wordsB);
	const common = new Set(wordsA.filter(w => setB.has(w))).size;
	const coverTitle = common / setB.size;
	const shorter = a.length <= b.length ? a : b;
	const longer = shorter === a ? b : a;
	if (significantWords(shorter).length >= 2 && ` ${longer} `.includes(` ${shorter} `)) return true;
	return common >= 1 && (coverTitle >= 0.6 || (common >= 2 && coverTitle >= 0.5));
}
