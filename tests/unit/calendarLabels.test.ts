import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { distanceLabel, durationLabel, momentState, shortDateLabel } from '../../src/services/calendarLabels';
import { splitDescriptionInput } from '../../src/services/calendarFilters';
import { setLocale } from '../../src/i18n';

beforeAll(() => setLocale('fr'));
afterAll(() => setLocale(null));

describe('libellés du calendrier', () => {
	it('places a moment before, during or after now', () => {
		expect(momentState(600, 660, 599)).toBe('next');
		expect(momentState(600, 660, 600)).toBe('current');
		expect(momentState(600, 660, 659)).toBe('current');
		expect(momentState(600, 660, 660)).toBe('past');
	});

	it('never shows a moment without duration as current', () => {
		expect(momentState(600, null, 600)).toBe('next');
		expect(momentState(600, null, 601)).toBe('past');
		expect(momentState(600, 600, 601)).toBe('past');
	});

	it('writes durations in minutes, then in hours', () => {
		expect(durationLabel(50)).toBe('50 min');
		expect(durationLabel(120)).toBe('2 h');
		expect(durationLabel(65)).toBe('1 h 05');
		expect(durationLabel(-3)).toBe('0 min');
	});

	it('shortens the date of a late task, across a new year too', () => {
		expect(shortDateLabel('2026-12-31', '2027-01-01')).toBe('hier');
		expect(shortDateLabel('2026-12-30', '2027-01-01')).toBe('mer. 30');
		expect(shortDateLabel('2026-12-10', '2027-01-01')).toBe('10 déc.');
		expect(shortDateLabel('2026-01-10', '2027-01-01')).toBe('10 janv. 2026');
	});

	it('tells how far a day is from today', () => {
		expect(distanceLabel('2026-12-29', '2027-01-01')).toBe('Il y a 3 jours');
		expect(distanceLabel('2027-01-04', '2027-01-01')).toBe('Dans 3 jours');
		expect(distanceLabel('2027-01-02', '2027-01-01')).toBe('Demain');
	});
});

describe('champ unique « texte et tags »', () => {
	it('separates the text, the kept tags and the excluded ones', () => {
		expect(splitDescriptionInput('réunion #travail -perso équipe')).toEqual({ text: 'réunion équipe', tags: ['travail'], excluded: ['perso'] });
		expect(splitDescriptionInput('-#jeux !sport')).toEqual({ text: '', tags: [], excluded: ['jeux', 'sport'] });
	});

	it('leaves hyphens inside or between words alone', () => {
		expect(splitDescriptionInput('rendez-vous - médecin')).toEqual({ text: 'rendez-vous - médecin', tags: [], excluded: [] });
		expect(splitDescriptionInput('# titre !')).toEqual({ text: '# titre !', tags: [], excluded: [] });
	});
});
