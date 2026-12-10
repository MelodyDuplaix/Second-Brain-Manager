/** Valeur quelconque (frontmatter, arguments d'un modèle, réponse d'API) en texte lisible. */
export function toText(value: unknown): string {
	if (value === undefined || value === null) return '';
	if (typeof value === 'string') return value;
	if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
	try {
		return JSON.stringify(value) ?? '';
	} catch {
		return '';
	}
}

/** Erreur quelconque en instance d'`Error` (les erreurs typées comme AbortError restent intactes). */
export function toError(err: unknown): Error {
	return err instanceof Error ? err : new Error(toText(err) || 'Erreur inconnue');
}

/** Task title for display: wikilinks and markdown links reduced to their visible text. */
export function plainLinks(text: string): string {
	return text
		.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
		.replace(/\[\[([^\]]+)\]\]/g, '$1')
		.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
}
