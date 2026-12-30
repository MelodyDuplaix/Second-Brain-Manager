import { PlacedBlock, PlanBlock, baseId } from '../models/dayPlanner';
import type { BusyItem } from './dayPlannerEngine';

/* ==========================================================================
   Retouche d'un planning existant : seul ce qui est demandé change. Les blocs
   gênés sont décalés juste ce qu'il faut, le remplissage cède la place, et tout
   le reste garde son heure, y compris ce qui a été déplacé à la main.
   ========================================================================== */

/** Un changement demandé, sur un bloc désigné par son identifiant. */
export type PlanEdit =
	| { op: 'remove'; id: string }
	| { op: 'resize'; id: string; duration: number }
	/** À cette heure précise */
	| { op: 'place'; id: string; start: number; duration?: number; /** Remplissage devenu une vraie activité (« Dune ») : il a sa place, comme les autres */ solid?: boolean }
	/** À une bonne place : près de `around`, entre `from` et `to` */
	| { op: 'fit'; id: string; around?: number; from?: number; to?: number; duration?: number; /** Seulement dans un trou, sans rien décaler */ gentle?: boolean; solid?: boolean };

export interface EditInput {
	/** Planning en cours, tel que la note le montre */
	current: PlacedBlock[];
	/** Agenda et lignes de l'utilisateur : jamais déplacés */
	busy: BusyItem[];
	now: number;
	/** Blocs de la semaine type, ajouts et moments pris que les changements peuvent désigner */
	known: PlanBlock[];
	edits: PlanEdit[];
	/** Remplissages qui peuvent revenir même s'il n'en reste rien */
	fillers?: string[];
}

export interface EditResult {
	blocks: PlacedBlock[];
	/** Intitulés qui n'ont pas ou plus de place */
	left: string[];
	/** Identifiants des blocs restés à leur heure, faute de place au moment demandé */
	stuck: string[];
}

interface Span { start: number; end: number }
interface Item extends PlacedBlock { min: number }

const STEP = 5;
/** Le coucher peut glisser jusque-là avant qu'un bloc souple ne saute */
const BED_SLACK = 30;
/** Un trou libre plus loin que cela de l'heure voulue : mieux vaut décaler la suite */
const NEAR = 45;
/** Un morceau de remplissage plus court ne sert à rien */
const SCRAP = 10;
const EVENING = 18 * 60;
/** Deux blocs aussi proches se suivent : l'un entraîne l'autre */
const LINKED = 10;

const overlaps = (a: Span, b: Span): boolean => a.start < b.end && a.end > b.start;
const length = (b: Span): number => b.end - b.start;
const ceil = (minutes: number): number => Math.ceil(minutes / STEP) * STEP;

/** Dernier repère de la semaine type : le coucher. */
export const bedOf = (known: PlanBlock[]): PlanBlock | undefined =>
	known.filter(k => k.duration === 0 && k.start >= EVENING).sort((a, b) => a.start - b.start).pop();

/** Bloc dont l'heure ou la durée change : sa ligne sera réécrite. */
function moved(item: Item, start: number, end: number): Item {
	if (item.start === start && item.end === end) return item;
	const { raw: _raw, moved: _moved, resized: _resized, gone: _gone, ...rest } = item;
	return { ...rest, start, end };
}

/** Raccourcit de quelques minutes le bloc qui a le plus de marge, les essentiels en dernier ; faux si aucun n'en a. */
function shorten(blocks: Item[], sizes: Map<string, number>): boolean {
	const slack = (b: Item): number => (sizes.get(b.id) as number) - b.min;
	const [soft] = blocks.filter(b => slack(b) > 0).sort((a, b) => Number(a.kind === 'essential') - Number(b.kind === 'essential') || slack(b) - slack(a));
	if (!soft) return false;
	sizes.set(soft.id, (sizes.get(soft.id) as number) - Math.min(STEP, slack(soft)));
	return true;
}

