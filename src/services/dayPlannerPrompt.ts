import { DayConstraints, PlacedBlock, PlanBlock, baseId, dayClock, dayMinutes, emptyConstraints, fold } from '../models/dayPlanner';
import { toText } from '../utils/text';
import { ADD, BusyItem, sameAdd } from './dayPlannerEngine';

/* ==========================================================================
   Planning dans le chat : l'IA traduit ce que dit l'utilisateur en petits
   changements vérifiés ; c'est le moteur qui choisit les heures.
   ========================================================================== */

/** Outil appelé par l'IA pour créer ou modifier le planning. */
export const PLAN_TOOL = 'update_day_plan';
/** Outil qui compare les durées de la semaine type au temps noté. */
export const DURATIONS_TOOL = 'compare_durations';

/** « /planning », seul ou suivi de texte. */
export const isPlanningCommand = (text: string): boolean => /^\s*\/planning(\s|$)/i.test(text);

/** Demande de planning, et pas seulement une chose à retenir pour ce jour. */
export const asksPlan = (text: string): boolean => /\bplanning\b|\b(?:prepar|organis|planifi)|\b(?:plan|schedule|organi[sz]e)\b/.test(fold(text));

const RESTART = /\b(?:de|a) zero\b|\b(?:refai[st]|refaire|recommence[rz]?) (?:tout|(?:le|un|mon|ma|la) (?:planning|journee))|\bnouveau planning|from scratch|start over|\b(?:redo|rebuild) (?:everything|the (?:plan|day)|my (?:plan|day))|\bnew plan\b/;

/** Demande claire de tout refaire : la seule façon d'effacer un planning en cours. */
export const wantsRestart = (text: string): boolean => RESTART.test(fold(text));

