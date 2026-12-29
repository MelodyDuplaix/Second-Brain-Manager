/**
 * Poussée des blocs voisins dans la grille horaire du calendrier.
 *
 * Trois façons d'étirer ou de déplacer un bloc (événement, tâche ou entrée de journal) :
 *
 *   - **par un bord** : seule la durée du bloc change, les voisins ne bougent pas
 *     (aucune fonction ici, le calcul tient en une ligne dans la vue) ;
 *   - **par le mini-bouton du haut ou du bas** (`resolveEdgePush`) : le bord tiré **pousse** tous
 *     les blocs qu'il touche, en chaîne, sans changer leur durée ; en mode « rétrécir » (`resolveEdgeShrink`), il raccourcit le voisin ;
 *   - **par le mini-bouton du milieu** (`resolveMovePush`) : le bloc se déplace à durée
 *     constante et pousse devant lui les blocs rencontrés, eux aussi à durée constante.
 *
 * Inspiré de ce que permettait le plugin Day Planner.
 * Logique isolée de l'interface pour être vérifiable par des tests.
 */

/** Sens d'une poussée : vers le haut (matin) ou vers le bas (soir). */
export type PushDirection = 'up' | 'down';

/** Un bloc de la grille, réduit à ce qui sert au calcul. */
export interface PushBlock {
	key: string;
	/** Minutes depuis minuit */
	start: number;
	end: number;
	/** Un bloc non déplaçable (événement à cheval sur plusieurs jours) fait mur : la chaîne s'arrête. */
	movable: boolean;
	/** Entrée sans heure de fin : `end` n'est qu'une durée d'affichage. */
	point?: boolean;
}

/** Nouvelle position calculée pour un bloc voisin. */
export interface PushShift {
	key: string;
	start: number;
	end: number;
}

export interface PushBounds {
	/** Minute la plus tôt atteignable (bord haut de la journée) */
	min: number;
	/** Minute la plus tard atteignable (bord bas de la journée) */
	max: number;
}

export const DEFAULT_PUSH_BOUNDS: PushBounds = { min: 0, max: 1440 };

/** Durée minimale d'un bloc : en dessous, il est décalé au lieu d'être encore raccourci. */
export const MIN_BLOCK_MINUTES = 15;

/**
 * Écart, en minutes, en dessous duquel deux blocs sont considérés comme collés.
 *
 * Collés (écart strictement inférieur), un bord qui s'éloigne du voisin le tire, à écart
 * constant. Sinon, le voisin ne suit pas : il ne bouge qu'à partir du contact, quand le bord
 * tiré atteint le sien.
 */
export const PULL_LINK_MAX_GAP = 5;

/**
 * Fin réellement occupée. Une entrée sans heure de fin s'arrête au plus tard où commence la
 * suivante : sans cela, sa durée d'affichage recouvrirait des entrées qu'elle doit pousser.
 */
function occupiedEnd(block: PushBlock, blocks: readonly PushBlock[]): number {
	if (!block.point) return block.end;
	return blocks.reduce((end, b) => (b.start > block.start ? Math.min(end, b.start) : end), block.end);
}

/**
 * Mini-bouton du haut ou du bas : le bord tiré pousse les blocs qu'il touche.
 *
 * - **Vers les voisins** : chaque bloc touché est décalé juste ce qu'il faut, à durée constante,
 *   et pousse à son tour ceux qu'il touche. Les écarts libres sont d'abord consommés, et deux
 *   blocs affichés côte à côte le restent.
 * - **En s'éloignant** : un voisin collé (`PULL_LINK_MAX_GAP`) est tiré, à écart constant, et
 *   s'allonge d'autant. Avec 10 h–11 h et 11 h–12 h, descendre de 30 min le bouton du haut du
 *   second allonge le premier de 30 min. Un voisin éloigné ne bouge pas.
 *
 * Le calcul repart toujours des positions d'origine, jamais du dernier état calculé : pendant un
 * même glisser, revenir en arrière remet donc les voisins exactement où ils étaient.
 *
 * Un bloc qui chevauchait déjà le bloc tiré (affiché côte à côte) n'est pas touché. Un bloc non
 * déplaçable reste en place, et aucun bloc ne sort de la journée : dans ces deux cas, les blocs
 * finissent par se chevaucher.
 *
 * @param blocks     tous les blocs du jour, bloc tiré compris
 * @param draggedKey clé du bloc tiré
 * @param edge       nouvelle minute du bord tiré (début si `up`, fin si `down`)
 * @param direction  bord tiré : haut (`up`) ou bas (`down`)
 */
