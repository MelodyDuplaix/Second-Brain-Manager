import { BlockKind, DayConstraints, PlacedBlock, PlanBlock, baseId, fold } from '../models/dayPlanner';

/* ==========================================================================
   Placement des blocs de la journée, sans IA : autour de ce qui est déjà pris,
   d'abord les essentiels, puis le souple, et le remplissage dans ce qui reste.
   ========================================================================== */

/** Moment déjà pris : rendez-vous de l'agenda ou ligne horodatée de la note du jour. */
export interface BusyItem {
	start: number;
	end: number;
	label?: string;
}

export interface PlanInput {
	blocks: PlanBlock[];
	busy: BusyItem[];
	/** Heure actuelle, en minutes de la journée : rien n'est placé avant */
	now: number;
	constraints?: DayConstraints;
	removed?: string[];
	/** Parmi les retirés, ceux qui ont été faits : ils ont bien eu lieu */
	done?: string[];
	/** Planning précédent du même jour : ce qui a déjà commencé ou a été déplacé à la main reste en place */
	previous?: PlacedBlock[];
}

export interface PlanResult {
	blocks: PlacedBlock[];
	/** Intitulés sans place aujourd'hui */
	left: string[];
	/** Demandes du jour déjà couvertes par la semaine type (« lessive » par « ménage : lessive ») */
	covered: Array<{ label: string; by: string }>;
	/** Gestes de routine dont l'heure est largement passée : supposés faits */
	assumed: string[];
	/** Activités écartées pour une ligne qui ne partage qu'un mot avec elles : à dire, c'est peut-être une erreur */
	doubtful: Array<{ label: string; by: string }>;
	/** Ajouts sans heure déjà faits ou notés aujourd'hui : pas replacés */
	already: string[];
}

const STEP = 5;
/** Décalage accepté sans horaires « entre … et … » */
const EARLIER = 120;
const LATER = 180;
/** Un essentiel fini depuis ce temps est supposé fait */
const ASSUMED = 60;
/** Un repas est demandé à partir de ce temps avant son heure */
const ASK_BEFORE = 30;

// « repa » : words() retire le s final
const MEALS = /^(dejeuner|diner|souper|repa|lunch|dinner|supper|restaurant|resto|brunch)s?$/;

const COOKING = /^(cuisine|cuisiner|cook|cooking)$/;

/** Repas prévu : le plugin demande s'il est déjà pris, il ne le devine pas. */
export const isMeal = (label: string): boolean => /petit[- ]dejeuner|breakfast/.test(fold(label)) || MEALS.test(words(label)[0] ?? '');

export const labelWords = (label: string): string[] => words(label);

