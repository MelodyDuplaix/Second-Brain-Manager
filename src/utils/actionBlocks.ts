import { JsonUtils } from './jsonUtils';

/* ==========================================================================
   Lecture des actions proposées par l'IA dans un bloc ```json:actions.
   Tolère les écarts courants des modèles : réponse coupée avant la fin,
   action seule hors tableau, objet enveloppe { actions: [...] }, guillemets
   non échappés dans un texte, bloc ```json au lieu de ```json:actions.
   Un bloc d'actions illisible est retiré du texte (jamais affiché brut).
   ========================================================================== */

export type RawAction = Record<string, unknown> & { type: string };

export interface ActionBlocksResult {
	/** Texte sans les blocs d'actions (ni leur titre isolé) */
	cleanText: string;
	actions: RawAction[];
	/** Blocs d'actions trouvés mais impossibles à lire */
	unreadable: number;
}

const ACTION_LABELS = new Set(['json:actions', 'json-actions', 'actions', 'json:action']);

/** Bloc de code : ```étiquette, contenu, puis ``` ou fin du texte (réponse coupée). */
const FENCE_RE = /```[ \t]*([\w:-]*)[^\n]*\n([\s\S]*?)(?:```|$)/g;

/**
 * Retire le titre laissé seul juste avant un bloc d'actions (« ### Actions proposées »,
 * « **Modifications :** », « Voici les actions : »), sans toucher à une phrase ordinaire.
 */
function stripOrphanHeading(before: string): string {
	const m = before.match(/(^|\n)([^\n]*)\s*$/);
	if (!m || m.index === undefined) return before;
	const line = m[2].trim();
	const keyword = /\b(actions?|modifications?)\b/i.test(line);
	const headingLike = /^(#{1,6}\s|\*\*)/.test(line) || /:\s*(\*\*)?$/.test(line);
	if (line && line.length <= 70 && keyword && headingLike) return `${before.slice(0, m.index)}\n`;
	return before;
}

/**
 * Échappe les guillemets internes à une chaîne : un " n'est fermant que s'il est suivi
 * (aux espaces près) de , } ] ou : .
 */
export function repairInnerQuotes(json: string): string {
	let out = '';
	let inString = false;
	for (let i = 0; i < json.length; i++) {
		const c = json[i];
		if (inString && c === '\\') {
			out += c + (json[i + 1] ?? '');
			i++;
			continue;
		}
		if (c === '"') {
			if (!inString) {
				inString = true;
				out += c;
				continue;
			}
			const rest = json.slice(i + 1).match(/^\s*(.)/);
			const next = rest ? rest[1] : '';
			if (!next || ',}]:'.includes(next)) {
				inString = false;
				out += c;
			} else {
				out += '\\"';
			}
			continue;
		}
		out += c;
	}
	return out;
}

/** Tableau coupé en cours de route : garde les objets complets et referme le tableau. */
export function salvageTruncatedArray(json: string): string | null {
	const text = json.trim();
	if (!text.startsWith('[')) return null;
	let depth = 0;
	let inString = false;
	let lastComplete = -1;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (inString) {
			if (c === '\\') i++;
			else if (c === '"') inString = false;
			continue;
		}
		if (c === '"') inString = true;
		else if (c === '{' || c === '[') depth++;
		else if (c === '}' || c === ']') {
			depth--;
			if (depth === 1 && c === '}') lastComplete = i + 1;
		}
	}
	return lastComplete > 0 ? `${text.slice(0, lastComplete)}]` : null;
}

function toActions(parsed: unknown): RawAction[] | null {
	const list = Array.isArray(parsed)
		? parsed
		: parsed && typeof parsed === 'object' && Array.isArray((parsed as { actions?: unknown }).actions)
			? (parsed as { actions: unknown[] }).actions
			: parsed && typeof parsed === 'object' && typeof (parsed as { type?: unknown }).type === 'string'
				? [parsed]
				: null;
	if (!list) return null;
	return list.filter((a): a is RawAction => Boolean(a) && typeof a === 'object' && typeof (a as { type?: unknown }).type === 'string');
}

/** Lit le contenu d'un bloc d'actions, avec réparations successives ; null si illisible. */
export function parseActionsJson(body: string): RawAction[] | null {
	const text = body.trim();
	if (!text) return null;
	const attempts: Array<() => string | null> = [
		() => text,
		() => repairInnerQuotes(text),
		() => salvageTruncatedArray(text),
		() => {
			const repaired = repairInnerQuotes(text);
			return salvageTruncatedArray(repaired);
		}
	];
	for (const attempt of attempts) {
		const candidate = attempt();
		if (!candidate) continue;
		const actions = toActions(JsonUtils.safeParseJson(candidate));
		if (actions) return actions;
	}
	return null;
}

/** Le contenu d'un bloc ```json ressemble-t-il à des actions ? */
function looksLikeActions(body: string): boolean {
	const t = body.trim();
	return /^[[{]/.test(t) && /"type"\s*:/.test(t);
}

export function extractActionBlocks(text: string): ActionBlocksResult {
	const source = text || '';
	const actions: RawAction[] = [];
	let unreadable = 0;
	let cleanText = '';
	let last = 0;
	let found = false;

	for (const m of source.matchAll(FENCE_RE)) {
		const label = (m[1] || '').toLowerCase();
		const body = m[2] || '';
		const isAction = ACTION_LABELS.has(label) || ((label === 'json' || label === '') && looksLikeActions(body));
		if (!isAction) continue;
		found = true;
		const parsed = parseActionsJson(body);
		if (parsed) actions.push(...parsed);
		else unreadable++;
		const before = stripOrphanHeading(source.slice(last, m.index));
		cleanText += before;
		last = (m.index ?? 0) + m[0].length;
	}

	if (found) {
		cleanText += source.slice(last);
	} else {
		// Repli : JSON brut sans bloc de code, en fin de réponse
		cleanText = source;
		for (const block of JsonUtils.extractJsonBlocks(source)) {
			if (block.fullMatchText.startsWith('```')) continue;
			const parsed = toActions(JsonUtils.safeParseJson(block.jsonText));
			if (!parsed?.length) continue;
			actions.push(...parsed);
			cleanText = cleanText.replace(block.fullMatchText, '');
		}
	}

	return {
		cleanText: cleanText.replace(/\n{3,}/g, '\n\n').trim(),
		actions,
		unreadable
	};
}

/** Texte affiché pendant la génération : tout ce qui précède le bloc d'actions. */
export function visibleWhileStreaming(text: string): string {
	const idx = text.search(/```[ \t]*(?:json:actions|json-actions|actions)\b|```[ \t]*json[ \t]*\r?\n\s*[[{]/i);
	return (idx === -1 ? text : stripOrphanHeading(text.slice(0, idx))).trimEnd();
}
