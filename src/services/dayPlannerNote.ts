import { DAY_START, DayConstraints, PlacedBlock, baseId, emptyConstraints, fold } from '../models/dayPlanner';
import { DailyEntry, DailyEntryParser } from './dailyEntriesService';
import { ADD, BusyItem } from './dayPlannerEngine';

/* ==========================================================================
   Planning et note du jour : ce que l'utilisateur a noté, et les lignes que
   le planning a écrites. Une ligne déplacée à la main reste au planning, à sa
   nouvelle heure ; renommée ou complétée, elle appartient à l'utilisateur.
   ========================================================================== */

const DAY = 24 * 60;

export interface NoteState {
	/** Ce que l'utilisateur a noté lui-même */
	busy: BusyItem[];
	/** Blocs du planning encore tels quels dans la note, ou transparents */
	intact: PlacedBlock[];
	/** Blocs dont la ligne a été renommée, complétée ou effacée */
	touched: string[];
	/** Le planning tel que la note le montre, lignes disparues signalées */
	current: PlacedBlock[];
}

/** Entrées de la note comptées comme du temps pris (tâches annulées exclues). */
export function entriesBusy(entries: DailyEntry[], defaultDuration: number): BusyItem[] {
	return entries
		// Une ligne d'avant 5 h dans la note du jour appartient à la nuit précédente
		.filter(e => e.statusChar !== '-' && e.start >= DAY_START)
		.map(e => {
			const point = e.end === null || e.end === e.start;
			const end = point ? e.start + Math.max(5, defaultDuration || 30) : (e.end as number) + ((e.end as number) < e.start ? DAY : 0);
			return { start: e.start, end, label: e.text };
		});
}

/** Lignes de la note du lendemain qui prolongent la soirée (avant 5 h), en minutes de la journée. */
export function lateBusy(content: string, parser: DailyEntryParser, defaultDuration: number): BusyItem[] {
	return parser.parse(content, '', '')
		.filter(e => e.statusChar !== '-' && e.start < DAY_START)
		.map(e => {
			const start = e.start + DAY;
			return { start, end: e.end === null || e.end <= e.start ? start + Math.max(5, defaultDuration || 30) : e.end + DAY, label: e.text };
		});
}

/** Bloc mis à une autre heure par l'utilisateur. */
export function atTime(block: PlacedBlock, start: number, end: number): PlacedBlock {
	const { gone: _gone, ...rest } = block;
	// Un moment pris annoncé dans le chat est identifié par son heure
	const id = block.id.startsWith('busy:') ? `busy:${start}:${fold(block.label)}` : block.id;
	return { ...rest, id, start, end, moved: true, ...(end - start !== block.end - block.start ? { resized: true } : {}) };
}

/** Bloc dont l'heure a été changée dans la note. */
function movedTo(block: PlacedBlock, entry: DailyEntry): PlacedBlock {
	const start = entry.start < DAY_START ? entry.start + DAY : entry.start;
	let end = entry.end === null ? start + block.end - block.start : entry.end + (entry.end < DAY_START ? DAY : 0);
	if (end < start) end += DAY;
	return { ...atTime(block, start, end), raw: entry.raw };
}

export function readNote(content: string, parser: DailyEntryParser, previous: PlacedBlock[], defaultDuration: number, own: string[] = []): NoteState {
	const lines = content.split(/\r?\n/);
	const entries = parser.parse(content, '', '');
	const mine = new Map<PlacedBlock, DailyEntry>();
	const free = (e: DailyEntry) => ![...mine.values()].includes(e);
	const written = previous.filter(b => b.raw);
	for (const block of written) {
		const entry = entries.find(e => e.raw === block.raw && free(e));
		if (entry) mine.set(block, entry);
	}
	// Même intitulé à une autre heure : la ligne a été déplacée, dans la note ou dans le calendrier
	for (const block of written.filter(b => !mine.has(b))) {
		// La case écrite par le plugin ne compte pas ; cochée, la ligne est à l'utilisateur
		const status = parser.parseLine(block.raw as string)?.statusChar;
		const [entry] = entries
			.filter(e => free(e) && (e.statusChar === undefined || e.statusChar === status) && fold(e.text) === fold(block.label) && !own.includes(e.raw))
			.sort((a, b) => Math.abs(a.start - block.start) - Math.abs(b.start - block.start));
		if (entry) mine.set(block, entry);
	}
	const intact: PlacedBlock[] = [];
	const touched: string[] = [];
	const lost = new Set<number>();
	const current = previous.map((block): PlacedBlock => {
		if (!block.raw) { intact.push(block); return block; }
		const entry = mine.get(block);
		if (!entry) { touched.push(baseId(block.id)); return block.gone ? block : { ...block, gone: true }; }
		let now = block;
		if (entry.raw !== block.raw) now = movedTo(block, entry);
		else if (block.gone) { const { gone: _gone, ...rest } = block; now = rest; }
		// Une sous-ligne ajoutée dessous (« - avec Sam ») : l'utilisateur s'est approprié le bloc
		if (/^\s+\S/.test(lines[entry.line + 1] ?? '')) { touched.push(baseId(block.id)); lost.add(entry.line); } else intact.push(now);
		return now;
	});
	const kept = new Set([...mine.values()].map(e => e.line).filter(line => !lost.has(line)));
	return { busy: entriesBusy(entries.filter(e => !kept.has(e.line)), defaultDuration), intact, touched, current };
}

