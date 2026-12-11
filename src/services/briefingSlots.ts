import { ObsidianTask } from '../models/task';
import { parseClock } from '../models/briefingPreferences';
import type { DayContext } from './briefingContext';

/* ==========================================================================
   Créneaux libres du jour, entre les rendez-vous de l'agenda, et les tâches
   du plan qui y trouvent leur place. Calculé sans IA.
   ========================================================================== */

/** Plage horaire en minutes depuis minuit. */
export interface TimeSlot {
	start: number;
	end: number;
}

/** Un créneau plus court ne sert à rien pour une tâche. */
export const MIN_SLOT_MINUTES = 30;
/** La tâche principale demande un vrai créneau. */
export const MIN_FOCUS_MINUTES = 45;
/** Journée par défaut quand les heures de travail ne sont pas renseignées. */
const DEFAULT_DAY: TimeSlot = { start: 8 * 60, end: 20 * 60 };

export const clockOf = (minutes: number): string =>
	`${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

/** « 10:00–11:30 » */
export const slotText = (slot: TimeSlot): string => `${clockOf(slot.start)}–${clockOf(slot.end)}`;

/** Plage occupée par un rendez-vous ce jour-là (un rendez-vous de la veille ou du lendemain est coupé à minuit). */
export function eventRange(startIso: string, endIso: string, today: string): TimeSlot | null {
	const start = new Date(startIso);
	const end = new Date(endIso);
	if (isNaN(start.getTime()) || isNaN(end.getTime())) return null;
	const minutesOf = (d: Date, iso: string) => {
		const day = iso.slice(0, 10);
		if (day < today) return 0;
		if (day > today) return 24 * 60;
		return d.getHours() * 60 + d.getMinutes();
	};
	const range = { start: minutesOf(start, startIso), end: minutesOf(end, endIso) };
	return range.end > range.start ? range : null;
}

/** Trous d'au moins `minMinutes` entre les plages occupées, dans [from, to]. */
export function freeSlots(busy: TimeSlot[], from: number, to: number, minMinutes = MIN_SLOT_MINUTES): TimeSlot[] {
	const slots: TimeSlot[] = [];
	let cursor = from;
	for (const b of [...busy].sort((x, y) => x.start - y.start)) {
		if (b.end <= cursor) continue;
		if (b.start >= to) break;
		if (b.start - cursor >= minMinutes) slots.push({ start: cursor, end: b.start });
		cursor = Math.max(cursor, b.end);
	}
	if (to - cursor >= minMinutes) slots.push({ start: cursor, end: to });
	return slots;
}

/**
 * Place les tâches dans les créneaux : la première (tâche principale) dans le premier créneau
 * assez long, les suivantes dans les créneaux restants, dans l'ordre, une par créneau.
 */
export function assignSlots<T>(slots: TimeSlot[], items: T[], minFocus = MIN_FOCUS_MINUTES): Map<T, TimeSlot> {
	const out = new Map<T, TimeSlot>();
	const left = [...slots];
	items.forEach((item, i) => {
		if (!left.length) return;
		let idx = 0;
		if (i === 0) {
			const long = left.findIndex(s => s.end - s.start >= minFocus);
			idx = long >= 0 ? long : left.reduce((best, s, j) => (s.end - s.start > left[best].end - left[best].start ? j : best), 0);
		}
		out.set(item, left[idx]);
		left.splice(idx, 1);
	});
	return out;
}

export interface DaySlots {
	/** Créneaux libres restants aujourd'hui */
	free: TimeSlot[];
	/** Créneau proposé pour chaque tâche du plan, par clé `chemin:ligne` */
	byTask: Map<string, TimeSlot>;
}

/**
 * Créneaux du jour pour le plan : seulement quand l'agenda a au moins un rendez-vous à heure fixe
 * (sinon toute la journée est libre et le dire n'apprend rien), à partir de maintenant,
 * dans les heures de travail si elles sont renseignées.
 */
export function daySlots(input: {
	busy: TimeSlot[] | undefined;
	/** Tâches du plan dans l'ordre : tâche principale d'abord */
	tasks: ObsidianTask[];
	dayContext?: DayContext;
	/** Heure actuelle « HH:MM » */
	now?: string;
}): DaySlots | null {
	if (!input.busy?.length) return null;
	const ctx = input.dayContext;
	const workStart = parseClock(ctx?.workStart);
	const workEnd = parseClock(ctx?.workEnd);
	const day = ctx?.isWorkDay !== false && workStart !== undefined && workEnd !== undefined
		? { start: workStart, end: workEnd }
		: DEFAULT_DAY;
	const now = parseClock(input.now ?? ctx?.time);
	// On ne propose pas un créneau déjà entamé de quelques minutes : départ au quart d'heure suivant
	const from = Math.max(day.start, now === undefined ? 0 : Math.ceil(now / 15) * 15);
	const free = freeSlots(input.busy, from, day.end);
	const assigned = assignSlots(free, input.tasks);
	const byTask = new Map<string, TimeSlot>();
	for (const [task, slot] of assigned) byTask.set(`${task.filePath}:${task.lineNumber}`, slot);
	return { free, byTask };
}
