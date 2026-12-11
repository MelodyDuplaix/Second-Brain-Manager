import { t } from '../i18n';
import { CalendarDate } from './taskCalendarService';

/* ==========================================================================
   Boîte de réception à traiter (mode « Traiter avant de ranger ») : les notes
   les plus anciennes d'abord, chacune avec une action concrète. Calculé sans IA,
   à partir du nom et du début de la note, qui ne quittent pas le coffre.
   ========================================================================== */

/** Ce qu'est la note : une vidéo, un post, une page enregistrée, un document, une idée notée, une note. */
export type InboxKind = 'video' | 'social' | 'link' | 'document' | 'idea' | 'note';

/** Ce qu'on propose d'en faire. */
export type InboxAction = 'watch' | 'skim' | 'read' | 'complete' | 'review' | 'keepOrDelete';

export interface InboxNote {
	path: string;
	name: string;
	/** Jour d'arrivée dans la boîte (propriété de date de la note, sinon date de création du fichier) */
	created: string;
	kind: InboxKind;
	/** Note protégée (tag ou propriété exclus de l'IA) : affichée en carte, jamais envoyée à l'IA */
	private?: boolean;
	/** Lien d'origine (propriété source, sinon premier lien de la note) : « Ouvrir le post » */
	source?: string;
}

export interface InboxItem extends InboxNote {
	ageDays: number;
	action: InboxAction;
}

/** Au-delà, la vraie question est de la garder ou non. */
export const INBOX_STALE_DAYS = 30;

const VIDEO_HOSTS = /(?:youtube\.com|youtu\.be|vimeo\.com|dailymotion\.com|twitch\.tv)/i;
const SOCIAL_HOSTS = /(?:instagram\.com|reddit\.com|redd\.it|tiktok\.com|twitter\.com|\bx\.com|facebook\.com|threads\.net|bsky\.app|mastodon|linkedin\.com|pinterest\.)/i;
const DATE_PROPERTY = /^(?:created|creation|création|date|jour|day)\s*:\s*["']?(\d{4}-\d{2}-\d{2})/im;

/** Corps de la note sans le frontmatter. */
function bodyOf(content: string): string {
	return content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
}

/** Nature d'une note de la boîte, d'après son extension, son nom et son début. */
export function inboxKind(input: { name: string; extension: string; content?: string }): InboxKind {
	if (input.extension.toLowerCase() !== 'md') return 'document';
	const content = input.content ?? '';
	const head = content.slice(0, 2000);
	const url = head.match(/https?:\/\/[^\s)\]>"']+/i)?.[0] ?? '';
	if (/^youtube\b/i.test(input.name) || VIDEO_HOSTS.test(url)) return 'video';
	if (/instagram\.com|reddit/i.test(input.name) || SOCIAL_HOSTS.test(url)) return 'social';
	if (url) return 'link';
	const words = bodyOf(content).split(/\s+/).filter(w => /[\p{L}\p{N}]/u.test(w)).length;
	return words < 40 ? 'idea' : 'note';
}

/** Lien d'origine de la note : la propriété source (ou url, lien), sinon le premier lien du début de la note. */
export function inboxSource(content: string | undefined): string | undefined {
	if (!content) return undefined;
	const fm = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '';
	const prop = fm.match(/^(?:source|url|link|lien)\s*:\s*["']?(https?:\/\/[^\s"']+)/im)?.[1];
	return (prop ?? content.slice(0, 2000).match(/https?:\/\/[^\s)\]>"']+/i)?.[0])?.replace(/[.,;:!?]+$/, '');
}

/** Jour d'arrivée : une propriété de date (created, date, jour…), sinon le jour donné (création du fichier). */
export function inboxCreated(content: string | undefined, fallback: string): string {
	const fm = content?.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1];
	return fm?.match(DATE_PROPERTY)?.[1] ?? fallback;
}

export function inboxAction(kind: InboxKind, ageDays: number): InboxAction {
	if (ageDays >= INBOX_STALE_DAYS) return 'keepOrDelete';
	switch (kind) {
		case 'video': return 'watch';
		case 'social': return 'skim';
		case 'link':
		case 'document': return 'read';
		case 'idea': return 'complete';
		default: return 'review';
	}
}

/** Les notes à traiter ce matin : les plus anciennes d'abord, sans celles mises de côté. */
export function selectInboxNotes(
	notes: InboxNote[],
	today: string,
	dismissed: Set<string>,
	limit: number
): { items: InboxItem[]; total: number } {
	const pending = notes.filter(n => !dismissed.has(`note:${n.path}`));
	const items = [...pending]
		.sort((a, b) => a.created.localeCompare(b.created) || a.name.localeCompare(b.name))
		.slice(0, Math.max(0, limit))
		.map(n => {
			const ageDays = Math.max(0, CalendarDate.diffDays(n.created, today));
			return { ...n, ageDays, action: inboxAction(n.kind, ageDays) };
		});
	return { items, total: pending.length };
}

const ACTION_KEYS = {
	watch: 'plan.inboxDoWatch',
	skim: 'plan.inboxDoSkim',
	read: 'plan.inboxDoRead',
	complete: 'plan.inboxDoComplete',
	review: 'plan.inboxDoReview',
	keepOrDelete: 'plan.inboxDoKeepOrDelete'
} as const;

/** L'action proposée, en mots. */
export function inboxActionText(action: InboxAction): string {
	return t(ACTION_KEYS[action]);
}

/** Lien vers la note pour la note du jour (avec l'extension hors Markdown, ex. un PDF). */
export function inboxLink(note: Pick<InboxNote, 'path' | 'name'>): string {
	return note.path.toLowerCase().endsWith('.md') ? `[[${note.name}]]` : `[[${note.path.split('/').pop() ?? note.path}]]`;
}