/** Les heures choisies à la main deviennent des demandes du jour, que le chat peut ensuite changer. */
export function foldMoves(constraints: DayConstraints | undefined, blocks: PlacedBlock[]): DayConstraints | undefined {
	const moved = blocks.filter(b => b.moved && !b.gone && b.kind !== 'filler');
	if (!moved.length) return constraints;
	const c = constraints ?? emptyConstraints();
	const out: DayConstraints = { ...c, busy: c.busy.map(x => ({ ...x })), changes: [...c.changes], add: [...c.add] };
	for (const b of moved) {
		const { start } = b;
		const duration = b.end - start;
		if (b.id.startsWith('busy:')) {
			const same = out.busy.find(x => fold(x.label) === fold(b.label));
			if (same) Object.assign(same, { start, end: b.end });
		} else if (b.id.startsWith(ADD)) {
			const i = out.add.findIndex(a => `${ADD}${fold(a.label)}` === b.id);
			const add = { label: b.label, duration, start, ...(b.kind === 'essential' ? { essential: true } : {}) };
			if (i === -1) out.add.push(add);
			else out.add[i] = add;
		} else {
			out.changes = [...out.changes.filter(x => x.id !== baseId(b.id)), { id: baseId(b.id), start, ...(duration > 0 ? { duration } : {}) }];
		}
	}
	return out;
}

/** Bloc terminé : sa ligne reste dans la note, arrêtée à maintenant s'il devait durer plus longtemps. */
export function closeLine(content: string, parser: DailyEntryParser, block: PlacedBlock, now: number): string {
	const entry = parser.parse(content, '', '').find(e => e.raw === block.raw);
	if (!entry || block.end <= now || now <= block.start) return content;
	return content.split('\n').map((line, i) => (i === entry.line ? line.replace(entry.raw, () => parser.rewriteTimes(entry, entry.start, now % DAY)) : line)).join('\n');
}

/** Peut être écrit dans la note du jour : tout sauf un bloc privé. */
export const isWritable = (block: PlacedBlock): boolean => !block.private && block.start < DAY + DAY_START;

export const planLine = (block: Pick<PlacedBlock, 'start' | 'end' | 'label'>, parser: DailyEntryParser): string =>
	parser.formatNewLine(block.start, block.end > block.start ? block.end % DAY : null, block.label);

/** Ajoute une ligne du planning à la note, sa liste remise dans l'ordre ; null si elle n'y serait pas relue à cette heure. */
export function insertPlanLine(content: string, parser: DailyEntryParser, raw: string, start: number): string | null {
	const next = parser.insertInDay(content, raw, start);
	const added = next === null ? undefined : parser.parse(next, '', '').find(e => e.raw === raw);
	return next !== null && added ? parser.rewriteInOrder(next, [{ line: added.line, raw, start }]).content : null;
}

/**
 * Remplace les lignes du planning précédent par celles du nouveau. Les lignes inchangées ne bougent
 * pas ; les autres lignes de la note ne sont jamais modifiées, seulement remises dans l'ordre des
 * heures quand une ligne arrive dans leur liste.
 */
export function writePlan(
	content: string,
	parser: DailyEntryParser,
	intact: PlacedBlock[],
	blocks: PlacedBlock[],
	write: boolean
): { content: string; blocks: PlacedBlock[]; unreadable: boolean } {
	const eol = content.includes('\r\n') ? '\r\n' : '\n';
	const kept = intact.filter(b => b.raw).map(b => b.raw as string);
	const next: PlacedBlock[] = blocks.map(b => {
		// Ligne déplacée à la main : gardée au caractère près
		if (write && b.moved && b.raw) return b;
		const { raw: _old, moved: _moved, ...bare } = b;
		if (write && isWritable(b)) return { ...bare, raw: planLine(b, parser) };
		// Le remplissage n'a pas d'heure dans les contraintes du jour : le bloc la garde lui-même
		return b.moved && b.kind === 'filler' ? { ...bare, moved: true } : bare;
	});

	const missing = [...next];
	let lines = content.split(/\r?\n/);
	for (const raw of kept) {
		const same = missing.findIndex(b => b.raw === raw);
		if (same !== -1) { missing.splice(same, 1); continue; }
		const entry = parser.parse(lines.join('\n'), '', '').find(e => e.raw === raw);
		if (entry) lines = lines.filter((_l, i) => i !== entry.line);
	}
	let out = lines.join(eol);
	let unreadable = false;
	for (const b of missing) {
		if (!b.raw) continue;
		const added = insertPlanLine(out, parser, b.raw, b.start);
		// Après minuit sans ligne du soir au-dessus, ou format que le plugin ne relit pas : le bloc
		// reste transparent, sinon il serait réécrit à chaque changement
		if (added === null) {
			if (b.start < DAY && !parser.isNightHour(b.start)) unreadable = true;
			delete b.raw;
		}
		else out = added;
	}
	return { content: out, blocks: next, unreadable };
}
