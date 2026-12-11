import { describe, it, expect } from 'vitest';
import { ChainStep, createActionChain, moveStep, normalizeChains } from '../../src/models/actionChain';

describe('Enchaînements', () => {
	it('crée un enchaînement vide, visible au clic droit et dans la palette', () => {
		const chain = createActionChain('Traiter un post autisme');
		expect(chain).toMatchObject({ name: 'Traiter un post autisme', enabled: true, showInContextMenu: true, showInCommandPalette: true, steps: [] });
	});

	it('garde les étapes valides et écarte les entrées abîmées', () => {
		const chains = normalizeChains([
			{ id: 'c1', name: 'Autisme', steps: [
				{ kind: 'action', promptId: 'custom-1' },
				{ kind: 'command', commandId: 'quickadd:choice:abc' },
				{ kind: 'move', folder: '5 Perso/TSA' },
				{ kind: 'action' },
				{ kind: 'inconnu' }
			] },
			{ name: 'sans id' },
			null
		]);
		expect(chains).toHaveLength(1);
		expect(chains[0].steps.map(s => s.kind)).toEqual(['action', 'command', 'move']);
		expect(chains[0]).toMatchObject({ icon: 'list-ordered', enabled: true });
		expect(normalizeChains(undefined)).toEqual([]);
	});

	it('déplace une étape d’un cran, sans sortir de la liste', () => {
		const steps: ChainStep[] = [{ kind: 'action', promptId: 'a' }, { kind: 'action', promptId: 'b' }, { kind: 'move', folder: '' }];
		expect(moveStep(steps, 2, -1).map(s => s.kind === 'action' ? s.promptId : 'move')).toEqual(['a', 'move', 'b']);
		expect(moveStep(steps, 0, -1)).toBe(steps);
		expect(moveStep(steps, 2, 1)).toBe(steps);
	});
});
