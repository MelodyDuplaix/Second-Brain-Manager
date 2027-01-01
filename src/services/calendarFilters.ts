import { t, isDefaultText, type TranslationKey } from '../i18n';
import { CalendarRole } from '../models/googleCalendar';
import { TaskPriority } from '../models/task';
import { MatrixQuadrant } from '../adapters/matrixAdapter';
import { DelegationFeature } from '../models/delegation';

/* ==========================================================================
   Filtres du calendrier : ce qui est affiché, préréglages intégrés et personnels
   ========================================================================== */

export interface CalendarFilter {
	showTasks: boolean;
	showEvents: boolean;
	showEntries: boolean;
	showDone: boolean;
	/** Rôles d'agendas Google masqués (ex. tous les agendas secondaires) */
	hiddenRoles: CalendarRole[];
	/** Agendas Google masqués un par un */
	hiddenCalendars: string[];
	/** Catégories de tâches gardées (quadrants ou priorités) ; vide : toutes */
	taskGroups: string[];
	/** Texte cherché dans la description (titre, texte de l'entrée, lieu, note) ; vide : aucun filtre */
	searchText: string;
	/** Tags exigés (au moins un) ; vide : aucun filtre. Un tag parent garde ses sous-tags. */
	tags: string[];
	/** Tags exclus : tout élément qui en porte un est masqué */
	excludedTags: string[];
	/**
	 * Personnes dans les tâches (fonctionnalité optionnelle) : catégories gardées ; vide : toutes
	 * (sauf, en mode « attribuée », les tâches des autres, masquées par défaut).
	 * 'self' = mes tâches, 'others' = toutes celles qui mentionnent quelqu'un, 'person:<clé>' = une personne.
	 */
	delegation: string[];
}

export interface CalendarFilterPreset {
	id: string;
	name: string;
	filter: CalendarFilter;
	icon?: string;
	builtin?: boolean;
}

export const DEFAULT_CALENDAR_FILTER: CalendarFilter = {
	showTasks: true,
	showEvents: true,
	showEntries: true,
	showDone: true,
	hiddenRoles: [],
	hiddenCalendars: [],
	taskGroups: [],
	searchText: '',
	tags: [],
	excludedTags: [],
	delegation: []
};

const all = (patch: Partial<CalendarFilter>): CalendarFilter => ({ ...DEFAULT_CALENDAR_FILTER, ...patch });

export const BUILTIN_FILTER_PRESETS: CalendarFilterPreset[] = [
	{ id: 'builtin:all', name: t('cf.preset.all'), icon: 'layers', builtin: true, filter: all({}) },
	{ id: 'builtin:mine', name: t('cf.preset.mine'), icon: 'user', builtin: true, filter: all({ hiddenRoles: ['secondary', 'other_person'] }) },
	{ id: 'builtin:tasks', name: t('filter.tasks'), icon: 'list-checks', builtin: true, filter: all({ showEvents: false, showEntries: false }) },
	{ id: 'builtin:events', name: t('cf.preset.events'), icon: 'calendar', builtin: true, filter: all({ showTasks: false }) },
	{ id: 'builtin:todo', name: t('tstatus.todo'), icon: 'circle', builtin: true, filter: all({ showDone: false, showEvents: false }) }
];

/** Préréglages qui n'ont de sens qu'avec Google Agenda connecté */
export const GOOGLE_ONLY_PRESETS = new Set(['builtin:mine', 'builtin:events']);

const copyPreset = (p: CalendarFilterPreset): CalendarFilterPreset => ({
	...p,
	filter: copyFilter(p.filter)
});

/** Copie indépendante d'un filtre (aucun tableau partagé avec l'original). */
export function copyFilter(filter: CalendarFilter): CalendarFilter {
	return {
		...filter,
		hiddenRoles: [...filter.hiddenRoles],
		hiddenCalendars: [...filter.hiddenCalendars],
		taskGroups: [...filter.taskGroups],
		tags: [...(filter.tags || [])],
		excludedTags: [...(filter.excludedTags || [])],
		delegation: [...(filter.delegation || [])]
	};
}

/**
 * Liste modifiable des préréglages : les préréglages par défaut y sont copiés une seule fois
 * (première utilisation), devant ceux de l'utilisateur. Ils se renomment, se modifient et se suppriment ensuite librement.
 */
