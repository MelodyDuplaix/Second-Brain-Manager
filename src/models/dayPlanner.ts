/* ==========================================================================
   Planning de la journée : semaine type (note du coffre), contraintes du jour
   et planning enregistré. Les heures sont en minutes depuis minuit du jour ;
   une journée se prolonge après minuit (00:30 le lendemain = 1470).
   ========================================================================== */

/** Avant cette heure, on est encore dans la journée de la veille (en minutes). */
export const DAY_START = 5 * 60;
const DAY = 24 * 60;

export type DayPlanOutput = 'ghost' | 'note';

export interface DayPlannerSettings {
	/** « ghost » : blocs transparents dans le calendrier ; « note » : lignes écrites dans la note du jour */
	output: DayPlanOutput;
	/** Note qui décrit la semaine type */
	weekNotePath: string;
	/** Consignes de l'utilisateur pour l'IA, ajoutées à « /planning » */
	instructions: string;
}

export const DEFAULT_DAY_PLANNER_SETTINGS: DayPlannerSettings = { output: 'ghost', weekNotePath: '', instructions: '' };

export function normalizeDayPlannerSettings(raw: unknown): DayPlannerSettings {
	const src = (raw && typeof raw === 'object' ? raw : {}) as Partial<DayPlannerSettings>;
	return {
		output: src.output === 'note' ? 'note' : 'ghost',
		weekNotePath: typeof src.weekNotePath === 'string' ? src.weekNotePath : '',
		instructions: typeof src.instructions === 'string' ? src.instructions : ''
	};
}

/**
 * fixed : à heure fixe ; essential : toujours placé, au plus près de son heure ;
 * flexible : se décale ou se raccourcit ; filler : remplit ce qui reste.
 */
export type BlockKind = 'fixed' | 'essential' | 'flexible' | 'filler';

/** Bloc voulu (semaine type, ou ajout du jour). Une durée nulle est un simple repère (lever, coucher). */
export interface PlanBlock {
	id: string;
	label: string;
	kind: BlockKind;
	start: number;
	duration: number;
	/** Durée la plus courte acceptée */
	min: number;
	/** Pas avant / fini au plus tard à */
	earliest?: number;
	latest?: number;
	/** Intitulé jamais envoyé à l'IA ni écrit dans la note */
	private?: boolean;
	/** Reçoit les tâches du briefing */
	tasks?: boolean;
	/** Seulement les jours où cette autre activité a lieu / n'a pas lieu */
	onlyWith?: string;
	unless?: string;
	/** Ajout du jour sans heure : prend un trou une fois la semaine type placée */
	floating?: boolean;
	/** Heure demandée aujourd'hui : placé là si c'est libre, avant tout le reste */
	pinned?: boolean;
	/** Redemandé aujourd'hui : placé même loin de son heure habituelle */
	anytime?: boolean;
}

/** Bloc placé dans la journée. */
export interface PlacedBlock {
	id: string;
	label: string;
	kind: BlockKind;
	start: number;
	end: number;
	private?: boolean;
	/** Ligne écrite dans la note du jour ; absente pour un bloc transparent */
	raw?: string;
	/** Ligne déplacée à la main dans la note : elle garde son heure */
	moved?: boolean;
	/** Ligne effacée ou renommée dans la note depuis le dernier calcul */
	gone?: boolean;
}

/** Contraintes du jour comprises par l'IA, vérifiées par le plugin. */
export interface DayConstraints {
	busy: Array<{ start: number; end: number; label: string }>;
	/** Blocs à ne pas faire aujourd'hui */
	skip: string[];
	/** Blocs déjà faits, repas pris compris */
	done: string[];
	changes: Array<{ id: string; start?: number; duration?: number; anytime?: boolean }>;
	add: Array<{ label: string; duration: number; start?: number; earliest?: number; latest?: number; essential?: boolean }>;
	/** Passages que l'IA n'a pas su traduire */
	unclear: string[];
}

export const emptyConstraints = (): DayConstraints => ({ busy: [], skip: [], done: [], changes: [], add: [], unclear: [] });