/** Retire un intervalle du remplissage, coupé en deux s'il le faut. */
function carve(items: Item[], hole: Span): Item[] {
	const ids = new Set(items.map(i => i.id));
	return items.flatMap(item => {
		if (item.kind !== 'filler' || !overlaps(item, hole)) return [item];
		const parts = [[item.start, hole.start], [hole.end, item.end]].filter(([from, to]) => to - from >= SCRAP);
		return parts.map(([from, to], n) => {
			const part = moved(item, from, to);
			if (!n) return part;
			let k = 2;
			while (ids.has(`${baseId(item.id)}~${k}`)) k++;
			const id = `${baseId(item.id)}~${k}`;
			ids.add(id);
			return { ...part, id };
		});
	});
}

/** Ce qui reste libre dans un intervalle. */
function free(span: Span, taken: Span[]): Span[] {
	const out: Span[] = [];
	let cursor = span.start;
	for (const o of taken.filter(b => b.end > b.start && overlaps(b, span)).sort((a, b) => a.start - b.start)) {
		if (o.start > cursor) out.push({ start: cursor, end: o.start });
		cursor = Math.max(cursor, o.end);
	}
	return cursor < span.end ? [...out, { start: cursor, end: span.end }] : out;
}

/** Intervalles qui se touchent réunis en un seul. */
function merge(spans: Span[]): Span[] {
	const out: Span[] = [];
	for (const s of [...spans].sort((a, b) => a.start - b.start)) {
		const last = out[out.length - 1];
		if (last && s.start <= last.end) last.end = Math.max(last.end, s.end);
		else out.push({ ...s });
	}
	return out;
}

