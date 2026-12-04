import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NO_TASK_FOUND, NoteActionsService } from '../../src/services/noteActionsService';
import { LLMService } from '../../src/services/llmService';
import { DEFAULT_SETTINGS } from '../../src/main';

describe('NoteActionsService', () => {
	const mockPlugin = {
		settings: { ...DEFAULT_SETTINGS, llmProvider: 'gemini', llmModel: 'gemini-2.5-pro' },
		getSecretApiKey: vi.fn().mockResolvedValue('test-key')
	};

	beforeEach(() => {
		vi.restoreAllMocks();
	});

	it('reformate les tâches extraites et les lie à la note source', () => {
		const result = NoteActionsService.formatExtractedTasks(
			'```markdown\n- [ ] Envoyer le devis à Marc 📅 2026-08-25 #tm/q1\nPréparer le pitch de présentation #tm/q2\n# Titre ignoré\n```',
			'Réunion Client',
			mockPlugin.settings as never
		);
		const lines = result.split('\n');
		expect(lines).toHaveLength(2);
		expect(lines[0]).toContain('Envoyer le devis à Marc');
		expect(lines.every(l => l.startsWith('- [ ] ') && l.includes('[[Réunion Client]]'))).toBe(true);
	});

	it('renvoie le message dédié quand le modèle ne trouve aucune action', () => {
		expect(NoteActionsService.formatExtractedTasks('Aucune action concrète identifiée.', 'N', mockPlugin.settings as never)).toBe(NO_TASK_FOUND);
	});

	it('nettoie les sous-tâches mal formées et les indente', () => {
		const out = NoteActionsService.formatSubtasks('- [ ] - [ ] Isoler le script\n[ ] [ ] Lister les mécaniques\n1. - [ ] Créer les assets', '  ');
		expect(out).toBe('  - [ ] Isoler le script\n  - [ ] Lister les mécaniques\n  - [ ] Créer les assets');
	});

	it('utilise le modèle du prompt, sinon celui du coffre', async () => {
		expect((await NoteActionsService.getLLMConfig(mockPlugin as never, 'gemini-1.5-flash')).model).toBe('gemini-1.5-flash');
		expect((await NoteActionsService.getLLMConfig(mockPlugin as never, '  ')).model).toBe('gemini-2.5-pro');
	});

	it('change de point d\'accès quand on change de fournisseur', async () => {
		const config = await NoteActionsService.getLLMConfig(mockPlugin as never, 'gpt-4o-mini', 'openai');
		expect(config.provider).toBe('openai');
		expect(config.endpoint).toBe('https://api.openai.com/v1');
	});

	it('complete retire le bloc de code englobant', async () => {
		vi.spyOn(LLMService, 'generateResponse').mockResolvedValue({ content: '```markdown\nLigne 1\nLigne 2\n```' } as never);
		expect(await NoteActionsService.complete([{ role: 'user', content: 'x' }], mockPlugin as never)).toBe('Ligne 1\nLigne 2');
	});

	it('l\'ajustement rappelle la consigne d\'origine et le résultat courant', async () => {
		const spy = vi.spyOn(LLMService, 'generateResponse').mockResolvedValue({ content: 'Texte raccourci.' } as never);
		const refined = await NoteActionsService.refineResult(
			{ sourceText: 'Texte source long', currentResult: 'Texte généré', followUp: 'Plus concis', instruction: 'Corrige sans reformuler.', actionName: 'Corriger' },
			mockPlugin as never
		);
		expect(refined).toBe('Texte raccourci.');
		const system = spy.mock.calls[0][0][0].content;
		expect(system).toContain('Corrige sans reformuler.');
		expect(system).toContain('Texte généré');
		expect(system).toContain('Texte source long');
	});
});
