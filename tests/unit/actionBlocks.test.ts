import { describe, it, expect } from 'vitest';
import { extractActionBlocks, parseActionsJson, repairInnerQuotes, salvageTruncatedArray, visibleWhileStreaming } from '../../src/utils/actionBlocks';
import { MorningBriefingService } from '../../src/services/morningBriefingService';

const ACTIONS = `[
  {"type": "move_note", "targetPath": "2 Inbox/Demande CPAM.md", "destinationFolder": "5 Perso/Administratif", "description": "Ranger la demande"},
  {"type": "update_task", "targetPath": "Journal/01-12-2026.md", "lineNumber": 12, "taskTitle": "Chercher un dentiste", "newDueDate": "2026-12-04", "reason": "Santé"}
]`;

const fence = (body: string, label = 'json:actions') => `\`\`\`${label}\n${body}\n\`\`\``;

describe('Lecture des actions proposées', () => {
	it('lit un bloc json:actions et le retire du texte', () => {
		const r = extractActionBlocks(`Texte du briefing.\n\n${fence(ACTIONS)}`);
		expect(r.actions.map(a => a.type)).toEqual(['move_note', 'update_task']);
		expect(r.cleanText).toBe('Texte du briefing.');
		expect(r.unreadable).toBe(0);
	});

	it('accepte un bloc ```json, un objet enveloppe ou une action seule', () => {
		expect(extractActionBlocks(`T.\n\n${fence(ACTIONS, 'json')}`).actions).toHaveLength(2);
		expect(extractActionBlocks(`T.\n\n${fence(`{"actions": ${ACTIONS}}`)}`).actions).toHaveLength(2);
		const single = extractActionBlocks(`T.\n\n${fence('{"type": "move_note", "targetPath": "2 Inbox/X.md", "destinationFolder": "5 Perso"}')}`);
		expect(single.actions).toHaveLength(1);
		expect(single.cleanText).toBe('T.');
	});

	it('garde les actions complètes d’une réponse coupée', () => {
		const cut = `Texte.\n\n\`\`\`json:actions\n${ACTIONS.slice(0, ACTIONS.length - 40)}`;
		const r = extractActionBlocks(cut);
		expect(r.actions.map(a => a.type)).toEqual(['move_note']);
		expect(r.cleanText).toBe('Texte.');
	});

	it('répare des guillemets non échappés dans un intitulé', () => {
		const raw = '[{"type": "update_task", "taskTitle": "Appeler "Grand Papa"", "lineNumber": 3}]';
		expect(repairInnerQuotes(raw)).toBe('[{"type": "update_task", "taskTitle": "Appeler \\"Grand Papa\\"", "lineNumber": 3}]');
		expect(parseActionsJson(raw)?.[0].taskTitle).toBe('Appeler "Grand Papa"');
	});

	it('referme un tableau coupé sur le dernier objet complet', () => {
		expect(salvageTruncatedArray('[{"a": "}"}, {"b": 2}, {"c"')).toBe('[{"a": "}"}, {"b": 2}]');
		expect(salvageTruncatedArray('{"a": 1')).toBeNull();
	});

	it('retire un bloc illisible sans l’afficher, et le signale', () => {
		const r = extractActionBlocks(`Texte.\n\n${fence('[{"type": oups}]')}`);
		expect(r.actions).toHaveLength(0);
		expect(r.unreadable).toBe(1);
		expect(r.cleanText).toBe('Texte.');
	});

	it('retire le titre resté seul avant le bloc, pas une phrase ordinaire', () => {
		const withHeading = extractActionBlocks(`Texte.\n\n### Actions proposées\n\n${fence(ACTIONS)}\n\nBonne journée !`);
		expect(withHeading.cleanText).toBe('Texte.\n\nBonne journée !');
		const sentence = extractActionBlocks(`Passe à l'action dès ce matin.\n\n${fence(ACTIONS)}`);
		expect(sentence.cleanText).toBe('Passe à l\'action dès ce matin.');
	});

	it('laisse en place les autres blocs de code', () => {
		const text = `Voici un exemple :\n\n${fence('console.log(1)', 'js')}\n\n${fence(ACTIONS)}`;
		const r = extractActionBlocks(text);
		expect(r.cleanText).toContain('console.log(1)');
		expect(r.actions).toHaveLength(2);
	});

	it('lit encore un JSON brut sans bloc de code', () => {
		const r = extractActionBlocks(`Texte.\n\n${ACTIONS}`);
		expect(r.actions).toHaveLength(2);
		expect(r.cleanText).toBe('Texte.');
	});

	it('cache le bloc d’actions pendant la génération', () => {
		expect(visibleWhileStreaming(`Plan du jour.\n\n**Actions :**\n\n\`\`\`json:actions\n[{"type"`)).toBe('Plan du jour.');
		expect(visibleWhileStreaming('Plan du jour.\n\n```json\n[')).toBe('Plan du jour.');
		expect(visibleWhileStreaming('Plan du jour.')).toBe('Plan du jour.');
	});
});

describe('Actions du briefing du matin', () => {
	it('écarte le rangement de notes quand l’utilisateur traite d’abord ses notes', () => {
		const text = `Texte.\n\n${fence(ACTIONS)}`;
		const process = MorningBriefingService.allowedActionTypes({ prefs: { inboxMode: 'process' } as never });
		expect(process).not.toContain('move_note');
		const r = MorningBriefingService.extractProposalsFromResponse(text, [], '2026-12-04', [], process);
		expect(r.proposals).toHaveLength(0);
		expect(r.cleanText).toBe('Texte.');
		// Les tâches se décident avec les cartes : seule la proposition de rangement est gardée
		const file = MorningBriefingService.allowedActionTypes({});
		expect(MorningBriefingService.extractProposalsFromResponse(text, [], '2026-12-04', [], file).proposals.map(p => p.type)).toEqual(['move_note']);
	});
});