export function editPlan(input: EditInput): EditResult {
	const now = ceil(input.now);
	const bed = bedOf(input.known)?.id;
	const define = (id: string): PlanBlock | undefined => input.known.find(k => k.id === id);
	const left = new Set<string>();
	const stuck = new Set<string>();
	const freed: Span[] = [];
	/** Placés à l'heure dite dans cette demande : la suite ne les bouge plus */
	const settled = new Set<string>();

	let items = input.current.map((b): Item => {
		const def = define(baseId(b.id));
		return { ...b, min: Math.min(length(b), b.kind === 'fixed' ? length(b) : def?.min ?? length(b)) };
	});

	const isWall = (b: Item): boolean => b.kind === 'fixed' || b.id.startsWith('busy:') || settled.has(b.id);
	const walls = (list: Item[]): Span[] => [...input.busy, ...list.filter(isWall)].filter(w => w.end > w.start);

	/** Première place à partir de `start` hors des moments pris. */
	const skipWalls = (start: number, duration: number, list: Item[], except?: Span): number => {
		let at = start;
		for (let wall; (wall = walls(list).find(w => overlaps(w, { start: at, end: at + Math.max(1, duration) }) && !(except && overlaps(w, except))));) at = wall.end;
		return at;
	};

	/**
	 * Met `item` en place et décale ce qu'il gêne, en chaîne et sans changer l'ordre. Si le coucher
	 * recule, les blocs décalés sont d'abord raccourcis jusqu'à leur minimum, puis les souples sautent.
	 * `pushFrom` : fin d'avant, quand un bloc s'allonge. `spare` : à laisser côte à côte.
	 */
	interface Inserted { items: Item[]; late: number; dropped: string[] }
	const insert = (list: Item[], item: Item, pushFrom = item.start, spare: (b: Item) => boolean = () => false): Inserted => {
		const first = squeeze(list, item, pushFrom, spare, true);
		if (first.late <= 0 && !first.dropped.length) return first;
		// Plutôt écourter le bloc d'avant que faire sauter quelque chose
		const second = squeeze(list, item, pushFrom, spare, false);
		return second.dropped.length < first.dropped.length || (second.dropped.length === first.dropped.length && second.late < first.late) ? second : first;
	};
	const squeeze = (list: Item[], item: Item, pushFrom: number, spare: (b: Item) => boolean, gentle: boolean): Inserted => {
		const rest = list.filter(b => b.id !== item.id);
		// Entièrement passé : c'est un fait, il ne pousse rien
		if (item.end <= input.now && item.end > item.start) {
			// Sauf ce qui aurait dû commencer pendant ce temps : cela a commencé juste après
			const waiting = rest.find(b => b.kind !== 'filler' && !isWall(b) && !spare(b) && b.start >= item.start && b.start < item.end && b.end > input.now);
			const begin = waiting ? skipWalls(item.end, length(waiting), rest, waiting) : now;
			return waiting ? squeeze([...rest, item], moved(waiting, begin, begin + length(waiting)), waiting.end, spare, gentle) : { items: [...rest, item], late: 0, dropped: [] };
		}
		const ids = new Set(list.map(b => b.id));
		// Interrompu en cours de route : ce qui restait à faire reprend après
		const others = rest.flatMap(b => {
			const remains = b.end - item.start;
			if (b.kind === 'filler' || isWall(b) || spare(b) || b.start >= input.now || b.end <= input.now || !overlaps(b, item) || item.start - b.start < SCRAP || remains < SCRAP) return [b];
			let k = 2;
			while (ids.has(`${baseId(b.id)}~${k}`)) k++;
			const id = `${baseId(b.id)}~${k}`;
			ids.add(id);
			return [moved(b, b.start, item.start), { ...moved(b, item.start, b.end), id, min: Math.min(remains, Math.max(SCRAP, b.min - (item.start - b.start))) }];
		});
		const target: Span = { start: item.start, end: item.end };
		const movers = others
			.filter(b => b.kind !== 'filler' && !isWall(b) && !spare(b) && (b.end > input.now || b.start === b.end) && (b.start >= pushFrom || overlaps(b, target)))
			.sort((a, b) => a.start - b.start || a.end - b.end);
		const sizes = new Map(movers.map(b => [b.id, length(b)]));
		const gone = new Set<string>();
		const solve = (): Item[] => {
			const placed = [{ was: pushFrom, now: item.end }];
			return movers.filter(b => !gone.has(b.id)).map(b => {
				const size = sizes.get(b.id) as number;
				let start = b.start;
				if (b.start < item.start && overlaps(b, target)) {
					// Assez long pour finir avant : seulement écourté
					const kept = item.start - b.start;
					if (kept >= (gentle ? Math.max(b.min, length(b) / 2) : b.min) && b.min < length(b)) return moved(b, b.start, item.start);
					start = item.end;
				}
				start = Math.max(start, ...placed.filter(p => p.was <= b.start).map(p => p.now));
				if (start !== b.start) start = skipWalls(start, size, others, b);
				placed.push({ was: b.end, now: start + size });
				return moved(b, start, start + size);
			});
		};
		let out = solve();
		const ended = movers.find(b => b.id === bed);
		const limit = ended?.start ?? Math.max(24 * 60, ...others.map(b => b.end));
		const lateness = (): number => (ended ? (out.find(b => b.id === bed) as Item).start - limit : Math.max(0, ...out.map(b => b.end - limit)));
		const shifted = (): Item[] => out.filter(b => b.id !== bed && b.start !== (movers.find(m => m.id === b.id) as Item).start).reverse();
		// Une chose voulue après le coucher : le coucher suit
		const allowed = item.end > limit ? Infinity : BED_SLACK;
		const dropped: string[] = [];
		while (lateness() > Math.max(0, item.end - limit)) {
			if (!shorten(shifted(), sizes)) break;
			out = solve();
		}
		// « avant 23:30 » dans la semaine type : plus court, ou pas du tout, mais pas plus tard
		for (let over; (over = shifted().find(b => { const latest = define(baseId(b.id))?.latest; return b.kind === 'flexible' && latest !== undefined && b.end > latest && (movers.find(m => m.id === b.id) as Item).end <= latest; }));) {
			const size = length(over) - (over.end - (define(baseId(over.id))?.latest as number));
			if (size >= over.min) sizes.set(over.id, size);
			else {
				gone.add(over.id);
				dropped.push(over.label);
			}
			out = solve();
		}
		while (lateness() > allowed) {
			const soft = shifted().find(b => b.kind === 'flexible');
			if (!soft) break;
			gone.add(soft.id);
			dropped.push(soft.label);
			out = solve();
		}
		const changed = out.filter(b => !movers.includes(b));
		let result = [...others.filter(b => !movers.includes(b)), ...out, item];
		for (const span of [item, ...changed]) if (span.end > span.start) result = carve(result, span);
		return { items: result, late: lateness(), dropped };
	};

	/** Heure libre de rendez-vous la plus proche, avant ou après. */
	const nearest = (start: number, size: number): number => {
		const blocked = (at: number): boolean => walls(items).some(w => overlaps(w, { start: at, end: at + size }));
		if (size <= 0 || !blocked(start)) return start;
		const after = skipWalls(start, size, items);
		let before = start;
		while (before >= now && blocked(before)) before -= STEP;
		return before >= now && start - before < after - start ? before : after;
	};

	/** Le coucher avance : la soirée se termine avant lui, plus courte d'abord, puis plus tôt. */
	const endBy = (limit: number): void => {
		const chain = items.filter(b => b.kind !== 'filler' && !isWall(b) && b.id !== bed && b.start >= input.now).sort((a, b) => b.end - a.end || b.start - a.start);
		const sizes = new Map(chain.map(b => [b.id, length(b)]));
		const gone = new Set<string>();
		const solve = (): Item[] => {
			let cursor = limit;
			return chain.filter(b => !gone.has(b.id)).map(b => {
				const size = sizes.get(b.id) as number;
				let end = Math.min(b.start + size, cursor);
				if (end !== b.end) for (let wall; (wall = walls(items).find(w => overlaps(w, { start: end - size, end }) && !overlaps(w, b)));) end = wall.start;
				// Côte à côte à l'origine : l'un ne repousse pas l'autre
				cursor = Math.min(cursor, end - size);
				return moved(b, end - size, end);
			});
		};
		let out = solve();
		const pulled = (): Item[] => out.filter(b => b.end !== (chain.find(c => c.id === b.id) as Item).end || length(b) !== length(chain.find(c => c.id === b.id) as Item));
		// Raccourcir passe avant avancer un essentiel, et sauter vient en dernier
		while (pulled().some(b => b.kind === 'essential' && length(b) >= 20) || pulled().some(b => b.start < now)) {
			const list = pulled();
			if (!shorten(list, sizes)) {
				const soft = list.some(b => b.start < now) ? list.find(b => b.kind === 'flexible') : undefined;
				if (!soft) break;
				gone.add(soft.id);
				left.add(soft.label);
			}
			out = solve();
		}
		items = [...items.filter(b => !chain.some(c => c.id === b.id)), ...out];
		for (const span of [{ start: limit, end: Infinity }, ...pulled()]) if (span.end > span.start) items = carve(items, span);
	};

	const apply = (res: Inserted): void => {
		items = res.items;
		res.dropped.forEach(label => left.add(label));
	};

	/** Un ciné à l'heure du dîner : le dîner (et sa cuisine) passe avant si c'est plus près de son heure. */
	const advance = (taken: Span): void => {
		const meal = items.find(b => b.kind === 'essential' && !isWall(b) && !b.moved && length(b) >= 20 && b.start >= now && overlaps(b, taken));
		if (!meal) return;
		const back = meal.end - taken.start;
		if (back <= 0 || taken.end - meal.start <= 60 || back > taken.end - meal.start) return;
		const group = [meal];
		for (let before; (before = items.find(b => b.kind === 'essential' && !isWall(b) && !b.moved && b.end > b.start && b.end <= group[0].start && group[0].start - b.end <= LINKED && b.start >= now));) group.unshift(before);
		const next = group.map(b => moved(b, b.start - back, b.end - back));
		const solid = [...walls(items), ...items.filter(b => b.kind !== 'filler' && !group.includes(b) && b.end > b.start)];
		if (next.some(b => b.start < now || solid.some(o => overlaps(o, b)))) return;
		items = [...items.filter(b => !group.includes(b)), ...next];
		for (const b of next) items = carve(items, b);
	};

	/** Ce qu'une chose retirée avait poussé reprend son heure, si elle est libre. */
	const release = (gap: Span): void => {
		const away = items.flatMap(b => {
			const def = b.kind === 'filler' || b.moved || isWall(b) || b.start < now || b.id.startsWith('add:') || b.id !== baseId(b.id) ? undefined : define(b.id);
			const concerned = def && (b.start >= gap.start ? def.start < b.start || length(b) < def.duration : def.start > b.start && def.start + def.duration >= gap.start);
			return def && def.kind !== 'filler' && concerned && def.start + def.duration > now ? [{ b, def }] : [];
		}).sort((x, y) => x.def.start - y.def.start || x.def.duration - y.def.duration);
		const rest = items.filter(b => b.kind !== 'filler' && !away.some(x => x.b === b));
		const attempt = (grow: boolean): Item[] | undefined => {
			const placed: Item[] = [];
			for (const { b, def } of away) {
				const size = grow ? Math.max(def.duration, length(b)) : length(b);
				const solid = [...input.busy, ...rest, ...placed];
				let start = Math.max(now, def.start);
				const last = Math.max(b.start, def.start);
				// Un repère sans durée (le coucher) attend la fin de ce qui le chevauche
				const blocked = (): boolean => solid.some(o => o.end > o.start && (size > 0 ? overlaps(o, { start, end: start + size }) : o.start < start && o.end > start));
				while (start <= last && blocked()) start += STEP;
				if (start > last) return undefined;
				placed.push(moved(b, start, start + size));
			}
			return placed;
		};
		const back = attempt(true) ?? attempt(false);
		if (!back) return;
		away.forEach(({ b }, i) => { if (back[i] !== b) freed.push({ start: b.start, end: b.end }); });
		items = [...items.filter(b => !away.some(x => x.b === b)), ...back];
		for (const b of back) if (b.end > b.start) items = carve(items, b);
	};

	/** Le bloc désigné, prêt à être placé. */
	const build = (id: string, duration?: number, solid = false): Item | undefined => {
		const known = items.find(b => baseId(b.id) === id && b.end > input.now) ?? items.find(b => baseId(b.id) === id);
		const def = define(id);
		if (!known && !def) return undefined;
		const min = def?.kind === 'essential' ? def.min : 0;
		const size = Math.max(min, duration ?? (known ? length(known) : (def as PlanBlock).duration));
		const base: PlacedBlock = known ?? { id, label: (def as PlanBlock).label, kind: (def as PlanBlock).kind, start: 0, end: 0, ...(def?.private ? { private: true } : {}) };
		const block = { ...base, id: known?.id ?? id, start: 0, end: size, min: Math.min(size, def?.min ?? size) };
		return solid && block.kind === 'filler' ? { ...block, kind: 'flexible', min: Math.max(block.min, ceil(size * 0.75)) } : block;
	};
	/** Retire un bloc et retient la place qu'il laisse. */
	const take = (id: string): void => {
		for (const b of items.filter(x => baseId(x.id) === id && x.end > input.now)) {
			if (b.kind !== 'filler') freed.push({ start: Math.max(now, b.start), end: b.end });
		}
		items = items.filter(x => baseId(x.id) !== id || (x.kind === 'filler' && x.end <= input.now));
	};
	/** Remplissage voulu à un endroit : il n'y prend que ce qui est libre. */
	const pour = (block: Item, span: Span): void => {
		const taken = [...input.busy, ...items].filter(o => o.end > o.start && overlaps(o, span)).sort((a, b) => a.start - b.start);
		let cursor = span.start;
		let n = 0;
		for (const o of [...taken, { start: span.end, end: span.end }]) {
			if (o.start - cursor >= Math.max(SCRAP, define(baseId(block.id))?.min ?? 0)) {
				const ids = new Set(items.map(i => i.id));
				let id = baseId(block.id);
				for (n = 2; ids.has(id); n++) id = `${baseId(block.id)}~${n}`;
				items.push({ ...moved(block, cursor, o.start), id });
			}
			cursor = Math.max(cursor, o.end);
		}
	};

	// Un rendez-vous arrivé depuis sur un bloc du planning : le bloc lui laisse la place. Ce qui a
	// été posé à la main à côté d'une autre ligne y reste
	for (const b of input.busy.filter(x => x.end > now).sort((a, b) => a.start - b.start)) {
		const kept = (i: Item): boolean => Boolean(i.moved || (i.resized && i.start < input.now));
		if (!items.some(i => overlaps(i, b) && !kept(i) && !isWall(i))) continue;
		const wall: Item = { id: 'busy:', label: '', kind: 'fixed', start: b.start, end: b.end, min: length(b) };
		const res = insert(items, wall, wall.start, kept);
		apply({ ...res, items: res.items.filter(i => i !== wall) });
	}

	const order = { remove: 0, place: 1, resize: 2, fit: 3 };
	const edits = input.edits.map((e, i) => ({ e, i }))
		// Un moment pris passe avant le reste
		.sort((a, b) => order[a.e.op] - order[b.e.op] || Number(b.e.id.startsWith('busy:')) - Number(a.e.id.startsWith('busy:')) || a.i - b.i)
		.map(x => x.e);

	const extra = edits.filter(e => e.op === 'remove' && !edits.some(o => o.op !== 'remove' && /^(?:add|busy):/.test(o.id)));
	const gaps = items.filter(b => b.kind !== 'filler' && b.end > input.now && extra.some(e => e.id === baseId(b.id)));
	for (const edit of edits) if (edit.op === 'remove') take(edit.id);
	gaps.forEach(release);

	// Heures précises : tous ces blocs quittent leur place avant d'être posés, ils ne se poussent pas entre eux
	const first = input.known.filter(k => k.kind !== 'filler' && !k.id.startsWith('add:') && !k.id.startsWith('busy:')).sort((a, b) => a.start - b.start)[0]?.id;
	const wake = first ? input.current.find(b => baseId(b.id) === first) : undefined;
	const places = edits.filter((e): e is Extract<PlanEdit, { op: 'place' }> => e.op === 'place');
	const mentions = new Set(edits.map(e => e.id));
	for (const e of [...places]) {
		const old = items.find(b => b.id === e.id);
		if (!old) continue;
		if (e.id === wake?.id && e.start < old.start && e.start >= input.now) {
			// Lever plus tôt : ce qui s'enchaîne derrière suit, jusqu'au premier temps libre
			let end = old.end;
			for (const b of items.filter(x => x.kind !== 'filler' && x.start >= old.end && !isWall(x)).sort((a, b) => a.start - b.start)) {
				if (b.start - end > LINKED || mentions.has(baseId(b.id)) || b.start >= 12 * 60) break;
				places.push({ op: 'place', id: b.id, start: b.start - old.start + e.start });
				end = b.end;
			}
		}
		if (e.id === bed && e.start > old.start) {
			// Coucher plus tard : la dernière activité de la soirée le suit
			const tail = items.filter(b => b.kind !== 'filler' && !isWall(b) && b.end <= old.start && b.start >= now).sort((a, b) => b.end - a.end)[0];
			if (tail && old.start - tail.end <= LINKED && !mentions.has(baseId(tail.id))) places.push({ op: 'place', id: tail.id, start: tail.start + e.start - old.start });
		}
	}
	const exact = places.flatMap(e => {
		const block = build(e.id, e.duration, e.solid);
		const old = items.find(b => b.id === block?.id);
		return block ? [{ e, block, old }] : [];
	});
	for (const { e } of exact) take(e.id);
	for (const { e, block, old } of exact) {
		const size = block.end;
		if (block.kind === 'filler') {
			pour(block, { start: Math.max(now, e.start), end: Math.max(now, e.start) + size });
			continue;
		}
		if (e.id === bed && old && e.start < old.start) endBy(e.start);
		const isBusy = e.id.startsWith('busy:');
		if (isBusy) advance({ start: e.start, end: e.start + size });
		// Commencé ou passé : c'est ce qui a vraiment eu lieu
		const real = e.start < input.now;
		const start = isBusy || real ? e.start : nearest(e.start, size);
		const placed: Item = old?.start === start && length(old) === size ? { ...old, min: block.min } : { ...moved({ ...block, start: -1 }, start, start + size), ...(real && !isBusy ? { resized: true } : {}) };
		// Déjà côte à côte avant ce changement : ils le restent
		const beside = (b: Item): boolean => {
			const was = input.current.find(o => o.id === b.id);
			return Boolean(old && was && was.start === b.start && overlaps(was, old) && overlaps(b, placed));
		};
		apply(insert(items, placed, start, beside));
		if (e.id !== bed) settled.add(placed.id);
	}

	for (const edit of edits) {
		if (edit.op === 'resize') {
			const old = items.find(b => baseId(b.id) === edit.id && b.end > input.now) ?? items.find(b => baseId(b.id) === edit.id);
			if (!old || old.start === old.end) continue;
			const def = define(edit.id);
			// Un bloc commencé a vraiment duré ce temps-là ; sinon un essentiel garde son minimum
			const size = Math.max(def?.kind === 'essential' && old.start >= input.now ? def.min : STEP, edit.duration);
			const next = { ...moved(old, old.start, old.start + size), min: Math.min(old.min, size), ...(old.start < input.now ? { resized: true } : {}) };
			if (size === length(old)) continue;
			if (size < length(old)) {
				if (old.end > now) freed.push({ start: Math.max(now, next.end), end: old.end });
				items = items.map(b => (b === old ? next : b));
			} else if (old.kind === 'filler') {
				items = items.filter(b => b !== old);
				pour(old, { start: old.start, end: next.end });
			} else {
				const start = old.start < input.now ? old.start : nearest(old.start, size);
				if (start === old.start) apply(insert(items, next, old.end, b => overlaps(b, old)));
				else apply(insert(items.filter(b => b !== old), moved(next, start, start + size)));
			}
		}
		if (edit.op !== 'fit') continue;
		const block = build(edit.id, edit.duration, edit.solid);
		if (!block) continue;
		const [previous, given] = [items.filter(b => baseId(b.id) === edit.id), freed.length];
		take(edit.id);
		if (block.kind === 'filler') {
			const from = Math.max(now, edit.around ?? edit.from ?? now);
			pour(block, { start: from, end: Math.min(from + block.end, items.find(b => b.id === bed)?.start ?? Infinity) });
			continue;
		}
		// Rien avant le lever
		const up = items.find(b => b.id === wake?.id);
		const from = Math.max(now, edit.from ?? now, up && up.id !== block.id ? up.end : now);
		const night = items.find(b => b.id === bed)?.start ?? Math.max(24 * 60, ...items.map(b => b.end));
		// Demandé après le coucher : c'est le coucher qui suivra
		const asked = Math.max(from, edit.around ?? edit.from ?? 0);
		const to = Math.min(edit.to ?? Infinity, asked >= night ? Infinity : night);
		const want = Math.max(from, edit.around ?? from);
		const solid = [...input.busy, ...items.filter(b => b.kind !== 'filler')].filter(b => b.end > b.start);
		const at = (start: number, size: number): Item => moved({ ...block, start: -1 }, start, start + size);
		const gap = (reach: number): Item | undefined => {
			for (let size = block.end; size >= block.min && size > 0; size -= STEP) {
				let best: number | undefined;
				const last = Math.min(to - size, want + reach);
				for (let start = Math.max(ceil(from), ceil(want - reach)); start <= last; start += STEP) {
					if (best !== undefined && Math.abs(start - want) >= Math.abs(best - want)) continue;
					if (!solid.some(b => overlaps(b, { start, end: start + size }))) best = start;
				}
				if (best !== undefined) return at(best, size);
			}
			return undefined;
		};
		const precise = edit.around !== undefined;
		const near = gap(edit.gentle ? 120 : precise ? NEAR : 24 * 60);
		if (near) { apply(insert(items, near)); continue; }
		if (edit.gentle) { left.add(block.label); continue; }
		// Pas de trou à cet endroit : entre deux blocs, en décalant la suite
		const tries = [want, ...solid.map(b => b.end)]
			.filter(start => start >= from && start <= to && start + block.min <= (edit.to ?? Infinity) && !solid.some(b => b.start < start && b.end > start) && skipWalls(start, block.end, items) === start)
			.sort((a, b) => Math.abs(a - want) - Math.abs(b - want))
			.map(start => insert(items, at(start, block.end)))
			// Plutôt dire qu'il n'y a plus de place que repousser le coucher de deux heures
			.filter(x => x.late <= BED_SLACK || asked >= night);
		const smooth = tries.find(x => x.late <= 0 && !x.dropped.length);
		const far = smooth ? undefined : gap(24 * 60);
		const forced = precise || edit.from !== undefined || block.kind === 'essential' ? [...tries].sort((a, b) => a.dropped.length - b.dropped.length || a.late - b.late)[0] : undefined;
		if (smooth) apply(smooth);
		else if (far) apply(insert(items, far));
		else if (forced) apply(forced);
		else if (previous.length) {
			// Pas de place à ce moment : il reste où il était, il ne disparaît pas
			items = [...items.filter(b => baseId(b.id) !== edit.id), ...previous];
			freed.length = given;
			stuck.add(edit.id);
		} else left.add(block.label);
	}

	// Place laissée libre : le remplissage de ce moment la reprend
	for (const hole of merge(freed)) {
		for (const def of input.known.filter(k => k.kind === 'filler')) {
			if (!items.some(b => baseId(b.id) === def.id) && !input.fillers?.includes(def.id)) continue;
			const whole = { start: Math.max(now, hole.start, def.start), end: Math.min(hole.end, def.start + def.duration) };
			for (const span of free(whole, [...input.busy, ...items])) {
				const before = items.find(b => baseId(b.id) === def.id && b.end === span.start);
				const after = items.find(b => baseId(b.id) === def.id && b.start === span.end);
				if (before) items = items.filter(b => b !== before && b !== after).concat(moved(before, before.start, after?.end ?? span.end));
				else if (after) items = items.map(b => (b === after ? moved(b, span.start, b.end) : b));
				else if (length(span) >= def.min) pour({ id: def.id, label: def.label, kind: 'filler', start: -1, end: -1, min: def.min }, span);
			}
		}
	}

	// Entièrement recouvert (le film, si le dîner recule) : il se met dans le trou libre le plus proche
	const night = items.find(b => b.id === bed)?.start ?? Math.max(0, ...items.map(b => b.end));
	for (const def of input.known.filter(k => k.kind === 'filler')) {
		const was = input.current.filter(b => baseId(b.id) === def.id && b.end > now);
		if (!was.length || input.edits.some(e => e.id === def.id) || items.some(b => baseId(b.id) === def.id && b.end > now)) continue;
		const [from, to] = [Math.max(now, was[0].start), Math.max(...was.map(b => b.end))];
		const span = free({ start: Math.max(now, from - NEAR), end: Math.min(night, to + 120) }, [...input.busy, ...items])
			.filter(s => length(s) >= Math.max(def.min, 20))
			.sort((a, b) => Math.abs(a.start - from) - Math.abs(b.start - from))[0];
		if (span) pour({ id: def.id, label: def.label, kind: 'filler', start: -1, end: -1, min: def.min }, { start: span.start, end: Math.min(span.end, span.start + def.duration) });
	}

	const blocks = items.map(({ min: _min, ...b }): PlacedBlock => b).sort((a, b) => a.start - b.start || a.end - b.end);
	return { blocks, left: [...left], stuck: [...stuck] };
}