export function resolveEdgePush(
	blocks: readonly PushBlock[],
	draggedKey: string,
	edge: number,
	direction: PushDirection,
	bounds: PushBounds = DEFAULT_PUSH_BOUNDS
): PushShift[] {
	const dragged = blocks.find(b => b.key === draggedKey);
	if (!dragged) return [];
	const up = direction === 'up';
	const draggedEnd = occupiedEnd(dragged, blocks);
	const others = blocks
		.filter(b => b.key !== draggedKey)
		.map(b => ({ ...b, busyEnd: occupiedEnd(b, blocks) }));

	if (up ? edge > dragged.start : edge < dragged.end) {
		const pulled = pullNeighbour(others, dragged, edge, up);
		if (pulled) return [pulled];
	}

	const shifts: PushShift[] = [];
	if (up) {
		const candidates = others
			.filter(b => b.busyEnd <= dragged.start)
			.sort((a, b) => b.busyEnd - a.busyEnd || b.start - a.start);
		// Débuts avant et après la poussée : un bloc ne cède qu'à ceux qui étaient après lui
		const placed = [{ was: dragged.start, now: edge }];
		for (const block of candidates) {
			const ceiling = Math.min(...placed.filter(p => p.was >= block.busyEnd).map(p => p.now));
			const delta = block.movable ? Math.min(block.busyEnd - ceiling, block.start - bounds.min) : 0;
			if (delta > 0) shifts.push({ key: block.key, start: block.start - delta, end: block.end - delta });
			placed.push({ was: block.start, now: block.start - Math.max(0, delta) });
		}
		return shifts;
	}

	const candidates = others
		.filter(b => b.start >= draggedEnd)
		.sort((a, b) => a.start - b.start || a.end - b.end);
	const placed = [{ was: draggedEnd, now: edge }];
	for (const block of candidates) {
		const floor = Math.max(...placed.filter(p => p.was <= block.start).map(p => p.now));
		const delta = block.movable ? Math.min(floor - block.start, bounds.max - block.busyEnd) : 0;
		if (delta > 0) shifts.push({ key: block.key, start: block.start + delta, end: block.end + delta });
		placed.push({ was: block.busyEnd, now: block.busyEnd + Math.max(0, delta) });
	}
	return shifts;
}

/**
 * Mini-bouton du haut ou du bas en mode « rétrécir » : le voisin touché rétrécit au lieu d'être décalé.
 *
 * Il se raccourcit jusqu'à la durée minimale ; en dessous il est décalé, et le bloc d'après prend
 * le relais. La chaîne s'arrête au premier bloc dont seule la durée change, au premier bloc non
 * déplaçable et au bord de la journée. Un bord qui s'éloigne tire le voisin collé, comme en poussant.
 */
export function resolveEdgeShrink(
	blocks: readonly PushBlock[],
	draggedKey: string,
	edge: number,
	direction: PushDirection,
	bounds: PushBounds = DEFAULT_PUSH_BOUNDS,
	minDuration = MIN_BLOCK_MINUTES
): PushShift[] {
	const dragged = blocks.find(b => b.key === draggedKey);
	if (!dragged) return [];
	const others = blocks.filter(b => b.key !== draggedKey);
	const shifts: PushShift[] = [];

	if (direction === 'up') {
		const candidates = others
			.filter(b => b.end <= dragged.start)
			.sort((a, b) => b.end - a.end || b.start - a.start);

		// Repères : début du bloc du dessous dans la chaîne, avant et après le glisser
		let anchorWas = dragged.start;
		let anchorNow = edge;

		for (const block of candidates) {
			const gap = anchorWas - block.end;
			// Le bord tiré s'éloigne (descend) d'un voisin accroché : il le tire, à écart constant.
			// Sinon, le voisin ne bouge qu'au contact : il est alors poussé.
			const pulled = gap < PULL_LINK_MAX_GAP && anchorNow > anchorWas;
			const end = pulled ? anchorNow - gap : Math.min(block.end, anchorNow);
			if (end === block.end) break;
			if (!block.movable) break;
			// Il ne peut plus se raccourcir : son début recule aussi
			const start = Math.min(block.start, end - minDuration);
			if (start < bounds.min) break;
			shifts.push({ key: block.key, start, end });
			// Si seule sa durée a changé, rien au-dessus n'est concerné
			if (start === block.start) break;
			anchorWas = block.start;
			anchorNow = start;
		}
		return shifts;
	}

	const candidates = others
		.filter(b => b.start >= dragged.end)
		.sort((a, b) => a.start - b.start || a.end - b.end);

	// Repères : fin du bloc du dessus dans la chaîne, avant et après le glisser
	let anchorWas = dragged.end;
	let anchorNow = edge;

	for (const block of candidates) {
		const gap = block.start - anchorWas;
		// Le bord tiré s'éloigne (remonte) d'un voisin accroché : il le tire, à écart constant.
		// Sinon, le voisin ne bouge qu'au contact : il est alors poussé.
		const pulled = gap < PULL_LINK_MAX_GAP && anchorNow < anchorWas;
		const start = pulled ? anchorNow + gap : Math.max(block.start, anchorNow);
		if (start === block.start) break;
		if (!block.movable) break;
		const end = Math.max(block.end, start + minDuration);
		if (end > bounds.max) break;
		shifts.push({ key: block.key, start, end });
		if (end === block.end) break;
		anchorWas = block.end;
		anchorNow = end;
	}
	return shifts;
}

