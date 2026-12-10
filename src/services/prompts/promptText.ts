import { toText } from '../../utils/text';
import type { FormatSpec, OutputSpec, TargetKind } from '../../models/prompt';

/**
 * Fonctions pures du pipeline des prompts : repérage de la cible dans le texte de la note,
 * calcul des modifications à appliquer et mise en forme du résultat. Tout est exprimé en
 * positions (offsets) dans la chaîne, pour servir aussi bien à l'éditeur qu'au fichier.
 */

export interface TextRange {
	from: number;
	to: number;
}

/** Cible résolue au lancement : sa position et son texte d'origine servent d'ancre. */
export interface ResolvedTarget extends TextRange {
	kind: TargetKind;
	text: string;
}

/** Modification d'une plage de texte. */
export interface TextEdit extends TextRange {
	text: string;
}

export interface Heading {
	level: number;
	text: string;
	/** Début de la ligne du titre. */
	from: number;
	/** Fin de la ligne du titre (avant le saut de ligne). */
	lineEnd: number;
}

const TASK_LINE = /^\s*(?:[-*+]|\d+[.)])\s+\[[^\]]\]/;
const LIST_LINE = /^\s*(?:[-*+]|\d+[.)])\s+/;

export function isTaskLine(line: string): boolean {
	return TASK_LINE.test(line);
}

/** Position du début du corps de la note, après le bloc de propriétés éventuel. */
export function frontmatterEnd(content: string): number {
	const m = /^---\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(content);
	return m ? m[0].length : 0;
}

/** Début et fin (hors saut de ligne) de la ligne contenant `offset`. */
export function lineBounds(content: string, offset: number): TextRange {
	const from = content.lastIndexOf('\n', Math.max(0, offset - 1)) + 1;
	const nl = content.indexOf('\n', offset);
	let to = nl === -1 ? content.length : nl;
	if (to > from && content[to - 1] === '\r') to--;
	return { from: offset === 0 ? 0 : from, to };
}

/** Titres Markdown de la note, hors blocs de code et bloc de propriétés. */
export function listHeadings(content: string): Heading[] {
	const headings: Heading[] = [];
	let pos = frontmatterEnd(content);
	let inFence = false;
	while (pos <= content.length) {
		const nl = content.indexOf('\n', pos);
		const end = nl === -1 ? content.length : nl;
		const line = content.slice(pos, end).replace(/\r$/, '');
		if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
		else if (!inFence) {
			const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
			if (m) headings.push({ level: m[1].length, text: m[2].trim(), from: pos, lineEnd: pos + line.length });
		}
		if (nl === -1) break;
		pos = nl + 1;
	}
	return headings;
}

function normalizeHeading(text: string): string {
	return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().toLowerCase();
}

