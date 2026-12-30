import { PlanBlock, dayMinutes, fold } from '../models/dayPlanner';
import { labelWords, sameThing } from './dayPlannerEngine';

/* ==========================================================================
   Ce que l'utilisateur a vraiment écrit : le moment de la journée et les heures
   de son message corrigent un appel d'IA imprécis (« une douche le soir » ne
   donne jamais une douche à 9 h).
   ========================================================================== */

export type Moment = 'morning' | 'noon' | 'afternoon' | 'evening';

const MOMENTS: Array<[Moment, RegExp]> = [
	['afternoon', /\b(?:apres[- ]?midi|aprem|afternoon)\b/],
	['evening', /\b(?:soir|soiree|cette nuit|avant (?:de dormir|le coucher|de me coucher|d'aller au lit)|evening|tonight|before bed)\b/],
	['morning', /\b(?:matin|matinee|morning)\b/],
	['noon', /\b(?:ce midi|le midi|at noon|lunchtime)\b/]
];

export const WINDOWS: Record<Moment, { from: number; to?: number }> = {
	morning: { from: 5 * 60, to: 12 * 60 + 30 },
	noon: { from: 11 * 60 + 30, to: 14 * 60 + 30 },
	afternoon: { from: 13 * 60, to: 18 * 60 + 30 },
	evening: { from: 18 * 60 }
};

/** « J'ai pris ma douche », pas « j'ai besoin d'une douche » */
const PAST = /\bj['’]ai\s+(?:(?:déjà|bien|juste|tout)\s+)*(?:\S+és?e?s?|fini|pris|fait|mis|vu|lu|bu|dormi)(?=\s|$)|\b(?:déjà|hier|je viens de|c['’]est fait|already|i did|i['’]ve|yesterday)(?=\s|$)/i;

const CLAUSE = /[.;,!?\n]+|\s+(?:et|puis|mais|and|then|but)\s+/i;

const momentsIn = (text: string): Moment[] => {
	// « après-midi » d'abord : il ne compte pas aussi pour midi
	const rest = fold(text);
	return MOMENTS.filter(([, re]) => re.test(rest)).map(([moment]) => moment);
};

/** Moment donné par l'IA : « soir », « evening »… */
export const readMoment = (value: string): Moment | undefined => (value ? momentsIn(value)[0] ?? (/^midi$|^noon$/.test(fold(value)) ? 'noon' : undefined) : undefined);

/**
 * Moment de la journée demandé pour une activité : dans son intitulé, dans la partie du message qui
 * en parle, ou le seul moment nommé. Ce qui raconte le passé (« j'ai pris une douche ce matin ») ne compte pas.
 */
export function momentFor(label: string, said: string): Moment | undefined {
	const own = momentsIn(label);
	if (own.length === 1) return own[0];
	const clauses = said.split(CLAUSE).filter(c => c.trim() && !PAST.test(c));
	const about = clausesAbout(label, clauses);
	const named = [...new Set(about.flatMap(momentsIn))];
	if (named.length) return named.length === 1 ? named[0] : undefined;
	// « Ce soir, ajoute une douche » : le moment vaut pour tout le message
	const all = [...new Set(clauses.flatMap(momentsIn))];
	return all.length === 1 ? all[0] : undefined;
}

/** Heure d'IA qui contredit le moment demandé : 9:00 « le soir » devient 21:00, sinon elle est oubliée. */
export function fitMoment(start: number | undefined, moment: Moment | undefined): number | undefined {
	if (start === undefined || !moment) return start;
	const { from, to = 29 * 60 } = WINDOWS[moment];
	if (start >= from - 60 && start <= to + 60) return start;
	const later = start + 12 * 60;
	return moment !== 'morning' && start < 12 * 60 && later >= from - 60 && later <= to + 60 ? later : undefined;
}

/** Heure écrite par l'IA, même mal : « 21 », « 9pm », « 21.30 », « 2026-01-05T21:00 ». */
export function readClock(value: unknown): number | undefined {
	const text = (typeof value === 'number' ? String(value) : typeof value === 'string' ? value : '').trim().replace(/^\d{4}-\d{2}-\d{2}[T ]/, '');
	const m = /^(\d{1,2})(?:\s*[:h.]\s*([0-5]\d)?)?(?::[0-5]\d)?\s*(am|pm)?$/i.exec(text);
	if (!m) return undefined;
	const half = m[3]?.toLowerCase();
	const hour = half ? (Number(m[1]) % 12) + (half === 'pm' ? 12 : 0) : Number(m[1]);
	return dayMinutes(`${hour}:${m[2] ?? '00'}`);
}

/** Partie du message qui parle de cette activité. */
const clausesAbout = (label: string, clauses: string[]): string[] => {
	const wanted = labelWords(label);
	return clauses.filter(c => { const have = labelWords(c); return wanted.some(w => have.some(h => h.startsWith(w) || w.startsWith(h))); });
};

/** « J'ai mangé à 11 h » : l'heure dite est celle d'un fait, même passée. */
export function tellsPast(label: string, said: string): boolean {
	const clauses = said.split(CLAUSE).filter(c => c.trim());
	const about = clausesAbout(label, clauses);
	return (about.length ? about : clauses).some(c => PAST.test(c));
}

/** Heure déjà passée aujourd'hui : « à 9 h » dit à 14 h veut dire 21 h, sauf si l'utilisateur raconte. */
export function aheadOf(start: number, now: number, label: string, said: string): number {
	return start < now - 10 && start < 12 * 60 && start + 12 * 60 >= now && !tellsPast(label, said) ? start + 12 * 60 : start;
}

/** Décalage relatif (« de 30 minutes », « plus tard ») : l'heure calculée par l'IA est la bonne. */
export const isRelative = (said: string): boolean =>
	/\b(?:de|d'|by)\s*(?:\d+|une? |demi|quart|half|an hour)|\bplus (?:tard|tot)\b|\b(?:later|earlier)\b/.test(fold(said));

/** « Oui » à une heure proposée par l'IA. */
export const agrees = (said: string): boolean =>
	/^\s*(?:oui|ouais|ok|okay|d'accord|yes|yep|parfait|vas-y|ca marche|go|bonne idee|perfect|sure)\b/.test(fold(said.trim().split('\n').pop() ?? ''));

/** Le message fixe-t-il lui-même une heure ou une place ? Sinon, une heure envoyée par l'IA n'est qu'une idée. */
export const isPrecise = (said: string): boolean =>
	/\b\d{1,2}\s*(?:h|heures?|:|am\b|pm\b)|\b(?:a midi|minuit|midnight|at noon|maintenant|tout de suite|right now|now|dans \d|in \d|avant|apres(?![- ]?midi)|before|after|a la place|instead|pendant|entre)\b/.test(fold(said));

/** « Encore une pause », « une deuxième douche » : en plus de ce qui est déjà prévu. */
export const wantsAnother = (said: string): boolean => /\b(?:encore une?|deuxieme|second[e]?|une? autre|en plus d|another|again)\b/.test(fold(said));

const SHOW = /\b(?:films?|episodes?|series?|documentaires?|regarder|mater|movies?|watch)\b/;
const SHOW_BLOCK = /^(?:films?|series?|videos?|tele|tv|movies?|shows?|episodes?)\b/;
const BOOK = /\b(?:livres?|romans?|chapitres?|books?|novels?|chapters?)\b/;
const BOOK_BLOCK = /^(?:lecture|lire|livre|reading|read|book)\b/;
const WHEN_WORD = /^(?:soir|soiree|matin|matinee|aprem|apres-midi|midi|demain|aujourd|evening|tonight|morning|afternoon|tomorrow|today)$/;

/**
 * Bloc habituel que cette activité vient préciser, et non doubler : « le film du soir sera Dune »,
 * « Dune à la place du film », ou un film alors qu'un seul bloc « film ou vidéos » est prévu le soir.
 */
export function slotOf(label: string, said: string, blocks: PlanBlock[]): PlanBlock | undefined {
	if (wantsAnother(said)) return undefined;
	const usable = blocks.filter(b => !b.private && b.duration > 0);
	const named = (text: string): PlanBlock | undefined => {
		const wanted = labelWords(text).filter(w => !WHEN_WORD.test(w));
		const [moment, ...more] = momentsIn(text);
		const within = moment && !more.length ? WINDOWS[moment] : undefined;
		const like = wanted.length ? usable.filter(b => wanted.every(w => labelWords(b.label).some(h => h.startsWith(w) || w.startsWith(h))) && (!within || (b.start >= within.from - 60 && b.start <= (within.to ?? 29 * 60)))) : [];
		const first = like.filter(b => labelWords(b.label)[0]?.startsWith(wanted[0]));
		return like.length === 1 ? like[0] : first.length === 1 ? first[0] : undefined;
	};
	const own = labelWords(label);
	const shares = (text: string): boolean => labelWords(text).some(w => own.includes(w));
	const plain = said.replace(/’/g, '\'');
	for (const m of plain.matchAll(/(?:^|[\s,;(])(?:l'|(?:le|la|les|mon|ma|mes|the|my)\s+)([^,.;!?\n]{3,60}?),?\s+(?:ce\s+sera|sera|seront|c'est|est|will\s+be|is)\s+((?:\[\[[^\]]*\]\]|[^,.;!?\n])+)/gi)) {
		const slot = shares(m[2]) ? named(m[1]) : undefined;
		if (slot) return slot;
	}
	for (const m of plain.matchAll(/(?:au lieu|à la place|instead)\s+(?:de\s+la\s+|de\s+l'|du\s+|des\s+|de\s+|d'|of\s+(?:the\s+)?)([^,.;!?\n]{3,60})/gi)) {
		const slot = named(m[1]);
		if (slot && fold(slot.label) !== fold(label)) return slot;
	}
	const moment = momentFor(label, said);
	if (moment && moment !== 'evening') return undefined;
	const text = fold(label);
	const kind = SHOW.test(text) ? SHOW_BLOCK : BOOK.test(text) ? BOOK_BLOCK : undefined;
	const like = kind ? usable.filter(b => b.start >= WINDOWS.evening.from && kind.test(fold(b.label))) : [];
	// « ajoute un film » ne dit pas lequel : rien à préciser
	return like.length === 1 && own.some(w => !labelWords(like[0].label).includes(w) && !SHOW.test(w) && !BOOK.test(w)) ? like[0] : undefined;
}

/** « film ou vidéos : Dune » : l'IA recopie parfois l'intitulé du bloc devant le nom. */
export function bareName(label: string, usual: string): string {
	const rest = label.slice(usual.length);
	return fold(label).startsWith(fold(usual)) && /^\s*[:–—-]\s*\S/.test(rest) ? rest.replace(/^\s*[:–—-]\s*/, '') : label;
}

/** Temps qu'il faut pour regarder ce qui remplit un bloc « film ou vidéos », si rien ne le dit. */
export function showLength(label: string, said: string, block: PlanBlock): number | undefined {
	if (!SHOW_BLOCK.test(fold(block.label))) return undefined;
	const text = fold(`${label} ${said}`);
	return /\bepisodes?\b/.test(text) ? 60 : /\b(?:films?|movies?|documentaires?)\b/.test(text) ? 110 : undefined;
}

/** Remet les liens [[…]] de l'utilisateur dans l'intitulé que l'IA a recopié sans eux. */
export function relink(label: string, said: string): string {
	let out = label;
	for (const [link, target, alias] of said.matchAll(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g)) {
		if (out.includes('[[')) break;
		for (const name of [alias, target].filter((n): n is string => Boolean(n))) {
			const at = out.toLowerCase().indexOf(name.toLowerCase());
			if (at === -1) continue;
			out = out.slice(0, at) + link + out.slice(at + name.length);
			break;
		}
	}
	return out;
}

/** Demande de changer quelque chose, et pas une question. */
export const asksChange = (said: string): boolean =>
	/\b(?:r?ajout\w*|enle[vc]\w*|retir\w*|supprim\w*|decal\w*|deplac\w*|avanc\w*|repouss\w*|report\w*|raccourc\w*|rallong\w*|remplac\w*|echang\w*|invers\w*|annul\w*|remets?|remettre|mets|mettre|place[rz]?|change[rz]?|modifi\w*|renomm\w*|appelle\w*|sera|seront|rename|add|remove|move|shift|postpone|swap|shorten|extend|cancel|reschedule|put)\b/.test(fold(said));

/** L'activité dans la semaine type, tous jours confondus : son heure et sa durée habituelles. */
export function usualOf(label: string, moment: Moment | undefined, catalog: PlanBlock[]): PlanBlock | undefined {
	const { from, to = 29 * 60 } = moment ? WINDOWS[moment] : { from: 0 };
	const same = catalog.filter(b => !b.private && b.duration > 0 && b.kind !== 'filler' && b.start >= from - 60 && b.start <= to && sameThing(label, b.label));
	const exact = same.filter(b => fold(b.label) === fold(label));
	const pool = exact.length ? exact : same;
	// L'heure la plus fréquente de la semaine
	const count = (b: PlanBlock): number => pool.filter(o => o.start === b.start).length;
	return [...pool].sort((a, b) => count(b) - count(a))[0];
}
