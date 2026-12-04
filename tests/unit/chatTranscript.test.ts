import { describe, it, expect } from 'vitest';
import type { ChatMessage } from '../../src/models/llm';
import {
	conversationFileName,
	conversationTitle,
	parseConversation,
	replaceConversationBody,
	savableMessages,
	serializeConversation
} from '../../src/services/chatTranscript';

const conversation: ChatMessage[] = [
	{ role: 'assistant', content: 'Bonjour ! Je suis votre assistant.' },
	{ role: 'user', content: 'Résume la réunion avec [[Marc Dupont|Marc]] sur le **budget** 2027', timestamp: '2026-12-04T11:03:00.000Z' },
	{ role: 'assistant', content: '### Points clés\n\n- Budget validé\n- Devis à envoyer', timestamp: '2026-12-04T11:03:20.000Z' },
	{ role: 'system', content: 'interne' },
	{ role: 'user', content: 'Merci' }
];

describe('Conversations sauvegardées en notes', () => {
	it('ne garde ni l\'accueil ni les messages système', () => {
		expect(savableMessages(conversation).map(m => m.content)).toEqual([conversation[1].content, conversation[2].content, 'Merci']);
		expect(savableMessages([conversation[0]])).toEqual([]);
	});

	it('titre et nom de fichier lisibles, sans caractères interdits', () => {
		expect(conversationTitle(conversation)).toBe('Résume la réunion avec Marc sur le budget 2027');
		const name = conversationFileName([{ role: 'user', content: 'Quoi faire : A/B ?' }], new Date(2026, 11, 4, 9, 5));
		expect(name).toBe('2026-12-04 09h05 Quoi faire A B');
	});

	it('aller-retour : la note relue redonne la même conversation', () => {
		const note = serializeConversation(conversation, { title: 'Réunion', created: '2026-12-04T12:03', model: 'mistral' });
		expect(note).toMatch(/^---\ntype: conversation-ia\ntitre: "Réunion"\ncree: 2026-12-04T12:03\nmodele: "mistral"\nmessages: 3\n---\n\n%% sbm-chat user 2026-12-04T11:03:00.000Z %%\n/);
		expect(note).toContain('### 🧑 Vous');
		expect(note).toContain('### 🤖 Assistant');
		expect(parseConversation(note)).toEqual([
			{ role: 'user', content: conversation[1].content, timestamp: conversation[1].timestamp },
			{ role: 'assistant', content: conversation[2].content, timestamp: conversation[2].timestamp },
			{ role: 'user', content: 'Merci' }
		]);
	});

	it('reprend les retouches faites dans la note', () => {
		const note = serializeConversation(conversation, { title: 'Réunion', created: '2026-12-04T12:03' }).replace('Merci', 'Merci beaucoup !');
		expect(parseConversation(note)?.at(-1)?.content).toBe('Merci beaucoup !');
	});

	it('mise à jour : les propriétés ajoutées par l\'utilisateur restent', () => {
		const note = serializeConversation(conversation.slice(0, 3), { title: 'Réunion', created: '2026-12-04T12:03' }).replace('messages: 2', 'messages: 2\ntags: [projet]');
		const updated = replaceConversationBody(note, conversation);
		expect(updated).toContain('tags: [projet]\n---\n\n%% sbm-chat');
		expect(parseConversation(updated)).toHaveLength(3);
	});

	it('une note ordinaire n\'est pas une conversation', () => {
		expect(parseConversation('# Notes\n\nDu texte.')).toBeNull();
	});
});
