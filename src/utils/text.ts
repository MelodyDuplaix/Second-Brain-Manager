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

/**
 * Nettoie les liens écrits par l'IA avant l'affichage : retire les accents graves autour
 * d'un lien (`[[Claire]]`) et aplatit les liens imbriqués qu'elle produit en entourant
 * un titre de tâche qui contient déjà un lien ([[Écrire à [[Sam]]]] → Écrire à [[Sam]]),
 * et retire les cases à cocher recopiées au milieu d'une phrase.
 */
export function cleanAiMarkdown(text: string): string {
	let out = text.replace(/`(\[\[[^`\]]+\]\])`/g, '$1');
	const nested = /\[\[([^[\]]*\[\[[^[\]]+\]\][^[\]]*)\]\]/g;
	for (let i = 0; i < 3 && nested.test(out); i++) out = out.replace(nested, (_m, inner: string) => inner.replace(/^[^|[\]]*\|/, ''));
	// Case à cocher recopiée au milieu d'une phrase (« ta priorité, [ ] Payer la facture ») :
	// retirée, sauf en début de ligne de liste où c'est une vraie tâche.
	out = out.split('\n').map(line => {
		const head = /^[>\t ]*(?:[-*+]|\d+[.)])[ \t]+\[[ xX]\][ \t]/.exec(line)?.[0] ?? '';
		return head + line.slice(head.length).replace(/[ \t]\[[ xX]\][ \t](?=\S)/g, ' ');
	}).join('\n');
	return out;
}
