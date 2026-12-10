/**
 * Modification ciblée du contenu d'une note : remplacement d'une section, d'un passage, ou du corps entier.
 * Fonctions pures, partagées par la proposition (aperçu) et l'exécution (écriture).
 */

export interface NoteEditTarget {
	/** Titre de la section dont le contenu est remplacé (sans les #). */
	section?: string;
	/** Passage exact à remplacer. */
	find?: string;
}

export interface LocatedEdit {
	from: number;
	to: number;
	/** Ce qui est remplacé. */
	previous: string;
}

export type LocateResult = LocatedEdit | { error: string };

const HEADING = /^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/;

/** Fin du frontmatter YAML (0 sans frontmatter). */
export function bodyStart(content: string): number {
	const m = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
	return m ? m[0].length : 0;
}

function normalizeTitle(title: string): string {
	return title.replace(/^#+\s*/, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

interface HeadingLine {
	level: number;
	title: string;
	lineStart: number;
	lineEnd: number;
}

function headings(content: string): HeadingLine[] {
	const result: HeadingLine[] = [];
	let pos = 0;
	let inFence = false;
	for (const line of content.split('\n')) {
		const lineEnd = pos + line.length;
		const text = line.replace(/\r$/, '');
		if (/^\s*(```|~~~)/.test(text)) inFence = !inFence;
		const m = inFence ? null : HEADING.exec(text);
		if (m) result.push({ level: m[1].length, title: m[2], lineStart: pos, lineEnd });
		pos = lineEnd + 1;
	}
	return result;
}

/**
 * Contenu d'une section : de la ligne suivant son titre jusqu'au titre suivant de même niveau ou plus haut.
 * Le titre est reconnu quel que soit son niveau (# ou ##…), sans tenir compte de la casse.
 */
export function findSection(content: string, section: string): { headingEnd: number; from: number; to: number } | null {
	const wanted = normalizeTitle(section);
	if (!wanted) return null;
	const all = headings(content);
	const idx = all.findIndex(h => normalizeTitle(h.title) === wanted);
	if (idx === -1) return null;
	const h = all[idx];
	const next = all.slice(idx + 1).find(o => o.level <= h.level);
	const from = Math.min(content.length, h.lineEnd + 1);
	return { headingEnd: h.lineEnd, from, to: next ? next.lineStart : content.length };
}

/**
 * Forme comparable d'un texte : espaces d'alignement des tableaux retirés, suites d'espaces réduites,
 * traits des lignes de séparation ramenés à trois. Garde, pour chaque caractère, sa position d'origine.
 */
function looseForm(text: string): { chars: string; map: number[] } {
	let chars = '';
	const map: number[] = [];
	let i = 0;
	while (i < text.length) {
		const c = text[i];
		if (c === ' ' || c === '\t') {
			let j = i;
			while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j++;
			const prev = chars[chars.length - 1];
			const next = text[j];
			if (prev !== '|' && next !== '|' && prev !== '\n' && next !== '\n' && prev !== undefined && next !== undefined) {
				chars += ' ';
				map.push(i);
			}
			i = j;
			continue;
		}
		if (c === '-' && text.startsWith('---', i)) {
			let j = i;
			while (j < text.length && text[j] === '-') j++;
			chars += '---';
			map.push(i, i + 1, j - 1);
			i = j;
			continue;
		}
		if (c === '\r') { i++; continue; }
		chars += c;
		map.push(i);
		i++;
	}
	map.push(text.length);
	return { chars, map };
}

/** Position d'un passage : exacte d'abord, puis tolérante aux espaces d'alignement (tableaux compactés). */
export function findPassage(content: string, find: string): { from: number; to: number } | { error: string } {
	const exact = content.indexOf(find);
	if (exact !== -1) {
		if (content.indexOf(find, exact + 1) !== -1) return { error: 'le passage à remplacer apparaît plusieurs fois dans la note : donne un extrait plus long' };
		return { from: exact, to: exact + find.length };
	}
	const hay = looseForm(content);
	const needle = looseForm(find.trim()).chars;
	if (!needle) return { error: 'le passage à remplacer est vide' };
	const at = hay.chars.indexOf(needle);
	if (at === -1) return { error: 'le passage à remplacer est introuvable dans la note' };
	if (hay.chars.indexOf(needle, at + 1) !== -1) return { error: 'le passage à remplacer apparaît plusieurs fois dans la note : donne un extrait plus long' };
	const from = hay.map[at];
	const last = hay.map[at + needle.length - 1];
	return { from, to: last + 1 };
}

/** Partie de la note à remplacer : passage, sinon section, sinon tout le corps (frontmatter conservé). */
export function locateEdit(content: string, target: NoteEditTarget): LocateResult {
	if (target.find && target.find.trim()) {
		const found = findPassage(content, target.find);
		if ('error' in found) return found;
		return { ...found, previous: content.slice(found.from, found.to) };
	}
	if (target.section && target.section.trim()) {
		const sec = findSection(content, target.section);
		if (!sec) return { error: `la section « ${target.section} » est introuvable dans la note` };
		return { from: sec.from, to: sec.to, previous: content.slice(sec.from, sec.to) };
	}
	const from = bodyStart(content);
	return { from, to: content.length, previous: content.slice(from) };
}

/** Applique le remplacement ; une section garde une ligne vide avant la section suivante. */
export function applyEdit(content: string, target: NoteEditTarget, replacement: string): string | { error: string } {
	const loc = locateEdit(content, target);
	if ('error' in loc) return loc;
	let text = replacement;
	const isSection = !(target.find && target.find.trim()) && !!(target.section && target.section.trim());
	if (isSection) {
		text = `\n${replacement.replace(/^\n+/, '').replace(/\s+$/, '')}\n`;
		if (loc.to < content.length) text += '\n';
	}
	return content.slice(0, loc.from) + text + content.slice(loc.to);
}

/** Ajoute du texte sous une section (créée en fin de note si absente), ou en fin de note. */
export function appendToSection(content: string, entryText: string, section?: string): string {
	if (section && section.trim()) {
		const sec = findSection(content, section);
		if (sec) {
			const body = content.slice(sec.from, sec.to).replace(/\s+$/, '');
			const before = content.slice(0, sec.from);
			const after = content.slice(sec.to);
			return `${before}${body ? `${body}\n` : '\n'}${entryText}\n${after ? `\n${after}` : ''}`;
		}
		return `${content.trim()}\n\n## ${section.replace(/^#+\s*/, '').trim()}\n${entryText}\n`;
	}
	return `${content.trim()}\n\n${entryText}\n`;
}