/** Planning du jour enregistré avec les données du plugin (un seul jour à la fois). */
export interface DayPlanRecord {
	date: string;
	constraints?: DayConstraints;
	blocks: PlacedBlock[];
	/** Blocs faits, retirés ou effacés de la note : pas replacés aujourd'hui */
	removed: string[];
	/** Parmi eux, ceux qui ont été faits */
	done: string[];
	/** Intitulés qui n'ont pas trouvé de place */
	left: string[];
	/** Tâches du briefing, dans l'ordre */
	taskTitles: string[];
	/** Contraintes comprises, en phrases courtes à afficher */
	understood: string[];
	/** Les mêmes phrases pour l'IA du briefing : aucun intitulé privé */
	forAi?: string[];
	/** Lignes de l'utilisateur qui portent le même intitulé qu'un bloc : jamais prises pour lui */
	own?: string[];
	/** Dernière fois que tout a été refait à la demande de l'utilisateur */
	restartedAt?: string;
	updatedAt: string;
}

const KINDS: BlockKind[] = ['fixed', 'essential', 'flexible', 'filler'];
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);

export function normalizeDayPlanRecord(raw: unknown): DayPlanRecord | undefined {
	const src = raw as Partial<DayPlanRecord> | null | undefined;
	if (!src || typeof src !== 'object' || typeof src.date !== 'string' || !Array.isArray(src.blocks)) return undefined;
	const c = src.constraints;
	return {
		date: src.date,
		constraints: c && typeof c === 'object'
			? {
				busy: Array.isArray(c.busy) ? c.busy : [],
				skip: strings(c.skip),
				done: strings(c.done),
				changes: Array.isArray(c.changes) ? c.changes : [],
				add: Array.isArray(c.add) ? c.add : [],
				unclear: strings(c.unclear)
			}
			: undefined,
		blocks: src.blocks.filter(b => b && typeof b.id === 'string' && typeof b.label === 'string' && KINDS.includes(b.kind) && isNum(b.start) && isNum(b.end)),
		removed: strings(src.removed),
		done: strings(src.done),
		left: strings(src.left),
		taskTitles: strings(src.taskTitles),
		understood: strings(src.understood),
		forAi: strings(src.forAi),
		own: strings(src.own),
		restartedAt: typeof src.restartedAt === 'string' ? src.restartedAt : undefined,
		updatedAt: typeof src.updatedAt === 'string' ? src.updatedAt : ''
	};
}

/** Deux appareils : le planning calculé en dernier gagne. */
export function mergeDayPlan(a?: DayPlanRecord, b?: DayPlanRecord): DayPlanRecord | undefined {
	if (!a) return b;
	if (!b) return a;
	return (b.updatedAt || '') > (a.updatedAt || '') ? b : a;
}

/** « 9:30 », « 21h », « 00:45 » → minutes de la journée (après minuit compté au-delà de 24 h). */
export function dayMinutes(value: unknown): number | undefined {
	const m = /^\s*(\d{1,2})\s*[:h]\s*([0-5]\d)?\s*$/i.exec(typeof value === 'string' ? value : '');
	if (!m || Number(m[1]) > 24) return undefined;
	const total = (Number(m[1]) % 24) * 60 + Number(m[2] || 0);
	return Number(m[1]) === 24 || total < DAY_START ? total + DAY : total;
}

export const dayClock = (minutes: number): string => {
	const m = ((Math.round(minutes) % DAY) + DAY) % DAY;
	return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

export const fold = (text: string): string => text.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[’‘]/g, '\'').toLowerCase().trim();

/** Identifiant de base d'un bloc : les morceaux d'un même remplissage (« jeux~2 ») le partagent. */
export const baseId = (id: string): string => id.replace(/~\d+$/, '');

/* ----- Semaine type ----- */

const DAY_NAMES: Record<string, number> = {
	dimanche: 0, sunday: 0, lundi: 1, monday: 1, mardi: 2, tuesday: 2, mercredi: 3, wednesday: 3,
	jeudi: 4, thursday: 4, vendredi: 5, friday: 5, samedi: 6, saturday: 6
};
const DAY_WORD = Object.keys(DAY_NAMES).join('|');

