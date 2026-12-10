import { t } from '../i18n';
import type { ChatMessage } from '../models/llm';
import { frontmatterEnd, sanitizeFileName } from './prompts/promptText';

/** Valeur de la propriété `type` des notes de conversation. */
export const CONVERSATION_TYPE = 'conversation-ia';

/** Repère de message : commentaire Obsidian, masqué en lecture comme en aperçu en direct. */
const MARKER = /^%%\s*sbm-chat (user|assistant)(?: (\S+))?\s*%%[ \t]*$/;
const LABELS: Record<'user' | 'assistant', string> = { user: t('transcript.you'), assistant: t('transcript.assistant') };

/** Messages à enregistrer : sans messages système ni accueil avant la première question. */
export function savableMessages(messages: ChatMessage[]): ChatMessage[] {
	const first = messages.findIndex(m => m.role === 'user');
	if (first === -1) return [];
	return messages.slice(first).filter(m => m.role !== 'system' && m.content.trim());
}

/** Titre tiré de la première question (sans mise en forme Markdown). */
export function conversationTitle(messages: ChatMessage[]): string {
	const first = messages.find(m => m.role === 'user')?.content ?? '';
	const plain = first
		.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
		.replace(/\[\[([^\]]+)\]\]/g, '$1')
		.replace(/[*_`>#]/g, '')
		.replace(/\s+/g, ' ')
		.trim();
	const short = plain.length > 60 ? `${plain.slice(0, 60).replace(/\s+\S*$/, '')}…` : plain;
	return short || 'Conversation';
}

function pad(n: number): string {
	return String(n).padStart(2, '0');
}

/** Nom de fichier : date puis titre, pour un tri chronologique dans le dossier. */
export function conversationFileName(messages: ChatMessage[], date = new Date()): string {
	const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}h${pad(date.getMinutes())}`;
	const title = sanitizeFileName(conversationTitle(messages).replace(/…$/, '')).slice(0, 60).trim();
	return title ? `${stamp} ${title}` : stamp;
}

function timeLabel(iso?: string): string {
	if (!iso) return '';
	const d = new Date(iso);
	return Number.isNaN(d.getTime()) ? '' : ` · ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Corps de la note : un titre lisible par message, précédé d'un repère invisible pour la relecture. */
export function conversationBody(messages: ChatMessage[]): string {
	return savableMessages(messages).map(m => {
		const role = m.role === 'user' ? 'user' : 'assistant';
		const marker = `%% sbm-chat ${role}${m.timestamp ? ` ${m.timestamp}` : ''} %%`;
		return `${marker}\n### ${LABELS[role]}${timeLabel(m.timestamp)}\n\n${m.content.trim()}\n`;
	}).join('\n');
}

export interface ConversationMeta {
	title: string;
	created: string;
	model?: string;
}

function yamlString(value: string): string {
	return JSON.stringify(value);
}

/** Note complète (propriétés + corps) pour une nouvelle sauvegarde. */
export function serializeConversation(messages: ChatMessage[], meta: ConversationMeta): string {
	const fm = [
		'---',
		`type: ${CONVERSATION_TYPE}`,
		`titre: ${yamlString(meta.title)}`,
		`cree: ${meta.created}`,
		...(meta.model ? [`modele: ${yamlString(meta.model)}`] : []),
		`messages: ${savableMessages(messages).length}`,
		'---',
		'',
		''
	].join('\n');
	return `${fm}${conversationBody(messages)}`;
}

/** Remplace le corps d'une note déjà sauvegardée en gardant ses propriétés. */
export function replaceConversationBody(content: string, messages: ChatMessage[]): string {
	const end = frontmatterEnd(content);
	const head = content.slice(0, end);
	const sep = !head ? '' : head.endsWith('\n') ? '\n' : '\n\n';
	return `${head}${sep}${conversationBody(messages)}`;
}

/**
 * Relit une note de conversation. Les retouches faites dans la note sont reprises ;
 * `null` si la note ne contient aucun repère de conversation.
 */
export function parseConversation(content: string): ChatMessage[] | null {
	const lines = content.slice(frontmatterEnd(content)).split('\n');
	const messages: ChatMessage[] = [];
	let current: { role: 'user' | 'assistant'; timestamp?: string; lines: string[] } | null = null;
	const flush = () => {
		if (!current) return;
		const body = [...current.lines];
		while (body.length && !body[0].trim()) body.shift();
		if (body.length && /^#{1,6}\s/.test(body[0])) body.shift();
		const text = body.join('\n').trim();
		if (text) messages.push({ role: current.role, content: text, ...(current.timestamp ? { timestamp: current.timestamp } : {}) });
	};
	for (const line of lines) {
		const m = MARKER.exec(line);
		if (m) {
			flush();
			current = { role: m[1] as 'user' | 'assistant', timestamp: m[2], lines: [] };
		} else if (current) {
			current.lines.push(line);
		}
	}
	flush();
	return messages.length ? messages : null;
}