const words = (label: string): string[] =>
	(fold(label.replace(/(^|\s)#\S+/g, ' ')).match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? []).filter(w => w.length >= 4).map(w => w.replace(/s$/, ''));

/** Mots d'une demande, sans le moment : « brossage des dents du soir » vise le bloc du soir. */
function askedWords(label: string): { asked: string[]; evening: boolean; morning: boolean } {
	const all = words(label);
	const evening = all.some(w => /^(soir|soiree|evening|tonight|night)$/.test(w));
	const morning = all.some(w => /^(matin|matinee|morning)$/.test(w));
	return { asked: all.filter(w => !/^(soir|soiree|evening|tonight|night|matin|matinee|morning)$/.test(w)), evening, morning };
}

/** L'activité est-elle déjà notée (« douche » pour le bloc « douche rapide », un restaurant pour le dîner) ? */
export function sameActivity(blockLabel: string, noted: string | undefined): boolean {
	if (!noted) return false;
	if (fold(blockLabel) === fold(noted)) return true;
	const [first] = words(blockLabel);
	if (!first) return false;
	const other = words(noted);
	return other.includes(first) || (MEALS.test(first) && other.some(w => MEALS.test(w)));
}

/** Même premier mot, mais chacune a le sien ensuite : « appel maman » et « appel banque ». */
function differs(blockLabel: string, noted: string): boolean {
	const [a, b] = [words(blockLabel).slice(1), words(noted).filter(w => w !== words(blockLabel)[0])];
	const extra = (x: string[], y: string[]) => x.some(w => !y.some(o => sameWord(w, o)));
	return !MEALS.test(words(blockLabel)[0] ?? '') && extra(a, b) && extra(b, a);
}

/** Bien la même activité, pas seulement un mot en commun ni un repas pour un autre. */
export const isSameActivity = (blockLabel: string, noted: string): boolean =>
	sameActivity(blockLabel, noted) && !differs(blockLabel, noted) && (fold(blockLabel) === fold(noted) || words(noted).includes(words(blockLabel)[0]));

/** Même ajout du jour, reformulé par l'IA d'une lecture à l'autre ? */
export function sameAdd(a: string, b: string): boolean {
	if (a === b) return true;
	const [short, long] = [words(a), words(b)].sort((x, y) => x.length - y.length);
	return short.length > 0 && (short.length > 1 || long.length === 1) && short.every(w => long.some(o => sameWord(w, o)));
}

/** « test » et « tester », « range » et « rangement ». */
const sameWord = (a: string, b: string): boolean => a.startsWith(b) || b.startsWith(a);

/** Chose à faire déjà notée aujourd'hui, même autrement (« lessive » pour « ménage : lessive ») ? */
export function sameThing(asked: string, noted: string | undefined): boolean {
	if (!noted) return false;
	const [want, have] = [words(asked), words(noted)];
	return sameAdd(fold(asked), fold(noted)) || (want.length > 0 && want.every(w => have.some(o => sameWord(w, o))));
}

export const ADD = 'add:';
export const hasId = (ids: Iterable<string>, id: string): boolean => {
	for (const other of ids) {
		if (other === id || (id.startsWith(ADD) && other.startsWith(ADD) && sameAdd(id.slice(ADD.length), other.slice(ADD.length)))) return true;
	}
	return false;
};

const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }): boolean => a.start < b.end && a.end > b.start;

/** Applique les contraintes du jour aux blocs de la semaine type. */
export function constrainedBlocks(blocks: PlanBlock[], constraints: DayConstraints | undefined, now: number): PlanBlock[] {
	if (!constraints) return blocks;
	const out = blocks.filter(b => !constraints.skip.includes(b.id)).map(b => {
		const change = constraints.changes.find(c => c.id === b.id);
		if (!change) return b;
		const next = { ...b, ...(change.anytime ? { anytime: true } : {}) };
		if (change.start !== undefined) {
			next.start = change.start;
			next.pinned = true;
			delete next.earliest;
			delete next.latest;
		}
		if (change.duration !== undefined && b.duration > 0) {
			// Un essentiel (repas, douche) ne descend jamais sous son minimum
			next.duration = b.kind === 'essential' ? Math.max(b.min, change.duration) : change.duration;
			next.min = Math.min(b.min, next.duration);
		}
		return next;
	});
	constraints.add.forEach(a => out.push({
		id: `${ADD}${fold(a.label)}`,
		label: a.label,
		kind: a.essential ? 'essential' : 'flexible',
		start: a.start ?? a.around ?? Math.max(a.earliest ?? 0, Math.min(now, a.latest !== undefined ? a.latest - a.duration : now), 9 * 60),
		duration: a.duration,
		min: a.duration,
		earliest: a.earliest,
		// Sans heure donnée, tout le reste de la journée convient
		latest: a.latest ?? (a.start !== undefined ? undefined : a.around !== undefined ? 29 * 60 : 24 * 60),
		...(a.start !== undefined ? { pinned: true } : a.around !== undefined ? { anytime: true } : { floating: true })
	}));
	return out.sort((a, b) => a.start - b.start || a.duration - b.duration);
}

/** Moment où un bloc peut être placé. */
const bounds = (b: PlanBlock) => ({
	from: b.earliest ?? (b.kind === 'essential' ? b.start - EARLIER : b.start),
	to: b.latest ?? b.start + b.duration + LATER
});

function notedBy(b: PlanBlock, noted: BusyItem[]): BusyItem[] {
	const window = b.kind === 'fixed' ? { start: b.start, end: b.start + b.duration } : { start: bounds(b).from, end: bounds(b).to };
	return noted.filter(o => overlaps(o, window) && sameActivity(b.label, o.label));
}

const isNoted = (b: PlanBlock, noted: BusyItem[]): boolean => notedBy(b, noted).length > 0;

/** Blocs de la semaine type qui valent aujourd'hui (« avec sport », « sans sport »). */
export function activeWeek(input: Pick<PlanInput, 'blocks' | 'busy' | 'constraints' | 'removed' | 'done'>): PlanBlock[] {
	const removed = new Set((input.removed ?? []).map(baseId));
	const done = new Set((input.done ?? []).map(baseId));
	const noted = [...input.busy, ...(input.constraints?.busy ?? [])];
	// Une activité a lieu aujourd'hui si elle est prévue, faite, ou notée à une autre heure
	const happens = (name: string): boolean => input.blocks.some(b => fold(b.label).includes(name)
		&& !input.constraints?.skip.includes(b.id)
		&& (!removed.has(b.id) || done.has(b.id) || noted.some(o => sameActivity(b.label, o.label))));
	return input.blocks.filter(b => (!b.onlyWith || happens(b.onlyWith)) && !(b.unless && happens(b.unless)));
}

/** Repas dont l'heure est venue et dont rien ne dit s'il est déjà pris. */
export function mealsToAsk(input: PlanInput): PlanBlock[] {
	const removed = new Set((input.removed ?? []).map(baseId));
	const noted = [...input.busy, ...(input.constraints?.busy ?? [])];
	return constrainedBlocks(activeWeek(input), input.constraints, input.now).filter(b =>
		b.duration > 0 && b.kind !== 'fixed' && b.kind !== 'filler' && !b.id.startsWith(ADD) && isMeal(b.label)
		&& input.now >= b.start - ASK_BEFORE && input.now <= bounds(b).to - b.min
		&& !removed.has(b.id) && !isNoted(b, noted)
		// Prévu plus tôt dans la journée et commencé : il a suivi le planning
		&& !(input.previous ?? []).some(p => baseId(p.id) === b.id && p.start < input.now));
}

export function planDay(input: PlanInput): PlanResult {
	const { busy } = input;
	const now = Math.ceil(input.now / STEP) * STEP;
	const removed = new Set((input.removed ?? []).map(baseId));
	const noted = [...busy, ...(input.constraints?.busy ?? [])];
	const week = activeWeek(input);

	const covered: PlanResult['covered'] = [];
	const already: string[] = [];
	const requested = new Set<string>();
	const constraints = input.constraints && {
		...input.constraints,
		add: input.constraints.add.filter(a => {
			const { asked, evening, morning } = askedWords(a.label);
			if (a.start !== undefined) return true;
			if (busy.some(o => sameThing(a.label, o.label)) || hasId(input.done ?? [], `${ADD}${fold(a.label)}`)) {
				already.push(a.label);
				return false;
			}
			if (!asked.length) return true;
			const by = week.find(b => !(evening && b.start < 17 * 60) && !(morning && b.start >= 12 * 60) && b.kind !== 'filler' && b.duration > 0 && !input.constraints?.skip.includes(b.id) && !removed.has(b.id)
				&& (b.latest ?? b.start + b.duration + LATER) - b.min >= now
				&& asked.every(w => words(b.label).includes(w)));
			if (by) {
				covered.push({ label: a.label, by: by.label });
				requested.add(by.id);
			}
			return !by;
		}).map(a => (a.start === undefined && a.latest !== undefined && a.latest - a.duration < now ? { ...a, latest: undefined } : a))
			.map(a => (a.start === undefined && a.earliest === undefined && askedWords(a.label).evening ? { ...a, earliest: 18 * 60 } : a))
	};
	const wanted = constrainedBlocks(week, constraints, now).map(b => (requested.has(b.id) ? { ...b, anytime: true } : b));
	const template = wanted.filter(b => !hasId(removed, b.id));
	const placed: PlacedBlock[] = [];
	const left: string[] = [];
	const consumed = new Set<string>();

	const place = (b: Pick<PlanBlock, 'id' | 'label' | 'private'> & { kind: BlockKind }, start: number, end: number): PlacedBlock => {
		const block: PlacedBlock = { id: b.id, label: b.label, kind: b.kind, start, end, ...(b.private ? { private: true } : {}) };
		placed.push(block);
		return block;
	};
	const occupied = () => [...busy, ...placed].filter(o => o.end > o.start);
	const isFree = (start: number, end: number) => !occupied().some(o => overlaps(o, { start, end }));

	// 1. Moments pris annoncés dans les contraintes et absents de l'agenda comme de la note
	for (const b of constraints?.busy ?? []) {
		const id = `busy:${b.start}:${fold(b.label)}`;
		const known = busy.some(o => overlaps(o, b) && Math.abs(o.start - b.start) <= 15);
		if (!known && !removed.has(id)) place({ id, label: b.label, kind: 'fixed' }, b.start, b.end);
	}
	const taken = occupied();

	// 2. Ce qui a déjà commencé reste tel quel, coupé si un imprévu est arrivé ;
	// ce qui a été déplacé à la main reste exactement là où il a été mis
	for (const prev of input.previous ?? []) {
		const id = baseId(prev.id);
		if ((prev.start >= input.now && !prev.moved) || removed.has(id) || id.startsWith('busy:') || constraints?.skip.includes(id)) continue;
		const conflict = prev.moved ? undefined : taken.filter(o => overlaps(o, prev)).sort((a, b) => a.start - b.start)[0];
		const end = conflict ? conflict.start : prev.end;
		const wanted = template.find(b => b.id === id);
		// Écourté par un imprévu : il n'en reste peut-être pas assez pour que ça compte
		const enough = !conflict ? 0 : prev.kind === 'filler' ? STEP : wanted?.min ?? STEP;
		if (prev.end > prev.start && end - prev.start < enough) continue;
		placed.push({ ...prev, end });
		// Déplacé d'un seul morceau, un remplissage ne revient pas en plus à son heure habituelle
		if (prev.kind !== 'filler' || (prev.moved && !(input.previous ?? []).some(p => p !== prev && baseId(p.id) === id))) consumed.add(id);
	}

	const doubtful: PlanResult['doubtful'] = [];
	const alreadyNoted = (b: PlanBlock): boolean => {
		const lines = notedBy(b, noted);
		if (!lines.length || lines.some(o => !differs(b.label, o.label ?? ''))) return lines.length > 0;
		// Ressemblance vague : une activité redemandée est placée, une autre est écartée en le disant
		if (b.anytime || b.pinned) return false;
		if (!doubtful.some(x => x.label === b.label)) doubtful.push({ label: b.label, by: lines[0].label ?? '' });
		return true;
	};
	// Dents, douche… à 13 h, ceux du matin sont faits ; sauf s'ils avaient été repoussés
	const assumed: string[] = [];
	const routineDone = (b: PlanBlock): boolean => {
		if (b.kind !== 'essential' || b.floating || b.pinned || b.anytime || isMeal(b.label)) return false;
		// Heure prise par autre chose : on compte à partir de la fin de cette occupation
		let end = b.start + b.duration;
		for (const o of [...noted].sort((x, y) => x.start - y.start)) if (overlaps(o, { start: b.start, end })) end = Math.max(end, o.end);
		if (end + ASSUMED > now) return false;
		if ((input.previous ?? []).some(p => baseId(p.id) === b.id && p.end > input.now)) return false;
		if (bounds(b).to - b.min >= now) assumed.push(b.label);
		return true;
	};
	// Repas déjà pris ou noté (restaurant, invitation) : rien à cuisiner juste avant
	const pointless = (b: PlanBlock): boolean => {
		if (!words(b.label).some(w => COOKING.test(w))) return false;
		const meal = wanted.slice(wanted.indexOf(b) + 1).find(x => MEALS.test(words(x.label)[0] ?? ''));
		return Boolean(meal && meal.start - b.start <= EARLIER && (removed.has(meal.id) || alreadyNoted(meal)));
	};
	const todo = template.filter(b => b.duration > 0 && !hasId(consumed, b.id) && (b.kind === 'filler' || !(alreadyNoted(b) || pointless(b) || routineDone(b))));

	// 3. Fin de journée : dernier repère de la semaine type (coucher), repoussé si une sortie finit plus tard
	const last = template.filter(b => !b.pinned || b.duration === 0).pop();
	let dayEnd = last && last.duration === 0 && last.start >= 18 * 60 ? last.start : Math.max(24 * 60, ...template.map(b => b.start + b.duration));
	const late = taken.filter(o => o.start < dayEnd && o.end > dayEnd);
	if (late.length) dayEnd = Math.max(...late.map(o => o.end));

	// 4. Heures fixes
	for (const b of todo.filter(x => x.kind === 'fixed')) {
		const end = b.start + b.duration;
		if (end <= now) continue;
		if (isFree(b.start, end)) place(b, b.start, end);
		else left.push(b.label);
	}

	// Heures demandées aujourd'hui : respectées si c'est libre, sinon au plus près comme les autres
	const pinned = new Set<string>();
	for (const b of todo.filter(x => x.pinned && (x.kind === 'essential' || x.kind === 'flexible'))) {
		// « Maintenant » : l'heure donnée a quelques minutes de retard sur l'arrondi
		const start = b.start < now && now - b.start <= 2 * STEP ? now : b.start;
		if (start < now || !isFree(start, start + b.duration)) continue;
		place(b, start, start + b.duration);
		pinned.add(b.id);
		// Demandé après l'heure du coucher : le coucher suit
		if (b.start >= 18 * 60) dayEnd = Math.max(dayEnd, start + b.duration);
	}

	/** Premier trou assez grand à partir de `from`, rempli autant que possible. */
	const firstGap = (b: PlanBlock, from = now): boolean => {
		for (let start = Math.max(now, Math.ceil(from / STEP) * STEP); start + b.min <= dayEnd; start += STEP) {
			for (let duration = b.duration; duration >= b.min && duration > 0; duration -= STEP) {
				if (start + duration > dayEnd || !isFree(start, start + duration)) continue;
				place(b, start, start + duration);
				return true;
			}
		}
		return false;
	};
	const later: PlanBlock[] = [];
	/** Déjà prévu plus tard aujourd'hui, hors de son heure habituelle : il y reste. */
	const keepSlot = (b: PlanBlock): boolean => {
		const was = b.floating ? undefined : (input.previous ?? []).find(p => baseId(p.id) === b.id && p.start >= now && p.end > p.start);
		if (!was) return false;
		for (let duration = b.duration; duration >= b.min && duration > 0; duration -= STEP) {
			if (!isFree(was.start, was.start + duration)) continue;
			place(b, was.start, was.start + duration);
			return true;
		}
		if (!firstGap(b)) left.push(b.label);
		return true;
	};
	const miss = (b: PlanBlock) => {
		if (keepSlot(b)) return;
		// Demandé aujourd'hui : l'heure habituelle ne compte plus
		if (b.anytime) {
			if (!firstGap(b)) left.push(b.label);
			return;
		}
		// Souple et sans limite écrite : une dernière chance dans les trous, après le remplissage
		if (b.kind === 'flexible' && b.latest === undefined && !b.floating && Math.min(bounds(b).to, dayEnd) - b.min >= now) {
			later.push(b);
			return;
		}
		// L'heure est déjà passée : ce n'est pas un oubli, rien à signaler
		if (Math.min(bounds(b).to, dayEnd) - b.min >= now) left.push(b.label);
	};

	// 5. Essentiels : au plus près de l'heure voulue, dans l'ordre, un peu plus courts s'il le faut
	const essential = todo.filter(x => x.kind === 'essential' && !pinned.has(x.id)).sort((a, b) => Number(!!a.floating) - Number(!!b.floating));
	let after = 0;
	for (const b of essential) {
		const { from, to } = bounds(b);
		const search = (lo: number) => {
			let best: { start: number; duration: number; cost: number } | null = null;
			const limit = Math.min(to, dayEnd);
			for (let duration = b.duration; duration >= b.min && duration > 0; duration -= STEP) {
				for (let start = Math.ceil(lo / STEP) * STEP; start + duration <= limit; start += STEP) {
					const cost = Math.abs(start - b.start) + b.duration - duration;
					if ((!best || cost < best.cost) && isFree(start, start + duration)) best = { start, duration, cost };
				}
			}
			return best;
		};
		const lo = Math.max(from, now);
		const best = (b.floating ? null : search(Math.max(lo, after))) ?? search(lo);
		if (!best) miss(b);
		else {
			const { end } = place(b, best.start, best.start + best.duration);
			if (!b.floating) after = end;
		}
	}

	// 6. Souples : à l'heure voulue ou après, avant le prochain essentiel si possible ;
	// les ajouts sans heure ensuite, dans le premier trou assez grand
	const at = (b: PlanBlock) => placed.find(p => p.id === b.id);
	const flexible = todo.filter(x => x.kind === 'flexible' && !pinned.has(x.id));
	// Un ajout sans heure ne passe pas avant le lever d'un jour à venir
	const wake = template.filter(b => b.kind === 'essential' && !b.id.startsWith(ADD)).map(at).filter((p): p is PlacedBlock => !!p).sort((a, b) => a.start - b.start)[0];
	const up = wake && wake.start >= now && wake.start < 12 * 60 ? wake.end : now;
	for (const b of [...flexible.filter(x => !x.floating), ...flexible.filter(x => x.floating)]) {
		const index = template.indexOf(b);
		const before = b.floating ? [] : template.slice(0, index).filter(x => !x.floating).map(at).filter((p): p is PlacedBlock => !!p && p.kind !== 'filler');
		const next = b.floating ? undefined : template.slice(index + 1).filter(x => !x.floating && x.kind === 'essential' && x.duration > 0).map(at).find(p => p && p.start >= b.start);
		const { from, to } = bounds(b);
		const lo = Math.max(from, b.floating ? up : now, ...before.map(p => p.end));
		const limit = Math.min(to, dayEnd);
		const search = (start: number, end: number): [number, number] | null => {
			for (let duration = b.duration; duration >= b.min && duration > 0; duration -= STEP) {
				for (let s = Math.ceil(start / STEP) * STEP; s + duration <= end; s += STEP) {
					if (isFree(s, s + duration)) return [s, s + duration];
				}
			}
			return null;
		};
		const slot = (next ? search(lo, Math.min(limit, next.start)) : null) ?? search(next ? Math.max(lo, next.end) : lo, limit);
		if (slot) place(b, slot[0], slot[1]);
		else miss(b);
	}

	// 7. Remplissage des trous restants
	for (const b of todo.filter(x => x.kind === 'filler')) {
		const to = Math.min(b.start + b.duration, dayEnd);
		let cursor = Math.max(b.start, now);
		while (cursor < to) {
			const nextBusy = occupied().filter(o => o.end > cursor && o.start < to).sort((x, y) => x.start - y.start)[0];
			const end = nextBusy ? Math.min(nextBusy.start, to) : to;
			const running = placed.find(p => baseId(p.id) === b.id && p.end === cursor && !p.moved);
			if (running && end > cursor) running.end = end;
			else if (end - cursor >= b.min) {
				let id = b.id;
				for (let n = 2; placed.some(p => p.id === id); n++) id = `${b.id}~${n}`;
				place({ ...b, id }, cursor, end);
			}
			if (!nextBusy) break;
			cursor = Math.max(cursor, nextBusy.end);
		}
	}

	// Jamais plus tôt que d'habitude : une lecture du soir ne passe pas au matin
	for (const b of later) if (!firstGap(b, bounds(b).from)) left.push(b.label);

	// 8. Repères (lever, coucher)
	for (const b of template.filter(x => x.duration === 0 && !consumed.has(x.id))) {
		const start = b === last && b.start >= 18 * 60 ? dayEnd : b.start;
		if (start >= now) place(b, start, start);
	}

	return { blocks: placed.sort((a, b) => a.start - b.start || a.end - b.end), left: [...new Set(left)], covered, assumed, doubtful, already };
}