/** Clé du nom de chaque préréglage par défaut, pour qu'un nom jamais modifié suive la langue. */
const PRESET_NAME_KEYS: Record<string, TranslationKey> = {
	'builtin:all': 'cf.preset.all',
	'builtin:mine': 'cf.preset.mine',
	'builtin:tasks': 'filter.tasks',
	'builtin:events': 'cf.preset.events',
	'builtin:todo': 'tstatus.todo'
};

function localizedName(preset: CalendarFilterPreset): string {
	const key = PRESET_NAME_KEYS[preset.id];
	return key && isDefaultText(key, preset.name) ? t(key) : preset.name;
}

/** Renomme dans la langue actuelle les préréglages intégrés que l'utilisateur n'a pas renommés. */
export function localizePresetNames(list: CalendarFilterPreset[] | undefined): CalendarFilterPreset[] {
	return (list || []).map(p => {
		const name = localizedName(p);
		return name === p.name ? p : { ...p, name };
	});
}

export function seedFilterPresets(stored: CalendarFilterPreset[] | undefined): CalendarFilterPreset[] {
	const list = (stored || []).map(p => ({ ...p, name: localizedName(p), filter: normalizeFilter(p.filter) }));
	const ids = new Set(list.map(p => p.id));
	return [...BUILTIN_FILTER_PRESETS.filter(p => !ids.has(p.id)).map(copyPreset), ...list];
}

/** Rétablit un préréglage par défaut (nom, icône, filtres) ; absent de la liste, il y est remis à sa place d'origine. */
export function restoreDefaultPreset(list: CalendarFilterPreset[], id: string): CalendarFilterPreset[] {
	const original = BUILTIN_FILTER_PRESETS.find(p => p.id === id);
	if (!original) return list;
	if (list.some(p => p.id === id)) return list.map(p => p.id === id ? copyPreset(original) : p);
	// Réinsertion avant le premier préréglage par défaut qui le suit dans l'ordre d'origine
	const order = BUILTIN_FILTER_PRESETS.map(p => p.id);
	const after = order.slice(order.indexOf(id) + 1);
	const idx = list.findIndex(p => after.includes(p.id));
	const next = [...list];
	next.splice(idx === -1 ? next.filter(p => p.builtin).length : idx, 0, copyPreset(original));
	return next;
}

/** Rétablit tous les préréglages par défaut, en gardant ceux de l'utilisateur. */
export function restoreAllDefaultPresets(list: CalendarFilterPreset[]): CalendarFilterPreset[] {
	return BUILTIN_FILTER_PRESETS.reduce((acc, p) => restoreDefaultPreset(acc, p.id), list);
}

/** Le préréglage par défaut a-t-il été modifié (nom ou filtres) ? */
export function isPresetModified(preset: CalendarFilterPreset): boolean {
	const original = BUILTIN_FILTER_PRESETS.find(p => p.id === preset.id);
	return Boolean(original && (original.name !== preset.name || !sameFilter(original.filter, preset.filter)));
}

export const ROLE_LABELS: Record<Exclude<CalendarRole, 'ignore'>, string> = {
	primary: t('cf.role.primary'),
	secondary: t('cf.role.secondary'),
	other_person: t('cf.role.others')
};

const ROLE_HIDDEN_LABELS: Record<Exclude<CalendarRole, 'ignore'>, string> = {
	primary: t('cf.hide.primary'),
	secondary: t('cf.hide.secondary'),
	other_person: t('cf.hide.others')
};

const ROLES: CalendarRole[] = ['primary', 'secondary', 'other_person'];

const strings = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

/** Filtre complet et valide à partir de données enregistrées (anciennes versions comprises). */
export function normalizeFilter(raw: unknown): CalendarFilter {
	const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
	const bool = (key: keyof CalendarFilter) => typeof r[key] === 'boolean' ? r[key] : DEFAULT_CALENDAR_FILTER[key] as boolean;
	return {
		showTasks: bool('showTasks'),
		showEvents: bool('showEvents'),
		showEntries: bool('showEntries'),
		showDone: bool('showDone'),
		hiddenRoles: strings(r.hiddenRoles).filter((x): x is CalendarRole => (ROLES as string[]).includes(x)),
		hiddenCalendars: strings(r.hiddenCalendars),
		taskGroups: strings(r.taskGroups),
		searchText: typeof r.searchText === 'string' ? r.searchText.trim() : '',
		tags: normalizeTagList(strings(r.tags)),
		excludedTags: normalizeTagList(strings(r.excludedTags)),
		delegation: [...new Set(strings(r.delegation).filter(isDelegationKey))]
	};
}