const CLAIM_FR = /\bj(?:e|'ai|'y)?\s*(?:(?:le|la|les|l'|te|vous|t'|y|ai|viens de|donc|bien|immediatement|maintenant|egalement|aussi)\s*)*(?:modifi|reinitiali|report|reviens|repren|replac|retabli|redui|termin|prepar\w* (?:votre|ton|le) planning|decal|deplac|avanc|repouss|ajout|retir|enlev|reintegr|integr|remet|remis|supprim|marqu|fusionn|recalcul|raccourc|rallong|prolong|annul|considere)/;
const CLAIM_EN = /\bi(?:'ve| have|'ll| will|'m)?\s+(?:now\s+|just\s+)?(?:mov|add|remov|mark|updat|adjust|shift|reschedul|shorten|extend|put)/;
const CLAIM_PLAN = /planning (?:est |a ete )?(?:mis a jour|corrige|modifie|recalcule)|(?:plan|schedule) (?:is |has been )?(?:updated|corrected)/;

/** Ligne de résultat écrite par l'IA au lieu du programme : « - Retiré : dîner », « Planning à jour. » */
const RESULT_LINE = /^\s*[-*•]\s*(?:(?:ajoute|retire|deplace|termine|dans le planning|retenu[^:]*|added|removed|moved|already planned|kept[^:]*)\s*:|.*\d{1,2}[:h]\d{2}.*(?:→|->)|.*:\s*(?:retire|ajoute|removed|added)e?s?\.?\s*$)|^\s*(?:planning a jour|plan updated)\s*\.?\s*$/;
/** Seulement sous un vrai résultat : titre de jour, ou « - pause : 15:10 – 15:50 » */
const RESULT_REST = /^\s*\*\*[^*]+\*\*\s*:?\s*$|^\s*[-*•].*\d{1,2}[:h]\d{2}\s*[–-]\s*\d{1,2}[:h]\d{2}\s*$/;

export const dropImitations = (text: string): string =>
	text.split('\n').filter(line => !RESULT_LINE.test(fold(line)) && !RESULT_REST.test(line)).join('\n').trim();

/** L'IA écrit-elle un planning ou un changement comme s'il était fait ? Les questions ne comptent pas. */
export function claimsPlanChange(text: string): boolean {
	const lines = fold(text).split('\n');
	if (lines.filter(l => /\d{1,2}[:h]\d{2}\s*(?:-|–|a|to)\s*\d{1,2}[:h]\d{2}/.test(l)).length >= 3 || lines.some(l => RESULT_LINE.test(l))) return true;
	return (lines.join('\n').match(/[^.!?\n]+[.!?]?/g) ?? []).some(s => !s.trim().endsWith('?') && (CLAIM_FR.test(s) || CLAIM_EN.test(s) || CLAIM_PLAN.test(s)));
}

export const CLAIM_FEEDBACK = `Message du programme : ta réponse annonce un planning ou un changement, mais tu n'as pas appelé \`${PLAN_TOOL}\`, donc rien n'a changé. S'il s'agit du planning du jour, appelle l'outil maintenant avec les "ops" nécessaires. Sinon, redonne ta réponse sans annoncer de changement. Dans les deux cas, ne t'excuse pas et ne parle pas de ce message : l'utilisateur ne le voit pas.`;

const KIND_LABEL = { fixed: 'heure fixe', essential: 'essentiel', flexible: 'souple', filler: 'remplissage' } as const;
export const PRIVATE_LABEL = 'bloc privé';

export const maskPrivate = <T extends { label: string; private?: boolean }>(blocks: T[]): T[] =>
	blocks.map(b => (b.private ? { ...b, label: PRIVATE_LABEL } : b));

/** Intitulés seuls (« pas de place », « supposé fait »), sans ceux des blocs privés. */
export const maskLabels = (labels: string[], blocks: PlanBlock[]): string[] =>
	labels.map(label => (blocks.some(b => b.private && b.label === label) ? PRIVATE_LABEL : label));

export const busyId = (b: { start: number; label: string }): string => `busy:${b.start}:${fold(b.label)}`;
const addId = (label: string): string => `${ADD}${fold(label)}`;

/** Identifiants courts et neutres donnés à l'IA : les identifiants réels contiennent l'intitulé. */
interface PlanRef {
	alias: string;
	id: string;
	label: string;
	kind: 'week' | 'add' | 'busy';
	index: number;
}

/** `prefix` : les identifiants d'un autre jour que celui en cours ne se confondent pas avec les siens. */
export function planRefs(blocks: PlanBlock[], constraints: DayConstraints | undefined, prefix = ''): PlanRef[] {
	return [
		...maskPrivate(blocks).map((b, index): PlanRef => ({ alias: `${prefix}b${index + 1}`, id: b.id, label: b.label, kind: 'week', index })),
		...(constraints?.add ?? []).map((a, index): PlanRef => ({ alias: `${prefix}a${index + 1}`, id: addId(a.label), label: a.label, kind: 'add', index })),
		...(constraints?.busy ?? []).map((b, index): PlanRef => ({ alias: `${prefix}m${index + 1}`, id: busyId(b), label: b.label, kind: 'busy', index }))
	];
}

/** Planning en texte pour l'IA ; un bloc privé n'a pas d'intitulé. */
export function planLines(placed: PlacedBlock[], refs: PlanRef[] = []): string[] {
	return maskPrivate(placed).map(b => {
		const alias = refs.find(r => r.id === baseId(b.id))?.alias;
		return `- ${alias ? `${alias} | ` : ''}${dayClock(b.start)}${b.end > b.start ? ` - ${dayClock(b.end)}` : ''} ${b.label}`;
	});
}

export interface PlanningContext {
	blocks: PlanBlock[];
	busy: BusyItem[];
	now: number;
	weekday: string;
	/** Repas dont l'heure est venue : à demander */
	meals: PlanBlock[];
	/** Routines supposées faites */
	assumed: string[];
	constraints?: DayConstraints;
	/** Planning enregistré aujourd'hui */
	plan: PlacedBlock[];
	/** Ce qui est déjà noté dans la note du jour ou marqué fait */
	doneToday: string[];
	/** Blocs retirés ou faits depuis le calendrier ou la note */
	removed: string[];
	/** « /planning » vient d'être tapé : tout est refait */
	fresh: boolean;
	/** Tâches retenues par le briefing */
	tasks: string[];
	/** Note de semaine type absente */
	noWeek: boolean;
	/** Consignes de l'utilisateur (réglages) */
	instructions: string;
}

/** Autre jour dont il est question dans la conversation. */
export interface OtherDayContext extends Pick<PlanningContext, 'blocks' | 'busy' | 'constraints' | 'plan' | 'removed' | 'fresh'> {
	date: string;
	/** « mardi 29 décembre » */
	title: string;
	prefix: string;
	/** Choses déjà retenues, planning pas encore fait */
	pending?: boolean;
}

function dayLists(ctx: Pick<PlanningContext, 'blocks' | 'constraints' | 'plan' | 'removed'>, refs: PlanRef[], away: string): { plan: string; usual: string } {
	const alias = (id: string): string => refs.find(r => r.id === id)?.alias ?? '';
	const planned = new Set(ctx.plan.map(b => baseId(b.id)));
	const state = (b: PlanBlock): string => {
		if (ctx.constraints?.done.includes(b.id)) return ' | déjà fait';
		if (ctx.constraints?.skip.includes(b.id) || ctx.removed.includes(b.id)) return ` | retiré ${away}`;
		// La condition désigne l'autre bloc par son identifiant neutre : il peut être privé
		const name = b.onlyWith ?? b.unless;
		const target = name ? ctx.blocks.find(o => !o.onlyWith && !o.unless && fold(o.label).includes(name)) : undefined;
		return target ? ` | ${b.onlyWith ? 'seulement avec' : 'seulement sans'} ${alias(target.id)}` : '';
	};
	return {
		plan: planLines(ctx.plan, refs).join('\n'),
		usual: maskPrivate(ctx.blocks)
			.filter(b => !planned.has(b.id))
			.map(b => `- ${alias(b.id)} | ${dayClock(b.start)}${b.duration ? `, ${b.duration} min` : ' (repère)'} | ${KIND_LABEL[b.kind]} | ${b.label}${state(b)}`).join('\n')
	};
}

const takenTimes = (busy: BusyItem[], from: number): string => busy.filter(b => b.end > from).map(b => `${dayClock(b.start)}-${dayClock(b.end)}`).join(', ') || 'aucun';

/** Ce que l'IA doit savoir d'un autre jour pour le préparer. */
export function otherDaySection(ctx: OtherDayContext): string {
	const refs = planRefs(ctx.blocks, ctx.constraints, ctx.prefix);
	const { plan, usual } = dayLists(ctx, refs, 'ce jour-là');
	const kept = ctx.pending ? refs.filter(r => r.kind !== 'week').map(r => `- ${r.alias} | ${r.label}`).join('\n') : '';
	return `AUTRE JOUR : ${ctx.title}, "day": "${ctx.date}". Ses identifiants commencent par « ${ctx.prefix} ».
SON PLANNING :
${plan || (kept ? `pas encore fait, mais déjà retenu pour ce jour :\n${kept}` : 'aucun pour l\'instant')}
${ctx.plan.length ? 'SES AUTRES BLOCS HABITUELS, absents du planning' : 'SES BLOCS HABITUELS'} :
${usual || 'aucun'}
SES MOMENTS DÉJÀ PRIS : ${takenTimes(ctx.busy, 0)}${ctx.fresh ? '\nIl vient de demander le planning de ce jour : c\'est de ce jour qu\'il parle.' : ''}`;
}

/**
 * Consignes ajoutées au chat. Les blocs privés n'ont pas d'intitulé, et les moments pris
 * n'ont que des heures : leurs titres ne servent à rien ici.
 */
export function planningInstructions(ctx: PlanningContext, other?: OtherDayContext): string {
	const refs = planRefs(ctx.blocks, ctx.constraints);
	const alias = (id: string): string => refs.find(r => r.id === id)?.alias ?? '';
	const { plan, usual } = dayLists(ctx, refs, 'aujourd\'hui');

	return `

PLANNING DE LA JOURNÉE (cette section passe avant les règles précédentes)
Tu peux créer et modifier le planning d'aujourd'hui, ou d'un jour à venir, à tout moment de la conversation avec l'outil \`${PLAN_TOOL}\`. Tu traduis ce que dit l'utilisateur en changements ; un programme choisit les heures, enregistre et affiche le planning sous ta réponse. Si son message n'a pas de rapport avec l'organisation de sa journée, ignore cette section.

Nous sommes ${ctx.weekday}, il est ${dayClock(ctx.now)}.

PLANNING ACTUEL (identifiant | heure et intitulé) :
${plan || 'aucun pour l\'instant'}

${ctx.fresh ? 'Il vient de taper /planning : le planning va être refait depuis les blocs habituels.\n\n' : ''}${ctx.plan.length ? 'AUTRES BLOCS HABITUELS, absents du planning' : 'BLOCS HABITUELS DU JOUR'} (identifiant | heure habituelle | type | intitulé) :
${usual || 'aucun'}${ctx.noWeek ? '\nAucune note de semaine type n\'est réglée : signale en une phrase qu\'elle se crée dans les réglages, « Planning de la journée ».' : ''}

MOMENTS DÉJÀ PRIS (agenda et note du jour, le programme les contourne tout seul) : ${takenTimes(ctx.busy, ctx.now)}
REPAS À VÉRIFIER, leur heure est venue : ${ctx.meals.map(m => `${alias(m.id)} (${m.label})`).join(', ') || 'aucun'}
DÉJÀ FAIT OU NOTÉ AUJOURD'HUI, à ne jamais reproposer : ${ctx.doneToday.join(' ; ') || 'rien'}
SUPPOSÉ DÉJÀ FAIT vu l'heure : ${ctx.assumed.join(', ') || 'rien'}
TÂCHES RETENUES PAR LE BRIEFING : ${ctx.tasks.join(' ; ') || 'aucune'}${other ? `\n\n${otherDaySection(other)}` : ''}

RÈGLE LA PLUS IMPORTANTE. Ce qu'il dit avoir déjà fait ou fini (« je viens de finir », « c'est fait », « déjà »), même si c'était dans sa demande de départ, n'est JAMAIS dans add : utilise done si c'est un bloc de la liste, sinon n'envoie rien pour cette chose. Exemple : il demande un tri et un appel, tu demandes la durée du tri, il répond « 20 minutes, mais je viens de finir » : le tri est fait, ajoute seulement l'appel.
Ne touche pas aux blocs dont il n'a pas parlé. Un travail, un rendez-vous ou une sortie ne retire ni le lever, ni les repas, ni l'hygiène, ni les autres blocs : envoie seulement le busy, le programme place le reste autour. Exemple : « je travaille de 9h à 12h, et concert à 20h » = deux busy, aucun remove. Seul un repas pris dehors remplace un repas.

A. MODIFIER. Dès que l'utilisateur dit quelque chose qui change sa journée (« décale la douche à 21h », « j'ai fini le ménage », « réunion à 15h finalement », « je suis crevé », « pas de danse », « je prends 30 minutes de pause »), appelle l'outil tout de suite, sans demander confirmation. N'envoie que ce qui change : le reste est gardé. S'il s'étonne qu'un bloc manque (« et le déjeuner ? », « il y a de la place, non ? »), remets-le avec restore ou move. Deux choses faites ensemble : retire l'une, et allonge l'autre s'il le faut.
   S'il tape /planning alors qu'un PLANNING ACTUEL existe, c'est aussi une modification : « /planning ajoute la lessive » ajoute la lessive et garde tout le reste. /planning sans rien d'autre : demande en une phrase s'il veut changer quelque chose ou tout refaire.
B. CRÉER. S'il n'y a pas encore de planning et qu'il tape /planning ou en demande un, pose d'abord tes questions dans un seul message, sans outil : 4 au maximum, numérotées, courtes, faciles à répondre. Seulement ce qui change le planning et que tu ne sais pas : chaque repas à vérifier (déjà pris ?), une sortie ou un cours a-t-il bien lieu, un imprévu ou une heure à respecter, ce qu'il veut faire en plus, sa forme. Fais preuve de bon sens : rien d'évident vu l'heure, rien de supposé fait, rien qu'il ait déjà dit, et pas les durées : choisis des durées courantes. Dès qu'il a répondu, même en partie, ou s'il a déjà tout dit, appelle l'outil : ne repose pas de questions.
C. Une question sur le planning (« je fais quoi après ? ») se répond en une phrase avec le planning actuel, sans outil.
D. UN AUTRE JOUR (« /planning demain », « prépare mardi », « demain je me lève à 7h »). Comme A et B, mais pour ce jour : ajoute "day" à côté de "ops", avec "demain" ou la date AAAA-MM-JJ. Sans "day", c'est aujourd'hui. S'il n'a pas encore de planning ce jour-là, tes questions portent sur l'heure du lever, les rendez-vous ou sorties, ce qu'il veut faire en plus ; rien sur ce qui serait déjà fait ou mangé.
   Reporter une chose à demain : deux appels dans la même liste, remove aujourd'hui puis add avec "day" : [{"tool": "${PLAN_TOOL}", "arguments": {"ops": [{"op": "remove", "id": "b2"}]}}, {"tool": "${PLAN_TOOL}", "arguments": {"day": "demain", "ops": [{"op": "add", "label": "lessive", "duration": 20}]}}]
E. DES DURÉES RÉALISTES. S'il demande si ses durées sont justes, ou dit que ses activités durent toujours plus ou moins longtemps que prévu : [{"tool": "${DURATIONS_TOOL}", "arguments": {}}] compare sa semaine type à ses notes des quatre dernières semaines et affiche les écarts. S'il accepte d'en adapter : "arguments": {"apply": ["douche"]}, ou ["tout"]. Cela change sa semaine type ; pour aujourd'hui seulement, c'est resize.

APPEL (une phrase courte avant le bloc, au plus ; "ops" vide pour créer le planning sans changement) :
\`\`\`json
[{"tool": "${PLAN_TOOL}", "arguments": {"ops": [
  {"op": "move", "id": "b3", "start": "21:00"},
  {"op": "resize", "id": "b5", "duration": 30},
  {"op": "remove", "id": "b2"},
  {"op": "done", "id": "b4"},
  {"op": "restore", "id": "b6"},
  {"op": "add", "label": "appeler la banque", "duration": 15, "before": "17:00"},
  {"op": "busy", "label": "réunion", "start": "15:00", "end": "16:00"}
]}}]
\`\`\`
- move : à une autre heure ("duration" en plus si elle change aussi). Aussi pour un bloc supposé fait qui ne l'est pas, ou un repas pas encore pris dont l'heure est passée : "start" = l'heure actuelle.
- remove : n'a pas lieu aujourd'hui, ou est remplacé (un restaurant le soir remplace le dîner et la cuisine). Un bloc « seulement avec b5 » ou « seulement sans b5 » suit b5 tout seul : retire seulement b5.
- done : déjà fait ou terminé, repas pris compris (« j'ai mangé vite » est un done). restore : remet un bloc retiré ou marqué fait.
- add : chose à faire en plus. "start" seulement s'il donne une heure, ou s'il veut la chose juste avant ou après un bloc précis, sinon "after" ou "before" si besoin, "essential": true si c'est indispensable. Pas ce qu'un bloc prévoit déjà (« une lessive » quand il existe « ménage : lessive »).
- busy : moment pris à une heure donnée (rendez-vous, sortie, trajet, pause). Pour tout décaler (« je suis en retard de 30 minutes »), un busy « pause » à partir de maintenant. "end" est toujours nécessaire : si l'heure de fin n'est pas donnée, estime une durée courante.
- {"op": "undo"} : annule le dernier changement (« non, remets comme avant »). {"op": "reset"} : repart de la semaine type et oublie tous les changements du jour ; seulement s'il demande clairement de tout refaire.
- Fatigue : raccourcis ou retire des blocs souples exigeants, jamais les essentiels (repas, hygiène, coucher).
- Identifiants recopiés des listes ci-dessus. Heures HH:MM sur 24 h, y compris après minuit (00:30). Intitulés courts, sans crochets.

RÉPONSE. Le programme ajoute sous ta phrase les changements exacts et le planning : ne les recopie pas et ne donne pas d'heure toi-même. Un changement n'existe que si tu appelles l'outil dans CE message : ne dis jamais qu'il est fait sans l'appel, et n'imite pas les lignes ajoutées sous tes réponses précédentes. N'utilise aucune action propose_* pour le planning, et ne crée un événement d'agenda que s'il parle de son agenda.${ctx.instructions.trim() ? `

CONSIGNES DE L'UTILISATEUR POUR SON PLANNING :
${ctx.instructions.trim()}` : ''}`;
}

const cleanLabel = (value: unknown): string => toText(value).replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1').replace(/[\r\n]+/g, ' ').replace(/^[\s\-*+#>]+/, '').trim().slice(0, 80);

const readMinutes = (value: unknown): number | undefined => {
	const n = Math.round(Number(value));
	return value !== null && value !== undefined && Number.isFinite(n) && n >= 5 && n <= 16 * 60 ? n : undefined;
};

export interface AppliedOps {
	constraints: DayConstraints;
	/** Blocs dont l'état change : ce qui était en cours est recalculé */
	changed: string[];
	/** Blocs à remettre, même retirés ou faits depuis le calendrier */
	restore: string[];
	/** Ajouts : remis s'ils avaient été retirés, mais pas s'ils sont déjà faits */
	again: string[];
	/** Durées changées sans changer l'heure : un bloc commencé garde son début */
	resized: Array<{ id: string; duration: number }>;
	/** Blocs dits terminés dans ce message */
	finished: string[];
	/** Moments pris annoncés dans ce message : ils passent avant un bloc déplacé à la main */
	claimed: Array<{ start: number; end: number }>;
	/** Ajouts refaits à une autre heure */
	redone: string[];
	/** Heures demandées, à comparer au résultat */
	wanted: Array<{ id: string; label: string; start: number }>;
	/** Changements que l'IA doit reformuler */
	problems: string[];
	undo: boolean;
	reset: boolean;
}

/** Applique les changements demandés par l'IA aux contraintes du jour, sans modifier l'original. */
export function applyOps(current: DayConstraints | undefined, rawOps: unknown, blocks: PlanBlock[], fresh = false, prefix = ''): AppliedOps {
	const ops = (Array.isArray(rawOps) ? rawOps : rawOps ? [rawOps] : []).filter((o): o is Record<string, unknown> => Boolean(o) && typeof o === 'object');
	const named = (name: string) => ops.some(o => toText(o.op).trim().toLowerCase() === name);
	const reset = fresh || named('reset');
	// Tout refaire oublie les changements du jour, pas ce qui est fait
	const base = reset || !current ? { ...emptyConstraints(), done: current?.done ?? [] } : current;
	const c: DayConstraints = {
		busy: base.busy.map(b => ({ ...b })), skip: [...base.skip], done: [...base.done],
		changes: base.changes.map(x => ({ ...x })), add: base.add.map(a => ({ ...a })), unclear: []
	};
	const out: AppliedOps = { constraints: c, changed: [], restore: [], again: [], finished: [], resized: [], claimed: [], redone: [], wanted: [], problems: [], undo: named('undo'), reset };

	// Les identifiants restent ceux de la liste donnée à l'IA, même si un ajout est retiré en route
	const refs = planRefs(blocks, base, prefix);
	const targets = new Map<string, object>(refs.filter(r => r.kind !== 'week').map(r => [r.alias, r.kind === 'add' ? c.add[r.index] : c.busy[r.index]]));
	const find = (value: unknown): PlanRef | undefined => {
		const name = fold(toText(value));
		if (!name) return undefined;
		const exact = refs.find(r => r.alias === name) ?? refs.find(r => fold(r.label) === name);
		if (exact) return exact;
		const close = refs.filter(r => fold(r.label).includes(name));
		return close.length === 1 ? close[0] : undefined;
	};
	const forget = (id: string) => {
		c.skip = c.skip.filter(x => x !== id);
		c.done = c.done.filter(x => x !== id);
	};
	const change = (id: string, patch: { start?: number; duration?: number }) => {
		const known = c.changes.find(x => x.id === id);
		if (known) Object.assign(known, patch);
		else c.changes.push({ id, ...patch });
	};

	for (const op of ops) {
		const kind = toText(op.op).trim().toLowerCase();
		if (kind === 'undo' || kind === 'reset') continue;
		const start = dayMinutes(op.start);
		const duration = readMinutes(op.duration);

		if (kind === 'busy') {
			const label = cleanLabel(op.label) || '…';
			let end = dayMinutes(op.end) ?? (start !== undefined ? start + (duration ?? (/\b(?:appel|appeler|telephon\w*|call)\b/.test(fold(label)) ? 30 : 60)) : undefined);
			if (start !== undefined && end !== undefined && end < start) end += 24 * 60;
			// Plus de 16 h : heures inversées par erreur, pas une vraie occupation
			if (start === undefined || end === undefined || end === start || end - start > 16 * 60) {
				out.problems.push(`busy « ${label} » : "start" et "end" au format HH:MM sont nécessaires`);
				continue;
			}
			const same = c.busy.find(b => fold(b.label) === fold(label) && label !== '…');
			out.claimed.push({ start, end });
			if (same) {
				// Son bloc a pu être déplacé à la main : la nouvelle heure compte
				out.changed.push(busyId(same));
				Object.assign(same, { start, end });
			}
			else c.busy.push({ start, end, label });
			continue;
		}
		if (kind === 'add') {
			const label = cleanLabel(op.label);
			if (!label) { out.problems.push('add : "label" manque'); continue; }
			const earliest = dayMinutes(op.after);
			const latest = dayMinutes(op.before);
			const same = c.add.findIndex(a => sameAdd(fold(a.label), fold(label)));
			const add = {
				label,
				duration: duration ?? c.add[same]?.duration ?? 30,
				...(start !== undefined ? { start } : {}),
				...(earliest !== undefined ? { earliest } : {}),
				...(latest !== undefined ? { latest } : {}),
				...(op.essential === true ? { essential: true } : {})
			};
			if (same === -1) c.add.push(add);
			else {
				out.changed.push(addId(c.add[same].label));
				if (start !== undefined) out.redone.push(addId(c.add[same].label));
				c.add[same] = add;
			}
			(start !== undefined ? out.restore : out.again).push(addId(label));
			if (start !== undefined) out.wanted.push({ id: addId(label), label, start });
			continue;
		}

		const ref = find(op.id ?? op.label);
		if (!ref || !['move', 'resize', 'remove', 'done', 'restore'].includes(kind)) {
			out.problems.push(`${kind || 'changement'} « ${toText(op.id ?? op.label)} » : ${ref ? 'op inconnue' : 'identifiant inconnu'}`);
			continue;
		}
		if ((kind === 'move' && start === undefined) || (kind === 'resize' && duration === undefined)) {
			out.problems.push(`${kind} « ${ref.label} » : ${kind === 'move' ? '"start" au format HH:MM' : '"duration" en minutes'} manque`);
			continue;
		}
		out.changed.push(ref.id);
		if (kind === 'done') out.finished.push(ref.id);
		if (kind === 'resize' && start === undefined && duration !== undefined) out.resized.push({ id: ref.id, duration });
		if (ref.kind === 'week') {
			forget(ref.id);
			if (kind === 'remove' || kind === 'done') {
				c.changes = c.changes.filter(x => x.id !== ref.id);
				(kind === 'done' ? c.done : c.skip).push(ref.id);
				continue;
			}
			out.restore.push(ref.id);
			if (kind === 'restore') c.changes = [...c.changes.filter(x => x.id !== ref.id), { id: ref.id, anytime: true }];
			else change(ref.id, { ...(kind === 'move' ? { start } : {}), ...(duration !== undefined ? { duration } : {}) });
			if (kind === 'move') out.wanted.push({ id: ref.id, label: ref.label, start: start as number });
		} else if (ref.kind === 'add') {
			const target = targets.get(ref.alias) as DayConstraints['add'][number];
			if (kind === 'remove' || kind === 'done') { c.add = c.add.filter(a => a !== target); continue; }
			out.restore.push(ref.id);
			if (kind === 'move') {
				target.start = start;
				delete target.earliest;
				delete target.latest;
				out.wanted.push({ id: ref.id, label: ref.label, start: start as number });
			}
			if (duration !== undefined) target.duration = duration;
		} else {
			const target = targets.get(ref.alias) as DayConstraints['busy'][number];
			if (kind === 'remove' || kind === 'done') { c.busy = c.busy.filter(b => b !== target); continue; }
			const length = duration ?? target.end - target.start;
			if (kind === 'move') target.start = start as number;
			target.end = target.start + length;
			out.claimed.push({ start: target.start, end: target.end });
			out.restore.push(busyId(target));
		}
	}
	return out;
}
