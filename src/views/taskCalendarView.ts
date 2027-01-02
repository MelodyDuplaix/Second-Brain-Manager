import { t } from '../i18n';
import { ItemView, ViewStateResult, WorkspaceLeaf, TFile, TAbstractFile, Menu, Notice, setIcon, normalizePath, debounce, Events, Platform } from 'obsidian';
import { ObsidianTask, TaskPriority } from '../models/task';
import { TaskMutator } from '../mutators/taskMutator';
import { MatrixAdapterFactory, MatrixQuadrant, MatrixFeature } from '../adapters/matrixAdapter';
import { InlineMetaPopover } from './inlineMetaPopover';
import { ConfirmModal } from '../modals/confirmModal';
import { VaultContextService } from '../services/vaultContextService';
import { NewTaskModal } from './newTaskModal';
import { ActionExecutor } from '../services/actionExecutor';
import {
	CalendarDate,
	CalendarDateField,
	TaskIndex,
	TaskWriter,
	bucketTasksByDate,
	compareTasks,
	computeDayEnergy,
	dayEnergyCapacity,
	EnergyTimedItem,
	getTaskDate,
	isTaskOpen,
	taskKey,
	locateTaskLine
} from '../services/taskCalendarService';
import { GoogleCalendarService } from '../services/googleCalendarService';
import { GoogleCalendarEvent, CalendarRole } from '../models/googleCalendar';
import { CalendarFilterPopover } from './calendarFilterPopover';
import {
	TOUCH_HOLD_MS, TOUCH_SLOP_PX, PointerSample, pushSample, isFlingRelease, viewShifted, selectionRange
} from '../services/touchGesture';
import {
	CalendarFilter,
	DEFAULT_CALENDAR_FILTER,
	GOOGLE_ONLY_PRESETS,
	activeTaskGroups,
	clearFilterChip,
	copyFilter,
	describeFilter,
	extractTags,
	isCalendarVisible,
	matchesDescriptionFilter,
	normalizeFilter,
	normalizeTagList,
	sameFilter,
	taskGroupKey,
	matchesDelegationFilter,
	delegationPersonKey
} from '../services/calendarFilters';
import { DelegationFeature } from '../models/delegation';
import {
	CalendarLegendEntry,
	bucketEventsByDate,
	buildCalendarColors,
	dedupeEvents,
	resolveCalendarId,
	eventDaySpan,
	eventKey,
	formatEventRange,
	formatEventTime,
	localParts,
	shiftEvent,
	toLocalIsoWithOffset
} from '../services/calendarEventsService';
import {
	calendarSnapMinutes,
	DailyEntry,
	DailyEntryIndex,
	entryBounds,
	entryKey,
	entryTaskKey,
	asTaskLine,
	formatClock,
	formatStart,
	gridHours,
	locateEntryLine,
	nightMinutes,
	untimedEntryLine
} from '../services/dailyEntriesService';
import { CalendarEventModal } from './calendarView';
import { DailyEntryModal, DailyEntryDraft } from './dailyEntryModal';
import { resolveEdgePush, resolveEdgeShrink, resolveMovePush, PushBlock, PushShift, PushDirection } from '../services/calendarPush';
import { RuleSubject, prioritize, ruleColor } from '../services/displayRules';
import { applyRuleColorTo, taskRuleSubject } from '../services/ruleStyling';
import { getTaskExclusionRules } from '../services/taskExclusionService';
import { TaskStatusRegistry } from '../models/taskStatusRegistry';
import SecondBrainPlugin from '../main';
import { DAY_START, PlacedBlock } from '../models/dayPlanner';
import { plainLinks } from '../utils/text';
import { MomentState, distanceLabel, durationLabel, momentState, shortDateLabel } from '../services/calendarLabels';
import { DayPlannerService, blockTime } from '../services/dayPlannerService';
import { openPlanBlockMenu } from './dayPlanCard';

import { asyncHandler } from '../utils/asyncHandler';
export const VIEW_TYPE_TASK_CALENDAR = 'sbm-task-calendar-view';

type CalendarMode = 'day' | 'week' | 'month' | 'agenda';
type LayoutSize = 'compact' | 'medium' | 'wide';

/** Élément placé dans la grille horaire (événement Google minuté ou entrée de note quotidienne). */
interface TimedItem {
	kind: 'event' | 'entry' | 'plan';
	key: string;
	day: string;
	/** Minutes depuis minuit sur ce jour */
	start: number;
	end: number;
	/** Commence la veille / finit le lendemain (événements sur plusieurs jours) */
	clippedStart: boolean;
	clippedEnd: boolean;
	point: boolean;
	event?: GoogleCalendarEvent;
	entry?: DailyEntry;
	/** Bloc transparent du planning de la journée */
	plan?: PlacedBlock;
	planDate?: string;
	col: number;
	cols: number;
}

/**
 * Libellé horaire d'un bloc de la grille : « 10:00 – 11:30 ».
 *
 * Sans heure de fin (entrée ponctuelle), seul le début est affiché. Un bloc commencé la veille
 * affiche « ↳ » au lieu de son début, un bloc qui finit le lendemain « → » au lieu de sa fin.
 */
export function gridTimeLabel(start: number, end: number | null, clippedStart = false, clippedEnd = false): string {
	const from = clippedStart ? '↳' : gridClock(start);
	if (end === null) return from;
	const to = clippedEnd ? '→' : gridClock(end);
	return `${from} – ${to}`;
}

/**
 * Heure affichée pour une minute de la grille. Une journée qui finit après minuit compte ses
 * minutes au-delà de 1440 : 1530 s'affiche « 01:30 ». 1440 reste « 24:00 », comme avant.
 */
export function gridClock(minutes: number): string {
	return formatClock(minutes > 1440 ? minutes - 1440 : minutes);
}

/**
 * Plage de la grille (début et fin en minutes depuis minuit du jour de la colonne, éventuellement
 * au-delà de 1440) ramenée au calendrier réel : un début après minuit passe au lendemain, une fin
 * après minuit devient une heure plus petite que le début (entrée à cheval sur minuit).
 */
export function splitGridRange<E extends number | null>(day: string, start: number, end: E): { day: string; start: number; end: E } {
	if (start >= 1440) {
		return {
			day: CalendarDate.addDays(day, 1),
			start: start - 1440,
			end: (end === null ? null : Math.min(1440, (end) - 1440)) as E
		};
	}
	if (end !== null && (end) > 1440) return { day, start, end: ((end) - 1440) as E };
	return { day, start, end };
}

const splitEntryRange = (draft: { date: string; start: number; end: number | null }): { date: string; start: number; end: number | null } => {
	const { day, start, end } = splitGridRange(draft.date, draft.start, draft.end);
	return { date: day, start, end };
};

/**
 * Créneau de la grille → jour de la note et heures (au-delà de 1440 après minuit). Sous minuit,
 * c'est la suite de la soirée : la ligne va toujours dans la note de la colonne.
 */
export function daySlot<E extends number | null>(day: string, start: number, end: E): { day: string; start: number; end: E } {
	return start >= 1440 ? { day, start, end } : splitGridRange(day, start, end);
}

/**
 * Entrée lâchée dans la grille → jour de sa note et heures. Une fin de soirée reste dans la note de
 * sa journée, qu'elle soit affichée en bas de sa colonne ou en haut de celle du lendemain.
 */
export function entryDrop(entry: { date: string; start: number }, gridDay: string, start: number, end: number | null): { day: string; start: number; end: number | null } {
	if (entry.start >= 1440 && start < DAY_START && gridDay === CalendarDate.addDays(entry.date, 1)) {
		return { day: entry.date, start: start + 1440, end: end === null ? null : end + 1440 };
	}
	return daySlot(gridDay, start, end);
}

/**
 * Façons de saisir un bloc de la grille horaire.
 *
 * `move` : le corps du bloc, déplaçable librement (y compris vers un autre jour).
 * `resize-start` / `resize-end` : une bande de bord, seule la durée du bloc change.
 * `push-start` / `push-end` : le mini-bouton d'un bord, les blocs touchés sont poussés.
 * `push-move` : le mini-bouton du milieu, le bloc se déplace en poussant les autres.
 */
export type GridDragMode = 'move' | 'push-move' | 'resize-start' | 'resize-end' | 'push-start' | 'push-end';

/** Mini-bouton d'un bord : sens dans lequel il pousse les voisins. */
export function pushDirectionOf(mode: GridDragMode): PushDirection | null {
	if (mode === 'push-start') return 'up';
	if (mode === 'push-end') return 'down';
	return null;
}

/** Le mode agit-il sur le bord haut du bloc ? */
export function movesStartEdge(mode: GridDragMode): boolean {
	return mode === 'resize-start' || mode === 'push-start';
}

/** Le mode déplace-t-il le bloc entier, à durée constante ? */
export function isMoveMode(mode: GridDragMode): boolean {
	return mode === 'move' || mode === 'push-move';
}

/** Durée au-delà de laquelle un appui immobile sur une poignée n'est plus un appui bref. */
const GRIP_TAP_MS = 350;

/**
 * Appui bref sur une poignée, et non un glisser. À la souris, un glisser ne démarre qu'après
 * quelques pixels ; au doigt, la prise est immédiate, donc on regarde le trajet et la durée.
 */
export function isGripTap(dragging: boolean, mouse: boolean, travelPx: number, elapsedMs: number): boolean {
	return !dragging || (!mouse && travelPx <= TOUCH_SLOP_PX && elapsedMs < GRIP_TAP_MS);
}

/** Poignées posées sur un bloc. */
export interface GridGrips {
	/** Bande du bord haut : omise sur un bloc court, sinon il ne resterait presque plus de zone cliquable */
	topBand: boolean;
	/** Mini-bouton du haut */
	topPush: boolean;
	/** Mini-bouton du milieu */
	middlePush: boolean;
	/**
	 * Les trois mini-boutons ne tiennent pas empilés dans la hauteur du bloc : ils sont posés
	 * en rangée, centrés verticalement, et débordent au besoin.
	 */
	inlineGrips: boolean;
}

/** Durée minimale, en minutes, pour qu'un bloc reçoive les mini-boutons du haut et du milieu. */
export const MIN_PUSH_BUTTON_MINUTES = 5;

/**
 * Poignées à poser sur un bloc.
 *
 * Les mini-boutons dépendent de la **durée** du bloc, pas de sa hauteur à l'écran : un bloc de
 * 5 min les reçoit, même très aplati par le niveau de zoom. Quand la hauteur ne permet pas de
 * les empiler, ils passent en rangée et débordent du bloc plutôt que de disparaître.
 *
 * La bande du bord haut, elle, reste conditionnée à la hauteur : c'est la zone cliquable du
 * bloc qu'elle gruge, et sur un bloc plat il n'en resterait rien.
 */
export function gridItemGrips(durationMinutes: number, heightPx: number, touch: boolean): GridGrips {
	const hasPushButtons = durationMinutes >= MIN_PUSH_BUTTON_MINUTES;
	return {
		topBand: heightPx >= (touch ? 48 : 34),
		topPush: hasPushButtons,
		middlePush: hasPushButtons,
		// Trois boutons empilés demandent leur hauteur cumulée, plus grande au doigt
		inlineGrips: heightPx < (touch ? 64 : 46)
	};
}

/** Entrée à placer à un jour et des heures de la grille. */
interface EntryMove {
	entry: DailyEntry;
	day: string;
	start: number;
	end: number | null;
}

interface GridDrag {
	item: TimedItem;
	el: HTMLElement;
	/**
	 * `move` : déplacer le bloc entier.
	 * `resize-start` / `resize-end` : tirer un bord, seule la durée du bloc change.
	 * `push-start` / `push-end` : tirer un bord en poussant les blocs voisins qui gêneraient.
	 */
	mode: GridDragMode;
	pointerId: number;
	pointerType: string;
	startX: number;
	startY: number;
	lastX: number;
	lastY: number;
	/** Minutes entre le début de l'élément et le point saisi */
	grabOffset: number;
	/** Minutes entre le point saisi et le bord tiré : le bord ne saute pas sous le pointeur */
	edgeOffset: number;
	/** Maj enfoncée : le mini-bouton de bord fait l'inverse de ce que montre son icône */
	invert: boolean;
	/** Début de l'appui, et plus grand écart atteint : un appui bref et immobile n'est pas un glisser */
	pressedAt: number;
	travel: number;
	active: boolean;
	holdTimer?: number;
	preview?: HTMLElement;
	targetDay?: string;
	targetStart?: number;
	targetEnd?: number;
	/** Blocs du jour au début du glisser : la poussée se recalcule toujours depuis ces positions. */
	dayItems: TimedItem[];
	/** Décalages à appliquer aux voisins (modes « pousser » uniquement) */
	shifts: PushShift[];
	/** Styles d'origine des voisins déplacés à l'écran, pour les remettre en place à l'annulation */
	shiftedEls: Map<HTMLElement, { top: string; height: string; time: string; short: boolean }>;
	scrollRaf?: number;
	/** Position du panneau au début du geste : s'il glisse, la barre latérale se referme */
	viewLeft: number;
	/** Derniers points du doigt, pour reconnaître un balayage au relâcher */
	trail: PointerSample[];
	/** Case du bandeau « Journée » visée : la tâche horodatée y perdra son heure */
	allDayTarget?: HTMLElement | null;
	/** Jour du ruban (ou du mini-mois) visé : le bloc y passe en gardant ses heures */
	dayTarget?: HTMLElement | null;
	/** Défilement automatique du ruban, quand le pointeur s'approche de l'un de ses bords */
	stripScrollRaf?: number;
	/** Document du calendrier (fenêtre de la barre latérale mobile, fenêtre détachée…) */
	doc: Document;
}

/** Cases de jour hors de la grille où lâcher un bloc pour le changer de jour : ruban et mini-mois. */
const GRID_DAY_TARGETS = '.sbm-tcal-pill, .sbm-tcal-mini-cell';

/**
 * Défilement automatique près d'un bord : pas (en px par image) selon la distance du pointeur
 * au bord, négatif vers le début. Nul hors de la zone `edge` ou hors des bornes.
 */
export function edgeScrollDelta(pos: number, min: number, max: number, edge: number): number {
	if (pos < min || pos > max) return 0;
	if (pos < min + edge) return -Math.ceil((min + edge - pos) / 3);
	if (pos > max - edge) return Math.ceil((pos - (max - edge)) / 3);
	return 0;
}

interface GridSelection {
	day: string;
	col: HTMLElement;
	pointerId: number;
	pointerType: string;
	anchor: number;
	current: number;
	startX: number;
	startY: number;
	lastY: number;
	/**
	 * Sélection en cours de tracé. À la souris : dès que le pointeur bouge. Au doigt : après
	 * l'appui long, le glisser étire alors le créneau au lieu de faire défiler la grille.
	 */
	moved: boolean;
	/** Le créneau a été étiré (au doigt ou depuis la marge, sinon : durée par défaut) */
	extended: boolean;
	/** Partie de la marge des heures : le créneau peut passer sur des blocs et changer de jour */
	fromGutter: boolean;
	holdTimer?: number;
	scrollRaf?: number;
	viewLeft: number;
	box?: HTMLElement;
	/** Document du calendrier : les écouteurs du geste y sont posés */
	doc: Document;
}

interface TaskCalendarState {
	mode: CalendarMode;
	anchor: string;
	dateField: CalendarDateField;
	showDone: boolean;
	miniMonthOpen: boolean;
	/** Mini-boutons du haut et du bas : rétrécir le voisin au lieu de pousser les blocs touchés */
	edgeShrink: boolean;
	collapsed: string[];
	/** Affiche les événements Google Calendar */
	showEvents: boolean;
	/** Agendas masqués (identifiants Google) */
	hiddenCalendars: string[];
	/** Affiche les tâches */
	showTasks: boolean;
	/** Rôles d'agendas masqués d'un coup (ex. secondaires) */
	hiddenRoles: CalendarRole[];
	/** Catégories de tâches gardées (quadrants ou priorités) ; vide : toutes */
	taskGroups: string[];
	/** Texte cherché dans la description (filtre enregistrable dans un préréglage) */
	searchText: string;
	/** Tags exigés (au moins un) ; vide : aucun filtre */
	tags: string[];
	/** Tags exclus */
	excludedTags: string[];
	/** Tâches données par d'autres : catégories gardées ; vide : toutes */
	delegation: string[];
	/** Lignes de titre dans la vue mois : 1, 2 ou 0 (en entier) */
	titleLines: number;
	/** Affichage en barre latérale étroite : liste (agenda) ou grille horaire du jour */
	compactMode: 'agenda' | 'day';
	/** Affiche les entrées horodatées des notes quotidiennes */
	showEntries: boolean;
	/** Hauteur d'une heure dans la grille horaire (px) */
	hourHeight: number;
}

interface DragItem {
	task?: ObsidianTask;
	event?: GoogleCalendarEvent;
	entry?: DailyEntry;
	/** Jour depuis lequel l'événement est saisi (événements sur plusieurs jours) */
	eventDay?: string;
}

interface DragSession extends DragItem {
	sourceEl: HTMLElement;
	pointerId: number;
	startX: number;
	startY: number;
	offsetX: number;
	offsetY: number;
	pointerType: string;
	active: boolean;
	ghost?: HTMLElement;
	ghostLabel?: HTMLElement;
	target?: HTMLElement | null;
	holdTimer?: number;
	navTimer?: number;
	navTarget?: HTMLElement | null;
	scrollRaf?: number;
	lastX: number;
	lastY: number;
	viewLeft: number;
	trail: PointerSample[];
	/** Document du calendrier : les écouteurs du geste y sont posés */
	doc: Document;
}

const COMPACT_MAX = 520;
const WIDE_MIN = 900;
/** Hauteurs d'heure proposées pour la grille horaire (zoom) */
const HOUR_HEIGHTS = [28, 36, 48, 60, 76, 96];
const DEFAULT_HOUR_HEIGHT = 60;
/** Hauteur par défaut des versions précédentes, encore enregistrée dans les vues jamais zoomées */
const OLD_HOUR_HEIGHT = 44;
/**
 * Durée minimale dessinée d'un bloc (minutes). Le pas d'aimantation, lui, est réglable :
 * voir `gridSnap()`.
 */
const GRID_MIN_SPAN = 5;
/** En dessous de cette hauteur, un bloc tient sur une ligne : titre à gauche, heures à droite */
const GRID_TWO_LINES_PX = 38;
const AGENDA_DAYS_COMPACT = 14;
const AGENDA_DAYS_WIDE = 28;
const UNDATED_PAGE = 40;
/** Nombre de jours rendus dans le ruban défilant (mode compact). */
const STRIP_SPAN = 91;
/** Jours rendus avant la cible quand le ruban est recentré. */
const STRIP_LEAD = 42;
/** Distance au bord (en jours) qui déclenche le recentrage. */
const STRIP_EDGE = 14;

const QUADRANT_LABELS: Record<string, string> = {
	q1: t('quadrant.q1'),
	q2: t('quadrant.q2'),
	q3: t('quadrant.q3'),
	q4: t('quadrant.q4')
};

const PRIORITY_ICONS: Partial<Record<TaskPriority, string>> = {
	highest: '🔺', high: '⏫', medium: '🔼', low: '🔽', lowest: '⏬'
};

export class TaskCalendarView extends ItemView {
	private plugin: SecondBrainPlugin;
	private index: TaskIndex;
	private writer: TaskWriter;
	private popover = new InlineMetaPopover();

	private state: TaskCalendarState = {
		mode: 'month',
		anchor: CalendarDate.today(),
		dateField: 'due',
		showDone: true,
		miniMonthOpen: false,
		edgeShrink: false,
		collapsed: [],
		showEvents: true,
		hiddenCalendars: [],
		showTasks: true,
		hiddenRoles: [],
		taskGroups: [],
		searchText: '',
		tags: [],
		excludedTags: [],
		delegation: [],
		titleLines: 2,
		compactMode: 'agenda',
		showEntries: true,
		hourHeight: DEFAULT_HOUR_HEIGHT
	};

	private layout: LayoutSize = 'wide';
	private today = CalendarDate.today();
	private query = '';
	private undatedLimit = UNDATED_PAGE;
	private loaded = false;
	private flash: { key: string; until: number } | null = null;
	/**
	 * Interface au doigt : pas de survol, donc les poignées n'apparaissent qu'une fois le bloc
	 * sélectionné, et elles sont plus grandes.
	 */
	private readonly touchUi = Platform.isMobile;
	/** Bloc sélectionné au doigt : ses poignées sont visibles. Survit aux rendus. */
	private selectedItemKey: string | null = null;

	private rootEl!: HTMLElement;
	private bodyEl!: HTMLElement;
	private drag: DragSession | null = null;
	private suppressClickUntil = 0;
	private pendingRender = false;
	private resizeObserver: ResizeObserver | null = null;

	// Ruban défilant du mode compact
	private stripEl: HTMLElement | null = null;
	private stripBuckets = new Map<string, ObsidianTask[]>();
	private stripOrigin: string | null = null;
	private stripFirstVisible: string | null = null;
	private stripPendingTarget: string | null = null;
	private stripIdleTimer: number | undefined;
	private stripPanning = false;
	private wheelAccumulator = 0;
	private wheelTargetIdx: number | null = null;
	private titleTextEl: HTMLElement | null = null;
	/** Mois affiché par le mini-mois, quand ses flèches l'éloignent du jour choisi */
	private miniMonth: string | null = null;
	/** Champ de recherche déplié (il reste ouvert tant qu'il contient du texte) */
	private searchOpen = false;
	/** Moments déjà passés d'aujourd'hui, repliés en tête de la liste */
	private pastOpen = false;
	/** Mises à jour liées à l'heure (bloc en cours, temps restant), rejouées chaque minute */
	private moments: Array<() => void> = [];

	// Événements Google Calendar
	private events: GoogleCalendarEvent[] = [];
	private eventBuckets = new Map<string, GoogleCalendarEvent[]>();
	private eventsRange: { start: string; end: string } | null = null;
	private eventsLoading = false;
	private eventsError: string | null = null;
	private legend: CalendarLegendEntry[] = [];
	private legendLoaded = false;
	private legendSource: { calendars: Array<{ id: string; name: string; color?: string }>; primaryId?: string } | null = null;

	// Agenda à défilement continu
	private agendaStart: string | null = null;
	private agendaCount = 0;
	private agendaFocus: string | null = null;
	private agendaEl: HTMLElement | null = null;
	private agendaScroller: HTMLElement | null = null;
	private agendaVariant: 'row' | 'card' = 'row';
	private agendaExtending = false;
	/** L'agenda a déjà été placé sur son jour de départ (les rendus suivants gardent la position) */
	private agendaPositioned = false;
	/** Jour en haut de l'agenda avant un nouveau rendu, et son décalage : l'agenda reprend au même endroit */
	private agendaAnchor: { day: string; offset: number } | null = null;
	/** Jour sur lequel placer l'agenda dès qu'il sera affiché (première ouverture, navigation). */
	private agendaPendingDay: string | null = null;
	/** Vrai quand le rendu a replacé l'agenda sur son jour (la restauration en pixels ne doit pas l'écraser) */
	private agendaAnchorRestored = false;
	private agendaScrollRaf: number | undefined;
	/** Pendant un défilement programmé, l'agenda ne s'agrandit pas (cela interromprait l'animation) */
	private agendaScrollLockUntil = 0;
	private taskBuckets = new Map<string, ObsidianTask[]>();

	// Aperçu au survol
	private peekEl: HTMLElement | null = null;
	private peekTimer: number | undefined;

	// Entrées horodatées des notes quotidiennes
	private entries: DailyEntryIndex;
	private entriesLoading = false;
	private entriesPending = false;

	// Grille horaire
	private gridDrag: GridDrag | null = null;
	private gridSelection: GridSelection | null = null;
	/** Position verticale conservée d'une période à l'autre (même zoom) */
	private gridScroll: { top: number; hourHeight: number } | null = null;

	/** Déplacements d'entrées enregistrés l'un après l'autre */
	private entryMoves: Promise<unknown> = Promise.resolve();
	/** Envois à l'agenda Google après un glisser, un par un : l'écran, lui, suit tout de suite. */
	private eventMoves: Promise<unknown> = Promise.resolve();
	/** Lignes déplacées dans une note pas encore relue : les clés des blocs suivent à la relecture. */
	private lineMoves: Array<{ path: string; to: number[] }> = [];

	private scheduleRender = debounce(() => this.renderUnlessBusy(), 180, true);

	constructor(leaf: WorkspaceLeaf, plugin: SecondBrainPlugin) {
		super(leaf);
		this.plugin = plugin;
		const templatesFolder = normalizePath(plugin.settings.templatesFolder || 'Templates');
		this.index = new TaskIndex(
			this.app,
			() => this.plugin.settings,
			(path) => !path.startsWith(`${templatesFolder}/`) && !getTaskExclusionRules(this.app, this.plugin.settings).isPathExcluded(path),
			// Les tâches des autres restent dans l'index : le filtre « personnes » décide de les montrer
			(tasks) => getTaskExclusionRules(this.app, this.plugin.settings).filter(tasks, { keepOthers: true })
		);
		this.writer = new TaskWriter(this.app, () => this.plugin.settings);
		this.entries = new DailyEntryIndex(this.app, () => this.plugin.settings);
	}

	getViewType(): string {
		return VIEW_TYPE_TASK_CALENDAR;
	}

	getDisplayText(): string {
		return t('view.calendar');
	}

	getIcon(): string {
		return 'calendar-check-2';
	}

	getState(): Record<string, unknown> {
		return { ...super.getState(), ...this.state };
	}

	async setState(state: unknown, result: ViewStateResult): Promise<void> {
		const s = (state || {}) as Partial<TaskCalendarState>;
		if (s.mode === 'day' || s.mode === 'month' || s.mode === 'week' || s.mode === 'agenda') this.state.mode = s.mode;
		if (s.compactMode === 'agenda' || s.compactMode === 'day') this.state.compactMode = s.compactMode;
		if (typeof s.showEntries === 'boolean') this.state.showEntries = s.showEntries;
		if (typeof s.hourHeight === 'number' && s.hourHeight >= 20 && s.hourHeight <= 160) this.state.hourHeight = s.hourHeight === OLD_HOUR_HEIGHT ? DEFAULT_HOUR_HEIGHT : s.hourHeight;
		if (s.dateField === 'due' || s.dateField === 'scheduled') this.state.dateField = s.dateField;
		if (typeof s.showDone === 'boolean') this.state.showDone = s.showDone;
		if (typeof s.edgeShrink === 'boolean') this.state.edgeShrink = s.edgeShrink;
		if (typeof s.miniMonthOpen === 'boolean') this.state.miniMonthOpen = s.miniMonthOpen;
		if (Array.isArray(s.collapsed)) this.state.collapsed = s.collapsed.filter(c => typeof c === 'string');
		if (typeof s.showEvents === 'boolean') this.state.showEvents = s.showEvents;
		if (Array.isArray(s.hiddenCalendars)) this.state.hiddenCalendars = s.hiddenCalendars.filter(c => typeof c === 'string');
		const f = normalizeFilter(s);
		if (typeof s.showTasks === 'boolean') this.state.showTasks = f.showTasks;
		if (Array.isArray(s.hiddenRoles)) this.state.hiddenRoles = f.hiddenRoles;
		if (Array.isArray(s.taskGroups)) this.state.taskGroups = f.taskGroups;
		if (typeof s.searchText === 'string') this.state.searchText = f.searchText;
		if (Array.isArray(s.tags)) this.state.tags = f.tags;
		if (Array.isArray(s.excludedTags)) this.state.excludedTags = f.excludedTags;
		if (Array.isArray(s.delegation)) this.state.delegation = f.delegation;
		if (s.titleLines === 0 || s.titleLines === 1 || s.titleLines === 2) this.state.titleLines = s.titleLines;
		// Première restauration de la vue : le préréglage d'ouverture remplace les derniers filtres
		if (!this.stateRestored) {
			this.stateRestored = true;
			this.applyStartupPreset();
		}
		await super.setState(state, result);
		if (this.loaded) this.render();
	}

