import { describe, it, expect } from 'vitest';
import { localYmd, localYmdOf, parseLocalYmd } from '../../src/utils/date';

describe('local dates', () => {
	it('formats the local calendar day', () => {
		expect(localYmd(new Date(2026, 0, 5, 0, 30))).toBe('2026-01-05');
	});
	it('maps a UTC timestamp to the local day', () => {
		const d = new Date(2026, 11, 10, 0, 30);
		expect(localYmdOf(d.toISOString())).toBe('2026-12-10');
		expect(localYmdOf('not a date')).toBe('not a date');
	});
	it('parses YYYY-MM-DD as local midnight', () => {
		const d = parseLocalYmd('2026-12-10');
		expect([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours()]).toEqual([2026, 11, 10, 0]);
	});
});
