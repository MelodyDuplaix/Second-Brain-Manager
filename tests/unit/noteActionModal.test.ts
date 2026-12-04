import { describe, it, expect, vi } from 'vitest';
import { NoteActionModal } from '../../src/modals/noteActionModal';
import type { PromptSessionUI } from '../../src/services/prompts/promptRunner';
import { DEFAULT_SETTINGS } from '../../src/main';

function fakeSession(overrides: Partial<PromptSessionUI> = {}): PromptSessionUI {
	return {
		title: 'Corriger',
		icon: 'check',
		model: undefined,
		targetInfo: () => ({ label: 'Sélection', icon: 'text-select', detail: '12 car.' }),
		targetOptions: () => [],
		setTarget: () => true,
		referenceChips: () => [],
		removeReference: () => undefined,
		addReference: async () => false,
		generate: vi.fn(async () => 'Premier résultat'),
		refine: vi.fn(async () => 'Résultat ajusté'),
		primary: () => ({ spec: { kind: 'replace' }, label: 'Remplacer la sélection', icon: 'replace' }),
		destinations: () => [
			{ spec: { kind: 'replace' }, label: 'Remplacer la sélection', icon: 'replace' },
			{ spec: { kind: 'note-end' }, label: 'Fin de la note', icon: 'chevrons-down' }
		],
		apply: vi.fn(async () => true),
		...overrides
	};
}

describe('NoteActionModal', () => {
	const plugin = { settings: { ...DEFAULT_SETTINGS, llmModel: 'gemini-2.5-pro', llmProvider: 'gemini' } };

	it('génère à l\'ouverture et applique la destination par défaut', async () => {
		const session = fakeSession();
		const modal = new NoteActionModal({} as never, plugin as never, session);
		modal.open();
		await modal.readyPromise;
		expect(session.generate).toHaveBeenCalledWith('gemini-2.5-pro', 'gemini');
		expect(await modal.applyPrimary()).toBe(true);
		expect(session.apply).toHaveBeenCalledWith({ kind: 'replace' }, 'Premier résultat');
	});

	it('applique une autre destination choisie dans le menu', async () => {
		const session = fakeSession();
		const modal = new NoteActionModal({} as never, plugin as never, session);
		modal.open();
		await modal.readyPromise;
		await modal.applyDestination(session.destinations()[1]);
		expect(session.apply).toHaveBeenCalledWith({ kind: 'note-end' }, 'Premier résultat');
	});

	it('reste ouverte si l\'application échoue', async () => {
		const session = fakeSession({ apply: vi.fn(async () => false) });
		const modal = new NoteActionModal({} as never, plugin as never, session);
		const close = vi.spyOn(modal, 'close');
		modal.open();
		await modal.readyPromise;
		expect(await modal.applyPrimary()).toBe(false);
		expect(close).not.toHaveBeenCalled();
	});

	it('l\'ajustement remplace le résultat et utilise le modèle choisi', async () => {
		const session = fakeSession({ model: 'gemini-1.5-flash' });
		const modal = new NoteActionModal({} as never, plugin as never, session);
		modal.open();
		await modal.readyPromise;
		expect((modal as unknown as { currentModel: string }).currentModel).toBe('gemini-1.5-flash');
		(modal as unknown as { currentModel: string }).currentModel = 'gpt-4o-mini';
		await modal.executeFollowUp('Plus formel');
		expect(session.refine).toHaveBeenCalledWith('Premier résultat', 'Plus formel', 'gpt-4o-mini', 'gemini');
		await modal.applyPrimary();
		expect(session.apply).toHaveBeenCalledWith({ kind: 'replace' }, 'Résultat ajusté');
	});

	it('n\'applique rien tant que la génération n\'a pas abouti', async () => {
		const session = fakeSession({ generate: vi.fn(async () => { throw new Error('quota'); }) });
		const modal = new NoteActionModal({} as never, plugin as never, session);
		modal.open();
		await modal.readyPromise;
		expect(await modal.applyPrimary()).toBe(false);
		expect(session.apply).not.toHaveBeenCalled();
	});
});