/**
 * Bord qui s'éloigne : le voisin collé suit et s'allonge. Une entrée sans heure de fin n'a pas de
 * durée à allonger, et sa fin affichée ne colle à rien.
 */
function pullNeighbour(others: readonly PushBlock[], dragged: PushBlock, edge: number, up: boolean): PushShift | null {
	if (up) {
		const [above] = others.filter(b => b.end <= dragged.start).sort((a, b) => b.end - a.end || b.start - a.start);
		if (!above?.movable || above.point) return null;
		const gap = dragged.start - above.end;
		return gap < PULL_LINK_MAX_GAP ? { key: above.key, start: above.start, end: edge - gap } : null;
	}
	if (dragged.point) return null;
	const [below] = others.filter(b => b.start >= dragged.end).sort((a, b) => a.start - b.start || a.end - b.end);
	if (!below?.movable) return null;
	const gap = below.start - dragged.end;
	if (gap >= PULL_LINK_MAX_GAP) return null;
	const start = edge + gap;
	return { key: below.key, start, end: below.point ? start + below.end - below.start : below.end };
}

/**
 * Mini-bouton du milieu : le bloc se déplace à durée constante et pousse devant lui les blocs
 * qu'il rencontre, eux aussi à durée constante.
 *
 * Seuls les blocs situés devant lui, dans le sens du déplacement, sont candidats ; ceux qu'il
 * quitte derrière lui ne sont pas rappelés. Comme pour `resolveEdgePush`, le calcul repart des
 * positions d'origine, et la chaîne s'arrête au premier bloc qui a la place, au premier bloc non
 * déplaçable et au bord de la journée.
 *
 * @param newStart nouveau début du bloc déplacé
 * @param newEnd   nouvelle fin du bloc déplacé (même durée)
 */
export function resolveMovePush(
	blocks: readonly PushBlock[],
	draggedKey: string,
	newStart: number,
	newEnd: number,
	bounds: PushBounds = DEFAULT_PUSH_BOUNDS
): PushShift[] {
	const dragged = blocks.find(b => b.key === draggedKey);
	if (!dragged || newStart === dragged.start) return [];
	const others = blocks.filter(b => b.key !== draggedKey);
	const shifts: PushShift[] = [];

	if (newStart > dragged.start) {
		// Vers le bas : tout ce qui commençait à partir de lui
		const candidates = others
			.filter(b => b.start >= dragged.start)
			.sort((a, b) => a.start - b.start || a.end - b.end);

		let floor = newEnd;
		for (const block of candidates) {
			if (block.start >= floor) break;
			if (!block.movable) break;
			const duration = block.end - block.start;
			const start = Math.min(floor, bounds.max - duration);
			if (start <= block.start) break;
			shifts.push({ key: block.key, start, end: start + duration });
			floor = start + duration;
		}
		return shifts;
	}

	// Vers le haut : tout ce qui finissait jusqu'à lui
	const candidates = others
		.filter(b => b.end <= dragged.end)
		.sort((a, b) => b.end - a.end || b.start - a.start);

	let ceiling = newStart;
	for (const block of candidates) {
		if (block.end <= ceiling) break;
		if (!block.movable) break;
		const duration = block.end - block.start;
		const end = Math.max(ceiling, bounds.min + duration);
		if (end >= block.end) break;
		shifts.push({ key: block.key, start: end - duration, end });
		ceiling = end - duration;
	}
	return shifts;
}