/** Jours nommés dans un titre (« Lundi et mardi », « Tous les jours sauf dimanche »), ou null. */
export function headingDays(heading: string): Set<number> | null {
	const read = (part: string): Set<number> => {
		const days = new Set<number>();
		let rest = part;
		if (/tous les jours|chaque jour|every ?day|daily/.test(rest)) [0, 1, 2, 3, 4, 5, 6].forEach(d => days.add(d));
		if (/week-?\s?ends?/.test(rest)) [6, 0].forEach(d => days.add(d));
		if (/en semaine|jours de semaine|weekdays?/.test(rest)) [1, 2, 3, 4, 5].forEach(d => days.add(d));
		rest = rest.replace(new RegExp(`(${DAY_WORD})s?\\s*(?:au|to|-|–)\\s*(${DAY_WORD})s?`, 'g'), (_m, from: string, to: string) => {
			for (let d = DAY_NAMES[from]; ; d = (d + 1) % 7) {
				days.add(d);
				if (d === DAY_NAMES[to]) break;
			}
			return ' ';
		});
		for (const m of rest.matchAll(new RegExp(`\\b(${DAY_WORD})s?\\b`, 'g'))) days.add(DAY_NAMES[m[1]]);
		return days;
	};
	const [base, ...except] = fold(heading).split(/\b(?:sauf|except)\b/);
	const days = read(base);
	if (except.length) read(except.join(' ')).forEach(d => days.delete(d));
	return days.size ? days : null;
}

const CLOCK = '\\d{1,2}\\s*[:h]\\s*(?:[0-5]\\d)?';
const ITEM = new RegExp(`^\\s*[-*+]\\s+(?:\\[.\\]\\s+)?(${CLOCK})(?:\\s*[-–—]\\s*(${CLOCK}))?\\s+(\\S.*)$`, 'i');

function readDuration(token: string): number | undefined {
	const min = /^(\d{1,3})\s*(?:min|mn|minutes?)$/.exec(token);
	if (min) return Number(min[1]);
	const hours = /^(\d{1,2})\s*h(?:eures?|ours?)?\s*([0-5]\d)?$/.exec(token);
	return hours ? Number(hours[1]) * 60 + Number(hours[2] || 0) : undefined;
}

type Options = Partial<Pick<PlanBlock, 'kind' | 'duration' | 'min' | 'earliest' | 'latest' | 'private' | 'tasks' | 'onlyWith' | 'unless'>>;

function readOption(raw: string): Options | null {
	const token = fold(raw);
	if (/^(fixe|fixed)$/.test(token)) return { kind: 'fixed' };
	if (/^(essentiel(le)?|essential)$/.test(token)) return { kind: 'essential' };
	if (/^(souple|flexible)$/.test(token)) return { kind: 'flexible' };
	if (/^(remplissage|filler)$/.test(token)) return { kind: 'filler' };
	if (/^(privee?|private)$/.test(token)) return { private: true };
	if (/^(taches?|tasks?)$/.test(token)) return { tasks: true };
	const min = /^(?:min|mini|minimum|au moins|at least)\s+(\d.*)$/.exec(token);
	if (min) {
		const value = /^\d+$/.test(min[1]) ? Number(min[1]) : readDuration(min[1]);
		return value ? { min: value } : null;
	}
	const between = /^(?:entre|between)\s+(.+?)\s+(?:et|and)\s+(.+)$/.exec(token);
	if (between) {
		const [earliest, latest] = [dayMinutes(between[1]), dayMinutes(between[2])];
		return earliest !== undefined && latest !== undefined && latest > earliest ? { earliest, latest } : null;
	}
	const bound = /^(avant|before|apres|after)\s+(.+)$/.exec(token);
	if (bound) {
		const at = dayMinutes(bound[2]);
		if (at === undefined) return null;
		return /^(avant|before)$/.test(bound[1]) ? { latest: at } : { earliest: at };
	}
	const condition = /^(avec|with|sans|without)\s+(\S.*)$/.exec(token);
	if (condition) return /^(avec|with)$/.test(condition[1]) ? { onlyWith: condition[2] } : { unless: condition[2] };
	const duration = readDuration(token);
	return duration ? { duration } : null;
}

