import { describe, expect, it } from 'vitest';
import { keyboardLayout } from '../../src/utils/keyboardInset';

describe('keyboardLayout', () => {
	it('keyboard closed: the view keeps its normal margin', () => {
		expect(keyboardLayout({ viewBottom: 800, innerHeight: 800, baselineHeight: 800, keyboardHeight: 0, viewportBottom: 800 })).toBeNull();
	});

	it('Obsidian already shrank the app above the keyboard: nothing to add', () => {
		expect(keyboardLayout({ viewBottom: 500, innerHeight: 800, baselineHeight: 800, keyboardHeight: 300, viewportBottom: 800 }))
			.toEqual({ resized: false, inset: 0, gap: 0 });
	});

	it('window not shrunk (sidebar): the margin lifts the view above the keyboard', () => {
		expect(keyboardLayout({ viewBottom: 800, innerHeight: 800, baselineHeight: 800, keyboardHeight: 300 }))
			.toEqual({ resized: false, inset: 300, gap: 0 });
	});

	it('only the visual viewport shrinks: it gives the keyboard height', () => {
		expect(keyboardLayout({ viewBottom: 800, innerHeight: 800, baselineHeight: 800, keyboardHeight: 0, viewportBottom: 520 })?.inset).toBe(280);
	});

	it('Android shrank the window and Obsidian subtracted the keyboard again: the gap is seen', () => {
		// Fenêtre passée de 830 à 570, conteneur d'Obsidian limité à 570 - 260 : vide de 260 sous la vue
		expect(keyboardLayout({ viewBottom: 310, innerHeight: 570, baselineHeight: 830, keyboardHeight: 260, viewportBottom: 570 }))
			.toEqual({ resized: true, inset: 0, gap: 260 });
	});

	it('once the second subtraction is lifted, the view reaches the keyboard', () => {
		expect(keyboardLayout({ viewBottom: 570, innerHeight: 570, baselineHeight: 830, keyboardHeight: 260, viewportBottom: 570 }))
			.toEqual({ resized: true, inset: 0, gap: 0 });
	});

	it('a small difference (address bar, rounding) is not a keyboard', () => {
		expect(keyboardLayout({ viewBottom: 800, innerHeight: 800, baselineHeight: 830, keyboardHeight: 0, viewportBottom: 760 })).toBeNull();
	});

	it('Android sidebar, as measured on the phone: the margin cancels the keyboard Obsidian adds', () => {
		// Briefing ouvert juste après la palette : vue 27→538, clavier 242, aucun champ actif
		expect(keyboardLayout({ viewBottom: 538, innerHeight: 780, baselineHeight: 780, keyboardHeight: 242, viewportBottom: 780 }))
			.toEqual({ resized: false, inset: 0, gap: 0 });
		// Première image du clavier : la vue va encore jusqu'en bas
		expect(keyboardLayout({ viewBottom: 780, innerHeight: 780, baselineHeight: 780, keyboardHeight: 242, viewportBottom: 780 })?.inset).toBe(242);
		// Clavier refermé : Obsidian reprend sa marge
		expect(keyboardLayout({ viewBottom: 780, innerHeight: 780, baselineHeight: 780, keyboardHeight: 0, viewportBottom: 780 })).toBeNull();
	});
});
