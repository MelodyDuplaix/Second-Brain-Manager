/**
 * Repères d'un coffre pour l'IA : ses dossiers, ses notes de projet et ses fiches de personnes.
 * Chaque coffre a sa propre organisation : on lit ses dossiers et ses propriétés, jamais le titre des notes,
 * et rien n'est affirmé quand rien ne le montre.
 */

export type LandmarkKind = 'project' | 'person';

/** Mots qui désignent un dossier (ou une valeur de propriété), au singulier et au pluriel, sans accents. */
const KIND_WORDS: Record<LandmarkKind, Set<string>> = {
	project: new Set(['projet', 'projets', 'project', 'projects', 'proyecto', 'proyectos', 'projekt', 'projekte', 'progetto', 'progetti', 'projeto', 'projetos']),
	person: new Set(['personne', 'personnes', 'contact', 'contacts', 'people', 'person', 'persons', 'persona', 'personas', 'contacto', 'contactos', 'kontakt', 'kontakte', 'personen', 'persone', 'contatti', 'pessoa', 'pessoas', 'contatos', 'crm'])
};

/** Propriétés où l'on range couramment la nature d'une note. */
const KIND_PROPERTIES = new Set(['type', 'types', 'nature', 'kind', 'category', 'categories', 'categorie', 'class', 'classe', 'fileclass']);

const plain = (text: string): string => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const wordsOf = (text: string): string[] => plain(text).split(/[^\p{L}]+/u).filter(Boolean);

/** Un nom de dossier court (« 01 - Projets », « Mes contacts ») ; une phrase qui contient le mot n'en est pas un. */
function folderKind(name: string): LandmarkKind | null {
	const words = wordsOf(name);
	if (words.length === 0 || words.length > 2) return null;
	for (const kind of ['project', 'person'] as const) {
		if (words.some(w => KIND_WORDS[kind].has(w))) return kind;
	}
	return null;
}

function propertyKind(frontmatter: Record<string, unknown> | null | undefined): LandmarkKind | null {
	for (const [key, raw] of Object.entries(frontmatter ?? {})) {
		if (!KIND_PROPERTIES.has(plain(key))) continue;
		for (const value of Array.isArray(raw) ? raw as unknown[] : [raw]) {
			if (typeof value !== 'string') continue;
			// « [[Personne]] » et « #contact » valent « personne » et « contact »
			const words = wordsOf(value);
			if (words.length !== 1) continue;
			for (const kind of ['project', 'person'] as const) {
				if (KIND_WORDS[kind].has(words[0])) return kind;
			}
		}
	}
	return null;
}

const INBOX_WORDS = new Set(['inbox', 'vrac', 'reception']);

/**
 * Note encore à ranger : dans la boîte de réception réglée ou un dossier qui en porte le nom, à la racine,
 * ou laissée avec le nom par défaut d'Obsidian.
 */
export function isInboxNote(path: string, inboxFolder: string): boolean {
	const name = path.split('/').pop() ?? '';
	const folders = path.split('/').slice(0, -1).map(wordsOf);
	return folders.length === 0 || inside(path, [inboxFolder])
		|| folders.some(words => words.length <= 3 && words.some(w => INBOX_WORDS.has(w)))
		|| /^(?:sans titre|untitled)(?: \d+)?\.md$/i.test(name);
}

export interface LandmarkFolders {
	/** Dossiers choisis dans les réglages ; vide : détection */
	projects: string[];
	people: string[];
}

const inside = (path: string, folders: string[]): boolean => {
	const lower = path.toLowerCase();
	return folders.some(f => lower.startsWith(`${f.toLowerCase().replace(/^\/+|\/+$/g, '')}/`));
};

/** Nature d'une note : dossier choisi dans les réglages, sinon sa propriété, sinon le dossier le plus proche qui le dit. */
export function landmarkKind(path: string, frontmatter: Record<string, unknown> | null | undefined, folders: LandmarkFolders): LandmarkKind | null {
	if (inside(path, folders.people)) return 'person';
	if (inside(path, folders.projects)) return 'project';
	// Un réglage rempli remplace la détection pour cette nature
	const allowed = (kind: LandmarkKind | null): LandmarkKind | null =>
		kind && (kind === 'person' ? folders.people : folders.projects).length === 0 ? kind : null;
	const own = allowed(propertyKind(frontmatter));
	if (own) return own;
	const segments = path.split('/').slice(0, -1);
	for (let i = segments.length - 1; i >= 0; i--) {
		const kind = allowed(folderKind(segments[i]));
		if (kind) return kind;
	}
	return null;
}

/**
 * Dossiers du coffre avec leur nombre de notes : ceux du premier niveau, et leurs plus gros sous-dossiers.
 * « 4 Ressources (3137) : Livres (1016), Cuisine (421)… »
 */
export function folderOverview(notePaths: string[], maxTop = 20, maxChildren = 12): string[] {
	const top = new Map<string, { count: number; children: Map<string, number> }>();
	for (const path of notePaths) {
		const [first, second, ...rest] = path.split('/');
		if (second === undefined) continue;
		const entry = top.get(first) ?? { count: 0, children: new Map<string, number>() };
		entry.count++;
		if (rest.length > 0) entry.children.set(second, (entry.children.get(second) ?? 0) + 1);
		top.set(first, entry);
	}
	const bySize = (a: [string, number], b: [string, number]): number => b[1] - a[1] || a[0].localeCompare(b[0]);
	const kept = [...top].sort((a, b) => b[1].count - a[1].count).slice(0, maxTop).sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }));
	const lines = kept.map(([name, { count, children }]) => {
		const shown = [...children].sort(bySize).slice(0, maxChildren).map(([child, n]) => `${child} (${n})`).join(', ');
		return `${name} (${count})${shown ? ` : ${shown}${children.size > maxChildren ? '…' : ''}` : ''}`;
	});
	if (top.size > maxTop) lines.push(`… et ${top.size - maxTop} autres dossiers`);
	return lines;
}