export interface WeekDay {
	blocks: PlanBlock[];
	/** Lignes des sections de jours qui n'ont pas pu être lues en entier */
	unreadable: string[];
}

/**
 * Blocs d'un jour (0 = dimanche) dans la note de semaine type : des titres qui nomment des jours,
 * et dessous des lignes « - 13:00 Déjeuner (60 min, min 30, essentiel) ». Le reste de la note est libre.
 */
export function parseWeekNote(content: string, weekday: number): WeekDay {
	const blocks: PlanBlock[] = [];
	const unreadable: string[] = [];
	const used = new Map<string, number>();
	let active = false;
	let level = 0;
	let fence = false;
	const lines = content.split(/\r?\n/);
	const activities = lines.map(l => ITEM.exec(l)?.[3]).filter((l): l is string => !!l).map(l => fold(l.replace(/\s*\([^()]*\)$/, '')));
	// « avec Sam », « sans gluten » : une condition seulement si elle nomme une activité de la note
	const option = (raw: string): Options | null => {
		const read = readOption(raw);
		const other = read?.onlyWith ?? read?.unless;
		return other && !activities.some(a => a.includes(other)) ? null : read;
	};
	let i = 0;
	if (lines[0]?.trim() === '---') {
		const end = lines.findIndex((l, n) => n > 0 && l.trim() === '---');
		if (end > 0) i = end + 1;
	}
	for (; i < lines.length; i++) {
		const line = lines[i];
		if (/^\s*(```|~~~)/.test(line)) { fence = !fence; continue; }
		if (fence) continue;
		const heading = /^(#{1,6})\s+(.*)$/.exec(line);
		if (heading) {
			// « ### Matin » sous « ## Lundi » : toujours lundi
			const days = headingDays(heading[2]);
			if (days || heading[1].length <= level) {
				active = days?.has(weekday) ?? false;
				level = heading[1].length;
			}
			continue;
		}
		if (!active || !/^\s*[-*+]\s+\S/.test(line)) continue;

		const m = ITEM.exec(line);
		const start = m ? dayMinutes(m[1]) : undefined;
		let end = m?.[2] ? dayMinutes(m[2]) : undefined;
		if (!m || start === undefined || (m[2] && end === undefined)) { unreadable.push(line.trim()); continue; }
		if (end !== undefined && end <= start) end += DAY;

		let label = m[3].trim();
		const options: Options = {};
		const paren = /^(.*\S)\s*\(([^()]*)\)$/.exec(label);
		if (paren) {
			const read = paren[2].split(',').map(option);
			// Aucune option reconnue : la parenthèse fait partie de l'intitulé (« temps libre (film) »)
			if (read.some(o => o !== null)) {
				label = paren[1];
				read.forEach(o => Object.assign(options, o));
				if (read.includes(null)) unreadable.push(line.trim());
			}
		}
		const duration = end !== undefined ? end - start : options.duration ?? 0;
		const kind = options.kind ?? 'flexible';
		const slug = fold(label).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'bloc';
		const count = (used.get(slug) ?? 0) + 1;
		used.set(slug, count);
		blocks.push({
			id: count > 1 ? `${slug}.${count}` : slug,
			label,
			kind,
			start,
			duration,
			min: kind === 'fixed' ? duration : Math.min(duration, options.min ?? (kind === 'filler' ? 30 : duration)),
			...(options.earliest !== undefined ? { earliest: options.earliest } : {}),
			...(options.latest !== undefined ? { latest: options.latest } : {}),
			...(options.private ? { private: true } : {}),
			...(options.tasks ? { tasks: true } : {}),
			...(options.onlyWith ? { onlyWith: options.onlyWith } : {}),
			...(options.unless ? { unless: options.unless } : {})
		});
	}
	return { blocks: blocks.sort((a, b) => a.start - b.start || a.duration - b.duration), unreadable };
}