/** Titre correspondant (insensible à la casse, aux accents et aux émojis). */
export function findHeading(content: string, heading: string): Heading | undefined {
	const wanted = normalizeHeading(heading.replace(/^#+\s*/, ''));
	if (!wanted) return undefined;
	return listHeadings(content).find(h => normalizeHeading(h.text) === wanted);
}

/** Fin de la section d'un titre : début du titre suivant de même niveau ou plus haut. */
export function sectionEnd(content: string, heading: Heading): number {
	const next = listHeadings(content).find(h => h.from > heading.from && h.level <= heading.level);
	return next ? next.from : content.length;
}

/** Recule avant les lignes vides finales d'une plage. */
function trimTrailingBlank(content: string, from: number, to: number): number {
	let end = to;
	while (end > from && /\s/.test(content[end - 1])) end--;
	return end;
}

function isBlank(line: string): boolean {
	return line.trim() === '';
}

/** Paragraphe (lignes non vides contiguës) autour de `offset`. */
function paragraphAt(content: string, offset: number): TextRange | null {
	const start = frontmatterEnd(content);
	let { from, to } = lineBounds(content, Math.max(offset, start));
	if (isBlank(content.slice(from, to))) return null;
	if (/^#{1,6}\s/.test(content.slice(from, to))) return { from, to };
	while (from > start) {
		const prev = lineBounds(content, from - 1);
		const text = content.slice(prev.from, prev.to);
		if (isBlank(text) || /^#{1,6}\s/.test(text) || prev.from === from) break;
		from = prev.from;
	}
	while (to < content.length) {
		const nextStart = content.indexOf('\n', to) + 1;
		if (nextStart <= 0 || nextStart >= content.length) break;
		const next = lineBounds(content, nextStart);
		const text = content.slice(next.from, next.to);
		if (isBlank(text) || /^#{1,6}\s/.test(text)) break;
		to = next.to;
	}
	return { from, to };
}

/** Section contenant `offset` : du titre au-dessus jusqu'au titre suivant de même niveau. */
function sectionAt(content: string, offset: number): TextRange | null {
	const headings = listHeadings(content);
	const above = headings.filter(h => h.from <= offset).pop();
	if (!above) {
		const start = frontmatterEnd(content);
		const first = headings[0];
		const end = trimTrailingBlank(content, start, first ? first.from : content.length);
		return end > start ? { from: start, to: end } : null;
	}
	const end = trimTrailingBlank(content, above.from, sectionEnd(content, above));
	return { from: above.from, to: end };
}

export interface EditorSnapshot {
	content: string;
	selectionFrom: number;
	selectionTo: number;
	cursor: number;
}

/** Résout une seule sorte de cible ; `null` si elle est vide à cet endroit. */
export function resolveTargetKind(snap: EditorSnapshot, kind: TargetKind): ResolvedTarget | null {
	const { content } = snap;
	let range: TextRange | null = null;
	switch (kind) {
		case 'selection':
			range = snap.selectionTo > snap.selectionFrom ? { from: snap.selectionFrom, to: snap.selectionTo } : null;
			break;
		case 'line':
			range = lineBounds(content, snap.cursor);
			break;
		case 'paragraph':
			range = paragraphAt(content, snap.cursor);
			break;
		case 'section':
			range = sectionAt(content, snap.cursor);
			break;
		case 'body': {
			const start = frontmatterEnd(content);
			range = { from: start, to: content.length };
			break;
		}
		case 'note':
			range = { from: 0, to: content.length };
			break;
		case 'none':
			return { kind, from: snap.cursor, to: snap.cursor, text: '' };
	}
	if (!range) return null;
	const text = content.slice(range.from, range.to);
	if (!text.trim()) return null;
	return { kind, from: range.from, to: range.to, text };
}

/** Première cible non vide de la chaîne de repli. */
export function resolveTarget(snap: EditorSnapshot, chain: TargetKind[]): ResolvedTarget | null {
	for (const kind of chain) {
		const resolved = resolveTargetKind(snap, kind);
		if (resolved) return resolved;
	}
	return null;
}

/**
 * Retrouve la cible dans le texte actuel : la fenêtre de résultat n'est pas bloquante, la
 * note a pu changer depuis le lancement. Renvoie la plage à jour, ou `null` si le texte
 * d'origine n'existe plus (on ne modifie alors rien plutôt que d'écraser le mauvais passage).
 */
export function locateTarget(content: string, target: ResolvedTarget): TextRange | null {
	if (target.kind === 'none') return { from: Math.min(target.from, content.length), to: Math.min(target.from, content.length) };
	if (content.slice(target.from, target.to) === target.text) return { from: target.from, to: target.to };
	if (target.kind === 'body') {
		const start = frontmatterEnd(content);
		if (content.slice(start) === target.text) return { from: start, to: content.length };
	}
	let best: number | null = null;
	let idx = content.indexOf(target.text);
	while (idx !== -1) {
		if (best === null || Math.abs(idx - target.from) < Math.abs(best - target.from)) best = idx;
		idx = content.indexOf(target.text, idx + 1);
	}
	return best === null ? null : { from: best, to: best + target.text.length };
}

/**
 * Insère un bloc à `offset` en le séparant du texte voisin par une ligne vide
 * (ou un simple saut de ligne si `tight`, pour prolonger une liste).
 */
export function blockInsertion(content: string, offset: number, block: string, tight = false): TextEdit {
	const before = content.slice(0, offset);
	const after = content.slice(offset);
	const body = block.replace(/^\n+|\n+$/g, '');
	let prefix = '';
	// Juste après le bloc de propriétés : pas de ligne vide à ajouter
	if (before.length && !(offset > 0 && offset === frontmatterEnd(content) && before.endsWith('\n'))) {
		if (!before.endsWith('\n')) prefix = tight ? '\n' : '\n\n';
		else if (!tight && !before.endsWith('\n\n')) prefix = '\n';
	}
	let suffix = '';
	if (after.length) {
		if (!after.startsWith('\n')) suffix = tight ? '\n' : '\n\n';
		else if (!tight && !after.startsWith('\n\n')) suffix = '\n';
	} else {
		suffix = '\n';
	}
	return { from: offset, to: offset, text: prefix + body + suffix };
}

function lastLine(text: string): string {
	const lines = text.replace(/\s+$/, '').split('\n');
	return lines[lines.length - 1] ?? '';
}

function firstLine(text: string): string {
	return text.replace(/^\s+/, '').split('\n')[0] ?? '';
}

/** Vrai si le bloc prolonge une liste : pas de ligne vide entre les deux. */
function continuesList(previous: string, block: string): boolean {
	return LIST_LINE.test(lastLine(previous)) && LIST_LINE.test(firstLine(block));
}

/** Ajoute le résultat à la fin de la section d'un titre, ou crée le titre en fin de note. */
export function underHeadingEdit(content: string, heading: string, block: string, level = 2): TextEdit {
	const found = findHeading(content, heading);
	if (!found) {
		const title = `${'#'.repeat(level)} ${heading.replace(/^#+\s*/, '')}`;
		return blockInsertion(content, content.length, `${title}\n${block.replace(/^\n+/, '')}`);
	}
	const end = trimTrailingBlank(content, found.lineEnd, sectionEnd(content, found));
	const sectionText = content.slice(found.lineEnd, end);
	const tight = !sectionText.trim() || continuesList(sectionText, block);
	return blockInsertion(content, end, block, tight);
}

/**
 * Calcule la modification d'une destination « dans le texte ». `cursor` est la position du
 * curseur au moment d'appliquer (pour « au curseur »). Renvoie `null` si la cible a disparu.
 */
export function computeTextEdit(content: string, spec: OutputSpec, target: ResolvedTarget, block: string, cursor: number): TextEdit | null {
	switch (spec.kind) {
		case 'replace': {
			const range = locateTarget(content, target);
			if (!range) return null;
			let text = block;
			const original = content.slice(range.from, range.to);
			if ((target.kind === 'body' || target.kind === 'note') && original.endsWith('\n') && !text.endsWith('\n')) text += '\n';
			return { from: range.from, to: range.to, text };
		}
		case 'after': {
			const range = locateTarget(content, target);
			if (!range) return null;
			const tight = target.kind === 'line' || continuesList(content.slice(range.from, range.to), block);
			let at = range.to;
			if (target.kind === 'line') at = lineBounds(content, range.to).to;
			return blockInsertion(content, at, block, tight);
		}
		case 'before': {
			const range = locateTarget(content, target);
			if (!range) return null;
			return blockInsertion(content, range.from, block);
		}
		case 'cursor': {
			const at = Math.max(0, Math.min(cursor, content.length));
			return { from: at, to: at, text: block };
		}
		case 'note-start':
			return blockInsertion(content, frontmatterEnd(content), block);
		case 'note-end':
			return blockInsertion(content, content.length, block);
		case 'under-heading':
		case 'daily-note':
			if (spec.heading) return underHeadingEdit(content, spec.heading, block);
			return blockInsertion(content, content.length, block);
		default:
			return null;
	}
}

/** Applique une modification à une chaîne. */
export function applyTextEdit(content: string, edit: TextEdit): string {
	return content.slice(0, edit.from) + edit.text + content.slice(edit.to);
}

/** Destinations qui écrivent dans le corps d'une note. */
export function isTextOutput(kind: OutputSpec['kind']): boolean {
	return ['replace', 'after', 'before', 'cursor', 'note-start', 'note-end', 'under-heading', 'daily-note', 'new-note'].includes(kind);
}

/** Habille le résultat (citation, callout) avant de l'écrire dans une note. */
export function formatBlock(result: string, format?: FormatSpec): string {
	const text = result.replace(/\s+$/, '');
	if (!format || format.kind === 'raw') return text;
	const quoted = text.split('\n').map(l => (l ? `> ${l}` : '>')).join('\n');
	if (format.kind === 'quote') return quoted;
	const type = (format.callout || 'note').trim().toLowerCase();
	const title = format.title?.trim();
	return `> [!${type}]${title ? ` ${title}` : ''}\n${quoted}`;
}

/** Retire un éventuel bloc de code englobant renvoyé par le modèle. */
export function stripCodeFence(text: string): string {
	const trimmed = text.trim();
	const m = /^```[\w-]*\n([\s\S]*?)\n?```$/.exec(trimmed);
	return (m ? m[1] : trimmed).trim();
}

/** Nom de fichier valide tiré d'un texte (première ligne, caractères interdits retirés). */
export function sanitizeFileName(text: string): string {
	const line = text.trim().split('\n')[0] ?? '';
	return line
		.replace(/^#+\s*/, '')
		.replace(/^["'«»\s]+|["'«»\s]+$/g, '')
		.replace(/[\\/:*?"<>|#^[\]]/g, ' ')
		.replace(/\s+/g, ' ')
		.replace(/[.\s]+$/, '')
		.trim()
		.slice(0, 120);
}

/** Remplace les variables `{{nom}}` connues ; les inconnues restent telles quelles. */
export function fillVariables(template: string, vars: (name: string) => string | undefined): string {
	return template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (whole, name: string) => {
		const value = vars(name.trim());
		return value === undefined ? whole : value;
	});
}

/** Noms de variables utilisés dans un modèle. */
export function variableNames(template: string): string[] {
	return Array.from(template.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g), m => m[1].trim());
}

/** Indentation à donner aux sous-tâches d'une ligne de tâche. */
export function childIndent(line: string): string {
	const parent = /^(\s*)/.exec(line)?.[1] ?? '';
	const step = parent.includes('\t') ? '\t' : (parent.length > 0 ? '  ' : '\t');
	return parent + step;
}

/* ---------- Propriétés et champs ---------- */

export type PropertyValue = string | number | boolean | string[];

const LIST_PROPERTIES = new Set(['tags', 'aliases', 'cssclasses']);
const TITLE_FIELDS = new Set(['titre', 'title', 'nom-de-la-note']);

/** Vrai si la clé de champ désigne le titre de la note (renommage). */
export function isTitleField(key: string): boolean {
	return TITLE_FIELDS.has(key.trim().toLowerCase());
}

function cleanItem(item: string, key: string): string {
	let v = item.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, '').replace(/^["'«]\s*|\s*["'»]$/g, '').trim();
	if (key.toLowerCase() === 'tags') v = v.replace(/^#/, '').replace(/\s+/g, '-');
	return v;
}

function toScalar(text: string): string | number | boolean {
	if (/^-?\d+(?:\.\d+)?$/.test(text)) return Number(text);
	if (/^(true|vrai)$/i.test(text)) return true;
	if (/^(false|faux)$/i.test(text)) return false;
	return text;
}

/**
 * Valeur de propriété tirée du texte du modèle. Une liste est produite pour les propriétés de
 * type liste (tags, alias, valeur actuelle déjà en liste, ajout) ou un texte sur plusieurs puces.
 */
export function parsePropertyValue(raw: string | string[], key: string, previous: unknown, append = false): PropertyValue {
	const items = Array.isArray(raw)
		? raw.map(String)
		: (() => {
			const text = raw.trim();
			const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
			if (lines.length > 1) return lines;
			return text.includes(',') && (append || Array.isArray(previous) || LIST_PROPERTIES.has(key.toLowerCase())) ? text.split(',') : [text];
		})();
	const cleaned = items.map(i => cleanItem(i, key)).filter(Boolean);
	const wantsList = append || Array.isArray(raw) || Array.isArray(previous) || LIST_PROPERTIES.has(key.toLowerCase()) || cleaned.length > 1;
	if (!wantsList) return toScalar(cleaned[0] ?? '');
	if (!append) return cleaned;
	const before = Array.isArray(previous) ? previous.map(toText) : (previous === undefined || previous === null || previous === '' ? [] : [toText(previous)]);
	return [...before, ...cleaned.filter(v => !before.includes(v))];
}

/** Extrait l'objet JSON d'une réponse de modèle (éventuellement entourée de texte). */
export function extractJsonObject(text: string): Record<string, unknown> | null {
	const cleaned = stripCodeFence(text);
	const start = cleaned.indexOf('{');
	const end = cleaned.lastIndexOf('}');
	if (start === -1 || end <= start) return null;
	try {
		const parsed: unknown = JSON.parse(cleaned.slice(start, end + 1));
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
	} catch {
		return null;
	}
}

/** Présente les champs renvoyés en JSON sous une forme lisible et modifiable : « clé: valeur ». */
export function fieldsToText(raw: string, fields: string[]): string {
	const obj = extractJsonObject(raw);
	if (!obj) return raw.trim();
	const keys = fields.length ? fields : Object.keys(obj);
	return keys
		.filter(k => obj[k] !== undefined && obj[k] !== null)
		.map(k => {
			const v = obj[k];
			return `${k}: ${Array.isArray(v) ? v.map(String).join(', ') : String(v)}`;
		})
		.join('\n');
}

/** Relit le texte « clé: valeur » (modifié ou non par l'utilisateur). */
export function parseFieldsText(text: string): Array<{ key: string; value: string }> {
	const json = extractJsonObject(text);
	if (json) {
		return Object.entries(json).map(([key, v]) => ({ key, value: Array.isArray(v) ? v.map(String).join(', ') : String(v) }));
	}
	const out: Array<{ key: string; value: string }> = [];
	for (const line of text.split('\n')) {
		const m = /^\s*([^:]+?)\s*:\s*(.*)$/.exec(line);
		if (m && m[1] && m[2].trim()) out.push({ key: m[1].trim(), value: m[2].trim() });
	}
	return out;
}