/* ----- Personnes dans les tâches ----- */

export const DELEGATION_SELF = 'self';
export const DELEGATION_OTHERS = 'others';

function isDelegationKey(key: string): boolean {
	return key === DELEGATION_SELF || key === DELEGATION_OTHERS || (key.startsWith('person:') && key.length > 7);
}

export function delegationPersonKey(name: string): string {
	return `person:${DelegationFeature.personKey(name)}`;
}

/**
 * Une tâche passe-t-elle le filtre « personnes » ?
 * Rien de coché : tout passe, sauf les tâches des autres quand `hideOthers` (mode « attribuée »).
 */
export function matchesDelegationFilter(
	filter: CalendarFilter,
	task: { person?: string; people?: string[]; forOthers?: boolean },
	hideOthers = false
): boolean {
	const kept = filter.delegation || [];
	if (!kept.length) return !(hideOthers && task.forOthers);
	const people = task.people && task.people.length ? task.people : (task.person ? [task.person] : []);
	// Dans les modes « donnée par » et « contexte », une mention n'enlève pas la tâche de mes tâches.
	const mine = !task.forOthers;
	if (kept.includes(DELEGATION_SELF) && mine) return true;
	// « Autres » : la tâche mentionne quelqu'un d'autre que l'utilisateur
	if (kept.includes(DELEGATION_OTHERS) && task.person) return true;
	return people.some(p => kept.includes(delegationPersonKey(p)));
}

/** Libellé d'une catégorie de personnes, à partir des personnes connues. */
export function delegationLabel(key: string, people: Array<{ key: string; name: string }> = []): string {
	if (key === DELEGATION_SELF) return t('filter.mine');
	if (key === DELEGATION_OTHERS) return DelegationFeature.labels().othersChip;
	const person = people.find(p => p.key === key);
	return person ? person.name : key.slice(7);
}

/* ----- Filtres de description : texte libre et tags ----- */

/** Tag comparable : sans `#`, en minuscules, sans espaces autour. */
export function normalizeTag(tag: string): string {
	return tag.trim().replace(/^#+/, '').toLowerCase();
}

/** Liste de tags nettoyée, sans doublon ni valeur vide, dans l'ordre d'origine. */
export function normalizeTagList(tags: string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of tags) {
		const tag = normalizeTag(raw);
		if (!tag || seen.has(tag)) continue;
		seen.add(tag);
		out.push(tag);
	}
	return out;
}

/** Tags saisis à la main : séparés par des virgules ou des espaces. */
export function parseTagInput(value: string): string[] {
	return normalizeTagList(value.split(/[\s,;]+/));
}

/**
 * Champ unique « texte et tags » : `#tag` garde un tag, `-tag` (ou `-#tag`, `!tag`) l'exclut, le
 * reste est cherché tel quel. Un tiret dans un mot ou entre deux mots reste du texte.
 */
