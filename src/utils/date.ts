/**
 * Jour calendaire AAAA-MM-JJ d'une date, en heure locale.
 * `toISOString()` donne le jour UTC : la veille entre minuit et 1-2 h en France,
 * le lendemain en soirée sur le continent américain.
 */
export function localYmd(d: Date = new Date()): string {
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Jour local d'un horodatage ISO (« 2026-12-09T23:30:00.000Z » → « 2026-12-10 » à Paris). */
export function localYmdOf(timestamp: string): string {
	const d = new Date(timestamp);
	return Number.isNaN(d.getTime()) ? timestamp.slice(0, 10) : localYmd(d);
}

/** Date locale à minuit d'un jour AAAA-MM-JJ (`new Date('2026-12-10')` serait minuit UTC). */
export function parseLocalYmd(iso: string): Date {
	const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
	return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(iso);
}