	async onOpen(): Promise<void> {
		this.contentEl.empty();
		this.contentEl.addClass('sbm-tcal-host');
		this.rootEl = this.contentEl.createDiv({ cls: 'sbm-tcal' });
		this.rootEl.tabIndex = 0;
		this.rootEl.createDiv({ cls: 'sbm-tcal-loading', text: t('cal.loadingTasks') });

		this.layout = this.computeLayout(this.contentEl.clientWidth);
		this.resizeObserver = new ResizeObserver(entries => {
			this.updateBottomInset();
			const width = entries[0]?.contentRect.width ?? this.contentEl.clientWidth;
			const next = this.computeLayout(width);
			if (next !== this.layout) {
				this.layout = next;
				this.agendaPositioned = false;
				if (this.loaded && !this.drag) this.render();
			}
		});
		this.resizeObserver.observe(this.contentEl);
		this.registerEvent(this.app.workspace.on('layout-change', () => this.updateBottomInset()));
		this.registerEvent(this.app.workspace.on('css-change', () => this.updateBottomInset()));
		this.updateBottomInset();

		this.registerDomEvent(this.rootEl, 'keydown', (e) => this.onKeyDown(e));

		this.registerEvent(this.app.metadataCache.on('changed', (file) => this.onFileChanged(file)));
		this.registerEvent(this.app.vault.on('delete', (file) => {
			const hadTasks = this.index.removeFile(file.path);
			const hadEntries = this.entries.removeFile(file.path);
			if (hadTasks || hadEntries) this.requestRender();
		}));
		this.registerEvent(this.app.vault.on('create', (file) => {
			if (file instanceof TFile && this.entries.isBuilt() && this.entries.register(file)) this.ensureEntries();
		}));
		// Tâches données par d'autres activées/coupées ou jeton modifié : relecture des tâches
		this.registerEvent((this.app.workspace as Events).on('sbm:delegation-changed', () => this.reindexForDelegation()));
		this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
			this.index.removeFile(oldPath);
			this.entries.removeFile(oldPath);
			void this.onFileChanged(file);
		}));

		// Bascule de jour à minuit, et ligne « maintenant » de la grille horaire
		this.registerInterval(window.setInterval(() => {
			const now = CalendarDate.today();
			if (now !== this.today) {
				this.today = now;
				this.requestRender();
			} else {
				this.updateNowLine();
				this.moments.forEach(update => update());
			}
		}, 60 * 1000));

		// Synchronisation périodique de l'agenda Google
		const syncMinutes = Math.max(5, Number(this.plugin.settings.syncIntervalMinutes) || 15);
		this.registerInterval(window.setInterval(() => {
			if (this.plugin.settings.autoSyncGoogleCalendar !== false && this.googleReady() && this.state.showEvents) {
				void this.refreshEvents(false);
			}
		}, syncMinutes * 60 * 1000));

		this.registerDomEvent(window, 'blur', () => this.hidePeek());

		this.app.workspace.onLayoutReady(async () => {
			await this.index.buildAll();
			this.entries.rebuild();
			if (!this.startupPresetApplied) this.applyStartupPreset();
			this.loaded = true;
			this.render();
		});
	}

	async onClose(): Promise<void> {
		this.popover.close();
		this.filterPopover.close();
		this.hidePeek();
		this.peekEl?.remove();
		this.peekEl = null;
		this.cancelDrag();
		this.cancelGridDrag();
		this.clearGridSelection();
		this.resizeObserver?.disconnect();
		this.resizeObserver = null;
	}

	/** Relecture différée : le jeton se règle lettre par lettre dans les réglages. */
	private reindexForDelegation = debounce(async () => {
		if (!this.loaded) return;
		await this.index.buildAll();
		this.renderUnlessBusy();
	}, 800, true);

	/** Recharge complètement l'index (commande "Rafraîchir"). */
	public async refresh(): Promise<void> {
		await this.index.buildAll();
		this.entries.rebuild();
		if (this.loaded && this.entriesEnabled()) {
			// Notes relues avant de redessiner : sinon les entrées disparaissent un instant
			const range = this.visibleRange();
			await this.entries.ensureRange(CalendarDate.addDays(range.start, -7), CalendarDate.addDays(range.end, 7));
		}
		this.renderUnlessBusy();
		if (this.googleReady() && this.state.showEvents) await this.refreshEvents(true);
	}

	/** Le planning de la journée a changé : rien à relire, ni les notes ni l'agenda. */
	public refreshDayPlan(): void {
		this.requestRender();
	}

	/* ======================================================================
	   Événements Google Calendar
	   ====================================================================== */

	private googleReady(): boolean {
		const s = this.plugin.settings;
		return Boolean(s.googleRefreshToken && s.googleClientId && s.googleClientSecret);
	}

	/** Plage de jours actuellement affichée (pour savoir quels événements charger). */
	private visibleRange(): { start: string; end: string } {
		if (this.layout === 'compact') {
			const origin = this.stripOrigin || CalendarDate.addDays(CalendarDate.startOfWeek(this.state.anchor), -STRIP_LEAD);
			const agendaStart = this.agendaStart || CalendarDate.startOfWeek(this.state.anchor);
			const start = origin < agendaStart ? origin : agendaStart;
			const stripEnd = CalendarDate.addDays(origin, STRIP_SPAN);
			const agendaEnd = CalendarDate.addDays(agendaStart, this.agendaCount || AGENDA_DAYS_COMPACT);
			return { start, end: stripEnd > agendaEnd ? stripEnd : agendaEnd };
		}
		const mode = this.effectiveMode();
		if (mode === 'month') {
			const grid = CalendarDate.monthGrid(this.state.anchor);
			return { start: grid[0], end: grid[41] };
		}
		if (mode === 'week') {
			const days = CalendarDate.weekDays(this.state.anchor);
			return { start: days[0], end: days[6] };
		}
		if (mode === 'day') {
			return { start: this.state.anchor, end: this.state.anchor };
		}
		if (this.agendaStart !== null) {
			return { start: this.agendaStart, end: CalendarDate.addDays(this.agendaStart, this.agendaCount) };
		}
		const start = CalendarDate.startOfWeek(this.state.anchor);
		return { start, end: CalendarDate.addDays(start, AGENDA_DAYS_WIDE) };
	}

	/** Charge les événements manquants pour la plage visible (avec une marge), sans bloquer le rendu. */
	private ensureEvents(): void {
		if (!this.state.showEvents || !this.googleReady() || this.eventsLoading) return;
		const range = this.visibleRange();
		if (this.eventsRange && this.eventsRange.start <= range.start && this.eventsRange.end >= range.end) return;
		void this.fetchEvents(CalendarDate.addDays(range.start, -14), CalendarDate.addDays(range.end, 14));
	}

	private async fetchEvents(start: string, end: string): Promise<void> {
		this.eventsLoading = true;
		this.updateSyncIndicator();
		try {
			await this.loadLegend();
			const settings = this.plugin.settings;
			const calendarIds = this.legend.length ? this.legend.map(l => l.id) : undefined;
			const events = await GoogleCalendarService.getEvents(settings, {
				timeMin: CalendarDate.fromISO(start).toISOString().slice(0, 10) + 'T00:00:00Z',
				timeMax: CalendarDate.addDays(end, 1) + 'T00:00:00Z',
				calendarIds,
				maxResults: 2500
			});
			// Un événement présent dans plusieurs agendas n'est affiché qu'une fois (agenda le mieux classé)
			const rank = new Map(this.legend.map((l, i) => [l.id, i]));
			this.events = dedupeEvents(events, id => rank.get(id) ?? Number.MAX_SAFE_INTEGER);
			this.eventsRange = { start, end };
			this.eventsError = null;
		} catch (err) {
			this.eventsError = err instanceof Error ? err.message : String(err);
			// Mémorise la plage tentée pour ne pas relancer la requête à chaque rendu
			this.eventsRange = { start, end };
		} finally {
			this.eventsLoading = false;
		}
		this.requestRender();
	}

	/** Recharge les événements de la plage visible (bouton de synchronisation, intervalle, après une modification). */
	private async refreshEvents(reloadLegend: boolean): Promise<void> {
		if (reloadLegend) this.legendLoaded = false;
		this.eventsRange = null;
		const range = this.visibleRange();
		await this.fetchEvents(CalendarDate.addDays(range.start, -14), CalendarDate.addDays(range.end, 14));
	}

	private async loadLegend(): Promise<void> {
		if (this.legendLoaded) return;
		const settings = this.plugin.settings;
		let calendars: Array<{ id: string; name: string; color?: string }> = [];
		let primaryId: string | undefined;
		try {
			const list = await GoogleCalendarService.listCalendars(settings);
			calendars = list.map(c => ({ id: c.id, name: c.summary, color: c.backgroundColor }));
			primaryId = list.find(c => c.primary)?.id;
		} catch {
			// Liste indisponible : on se rabat sur les agendas configurés dans les réglages
		}
		const resolve = (id: string) => resolveCalendarId(id, primaryId);
		const configured = Object.keys(settings.calendarsConfig || {}).map(resolve);
		const selected = (settings.selectedCalendarIds || []).filter(id => id !== 'all').map(resolve);
		const defaultId = resolve(settings.defaultCalendarId || 'primary');
		const known = new Set(calendars.map(c => c.id));
		[...configured, ...selected, defaultId].forEach(id => {
			if (id && !known.has(id)) {
				known.add(id);
				calendars.push({ id, name: settings.calendarsConfig?.[id]?.summary || (id === 'primary' ? t('cal.primaryCalendar') : id) });
			}
		});
		// Sans configuration explicite des rôles, on se limite aux agendas sélectionnés (ou au principal)
		if (configured.length === 0 && !(settings.selectedCalendarIds || []).includes('all')) {
			const wanted = new Set(selected.length ? selected : [defaultId]);
			calendars = calendars.filter(c => wanted.has(c.id) || c.id === defaultId);
		}
		this.legendSource = { calendars, primaryId };
		this.legend = buildCalendarColors(settings, calendars, undefined, primaryId);
		this.legendLoaded = true;
	}

	/** Recalcule les couleurs des agendas (réglages modifiés) sans interroger Google. */
	public recolor(): void {
		if (this.legendSource) {
			const { calendars, primaryId } = this.legendSource;
			this.legend = buildCalendarColors(this.plugin.settings, calendars, undefined, primaryId);
		}
		this.render();
	}

	private calendarColor(calendarId: string): string {
		return this.legend.find(l => l.id === calendarId)?.color || 'var(--interactive-accent)';
	}

	/* ======================================================================
	   Filtres
	   ====================================================================== */

	private filterPopover = new CalendarFilterPopover({
		getFilter: () => this.getFilter(),
		setFilter: (f) => this.setFilter(f),
		legend: () => this.legend,
		googleReady: () => this.googleReady(),
		entriesAvailable: () => this.plugin.settings.dailyEntriesEnabled !== false,
		matrixEnabled: () => this.plugin.settings.matrixEnabled !== false,
		knownTags: () => this.knownTags(),
		delegationEnabled: () => DelegationFeature.isEnabled(),
		knownDelegators: () => this.knownDelegators(),
		presets: () => this.plugin.settings.calendarFilterPresets || [],
		startupPresetId: () => this.plugin.settings.calendarStartupPreset || '',
		setStartupPresetId: async (id) => {
			this.plugin.settings.calendarStartupPreset = id;
			await this.plugin.saveSettings();
		},
		savePresets: async (presets) => {
			this.plugin.settings.calendarFilterPresets = presets;
			await this.plugin.saveSettings();
		}
	});

	private stateRestored = false;
	private startupPresetApplied = false;

	/**
	 * Applique (une fois, à l'ouverture) les réglages d'ouverture du calendrier : mode de la vue
	 * étroite (barre latérale) et préréglage de filtres, s'il existe encore.
	 */
	private applyStartupPreset(): void {
		this.startupPresetApplied = true;
		const sidebarMode = this.plugin.settings.calendarSidebarDefaultMode;
		if (sidebarMode === 'agenda' || sidebarMode === 'day') this.state.compactMode = sidebarMode;
		const id = this.plugin.settings.calendarStartupPreset;
		const preset = id ? (this.plugin.settings.calendarFilterPresets || []).find(p => p.id === id) : undefined;
		if (!preset) return;
		const f = normalizeFilter(preset.filter);
		Object.assign(this.state, f);
	}

	private getFilter(): CalendarFilter {
		const s = this.state;
		return {
			showTasks: s.showTasks,
			showEvents: s.showEvents,
			showEntries: s.showEntries,
			showDone: s.showDone,
			hiddenRoles: [...s.hiddenRoles],
			hiddenCalendars: [...s.hiddenCalendars],
			taskGroups: [...s.taskGroups],
			searchText: s.searchText || '',
			tags: [...(s.tags || [])],
			excludedTags: [...(s.excludedTags || [])],
			delegation: [...(s.delegation || [])]
		};
	}

	private setFilter(filter: CalendarFilter): void {
		const f = normalizeFilter(filter);
		const s = this.state;
		s.showTasks = f.showTasks;
		s.showEvents = f.showEvents;
		s.showEntries = f.showEntries;
		s.showDone = f.showDone;
		s.hiddenRoles = f.hiddenRoles;
		s.hiddenCalendars = f.hiddenCalendars;
		s.taskGroups = f.taskGroups;
		s.searchText = f.searchText;
		s.tags = f.tags;
		s.excludedTags = f.excludedTags;
		s.delegation = f.delegation;
		this.undatedLimit = UNDATED_PAGE;
		this.saveState();
		this.renderPreservingScroll();
	}

	/** Tags présents dans les tâches et les entrées, les plus utilisés d'abord (proposés dans les filtres). */
	private knownTags(): string[] {
		const counts = new Map<string, number>();
		const add = (tags: string[]) => {
			for (const tag of normalizeTagList(tags)) counts.set(tag, (counts.get(tag) || 0) + 1);
		};
		for (const task of this.index.getAll()) add(task.domainTags || []);
		if (this.entriesEnabled()) {
			for (const entry of this.entries.allEntries()) add(extractTags(entry.text));
		}
		return [...counts.entries()]
			.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
			.map(([tag]) => tag);
	}

	private filterContext() {
		return {
			matrixEnabled: this.plugin.settings.matrixEnabled !== false,
			googleReady: this.googleReady(),
			entriesAvailable: this.plugin.settings.dailyEntriesEnabled !== false,
			legend: this.legend,
			delegationEnabled: DelegationFeature.isEnabled(),
			people: this.knownDelegators()
		};
	}

	/** Personnes mentionnées dans les tâches (clé de filtre, orthographe la plus fréquente, nombre de tâches). */
	private knownDelegators(): Array<{ key: string; name: string; count: number }> {
		if (!DelegationFeature.isEnabled()) return [];
		return DelegationFeature.groupByPerson(this.index.getAll(), t => t.person)
			.map(g => ({ key: delegationPersonKey(g.name), name: g.name, count: g.items.length }));
	}

	/** Préréglage (intégré ou personnel) correspondant exactement aux filtres actuels. */
	private matchingPresetName(): string | null {
		const filter = this.getFilter();
		if (sameFilter(filter, DEFAULT_CALENDAR_FILTER)) return null;
		const preset = (this.plugin.settings.calendarFilterPresets || []).find(p => sameFilter(filter, p.filter));
		return preset ? preset.name : null;
	}

	/** Menu des préréglages, sous la pastille de filtre : un clic applique, le panneau complet reste à un clic. */
	private openPresetMenu(anchor: HTMLElement): void {
		if (this.filterPopover.isOpen()) this.filterPopover.close();
		const filter = this.getFilter();
		const google = this.googleReady();
		const presets = (this.plugin.settings.calendarFilterPresets || [])
			.filter(p => google || !GOOGLE_ONLY_PRESETS.has(p.id));

		const menu = new Menu();
		if (presets.length) {
			for (const preset of presets) {
				const active = sameFilter(filter, preset.filter);
				menu.addItem(i => i
					.setTitle(preset.name)
					.setIcon(preset.icon || 'bookmark')
					.setChecked(active)
					.onClick(() => {
						if (!active) this.setFilter(copyFilter(preset.filter));
					}));
			}
		} else {
			menu.addItem(i => i.setTitle(t('cal.noPresets')).setIcon('bookmark').setDisabled(true));
		}
		menu.addSeparator();
		menu.addItem(i => i
			.setTitle(t('settings.presets.showAll'))
			.setIcon('x')
			.setDisabled(sameFilter(filter, DEFAULT_CALENDAR_FILTER))
			.onClick(() => this.setFilter({ ...DEFAULT_CALENDAR_FILTER })));
		menu.addItem(i => i
			.setTitle(t('cal.editFilters'))
			.setIcon('sliders-horizontal')
			.onClick(() => this.openFilters()));
		this.showMenuUnder(menu, anchor);
	}

	/** Ouvre un menu sous son bouton, aligné sur son bord gauche ou droit, et garde le bouton allumé. */
	private showMenuUnder(menu: Menu, anchor: HTMLElement, alignRight = false): void {
		const rect = anchor.getBoundingClientRect();
		anchor.addClass('is-open');
		menu.onHide(() => anchor.removeClass('is-open'));
		menu.showAtPosition({ x: alignRight ? rect.right : rect.left, y: rect.bottom + 4, left: alignRight }, anchor.doc);
	}

	/**
	 * Pastille de filtre : le préréglage reconnu, sinon le filtre ou leur nombre. Un clic propose les
	 * préréglages, la croix réaffiche tout. Quand il y a la place, chaque filtre se retire d'un clic.
	 */
	private renderFilterPill(container: HTMLElement): void {
		const chips = describeFilter(this.getFilter(), this.filterContext());
		const presetName = this.matchingPresetName();
		const pill = container.createDiv({ cls: 'sbm-tcal-filter-pill' });
		pill.toggleClass('is-filtered', chips.length > 0);
		const btn = pill.createEl('button', { cls: 'sbm-tcal-filter-btn' });
		setIcon(btn.createSpan({ cls: 'sbm-tcal-filter-btn-icon' }), 'filter');
		btn.createSpan({
			cls: 'sbm-tcal-filter-btn-text',
			text: presetName || (chips.length === 1 ? chips[0].label : chips.length ? t('cal.filterCount', { count: chips.length }) : t('cal.filters'))
		});
		btn.title = chips.length
			? t('cal.filterPillHelp', { summary: chips.map(c => c.detail || c.label).join(' · ') })
			: t('cal.presetsHelp');
		btn.setAttribute('aria-haspopup', 'menu');
		if (this.filterPopover.isOpen()) btn.addClass('is-open');
		btn.addEventListener('click', () => this.openPresetMenu(btn));
		btn.addEventListener('contextmenu', (e) => {
			e.preventDefault();
			this.openFilters();
		});
		if (!chips.length) return;

		const reset = pill.createEl('button', { cls: 'sbm-tcal-filter-pill-x' });
		setIcon(reset, 'x');
		reset.title = t('settings.presets.showAll');
		reset.setAttribute('aria-label', t('settings.presets.showAll'));
		reset.addEventListener('click', () => this.setFilter({ ...DEFAULT_CALENDAR_FILTER }));

		if (presetName || chips.length < 2 || this.layout === 'compact') return;
		const track = container.createDiv({ cls: 'sbm-tcal-filter-track' });
		chips.forEach(chip => {
			const el = track.createEl('button', { cls: 'sbm-tcal-filter-track-chip' });
			el.createSpan({ text: chip.label });
			setIcon(el.createSpan({ cls: 'sbm-tcal-filter-track-x' }), 'x');
			el.title = t('cal.removeFilter', { label: chip.detail || chip.label });
			el.addEventListener('click', () => this.setFilter(clearFilterChip(this.getFilter(), chip.id, this.legend)));
		});
	}

	private openFilters(): void {
		const btn = this.rootEl.querySelector<HTMLElement>('.sbm-tcal-filter-btn');
		if (btn) this.filterPopover.toggle(btn);
	}


	private getVisibleEvents(): GoogleCalendarEvent[] {
		if (!this.state.showEvents || !this.googleReady()) return [];
		const q = this.query.trim().toLowerCase();
		const filter = this.getFilter();
		const roles = new Map(this.legend.map(l => [l.id, l.role]));
		const known = new Set(this.legend.map(l => l.id));
		return this.events.filter(ev => {
			if (!isCalendarVisible(filter, ev.calendarId, roles.get(ev.calendarId))) return false;
			if (known.size && !known.has(ev.calendarId)) return false;
			// Les événements Google n'ont pas de tags : ceux écrits dans le titre ou la note comptent
			if (!matchesDescriptionFilter(filter, {
				texts: [ev.summary, ev.location, ev.description],
				tags: extractTags(ev.summary, ev.description)
			})) return false;
			if (!q) return true;
			return (ev.summary || '').toLowerCase().includes(q)
				|| (ev.location || '').toLowerCase().includes(q)
				|| (ev.calendarName || '').toLowerCase().includes(q);
		});
	}

	private updateSyncIndicator(): void {
		const btn = this.rootEl?.querySelector<HTMLElement>('.sbm-tcal-sync');
		if (!btn) return;
		btn.toggleClass('is-loading', this.eventsLoading);
		btn.toggleClass('is-error', Boolean(this.eventsError) && !this.eventsLoading);
		btn.empty();
		setIcon(btn, this.eventsError && !this.eventsLoading ? 'cloud-off' : 'refresh-cw');
		btn.title = this.eventsLoading
			? t('cal.syncing')
			: this.eventsError
				? t('cal.syncError', { error: this.eventsError ?? '' })
				: t('cal.sync');
	}

	/**
	 * Nouvel événement sur un créneau de la grille. La fenêtre ne connaît qu'un jour : un créneau
	 * à cheval sur minuit s'arrête à 23:59, un créneau après minuit est créé le lendemain.
	 */
	private openEventModalAt(day: string, start: number, end: number): void {
		const r = splitGridRange(day, start, end);
		const last = r.end > r.start ? Math.min(r.end, 1439) : 1439;
		this.openEventModal(undefined, r.day, formatClock(r.start), formatClock(last));
	}

	private openEventModal(ev?: GoogleCalendarEvent, day?: string, startTime?: string, endTime?: string): void {
		new CalendarEventModal(this.app, this.plugin, ev, day, async () => {
			await this.refreshEvents(false);
		}, startTime, endTime, ev && (() => this.confirmDeleteEvent(ev))).open();
	}

	private confirmDeleteEvent(ev: GoogleCalendarEvent): void {
		new ConfirmModal(this.app, t('cal.deleteEventConfirm', { name: ev.summary ?? '' }), t('cal.deleteEventDesc'), asyncHandler(async () => {
			try {
				await GoogleCalendarService.deleteEvent(this.plugin.settings, ev.id, ev.calendarId);
				this.events = this.events.filter(x => eventKey(x) !== eventKey(ev));
				new Notice(t('cal.eventDeleted', { name: ev.summary ?? '' }));
				this.renderPreservingScroll();
			} catch (err) {
				new Notice(t('cal.deleteFailed', { message: err instanceof Error ? err.message : String(err) }));
			}
		})).open();
	}

	/** Déplacement optimiste d'un événement de `deltaDays` jours (heures et durée conservées). */
	private async moveEvent(ev: GoogleCalendarEvent, deltaDays: number): Promise<void> {
		if (!deltaDays) return;
		const shift = shiftEvent(ev, deltaDays);
		if (!shift) return;
		const previous = { start: ev.start, end: ev.end };
		ev.start = shift.start;
		ev.end = shift.end;
		this.flash = { key: eventKey(ev), until: Date.now() + 900 };
		this.renderPreservingScroll();
		try {
			await GoogleCalendarService.updateEvent(this.plugin.settings, ev.id, shift.update);
			const span = eventDaySpan(ev);
			if (span) new Notice(`📅 ${ev.summary} → ${CalendarDate.relativeLabel(span.first, this.today)}`, 2500);
		} catch (err) {
			ev.start = previous.start;
			ev.end = previous.end;
			new Notice(t('cal.moveEventFailed', { message: err instanceof Error ? err.message : String(err) }));
			this.renderPreservingScroll();
		}
	}

	/**
	 * Brouillon d'entrée de journal repris d'un événement : jour cliqué, titre, et heures de
	 * l'événement quand il commence ce jour-là. Une fin le lendemain reste possible (entrée à
	 * cheval sur minuit) ; au-delà, ou pour un événement « journée », l'heure reste à choisir.
	 */
	private entryDraftFromEvent(ev: GoogleCalendarEvent, day: string): Partial<DailyEntryDraft> {
		const draft: Partial<DailyEntryDraft> = { date: day, text: (ev.summary || t('cal.event')).trim() };
		if (ev.allDay || !ev.start?.dateTime) return draft;
		const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
		const s = localParts(ev.start.dateTime);
		// Affiché sous minuit, en bas de la colonne : c'est encore la soirée de ce jour
		const late = s.date === CalendarDate.addDays(day, 1) && toMin(s.time) < this.gridSpill() ? 1440 : 0;
		if (s.date !== day && !late) return draft;
		draft.start = toMin(s.time);
		if (ev.end?.dateTime) {
			const e = localParts(ev.end.dateTime);
			const end = toMin(e.time);
			const diff = CalendarDate.diffDays(s.date, e.date);
			if ((diff === 0 && end > draft.start) || (diff === 1 && end < draft.start)) draft.end = end + late;
		}
		draft.start += late;
		return draft;
	}

	private openEventMenu(e: MouseEvent, ev: GoogleCalendarEvent, day: string): void {
		const menu = new Menu();
		menu.addItem(i => i.setTitle(t('cal.editEvent')).setIcon('pencil').onClick(() => this.openEventModal(ev)));
		if (ev.htmlLink) {
			menu.addItem(i => i.setTitle(t('cal.openInGoogle')).setIcon('external-link').onClick(() => window.open(ev.htmlLink, '_blank')));
		}
		menu.addSeparator();
		const choices: Array<[string, string, string]> = [
			[t('date.today'), 'sun', this.today],
			[t('date.tomorrow'), 'sunrise', CalendarDate.addDays(this.today, 1)],
			[t('date.weekLater'), 'calendar-plus', CalendarDate.addDays(day, 7)]
		];
		choices.forEach(([label, icon, target]) => {
			if (target === day) return;
			menu.addItem(i => i.setTitle(label).setIcon(icon).onClick(() => this.moveEvent(ev, CalendarDate.diffDays(day, target))));
		});
		menu.addSeparator();
		if (this.plugin.settings.dailyEntriesEnabled !== false) {
			menu.addItem(i => i.setTitle(t('cal.eventToEntry')).setIcon('clock').onClick(() => this.openEntryModal(undefined, this.entryDraftFromEvent(ev, day))));
			menu.addSeparator();
		}
		menu.addItem(i => {
			i.setTitle(t('cal.deleteEvent')).setIcon('trash-2').onClick(() => this.confirmDeleteEvent(ev));
			(i as unknown as { setWarning?: (w: boolean) => void }).setWarning?.(true);
		});
		menu.showAtMouseEvent(e);
	}

	/* ======================================================================
	   Aperçu au survol (titre complet et détails)
	   ====================================================================== */

	private attachPeek(chip: HTMLElement, fill: (el: HTMLElement) => void): void {
		chip.addEventListener('pointerenter', (e) => {
			if (e.pointerType !== 'mouse' || this.drag) return;
			if (this.peekTimer) window.clearTimeout(this.peekTimer);
			this.peekTimer = window.setTimeout(() => this.showPeek(chip, fill), 380);
		});
		chip.addEventListener('pointerleave', () => this.hidePeek());
	}

	private showPeek(anchor: HTMLElement, fill: (el: HTMLElement) => void): void {
		if (this.isBusy() || !anchor.isConnected) return;
		if (this.peekEl && this.peekEl.doc !== anchor.doc) {
			this.peekEl.remove();
			this.peekEl = null;
		}
		if (!this.peekEl) {
			this.peekEl = anchor.doc.body.createDiv({ cls: 'sbm-tcal-peek' });
		}
		const peek = this.peekEl;
		peek.empty();
		fill(peek);
		peek.removeClass('is-visible');
		peek.style.removeProperty('left');
		peek.style.removeProperty('top');
		const rect = anchor.getBoundingClientRect();
		const pw = peek.offsetWidth;
		const ph = peek.offsetHeight;
		const margin = 8;
		let left = rect.left;
		const win = anchor.win;
		if (left + pw > win.innerWidth - margin) left = win.innerWidth - pw - margin;
		left = Math.max(margin, left);
		let top = rect.bottom + 6;
		if (top + ph > win.innerHeight - margin) top = rect.top - ph - 6;
		peek.style.left = `${Math.round(left)}px`;
		peek.style.top = `${Math.round(Math.max(margin, top))}px`;
		win.requestAnimationFrame(() => peek.addClass('is-visible'));
	}

	private hidePeek(): void {
		if (this.peekTimer) window.clearTimeout(this.peekTimer);
		this.peekTimer = undefined;
		this.peekEl?.removeClass('is-visible');
	}

	private fillTaskPeek(task: ObsidianTask): (el: HTMLElement) => void {
		return (el) => {
			const date = getTaskDate(task, this.state.dateField);
			const quad = this.quadrantOf(task);
			const accent = this.taskAccent(task, quad);
			if (accent) el.style.setProperty('--chip-accent', accent);
			else el.style.removeProperty('--chip-accent');
			this.applyRuleColor(el, this.taskSubject(task));
			el.createDiv({ cls: 'sbm-tcal-peek-title', text: this.displayTitle(task.title) });
			const meta = el.createDiv({ cls: 'sbm-tcal-peek-meta' });
			if (date) meta.createSpan({ text: `📅 ${CalendarDate.relativeLabel(date, this.today)}` });
			if (task.scheduledDate && this.state.dateField === 'due') meta.createSpan({ text: `⏳ ${CalendarDate.relativeLabel(CalendarDate.normalize(task.scheduledDate) || task.scheduledDate, this.today)}` });
			if (quad) meta.createSpan({ text: quad.toUpperCase() });
			if (task.priority && PRIORITY_ICONS[task.priority]) meta.createSpan({ text: PRIORITY_ICONS[task.priority] as string });
			if (task.energy) meta.createSpan({ text: `⚡${task.energy}` });
			if (task.pieces && this.plugin.isFeatureEnabled('gamification')) meta.createSpan({ text: `🪙${task.pieces}` });
			if (task.recurrence) meta.createSpan({ text: `🔁 ${task.recurrence}` });
			if (task.statusChar !== ' ') meta.createSpan({ text: `[${task.statusChar}] ${TaskStatusRegistry.nameOf(task.statusChar)}` });
			if (task.person) meta.createSpan({ text: `${DelegationFeature.labels().badge}${DelegationFeature.labels().describe((task.people || [task.person]).join(', '))}` });
			if (task.domainTags.length) {
				const tags = el.createDiv({ cls: 'sbm-tcal-peek-tags' });
				task.domainTags.forEach(t => tags.createSpan({ cls: 'sbm-tcal-meta tag', text: t }));
			}
			el.createDiv({ cls: 'sbm-tcal-peek-file', text: t('cal.fileLine', { path: task.filePath.replace(/\.md$/, ''), line: task.lineNumber }) });
		};
	}

	private fillEventPeek(ev: GoogleCalendarEvent): (el: HTMLElement) => void {
		return (el) => {
			el.style.setProperty('--chip-accent', this.calendarColor(ev.calendarId));
			this.applyRuleColor(el, this.eventSubject(ev));
			el.createDiv({ cls: 'sbm-tcal-peek-title', text: ev.summary || t('common.untitledCap') });
			const meta = el.createDiv({ cls: 'sbm-tcal-peek-meta' });
			meta.createSpan({ text: `🕒 ${formatEventRange(ev)}` });
			if (ev.location) meta.createSpan({ text: `📍 ${ev.location}` });
			if (ev.attendees?.length) meta.createSpan({ text: `👥 ${ev.attendees.length}` });
			const cal = this.legend.find(l => l.id === ev.calendarId);
			const calLine = el.createDiv({ cls: 'sbm-tcal-peek-file' });
			const dot = calLine.createSpan({ cls: 'sbm-tcal-peek-dot' });
			dot.style.background = this.calendarColor(ev.calendarId);
			calLine.appendText(cal?.name || ev.calendarName || t('settings.section.google'));
			if (ev.description) {
				const desc = ev.description.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
				if (desc) el.createDiv({ cls: 'sbm-tcal-peek-desc', text: desc.length > 220 ? `${desc.slice(0, 220)}…` : desc });
			}
		};
	}

	/* ======================================================================
	   Données
	   ====================================================================== */

	private async onFileChanged(file: TAbstractFile): Promise<void> {
		if (!(file instanceof TFile) || file.extension !== 'md') return;
		const [tasksChanged, entriesChanged] = await Promise.all([
			this.index.updateFile(file),
			this.entriesEnabled() ? this.entries.updateFile(file) : Promise.resolve(false)
		]);
		this.followLineMoves(file.path);
		if (tasksChanged || entriesChanged) this.requestRender();
	}

	/** Un bloc est désigné par sa ligne : la sélection au doigt et l'éclat du dépôt suivent la ligne déplacée. */
	private followLineMoves(path: string): void {
		const moves = this.lineMoves.filter(m => m.path === path);
		if (!moves.length) return;
		this.lineMoves = this.lineMoves.filter(m => m.path !== path);
		const follow = (key: string): string => moves.reduce((current, { to }) => {
			const was = to.findIndex((_now, line) => entryKey({ filePath: path, line }) === current);
			return was === -1 ? current : entryKey({ filePath: path, line: to[was] });
		}, key);
		if (this.selectedItemKey) this.selectedItemKey = follow(this.selectedItemKey);
		if (this.flash) this.flash = { ...this.flash, key: follow(this.flash.key) };
	}

	/* ======================================================================
	   Entrées horodatées des notes quotidiennes
	   ====================================================================== */

	private entriesEnabled(): boolean {
		return this.plugin.settings.dailyEntriesEnabled !== false && this.state.showEntries;
	}

	/** Lit (sans bloquer le rendu) les notes quotidiennes de la plage affichée. */
	private ensureEntries(): void {
		if (!this.entriesEnabled() || !this.loaded) return;
		if (this.entriesLoading) {
			this.entriesPending = true;
			return;
		}
		const range = this.visibleRange();
		this.entriesLoading = true;
		this.entries.ensureRange(CalendarDate.addDays(range.start, -7), CalendarDate.addDays(range.end, 7))
			.then(changed => {
				this.entriesLoading = false;
				if (changed) this.requestRender();
				if (this.entriesPending) {
					this.entriesPending = false;
					this.ensureEntries();
				}
			})
			.catch(() => {
				this.entriesLoading = false;
				this.entriesPending = false;
			});
	}

	/** Entrées d'un jour, filtrées (recherche, tâches terminées). */
	private dayEntries(day: string): DailyEntry[] {
		if (!this.entriesEnabled()) return [];
		const q = this.query.trim().toLowerCase();
		const filter = this.getFilter();
		return this.entries.entriesFor(day).filter(e => {
			if (!this.state.showDone && e.statusChar !== undefined) {
				const type = TaskStatusRegistry.typeOf(e.statusChar);
				if (type === 'DONE' || type === 'CANCELLED') return false;
			}
			if (!matchesDescriptionFilter(filter, { texts: [e.text], tags: extractTags(e.text) })) return false;
			return !q || e.text.toLowerCase().includes(q);
		});
	}

	/** Pas d'aimantation de la grille, réglable (5 min par défaut). */
	private gridSnap(): number {
		return calendarSnapMinutes(this.plugin.settings.calendarSnapMinutes);
	}

	private entryDuration(): number {
		return Math.max(5, Number(this.plugin.settings.dailyEntriesDefaultDuration) || 30);
	}

	/** Tâche de l'index correspondant à une entrée cochable (pour réutiliser le cycle des statuts). */
	private taskForEntry(entry: DailyEntry): ObsidianTask | undefined {
		if (entry.statusChar === undefined) return undefined;
		const key = entryTaskKey(entry);
		return this.index.getAll().find(t => taskKey(t) === key);
	}

	private entryTitle(entry: DailyEntry): string {
		// Retire les métadonnées de Tasks (dates, priorités) qui encombrent la grille
		const cleaned = entry.text
			.replace(/[✅❌➕🛫⏳📅]️?\s*\d{4}-\d{2}-\d{2}/gu, '')
			.replace(/[🔺⏫🔼🔽⏬]️?/gu, '')
			.replace(/🔁️?\s*[^#\n]*/gu, '');
		return this.displayTitle(cleaned, true);
	}

	private entryRangeLabel(entry: DailyEntry): string {
		return entry.end !== null && entry.end !== entry.start
			? `${formatStart(entry.start)} – ${formatClock(entry.end)}`
			: formatStart(entry.start);
	}

	private async openEntryNote(entry: DailyEntry, newTab = false): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(normalizePath(entry.filePath));
		if (!(file instanceof TFile)) return;
		const leaf = newTab ? this.app.workspace.getLeaf('tab') : this.app.workspace.getLeaf(false);
		await leaf.openFile(file, { eState: { line: entry.line } });
	}

	/** Note quotidienne d'un jour, créée (avec son modèle) si besoin. */
	private async getOrCreateDailyFile(day: string): Promise<TFile> {
		const existing = this.entries.fileFor(day);
		if (existing) return existing;
		const settings = this.plugin.settings;
		const vaultContext = new VaultContextService(this.app, settings);
		// Le format peut contenir des sous-dossiers (ex. YYYY/MM/DD-MM-YYYY) : on les crée d'abord
		const config = vaultContext.getDailyNotesConfig();
		const moment = (window as unknown as { moment?: (d: string, f: string) => { format: (f: string) => string } }).moment;
		if (moment && config.format.includes('/')) {
			const target = normalizePath(`${config.folder}/${moment(day, 'YYYY-MM-DD').format(config.format)}.md`);
			const parent = target.split('/').slice(0, -1).join('/');
			if (parent && !this.app.vault.getAbstractFileByPath(parent)) {
				try { await this.app.vault.createFolder(parent); } catch { /* déjà créé */ }
			}
		}
		const daily = await vaultContext.getOrCreateDailyNote(day, settings.dailyNoteTemplatePath);
		if (!daily.file) throw new Error(t('cal.dailyNotFound'));
		this.entries.register(daily.file);
		return daily.file;
	}

	/**
	 * Saisie de la fiche, comptée dans la journée de la note. Le champ ne dit pas « après minuit » :
	 * une heure d'avant la fin de journée des réglages l'est toujours ; plus tard dans la nuit, c'est
	 * le cas si l'entrée modifiée (`was`) était déjà de l'après-midi ou du soir.
	 */
	private formDraft(draft: DailyEntryDraft, was = 0): DailyEntryDraft {
		const late = draft.start < this.gridSpill() || (draft.start < DAY_START && was >= 720);
		return late ? { ...draft, start: draft.start + 1440, end: draft.end === null ? null : draft.end + 1440 } : draft;
	}

	private async createEntry(draft: DailyEntryDraft): Promise<void> {
		try {
			const parser = this.entries.getParser();
			const file = await this.getOrCreateDailyFile(draft.date);
			const formatted = parser.formatNewLine(draft.start, draft.end, draft.text);
			// Tâche horodatée : date de création (➕) comme toute tâche créée par le plugin
			const line = draft.task ? TaskMutator.setCreatedDate(asTaskLine(formatted), this.today, this.plugin.settings) : formatted;
			const taskHeading = this.plugin.settings.taskInsertHeading || '';
			let placed = true;
			await this.app.vault.process(file, content => {
				if (draft.start >= 1440) {
					const next = parser.insertInDay(content, line, draft.start, draft.task ? taskHeading : '');
					placed = next !== null;
					return next ?? content;
				}
				if (!draft.task) return parser.insert(content, line, draft.start);
				// Tâche horodatée : si la note entière est lue, la section des nouvelles tâches
				// convient toujours ; sinon on la préfère parmi les sections d'entrées, pour que la
				// tâche reste affichée à son heure.
				if (parser.readsWholeNote()) {
					return ActionExecutor.insertTaskIntoNoteContent(content, line, taskHeading, { replaceSimilar: false });
				}
				return parser.insert(content, line, draft.start, taskHeading);
			});
			// Après la fin de journée, sans ligne du soir au-dessus : l'heure ne se lirait que le lendemain
			if (!placed) return await this.createEntry({ ...draft, ...splitEntryRange(draft) });
			new Notice(t('cal.entryAdded', { icon: draft.task ? '✅' : '🕒', name: file.basename, time: formatClock(draft.start), text: draft.text }), 2500);
		} catch (err) {
			new Notice(t('cal.entryAddFailed', { message: err instanceof Error ? err.message : String(err) }));
		}
	}

	/** Remplace (ou supprime si `next` est null) la ligne d'une entrée. */
	private async rewriteEntryLine(entry: DailyEntry, next: string | null): Promise<boolean> {
		const file = this.app.vault.getAbstractFileByPath(normalizePath(entry.filePath));
		if (!(file instanceof TFile)) return false;
		let ok = false;
		await this.app.vault.process(file, content => {
			const eol = content.includes('\r\n') ? '\r\n' : '\n';
			const lines = content.split(/\r?\n/);
			const idx = locateEntryLine(lines, entry);
			if (idx === -1) return content;
			ok = true;
			if (next === null) lines.splice(idx, 1);
			else lines[idx] = next;
			return lines.join(eol);
		});
		if (!ok) new Notice(t('cal.entryGone'));
		return ok;
	}

	/** Passe une ligne après minuit dans la même note ; null si elle y serait lue comme la nuit d'avant. */
	private async moveLineLate(entry: DailyEntry, line: string, start: number): Promise<boolean | null> {
		const file = this.app.vault.getAbstractFileByPath(normalizePath(entry.filePath));
		if (!(file instanceof TFile)) return false;
		const parser = this.entries.getParser();
		let result: boolean | null = false;
		await this.app.vault.process(file, content => {
			const eol = content.includes('\r\n') ? '\r\n' : '\n';
			const lines = content.split(/\r?\n/);
			const idx = locateEntryLine(lines, entry);
			if (idx === -1) return content;
			lines.splice(idx, 1);
			const next = parser.insertInDay(lines.join(eol), line, start);
			result = next === null ? null : true;
			return next ?? content;
		});
		if (result === false) new Notice(t('cal.entryGone'));
		return result;
	}

	/** Change le jour, les heures et/ou le texte d'une entrée (déplacée dans une autre note si besoin). */
	private async updateEntry(entry: DailyEntry, draft: DailyEntryDraft): Promise<boolean> {
		const parser = this.entries.getParser();
		const line = parser.rewriteLine(entry, draft.start, draft.end, draft.text);
		if (draft.date === entry.date) {
			if (line === entry.raw) return true;
			if (!parser.needsEvening(draft.start, entry.start)) {
				const [lost] = await this.rewriteEntryLines([{ original: entry, raw: line, start: draft.start }]);
				if (lost) new Notice(t('cal.entryGone'));
				return !lost;
			}
			const moved = await this.moveLineLate(entry, line, draft.start);
			if (moved !== null) return moved;
			// Après la fin de journée, sans ligne du soir au-dessus : elle va au début de la note du lendemain
			return this.updateEntry(entry, { ...draft, ...splitEntryRange(draft) });
		}
		try {
			const target = await this.getOrCreateDailyFile(draft.date);
			// La ligne garde sa puce et sa case à cocher, sans l'indentation d'origine
			const moved = line.replace(/^\s+/, '');
			if (!(await this.rewriteEntryLine(entry, null))) return false;
			let placed = true;
			await this.app.vault.process(target, content => {
				const next = draft.start >= 1440 ? parser.insertInDay(content, moved, draft.start) : parser.insert(content, moved, draft.start);
				placed = next !== null;
				return next ?? content;
			});
			if (!placed) {
				const nextDay = await this.getOrCreateDailyFile(CalendarDate.addDays(draft.date, 1));
				await this.app.vault.process(nextDay, content => parser.insert(content, moved, draft.start - 1440));
			}
			new Notice(`🕒 ${this.entryTitle(entry)} → ${CalendarDate.relativeLabel(draft.date, this.today)}`, 2500);
			return true;
		} catch (err) {
			new Notice(t('cal.moveFailed', { message: err instanceof Error ? err.message : String(err) }));
			return false;
		}
	}

	/** Les tâches peuvent recevoir une heure : entrées actives et cases à cocher lues comme entrées. */
	private timedTasksAvailable(): boolean {
		const s = this.plugin.settings;
		return s.dailyEntriesEnabled !== false && s.dailyEntriesIncludeTasks !== false;
	}

	/**
	 * Tâche de journée → tâche horodatée. Une heure ne se lit que dans la note quotidienne : la
	 * ligne y est déplacée (section des nouvelles tâches si elle fait partie des sections lues),
	 * avec les heures écrites selon le modèle des entrées. Une tâche rangée ailleurs (note de
	 * projet) n'est déplacée qu'après confirmation.
	 */
	private async scheduleTaskAt(task: ObsidianTask, gridDay: string, gridStart: number): Promise<void> {
		const { day, start } = daySlot(gridDay, gridStart, null);
		if (!this.timedTasksAvailable()) {
			new Notice(t('cal.timedTasksOff'), 5000);
			await this.moveTask(task, day);
			return;
		}
		if (task.subtasks.length > 0) {
			new Notice(t('cal.subtasksNoTime'), 4000);
			await this.moveTask(task, day);
			return;
		}
		const source = this.app.vault.getAbstractFileByPath(normalizePath(task.filePath));
		if (!(source instanceof TFile)) return;
		const end = Math.min(start >= 1440 ? 2880 : 1440, start + this.entryDuration());
		const title = this.displayTitle(task.title);
		const run = () => void this.writeTimedTask(task, source, day, start, end);
		if (this.entries.computeDate(source.path, source.basename) !== null) {
			run();
			return;
		}
		new ConfirmModal(
			this.app,
			t('cal.placeAtConfirm', { title, time: formatClock(start) }),
			t('cal.placeAtDesc', { name: source.basename }),
			run,
			t('cal.move')
		).open();
	}

	private async writeTimedTask(task: ObsidianTask, source: TFile, day: string, start: number, end: number): Promise<void> {
		const settings = this.plugin.settings;
		const parser = this.entries.getParser();
		const heading = settings.taskInsertHeading || '';
		// Le jour vient de la note quotidienne ; une date déjà écrite sur la ligne suit le déplacement
		let raw = task.rawText;
		if (task.dueDate) raw = TaskMutator.setDueDate(raw, day, settings);
		if (task.scheduledDate) raw = TaskMutator.setScheduledDate(raw, day, settings);
		const line = parser.toTimedLine(raw, start, end);
		let placed = true;
		const insert = (content: string): string => (start >= 1440 ? insertNight(content) : parser.readsWholeNote()
			? ActionExecutor.insertTaskIntoNoteContent(content, line, heading, { replaceSimilar: false })
			: parser.insert(content, line, start, heading));
		const insertNight = (content: string): string => {
			const next = parser.insertInDay(content, line, start, heading);
			placed = next !== null;
			return next ?? content;
		};
		try {
			const target = await this.getOrCreateDailyFile(day);
			let found = true;
			if (target.path === source.path) {
				// Même note : retrait et insertion d'un seul tenant
				await this.app.vault.process(target, content => {
					const eol = content.includes('\r\n') ? '\r\n' : '\n';
					const lines = content.split(/\r?\n/);
					const idx = locateTaskLine(lines, task);
					if (idx === -1) { found = false; return content; }
					lines.splice(idx, 1);
					const next = insert(lines.join(eol));
					return placed ? next : content;
				});
			} else {
				// D'abord l'écriture, puis le retrait : en cas d'échec, mieux vaut un doublon qu'une perte
				await this.app.vault.process(target, insert);
				if (placed) found = await this.writer.deleteTask(task);
				if (!found) new Notice(t('cal.sourceTaskGone', { name: source.basename }), 6000);
			}
			// Après la fin de journée, sans ligne du soir au-dessus : l'heure ne se lirait que le lendemain
			if (!placed) return await this.writeTimedTask(task, source, CalendarDate.addDays(day, 1), start - 1440, end - 1440);
			if (!found && target.path === source.path) {
				new Notice(t('cal.taskGone', { title: task.title }));
				return;
			}
			new Notice(`🕒 ${this.displayTitle(task.title)} → ${CalendarDate.relativeLabel(day, this.today)} ${formatClock(start)}`, 2500);
		} catch (err) {
			new Notice(t('cal.placeFailed', { message: err instanceof Error ? err.message : String(err) }));
		}
	}

	/**
	 * Tâche horodatée → tâche de journée : les heures sont retirées, la ligne reste dans sa note
	 * et reçoit la date du jour visé (échéance ou date prévue, selon l'affichage).
	 */
	private async unscheduleEntry(entry: DailyEntry, day: string): Promise<void> {
		const settings = this.plugin.settings;
		let line = untimedEntryLine(entry);
		const task = this.taskForEntry(entry);
		// Une date déjà présente est mise à jour ; sinon on écrit celle qui sert au placement
		if (task?.scheduledDate || (!task?.dueDate && this.state.dateField === 'scheduled')) {
			line = TaskMutator.setScheduledDate(line, day, settings);
		}
		if (task?.dueDate || (!task?.scheduledDate && this.state.dateField === 'due')) {
			line = TaskMutator.setDueDate(line, day, settings);
		}
		if (await this.rewriteEntryLine(entry, line)) {
			new Notice(t('cal.movedNoTime', { title: this.entryTitle(entry), day: CalendarDate.relativeLabel(day, this.today) }), 2500);
		}
	}

	/** Déplacement optimiste (glisser-déposer) : l'affichage suit immédiatement. */
	private async moveEntry(entry: DailyEntry, gridDay: string, gridStart: number, gridEnd: number | null): Promise<void> {
		const { day, start, end } = entryDrop(entry, gridDay, gridStart, gridEnd);
		if (day === entry.date && start === entry.start && end === entry.end) return;
		const original = { ...entry };
		// La ligne en mémoire suit aussi : un second glisser peut partir avant la relecture de la note
		const raw = this.entries.getParser().rewriteLine(original, start, end, entry.text);
		const { shown, undo } = this.entries.relocate(entry, { date: day, start, end, raw });
		this.flash = { key: entryKey(shown), until: Date.now() + 900 };
		this.renderPreservingScroll();
		const write = this.entryMoves.then(() => this.updateEntry(original, { date: day, start, end, text: original.text }));
		this.entryMoves = write.catch(() => undefined);
		if (await write) return;
		undo();
		this.renderUnlessBusy();
	}

	/**
	 * Entrées déplacées ensemble (une poussée) : l'écran les montre toutes d'un coup à leur
	 * nouvelle place, et chaque note est écrite une seule fois. Écrites une par une, elles
	 * reviendraient en arrière à chaque relecture de la note.
	 */
	private async moveEntries(moves: EntryMove[]): Promise<void> {
		const batch: Array<{ original: DailyEntry; raw: string; start: number; undo: () => void }> = [];
		const apart: EntryMove[] = [];
		for (const move of moves) {
			const { entry } = move;
			const { day, start, end } = entryDrop(entry, move.day, move.start, move.end);
			// Autre note, ou ligne à déplacer dans la note : trajet à part
			if (day !== entry.date || this.entries.getParser().needsEvening(start, entry.start)) {
				apart.push(move);
				continue;
			}
			if (start === entry.start && end === entry.end) continue;
			const original = { ...entry };
			const raw = this.entries.getParser().rewriteLine(original, start, end, entry.text);
			const { shown, undo } = this.entries.relocate(entry, { date: day, start, end, raw });
			if (!batch.length) this.flash = { key: entryKey(shown), until: Date.now() + 900 };
			batch.push({ original, raw, start, undo });
		}
		if (batch.length) {
			this.renderPreservingScroll();
			const write = this.entryMoves.then(() => this.rewriteEntryLines(batch));
			this.entryMoves = write.catch(() => undefined);
			let failed = batch;
			try {
				failed = await write;
				if (failed.length) new Notice(t('cal.entryGone'));
			} catch (err) {
				new Notice(t('cal.moveFailed', { message: err instanceof Error ? err.message : String(err) }));
			}
			if (failed.length) {
				failed.forEach(f => f.undo());
				this.renderUnlessBusy();
			}
		}
		for (const move of apart) await this.moveEntry(move.entry, move.day, move.start, move.end);
	}

	/**
	 * Réécrit plusieurs lignes et les remet dans l'ordre des heures, une seule écriture par note.
	 * Renvoie celles qui n'ont pas été retrouvées.
	 */
	private async rewriteEntryLines<T extends { original: DailyEntry; raw: string; start: number }>(changes: T[]): Promise<T[]> {
		const failed: T[] = [];
		for (const path of new Set(changes.map(ch => ch.original.filePath))) {
			const mine = changes.filter(ch => ch.original.filePath === path);
			const file = this.app.vault.getAbstractFileByPath(normalizePath(path));
			if (!(file instanceof TFile)) {
				failed.push(...mine);
				continue;
			}
			let lost: T[] = [];
			await this.app.vault.process(file, content => {
				const lines = content.split(/\r?\n/);
				// Toutes retrouvées avant d'écrire : une ligne réécrite peut ressembler à une autre
				const found = mine.map(ch => ({ ch, idx: locateEntryLine(lines, ch.original) }));
				lost = found.filter(f => f.idx === -1).map(f => f.ch);
				const changes = found.filter(f => f.idx !== -1).map(f => ({ line: f.idx, raw: f.ch.raw, start: f.ch.start }));
				const next = this.entries.getParser().rewriteInOrder(content, changes);
				if (next.to.some((now, was) => now !== was)) this.lineMoves.push({ path: file.path, to: next.to });
				return next.content;
			});
			failed.push(...lost);
		}
		return failed;
	}

	/** Bloc transparent déplacé ou étiré : le planning garde l'heure choisie. */
	private async movePlanBlock(item: TimedItem, el: HTMLElement, gridDay: string, gridStart: number, gridEnd: number): Promise<void> {
		const block = item.plan as PlacedBlock;
		const date = item.planDate as string;
		const shift = CalendarDate.diffDays(date, gridDay) * 1440;
		if (gridStart + shift === block.start && gridEnd + shift === block.end) return;
		if (gridDay === item.day) this.placeGridItemEl(el, gridStart, gridEnd);
		try {
			if (!(await DayPlannerService.moveBlock(this.plugin, block.id, gridStart + shift, gridEnd + shift, date))) new Notice(t('planner.todayOnly'));
		} catch (err) {
			new Notice(t('cal.moveFailed', { message: err instanceof Error ? err.message : String(err) }));
		}
		this.renderUnlessBusy();
	}

	private openEntryModal(entry?: DailyEntry, draft?: Partial<DailyEntryDraft>): void {
		this.hidePeek();
		if (entry) {
			new DailyEntryModal(this.app, {
				title: t('cal.editEntry'),
				fileLabel: t('cal.entryFileDay', { day: CalendarDate.format(entry.date, { weekday: 'long', day: 'numeric', month: 'long' }) }),
				fileTitle: t('cal.entryFileLine', { path: entry.filePath.replace(/\.md$/, ''), line: entry.line + 1 }),
				sourcePath: entry.filePath,
				draft: { date: entry.date, start: entry.start, end: entry.end, text: entry.text },
				onSubmit: (d) => this.updateEntry(entry, this.formDraft(d, entry.start)),
				onDelete: () => this.confirmDeleteEntry(entry),
				onOpenNote: () => void this.openEntryNote(entry)
			}).open();
			return;
		}
		const day = draft?.date ?? this.gridNow().day;
		const start = draft?.start ?? this.defaultNewStart(day);
		new DailyEntryModal(this.app, {
			title: draft?.task ? t('cal.newTimedTask') : t('cal.newEntry'),
			draft: {
				date: day,
				start,
				end: draft?.end !== undefined ? draft.end : null,
				text: draft?.text ?? '',
				task: draft?.task
			},
			onSubmit: (d) => this.createEntry(this.formDraft(d, start >= 1440 ? start : undefined))
		}).open();
	}

	/** Heure proposée pour une nouvelle entrée : l'heure suivante aujourd'hui, sinon l'heure d'ouverture de la grille. */
	private defaultNewStart(day: string): number {
		const now = this.gridNow();
		if (day === now.day) {
			const next = (Math.floor(now.minutes / 60) + 1) * 60;
			return now.minutes < 1440 ? Math.min(23 * 60, next) : Math.min(this.gridHorizon() - this.gridSnap(), next);
		}
		return Math.max(0, Math.min(23, Number(this.plugin.settings.calendarScrollToHour) || 9)) * 60;
	}

	private confirmDeleteEntry(entry: DailyEntry): void {
		new ConfirmModal(this.app, t('cal.deleteEntryConfirm', { title: this.entryTitle(entry) }), t('cal.deleteEntryDesc'), asyncHandler(async () => {
			if (await this.rewriteEntryLine(entry, null)) new Notice(t('cal.entryDeleted', { title: this.entryTitle(entry) }));
		})).open();
	}

	/** Insère une copie de la ligne de l'entrée juste en dessous (sans l'identifiant de bloc, qui doit rester unique). */
	private async duplicateEntry(entry: DailyEntry): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(normalizePath(entry.filePath));
		if (!(file instanceof TFile)) {
			new Notice(t('cal.dailyNotFoundCap'));
			return;
		}
		let ok = false;
		try {
			await this.app.vault.process(file, content => {
				const eol = content.includes('\r\n') ? '\r\n' : '\n';
				const lines = content.split(/\r?\n/);
				const idx = locateEntryLine(lines, entry);
				if (idx === -1) return content;
				ok = true;
				lines.splice(idx + 1, 0, lines[idx].replace(/\s+\^[A-Za-z0-9-]+\s*$/, ''));
				return lines.join(eol);
			});
		} catch (err) {
			new Notice(t('cal.duplicateFailed', { message: err instanceof Error ? err.message : String(err) }));
			return;
		}
		if (ok) new Notice(t('cal.entryDuplicated', { title: this.entryTitle(entry) }), 2500);
		else new Notice(t('cal.entryGone'));
	}

	/**
	 * Menu d'une entrée. Une tâche horodatée y reçoit aussi les actions des tâches (statut,
	 * priorité, énergie…) et de quoi retirer son heure.
	 */
	private openEntryMenu(e: MouseEvent, entry: DailyEntry, anchor: HTMLElement = this.rootEl): void {
		const menu = new Menu();
		menu.addItem(i => i.setTitle(t('cal.editEntryMenu')).setIcon('pencil').onClick(() => this.openEntryModal(entry)));
		menu.addItem(i => i.setTitle(t('prompts.duplicate')).setIcon('copy').onClick(() => void this.duplicateEntry(entry)));
		menu.addItem(i => i.setTitle(t('cal.openDaily')).setIcon('file-text').onClick(() => this.openEntryNote(entry)));
		menu.addItem(i => i.setTitle(t('cal.openNewTab')).setIcon('file-plus').onClick(() => this.openEntryNote(entry, true)));
		const task = this.taskForEntry(entry);
		if (task) {
			menu.addSeparator();
			this.addTaskStatusItems(menu, e, task, anchor);
			menu.addSeparator();
			this.addTaskMetaItems(menu, task, anchor);
			menu.addItem(i => i.setTitle(t('cal.removeTime')).setIcon('calendar').onClick(() =>
				void this.unscheduleEntry(entry, entry.date)));
		}
		menu.addSeparator();
		const choices: Array<[string, string, string]> = [
			[t('date.today'), 'sun', this.today],
			[t('date.tomorrow'), 'sunrise', CalendarDate.addDays(this.today, 1)],
			[t('date.weekLater'), 'calendar-plus', CalendarDate.addDays(entry.date, 7)]
		];
		choices.forEach(([label, icon, target]) => {
			if (target === entry.date) return;
			menu.addItem(i => i.setTitle(label).setIcon(icon).onClick(() => this.moveEntry(entry, target, entry.start, entry.end)));
		});
		menu.addSeparator();
		menu.addItem(i => {
			i.setTitle(t('cal.deleteEntry')).setIcon('trash-2').onClick(() => this.confirmDeleteEntry(entry));
			(i as unknown as { setWarning?: (w: boolean) => void }).setWarning?.(true);
		});
		menu.showAtMouseEvent(e);
	}

	private fillEntryPeek(entry: DailyEntry): (el: HTMLElement) => void {
		return (el) => {
			el.setCssProps({ '--chip-accent': 'var(--sbm-entry-color)' });
			this.applyRuleColor(el, this.entrySubject(entry));
			el.createDiv({ cls: 'sbm-tcal-peek-title', text: this.entryTitle(entry) });
			const meta = el.createDiv({ cls: 'sbm-tcal-peek-meta' });
			meta.createSpan({ text: `🕒 ${this.entryRangeLabel(entry)}` });
			if (entry.statusChar !== undefined) meta.createSpan({ text: `[${entry.statusChar}] ${TaskStatusRegistry.nameOf(entry.statusChar)}` });
			const tags = entry.text.match(/(^|\s)#[^\s#]+/g);
			if (tags?.length) {
				const tagsEl = el.createDiv({ cls: 'sbm-tcal-peek-tags' });
				tags.forEach(t => tagsEl.createSpan({ cls: 'sbm-tcal-meta tag', text: t.trim() }));
			}
			el.createDiv({ cls: 'sbm-tcal-peek-file', text: t('cal.dailyFileLine', { path: entry.filePath.replace(/\.md$/, ''), line: entry.line + 1 }) });
		};
	}

	private requestRender(): void {
		if (!this.loaded) return;
		if (!this.isBusy()) this.scheduleRender();
		else this.pendingRender = true;
	}

	/** Pas de rendu pendant un glisser ou une sélection de créneau (il les interromprait). */
	private isBusy(): boolean {
		return Boolean(this.drag || this.gridDrag || this.gridSelection);
	}

	private renderUnlessBusy(): void {
		if (this.isBusy()) this.pendingRender = true;
		else this.renderPreservingScroll();
	}

	private getVisibleTasks(): ObsidianTask[] {
		if (!this.state.showTasks) return [];
		const q = this.query.trim().toLowerCase();
		const matrix = this.plugin.settings.matrixEnabled !== false;
		const groups = activeTaskGroups(this.getFilter(), matrix);
		const filter = this.getFilter();
		const delegationOn = DelegationFeature.isEnabled();
		const hideOthers = DelegationFeature.hidesOthers();
		return this.index.getAll().filter(t => {
			if (t.status === 'cancelled' && !this.state.showDone) return false;
			if (groups && !groups.has(taskGroupKey(t.priority, this.quadrantOf(t), matrix))) return false;
			if (!this.state.showDone && !isTaskOpen(t)) return false;
			if (!matchesDescriptionFilter(filter, { texts: [t.title, t.cleanText], tags: t.domainTags })) return false;
			if (delegationOn && !matchesDelegationFilter(filter, t, hideOthers)) return false;
			if (!q) return true;
			return t.title.toLowerCase().includes(q)
				|| t.filePath.toLowerCase().includes(q)
				|| t.domainTags.some(tag => tag.toLowerCase().includes(q));
		});
	}

	/**
	 * Barres d'Obsidian qui flottent au-dessus du bas de la vue : barre d'état (ordinateur,
	 * souvent sur la barre latérale droite), barre de navigation et barre d'outils (mobile).
	 * La hauteur qu'elles recouvrent réellement est réservée en bas du calendrier ; rien sinon.
	 */
	private updateBottomInset(): void {
		if (!this.rootEl) return;
		const view = this.contentEl.getBoundingClientRect();
		let inset = 0;
		this.contentEl.ownerDocument.querySelectorAll<HTMLElement>('.status-bar, .mobile-navbar, .mobile-toolbar').forEach(bar => {
			if (bar.offsetParent === null && getComputedStyle(bar).position !== 'fixed') return;
			const r = bar.getBoundingClientRect();
			if (r.height === 0 || r.width === 0) return;
			const overlapsX = r.left < view.right && r.right > view.left;
			if (overlapsX && r.top < view.bottom && r.bottom > view.top && r.top > view.top) {
				inset = Math.max(inset, Math.ceil(view.bottom - r.top) + 6);
			}
		});
		const value = inset > 0 ? `${inset}px` : '';
		if (this.rootEl.style.getPropertyValue('--sbm-tcal-bottom-inset') !== value) {
			if (value) this.rootEl.style.setProperty('--sbm-tcal-bottom-inset', value);
			else this.rootEl.style.removeProperty('--sbm-tcal-bottom-inset');
		}
	}

	private computeLayout(width: number): LayoutSize {
		if (width > 0 && width < COMPACT_MAX) return 'compact';
		if (width >= WIDE_MIN) return 'wide';
		return 'medium';
	}

	private isInSidebar(): boolean {
		const root = this.leaf.getRoot();
		return root === this.app.workspace.rightSplit || root === this.app.workspace.leftSplit;
	}

	private saveState(): void {
		this.app.workspace.requestSaveLayout();
	}

	/* ======================================================================
	   Rendu général
	   ====================================================================== */

	private renderPreservingScroll(): void {
		const scrollers = Array.from(this.rootEl.querySelectorAll<HTMLElement>('[data-scroll-id]'));
		const positions = new Map(scrollers.map(el => [el.dataset.scrollId as string, el.scrollTop]));
		this.render();
		this.rootEl.querySelectorAll<HTMLElement>('[data-scroll-id]').forEach(el => {
			// L'agenda s'est déjà replacé sur son jour : une position en pixels le décalerait
			if (this.agendaAnchorRestored && (el === this.agendaScroller || el === this.agendaEl)) return;
			const top = positions.get(el.dataset.scrollId as string);
			if (top !== undefined) el.scrollTop = top;
		});
	}

	private render(): void {
		if (!this.rootEl) return;
		this.pendingRender = false;
		// Le focus est cherché dans le document du calendrier (barre latérale mobile, fenêtre détachée)
		const focused = this.viewDoc().activeElement;
		const hadFocus = this.rootEl.contains(focused);
		const searchFocused = focused?.tagName === 'INPUT' && focused.classList.contains('sbm-tcal-search');
		const caret = searchFocused ? (focused as HTMLInputElement).selectionStart : null;

		this.hidePeek();
		this.clearGridSelection();
		// Mémorise le jour en haut de l'agenda avant de tout redessiner (modification, synchronisation…)
		this.agendaAnchor = this.captureAgendaAnchor();
		this.agendaAnchorRestored = false;
		this.rootEl.empty();
		this.moments = [];
		this.rootEl.className = `sbm-tcal is-${this.layout} mode-${this.effectiveMode()} titles-${this.state.titleLines || 'full'}`;
		// Le CSS des poignées suit le même drapeau que le code : pas de divergence possible
		this.rootEl.toggleClass('is-touch-ui', this.touchUi);

		// Les cases à cocher horodatées des notes quotidiennes s'affichent comme entrées (pas en double)
		const entryTaskKeys = this.entriesEnabled() ? this.entries.taskKeys() : new Set<string>();
		const tasks = this.getVisibleTasks().filter(t => !entryTaskKeys.has(taskKey(t)));
		const buckets = bucketTasksByDate(tasks, this.state.dateField);
		this.taskBuckets = buckets;
		this.eventBuckets = bucketEventsByDate(this.getVisibleEvents());
		this.agendaEl = null;
		this.agendaScroller = null;

		this.renderToolbar(buckets);
		this.filterPopover.refresh(this.rootEl.querySelector<HTMLElement>('.sbm-tcal-filter-btn'));
		this.bodyEl = this.rootEl.createDiv({ cls: 'sbm-tcal-body' });

		if (this.layout === 'compact') {
			this.renderCompact(tasks, buckets);
		} else {
			const main = this.bodyEl.createDiv({ cls: 'sbm-tcal-main' });
			const mode = this.effectiveMode();
			if (mode === 'month') this.renderMonth(main, buckets);
			else if (mode === 'week') this.renderTimeGrid(main, CalendarDate.weekDays(this.state.anchor), buckets);
			else if (mode === 'day') this.renderTimeGrid(main, [this.state.anchor], buckets);
			else this.renderAgenda(main, buckets, AGENDA_DAYS_WIDE, 'row');
			const side = this.bodyEl.createDiv({ cls: this.layout === 'wide' ? 'sbm-tcal-side' : 'sbm-tcal-bottom' });
			side.dataset.scrollId = 'side';
			this.renderTrays(side, tasks);
		}

		this.ensureEvents();
		this.ensureEntries();

		if (searchFocused) {
			const input = this.rootEl.querySelector<HTMLInputElement>('.sbm-tcal-search');
			if (input) {
				input.focus();
				if (caret !== null) input.setSelectionRange(caret, caret);
			}
		} else if (hadFocus) {
			this.rootEl.focus({ preventScroll: true });
		}
	}

	private effectiveMode(): CalendarMode {
		return this.layout === 'compact' ? this.state.compactMode : this.state.mode;
	}

	private isGridMode(): boolean {
		const mode = this.effectiveMode();
		return mode === 'day' || mode === 'week';
	}

	/* ======================================================================
	   Barre d'outils
	   ====================================================================== */

	/**
	 * Haut du calendrier : le jour (ou la période) et sa jauge, la navigation, puis les outils.
	 * En barre latérale, le ruban des jours s'intercale ; en grand, le tout tient sur une ligne.
	 */
	private renderToolbar(buckets: Map<string, ObsidianTask[]>): void {
		const top = this.rootEl.createDiv({ cls: 'sbm-tcal-top' });
		this.renderHeader(top);
		this.stripEl = null;
		if (this.layout === 'compact') {
			// Le mois déplié remplace le ruban : les deux servent à choisir un jour
			if (this.state.miniMonthOpen) this.renderMiniMonth(top, buckets);
			else this.renderStrip(top, buckets);
		}

		const bar = top.createDiv({ cls: 'sbm-tcal-toolbar' });
		this.renderFilterPill(bar);
		const tools = bar.createDiv({ cls: 'sbm-tcal-tools' });
		this.renderModeSwitch(tools);
		this.renderSearch(tools);

		const sync = this.iconButton(tools, 'refresh-cw', t('cal.refresh'), () =>
			void (this.googleReady() && this.state.showEvents ? this.refreshEvents(true) : this.refresh()));
		if (this.googleReady() && this.state.showEvents) {
			sync.addClass('sbm-tcal-sync');
			this.updateSyncIndicator();
		}
		const more = this.iconButton(tools, 'more-horizontal', t('cal.options'), () => this.openOptionsMenu(more));
	}

	private renderHeader(container: HTMLElement): void {
		const compact = this.layout === 'compact';
		const oneDay = compact || this.effectiveMode() === 'day';
		const header = container.createDiv({ cls: 'sbm-tcal-header' });

		const box = header.createDiv({ cls: 'sbm-tcal-title-box' });
		const title = box.createDiv({ cls: 'sbm-tcal-title' });
		this.titleTextEl = title.createSpan({ cls: 'sbm-tcal-title-text', text: this.periodTitle() });
		if (compact) {
			title.addClass('is-clickable');
			title.title = t('cal.toggleMonth');
			title.tabIndex = 0;
			title.setAttribute('role', 'button');
			title.setAttribute('aria-expanded', String(this.state.miniMonthOpen));
			setIcon(title.createSpan({ cls: 'sbm-tcal-title-caret' }), this.state.miniMonthOpen ? 'chevron-up' : 'chevron-down');
			const toggle = () => {
				this.state.miniMonthOpen = !this.state.miniMonthOpen;
				this.miniMonth = null;
				this.stripPendingTarget = CalendarDate.startOfWeek(this.state.anchor);
				this.saveState();
				this.render();
			};
			title.addEventListener('click', toggle);
			title.addEventListener('keydown', (e) => {
				if (e.key !== 'Enter' && e.key !== ' ') return;
				e.preventDefault();
				e.stopPropagation();
				toggle();
			});
		}
		if (oneDay) this.renderDaySummary(box, this.state.anchor);

		const nav = header.createDiv({ cls: 'sbm-tcal-nav' });
		const prev = this.iconButton(nav, 'chevron-left', oneDay ? t('cal.prevDay') : t('cal.prev'), () => this.shift(-1));
		prev.dataset.dropNav = '-1';
		const todayBtn = nav.createEl('button', { cls: 'sbm-tcal-today-btn', text: t('date.today') });
		todayBtn.title = t('cal.backToToday');
		// Mis en avant quand aujourd'hui n'est plus à l'écran : il sert alors à revenir
		todayBtn.toggleClass('is-away', !this.showsToday());
		todayBtn.addEventListener('click', () => this.goTo(this.today));
		const next = this.iconButton(nav, 'chevron-right', oneDay ? t('cal.nextDay') : t('cal.next'), () => this.shift(1));
		next.dataset.dropNav = '1';
		if (compact) this.viewWin().requestAnimationFrame(() => this.whenLaidOut(header, () => {
			if (header.isConnected && !this.rootEl.hasClass('is-strip-away')) this.fitDayTitle();
		}));
	}

	/** Sous le titre d'un jour : sa jauge d'énergie, ou sa distance à aujourd'hui quand il est passé ou vide. */
	private renderDaySummary(container: HTMLElement, day: string): void {
		const line = container.createDiv({ cls: 'sbm-tcal-day-summary' });
		// Sans jauge, il ne reste qu'un court texte : il suit le titre au lieu de prendre une ligne
		container.toggleClass('is-one-line', this.plugin.settings.calendarEnergyMeter === false);
		if (day >= this.today) this.renderLoadMeter(line, day, this.taskBuckets.get(day) || [], 'labeled');
		if (!line.childElementCount && day !== this.today) line.setText(distanceLabel(day, this.today));
	}

	private showsToday(): boolean {
		const a = this.state.anchor;
		if (this.layout === 'compact') return a === this.today;
		switch (this.effectiveMode()) {
			case 'day': return a === this.today;
			case 'month': return a.slice(0, 7) === this.today.slice(0, 7);
			default: return CalendarDate.startOfWeek(a) === CalendarDate.startOfWeek(this.today);
		}
	}

	/** Choix de la vue : grille ou liste en barre latérale, jour / semaine / mois / agenda en grand. */
	private renderModeSwitch(container: HTMLElement): void {
		const seg = container.createDiv({ cls: 'sbm-tcal-segmented' });
		const add = (active: boolean, title: string, onClick: () => void): HTMLElement => {
			const b = seg.createEl('button', { cls: active ? 'is-active' : '' });
			b.title = title;
			b.setAttribute('aria-pressed', String(active));
			b.addEventListener('click', () => { if (!active) onClick(); });
			return b;
		};
		if (this.layout === 'compact') {
			const isDay = this.state.compactMode === 'day';
			const show = (mode: 'day' | 'agenda') => {
				this.state.compactMode = mode;
				this.agendaFocus = this.state.anchor;
				this.saveState();
				this.render();
			};
			const grid = add(isDay, t('cal.showGrid'), () => show('day'));
			setIcon(grid, 'clock');
			grid.setAttribute('aria-label', t('cal.showGrid'));
			const list = add(!isDay, t('cal.showAgenda'), () => show('agenda'));
			setIcon(list, 'list');
			list.setAttribute('aria-label', t('cal.showAgenda'));
			return;
		}
		const keys = t('cal.modeKeys').split(',');
		const modes: Array<[CalendarMode, string]> = [
			['day', t('cal.mode.day')], ['week', t('cal.mode.week')], ['month', t('cal.mode.month')], ['agenda', t('cal.mode.agenda')]
		];
		modes.forEach(([mode, label], i) => add(this.state.mode === mode, `${label} (${keys[i]})`, () => this.setMode(mode)).setText(label));
	}

	/** Recherche : une loupe, qui se déplie en champ de saisie. */
	private renderSearch(container: HTMLElement): void {
		const wrap = container.createDiv({ cls: 'sbm-tcal-search-wrap' });
		wrap.toggleClass('is-open', this.searchOpen || Boolean(this.query));
		const open = this.iconButton(wrap, 'search', t('cal.search'), () => this.openSearch());
		open.addClass('sbm-tcal-search-open');

		const field = wrap.createDiv({ cls: 'sbm-tcal-search-field' });
		setIcon(field.createSpan({ cls: 'sbm-tcal-search-icon' }), 'search');
		const search = field.createEl('input', { type: 'text', cls: 'sbm-tcal-search' });
		search.placeholder = t('cal.filterPlaceholder');
		search.value = this.query;
		search.setAttribute('enterkeyhint', 'search');
		const clear = field.createEl('button', { cls: 'sbm-tcal-search-clear' });
		setIcon(clear, 'x');
		clear.title = t('cal.searchClear');
		clear.setAttribute('aria-label', t('cal.searchClear'));
		const apply = debounce(() => {
			if (this.query === search.value) return;
			this.query = search.value;
			this.undatedLimit = UNDATED_PAGE;
			this.render();
		}, 200, true);
		search.addEventListener('input', apply);
		// Champ vide quitté : il se replie, sans nouveau rendu (il ferait perdre le clic en cours)
		search.addEventListener('blur', () => {
			if (search.value || !wrap.isConnected) return;
			this.searchOpen = false;
			wrap.removeClass('is-open');
		});
		// La croix garde le focus dans le champ jusqu'au clic : sinon il se replierait avant
		clear.addEventListener('pointerdown', (e) => e.preventDefault());
		clear.addEventListener('click', () => {
			apply.cancel();
			this.searchOpen = false;
			this.query = '';
			this.undatedLimit = UNDATED_PAGE;
			this.render();
		});
	}

	private openSearch(): void {
		this.searchOpen = true;
		this.rootEl.querySelector('.sbm-tcal-search-wrap')?.addClass('is-open');
		this.rootEl.querySelector<HTMLInputElement>('.sbm-tcal-search')?.focus();
	}

	/** Jour en toutes lettres : « Vendredi 1 janvier », avec l'année quand elle prêterait à confusion. */
	private dayTitle(day: string): string {
		const near = Math.abs(CalendarDate.diffDays(this.today, day)) < 180;
		const text = CalendarDate.format(day, near
			? { weekday: 'long', day: 'numeric', month: 'long' }
			: { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
		return text.charAt(0).toUpperCase() + text.slice(1);
	}

	/** Jour choisi en titre de la barre latérale, abrégé plutôt que coupé quand la place manque. */
	private fitDayTitle(): void {
		const el = this.titleTextEl;
		if (!el || this.layout !== 'compact') return;
		const day = this.state.anchor;
		// Rappelé à chaque défilement du ruban : rien à remesurer tant que le jour et la largeur sont les mêmes
		const key = `${day}|${this.rootEl.clientWidth}`;
		if (el.dataset.fit === key) return;
		el.setText(this.dayTitle(day));
		for (const month of ['long', 'short'] as const) {
			if (el.scrollWidth <= el.clientWidth) break;
			const text = CalendarDate.format(day, { weekday: 'short', day: 'numeric', month });
			el.setText(text.charAt(0).toUpperCase() + text.slice(1));
		}
		if (el.clientWidth > 0) el.dataset.fit = key;
	}

	private periodTitle(): string {
		const mode = this.effectiveMode();
		const a = this.state.anchor;
		if (mode === 'day' || this.layout === 'compact') return this.dayTitle(a);
		if (mode === 'week') {
			const days = CalendarDate.weekDays(a);
			const first = days[0];
			const last = days[6];
			const sameMonth = first.slice(0, 7) === last.slice(0, 7);
			const start = CalendarDate.format(first, sameMonth ? { day: 'numeric' } : { day: 'numeric', month: 'short' });
			const end = CalendarDate.format(last, { day: 'numeric', month: 'long', year: 'numeric' });
			return `${start} – ${end} · ${t('cal.weekLabel', { n: CalendarDate.isoWeekNumber(first) })}`;
		}
		if (mode === 'agenda') {
			const start = CalendarDate.startOfWeek(a);
			const end = CalendarDate.addDays(start, AGENDA_DAYS_WIDE - 1);
			return `${CalendarDate.format(start, { day: 'numeric', month: 'short' })} – ${CalendarDate.format(end, { day: 'numeric', month: 'short', year: 'numeric' })}`;
		}
		return CalendarDate.format(a, { month: 'long', year: 'numeric' });
	}

	private openOptionsMenu(anchor: HTMLElement): void {
		const menu = new Menu();
		const label = (text: string) => menu.addItem(i => i
			.setTitle(createFragment(f => { f.createSpan({ cls: 'sbm-tcal-menu-label', text }); }))
			.setIsLabel(true));
		label(t('cal.sectionTitles'));
		const lineChoices: Array<[number, string]> = [[1, t('cal.titles1')], [2, t('cal.titles2')], [0, t('cal.titlesFull')]];
		lineChoices.forEach(([n, label]) => {
			menu.addItem(i => i.setTitle(label).setIcon('text').setChecked(this.state.titleLines === n).onClick(() => {
				this.state.titleLines = n;
				this.saveState();
				this.render();
			}));
		});
		if (this.isGridMode()) {
			label(t('cal.sectionGrid'));
			const idx = HOUR_HEIGHTS.indexOf(this.closestHourHeight());
			menu.addItem(i => i.setTitle(t('cal.gridAiry')).setIcon('zoom-in').setDisabled(idx >= HOUR_HEIGHTS.length - 1).onClick(() => this.zoomGrid(1)));
			menu.addItem(i => i.setTitle(t('cal.gridCompact')).setIcon('zoom-out').setDisabled(idx <= 0).onClick(() => this.zoomGrid(-1)));
		}
		label(t('cal.sectionPlace'));
		menu.addItem(i => i.setTitle(t('cal.byDue')).setIcon('calendar').setChecked(this.state.dateField === 'due').onClick(() => this.setDateField('due')));
		menu.addItem(i => i.setTitle(t('cal.byScheduled')).setIcon('clock').setChecked(this.state.dateField === 'scheduled').onClick(() => this.setDateField('scheduled')));
		menu.addSeparator();
		menu.addItem(i => i.setTitle(t('cal.energyGauge')).setIcon('zap').setChecked(this.plugin.settings.calendarEnergyMeter !== false).onClick(async () => {
			this.plugin.settings.calendarEnergyMeter = this.plugin.settings.calendarEnergyMeter === false;
			await this.plugin.saveSettings();
			this.renderPreservingScroll();
		}));
		if (this.isInSidebar()) {
			menu.addItem(i => i.setTitle(t('cal.openMain')).setIcon('maximize-2').onClick(() => this.plugin.activateTaskCalendarView('main')));
		} else {
			menu.addItem(i => i.setTitle(t('cal.openSidebar')).setIcon('panel-right').onClick(() => this.plugin.activateTaskCalendarView('sidebar')));
		}
		menu.addItem(i => i.setTitle(t('cal.refresh')).setIcon('refresh-cw').onClick(() => this.refresh()));
		this.showMenuUnder(menu, anchor, true);
	}

	private closestHourHeight(): number {
		const h = this.state.hourHeight || DEFAULT_HOUR_HEIGHT;
		return HOUR_HEIGHTS.reduce((best, v) => Math.abs(v - h) < Math.abs(best - h) ? v : best, HOUR_HEIGHTS[0]);
	}

	/** Zoom de la grille horaire en gardant l'heure du haut de l'écran. */
	private zoomGrid(direction: 1 | -1): void {
		const idx = HOUR_HEIGHTS.indexOf(this.closestHourHeight());
		const next = HOUR_HEIGHTS[Math.max(0, Math.min(HOUR_HEIGHTS.length - 1, idx + direction))];
		if (next === this.state.hourHeight) return;
		const scroller = this.rootEl.querySelector<HTMLElement>('.sbm-tcal-tg-scroll');
		const topMinutes = scroller ? scroller.scrollTop / this.state.hourHeight * 60 : null;
		this.state.hourHeight = next;
		this.gridScroll = topMinutes !== null ? { top: topMinutes / 60 * next, hourHeight: next } : null;
		this.saveState();
		this.render();
	}

	private setMode(mode: CalendarMode): void {
		if (mode === 'agenda' && this.state.mode !== 'agenda') {
			this.agendaStart = null;
			this.agendaFocus = this.state.anchor;
		}
		this.state.mode = mode;
		this.saveState();
		this.render();
	}

	private setDateField(field: CalendarDateField): void {
		this.state.dateField = field;
		this.saveState();
		this.render();
	}

	private shift(direction: number): void {
		const mode = this.effectiveMode();
		if (this.layout === 'compact') {
			// Barre latérale : le titre est un jour, les flèches vont d'un jour à l'autre, le ruban suit
			this.miniMonth = null;
			this.goTo(CalendarDate.addDays(this.state.anchor, direction));
			return;
		}
		if (mode === 'month') {
			this.state.anchor = CalendarDate.addMonths(this.state.anchor, direction);
		} else if (mode === 'week') {
			this.state.anchor = CalendarDate.addDays(this.state.anchor, 7 * direction);
		} else if (mode === 'day') {
			this.state.anchor = CalendarDate.addDays(this.state.anchor, direction);
		} else {
			const from = this.firstVisibleAgendaDay() || CalendarDate.startOfWeek(this.state.anchor);
			const target = CalendarDate.addDays(CalendarDate.startOfWeek(from), 7 * direction);
			this.state.anchor = target;
			this.saveState();
			if (this.drag) {
				// Pendant un glisser-déposer : défilement instantané pour garder la cible sous le pointeur
				this.scrollAgendaTo(target, false);
			} else {
				this.scrollAgendaTo(target, true);
			}
			return;
		}
		this.saveState();
		this.render();
	}

	private goTo(date: string, scrollToDay = true): void {
		this.state.anchor = date;
		this.miniMonth = null;
		this.stripPendingTarget = CalendarDate.startOfWeek(date);
		this.saveState();
		if (this.effectiveMode() === 'agenda' && this.agendaEl && scrollToDay) {
			// L'agenda est déjà affiché : défilement fluide depuis la position actuelle
			this.renderPreservingScroll();
			// Pendant un glisser-déposer, pas d'animation : la cible doit rester sous le pointeur
			this.scrollAgendaTo(date, !this.drag);
			return;
		}
		this.agendaFocus = date;
		this.render();
		if (scrollToDay) this.scrollToDay(date);
	}

	private scrollToDay(date: string): void {
		this.viewWin().requestAnimationFrame(() => this.scrollAgendaTo(date, true));
	}

	private onKeyDown(e: KeyboardEvent): void {
		const target = e.target as HTMLElement;
		// instanceOf : les éléments d'une autre fenêtre (barre latérale mobile) ont leurs propres classes
		if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') {
			if (e.key === 'Escape') target.blur();
			return;
		}
		if (e.metaKey || e.ctrlKey || e.altKey) return;
		switch (e.key) {
			case 'ArrowLeft': this.shift(-1); break;
			case 'ArrowRight': this.shift(1); break;
			case 't': case 'T': this.goTo(this.today); break;
			case 'm': case 'M': if (this.layout !== 'compact') this.setMode('month'); break;
			case 'j': case 'J': case 'd': case 'D': if (this.layout !== 'compact') this.setMode('day'); break;
			case '+': case '=': if (this.isGridMode()) this.zoomGrid(1); break;
			case '-': if (this.isGridMode()) this.zoomGrid(-1); break;
			case 's': case 'S': case 'w': case 'W': if (this.layout !== 'compact') this.setMode('week'); break;
			case 'a': case 'A': if (this.layout !== 'compact') this.setMode('agenda'); break;
			case 'f': case 'F': this.openFilters(); break;
			case '/': {
				this.openSearch();
				break;
			}
			default: return;
		}
		e.preventDefault();
	}

	/* ======================================================================
	   Vue Mois
	   ====================================================================== */

	private renderMonth(container: HTMLElement, buckets: Map<string, ObsidianTask[]>): void {
		const wrap = container.createDiv({ cls: 'sbm-tcal-month' });
		const head = wrap.createDiv({ cls: 'sbm-tcal-weekdays' });
		head.createDiv({ cls: 'sbm-tcal-weeknum-head' });
		CalendarDate.weekDays(this.today).forEach(d => {
			head.createDiv({ text: CalendarDate.format(d, { weekday: 'short' }).replace('.', '') });
		});

		const grid = wrap.createDiv({ cls: 'sbm-tcal-month-grid' });
		grid.dataset.scrollId = 'month';
		const days = CalendarDate.monthGrid(this.state.anchor);
		const currentMonth = this.state.anchor.slice(0, 7);

		for (let w = 0; w < 6; w++) {
			const row = grid.createDiv({ cls: 'sbm-tcal-month-row' });
			const weekDays = days.slice(w * 7, w * 7 + 7);
			const wn = row.createDiv({ cls: 'sbm-tcal-weeknum', text: String(CalendarDate.isoWeekNumber(weekDays[0])) });
			wn.title = t('cal.openWeek');
			wn.addEventListener('click', () => {
				this.state.anchor = weekDays[0];
				this.setMode('week');
			});

			weekDays.forEach(day => {
				const dayTasks = buckets.get(day) || [];
				const dayEvents = this.eventBuckets.get(day) || [];
				const cell = row.createDiv({ cls: 'sbm-tcal-cell' });
				this.decorateDayCell(cell, day, currentMonth);

				const header = cell.createDiv({ cls: 'sbm-tcal-cell-head' });
				const num = header.createSpan({ cls: 'sbm-tcal-daynum' });
				num.setText(day.endsWith('-01')
					? CalendarDate.format(day, { day: 'numeric', month: 'short' })
					: String(Number(day.slice(8))));
				num.title = t('cal.viewWeek');
				num.addEventListener('click', () => {
					this.state.anchor = day;
					this.setMode('week');
				});
				this.renderLoadMeter(header, day, dayTasks);
				this.addQuickAddButton(header, day);

				// Tout est visible : la case s'agrandit, la grille du mois défile
				const list = cell.createDiv({ cls: 'sbm-tcal-cell-list' });
				this.renderDayItems(list, day, 'mini', dayTasks, dayEvents);

				cell.addEventListener('dblclick', (e) => {
					if ((e.target as HTMLElement).closest('.sbm-tcal-chip')) return;
					this.promptNewTask(day);
				});
			});
		}
	}

	/**
	 * Contenu d'un jour dans une liste (mois, agenda) : événements « journée », puis
	 * événements minutés et entrées de la note quotidienne dans l'ordre des heures, puis tâches.
	 */
	private renderDayItems(
		list: HTMLElement,
		day: string,
		variant: 'mini' | 'card' | 'row',
		dayTasks: ObsidianTask[],
		dayEvents: GoogleCalendarEvent[]
	): void {
		type Row = { subject: RuleSubject; render: (list: HTMLElement) => void; past?: boolean };
		// Liste d'aujourd'hui : ce qui est déjà passé se replie, pour commencer par maintenant
		const foldPast = variant !== 'mini' && day === this.today;
		const now = this.minutesSince(day);
		const isPast = (start: number, end: number | null) => foldPast && momentState(start, end, now) === 'past';
		const allDay: Row[] = [];
		const timed: Array<Row & { at: number }> = [];
		dayEvents.forEach(ev => {
			const row = { subject: this.eventSubject(ev), render: (to: HTMLElement) => void this.renderEventChip(to, ev, variant, day) };
			if (ev.allDay || !ev.start?.dateTime) {
				allDay.push(row);
				return;
			}
			const s = localParts(ev.start.dateTime);
			const at = s.date < day ? -1 : Number(s.time.slice(0, 2)) * 60 + Number(s.time.slice(3, 5));
			const end = this.eventEndMinutes(ev, day);
			timed.push({ ...row, at, past: isPast(Math.max(0, at), end) });
		});
		this.dayEntries(day).forEach(entry => timed.push({
			at: entry.start,
			subject: this.entrySubject(entry),
			past: isPast(entry.start, this.entryEndMinutes(entry)),
			render: (to: HTMLElement) => void this.renderEntryChip(to, entry, variant)
		}));
		const tasks: Row[] = dayTasks.map(t => ({ subject: this.taskSubject(t), render: (to: HTMLElement) => void this.renderChip(to, t, variant) }));
		// Ordre naturel (journée, heures, tâches), puis les règles de priorité sur la liste entière :
		// un bloc « en premier » passe devant tout, un bloc « en dernier » derrière tout.
		const rows = [...allDay, ...timed.sort((a, b) => a.at - b.at), ...tasks];
		const ordered = this.prioritized(rows, r => r.subject);
		const past = ordered.filter(r => r.past);
		if (past.length) this.renderPastMoments(list, past.length, to => past.forEach(r => r.render(to)));
		ordered.filter(r => !r.past).forEach(r => r.render(list));
	}

	/** « 2 moments passés » : une ligne qui déplie ce qui a déjà eu lieu aujourd'hui. */
	private renderPastMoments(list: HTMLElement, count: number, fill: (to: HTMLElement) => void): void {
		const toggle = list.createEl('button', { cls: 'sbm-tcal-past-toggle' });
		const icon = toggle.createSpan({ cls: 'sbm-tcal-past-icon' });
		toggle.createSpan({ text: t('cal.pastMoments', { count }) });
		const body = list.createDiv({ cls: 'sbm-tcal-past' });
		fill(body);
		const sync = () => {
			toggle.setAttribute('aria-expanded', String(this.pastOpen));
			setIcon(icon, this.pastOpen ? 'chevron-down' : 'chevron-right');
			body.toggleClass('is-collapsed', !this.pastOpen);
		};
		toggle.addEventListener('click', () => {
			this.pastOpen = !this.pastOpen;
			sync();
		});
		sync();
	}

	/** Fin d'un événement minuté, en minutes depuis le début de `day` (null s'il n'en a pas). */
	private eventEndMinutes(ev: GoogleCalendarEvent, day: string): number | null {
		if (!ev.end?.dateTime) return null;
		const end = localParts(ev.end.dateTime);
		return CalendarDate.diffDays(day, end.date) * 1440 + Number(end.time.slice(0, 2)) * 60 + Number(end.time.slice(3, 5));
	}

	/** Fin d'une entrée, au-delà de 1440 quand elle passe minuit (null pour une entrée ponctuelle). */
	private entryEndMinutes(entry: DailyEntry): number | null {
		if (entry.end === null || entry.end === entry.start) return null;
		return entry.end < entry.start ? entry.end + 1440 : entry.end;
	}

	/** Bout de ligne d'un moment de la liste : « jusqu'à 19:40 », ou le temps restant quand il est en cours. */
	private addMomentEnd(chip: HTMLElement, day: string, start: number, end: number | null): void {
		if (end === null) return;
		const until = t('cal.until', { time: formatClock(end % 1440) });
		const trail = chip.createSpan({ cls: 'sbm-tcal-chip-trail', text: until });
		if (day !== this.today) return;
		let first: MomentState | null = null;
		this.trackMoment(() => {
			const now = this.minutesSince(day);
			const state = momentState(start, end, now);
			first ??= state;
			chip.toggleClass('is-current', state === 'current');
			trail.setText(state === 'current' ? t('cal.remaining', { duration: durationLabel(end - now) }) : until);
			// Le moment vient de se terminer : il rejoint les moments passés
			if (state === 'past' && first !== 'past') this.requestRender();
		});
	}

	/* ======================================================================
	   Grille horaire (vues Jour et Semaine)
	   ====================================================================== */

	private gridHours(): { startH: number; endH: number } {
		return gridHours(this.plugin.settings);
	}

	/** Dernière minute de la grille (au moins minuit). */
	private gridHorizon(): number {
		return Math.max(1440, this.gridHours().endH * 60);
	}

	/** Minutes après minuit affichées en bas de la veille (0 si la journée finit à minuit). */
	private gridSpill(): number {
		return nightMinutes(this.plugin.settings);
	}

	/** Colonne et minute de « maintenant » : après minuit, la veille tant qu'elle se prolonge. */
	private gridNow(): { day: string; minutes: number } {
		const now = new Date();
		const minutes = now.getHours() * 60 + now.getMinutes();
		if (minutes < this.gridSpill()) return { day: CalendarDate.addDays(this.today, -1), minutes: minutes + 1440 };
		return { day: this.today, minutes };
	}

	private renderTimeGrid(container: HTMLElement, days: string[], buckets: Map<string, ObsidianTask[]>): void {
		const { startH, endH } = this.gridHours();
		const hh = this.state.hourHeight || DEFAULT_HOUR_HEIGHT;
		const single = days.length === 1;
		const wrap = container.createDiv({ cls: `sbm-tcal-tg ${single ? 'is-single' : 'is-multi'}` });
		wrap.style.setProperty('--tg-hour', `${hh}px`);
		wrap.style.setProperty('--tg-cols', String(days.length));

		// En-têtes des jours ; pour un seul jour, le titre du calendrier en tient lieu
		if (!single) {
			const head = wrap.createDiv({ cls: 'sbm-tcal-tg-head' });
			head.createDiv({ cls: 'sbm-tcal-tg-gutter' });
			days.forEach(day => {
				const dayTasks = buckets.get(day) || [];
				const h = head.createDiv({ cls: 'sbm-tcal-tg-dayhead' });
				this.decorateDayCell(h, day);
				const line = h.createDiv({ cls: 'sbm-tcal-tg-dayline' });
				line.createSpan({ cls: 'sbm-tcal-tg-dayname', text: CalendarDate.format(day, { weekday: 'short' }).replace('.', '') });
				const num = line.createSpan({ cls: 'sbm-tcal-tg-daynum', text: String(Number(day.slice(8))) });
				num.title = t('cal.viewDay');
				num.addEventListener('click', () => {
					this.state.anchor = day;
					this.setMode('day');
				});
				this.addQuickAddButton(line, day);
				this.renderLoadMeter(h, day, dayTasks, 'wide');
			});
		}

		// Bandeau « journée » : événements sur la journée entière et tâches
		const allday = wrap.createDiv({ cls: 'sbm-tcal-tg-allday' });
		allday.dataset.scrollId = 'tg-allday';
		allday.createDiv({ cls: 'sbm-tcal-tg-gutter sbm-tcal-tg-allday-label', text: single ? '' : t('cal.allDay') });
		days.forEach(day => {
			const cell = allday.createDiv({ cls: 'sbm-tcal-tg-allday-cell' });
			this.decorateDayCell(cell, day);
			const rows: Array<{ subject: RuleSubject; render: () => void }> = [];
			(this.eventBuckets.get(day) || []).forEach(ev => {
				if (ev.allDay || !ev.start?.dateTime) rows.push({ subject: this.eventSubject(ev), render: () => this.renderEventChip(cell, ev, 'mini', day) });
			});
			(buckets.get(day) || []).forEach(t => rows.push({ subject: this.taskSubject(t), render: () => this.renderChip(cell, t, 'mini') }));
			this.prioritized(rows, r => r.subject).forEach(r => r.render());
			if (single) {
				if (!rows.length) cell.createDiv({ cls: 'sbm-tcal-tg-allday-empty', text: this.query.trim() ? t('cal.noTaskFound') : t('cal.noTaskDay') });
				this.addQuickAddButton(cell, day);
			}
			cell.addEventListener('dblclick', (e) => {
				if ((e.target as HTMLElement).closest('.sbm-tcal-chip')) return;
				this.promptNewTask(day);
			});
		});

		// Grille
		const scroller = wrap.createDiv({ cls: 'sbm-tcal-tg-scroll' });
		scroller.dataset.scrollId = 'tg';
		const grid = scroller.createDiv({ cls: 'sbm-tcal-tg-grid' });
		grid.style.height = `${(endH - startH) * hh}px`;
		grid.dataset.startHour = String(startH);
		const gutter = grid.createDiv({ cls: 'sbm-tcal-tg-gutter sbm-tcal-tg-hours' });
		for (let h = startH; h < endH; h++) {
			const label = gutter.createDiv({ cls: `sbm-tcal-tg-hour${h >= 24 ? ' is-next-day' : ''}`, text: `${String(h % 24).padStart(2, '0')}:00` });
			label.style.top = `${(h - startH) * hh}px`;
		}
		gutter.createDiv({ cls: 'sbm-tcal-tg-now-badge is-hidden' });
		// La marge n'a jamais de bloc : on peut toujours y créer, même quand la journée est pleine
		gutter.addEventListener('pointerdown', (e) => this.onGutterPointerDown(e, grid));
		gutter.addEventListener('contextmenu', (e) => this.onSelectContextMenu(e));
		// Journée prolongée après minuit : un trait marque le passage au lendemain
		if (endH > 24) {
			const midnight = grid.createDiv({ cls: 'sbm-tcal-tg-midnight' });
			midnight.style.top = `${(24 - startH) * hh}px`;
		}

		const nowCell = this.gridNow();
		let currentStart: number | null = null;
		days.forEach(day => {
			const col = grid.createDiv({ cls: 'sbm-tcal-tg-col' });
			this.decorateDayCell(col, day);
			col.dataset.gridDay = day;
			const items = this.layoutTimedItems([...this.timedItemsFor(day), ...this.planItems(day, startH, endH)], hh);
			items.forEach(item => (item.plan ? this.renderPlanBlock(col, item, startH, endH, hh) : this.renderGridItem(col, item, startH, endH, hh)));
			if (day === nowCell.day) {
				col.createDiv({ cls: 'sbm-tcal-tg-now' });
				const running = items.filter(i => i.start <= nowCell.minutes && i.end > nowCell.minutes).map(i => i.start);
				if (running.length) currentStart = Math.min(...running);
			}
			col.addEventListener('pointerdown', (e) => this.onGridPointerDown(e, col, day));
			// Appui long au doigt sur un créneau vide : il sélectionne, pas de menu natif
			col.addEventListener('contextmenu', (e) => this.onSelectContextMenu(e));
		});
		this.updateNowLine(wrap);

		scroller.addEventListener('scroll', () => {
			if (scroller.clientHeight > 0) this.gridScroll = { top: scroller.scrollTop, hourHeight: hh };
		}, { passive: true });
		scroller.addEventListener('wheel', (e) => {
			if (!e.ctrlKey) return;
			e.preventDefault();
			this.zoomGrid(e.deltaY < 0 ? 1 : -1);
		}, { passive: false });

		// Position : celle de la période précédente, sinon l'heure d'ouverture (ou maintenant)
		const remembered = this.gridScroll && this.gridScroll.hourHeight === hh ? this.gridScroll.top : null;
		const focusHour = days.includes(nowCell.day)
			? Math.max(startH, Math.floor(nowCell.minutes / 60) - 1)
			: Math.max(startH, Number(this.plugin.settings.calendarScrollToHour) || 7);
		let focus = Math.min(focusHour, endH - 1) * 60;
		// Un bloc en cours commencé plus tôt s'ouvre sur son titre, si l'heure actuelle reste dans la moitié haute
		const halfView = scroller.clientHeight / 2 / hh * 60;
		if (currentStart !== null && nowCell.minutes - currentStart <= halfView) focus = Math.min(focus, currentStart);
		const target = remembered ?? Math.max(0, (focus / 60 - startH) * hh);
		scroller.scrollTop = target;
		if (scroller.clientHeight > 0) this.gridScroll = { top: target, hourHeight: hh };
	}

	/** Blocs du planning encore transparents (pas écrits dans la note), pour aujourd'hui ou un jour à venir. */
	private planBlocks(day: string): PlacedBlock[] {
		if (!this.entriesEnabled()) return [];
		if (day < DayPlannerService.currentDate()) return [];
		return (DayPlannerService.current(this.plugin, day)?.blocks ?? []).filter(b => !b.raw);
	}

	private planItems(day: string, startH: number, endH: number): TimedItem[] {
		// Ce qui ne tient pas en bas de la colonne de la veille se lit en haut de celle-ci
		const horizon = this.gridHorizon();
		const eve = this.planBlocks(CalendarDate.addDays(day, -1)).filter(b => b.end > horizon || b.start >= horizon).map(block => ({ block, shift: 1440 }));
		return [...this.planBlocks(day).map(b => ({ block: b, shift: 0 })), ...eve].map(({ block, shift }): TimedItem => ({
			kind: 'plan', key: `plan::${block.id}`, day, start: block.start - shift, end: block.end - shift,
			clippedStart: false, clippedEnd: false, point: block.end === block.start, plan: block, planDate: shift ? CalendarDate.addDays(day, -1) : day, col: 0, cols: 1
		})).filter(i => (i.point ? i.start >= startH * 60 : i.end > startH * 60) && i.start < endH * 60);
	}

	/**
	 * Bloc transparent du planning de la journée. Il se déplace et s'étire comme les autres ; un
	 * clic ouvre son menu, qui permet aussi de créer autre chose à cet endroit.
	 */
	private renderPlanBlock(col: HTMLElement, item: TimedItem, startH: number, endH: number, hh: number): void {
		const block = item.plan as PlacedBlock;
		const marker = item.point;
		const top = Math.max(startH * 60, item.start);
		const el = col.createDiv({ cls: 'sbm-tcal-tg-plan' });
		const height = marker ? 18 : Math.max(18, (Math.min(endH * 60, item.end) - top) / 60 * hh - 2);
		el.style.top = `${(top - startH * 60) / 60 * hh + 1}px`;
		el.style.height = `${height}px`;
		this.placeInColumn(el, item);
		el.toggleClass('is-marker', marker);
		el.toggleClass('is-short', height < GRID_TWO_LINES_PX);
		el.createSpan({ cls: 'sbm-tcal-tg-item-title', text: plainLinks(block.label) });
		el.createSpan({ cls: 'sbm-tcal-tg-item-time', text: blockTime(block) });
		el.addEventListener('pointerdown', (e) => this.onGridItemPointerDown(e, item, el, 'move'));
		if (!marker && !this.touchUi) {
			if (height >= 34) this.addGridEdgeBand(el, item, 'start');
			this.addGridEdgeBand(el, item, 'end');
		}
		const openMenu = (e: MouseEvent) => {
			if (Date.now() < this.suppressClickUntil) return;
			openPlanBlockMenu(this.plugin, block, item.planDate as string, e, marker ? undefined : () => this.openCreateMenu(e, item.day, item.start, item.end, true));
		};
		el.addEventListener('click', openMenu);
		el.addEventListener('contextmenu', (e) => {
			e.preventDefault();
			e.stopPropagation();
			if (!this.isTouchHold()) openMenu(e);
		});
		this.addPlanMenu(el, block, item.planDate as string);
	}

	private addPlanMenu(el: HTMLElement, block: PlacedBlock, date: string): void {
		const more = el.createEl('button', { cls: 'sbm-tcal-tg-plan-more clickable-icon' });
		setIcon(more, 'more-horizontal');
		more.setAttribute('aria-label', t('planner.more', { label: plainLinks(block.label) }));
		more.addEventListener('pointerdown', (e) => e.stopPropagation());
		more.addEventListener('click', (e) => {
			e.stopPropagation();
			openPlanBlockMenu(this.plugin, block, date, e);
		});
	}

	/** Événements minutés et entrées d'un jour, en minutes sur ce jour. */
	/**
	 * Une journée qui finit après minuit (heure de fin de grille > 24) montre aussi, sous minuit,
	 * les événements du début du lendemain : comptés au-delà de 1440, ils ne sont plus affichés en
	 * haut de la colonne du lendemain. Les entrées de ces heures-là sont dans la note du jour même.
	 */
	private timedItemsFor(day: string): TimedItem[] {
		const horizon = this.gridHorizon();
		const spill = horizon - 1440;
		const next = CalendarDate.addDays(day, 1);
		const items: TimedItem[] = [];
		const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
		// Minutes depuis minuit du jour de la colonne ; null au-delà du lendemain
		const offsetOf = (date: string, time: string): number | null => {
			const diff = CalendarDate.diffDays(day, date);
			return diff < 0 ? -1 : diff > 1 ? null : diff * 1440 + toMin(time);
		};
		const push = (item: TimedItem) => {
			// Déjà affiché en bas de la veille
			if (spill > 0 && item.end <= spill) return;
			if (item.start >= horizon) return;
			items.push(item);
		};

		const seen = new Set<string>();
		const events = [...(this.eventBuckets.get(day) || []), ...(spill > 0 ? this.eventBuckets.get(next) || [] : [])];
		events.forEach(ev => {
			if (ev.allDay || !ev.start?.dateTime) return;
			const key = eventKey(ev);
			if (seen.has(key)) return;
			seen.add(key);
			const s = localParts(ev.start.dateTime);
			const e = ev.end?.dateTime ? localParts(ev.end.dateTime) : null;
			const startAt = offsetOf(s.date, s.time);
			if (startAt === null) return;
			const clippedStart = startAt < 0;
			const start = clippedStart ? 0 : startAt;
			let end: number;
			let clippedEnd = false;
			if (!e) end = start + 60;
			else {
				const endAt = offsetOf(e.date, e.time);
				if (endAt === null || endAt > horizon) {
					end = horizon;
					clippedEnd = true;
				} else end = endAt;
			}
			if (end <= start) end = Math.min(horizon, start + GRID_MIN_SPAN);
			push({ kind: 'event', key, day, start, end, clippedStart, clippedEnd, point: false, event: ev, col: 0, cols: 1 });
		});

		const duration = this.entryDuration();
		const addEntry = (entry: DailyEntry, shift: number) => {
			const point = entry.end === null || entry.end === entry.start;
			const start = entry.start + shift;
			let end = point
				? start + Math.max(5, duration || 30)
				: (entry.end as number) + shift + ((entry.end as number) < entry.start ? 1440 : 0);
			const clippedEnd = !point && end > horizon;
			end = Math.min(horizon, end);
			if (end <= start) end = Math.min(horizon, start + GRID_MIN_SPAN);
			push({ kind: 'entry', key: entryKey(entry), day, start, end, clippedStart: false, clippedEnd, point, entry, col: 0, cols: 1 });
		};
		this.dayEntries(day).forEach(entry => addEntry(entry, 0));
		// Soirée de la veille notée après minuit : ce qui ne tient pas en bas de sa colonne
		this.dayEntries(CalendarDate.addDays(day, -1)).filter(e => e.start >= 1440).forEach(entry => addEntry(entry, -1440));
		return items;
	}

	/** Répartit les éléments qui se chevauchent en colonnes côte à côte. */
	private layoutTimedItems(items: TimedItem[], hourHeight: number): TimedItem[] {
		// Hauteur minimale visible : deux éléments très courts proches ne se recouvrent pas
		const minSpan = Math.ceil(20 / hourHeight * 60);
		const visualEnd = (i: TimedItem) => Math.max(i.end, i.start + minSpan);
		const sorted = [...items].sort((a, b) => a.start - b.start || visualEnd(b) - visualEnd(a));
		let cluster: TimedItem[] = [];
		let clusterEnd = -1;
		let colEnds: number[] = [];
		const flush = () => {
			cluster.forEach(i => { i.cols = colEnds.length; });
			cluster = [];
			colEnds = [];
		};
		for (const item of sorted) {
			if (cluster.length && item.start >= clusterEnd) flush();
			let col = colEnds.findIndex(end => end <= item.start);
			if (col === -1) {
				col = colEnds.length;
				colEnds.push(visualEnd(item));
			} else {
				colEnds[col] = visualEnd(item);
			}
			item.col = col;
			cluster.push(item);
			clusterEnd = Math.max(clusterEnd, visualEnd(item));
		}
		flush();
		return sorted;
	}

	/** Place un bloc dans la largeur de son jour ; deux blocs côte à côte gardent un jeu entre eux. */
	private placeInColumn(el: HTMLElement, item: TimedItem): void {
		const gap = item.col < item.cols - 1 ? 3 : 0;
		el.style.left = `calc(${(item.col / item.cols) * 100}% + var(--tg-inset))`;
		el.style.width = `calc(${100 / item.cols}% - 2 * var(--tg-inset) - ${gap}px)`;
	}

	private renderGridItem(col: HTMLElement, item: TimedItem, startH: number, endH: number, hh: number): HTMLElement {
		const rangeStart = startH * 60;
		const rangeEnd = endH * 60;
		const top = Math.max(rangeStart, Math.min(item.start, rangeEnd - GRID_MIN_SPAN));
		const bottom = Math.max(top + GRID_MIN_SPAN, Math.min(item.end, rangeEnd));
		const heightPx = Math.max(18, (bottom - top) / 60 * hh - 2);

		const el = col.createDiv({ cls: `sbm-tcal-tg-item kind-${item.kind}` });
		el.dataset.key = item.key;
		el.style.top = `${(top - rangeStart) / 60 * hh + 1}px`;
		el.style.height = `${heightPx}px`;
		this.placeInColumn(el, item);
		if (heightPx < GRID_TWO_LINES_PX) el.addClass('is-short');
		if (item.point) el.addClass('is-point');
		if (item.clippedStart) el.addClass('is-clipped-start');
		if (item.clippedEnd) el.addClass('is-clipped-end');
		if (this.flash && this.flash.key === item.key && Date.now() < this.flash.until) el.addClass('is-landed');
		if (this.touchUi && this.selectedItemKey === item.key) el.addClass('is-selected');
		// Le texte est rogné dans son propre cadre : les poignées, elles, débordent du bloc
		const body = el.createDiv({ cls: 'sbm-tcal-tg-item-body' });

		if (item.event) {
			const ev = item.event;
			el.style.setProperty('--chip-accent', this.calendarColor(ev.calendarId));
			const role = this.legend.find(l => l.id === ev.calendarId)?.role || 'primary';
			el.addClass(`role-${role}`);
			body.createSpan({ cls: 'sbm-tcal-tg-item-title', text: ev.summary || t('common.untitledCap') });
			this.addGridItemTime(el, body, item, gridTimeLabel(item.start, item.end, item.clippedStart, item.clippedEnd));
			if (ev.location && heightPx >= 56) body.createDiv({ cls: 'sbm-tcal-tg-item-sub', text: ev.location });
			this.attachPeek(el, this.fillEventPeek(ev));
			el.addEventListener('click', (e) => {
				if (Date.now() < this.suppressClickUntil) return;
				this.hidePeek();
				// Au doigt : on sélectionne le bloc (ses poignées apparaissent) et on ouvre son menu,
				// qui donne accès à la fiche. À la souris, le clic ouvre directement la fiche.
				if (this.touchUi) {
					this.selectGridItem(item.key, el);
					this.openEventMenu(e, ev, item.day);
					return;
				}
				this.openEventModal(ev);
			});
			el.addEventListener('contextmenu', (e) => {
				e.preventDefault();
				e.stopPropagation();
				if (this.isTouchHold()) return;
				this.hidePeek();
				this.openEventMenu(e, ev, item.day);
			});
		} else if (item.entry) {
			const entry = item.entry;
			if (entry.statusChar !== undefined) {
				const type = TaskStatusRegistry.typeOf(entry.statusChar);
				if (type === 'DONE' || type === 'CANCELLED') el.addClass('is-done');
				const task = this.taskForEntry(entry);
				const check = this.createCheck(body, entry.statusChar);
				check.title = `${TaskStatusRegistry.nameOf(entry.statusChar)} → ${TaskStatusRegistry.nameOf(TaskStatusRegistry.nextSymbol(entry.statusChar))}`;
				check.addEventListener('pointerdown', (e) => e.stopPropagation());
				check.addEventListener('click', (e) => {
					e.stopPropagation();
					if (task) void this.toggleTask(task, el, check);
				});
				if (!task) check.disabled = true;
			}
			// Une entrée sans heure de fin n'affiche que son début ; une fin le lendemain reste lisible telle quelle
			body.createSpan({ cls: 'sbm-tcal-tg-item-title', text: this.entryTitle(entry) });
			this.addGridItemTime(el, body, item, gridTimeLabel(entry.start, entry.end));
			this.attachPeek(el, this.fillEntryPeek(entry));
			el.addEventListener('click', (e) => {
				if (Date.now() < this.suppressClickUntil) return;
				if (e.ctrlKey || e.metaKey) { void this.openEntryNote(entry, true); return; }
				// Au doigt : sélection du bloc puis menu, qui mène à la fiche comme à la note
				// quotidienne. À la souris, le clic ouvre directement la fiche.
				if (this.touchUi) {
					this.selectGridItem(item.key, el);
					this.openEntryMenu(e, entry, el);
					return;
				}
				this.openEntryModal(entry);
			});
			el.addEventListener('contextmenu', (e) => {
				e.preventDefault();
				e.stopPropagation();
				if (this.isTouchHold()) return;
				this.hidePeek();
				this.openEntryMenu(e, entry, el);
			});
		}

		if (item.event) this.applyRuleColor(el, this.eventSubject(item.event));
		else if (item.entry) this.applyRuleColor(el, this.entrySubject(item.entry));

		// Déplacement et redimensionnement (pas pour les événements qui débordent sur d'autres jours)
		const movable = !(item.clippedStart || (item.kind === 'event' && item.clippedEnd));
		if (movable) {
			el.addClass('is-movable');
			// Bords : tirer change la seule durée du bloc.
			// Mini-boutons (visibles au survol) : tirer pousse en plus les blocs voisins qui gêneraient.
			this.addGridItemGrips(el, item, heightPx);
			el.addEventListener('pointerdown', (e) => this.onGridItemPointerDown(e, item, el, 'move'));
		} else {
			el.addEventListener('pointerdown', (e) => e.stopPropagation());
		}
		return el;
	}

	/** Minutes écoulées depuis le début de `day` : au-delà de 1440 quand ce jour est passé. */
	private minutesSince(day: string): number {
		const now = new Date();
		return CalendarDate.diffDays(day, CalendarDate.today()) * 1440 + now.getHours() * 60 + now.getMinutes();
	}

	/** Lance une mise à jour liée à l'heure, maintenant puis chaque minute jusqu'au prochain rendu. */
	private trackMoment(update: () => void): void {
		update();
		this.moments.push(update);
	}

	/** Heures d'un bloc. Aujourd'hui, le bloc en cours ressort et annonce le temps restant ; les passés s'effacent. */
	private addGridItemTime(el: HTMLElement, body: HTMLElement, item: TimedItem, label: string): void {
		const time = body.createSpan({ cls: 'sbm-tcal-tg-item-time', text: label });
		if (item.day !== this.gridNow().day) return;
		this.trackMoment(() => {
			// Bloc poussé par un glisser en cours : il montre l'heure qu'il prendrait
			if (el.hasClass('is-pushed')) return;
			const now = this.minutesSince(item.day);
			const state = momentState(item.start, item.point ? null : item.end, now);
			el.toggleClass('is-past-moment', state === 'past');
			el.toggleClass('is-current', state === 'current');
			time.setText(state === 'current' && !el.hasClass('is-short')
				? `${label} · ${t('cal.remaining', { duration: durationLabel(item.end - now) })}`
				: label);
		});
	}

	/** Case ronde d'une tâche : cochée, annulée, en cours (un point), ou le symbole d'un statut personnalisé. */
	private createCheck(container: HTMLElement, symbol: string): HTMLButtonElement {
		const check = container.createEl('button', { cls: 'sbm-tcal-check' });
		const type = TaskStatusRegistry.typeOf(symbol);
		if (type === 'DONE') setIcon(check, 'check');
		else if (type === 'CANCELLED') check.addClass('is-cancelled');
		else if (symbol === '/') check.addClass('is-progress');
		else if (symbol !== ' ') check.createSpan({ cls: 'sbm-tcal-check-symbol', text: symbol });
		return check;
	}

	/**
	 * Poignées d'un bloc de la grille.
	 *
	 * Les bandes de bord changent la seule durée du bloc. Les mini-boutons, alignés à droite,
	 * entraînent les voisins : celui du haut et celui du bas poussent les blocs que le bord
	 * touche, celui du milieu déplace le bloc en poussant les autres.
	 */
	private addGridItemGrips(el: HTMLElement, item: TimedItem, heightPx: number): void {
		const grips = gridItemGrips(item.end - item.start, heightPx, this.touchUi);
		el.toggleClass('is-grips-inline', grips.inlineGrips);

		if (grips.topBand) this.addGridEdgeBand(el, item, 'start');
		this.addGridEdgeBand(el, item, 'end');

		if (grips.topPush) {
			this.addGridPushButton(el, item, 'push-start', 'top');
		}
		if (grips.middlePush) {
			this.addGridPushButton(el, item, 'push-move', 'middle');
		}
		this.addGridPushButton(el, item, 'push-end', 'bottom');
	}

	/** Icône et bulle d'un mini-bouton de bord, selon qu'il pousse ou rétrécit. */
	private dressEdgeButton(button: HTMLElement, edge: 'top' | 'bottom'): void {
		const shrink = this.state.edgeShrink;
		setIcon(button, shrink ? 'chevrons-down-up' : edge === 'top' ? 'chevrons-up' : 'chevrons-down');
		button.toggleClass('is-shrink', shrink);
		const what = edge === 'top'
			? t(shrink ? 'cal.shrinkStart' : 'cal.pushStart')
			: t(shrink ? 'cal.shrinkEnd' : 'cal.pushEnd');
		button.setAttribute('aria-label', t('cal.dragWhat', { what }));
		button.title = t('cal.dragWhat', { what });
	}

	/** Appui bref sur un mini-bouton de bord : tous passent de « pousser » à « rétrécir », ou l'inverse. */
	private toggleEdgeShrink(): void {
		this.state.edgeShrink = !this.state.edgeShrink;
		this.saveState();
		// Sans nouveau rendu : le clic qui suit l'appui doit encore trouver son bouton
		for (const edge of ['top', 'bottom'] as const) {
			this.rootEl.querySelectorAll<HTMLElement>(`.sbm-tcal-tg-push.is-${edge}`).forEach(b => this.dressEdgeButton(b, edge));
		}
		new Notice(t(this.state.edgeShrink ? 'cal.edgeShrinkOn' : 'cal.edgePushOn'), 3000);
	}

	/**
	 * Sélectionne un bloc au doigt : ses poignées deviennent visibles, celles des autres
	 * disparaîssent. La sélection survit aux rendus, donc le bloc reste manipulable après
	 * un glisser ou une poussée.
	 */
	private selectGridItem(key: string, el: HTMLElement): void {
		this.selectedItemKey = key;
		this.rootEl?.querySelectorAll('.sbm-tcal-tg-item.is-selected')
			.forEach(other => { if (other !== el) other.removeClass('is-selected'); });
		el.addClass('is-selected');
	}

	/** Désélectionne le bloc courant (appui ailleurs dans la grille). */
	private clearGridItemSelection(): void {
		if (!this.selectedItemKey) return;
		this.selectedItemKey = null;
		this.rootEl?.querySelectorAll('.sbm-tcal-tg-item.is-selected')
			.forEach(el => el.removeClass('is-selected'));
	}

	/** Bande d'un bord : la tirer change la seule durée du bloc. */
	private addGridEdgeBand(el: HTMLElement, item: TimedItem, edge: 'start' | 'end'): void {
		const band = el.createDiv({ cls: `sbm-tcal-tg-resize is-${edge === 'start' ? 'top' : 'bottom'}` });
		band.addEventListener('pointerdown', (e) =>
			this.onGridItemPointerDown(e, item, el, edge === 'start' ? 'resize-start' : 'resize-end'));
	}

	/** Mini-bouton qui entraîne les voisins. */
	private addGridPushButton(
		el: HTMLElement,
		item: TimedItem,
		mode: GridDragMode,
		place: 'top' | 'middle' | 'bottom'
	): void {
		const push = el.createDiv({ cls: `sbm-tcal-tg-push is-${place}` });
		if (place === 'middle') {
			setIcon(push, 'move-vertical');
			push.setAttribute('aria-label', t('cal.dragWhat', { what: t('cal.pushMove') }));
			push.title = t('cal.dragWhat', { what: t('cal.pushMove') });
		} else this.dressEdgeButton(push, place);
		push.addEventListener('pointerdown', (e) => this.onGridItemPointerDown(e, item, el, mode));
		// Un appui sec sur la poignée ne doit ni ouvrir la fiche ni, au doigt, le menu du bloc
		push.addEventListener('click', (e) => { e.stopPropagation(); e.preventDefault(); });
	}

	/** Place la ligne « maintenant » de la colonne du jour. */
	private updateNowLine(scope: HTMLElement = this.rootEl): void {
		if (!scope) return;
		const line = scope.querySelector<HTMLElement>('.sbm-tcal-tg-now');
		if (!line) return;
		const { startH, endH } = this.gridHours();
		const now = new Date();
		let minutes = now.getHours() * 60 + now.getMinutes();
		// Ligne placée dans la colonne de la veille (journée prolongée après minuit)
		const lineDay = line.closest<HTMLElement>('.sbm-tcal-tg-col')?.dataset.gridDay;
		if (lineDay && lineDay < this.today) minutes += 1440;
		const hh = this.state.hourHeight || DEFAULT_HOUR_HEIGHT;
		const hidden = minutes < startH * 60 || minutes > endH * 60;
		const top = (minutes - startH * 60) / 60 * hh;
		line.toggleClass('is-hidden', hidden);
		line.style.top = `${top}px`;
		// L'heure exacte dans la marge ; l'heure ronde qu'elle recouvrirait s'efface
		const grid = line.closest<HTMLElement>('.sbm-tcal-tg-grid');
		const badge = grid?.querySelector<HTMLElement>('.sbm-tcal-tg-now-badge');
		badge?.toggleClass('is-hidden', hidden);
		badge?.setText(gridClock(minutes));
		if (badge) badge.style.top = `${top}px`;
		grid?.querySelectorAll<HTMLElement>('.sbm-tcal-tg-hour').forEach(label =>
			label.toggleClass('is-covered', !hidden && Math.abs(parseFloat(label.style.top) - top) < 15));
	}

	/** Minute (aimantée) sous le pointeur dans une colonne de la grille. */
	private minuteAt(col: HTMLElement, clientY: number, snap = this.gridSnap(), mode: 'round' | 'floor' = 'round'): number {
		const { startH, endH } = this.gridHours();
		const hh = this.state.hourHeight || DEFAULT_HOUR_HEIGHT;
		const rect = col.getBoundingClientRect();
		const raw = startH * 60 + (clientY - rect.top) / hh * 60;
		const snapped = (mode === 'floor' ? Math.floor(raw / snap) : Math.round(raw / snap)) * snap;
		return Math.max(startH * 60, Math.min(endH * 60, snapped));
	}

	/* ----- Glisser un élément de la grille (déplacer / redimensionner) ----- */

	private onGridItemPointerDown(e: PointerEvent, item: TimedItem, el: HTMLElement, mode: GridDragMode): void {
		e.stopPropagation();
		if (e.button !== 0 || this.gridDrag || this.drag) return;
		this.hidePeek();
		const col = el.parentElement as HTMLElement;
		const grabbed = this.minuteAt(col, e.clientY, 1);
		this.gridDrag = {
			item, el, mode,
			pointerId: e.pointerId,
			pointerType: e.pointerType,
			startX: e.clientX,
			startY: e.clientY,
			lastX: e.clientX,
			lastY: e.clientY,
			grabOffset: Math.max(0, grabbed - item.start),
			edgeOffset: (movesStartEdge(mode) ? item.start : item.end) - grabbed,
			invert: e.shiftKey,
			pressedAt: e.timeStamp,
			travel: 0,
			dayItems: this.timedItemsFor(item.day),
			shifts: [],
			shiftedEls: new Map(),
			active: false,
			viewLeft: this.viewLeft(),
			trail: [{ x: e.clientX, y: e.clientY, t: e.timeStamp }],
			doc: el.doc
		};
		if (e.pointerType !== 'mouse') {
			if (mode === 'move') {
				// Corps du bloc : appui long pour saisir, sinon la grille défile normalement
				this.gridDrag.holdTimer = window.setTimeout(() => {
					const d = this.gridDrag;
					if (!d || d.active) return;
					// Le panneau a bougé pendant l'appui : c'est un balayage de la barre latérale
					if (viewShifted(d.viewLeft, this.viewLeft())) this.cancelGridDrag();
					else this.startGridDrag();
				}, TOUCH_HOLD_MS);
			} else {
				// Poignée : cible explicite et déjà visible, la prise est immédiate
				this.startGridDrag();
			}
		}
		const doc = this.gridDrag.doc;
		doc.addEventListener('pointermove', this.onGridPointerMove, { passive: false });
		doc.addEventListener('pointerup', this.onGridPointerUp);
		doc.addEventListener('pointercancel', this.onGridPointerCancel);
		doc.addEventListener('keydown', this.onGridShift);
		doc.addEventListener('keyup', this.onGridShift);
		doc.addEventListener('keydown', this.onGridKey, true);
		doc.addEventListener('touchmove', this.onGridTouchMove, { passive: false });
	}

	private onGridTouchMove = (e: TouchEvent): void => {
		if (this.gridDrag?.active || this.gridSelection?.moved) e.preventDefault();
	};

	private startGridDrag(): void {
		const d = this.gridDrag;
		if (!d) return;
		d.active = true;
		d.el.addClass('is-grid-source');
		this.rootEl.addClass('is-grid-dragging');
		d.doc.body.addClass('sbm-tcal-dragging');
		const preview = d.el.cloneNode(true) as HTMLElement;
		preview.removeClass('is-grid-source', 'is-landed');
		preview.addClass('is-preview');
		// L'aperçu ne porte aucune poignée
		preview.querySelectorAll('.sbm-tcal-tg-resize, .sbm-tcal-tg-push').forEach(h => h.remove());
		const label = preview.createDiv({ cls: 'sbm-tcal-tg-preview-label' });
		label.setText('');
		d.preview = preview;
		if (navigator.vibrate && d.pointerType === 'touch') {
			try { navigator.vibrate(12); } catch { /* ignore */ }
		}
		this.updateGridDrag();
	}

	private onGridPointerMove = (e: PointerEvent): void => {
		const d = this.gridDrag;
		if (!d || e.pointerId !== d.pointerId) return;
		d.invert = e.shiftKey;
		d.lastX = e.clientX;
		d.lastY = e.clientY;
		pushSample(d.trail, { x: e.clientX, y: e.clientY, t: e.timeStamp });
		const dist = Math.hypot(e.clientX - d.startX, e.clientY - d.startY);
		d.travel = Math.max(d.travel, dist);
		if (!d.active) {
			if (d.pointerType === 'mouse') {
				if (dist > 4) this.startGridDrag();
			} else if (dist > TOUCH_SLOP_PX) {
				this.cancelGridDrag();
			}
			return;
		}
		e.preventDefault();
		// Au doigt, le panneau qui glisse veut dire qu'Obsidian referme la barre latérale
		if (d.pointerType !== 'mouse' && viewShifted(d.viewLeft, this.viewLeft())) {
			this.cancelGridDrag();
			return;
		}
		this.updateGridDrag();
		this.autoScrollGrid();
	};

	private updateGridDrag(): void {
		const d = this.gridDrag;
		if (!d?.active || !d.preview) return;
		const { startH, endH } = this.gridHours();
		const hh = this.state.hourHeight || DEFAULT_HOUR_HEIGHT;
		const sourceCol = d.el.parentElement as HTMLElement;
		let col = sourceCol;
		if (d.mode === 'move') {
			const under = d.doc.elementFromPoint(d.lastX, d.lastY) as HTMLElement | null;
			// Tâche horodatée lâchée dans le bandeau « Journée » : elle y perd son heure
			const cell = d.item.entry?.statusChar !== undefined
				? under?.closest<HTMLElement>('.sbm-tcal-tg-allday-cell') ?? null
				: null;
			this.setGridDropCell(d, 'allDayTarget', cell && this.rootEl.contains(cell) ? cell : null);
			// Jour du ruban : le bloc y passe en gardant ses heures
			const dayCell = d.allDayTarget || d.item.plan
				? null
				: under?.closest<HTMLElement>(GRID_DAY_TARGETS) ?? this.stripPillAt(d);
			this.setGridDropCell(d, 'dayTarget', dayCell?.dataset.dropDate && this.rootEl.contains(dayCell) ? dayCell : null);
			if (d.allDayTarget) return;
			const found = d.dayTarget ? null : under?.closest<HTMLElement>('.sbm-tcal-tg-col');
			if (found && this.rootEl.contains(found)) col = found;
		}
		// Au-dessus du ruban, l'aperçu reste à sa place et annonce le jour visé
		const day: string = d.dayTarget?.dataset.dropDate ?? col.dataset.gridDay ?? d.item.day;
		const snap = this.gridSnap();
		const duration = d.item.end - d.item.start;
		const edgeAt = (from: number): number => {
			const raw = this.minuteAt(col, d.lastY, 1) + d.edgeOffset;
			return raw === from ? from : Math.max(startH * 60, Math.min(endH * 60, Math.round(raw / snap) * snap));
		};
		let start = d.item.start;
		let end = d.item.end;
		if (d.dayTarget) {
			// Heures inchangées : seul le jour change
		} else if (isMoveMode(d.mode)) {
			const pointer = this.minuteAt(col, d.lastY, 1);
			start = Math.round((pointer - d.grabOffset) / snap) * snap;
			const horizon = this.gridHorizon();
			start = Math.max(0, Math.min(horizon - Math.min(duration, horizon), start));
			end = start + duration;
		} else if (movesStartEdge(d.mode)) {
			// Bord haut : la fin ne bouge pas
			start = Math.max(0, Math.min(d.item.end - snap, edgeAt(d.item.start)));
		} else {
			end = Math.max(d.item.start + snap, edgeAt(d.item.end));
		}
		d.targetDay = day;
		d.targetStart = start;
		d.targetEnd = end;
		this.updatePushPreview(d, start, end);

		if (d.preview.parentElement !== col) col.appendChild(d.preview);
		const top = Math.max(startH * 60, start);
		const bottom = Math.min(endH * 60, Math.max(top + GRID_MIN_SPAN, end));
		d.preview.style.top = `${(top - startH * 60) / 60 * hh + 1}px`;
		d.preview.style.height = `${Math.max(18, (bottom - top) / 60 * hh - 2)}px`;
		d.preview.style.removeProperty('left');
		d.preview.style.removeProperty('width');
		const label = d.preview.querySelector('.sbm-tcal-tg-preview-label');
		const dayLabel = day !== d.item.day ? ` · ${CalendarDate.format(day, { weekday: 'short', day: 'numeric' })}` : '';
		const showEnd = !(d.item.point && isMoveMode(d.mode));
		const time = d.preview.querySelector('.sbm-tcal-tg-item-time');
		time?.setText(gridTimeLabel(start, showEnd ? end : null));
		label?.setText(`${gridClock(start)}${showEnd ? ` – ${gridClock(end)}` : ''}${dayLabel}`);
	}

	/** Un bloc déjà à cheval sur plusieurs jours ne peut pas être poussé : il fait mur. */
	private pushBlocksOf(items: TimedItem[]): PushBlock[] {
		return items.map(i => ({
			key: i.key,
			start: i.start,
			end: i.end,
			movable: !(i.clippedStart || (i.kind === 'event' && i.clippedEnd)),
			point: i.point
		}));
	}

	/** Positionne un bloc de la grille aux minutes données (mêmes bornes et marges que le rendu). */
	private placeGridItemEl(el: HTMLElement, start: number, end: number): void {
		const { startH, endH } = this.gridHours();
		const hh = this.state.hourHeight || DEFAULT_HOUR_HEIGHT;
		const rangeStart = startH * 60;
		const rangeEnd = endH * 60;
		const top = Math.max(rangeStart, Math.min(start, rangeEnd - GRID_MIN_SPAN));
		const bottom = Math.max(top + GRID_MIN_SPAN, Math.min(end, rangeEnd));
		el.style.top = `${(top - rangeStart) / 60 * hh + 1}px`;
		el.style.height = `${Math.max(18, (bottom - top) / 60 * hh - 2)}px`;
	}

	/**
	 * Modes « pousser » : recalcule les voisins à décaler et les montre tout de suite à leur
	 * nouvelle place. Le calcul repart des positions d'origine, donc revenir en arrière pendant
	 * le glisser remet les voisins exactement où ils étaient.
	 */
	private updatePushPreview(d: GridDrag, start: number, end: number): void {
		const direction = pushDirectionOf(d.mode);
		if (!direction && d.mode !== 'push-move') return;

		const blocks = this.pushBlocksOf(d.dayItems);
		const bounds = { min: 0, max: this.gridHorizon() };
		d.shifts = direction
			// Mini-bouton d'un bord : il pousse tous les blocs touchés, ou rétrécit le voisin, selon son mode
			? (this.state.edgeShrink !== d.invert
				? resolveEdgeShrink(blocks, d.item.key, direction === 'up' ? start : end, direction, bounds, this.gridSnap())
				: resolveEdgePush(blocks, d.item.key, direction === 'up' ? start : end, direction, bounds))
			// Mini-bouton du milieu : le bloc entier pousse devant lui, à durée constante
			: resolveMovePush(blocks, d.item.key, start, end, bounds);

		const col = d.el.parentElement;
		const shifted = new Set<HTMLElement>();
		for (const shift of d.shifts) {
			const target = col?.querySelector<HTMLElement>(`.sbm-tcal-tg-item[data-key="${CSS.escape(shift.key)}"]`);
			if (!target) continue;
			const time = target.querySelector<HTMLElement>('.sbm-tcal-tg-item-time');
			if (!d.shiftedEls.has(target)) {
				d.shiftedEls.set(target, {
					top: target.style.top,
					height: target.style.height,
					time: time?.textContent ?? '',
					short: target.hasClass('is-short')
				});
			}
			target.addClass('is-pushed');
			this.placeGridItemEl(target, shift.start, shift.end);
			// Un voisin rétréci passe sur une ligne, sinon son heure sortirait du bloc
			target.toggleClass('is-short', parseFloat(target.style.height) < GRID_TWO_LINES_PX);
			const item = d.dayItems.find(i => i.key === shift.key);
			if (item) time?.setText(gridTimeLabel(shift.start, this.shiftedEnd(item, shift)));
			shifted.add(target);
		}

		// Voisins qui ne sont plus poussés : retour à leur place d'origine
		for (const [el, style] of d.shiftedEls) {
			if (!shifted.has(el)) this.restoreShiftedEl(el, style);
		}
	}

	/** Fin d'un voisin poussé, telle qu'elle sera enregistrée : une entrée sans durée le reste. */
	private shiftedEnd(item: TimedItem, shift: PushShift): number | null {
		if (!item.entry) return shift.end;
		if (item.entry.end === null) return null;
		return item.point ? shift.start : Math.min(this.gridHorizon(), shift.end);
	}

	private restoreShiftedEl(el: HTMLElement, style: { top: string; height: string; time: string; short: boolean }): void {
		el.style.top = style.top;
		el.style.height = style.height;
		el.toggleClass('is-short', style.short);
		el.querySelector<HTMLElement>('.sbm-tcal-tg-item-time')?.setText(style.time);
		el.removeClass('is-pushed');
	}

	/** Remet les voisins poussés à leur place (fin ou annulation du glisser). */
	private resetPushPreview(d: GridDrag): void {
		for (const [el, style] of d.shiftedEls) this.restoreShiftedEl(el, style);
		d.shiftedEls.clear();
	}

	private autoScrollGrid(): void {
		const d = this.gridDrag;
		if (!d) return;
		if (d.mode === 'move') this.autoScrollStrip(d);
		// Au-dessus de la grille (bandeau « Journée », ruban), la grille ne défile pas
		this.autoScrollGridFor(d, () => this.gridDrag === d && d.active && !d.allDayTarget && !d.dayTarget && !this.isOverStrip(d), () => this.updateGridDrag());
	}

	/** Le pointeur est-il dans la hauteur du ruban des jours ? */
	private isOverStrip(d: { lastY: number }): boolean {
		const strip = this.stripEl;
		if (!strip?.isConnected) return false;
		const rect = strip.getBoundingClientRect();
		return d.lastY >= rect.top && d.lastY <= rect.bottom;
	}

	/**
	 * Pastille du ruban à l'aplomb du pointeur, quand il est dans la hauteur du ruban : un lâcher
	 * dans l'espace entre deux pastilles vise quand même un jour, au lieu du haut de la grille.
	 */
	private stripPillAt(d: { lastX: number; lastY: number }): HTMLElement | null {
		const strip = this.stripEl;
		if (!strip || !this.isOverStrip(d)) return null;
		const rect = strip.getBoundingClientRect();
		if (d.lastX < rect.left || d.lastX > rect.right) return null;
		let best: HTMLElement | null = null;
		let bestDist = Infinity;
		for (const pill of Array.from(strip.children) as HTMLElement[]) {
			const r = pill.getBoundingClientRect();
			if (r.right < rect.left || r.left > rect.right) continue;
			const dist = d.lastX < r.left ? r.left - d.lastX : d.lastX > r.right ? d.lastX - r.right : 0;
			if (dist < bestDist) {
				best = pill;
				bestDist = dist;
			}
		}
		return best;
	}

	/**
	 * Fait défiler le ruban tant que le bloc glissé reste près de l'un de ses bords, pour viser
	 * un jour qui n'est pas encore visible. La zone est étroite : la pastille du bord reste visable.
	 */
	private autoScrollStrip(d: GridDrag): void {
		if (d.stripScrollRaf) return;
		const win = this.viewWin();
		const step = () => {
			d.stripScrollRaf = undefined;
			const strip = this.stripEl;
			if (this.gridDrag !== d || !d.active || !strip?.isConnected || !this.isOverStrip(d)) return;
			const rect = strip.getBoundingClientRect();
			const dx = edgeScrollDelta(d.lastX, rect.left, rect.right, 18);
			if (dx === 0) return;
			strip.scrollLeft += dx;
			this.updateGridDrag();
			d.stripScrollRaf = win.requestAnimationFrame(step);
		};
		d.stripScrollRaf = win.requestAnimationFrame(step);
	}

	/**
	 * Cible d'un bloc glissé hors de la grille, surlignée. Au-dessus du bandeau « Journée »,
	 * l'aperçu horaire est masqué ; au-dessus du ruban, il reste à sa place et annonce le jour.
	 */
	private setGridDropCell(d: GridDrag, kind: 'allDayTarget' | 'dayTarget', cell: HTMLElement | null): void {
		if (d[kind] === cell) return;
		d[kind]?.removeClass('is-drop-target');
		d[kind] = cell;
		cell?.addClass('is-drop-target');
		if (d.preview) d.preview.style.display = d.allDayTarget ? 'none' : '';
	}

	/**
	 * Fait défiler la grille tant que le pointeur reste près d'un bord (glisser d'un bloc ou
	 * tracé d'un créneau).
	 */
	private autoScrollGridFor(
		state: { lastY: number; scrollRaf?: number },
		isActive: () => boolean,
		onScroll: () => void
	): void {
		if (state.scrollRaf) return;
		const win = this.viewWin();
		const step = () => {
			state.scrollRaf = undefined;
			if (!isActive()) return;
			const scroller = this.rootEl.querySelector<HTMLElement>('.sbm-tcal-tg-scroll');
			if (!scroller) return;
			const rect = scroller.getBoundingClientRect();
			const edge = 40;
			let dy = 0;
			if (state.lastY < rect.top + edge) dy = -Math.ceil((rect.top + edge - state.lastY) / 3);
			else if (state.lastY > rect.bottom - edge) dy = Math.ceil((state.lastY - (rect.bottom - edge)) / 3);
			if (dy !== 0) {
				scroller.scrollTop += dy;
				onScroll();
				state.scrollRaf = win.requestAnimationFrame(step);
			}
		};
		state.scrollRaf = win.requestAnimationFrame(step);
	}

	/**
	 * Document qui contient le calendrier. Ce n'est pas toujours le `document` global : sur
	 * téléphone avec l'interface native d'Obsidian (1.16+), la barre latérale vit dans sa propre
	 * web view, et sur ordinateur une vue peut être dans une fenêtre détachée. Les gestes doivent
	 * écouter ce document-là, sinon `pointermove` / `pointerup` n'arrivent jamais.
	 */
	private viewDoc(): Document {
		return this.rootEl?.doc ?? this.containerEl.doc ?? activeDocument;
	}

	private viewWin(): Window {
		return this.viewDoc().defaultView ?? window;
	}

	/** Position horizontale du panneau du calendrier (elle change quand la barre latérale glisse). */
	private viewLeft(): number {
		return this.rootEl?.getBoundingClientRect().left ?? 0;
	}

	/**
	 * Au doigt, un relâcher qui ne doit rien déposer : le panneau a glissé (la barre latérale se
	 * referme) ou le doigt partait en plein balayage horizontal.
	 */
	private isAccidentalTouchDrop(d: { pointerType: string; viewLeft: number; trail: PointerSample[] }, e: PointerEvent): boolean {
		if (d.pointerType === 'mouse') return false;
		if (viewShifted(d.viewLeft, this.viewLeft())) return true;
		pushSample(d.trail, { x: e.clientX, y: e.clientY, t: e.timeStamp });
		if (!isFlingRelease(d.trail, e.timeStamp)) return false;
		new Notice(t('cal.swipeCancelled'), 2000);
		return true;
	}

	private onGridPointerUp = (e: PointerEvent): void => {
		const d = this.gridDrag;
		if (!d || e.pointerId !== d.pointerId) return;
		const wasActive = d.active;
		const { item, el, mode, targetDay, targetStart, targetEnd, dayItems } = d;
		const shifts = [...d.shifts];
		const allDayDate = d.allDayTarget?.dataset.dropDate;
		const otherDay = d.dayTarget?.dataset.dropDate;
		if (wasActive && this.isAccidentalTouchDrop(d, e)) {
			this.cancelGridDrag();
			return;
		}
		this.cleanupGridDrag();
		if (mode !== 'move' && isGripTap(wasActive, d.pointerType === 'mouse', d.travel, e.timeStamp - d.pressedAt)) {
			if (pushDirectionOf(mode)) this.toggleEdgeShrink();
			if (this.pendingRender) this.renderPreservingScroll();
			return;
		}
		if (!wasActive) return;
		this.suppressClickUntil = Date.now() + 250;
		if (allDayDate && item.entry) {
			void this.unscheduleEntry(item.entry, allDayDate);
			return;
		}
		if (otherDay) {
			void this.moveGridItemToDay(item, otherDay);
			return;
		}
		// Au doigt, l'appui long sert à déplacer, pas à modifier : la fiche s'ouvre par le menu
		// du bloc, qu'un appui simple affiche.
		if (targetDay === undefined || targetStart === undefined || targetEnd === undefined) {
			if (this.pendingRender) this.renderPreservingScroll();
			return;
		}
		void (async () => {
			const entries: EntryMove[] = [];
			const saves: Array<Promise<void>> = [];
			if (item.entry) {
				const entry = item.entry;
				// Une entrée ponctuelle déplacée reste ponctuelle ; redimensionnée, elle reçoit une heure de fin
				const end = mode === 'move' && entry.end === null ? null : Math.min(this.gridHorizon(), targetEnd);
				entries.push({ entry, day: targetDay, start: targetStart, end: end === targetStart ? null : end });
			}
			// Les voisins poussés suivent dans le même mouvement
			for (const shift of shifts) {
				const target = dayItems.find(i => i.key === shift.key);
				if (target?.entry) {
					entries.push({ entry: target.entry, day: targetDay, start: shift.start, end: this.shiftedEnd(target, shift) });
				} else if (target?.event) {
					saves.push(this.moveEventTo(target.event, targetDay, shift.start, shift.end));
				}
			}
			saves.push(this.moveEntries(entries));
			if (item.event) saves.push(this.moveEventTo(item.event, targetDay, targetStart, targetEnd));
			else if (item.plan) saves.push(this.movePlanBlock(item, el, targetDay, targetStart, targetEnd));
			await Promise.all(saves);
			if (this.pendingRender) this.renderUnlessBusy();
		})();
	};

	/**
	 * Bloc lâché sur un jour du ruban : il change de jour, heures et durée conservées. Le
	 * décalage part du jour de la colonne, donc un bloc montré sous minuit (début du lendemain)
	 * garde la même place visuelle dans la colonne d'arrivée.
	 */
	private async moveGridItemToDay(item: TimedItem, day: string): Promise<void> {
		const delta = CalendarDate.diffDays(item.day, day);
		if (delta !== 0) {
			if (item.entry) {
				const entry = item.entry;
				await this.moveEntry(entry, CalendarDate.addDays(entry.date, delta), entry.start, entry.end);
			} else if (item.event) {
				await this.moveEvent(item.event, delta);
			}
		}
		if (this.pendingRender) this.renderUnlessBusy();
	}

	private onGridPointerCancel = (): void => this.cancelGridDrag();

	/** Maj enfoncée ou relâchée sans bouger la souris : l'aperçu suit tout de suite. */
	private onGridShift = (e: KeyboardEvent): void => {
		if (e.key !== 'Shift' || !this.gridDrag) return;
		this.gridDrag.invert = e.type === 'keydown';
		this.updateGridDrag();
	};

	private onGridKey = (e: KeyboardEvent): void => {
		if (e.key !== 'Escape') return;
		if (this.gridDrag || this.gridSelection) {
			e.preventDefault();
			e.stopPropagation();
			this.cancelGridDrag();
			this.clearGridSelection();
		}
	};

	private cancelGridDrag(): void {
		if (!this.gridDrag) return;
		const wasActive = this.gridDrag.active;
		this.cleanupGridDrag();
		if (wasActive) this.suppressClickUntil = Date.now() + 250;
		if (this.pendingRender) this.renderPreservingScroll();
	}

	private cleanupGridDrag(): void {
		const d = this.gridDrag;
		if (!d) return;
		if (d.holdTimer) window.clearTimeout(d.holdTimer);
		if (d.scrollRaf) (d.doc.defaultView ?? window).cancelAnimationFrame(d.scrollRaf);
		if (d.stripScrollRaf) (d.doc.defaultView ?? window).cancelAnimationFrame(d.stripScrollRaf);
		// Les voisins reprennent leur place : le rendu qui suit les repositionnera selon les données
		this.resetPushPreview(d);
		d.allDayTarget?.removeClass('is-drop-target');
		d.dayTarget?.removeClass('is-drop-target');
		d.preview?.remove();
		d.el.removeClass('is-grid-source');
		this.rootEl?.removeClass('is-grid-dragging');
		d.doc.body.removeClass('sbm-tcal-dragging');
		d.doc.removeEventListener('pointermove', this.onGridPointerMove);
		d.doc.removeEventListener('pointerup', this.onGridPointerUp);
		d.doc.removeEventListener('pointercancel', this.onGridPointerCancel);
		d.doc.removeEventListener('keydown', this.onGridKey, true);
		d.doc.removeEventListener('keydown', this.onGridShift);
		d.doc.removeEventListener('keyup', this.onGridShift);
		d.doc.removeEventListener('touchmove', this.onGridTouchMove);
		this.gridDrag = null;
	}

	/** Événement « journée » d'un seul jour : lâché dans la grille, il peut recevoir une heure. */
	private isOneDayEvent(ev: GoogleCalendarEvent): boolean {
		const span = ev.start?.dateTime ? null : eventDaySpan(ev);
		return span !== null && span.first === span.last;
	}

	/** Déplace un événement Google à un jour et une heure donnés (optimiste). */
	private async moveEventTo(ev: GoogleCalendarEvent, day: string, start: number, end: number): Promise<void> {
		const startDate = CalendarDate.fromISO(day);
		startDate.setHours(Math.floor(start / 60), start % 60, 0, 0);
		const endDate = CalendarDate.fromISO(day);
		endDate.setHours(0, 0, 0, 0);
		endDate.setMinutes(end);
		const previous = { start: ev.start, end: ev.end, allDay: ev.allDay };
		const newStart = toLocalIsoWithOffset(startDate);
		const newEnd = toLocalIsoWithOffset(endDate);
		if (ev.start.dateTime && newStart === toLocalIsoWithOffset(new Date(ev.start.dateTime)) && ev.end?.dateTime && newEnd === toLocalIsoWithOffset(new Date(ev.end.dateTime))) return;
		// Sans `date` : un événement « journée » reçoit une heure
		ev.start = { dateTime: newStart, timeZone: ev.start.timeZone };
		ev.end = { dateTime: newEnd, timeZone: ev.end?.timeZone };
		ev.allDay = false;
		this.flash = { key: eventKey(ev), until: Date.now() + 900 };
		this.renderPreservingScroll();
		const s = localParts(newStart);
		const e = localParts(newEnd);
		try {
			const send = this.eventMoves.then(() => GoogleCalendarService.updateEvent(this.plugin.settings, ev.id, {
				calendarId: ev.calendarId,
				startDate: s.date,
				startTime: s.time,
				endDate: e.date,
				endTime: e.time
			}));
			this.eventMoves = send.catch(() => undefined);
			await send;
			new Notice(`📅 ${ev.summary} → ${CalendarDate.relativeLabel(s.date, this.today)} ${s.time}`, 2500);
		} catch (err) {
			Object.assign(ev, previous);
			new Notice(t('cal.moveEventFailed', { message: err instanceof Error ? err.message : String(err) }));
			this.renderPreservingScroll();
		}
	}

	/* ----- Sélection d'un créneau vide pour créer ----- */

	private onSelectContextMenu(e: MouseEvent): void {
		if (this.gridSelection && this.gridSelection.pointerType !== 'mouse') e.preventDefault();
	}

	private onGridPointerDown(e: PointerEvent, col: HTMLElement, day: string): void {
		if (e.button !== 0 || this.drag || this.gridDrag) return;
		if ((e.target as HTMLElement).closest('.sbm-tcal-tg-item, .sbm-tcal-chip, .sbm-tcal-tg-plan-more')) return;
		this.startGridSelection(e, col, day, this.minuteAt(col, e.clientY, this.gridSnap(), 'floor'), false);
	}

	/**
	 * Marge des heures : même geste que sur un créneau vide. En semaine, le créneau commence sur
	 * aujourd'hui (sinon le jour choisi, sinon le premier) puis suit la colonne sous le pointeur.
	 */
	private onGutterPointerDown(e: PointerEvent, grid: HTMLElement): void {
		if (e.button !== 0 || this.drag || this.gridDrag) return;
		const cols = Array.from(grid.querySelectorAll<HTMLElement>('.sbm-tcal-tg-col'));
		const colOf = (day: string) => cols.find(c => c.dataset.gridDay === day);
		const col = colOf(this.gridNow().day) ?? colOf(this.state.anchor) ?? cols[0];
		if (!col?.dataset.gridDay) return;
		// Arrondi, pas plancher : le libellé est centré sur son trait, le toucher donne cette heure
		const snap = this.gridSnap();
		const anchor = Math.min(this.minuteAt(col, e.clientY, snap), this.gridHours().endH * 60 - snap);
		this.startGridSelection(e, col, col.dataset.gridDay, anchor, true);
	}

	private startGridSelection(e: PointerEvent, col: HTMLElement, day: string, anchor: number, fromGutter: boolean): void {
		this.clearGridSelection();
		this.clearGridItemSelection();
		const sel: GridSelection = {
			day, col,
			pointerId: e.pointerId,
			pointerType: e.pointerType,
			anchor,
			current: anchor,
			startX: e.clientX,
			startY: e.clientY,
			lastY: e.clientY,
			moved: false,
			extended: false,
			fromGutter,
			viewLeft: this.viewLeft(),
			doc: col.doc
		};
		this.gridSelection = sel;
		const doc = sel.doc;
		if (e.pointerType !== 'mouse') {
			// Au doigt : une touche simple crée au créneau touché ; un appui long commence une
			// sélection que le glisser étire (la grille cesse alors de défiler).
			sel.holdTimer = window.setTimeout(() => this.startTouchSelection(sel), TOUCH_HOLD_MS);
			doc.addEventListener('touchmove', this.onGridTouchMove, { passive: false });
		}
		doc.addEventListener('pointermove', this.onSelectMove, { passive: false });
		doc.addEventListener('pointerup', this.onSelectUp);
		doc.addEventListener('pointercancel', this.onSelectCancel);
		doc.addEventListener('keydown', this.onGridKey, true);
	}

	/** Le créneau se trace : les blocs qu'il traverse ne réagissent plus au survol. */
	private beginSelecting(): void {
		this.hidePeek();
		this.rootEl.addClass('is-selecting');
	}

	/** Appui long sur un créneau vide : la sélection suit désormais le doigt. */
	private startTouchSelection(sel: GridSelection): void {
		sel.holdTimer = undefined;
		if (this.gridSelection !== sel || sel.moved) return;
		if (viewShifted(sel.viewLeft, this.viewLeft())) {
			this.clearGridSelection();
			return;
		}
		sel.moved = true;
		this.beginSelecting();
		this.drawSelection();
		sel.box?.addClass('is-touch-selecting');
		if (navigator.vibrate) {
			try { navigator.vibrate(12); } catch { /* ignore */ }
		}
	}

	private onSelectMove = (e: PointerEvent): void => {
		const sel = this.gridSelection;
		if (!sel || e.pointerId !== sel.pointerId || sel.box?.dataset.locked) return;
		sel.lastY = e.clientY;
		if (!sel.moved) {
			if (sel.pointerType !== 'mouse') {
				// Avant la fin de l'appui long, bouger le doigt fait défiler la grille (ou balaie
				// la barre latérale) : pas de création
				if (Math.hypot(e.clientX - sel.startX, e.clientY - sel.startY) > TOUCH_SLOP_PX) this.clearGridSelection();
				return;
			}
			// Depuis la marge, aller de côté choisit le jour : ce mouvement compte aussi
			const dist = sel.fromGutter ? Math.hypot(e.clientX - sel.startX, e.clientY - sel.startY) : Math.abs(e.clientY - sel.startY);
			if (dist < 6) return;
			sel.moved = true;
			this.beginSelecting();
		}
		e.preventDefault();
		if (sel.pointerType !== 'mouse' && viewShifted(sel.viewLeft, this.viewLeft())) {
			this.clearGridSelection();
			return;
		}
		if (sel.fromGutter) this.followSelectionColumn(sel, e.clientX);
		this.updateSelectionFromPointer(sel);
		this.autoScrollGridFor(sel, () => this.gridSelection === sel && !sel.box?.dataset.locked,
			() => this.updateSelectionFromPointer(sel));
	};

	/** Créneau parti de la marge : il passe dans la colonne du jour sous le pointeur. */
	private followSelectionColumn(sel: GridSelection, clientX: number): void {
		const cols = Array.from(sel.col.parentElement?.querySelectorAll<HTMLElement>('.sbm-tcal-tg-col') ?? []);
		const col = cols.find(c => {
			const rect = c.getBoundingClientRect();
			return clientX >= rect.left && clientX < rect.right;
		});
		if (!col?.dataset.gridDay || col === sel.col) return;
		sel.col = col;
		sel.day = col.dataset.gridDay;
		if (sel.box) col.appendChild(sel.box);
	}

	private updateSelectionFromPointer(sel: GridSelection): void {
		sel.current = this.minuteAt(sel.col, sel.lastY);
		if (sel.current !== sel.anchor) sel.extended = true;
		this.drawSelection();
	}

	private onSelectUp = (e: PointerEvent): void => {
		const sel = this.gridSelection;
		if (!sel || e.pointerId !== sel.pointerId || sel.box?.dataset.locked) return;
		if (sel.holdTimer) {
			window.clearTimeout(sel.holdTimer);
			sel.holdTimer = undefined;
		}
		if (sel.pointerType !== 'mouse' && viewShifted(sel.viewLeft, this.viewLeft())) {
			this.clearGridSelection();
			return;
		}
		this.detachSelectListeners(sel.doc);
		this.rootEl.removeClass('is-selecting');
		if (sel.scrollRaf) (sel.doc.defaultView ?? window).cancelAnimationFrame(sel.scrollRaf);
		sel.scrollRaf = undefined;
		// Souris : tout glisser trace un créneau. Doigt ou marge : seulement si le créneau a été étiré.
		const ranged = sel.pointerType === 'mouse' && !sel.fromGutter ? sel.moved : sel.extended;
		let start: number;
		let end: number;
		if (ranged) {
			({ start, end } = selectionRange(sel.anchor, sel.current, this.gridSnap(), sel.fromGutter));
			end = Math.min(this.gridHorizon(), end);
		} else {
			start = sel.anchor;
			end = Math.min(this.gridHorizon(), start + this.entryDuration());
		}
		sel.anchor = start;
		sel.current = end;
		this.drawSelection();
		if (sel.box) sel.box.dataset.locked = '1';
		if (sel.pointerType !== 'mouse') this.suppressClickUntil = Date.now() + 250;
		this.openCreateMenu(e, sel.day, start, end, ranged);
	};

	private onSelectCancel = (): void => this.clearGridSelection();

	private detachSelectListeners(doc: Document): void {
		doc.removeEventListener('pointermove', this.onSelectMove);
		doc.removeEventListener('pointerup', this.onSelectUp);
		doc.removeEventListener('pointercancel', this.onSelectCancel);
		if (this.gridDrag?.doc !== doc) {
			doc.removeEventListener('keydown', this.onGridKey, true);
			doc.removeEventListener('touchmove', this.onGridTouchMove);
		}
	}

	private drawSelection(): void {
		const sel = this.gridSelection;
		if (!sel) return;
		const { startH } = this.gridHours();
		const hh = this.state.hourHeight || DEFAULT_HOUR_HEIGHT;
		const { start, end: rawEnd } = selectionRange(sel.anchor, sel.current, this.gridSnap(), sel.fromGutter);
		const end = Math.min(this.gridHorizon(), rawEnd);
		if (!sel.box) sel.box = sel.col.createDiv({ cls: 'sbm-tcal-tg-selection' });
		sel.box.style.top = `${(start - startH * 60) / 60 * hh}px`;
		sel.box.style.height = `${(end - start) / 60 * hh}px`;
		sel.box.setText(`${gridClock(start)} – ${gridClock(end)}`);
	}

	private clearGridSelection(): void {
		const sel = this.gridSelection;
		if (!sel) return;
		if (sel.holdTimer) window.clearTimeout(sel.holdTimer);
		if (sel.scrollRaf) (sel.doc.defaultView ?? window).cancelAnimationFrame(sel.scrollRaf);
		sel.box?.remove();
		this.rootEl.removeClass('is-selecting');
		this.gridSelection = null;
		this.detachSelectListeners(sel.doc);
		if (this.pendingRender) this.scheduleRender();
	}

	/** Menu de création sur un créneau : entrée de note quotidienne, événement Google ou tâche. */
	private openCreateMenu(e: MouseEvent, day: string, start: number, end: number, explicitEnd: boolean): void {
		const entriesOn = this.plugin.settings.dailyEntriesEnabled !== false;
		const menu = new Menu();
		const label = `${gridClock(start)} – ${gridClock(end)}`;
		// Entrée de la note quotidienne : après minuit, c'est encore la soirée de cette colonne
		const slot = daySlot(day, start, explicitEnd ? end : null);
		const entryDraft = { date: slot.day, start: slot.start, end: slot.end };
		if (entriesOn) {
			menu.addItem(i => i.setTitle(t('cal.slotEntry', { label })).setIcon('clock').onClick(() =>
				this.openEntryModal(undefined, entryDraft)));
			// Tâche à l'heure du créneau : une case à cocher dans la note quotidienne, lue comme
			// entrée horodatée (sinon elle ne s'afficherait pas à son heure)
			if (this.plugin.settings.dailyEntriesIncludeTasks !== false) {
				menu.addItem(i => i.setTitle(t('cal.slotTimedTask', { label })).setIcon('alarm-clock-check').onClick(() =>
					this.openEntryModal(undefined, { ...entryDraft, task: true })));
			}
		}
		if (this.googleReady()) {
			menu.addItem(i => i.setTitle(t('cal.slotEvent', { label })).setIcon('calendar-plus').onClick(() =>
				this.openEventModalAt(day, start, end)));
		}
		// Une tâche sans heure se crée avec le « + » du jour ; ici, seulement si rien d'autre n'est possible
		if (!entriesOn && !this.googleReady()) {
			menu.addItem(i => i.setTitle(t('cal.slotTaskDay')).setIcon('check-square').onClick(() => this.promptNewTask(day)));
		}
		menu.onHide(() => window.setTimeout(() => this.clearGridSelection(), 0));
		menu.showAtPosition({ x: e.clientX, y: e.clientY });
	}

	/* ======================================================================
	   Vue Agenda (large) et liste du mode compact
	   ====================================================================== */

	/**
	 * Agenda à défilement continu : une fenêtre de jours qui s'agrandit vers le haut ou vers le bas
	 * quand on approche d'un bord, sans saut visible. Les flèches font glisser d'une semaine.
	 */
	private renderAgenda(
		container: HTMLElement,
		buckets: Map<string, ObsidianTask[]>,
		dayCount: number,
		variant: 'row' | 'card',
		startDate?: string
	): void {
		const list = container.createDiv({ cls: 'sbm-tcal-agenda' });
		list.dataset.scrollId = 'agenda';
		this.agendaEl = list;
		this.agendaVariant = variant;
		this.agendaScroller = this.layout === 'compact' ? container : list;

		// Fenêtre de jours : conservée d'un rendu à l'autre, recentrée lors d'une navigation explicite
		const base = startDate || CalendarDate.startOfWeek(this.state.anchor);
		const focus = this.agendaFocus;
		const inWindow = (day: string) => this.agendaStart !== null
			&& day >= this.agendaStart
			&& day < CalendarDate.addDays(this.agendaStart, this.agendaCount);
		if (this.agendaStart === null || (focus && !inWindow(focus))) {
			this.agendaStart = CalendarDate.addDays(focus ? CalendarDate.startOfWeek(focus) : base, -7);
			this.agendaCount = dayCount + 7;
			this.agendaPositioned = false;
		}

		const fragment = createFragment();
		for (let i = 0; i < this.agendaCount; i++) {
			this.renderAgendaDay(fragment, CalendarDate.addDays(this.agendaStart, i), variant, buckets);
		}
		list.appendChild(fragment);

		const scroller = this.agendaScroller;
		scroller.addEventListener('scroll', () => this.onAgendaScroll(), { passive: true });

		// Première ouverture ou navigation : on se place sur le jour demandé
		if (focus || !this.agendaPositioned) {
			// En compact, la semaine affichée s'ouvre sur aujourd'hui quand il en fait partie (ouverture, redimensionnement)
			const compactStart = this.today >= base && this.today < CalendarDate.addDays(base, 7) ? this.today : base;
			const target = focus || (this.layout === 'compact' ? compactStart : CalendarDate.startOfWeek(this.state.anchor));
			this.agendaFocus = null;
			this.agendaPositioned = true;
			this.positionAgendaWhenReady(scroller, target);
		} else if (this.agendaPendingDay) {
			// Rendu suivant arrivé avant que la vue ait une taille : le jour visé n'a pas encore été atteint
			this.positionAgendaWhenReady(scroller, this.agendaPendingDay);
		} else if (this.agendaAnchor) {
			// Simple mise à jour : on reprend exactement au même jour, même si des journées ont changé de hauteur
			this.restoreAgendaAnchor(this.agendaAnchor);
		}
	}

	/** Jour visible en haut de l'agenda et son décalage par rapport au haut de la zone qui défile. */
	private captureAgendaAnchor(): { day: string; offset: number } | null {
		const scroller = this.agendaScroller;
		const list = this.agendaEl;
		if (!scroller || !list || !scroller.isConnected) return null;
		const top = scroller.getBoundingClientRect().top;
		for (const section of Array.from(list.querySelectorAll<HTMLElement>('.sbm-tcal-agenda-day'))) {
			const rect = section.getBoundingClientRect();
			if (rect.bottom > top + 1 && section.dataset.day) return { day: section.dataset.day, offset: rect.top - top };
		}
		return null;
	}

	private restoreAgendaAnchor(anchor: { day: string; offset: number }): void {
		const scroller = this.agendaScroller;
		const section = this.agendaEl?.querySelector<HTMLElement>(`.sbm-tcal-agenda-day[data-day="${anchor.day}"]`);
		if (!scroller || !section) return;
		const apply = () => {
			const delta = section.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor.offset;
			if (Math.abs(delta) >= 1) {
				// Pas d'extension de la fenêtre déclenchée par ce repositionnement
				this.agendaScrollLockUntil = Date.now() + 150;
				scroller.scrollTop += delta;
			}
		};
		apply();
		this.agendaAnchorRestored = true;
		// Les intégrations (bases, images) peuvent changer la hauteur juste après : on recale une fois
		this.viewWin().requestAnimationFrame(apply);
	}

	private renderAgendaDay(
		parent: ParentNode,
		day: string,
		variant: 'row' | 'card',
		buckets: Map<string, ObsidianTask[]>,
		before?: Node | null
	): void {
		{
			const dayTasks = buckets.get(day) || [];
			const dayEvents = this.eventBuckets.get(day) || [];
			const entryCount = this.dayEntries(day).length;
			const section = createDiv({ cls: 'sbm-tcal-agenda-day' });
			parent.insertBefore(section, before ?? null);
			section.dataset.day = day;
			this.decorateDayCell(section, day);
			if (dayTasks.length === 0 && dayEvents.length === 0 && entryCount === 0) section.addClass('is-empty');
			// En barre latérale, chaque titre de jour donne déjà son mois
			if (day.endsWith('-01') && this.layout !== 'compact') {
				const monthLabel = createDiv({ cls: 'sbm-tcal-agenda-month', text: CalendarDate.format(day, { month: 'long', year: 'numeric' }) });
				parent.insertBefore(monthLabel, section);
			}

			const head = section.createDiv({ cls: 'sbm-tcal-agenda-head' });
			const label = head.createDiv({ cls: 'sbm-tcal-agenda-label' });
			const near = Math.abs(CalendarDate.diffDays(this.today, day)) <= 1;
			label.createSpan({ cls: 'sbm-tcal-agenda-rel', text: near ? CalendarDate.relativeLabel(day, this.today) : this.dayTitle(day) });
			// Aujourd'hui est déjà daté par le titre de la barre latérale
			if (near && !(this.layout === 'compact' && day === this.today)) {
				label.createSpan({ cls: 'sbm-tcal-agenda-fulldate', text: CalendarDate.format(day, { weekday: 'long', day: 'numeric', month: 'long' }) });
			}
			// La jauge du jour choisi est déjà sous le titre
			if (this.layout !== 'compact' || day !== this.state.anchor) this.renderLoadMeter(head, day, dayTasks, 'labeled');
			this.addQuickAddButton(head, day);

			const items = section.createDiv({ cls: 'sbm-tcal-agenda-items' });
			this.renderDayItems(items, day, variant, dayTasks, dayEvents);
			const planned = this.planBlocks(day);
			if (planned.length) {
				section.removeClass('is-empty');
				const group = section.createDiv({ cls: 'sbm-tcal-agenda-plan' });
				group.createDiv({ cls: 'sbm-tcal-agenda-plan-title', text: t('planner.planned') });
				for (const block of planned) {
					const row = group.createDiv({ cls: 'sbm-tcal-agenda-plan-row' });
					row.createSpan({ cls: 'sbm-tcal-agenda-plan-time', text: blockTime(block) });
					row.createSpan({ cls: 'sbm-tcal-agenda-plan-label', text: plainLinks(block.label) });
					this.addPlanMenu(row, block, day);
				}
			}
		}
	}

	/** Premier jour visible en haut de l'agenda. */
	private firstVisibleAgendaDay(): string | null {
		const scroller = this.agendaScroller;
		const list = this.agendaEl;
		if (!scroller || !list) return null;
		const top = scroller.getBoundingClientRect().top + 4;
		const sections = list.querySelectorAll<HTMLElement>('.sbm-tcal-agenda-day');
		for (const section of Array.from(sections)) {
			if (section.getBoundingClientRect().bottom > top) return section.dataset.day || null;
		}
		return null;
	}

	/** Place l'agenda sur `day` dès que la zone qui défile est affichée ; reste en attente d'un rendu à l'autre. */
	private positionAgendaWhenReady(scroller: HTMLElement, day: string): void {
		this.agendaPendingDay = day;
		this.viewWin().requestAnimationFrame(() => this.whenLaidOut(scroller, () => {
			if (this.agendaPendingDay !== day || scroller !== this.agendaScroller) return;
			this.agendaPendingDay = null;
			this.scrollAgendaTo(day, false);
		}));
	}

	/**
	 * Lance `fn` dès que l'élément a une hauteur : sur mobile, la vue est rendue avant d'être affichée
	 * et un défilement calculé à ce moment-là retomberait en haut de la liste.
	 */
	private whenLaidOut(el: HTMLElement, fn: () => void): void {
		if (el.clientHeight > 0) {
			fn();
			return;
		}
		const observer = new ResizeObserver(() => {
			if (!el.isConnected) {
				observer.disconnect();
				return;
			}
			if (el.clientHeight === 0) return;
			observer.disconnect();
			fn();
		});
		observer.observe(el);
	}

	/** Fait défiler l'agenda jusqu'à un jour, en agrandissant la fenêtre si besoin. */
	private scrollAgendaTo(day: string, smooth: boolean): void {
		if (!this.agendaEl || !this.agendaScroller || this.agendaStart === null) return;
		// Charge d'abord assez de jours autour de la cible : aucune extension ne se produira pendant l'animation
		const marginDays = 14;
		while (CalendarDate.diffDays(this.agendaStart, day) < marginDays) this.extendAgenda(-1);
		while (CalendarDate.diffDays(day, CalendarDate.addDays(this.agendaStart, this.agendaCount)) < marginDays) this.extendAgenda(1);
		const section = this.agendaEl.querySelector<HTMLElement>(`.sbm-tcal-agenda-day[data-day="${day}"]`);
		if (!section) return;
		const scroller = this.agendaScroller;
		// Le séparateur de mois reste collé en haut : le jour visé doit commencer juste en dessous
		const month = this.agendaEl.querySelector<HTMLElement>('.sbm-tcal-agenda-month');
		const stickyHeight = month ? month.offsetHeight : 0;
		const offset = section.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - stickyHeight;
		this.agendaScrollLockUntil = Date.now() + (smooth ? 1000 : 150);
		scroller.scrollTo({ top: Math.max(0, offset), behavior: smooth ? 'smooth' : 'auto' });
		this.updateAgendaTitle();
	}

	private onAgendaScroll(): void {
		if (this.agendaScrollRaf) return;
		this.agendaScrollRaf = this.viewWin().requestAnimationFrame(() => {
			this.agendaScrollRaf = undefined;
			const scroller = this.agendaScroller;
			if (!scroller || this.agendaExtending) return;
			if (Date.now() < this.agendaScrollLockUntil) {
				this.updateAgendaTitle();
				return;
			}
			const margin = 500;
			if (scroller.scrollTop < margin) this.extendAgenda(-1);
			else if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < margin) this.extendAgenda(1);
			this.updateAgendaTitle();
		});
	}

	/** Ajoute 3 semaines avant (-1) ou après (+1), en gardant la position visuelle. */
	private extendAgenda(direction: 1 | -1): void {
		const list = this.agendaEl;
		const scroller = this.agendaScroller;
		if (!list || !scroller || this.agendaStart === null) return;
		const chunk = 21;
		this.agendaExtending = true;
		if (direction > 0) {
			const from = CalendarDate.addDays(this.agendaStart, this.agendaCount);
			const fragment = createFragment();
			for (let i = 0; i < chunk; i++) {
				this.renderAgendaDay(fragment, CalendarDate.addDays(from, i), this.agendaVariant, this.taskBuckets);
			}
			list.appendChild(fragment);
			this.agendaCount += chunk;
		} else {
			const newStart = CalendarDate.addDays(this.agendaStart, -chunk);
			const fragment = createFragment();
			for (let i = 0; i < chunk; i++) {
				this.renderAgendaDay(fragment, CalendarDate.addDays(newStart, i), this.agendaVariant, this.taskBuckets);
			}
			const before = scroller.scrollHeight;
			list.insertBefore(fragment, list.firstChild);
			// Compense la hauteur ajoutée au-dessus : le contenu visible ne bouge pas
			scroller.scrollTop += scroller.scrollHeight - before;
			this.agendaStart = newStart;
			this.agendaCount += chunk;
		}
		this.agendaExtending = false;
		this.ensureEvents();
		this.ensureEntries();
	}

	/** Le titre (et l'ancre) suivent les jours visibles de l'agenda. */
	private updateAgendaTitle(): void {
		if (this.effectiveMode() !== 'agenda' || this.layout === 'compact') return;
		const first = this.firstVisibleAgendaDay();
		if (!first || !this.titleTextEl || !this.agendaScroller) return;
		const height = this.agendaScroller.clientHeight;
		const approxDays = Math.max(1, Math.round(height / 60));
		const last = CalendarDate.addDays(first, approxDays);
		this.state.anchor = first;
		this.titleTextEl.setText(first.slice(0, 7) === last.slice(0, 7)
			? CalendarDate.format(first, { month: 'long', year: 'numeric' })
			: `${CalendarDate.format(first, { month: 'short' })} – ${CalendarDate.format(last, { month: 'short', year: 'numeric' })}`);
	}

	private renderCompact(tasks: ObsidianTask[], buckets: Map<string, ObsidianTask[]>): void {
		// Bacs « En retard » et « Sans date » : fixés en haut, hors de la zone qui défile (repliables)
		const trays = this.bodyEl.createDiv({ cls: 'sbm-tcal-compact-trays' });
		trays.dataset.scrollId = 'compact-trays';
		this.renderTrays(trays, tasks);

		if (this.state.compactMode === 'day') {
			const gridWrap = this.bodyEl.createDiv({ cls: 'sbm-tcal-compact-grid' });
			this.renderTimeGrid(gridWrap, [this.state.anchor], buckets);
			return;
		}
		const scroll = this.bodyEl.createDiv({ cls: 'sbm-tcal-compact-scroll' });
		scroll.dataset.scrollId = 'compact';
		this.renderAgenda(scroll, buckets, AGENDA_DAYS_COMPACT, 'card', CalendarDate.startOfWeek(this.state.anchor));
	}

	private renderMiniMonth(container: HTMLElement, buckets: Map<string, ObsidianTask[]>): void {
		const shown = this.miniMonth ?? CalendarDate.startOfMonth(this.state.anchor);
		const mini = container.createDiv({ cls: 'sbm-tcal-mini' });
		const bar = mini.createDiv({ cls: 'sbm-tcal-mini-bar' });
		bar.createSpan({ cls: 'sbm-tcal-mini-title', text: CalendarDate.format(shown, { month: 'long', year: 'numeric' }) });
		const prev = this.iconButton(bar, 'chevron-left', t('cal.prevMonth'), () => this.shiftMiniMonth(-1));
		prev.dataset.dropMonth = '-1';
		const next = this.iconButton(bar, 'chevron-right', t('cal.nextMonth'), () => this.shiftMiniMonth(1));
		next.dataset.dropMonth = '1';

		const head = mini.createDiv({ cls: 'sbm-tcal-mini-head' });
		CalendarDate.weekDays(this.today).forEach(d => head.createDiv({ text: CalendarDate.format(d, { weekday: 'narrow' }) }));
		const grid = mini.createDiv({ cls: 'sbm-tcal-mini-grid' });
		CalendarDate.monthGrid(shown).forEach(day => {
			const cell = grid.createDiv({ cls: 'sbm-tcal-mini-cell' });
			this.decorateDayCell(cell, day, shown.slice(0, 7));
			if (day === this.state.anchor) cell.addClass('is-selected');
			cell.createSpan({ text: String(Number(day.slice(8))) });
			this.renderDots(cell, day, buckets.get(day) || []);
			cell.addEventListener('click', () => {
				if (Date.now() < this.suppressClickUntil) return;
				this.goTo(day);
			});
		});
	}

	/** Feuillette le mini-mois sans changer le jour choisi. */
	private shiftMiniMonth(direction: number): void {
		this.miniMonth = CalendarDate.addMonths(this.miniMonth ?? CalendarDate.startOfMonth(this.state.anchor), direction);
		this.renderPreservingScroll();
	}

	/* ======================================================================
	   Bacs : En retard / Sans date
	   ====================================================================== */

	/**
	 * Les deux bacs. En barre latérale, leurs boutons partagent une ligne et les listes ouvertes
	 * suivent ; en grand, chaque liste vient sous son bouton. Un bac vide se réduit à une mention.
	 * Pendant qu'une tâche est glissée, la zone « retirer la date » prend la place des boutons.
	 */
	private renderTrays(container: HTMLElement, tasks: ObsidianTask[]): void {
		const field = this.state.dateField;
		const open = tasks.filter(isTaskOpen);
		const overdue = open.filter(t => (getTaskDate(t, field) || '9999') < this.today).sort(compareTasks);
		const undated = open.filter(t => !getTaskDate(t, field) && t.indentLevel === 0).sort(compareTasks);

		const drop = container.createDiv({ cls: 'sbm-tcal-dropzone' });
		drop.dataset.dropDate = '';
		setIcon(drop.createSpan({ cls: 'sbm-tcal-dropzone-icon' }), 'inbox');
		drop.createSpan({ text: t('cal.dropHere') });

		if (this.layout === 'compact') {
			const bar = container.createDiv({ cls: 'sbm-tcal-tray-bar' });
			this.renderTrayToggle(bar, 'overdue', overdue.length);
			this.renderTrayToggle(bar, 'undated', undated.length);
			this.renderTray(container, 'overdue', overdue);
			this.renderTray(container, 'undated', undated);
			return;
		}
		for (const [id, list] of [['overdue', overdue], ['undated', undated]] as const) {
			const section = container.createDiv({ cls: 'sbm-tcal-tray-section' });
			this.renderTrayToggle(section, id, list.length);
			this.renderTray(section, id, list);
		}
	}

	/** Bouton d'un bac : son nombre de tâches et un chevron. Vide, c'est une simple mention. */
	private renderTrayToggle(container: HTMLElement, id: 'overdue' | 'undated', count: number): void {
		if (!count) {
			const note = container.createSpan({ cls: `sbm-tcal-tray-toggle tray-${id} is-empty` });
			setIcon(note.createSpan({ cls: 'sbm-tcal-tray-icon' }), id === 'overdue' ? 'check' : 'inbox');
			note.createSpan({ text: id === 'overdue' ? t('cal.noOverdue') : t('cal.noUndated') });
			return;
		}
		const collapsed = this.state.collapsed.includes(id);
		const btn = container.createEl('button', { cls: `sbm-tcal-tray-toggle tray-${id}` });
		setIcon(btn.createSpan({ cls: 'sbm-tcal-tray-icon' }), id === 'overdue' ? 'alert-circle' : 'inbox');
		btn.createSpan({ text: t(id === 'overdue' ? 'cal.overdueCount' : 'cal.undatedCount', { count }) });
		setIcon(btn.createSpan({ cls: 'sbm-tcal-tray-chevron' }), collapsed ? 'chevron-right' : 'chevron-down');
		btn.setAttribute('aria-expanded', String(!collapsed));
		btn.addEventListener('click', () => {
			this.state.collapsed = collapsed
				? this.state.collapsed.filter(c => c !== id)
				: [...this.state.collapsed, id];
			this.saveState();
			this.renderPreservingScroll();
		});
	}

	private renderTray(container: HTMLElement, id: 'overdue' | 'undated', all: ObsidianTask[]): void {
		if (!all.length || this.state.collapsed.includes(id)) return;
		const tasks = this.prioritized(all, t => this.taskSubject(t));
		const body = container.createDiv({ cls: `sbm-tcal-tray tray-${id}` });
		// Déposer une tâche dans la liste des tâches sans date retire aussi sa date
		if (id === 'undated') body.dataset.dropDate = '';
		const limit = id === 'undated' ? this.undatedLimit : tasks.length;
		tasks.slice(0, limit).forEach(t => this.renderChip(body, t, 'card', true));
		if (tasks.length > limit) {
			const more = body.createEl('button', { cls: 'sbm-tcal-more', text: t('cal.showMore', { count: Math.min(UNDATED_PAGE, tasks.length - limit), left: tasks.length - limit }) });
			more.addEventListener('click', () => {
				this.undatedLimit += UNDATED_PAGE;
				this.renderPreservingScroll();
			});
		}
	}

	/* ======================================================================
	   Éléments communs
	   ====================================================================== */

	private decorateDayCell(el: HTMLElement, day: string, currentMonth?: string): void {
		el.dataset.dropDate = day;
		if (day === this.today) el.addClass('is-today');
		if (day < this.today) el.addClass('is-past');
		if (CalendarDate.isWeekend(day)) el.addClass('is-weekend');
		if (currentMonth && day.slice(0, 7) !== currentMonth) el.addClass('is-outside');
	}

	/**
	 * Jauge d'énergie du jour : charge (tâches, événements minutés, entrées) rapportée à la capacité,
	 * avec la part déjà accomplie en plein et le reste en clair. Désactivable dans les réglages.
	 */
	private renderLoadMeter(container: HTMLElement, day: string, dayTasks: ObsidianTask[], variant: 'compact' | 'wide' | 'labeled' = 'compact'): void {
		const s = this.plugin.settings;
		if (s.calendarEnergyMeter === false) return;
		const entries: EnergyTimedItem[] = this.entriesEnabled()
			? this.entries.entriesFor(day).map(e => {
				const type = e.statusChar !== undefined ? TaskStatusRegistry.typeOf(e.statusChar) : null;
				return { start: e.start, end: e.end, done: type === 'DONE', cancelled: type === 'CANCELLED' };
			})
			: [];
		const load = computeDayEnergy(dayTasks, this.eventBuckets.get(day) || [], entries, {
			day,
			now: new Date(),
			countEvents: s.calendarEnergyCountEvents !== false,
			countEntries: s.calendarEnergyCountEntries !== false,
			pointsPerHour: Number(s.calendarEnergyPointsPerHour ?? 2),
			entryDefaultMinutes: this.entryDuration()
		});
		if (!load.total) return;
		const isToday = day === this.today;
		const followLevel = s.calendarEnergyFollowLevel !== false;
		const capacity = dayEnergyCapacity(s.calendarEnergyCapacity, isToday, followLevel, s.energyLevel);
		const ratio = load.total / capacity;
		const scale = Math.max(capacity, load.total);

		const wrap = container.createDiv({ cls: `sbm-tcal-load is-${variant}` });
		if (ratio > 1) wrap.addClass('is-over');
		else if (ratio >= 0.8) wrap.addClass('is-high');
		if (load.done >= load.total) wrap.addClass('is-complete');
		if (variant === 'labeled') setIcon(wrap.createSpan({ cls: 'sbm-tcal-load-icon' }), 'zap');
		const track = wrap.createDiv({ cls: 'sbm-tcal-load-track' });
		track.createDiv({ cls: 'sbm-tcal-load-done' }).style.setProperty('--sbm-load', String(load.done / scale));
		track.createDiv({ cls: 'sbm-tcal-load-rest' }).style.setProperty('--sbm-load', String((load.total - load.done) / scale));
		if (load.total > capacity) track.createDiv({ cls: 'sbm-tcal-load-cap' }).style.setProperty('--sbm-load', String(capacity / scale));
		if (variant === 'labeled') wrap.createSpan({ cls: 'sbm-tcal-load-label', text: t('cal.energyOf', { total: load.total, capacity }) });
		else if (variant === 'wide') wrap.createSpan({ cls: 'sbm-tcal-load-label', text: `${load.total}/${capacity}` });

		const lines = [t('cal.energyDay', { total: load.total, capacity, percent: Math.round(ratio * 100) })];
		if (load.done) lines.push(t('cal.energyDone', { done: load.done, percent: Math.round((load.done / load.total) * 100) }));
		if (load.tasks.count) lines.push(t('cal.energyTasks', { count: load.tasks.count, points: load.tasks.points }));
		if (load.events.count) lines.push(t('cal.energyEvents', { count: load.events.count, duration: durationLabel(load.events.minutes), points: load.events.points }));
		if (load.entries.count) lines.push(t('cal.energyEntries', { count: load.entries.count, duration: durationLabel(load.entries.minutes), points: load.entries.points }));
		if (isToday && followLevel && s.energyLevel) lines.push(t('cal.energyAdjusted', { level: s.energyLevel }));
		wrap.title = lines.join('\n');
	}

	/** Jusqu'à trois points sous un jour : ce qu'il contient de tâches, d'événements et de notes horodatées. */
	private renderDots(container: HTMLElement, day: string, dayTasks: ObsidianTask[]): void {
		const count = dayTasks.length + (this.eventBuckets.get(day) || []).length + (this.dayEntries(day).length ? 1 : 0);
		const dots = container.createDiv({ cls: 'sbm-tcal-dots' });
		for (let i = 0; i < Math.min(3, count); i++) dots.createSpan({ cls: 'sbm-tcal-dot' });
	}

	private addQuickAddButton(container: HTMLElement, day: string): void {
		const btn = container.createEl('button', { cls: 'sbm-tcal-add clickable-icon' });
		setIcon(btn, 'plus');
		const label = CalendarDate.format(day, { day: 'numeric', month: 'long' });
		const entriesOn = this.plugin.settings.dailyEntriesEnabled !== false;
		btn.title = this.googleReady() || entriesOn ? t('cal.addOn', { date: label }) : t('cal.newTaskOn', { date: label });
		btn.setAttribute('aria-label', btn.title);
		btn.addEventListener('pointerdown', (e) => e.stopPropagation());
		btn.addEventListener('click', (e) => {
			e.stopPropagation();
			if (!this.googleReady() && !entriesOn) {
				this.promptNewTask(day);
				return;
			}
			const menu = new Menu();
			menu.addItem(i => i.setTitle(t('cal.newTask')).setIcon('list-checks').onClick(() => this.promptNewTask(day)));
			if (entriesOn) {
				menu.addItem(i => i.setTitle(t('cal.newEntry')).setIcon('file-text').onClick(() => this.openEntryModal(undefined, { date: day })));
			}
			if (this.googleReady()) {
				menu.addItem(i => i.setTitle(t('cal.newEvent')).setIcon('calendar').onClick(() => this.openEventModal(undefined, day)));
			}
			this.showMenuUnder(menu, btn, true);
		});
	}

	private iconButton(container: HTMLElement, icon: string, title: string, onClick: (e: MouseEvent) => void): HTMLButtonElement {
		const btn = container.createEl('button', { cls: 'sbm-tcal-icon-btn clickable-icon' });
		setIcon(btn, icon);
		btn.title = title;
		btn.setAttribute('aria-label', title);
		btn.addEventListener('click', onClick);
		return btn;
	}

	/** Couleur d'une tâche : son quadrant, ou sa priorité quand les quadrants sont désactivés. */
	/* ----- Règles d'affichage (couleurs et priorités définies dans les réglages) ----- */

	private taskSubject(task: ObsidianTask): RuleSubject {
		return taskRuleSubject(task, this.state.dateField);
	}

	private eventSubject(ev: GoogleCalendarEvent): RuleSubject {
		const text = [ev.summary, ev.description, ev.location].filter(Boolean).join(' ');
		const calendar = this.legend.find(l => l.id === ev.calendarId)?.name || ev.calendarName || ev.calendarId || '';
		return {
			kind: 'event',
			text,
			tags: extractTags(text),
			date: ev.start?.dateTime ? localParts(ev.start.dateTime).date : (ev.start?.date || null),
			calendar
		};
	}

	private entrySubject(entry: DailyEntry): RuleSubject {
		const type = entry.statusChar !== undefined ? TaskStatusRegistry.typeOf(entry.statusChar) : null;
		return {
			kind: 'entry',
			text: entry.text,
			tags: extractTags(entry.text),
			date: entry.date,
			path: entry.filePath,
			done: type === 'DONE' || type === 'CANCELLED'
		};
	}

	/** Couleur d'une règle des réglages : elle remplace celle de l'agenda, du quadrant ou des entrées. */
	private applyRuleColor(el: HTMLElement, subject: RuleSubject): void {
		applyRuleColorTo(el, ruleColor(this.plugin.settings.colorRules, subject, this.today));
	}

	/** Ordre d'une liste selon les règles de priorité ; les blocs masqués sont retirés. */
	private prioritized<T>(items: readonly T[], subjectOf: (item: T) => RuleSubject): T[] {
		return prioritize(items, subjectOf, this.plugin.settings.priorityRules, this.today);
	}

	private taskAccent(task: ObsidianTask, quad: MatrixQuadrant): string | null {
		if (quad) return `var(--tcal-${quad})`;
		const prio = task.priority;
		if (!prio || prio === 'normal') return null;
		if (this.plugin.settings.matrixEnabled === false) return `var(--tcal-prio-${prio})`;
		return prio === 'highest' || prio === 'high' ? 'var(--tcal-q1)' : null;
	}

	private quadrantOf(task: ObsidianTask): MatrixQuadrant {
		const adapter = MatrixAdapterFactory.createAdapter(this.plugin.settings.matrixProvider, this.plugin.settings.customMatrixMapping);
		return adapter.getQuadrant(task);
	}

	/* ======================================================================
	   Puce de tâche
	   ====================================================================== */

	private renderChip(container: HTMLElement, task: ObsidianTask, variant: 'mini' | 'card' | 'row', showDate = false): HTMLElement {
		const key = taskKey(task);
		const open = isTaskOpen(task);
		const date = getTaskDate(task, this.state.dateField);
		const chip = container.createDiv({ cls: `sbm-tcal-chip variant-${variant}` });
		chip.dataset.key = key;
		if (!open) chip.addClass('is-done');
		if (task.status === 'cancelled') chip.addClass('is-cancelled');
		if (task.isPaused || task.status === 'paused') chip.addClass('is-paused');
		if (open && date && date < this.today) chip.addClass('is-overdue');
		if (task.priority) chip.addClass(`prio-${task.priority}`);
		const quad = this.quadrantOf(task);
		if (quad) chip.addClass(`quad-${quad}`);
		if (this.flash && this.flash.key === key && Date.now() < this.flash.until) chip.addClass('is-landed');
		this.applyRuleColor(chip, this.taskSubject(task));

		const check = this.createCheck(chip, task.statusChar);
		check.setAttribute('role', 'checkbox');
		check.setAttribute('aria-checked', String(task.completed));
		const nextSymbol = TaskStatusRegistry.nextSymbol(task.statusChar);
		check.title = `${TaskStatusRegistry.nameOf(task.statusChar)} → ${TaskStatusRegistry.nameOf(nextSymbol)}`;
		check.addEventListener('pointerdown', (e) => e.stopPropagation());
		check.addEventListener('click', (e) => {
			e.stopPropagation();
			void this.toggleTask(task, chip, check);
		});

		const content = chip.createDiv({ cls: 'sbm-tcal-chip-content' });
		const titleEl = content.createDiv({ cls: 'sbm-tcal-chip-title' });
		// La personne est affichée sous le titre : on la retire du titre (sauf dans les puces d'une ligne)
		const shownTitle = task.person && variant !== 'mini' ? DelegationFeature.strip(task.title) : task.title;
		titleEl.appendText(this.displayTitle(shownTitle, true));
		if (task.person) chip.addClass('is-delegated');
		if (task.forOthers) chip.addClass('is-for-others');

		if (variant !== 'mini') {
			this.renderTaskSubline(content, task);
			if (showDate && date) {
				const trail = chip.createSpan({ cls: 'sbm-tcal-chip-trail', text: shortDateLabel(date, this.today) });
				trail.toggleClass('is-late', open && date < this.today);
				trail.title = CalendarDate.format(date, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
			}
		}

		this.attachPeek(chip, this.fillTaskPeek(task));

		chip.addEventListener('pointerdown', (e) => this.onChipPointerDown(e, { task }, chip));
		chip.addEventListener('click', (e) => {
			if (Date.now() < this.suppressClickUntil) return;
			// Au doigt : appui simple pour le menu (qui mène à la tâche), appui long pour déplacer
			if (this.touchUi) {
				this.openTaskMenu(e, task, chip);
				return;
			}
			void this.openTask(task, e.ctrlKey || e.metaKey);
		});
		chip.addEventListener('contextmenu', (e) => {
			e.preventDefault();
			e.stopPropagation();
			if (this.isTouchHold()) return;
			if (this.drag?.active) return;
			this.cancelDrag();
			this.openTaskMenu(e, task, chip);
		});
		chip.addEventListener('mouseover', (e) => {
			this.app.workspace.trigger('hover-link', {
				event: e,
				source: VIEW_TYPE_TASK_CALENDAR,
				hoverParent: this,
				targetEl: chip,
				linktext: task.filePath,
				sourcePath: task.filePath,
				state: { scroll: task.lineNumber - 1 }
			});
		});
		return chip;
	}

	/**
	 * Une ligne de contexte sous le titre : son état, à qui elle tient, et sa note quand ce n'est
	 * pas une note quotidienne. Le reste (énergie, pièces, tags…) est dans l'aperçu et le menu.
	 */
	private renderTaskSubline(container: HTMLElement, task: ObsidianTask): void {
		const parts: string[] = [];
		if (task.isPaused || task.status === 'paused') parts.push(t('cal.pausedState'));
		else if (isTaskOpen(task) && task.statusChar !== ' ') parts.push(task.statusName || TaskStatusRegistry.nameOf(task.statusChar));
		if (task.person) {
			const labels = DelegationFeature.labels();
			const names = DelegationFeature.getMode() === 'context' ? (task.people || [task.person]) : [task.person];
			parts.push(labels.describe(names.join(', ')));
		}
		if (task.recurrence) parts.push(t('cal.recurring'));
		const name = task.filePath.split('/').pop()?.replace(/\.md$/, '') || task.filePath;
		if (!this.entries.computeDate(task.filePath, name)) parts.push(t('cal.inNote', { name }));
		if (!parts.length) return;
		const text = parts.join(', ');
		const sub = container.createDiv({ cls: 'sbm-tcal-chip-sub', text: text.charAt(0).toUpperCase() + text.slice(1) });
		sub.title = task.filePath;
	}

	/** Puce d'un événement Google : barre colorée selon l'agenda, heure, pas de case à cocher. */
	private renderEventChip(container: HTMLElement, ev: GoogleCalendarEvent, variant: 'mini' | 'card' | 'row', day: string): HTMLElement {
		const key = eventKey(ev);
		const color = this.calendarColor(ev.calendarId);
		const role = this.legend.find(l => l.id === ev.calendarId)?.role || 'primary';
		const chip = container.createDiv({ cls: `sbm-tcal-chip sbm-tcal-event variant-${variant} role-${role}` });
		chip.dataset.key = key;
		chip.style.setProperty('--chip-accent', color);
		this.applyRuleColor(chip, this.eventSubject(ev));
		if (ev.allDay) chip.addClass('is-allday');
		const span = eventDaySpan(ev);
		if (span && span.first !== span.last) chip.addClass('is-multiday');
		const endMs = ev.end?.dateTime ? new Date(ev.end.dateTime).getTime() : null;
		if ((endMs !== null && endMs < Date.now()) || (span && span.last < this.today)) chip.addClass('is-past-event');
		if (this.flash && this.flash.key === key && Date.now() < this.flash.until) chip.addClass('is-landed');

		const time = formatEventTime(ev, day);
		const timed = !ev.allDay && Boolean(ev.start?.dateTime);
		const lead = chip.createSpan({ cls: `sbm-tcal-event-time ${time.continues ? 'is-continuation' : ''}`, text: timed || variant === 'mini' ? time.label : '' });
		if (!timed && variant !== 'mini') lead.createSpan({ cls: 'sbm-tcal-event-dot' });

		const content = chip.createDiv({ cls: 'sbm-tcal-chip-content' });
		content.createDiv({ cls: 'sbm-tcal-chip-title', text: ev.summary || t('common.untitledCap') });
		if (variant !== 'mini') {
			const cal = this.legend.find(l => l.id === ev.calendarId);
			const sub = [ev.location, cal && cal.role !== 'primary' ? cal.ownerName || cal.name : ''].filter(Boolean).join(' · ');
			if (sub) content.createDiv({ cls: 'sbm-tcal-chip-sub', text: sub });
			if (timed) {
				const start = time.continues ? 0 : Number(time.label.slice(0, 2)) * 60 + Number(time.label.slice(3, 5));
				this.addMomentEnd(chip, day, start, this.eventEndMinutes(ev, day));
			} else chip.createSpan({ cls: 'sbm-tcal-chip-trail', text: t('cal.allDay') });
		}

		this.attachPeek(chip, this.fillEventPeek(ev));
		chip.addEventListener('pointerdown', (e) => this.onChipPointerDown(e, { event: ev, eventDay: day }, chip));
		chip.addEventListener('click', (e) => {
			if (Date.now() < this.suppressClickUntil) return;
			this.hidePeek();
			// Au doigt : appui simple pour le menu (qui mène à la fiche), appui long pour déplacer
			if (this.touchUi) {
				this.openEventMenu(e, ev, day);
				return;
			}
			this.openEventModal(ev);
		});
		chip.addEventListener('contextmenu', (e) => {
			e.preventDefault();
			e.stopPropagation();
			if (this.isTouchHold()) return;
			if (this.drag?.active) return;
			this.cancelDrag();
			this.hidePeek();
			this.openEventMenu(e, ev, day);
		});
		return chip;
	}

	/** Puce d'une entrée de note quotidienne : heure, texte, case à cocher s'il s'agit d'une tâche. */
	private renderEntryChip(container: HTMLElement, entry: DailyEntry, variant: 'mini' | 'card' | 'row'): HTMLElement {
		const key = entryKey(entry);
		const chip = container.createDiv({ cls: `sbm-tcal-chip sbm-tcal-event sbm-tcal-entry variant-${variant}` });
		chip.dataset.key = key;
		this.applyRuleColor(chip, this.entrySubject(entry));
		if (this.flash && this.flash.key === key && Date.now() < this.flash.until) chip.addClass('is-landed');
		const bounds = entryBounds(entry, this.entryDuration());
		if (entry.date < this.today || (entry.date === this.today && bounds.end <= new Date().getHours() * 60 + new Date().getMinutes())) {
			chip.addClass('is-past-event');
		}

		chip.createSpan({ cls: 'sbm-tcal-event-time', text: formatStart(entry.start) });
		if (entry.statusChar !== undefined) {
			const type = TaskStatusRegistry.typeOf(entry.statusChar);
			if (type === 'DONE' || type === 'CANCELLED') chip.addClass('is-done');
			const task = this.taskForEntry(entry);
			const check = this.createCheck(chip, entry.statusChar);
			check.title = `${TaskStatusRegistry.nameOf(entry.statusChar)} → ${TaskStatusRegistry.nameOf(TaskStatusRegistry.nextSymbol(entry.statusChar))}`;
			check.addEventListener('pointerdown', (e) => e.stopPropagation());
			check.addEventListener('click', (e) => {
				e.stopPropagation();
				if (task) void this.toggleTask(task, chip, check);
			});
			if (!task) check.disabled = true;
		}

		const content = chip.createDiv({ cls: 'sbm-tcal-chip-content' });
		content.createDiv({ cls: 'sbm-tcal-chip-title', text: this.entryTitle(entry) });
		if (variant !== 'mini') this.addMomentEnd(chip, entry.date, entry.start, this.entryEndMinutes(entry));

		this.attachPeek(chip, this.fillEntryPeek(entry));
		chip.addEventListener('pointerdown', (e) => this.onChipPointerDown(e, { entry }, chip));
		chip.addEventListener('click', (e) => {
			if (Date.now() < this.suppressClickUntil) return;
			this.hidePeek();
			if (e.ctrlKey || e.metaKey) { void this.openEntryNote(entry, true); return; }
			// Au doigt : appui simple pour le menu (fiche et note), appui long pour déplacer
			if (this.touchUi) {
				this.openEntryMenu(e, entry, chip);
				return;
			}
			this.openEntryModal(entry);
		});
		chip.addEventListener('contextmenu', (e) => {
			e.preventDefault();
			e.stopPropagation();
			if (this.isTouchHold()) return;
			if (this.drag?.active) return;
			this.cancelDrag();
			this.hidePeek();
			this.openEntryMenu(e, entry, chip);
		});
		return chip;
	}

	/** Titre lisible : liens simplifiés et, si demandé, tags retirés (ils restent visibles dans l'aperçu). */
	private displayTitle(title: string, stripTags = false): string {
		const base = stripTags ? title.replace(/(^|\s)#[^\s#]+/g, '$1') : title;
		return base
			.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
			.replace(/\[\[([^\]]+)\]\]/g, '$1')
			.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
			.replace(/\s+/g, ' ')
			.trim() || t('common.untitled');
	}

	/* ======================================================================
	   Actions sur les tâches
	   ====================================================================== */

	private async openTask(task: ObsidianTask, newTab = false): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(normalizePath(task.filePath));
		if (!(file instanceof TFile)) return;
		const leaf = newTab ? this.app.workspace.getLeaf('tab') : this.app.workspace.getLeaf(false);
		await leaf.openFile(file, { eState: { line: task.lineNumber - 1 } });
	}

	/** Clic sur la case : passe au statut suivant défini dans Tasks (terminée, ou étape suivante). */
	private async toggleTask(task: ObsidianTask, chip: HTMLElement, check: HTMLElement): Promise<void> {
		const next = TaskStatusRegistry.nextSymbol(task.statusChar);
		const nextType = TaskStatusRegistry.typeOf(next);
		this.showOptimisticStatus(chip, check, next);

		// Signale une action utilisateur pour la gamification (récompense en pièces)
		if (nextType === 'DONE') this.plugin.recordUserCheckboxInteraction(task.filePath);

		const result = await this.writer.toggle(task);
		if (result === null) {
			new Notice(t('cal.taskGone', { title: task.title }));
			await this.refresh();
		} else if (nextType !== 'DONE' && result !== ' ') {
			new Notice(t('cal.status', { symbol: result, name: TaskStatusRegistry.nameOf(result) }), 2000);
		}
	}

	/** Terminer / rouvrir explicitement (menu contextuel), quel que soit le statut suivant. */
	private async setTaskDone(task: ObsidianTask, chip: HTMLElement, done: boolean): Promise<void> {
		const check = chip.querySelector('.sbm-tcal-check') as HTMLElement;
		this.showOptimisticStatus(chip, check, done ? TaskStatusRegistry.firstSymbolOfType('DONE', 'x') : ' ');
		if (done) this.plugin.recordUserCheckboxInteraction(task.filePath);
		const ok = await this.writer.setCompleted(task, done);
		if (!ok) {
			new Notice(t('cal.taskGone', { title: task.title }));
			await this.refresh();
		}
	}

	/** Statut choisi dans le menu : écrit le symbole en gérant les dates comme Tasks. */
	private async setTaskStatus(task: ObsidianTask, chip: HTMLElement, symbol: string): Promise<void> {
		const check = chip.querySelector('.sbm-tcal-check') as HTMLElement;
		this.showOptimisticStatus(chip, check, symbol);
		if (TaskStatusRegistry.typeOf(symbol) === 'DONE') this.plugin.recordUserCheckboxInteraction(task.filePath);
		await this.mutate(task, line => {
			const current = /^\s*[-*+]\s+\[(.)\]/.exec(line)?.[1] ?? ' ';
			return TaskWriter.applyStatus(line, current, symbol, this.plugin.settings);
		}, t('cal.statusSet', { symbol, name: TaskStatusRegistry.nameOf(symbol) }));
	}

	private showOptimisticStatus(chip: HTMLElement, check: HTMLElement | null, symbol: string): void {
		const type = TaskStatusRegistry.typeOf(symbol);
		const done = type === 'DONE';
		chip.toggleClass('is-done', done || type === 'CANCELLED');
		chip.addClass('is-toggling');
		if (!check) return;
		check.empty();
		check.toggleClass('is-cancelled', type === 'CANCELLED');
		if (done) setIcon(check, 'check');
		else if (symbol !== ' ' && type !== 'CANCELLED') check.createSpan({ cls: 'sbm-tcal-check-symbol', text: symbol });
		check.setAttribute('aria-checked', String(done));
	}

	private async setTaskDate(task: ObsidianTask, date: string | null): Promise<boolean> {
		if (this.state.dateField === 'scheduled' && task.scheduledDate) {
			return this.writer.setScheduledDate(task, date);
		}
		return this.writer.setDueDate(task, date);
	}

	/** Déplacement optimiste : l'interface bouge tout de suite, le fichier suit. */
	private async moveTask(task: ObsidianTask, date: string | null): Promise<void> {
		const current = getTaskDate(task, this.state.dateField);
		if (current === date) return;

		const usesScheduled = this.state.dateField === 'scheduled' && Boolean(task.scheduledDate);
		const previous = usesScheduled ? task.scheduledDate : task.dueDate;
		if (usesScheduled) task.scheduledDate = date || undefined;
		else task.dueDate = date || undefined;

		this.flash = { key: taskKey(task), until: Date.now() + 900 };
		this.renderPreservingScroll();

		const ok = await this.setTaskDate(task, date);
		if (!ok) {
			if (usesScheduled) task.scheduledDate = previous;
			else task.dueDate = previous;
			new Notice(t('cal.editFailed', { title: task.title }));
			this.renderPreservingScroll();
			return;
		}
		new Notice(date ? `📅 ${this.displayTitle(task.title)} → ${CalendarDate.relativeLabel(date, this.today)}` : t('cal.dateCleared', { title: this.displayTitle(task.title) }), 2500);
	}

	private async mutate(task: ObsidianTask, fn: (line: string) => string, success?: string): Promise<void> {
		const res = await this.writer.mutate(task, fn);
		if (res === null) new Notice(t('cal.taskGone', { title: task.title }));
		else if (success) new Notice(success, 2500);
	}

	/** Actions de statut d'une tâche (terminer, statut, personne, pause), partagées par les menus. */
	private addTaskStatusItems(menu: Menu, e: MouseEvent, task: ObsidianTask, chip: HTMLElement): void {
		const settings = this.plugin.settings;
		const paused = Boolean(task.isPaused || task.status === 'paused');
		menu.addItem(i => i.setTitle(task.completed ? t('cal.reopen') : t('cal.complete')).setIcon(task.completed ? 'rotate-ccw' : 'check-circle-2').onClick(() => {
			void this.setTaskDone(task, chip, !task.completed);
		}));
		menu.addItem(i => i.setTitle(t('cal.statusMenu', { symbol: task.statusChar, name: TaskStatusRegistry.nameOf(task.statusChar) })).setIcon('list-checks').onClick(() => {
			// Second menu avec tous les statuts de Tasks
			const statusMenu = new Menu();
			TaskStatusRegistry.all().filter(st => st.type !== 'NON_TASK').forEach(st => {
				statusMenu.addItem(si => si.setTitle(`[${st.symbol}] ${st.name}`).setChecked(st.symbol === task.statusChar).onClick(() => {
					if (st.symbol !== task.statusChar) void this.setTaskStatus(task, chip, st.symbol);
				}));
			});
			statusMenu.showAtMouseEvent(e);
		}));
		if (DelegationFeature.isEnabled()) {
			const labels = DelegationFeature.labels();
			const current = (task.people || []).join(', ');
			menu.addItem(i => i.setTitle(current ? `${labels.describe(current)}…` : labels.menu).setIcon('user-check').onClick(() => {
				this.popover.open(chip, {
					title: t('cal.peoplePrompt', { label: labels.menu.replace('…', '') }),
					type: 'text',
					placeholder: t('cal.personName'),
					initialValue: current,
					onSubmit: (val) => {
						const names = DelegationFeature.parseNames(val);
						void this.mutate(task, l => DelegationFeature.setPeople(l, names),
							names.length ? `${labels.badge}${labels.describe(names.join(', '))}` : t('cal.personRemoved'));
					}
				});
			}));
		}
		if (!task.completed) {
			menu.addItem(i => i.setTitle(paused ? t('cal.resume') : t('cal.pause')).setIcon(paused ? 'play' : 'pause').onClick(() =>
				this.mutate(task, l => TaskMutator.setPaused(l, !paused, settings), paused ? t('cal.resumed') : t('cal.paused'))));
		}
	}

	/** Métadonnées d'une tâche (priorité, énergie, pièces, quadrant), partagées par les menus. */
	private addTaskMetaItems(menu: Menu, task: ObsidianTask, chip: HTMLElement): void {
		const settings = this.plugin.settings;
		menu.addItem(i => i.setTitle(t('cal.priorityMenu', { icon: task.priority && task.priority !== 'normal' ? ` (${PRIORITY_ICONS[task.priority] || ''})` : '' })).setIcon('flag').onClick(() => {
			this.popover.open(chip, {
				title: t('cal.priority'),
				type: 'priority-select',
				initialValue: task.priority || 'normal',
				onSubmit: (val) => this.mutate(task, l => TaskMutator.setPriority(l, val as TaskPriority, settings), t('cal.priorityUpdated'))
			});
		}));
		menu.addItem(i => i.setTitle(t('cal.energyMenu', { value: task.energy ? ` (⚡${task.energy})` : '' })).setIcon('zap').onClick(() => {
			this.popover.open(chip, {
				title: t('cal.energyRequired'),
				type: 'number',
				initialValue: String(task.energy || 3),
				min: 1,
				max: 10,
				onSubmit: (val) => {
					const n = parseInt(val, 10);
					if (!isNaN(n)) void this.mutate(task, l => TaskMutator.setControlledTag(l, 'energie', Math.max(1, Math.min(10, n)), settings), t('cal.energySet', { value: n }));
				}
			});
		}));
		if (this.plugin.isFeatureEnabled('gamification')) menu.addItem(i => i.setTitle(t('cal.coinsMenu', { value: task.pieces ? ` (🪙${task.pieces})` : '' })).setIcon('coins').onClick(() => {
			this.popover.open(chip, {
				title: t('cal.coinsReward'),
				type: 'number',
				initialValue: String(task.pieces || 1),
				min: 1,
				max: 100,
				onSubmit: (val) => {
					const n = parseInt(val, 10);
					if (!isNaN(n)) void this.mutate(task, l => TaskMutator.setControlledTag(l, 'pieces', Math.max(1, n), settings), t('cal.coinsSet', { value: n }));
				}
			});
		}));

		if (MatrixFeature.isEnabled()) {
			const adapter = MatrixAdapterFactory.createAdapter(settings.matrixProvider, settings.customMatrixMapping);
			const currentQuad = adapter.getQuadrant(task);
			menu.addSeparator();
			(['q1', 'q2', 'q3', 'q4'] as MatrixQuadrant[]).forEach(q => {
				menu.addItem(i => i.setTitle(QUADRANT_LABELS[q as string]).setIcon('grid-2x2').setChecked(currentQuad === q).onClick(() =>
					this.mutate(task, l => adapter.setQuadrant(l, currentQuad === q ? null : q), currentQuad === q ? t('cal.quadrantRemoved') : t('cal.quadrantSet', { quadrant: String(q).toUpperCase() }))));
			});
		}
	}

	private openTaskMenu(e: MouseEvent, task: ObsidianTask, chip: HTMLElement): void {
		const menu = new Menu();
		const date = getTaskDate(task, this.state.dateField);

		menu.addItem(i => i.setTitle(t('cal.openNote')).setIcon('file-text').onClick(() => this.openTask(task)));
		menu.addItem(i => i.setTitle(t('cal.openNewTab')).setIcon('file-plus').onClick(() => this.openTask(task, true)));
		menu.addSeparator();

		this.addTaskStatusItems(menu, e, task, chip);
		menu.addSeparator();

		const nextMonday = CalendarDate.addDays(CalendarDate.startOfWeek(this.today), 7);
		const dateChoices: Array<[string, string, string]> = [
			[t('date.today'), 'sun', this.today],
			[t('date.tomorrow'), 'sunrise', CalendarDate.addDays(this.today, 1)],
			[`Lundi prochain (${CalendarDate.format(nextMonday, { day: 'numeric', month: 'short' })})`, 'calendar-range', nextMonday],
			[t('date.inAWeek'), 'calendar-plus', CalendarDate.addDays(date || this.today, 7)]
		];
		dateChoices.forEach(([label, icon, value]) => {
			if (value === date) return;
			menu.addItem(i => i.setTitle(label).setIcon(icon).onClick(() => this.moveTask(task, value)));
		});
		menu.addItem(i => i.setTitle(t('cal.pickDate')).setIcon('calendar-days').onClick(() => {
			this.popover.open(chip, {
				title: t('cal.newDate'),
				type: 'date',
				initialValue: date || this.today,
				onSubmit: (val) => this.moveTask(task, CalendarDate.normalize(val))
			});
		}));
		if (date) menu.addItem(i => i.setTitle(t('cal.removeDate')).setIcon('calendar-x').onClick(() => this.moveTask(task, null)));
		menu.addSeparator();

		this.addTaskMetaItems(menu, task, chip);
		menu.addSeparator();

		menu.addItem(i => {
			i.setTitle(t('cal.deleteTask')).setIcon('trash-2').onClick(() => {
				new ConfirmModal(this.app, t('cal.deleteTaskConfirm', { title: this.displayTitle(task.title) }), t('cal.deleteTaskDesc'), asyncHandler(async () => {
					const ok = await this.writer.deleteTask(task);
					new Notice(ok ? t('cal.taskDeleted', { title: this.displayTitle(task.title) }) : t('cal.taskGone', { title: task.title }));
				})).open();
			});
			(i as unknown as { setWarning?: (w: boolean) => void }).setWarning?.(true);
		});

		menu.showAtMouseEvent(e);
	}

	/** Fenêtre de création d'une tâche, pré-remplie avec le jour visé et le type de date affiché. */
	private promptNewTask(day: string, text = ''): void {
		this.popover.close();
		this.hidePeek();
		const section = (this.plugin.settings.taskInsertHeading || '').trim();
		new NewTaskModal(this.app, {
			draft: { text, date: day, dateField: this.state.dateField },
			destination: t('cal.todayDaily', { section: section ? t('cal.todayDailySection', { section }) : '' }),
			onSubmit: (d) => this.createTask(d.text, d.date, { dateField: d.dateField, priority: d.priority })
		}).open();
	}

	/** Ajoute la tâche dans la note quotidienne du jour (créée si besoin). */
	private async createTask(
		title: string,
		day: string,
		opts: { dateField?: CalendarDateField; priority?: TaskPriority | null } = {}
	): Promise<void> {
		const clean = title.trim();
		if (!clean) return;
		const settings = this.plugin.settings;
		const dateField = opts.dateField ?? this.state.dateField;
		let line = dateField === 'scheduled'
			? TaskMutator.setScheduledDate(`- [ ] ${clean}`, day, settings)
			: TaskMutator.setDueDate(`- [ ] ${clean}`, day, settings);
		if (opts.priority && opts.priority !== 'normal') line = TaskMutator.setPriority(line, opts.priority, settings);
		line = TaskMutator.setCreatedDate(line, this.today, settings);
		try {
			const vaultContext = new VaultContextService(this.app, settings);
			const daily = await vaultContext.getOrCreateDailyNote(this.today, settings.dailyNoteTemplatePath);
			if (!daily.file) throw new Error(t('cal.dailyNotFound'));
			// Même emplacement que les autres tâches créées par le plugin : la section des nouvelles
			// tâches (réglage), sinon une section de tâches reconnue. Une tâche proche déjà présente
			// n'est jamais remplacée : c'est une saisie explicite.
			await this.app.vault.process(daily.file, (content) =>
				ActionExecutor.insertTaskIntoNoteContent(content, line, settings.taskInsertHeading || '', { replaceSimilar: false }));
			new Notice(t('cal.taskAdded', { name: daily.file.basename }), 2500);
		} catch (err) {
			new Notice(t('cal.createFailed', { message: err instanceof Error ? err.message : String(err) }));
		}
	}

	/* ======================================================================
	   Glisser-déposer (pointer events : souris, stylet et tactile)
	   ====================================================================== */

	/** Le menu contextuel natif d'un appui long au doigt est ignoré : l'appui long déplace. */
	private isTouchHold(): boolean {
		return Boolean((this.drag && this.drag.pointerType !== 'mouse')
			|| (this.gridDrag && this.gridDrag.pointerType !== 'mouse')
			|| (this.gridSelection && this.gridSelection.pointerType !== 'mouse'));
	}

	private onChipPointerDown(e: PointerEvent, item: DragItem, chip: HTMLElement): void {
		if (e.button !== 0 || this.drag) return;
		this.hidePeek();
		const rect = chip.getBoundingClientRect();
		this.drag = {
			...item,
			sourceEl: chip,
			pointerId: e.pointerId,
			startX: e.clientX,
			startY: e.clientY,
			lastX: e.clientX,
			lastY: e.clientY,
			offsetX: e.clientX - rect.left,
			offsetY: e.clientY - rect.top,
			pointerType: e.pointerType,
			active: false,
			viewLeft: this.viewLeft(),
			trail: [{ x: e.clientX, y: e.clientY, t: e.timeStamp }],
			doc: chip.doc
		};

		if (e.pointerType !== 'mouse') {
			// Tactile : appui long, doigt immobile, pour attraper la tâche ; sinon on laisse
			// défiler la vue ou glisser la barre latérale
			this.drag.holdTimer = window.setTimeout(() => {
				const d = this.drag;
				if (!d || d.active) return;
				if (viewShifted(d.viewLeft, this.viewLeft())) this.cancelDrag();
				else this.startDrag();
			}, TOUCH_HOLD_MS);
		}

		const doc = this.drag.doc;
		doc.addEventListener('pointermove', this.onPointerMove, { passive: false });
		doc.addEventListener('pointerup', this.onPointerUp);
		doc.addEventListener('pointercancel', this.onPointerCancel);
		doc.addEventListener('keydown', this.onDragKey, true);
		doc.addEventListener('touchmove', this.onTouchMove, { passive: false });
	}

	private onTouchMove = (e: TouchEvent): void => {
		if (this.drag?.active) e.preventDefault();
	};

	private onPointerMove = (e: PointerEvent): void => {
		const d = this.drag;
		if (!d || e.pointerId !== d.pointerId) return;
		d.lastX = e.clientX;
		d.lastY = e.clientY;
		pushSample(d.trail, { x: e.clientX, y: e.clientY, t: e.timeStamp });
		const dist = Math.hypot(e.clientX - d.startX, e.clientY - d.startY);

		if (!d.active) {
			if (d.pointerType === 'mouse') {
				if (dist > 5) this.startDrag();
			} else if (dist > TOUCH_SLOP_PX) {
				// L'utilisateur fait défiler ou balaie la barre latérale : on abandonne
				this.cancelDrag();
			}
			return;
		}

		e.preventDefault();
		// Le panneau glisse sous le doigt : Obsidian referme la barre latérale, rien à déposer
		if (d.pointerType !== 'mouse' && viewShifted(d.viewLeft, this.viewLeft())) {
			this.cancelDrag();
			return;
		}
		this.positionGhost(e.clientX, e.clientY);
		this.updateDropTarget(e.clientX, e.clientY);
		this.autoScroll();
	};

	private onPointerUp = (e: PointerEvent): void => {
		const d = this.drag;
		if (!d || e.pointerId !== d.pointerId) return;
		if (!d.active) {
			this.cleanupDrag();
			return;
		}
		if (this.isAccidentalTouchDrop(d, e)) {
			this.cancelDrag();
			return;
		}
		const target = d.target;
		const { task, event, eventDay, entry } = d;
		this.suppressClickUntil = Date.now() + 250;
		this.cleanupDrag();

		// Même règle que dans la grille : au doigt, l'appui long déplace, et le menu du bloc
		// (appui simple) donne accès à la fiche.

		if (target && target.dataset.dropDate !== undefined) {
			const date = target.dataset.dropDate || null;
			if (event && date && target.dataset.gridDay && this.isOneDayEvent(event)) {
				// Événement « journée » lâché dans la grille : il reçoit l'heure visée
				const start = Math.min(this.gridHorizon() - this.gridSnap(), this.minuteAt(target, d.lastY));
				void this.moveEventTo(event, date, start, start + 60);
			}
			else if (event && eventDay && date) void this.moveEvent(event, CalendarDate.diffDays(eventDay, date));
			else if (entry && date) {
				// Déposée dans la grille horaire : l'entrée prend l'heure visée
				if (target.dataset.gridDay) {
					const start = Math.min(this.gridHorizon() - this.gridSnap(), this.minuteAt(target, d.lastY));
					const duration = entry.end !== null && entry.end > entry.start ? entry.end - entry.start : null;
					void this.moveEntry(entry, date, start, duration !== null ? Math.min(this.gridHorizon(), start + duration) : null);
				} else {
					void this.moveEntry(entry, date, entry.start, entry.end);
				}
			}
			else if (task && date && target.dataset.gridDay) {
				// Tâche de journée lâchée dans la grille : elle devient une tâche horodatée
				void this.scheduleTaskAt(task, date, Math.min(this.gridHorizon() - this.gridSnap(), this.minuteAt(target, d.lastY)));
			}
			else if (task) void this.moveTask(task, date);
		} else if (this.pendingRender) {
			this.renderPreservingScroll();
		}
	};

	private onPointerCancel = (): void => this.cancelDrag();

	private onDragKey = (e: KeyboardEvent): void => {
		if (e.key === 'Escape' && this.drag) {
			e.preventDefault();
			e.stopPropagation();
			this.cancelDrag();
		}
	};

	private startDrag(): void {
		const d = this.drag;
		if (!d) return;
		d.active = true;
		this.popover.close();

		// Étiquette compacte : ce qui est tenu, puis le jour visé dans une pastille
		const ghost = d.doc.body.createDiv({ cls: 'sbm-tcal-ghost' });
		ghost.style.setProperty('--chip-accent', getComputedStyle(d.sourceEl).getPropertyValue('--chip-accent'));
		if (d.task) ghost.createSpan({ cls: 'sbm-tcal-check' });
		ghost.createSpan({ cls: 'sbm-tcal-ghost-title', text: d.sourceEl.querySelector('.sbm-tcal-chip-title')?.textContent || '' });
		d.ghostLabel = ghost.createSpan({ cls: 'sbm-tcal-ghost-label' });
		d.ghost = ghost;
		d.offsetX = Math.min(d.offsetX, 48);
		// Sous la souris, ou au-dessus du doigt que la main prolonge : le jour visé reste visible
		d.offsetY = d.pointerType === 'mouse' ? -14 : 58;

		d.sourceEl.addClass('is-drag-source');
		this.markDragging(d);
		d.doc.body.addClass('sbm-tcal-dragging');
		if (navigator.vibrate && d.pointerType === 'touch') {
			try { navigator.vibrate(12); } catch { /* ignore */ }
		}

		this.positionGhost(d.lastX, d.lastY);
		this.updateDropTarget(d.lastX, d.lastY);
	}

	/** La zone « retirer la date » n'apparaît que pour une tâche qui en a une. */
	private markDragging(d: DragSession): void {
		this.rootEl.addClass('is-dragging');
		this.rootEl.toggleClass('is-dragging-task', Boolean(d.task && getTaskDate(d.task, this.state.dateField)));
	}

	private positionGhost(x: number, y: number): void {
		const d = this.drag;
		if (!d?.ghost) return;
		// Près du bord droit, l'étiquette glisse vers la gauche plutôt que de sortir de l'écran
		const maxX = this.viewWin().innerWidth - d.ghost.offsetWidth - 8;
		d.ghost.style.transform = `translate3d(${Math.max(8, Math.min(x - d.offsetX, maxX))}px, ${Math.max(4, y - d.offsetY)}px, 0)`;
	}

	/** Annonce la cible dans l'étiquette glissée (vide : rien ne changerait). */
	private setGhostLabel(d: DragSession, text: string): void {
		d.ghostLabel?.setText(text);
		d.ghost?.toggleClass('has-target', Boolean(text));
		this.positionGhost(d.lastX, d.lastY);
	}

	private updateDropTarget(x: number, y: number): void {
		const d = this.drag;
		if (!d) return;
		const el = d.doc.elementFromPoint(x, y) as HTMLElement | null;
		const inView = el && this.rootEl.contains(el);

		// Survol des flèches : change de période après un court délai
		const nav = inView ? el.closest<HTMLElement>('[data-drop-nav], [data-drop-month]') : null;
		if (nav !== d.navTarget) {
			if (d.navTimer) window.clearTimeout(d.navTimer);
			d.navTarget?.removeClass('is-drop-nav');
			d.navTarget = nav;
			if (nav) {
				nav.addClass('is-drop-nav');
				const month = nav.dataset.dropMonth;
				const dir = Number(month ?? nav.dataset.dropNav);
				const repeat = () => {
					if (!this.drag || this.drag.navTarget !== nav) return;
					this.shiftDuringDrag(dir, month !== undefined);
					this.drag.navTimer = window.setTimeout(repeat, 800);
				};
				d.navTimer = window.setTimeout(repeat, 550);
			}
		}

		const target = inView ? el.closest<HTMLElement>('[data-drop-date]') : null;
		// Tâche de journée au-dessus de la grille horaire : l'heure visée suit le pointeur
		const takesTime = d.task ? this.timedTasksAvailable() && d.task.subtasks.length === 0 : Boolean(d.event && this.isOneDayEvent(d.event));
		if (target && target.dataset.gridDay && takesTime) {
			if (target !== d.target) {
				d.target?.removeClass('is-drop-target');
				d.target = target;
				target.addClass('is-drop-target');
			}
			const start = Math.min(this.gridHorizon() - this.gridSnap(), this.minuteAt(target, y));
			this.setGhostLabel(d, `${this.dropDayLabel(target.dataset.dropDate as string)}, ${gridClock(start)}`);
			return;
		}
		if (target === d.target) return;
		d.target?.removeClass('is-drop-target');
		d.target = target;

		if (!target) {
			this.setGhostLabel(d, '');
			return;
		}
		target.addClass('is-drop-target');
		const date = target.dataset.dropDate || null;
		// Un événement ou une entrée de note quotidienne ne peut pas être « sans date »
		if ((d.event || d.entry) && !date) {
			target.removeClass('is-drop-target');
			d.target = null;
			this.setGhostLabel(d, '');
			return;
		}
		const current = d.event ? d.eventDay || null : d.entry ? d.entry.date : getTaskDate(d.task as ObsidianTask, this.state.dateField);
		this.setGhostLabel(d, date === current ? '' : date ? this.dropDayLabel(date) : t('cal.undated'));
	}

	private dropDayLabel(date: string): string {
		return CalendarDate.format(date, { weekday: 'long', day: 'numeric' });
	}

	/** Change de période pendant un glisser sans casser la session. */
	private shiftDuringDrag(dir: number, miniMonth = false): void {
		const d = this.drag;
		if (!d) return;
		d.target = null;
		if (miniMonth) this.shiftMiniMonth(dir);
		else this.shift(dir);
		// La source a été détruite par le rendu : on la remplace si elle est encore visible
		const key = d.event ? eventKey(d.event) : d.entry ? entryKey(d.entry) : taskKey(d.task as ObsidianTask);
		const fresh = this.rootEl.querySelector<HTMLElement>(`.sbm-tcal-chip[data-key="${CSS.escape(key)}"]`);
		if (fresh) {
			fresh.addClass('is-drag-source');
			d.sourceEl = fresh;
		}
		this.markDragging(d);
		this.updateDropTarget(d.lastX, d.lastY);
	}

	private autoScroll(): void {
		const d = this.drag;
		if (!d || d.scrollRaf) return;
		const win = d.doc.defaultView ?? window;
		const step = () => {
			const drag = this.drag;
			if (!drag?.active) return;
			drag.scrollRaf = undefined;
			const el = drag.doc.elementFromPoint(drag.lastX, drag.lastY) as HTMLElement | null;
			const scroller = el?.closest<HTMLElement>('[data-scroll-id], [data-scroll-axis="x"]');
			if (!scroller || !this.rootEl.contains(scroller)) return;
			const rect = scroller.getBoundingClientRect();
			if (scroller.dataset.scrollAxis === 'x') {
				const xEdge = 36;
				let dx = 0;
				if (drag.lastX < rect.left + xEdge) dx = -Math.ceil((rect.left + xEdge - drag.lastX) / 3);
				else if (drag.lastX > rect.right - xEdge) dx = Math.ceil((drag.lastX - (rect.right - xEdge)) / 3);
				if (dx !== 0) {
					scroller.scrollLeft += dx;
					this.updateDropTarget(drag.lastX, drag.lastY);
					drag.scrollRaf = win.requestAnimationFrame(step);
				}
				return;
			}
			const edge = 48;
			let dy = 0;
			if (drag.lastY < rect.top + edge) dy = -Math.ceil((rect.top + edge - drag.lastY) / 4);
			else if (drag.lastY > rect.bottom - edge) dy = Math.ceil((drag.lastY - (rect.bottom - edge)) / 4);
			if (dy !== 0) {
				scroller.scrollTop += dy;
				this.updateDropTarget(drag.lastX, drag.lastY);
				drag.scrollRaf = win.requestAnimationFrame(step);
			}
		};
		d.scrollRaf = win.requestAnimationFrame(step);
	}

	private cancelDrag(): void {
		if (!this.drag) return;
		const wasActive = this.drag.active;
		this.cleanupDrag();
		if (wasActive) this.suppressClickUntil = Date.now() + 250;
		if (this.pendingRender) this.renderPreservingScroll();
	}

	private cleanupDrag(): void {
		const d = this.drag;
		if (!d) return;
		if (d.holdTimer) window.clearTimeout(d.holdTimer);
		if (d.navTimer) window.clearTimeout(d.navTimer);
		if (d.scrollRaf) (d.doc.defaultView ?? window).cancelAnimationFrame(d.scrollRaf);
		d.ghost?.remove();
		d.target?.removeClass('is-drop-target');
		d.navTarget?.removeClass('is-drop-nav');
		d.sourceEl.removeClass('is-drag-source');
		this.rootEl?.removeClass('is-dragging', 'is-dragging-task');
		d.doc.body.removeClass('sbm-tcal-dragging');
		d.doc.removeEventListener('pointermove', this.onPointerMove);
		d.doc.removeEventListener('pointerup', this.onPointerUp);
		d.doc.removeEventListener('pointercancel', this.onPointerCancel);
		d.doc.removeEventListener('keydown', this.onDragKey, true);
		d.doc.removeEventListener('touchmove', this.onTouchMove);
		this.drag = null;
	}

	/* ======================================================================
	   Ruban des jours défilant (mode compact)
	   Une fenêtre de STRIP_SPAN jours est rendue ; elle est recentrée
	   silencieusement quand on approche d'un bord, ce qui donne un défilement infini.
	   ====================================================================== */

	private renderStrip(container: HTMLElement, buckets: Map<string, ObsidianTask[]>): void {
		const previousVisible = this.stripFirstVisible;
		const target = this.stripPendingTarget || this.stripFirstVisible || CalendarDate.startOfWeek(this.state.anchor);
		this.stripPendingTarget = null;

		// Recentre la fenêtre si la cible en sort (ou s'approche trop d'un bord)
		const offset = this.stripOrigin ? CalendarDate.diffDays(this.stripOrigin, target) : -1;
		if (!this.stripOrigin || offset < STRIP_EDGE || offset > STRIP_SPAN - 7 - STRIP_EDGE) {
			this.stripOrigin = CalendarDate.addDays(target, -STRIP_LEAD);
		}

		const wrap = container.createDiv({ cls: 'sbm-tcal-strip-wrap' });
		const strip = wrap.createDiv({ cls: 'sbm-tcal-strip' });
		strip.dataset.scrollAxis = 'x';
		this.stripEl = strip;
		this.stripBuckets = buckets;
		this.fillStrip();

		strip.addEventListener('scroll', () => this.onStripScroll(), { passive: true });
		strip.addEventListener('wheel', (e) => this.onStripWheel(e), { passive: false });
		this.attachStripPan(strip);

		// Position initiale : on part de l'ancienne position puis on glisse en douceur vers la cible
		this.viewWin().requestAnimationFrame(() => {
			if (this.stripEl !== strip) return;
			const animate = Boolean(previousVisible && previousVisible !== target);
			this.scrollStripTo(previousVisible && animate ? previousVisible : target, false);
			if (animate) this.scrollStripTo(target, true);
			this.stripFirstVisible = target;
			this.updateStripTitle();
		});
	}

	private fillStrip(): void {
		const strip = this.stripEl;
		const origin = this.stripOrigin;
		if (!strip || !origin) return;
		strip.empty();
		for (let i = 0; i < STRIP_SPAN; i++) {
			const day = CalendarDate.addDays(origin, i);
			const dayTasks = this.stripBuckets.get(day) || [];
			const pill = strip.createDiv({ cls: 'sbm-tcal-pill' });
			this.decorateDayCell(pill, day);
			if (day === this.state.anchor) pill.addClass('is-selected');
			pill.createDiv({ cls: 'sbm-tcal-pill-name', text: CalendarDate.format(day, { weekday: 'narrow' }) });
			pill.createDiv({ cls: 'sbm-tcal-pill-num', text: String(Number(day.slice(8))) });
			this.renderDots(pill, day, dayTasks);
			pill.addEventListener('click', () => {
				if (Date.now() < this.suppressClickUntil) return;
				this.state.anchor = day;
				this.saveState();
				this.renderPreservingScroll();
				if (this.state.compactMode !== 'day') this.scrollToDay(day);
			});
		}
	}

	/** Largeur d'un jour dans le ruban (pastille + espacement). */
	private stripStep(): number {
		const strip = this.stripEl;
		if (!strip) return 1;
		const pills = strip.children;
		if (pills.length >= 2) {
			const step = (pills[1] as HTMLElement).offsetLeft - (pills[0] as HTMLElement).offsetLeft;
			if (step > 0) return step;
		}
		return Math.max(1, strip.clientWidth / 7);
	}

	private scrollStripTo(day: string, smooth: boolean): void {
		const strip = this.stripEl;
		if (!strip || !this.stripOrigin) return;
		const left = CalendarDate.diffDays(this.stripOrigin, day) * this.stripStep();
		strip.scrollTo({ left, behavior: smooth ? 'smooth' : 'auto' });
	}

	private firstVisibleIndex(): number {
		const strip = this.stripEl;
		if (!strip) return 0;
		return Math.round(strip.scrollLeft / this.stripStep());
	}

	private onStripScroll(): void {
		const strip = this.stripEl;
		if (!strip || !this.stripOrigin) return;
		const idx = this.firstVisibleIndex();
		this.stripFirstVisible = CalendarDate.addDays(this.stripOrigin, idx);
		this.updateStripTitle();

		// Prolonge le ruban une fois le défilement terminé (évite les à-coups pendant le geste)
		if (this.stripIdleTimer) window.clearTimeout(this.stripIdleTimer);
		this.stripIdleTimer = window.setTimeout(() => {
			this.stripIdleTimer = undefined;
			this.wheelTargetIdx = null;
			this.extendStripIfNeeded();
		}, 140);
	}

	private extendStripIfNeeded(): void {
		const strip = this.stripEl;
		if (!strip || !this.stripOrigin || this.stripPanning) return;
		const idx = this.firstVisibleIndex();
		if (idx >= STRIP_EDGE && idx <= STRIP_SPAN - 7 - STRIP_EDGE) return;
		const first = CalendarDate.addDays(this.stripOrigin, idx);
		this.stripOrigin = CalendarDate.addDays(first, -STRIP_LEAD);
		this.fillStrip();
		strip.scrollLeft = STRIP_LEAD * this.stripStep();
		if (this.drag?.active) this.updateDropTarget(this.drag.lastX, this.drag.lastY);
		// Les pastilles ont été recréées : la cible d'un bloc glissé est retrouvée sous le pointeur
		if (this.gridDrag?.active) this.updateGridDrag();
	}

	/** Molette verticale → un jour par cran ; défilement horizontal natif (pavé tactile) conservé. */
	private onStripWheel(e: WheelEvent): void {
		const strip = this.stripEl;
		if (!strip) return;
		if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
		e.preventDefault();
		const px = e.deltaMode === 1 ? e.deltaY * 40 : e.deltaMode === 2 ? e.deltaY * strip.clientWidth : e.deltaY;
		this.wheelAccumulator += px;
		const threshold = Math.abs(px) >= 50 ? 1 : 40;
		if (Math.abs(this.wheelAccumulator) < threshold) return;
		const days = Math.abs(px) >= 50 ? Math.sign(this.wheelAccumulator) : Math.trunc(this.wheelAccumulator / 40);
		this.wheelAccumulator = 0;
		if (this.wheelTargetIdx === null) this.wheelTargetIdx = this.firstVisibleIndex();
		this.wheelTargetIdx += days;
		strip.scrollTo({ left: this.wheelTargetIdx * this.stripStep(), behavior: 'smooth' });
	}

	/** Glisser à la souris pour faire défiler le ruban (le tactile utilise le défilement natif). */
	private attachStripPan(strip: HTMLElement): void {
		let startX = 0;
		let startLeft = 0;
		let pointerId: number | null = null;

		strip.addEventListener('pointerdown', (e) => {
			if (e.pointerType !== 'mouse' || e.button !== 0 || this.drag) return;
			pointerId = e.pointerId;
			startX = e.clientX;
			startLeft = strip.scrollLeft;
		});
		strip.addEventListener('pointermove', (e) => {
			if (pointerId !== e.pointerId) return;
			const dx = e.clientX - startX;
			if (!this.stripPanning && Math.abs(dx) > 5) {
				this.stripPanning = true;
				strip.addClass('is-panning');
				strip.setPointerCapture(e.pointerId);
			}
			if (this.stripPanning) strip.scrollLeft = startLeft - dx;
		});
		const end = (e: PointerEvent) => {
			if (pointerId !== e.pointerId) return;
			pointerId = null;
			if (!this.stripPanning) return;
			this.stripPanning = false;
			this.suppressClickUntil = Date.now() + 250;
			strip.removeClass('is-panning');
			if (strip.hasPointerCapture(e.pointerId)) strip.releasePointerCapture(e.pointerId);
			strip.scrollTo({ left: this.firstVisibleIndex() * this.stripStep(), behavior: 'smooth' });
		};
		strip.addEventListener('pointerup', end);
		strip.addEventListener('pointercancel', end);
	}

	/**
	 * Le titre est le jour choisi. Quand on fait défiler le ruban au-delà, il donne le mois des
	 * jours visibles, pour ne pas chercher à l'aveugle.
	 */
	private updateStripTitle(): void {
		if (this.layout !== 'compact' || this.state.miniMonthOpen || !this.titleTextEl || !this.stripFirstVisible) return;
		const first = this.stripFirstVisible;
		const last = CalendarDate.addDays(first, 6);
		const away = this.state.anchor < first || this.state.anchor > last;
		this.rootEl.toggleClass('is-strip-away', away);
		if (!away) {
			this.fitDayTitle();
			return;
		}
		const text = first.slice(0, 7) === last.slice(0, 7)
			? CalendarDate.format(first, { month: 'long', year: 'numeric' })
			: first.slice(0, 4) === last.slice(0, 4)
				? `${CalendarDate.format(first, { month: 'short' })} – ${CalendarDate.format(last, { month: 'short', year: 'numeric' })}`
				: `${CalendarDate.format(first, { month: 'short', year: 'numeric' })} – ${CalendarDate.format(last, { month: 'short', year: 'numeric' })}`;
		this.titleTextEl.setText(text.charAt(0).toUpperCase() + text.slice(1));
		delete this.titleTextEl.dataset.fit;
	}
}