export function splitDescriptionInput(value: string): { text: string; tags: string[]; excluded: string[] } {
	const text: string[] = [];
	const tags: string[] = [];
	const excluded: string[] = [];
	for (const piece of value.split(/\s+/)) {
		if (!piece) continue;
		const tag = /^([-!]?)(#?)([^#\s!-].*)$/.exec(piece);
		if (tag?.[1]) excluded.push(tag[3]);
		else if (tag?.[2]) tags.push(tag[3]);
		else text.push(piece);
	}
	return { text: text.join(' '), tags: normalizeTagList(tags), excluded: normalizeTagList(excluded) };
}

/** Le tag porté correspond-il au tag demandé (un tag parent garde ses sous-tags) ? */
function tagMatches(carried: string, wanted: string): boolean {
	return carried === wanted || carried.startsWith(`${wanted}/`);
}

const hasAnyTag = (carried: string[], wanted: string[]): boolean => {
	const list = normalizeTagList(carried);
	return wanted.some(w => list.some(c => tagMatches(c, w)));
};

export function hasDescriptionFilter(filter: CalendarFilter): boolean {
	return Boolean(filter.searchText) || (filter.tags || []).length > 0 || (filter.excludedTags || []).length > 0;
}

/**
 * Un élément du calendrier passe-t-il les filtres de description ?
 * `texts` : tout ce qui est cherché par le texte libre (titre, lieu, note…).
 * `tags` : tags portés par l'élément (`#` facultatif).
 */
export function matchesDescriptionFilter(
	filter: CalendarFilter,
	item: { texts: Array<string | undefined>; tags?: string[] }
): boolean {
	const wanted = filter.tags || [];
	const excluded = filter.excludedTags || [];
	const carried = item.tags || [];
	if (excluded.length && hasAnyTag(carried, excluded)) return false;
	if (wanted.length && !hasAnyTag(carried, wanted)) return false;
	const needle = (filter.searchText || '').trim().toLowerCase();
	if (!needle) return true;
	// Les tags comptent aussi comme texte : chercher « santé » trouve #santé
	return [...item.texts, ...carried].some(t => (t || '').toLowerCase().includes(needle));
}

/** Tags écrits dans un texte libre (ex. le texte d'une entrée ou la note d'un événement). */
export function extractTags(...texts: Array<string | undefined>): string[] {
	const found: string[] = [];
	for (const text of texts) {
		if (!text) continue;
		for (const m of text.matchAll(/#([\p{L}\p{N}_/-]+)/gu)) found.push(m[1]);
	}
	return normalizeTagList(found);
}

const sorted = (list: string[]) => [...new Set(list)].sort().join('\u0000');

export function sameFilter(a: CalendarFilter, b: CalendarFilter): boolean {
	return a.showTasks === b.showTasks
		&& a.showEvents === b.showEvents
		&& a.showEntries === b.showEntries
		&& a.showDone === b.showDone
		&& sorted(a.hiddenRoles) === sorted(b.hiddenRoles)
		&& sorted(a.hiddenCalendars) === sorted(b.hiddenCalendars)
		&& sorted(a.taskGroups) === sorted(b.taskGroups)
		&& (a.searchText || '').trim().toLowerCase() === (b.searchText || '').trim().toLowerCase()
		&& sorted(a.tags || []) === sorted(b.tags || [])
		&& sorted(a.excludedTags || []) === sorted(b.excludedTags || [])
		&& sorted(a.delegation || []) === sorted(b.delegation || []);
}

/* ----- Catégories de tâches : quadrants, ou priorités si les quadrants sont désactivés ----- */

export interface TaskGroupOption {
	key: string;
	label: string;
	/** Variable CSS de la couleur de la catégorie */
	color: string;
}

const PRIORITY_ORDER: Array<[Exclude<TaskPriority, 'normal'>, string]> = [
	['highest', t('cf.prio.highest')], ['high', t('prio.high')], ['medium', t('prio.medium')], ['low', t('prio.low')], ['lowest', t('cf.prio.lowest')]
];

export function taskGroupOptions(matrixEnabled: boolean): TaskGroupOption[] {
	if (matrixEnabled) {
		return [
			{ key: 'q1', label: 'Q1', color: 'var(--tcal-q1)' },
			{ key: 'q2', label: 'Q2', color: 'var(--tcal-q2)' },
			{ key: 'q3', label: 'Q3', color: 'var(--tcal-q3)' },
			{ key: 'q4', label: 'Q4', color: 'var(--tcal-q4)' },
			{ key: 'none', label: t('cf.noQuadrant'), color: 'var(--tcal-task)' }
		];
	}
	return [
		...PRIORITY_ORDER.map(([p, label]) => ({ key: `prio:${p}`, label, color: `var(--tcal-prio-${p})` })),
		{ key: 'none', label: t('cf.noPriority'), color: 'var(--tcal-task)' }
	];
}

export function taskGroupKey(priority: TaskPriority | undefined, quad: MatrixQuadrant, matrixEnabled: boolean): string {
	if (matrixEnabled) return quad || 'none';
	return priority && priority !== 'normal' ? `prio:${priority}` : 'none';
}

/** Catégories retenues pour le mode actuel (null : aucun filtre sur les catégories). */
export function activeTaskGroups(filter: CalendarFilter, matrixEnabled: boolean): Set<string> | null {
	const valid = new Set(taskGroupOptions(matrixEnabled).map(o => o.key));
	const kept = filter.taskGroups.filter(k => valid.has(k));
	return kept.length ? new Set(kept) : null;
}

export function isCalendarVisible(filter: CalendarFilter, calendarId: string, role: CalendarRole | undefined): boolean {
	if (filter.hiddenCalendars.includes(calendarId)) return false;
	return !(role && filter.hiddenRoles.includes(role));
}

/** Coche ou décoche un agenda, même si tout son rôle était masqué (les autres agendas du rôle restent masqués). */
export function toggleCalendarInFilter(filter: CalendarFilter, calendarId: string, legend: Array<{ id: string; role: CalendarRole }>): CalendarFilter {
	const role = legend.find(l => l.id === calendarId)?.role;
	const hidden = new Set(filter.hiddenCalendars);
	let hiddenRoles = filter.hiddenRoles;
	if (role && hiddenRoles.includes(role)) {
		hiddenRoles = hiddenRoles.filter(r => r !== role);
		legend.filter(l => l.role === role && l.id !== calendarId).forEach(l => hidden.add(l.id));
		hidden.delete(calendarId);
	} else if (hidden.has(calendarId)) {
		hidden.delete(calendarId);
	} else {
		hidden.add(calendarId);
	}
	return { ...filter, hiddenRoles, hiddenCalendars: [...hidden], showEvents: true };
}

/** N'affiche que cet agenda. */
export function soloCalendar(filter: CalendarFilter, calendarId: string, legend: Array<{ id: string }>): CalendarFilter {
	return { ...filter, showEvents: true, hiddenRoles: [], hiddenCalendars: legend.map(l => l.id).filter(id => id !== calendarId) };
}

export function toggleRoleInFilter(filter: CalendarFilter, role: CalendarRole, legend: Array<{ id: string; role: CalendarRole }>): CalendarFilter {
	const roleIds = new Set(legend.filter(l => l.role === role).map(l => l.id));
	const visible = !filter.hiddenRoles.includes(role) && [...roleIds].some(id => !filter.hiddenCalendars.includes(id));
	return {
		...filter,
		showEvents: true,
		hiddenRoles: visible ? [...filter.hiddenRoles, role] : filter.hiddenRoles.filter(r => r !== role),
		// Réafficher un rôle réaffiche tous ses agendas
		hiddenCalendars: visible ? filter.hiddenCalendars : filter.hiddenCalendars.filter(id => !roleIds.has(id))
	};
}

/* ----- Résumé des filtres actifs (pastilles retirables) ----- */

export interface FilterChip {
	id: string;
	/** Libellé court (une pastille doit tenir dans la barre latérale) */
	label: string;
	icon: string;
	/** Détail complet, affiché en infobulle */
	detail?: string;
}

export function describeFilter(
	filter: CalendarFilter,
	ctx: {
		matrixEnabled: boolean;
		googleReady: boolean;
		entriesAvailable: boolean;
		legend: Array<{ id: string; name: string; role: CalendarRole }>;
		/** Fonctionnalité « tâches données » active, et personnes connues (pour les libellés) */
		delegationEnabled?: boolean;
		people?: Array<{ key: string; name: string }>;
	}
): FilterChip[] {
	const chips: FilterChip[] = [];
	if (filter.searchText) {
		const text = filter.searchText.trim();
		chips.push({
			id: 'text',
			label: `« ${text.length > 18 ? `${text.slice(0, 17)}…` : text} »`,
			detail: t('cf.textDetail', { text }),
			icon: 'search'
		});
	}
	const wanted = filter.tags || [];
	if (wanted.length) {
		chips.push({
			id: 'tags',
			label: wanted.length <= 2 ? wanted.map(t => `#${t}`).join(', ') : `${wanted.length} tags`,
			detail: t('cf.tagsDetail', { tags: wanted.map(tag => `#${tag}`).join(', ') }),
			icon: 'tag'
		});
	}
	const excluded = filter.excludedTags || [];
	if (excluded.length) {
		chips.push({
			id: 'tags-excluded',
			label: excluded.length === 1 ? t('cf.withoutTag', { tag: excluded[0] }) : t('cf.excludedTags', { count: excluded.length }),
			detail: t('cf.withoutDetail', { tags: excluded.map(tag => `#${tag}`).join(', ') }),
			icon: 'tag'
		});
	}
	if (!filter.showTasks) chips.push({ id: 'tasks', label: t('cf.noTasks'), icon: 'list-checks' });
	if (!filter.showDone) chips.push({ id: 'done', label: t('cf.doneHidden'), icon: 'check-circle-2' });
	if (filter.showTasks) {
		const groups = activeTaskGroups(filter, ctx.matrixEnabled);
		if (groups) {
			const labels = taskGroupOptions(ctx.matrixEnabled).filter(o => groups.has(o.key)).map(o => o.label);
			const kind = ctx.matrixEnabled ? t('cf.quadrantsWord') : t('cf.prioritiesWord');
			chips.push({
				id: 'groups',
				label: labels.length <= 2 ? labels.join(', ') : `${labels.length} ${kind}`,
				detail: labels.join(', '),
				icon: ctx.matrixEnabled ? 'grid-2x2' : 'flag'
			});
		}
	}
	if (filter.showTasks && ctx.delegationEnabled && (filter.delegation || []).length) {
		const labels = filter.delegation.map(k => delegationLabel(k, ctx.people));
		chips.push({
			id: 'delegation',
			label: labels.length <= 2 ? labels.join(', ') : t('cf.people', { count: labels.length }),
			detail: `${DelegationFeature.labels().section} : ${labels.join(', ')}`,
			icon: 'user-check'
		});
	}
	if (ctx.entriesAvailable && !filter.showEntries) chips.push({ id: 'entries', label: t('cf.noEntries'), icon: 'clock' });
	if (ctx.googleReady) {
		if (!filter.showEvents) {
			chips.push({ id: 'events', label: t('cf.noEvents'), icon: 'calendar-off' });
		} else {
			const present = new Set(ctx.legend.map(l => l.role));
			for (const role of filter.hiddenRoles) {
				if (role === 'ignore' || !present.has(role)) continue;
				chips.push({ id: `role:${role}`, label: ROLE_HIDDEN_LABELS[role], icon: 'eye-off' });
			}
			const hiddenOne = ctx.legend.filter(l => filter.hiddenCalendars.includes(l.id) && !filter.hiddenRoles.includes(l.role));
			if (hiddenOne.length === 1) chips.push({ id: 'calendars', label: t('cf.calHidden', { name: hiddenOne[0].name }), icon: 'eye-off' });
			else if (hiddenOne.length > 1) chips.push({ id: 'calendars', label: t('cf.calsHidden', { count: hiddenOne.length }), icon: 'eye-off' });
		}
	}
	return chips;
}

/** Retire la partie du filtre correspondant à une pastille. */
export function clearFilterChip(filter: CalendarFilter, chipId: string, legend: Array<{ id: string; role: CalendarRole }>): CalendarFilter {
	switch (chipId) {
		case 'text': return { ...filter, searchText: '' };
		case 'tags': return { ...filter, tags: [] };
		case 'tags-excluded': return { ...filter, excludedTags: [] };
		case 'tasks': return { ...filter, showTasks: true };
		case 'done': return { ...filter, showDone: true };
		case 'groups': return { ...filter, taskGroups: [] };
		case 'delegation': return { ...filter, delegation: [] };
		case 'entries': return { ...filter, showEntries: true };
		case 'events': return { ...filter, showEvents: true };
		case 'calendars': {
			const roles = new Set(filter.hiddenRoles);
			const visibleRoleIds = new Set(legend.filter(l => !roles.has(l.role)).map(l => l.id));
			return { ...filter, hiddenCalendars: filter.hiddenCalendars.filter(id => !visibleRoleIds.has(id)) };
		}
	}
	if (chipId.startsWith('role:')) {
		const role = chipId.slice(5) as CalendarRole;
		const roleIds = new Set(legend.filter(l => l.role === role).map(l => l.id));
		return { ...filter, hiddenRoles: filter.hiddenRoles.filter(r => r !== role), hiddenCalendars: filter.hiddenCalendars.filter(id => !roleIds.has(id)) };
	}
	return filter;
}

export function newPresetId(): string {
	return `custom:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}
