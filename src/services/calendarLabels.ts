/**
 * Libellés courts du calendrier : temps restant, échéance d'une tâche en retard, distance à
 * aujourd'hui. Fonctions pures, partagées par la grille horaire, la liste et les bacs.
 */
import { t } from '../i18n';
import { CalendarDate } from './taskCalendarService';

/** Où en est un moment par rapport à maintenant (minutes depuis minuit du même jour). */
export type MomentState = 'past' | 'current' | 'next';

/** Un moment sans durée n'est jamais « en cours » : il est passé dès que son heure l'est. */
export function momentState(start: number, end: number | null, now: number): MomentState {
	if (end === null || end <= start) return start < now ? 'past' : 'next';
	if (end <= now) return 'past';
	return start <= now ? 'current' : 'next';
}

/** Durée lisible : « 50 min », « 2 h », « 1 h 20 ». */
export function durationLabel(minutes: number): string {
	const total = Math.max(0, Math.round(minutes));
	const h = Math.floor(total / 60);
	const m = total % 60;
	if (!h) return `${m} min`;
	return m ? `${h} h ${String(m).padStart(2, '0')}` : `${h} h`;
}

/** Date courte d'une tâche dans un bac : « hier », « mer. 30 », « 10 déc. », « 10 déc. 2025 ». */
export function shortDateLabel(iso: string, today: string): string {
	const diff = CalendarDate.diffDays(today, iso);
	if (Math.abs(diff) <= 1) return CalendarDate.relativeLabel(iso, today).toLowerCase();
	if (Math.abs(diff) < 7) return CalendarDate.format(iso, { weekday: 'short', day: 'numeric' });
	// Au-delà de quelques mois, le même jour existe deux fois : l'année lève le doute
	return CalendarDate.format(iso, Math.abs(diff) < 180
		? { day: 'numeric', month: 'short' }
		: { day: 'numeric', month: 'short', year: 'numeric' });
}

/** Distance à aujourd'hui, sous le titre du jour : « Hier », « Il y a 3 jours », « Dans 2 jours ». */
export function distanceLabel(iso: string, today: string): string {
	const diff = CalendarDate.diffDays(today, iso);
	if (Math.abs(diff) <= 1) return CalendarDate.relativeLabel(iso, today);
	return diff < 0 ? t('cal.daysAgo', { count: -diff }) : t('cal.inDays', { count: diff });
}
