import { describe, it, expect } from 'vitest';
import { edgeScrollDelta } from '../../src/views/taskCalendarView';

describe('Défilement du ruban près de ses bords (bloc glissé vers un autre jour)', () => {
	// Ruban de 100 à 400 px, zone de bord de 18 px
	const delta = (x: number) => edgeScrollDelta(x, 100, 400, 18);

	it('ne défile pas au milieu du ruban', () => {
		expect(delta(250)).toBe(0);
		expect(delta(118)).toBe(0);
		expect(delta(382)).toBe(0);
	});

	it('recule près du bord gauche, avance près du bord droit', () => {
		expect(delta(110)).toBeLessThan(0);
		expect(delta(390)).toBeGreaterThan(0);
	});

	it('va plus vite à mesure que le pointeur s’approche du bord', () => {
		expect(Math.abs(delta(100))).toBeGreaterThan(Math.abs(delta(115)));
		expect(delta(400)).toBeGreaterThan(delta(385));
	});

	it('ne défile pas hors du ruban', () => {
		expect(delta(90)).toBe(0);
		expect(delta(410)).toBe(0);
	});
});
