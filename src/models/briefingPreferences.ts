import { t } from '../i18n';
/* ==========================================================================
   Préférences des briefings (matin, soir, reprise) : qui est l'utilisateur,
   ce qu'il vise, quand il travaille, et la forme de briefing qu'il souhaite.
   ========================================================================== */

export type BriefingTone = 'chaleureux' | 'direct' | 'coach' | 'sobre';
export type BriefingLength = 'court' | 'normal' | 'detaille';
/** Ce que les briefings font des notes de la boîte de réception. */
export type InboxMode = 'file' | 'process' | 'ignore';

export type MorningSectionId = 'agenda' | 'goals' | 'advance' | 'quickWins' | 'triage' | 'vigilance' | 'closing';
export type EveningSectionId = 'triage' | 'commitments' | 'inbox' | 'goals' | 'tomorrow' | 'reflection' | 'closing';

export interface BriefingPreferences {
	/** Qui est l'utilisateur : métier, contexte de vie, contraintes. Texte libre. */
	profile: string;
	/** Note du coffre lue en plus du profil (ex. « À propos de moi »). */
	profileNotePath: string;
	/** Objectifs du moment, un par ligne. */
	goals: string;
	/** Jours travaillés (0 = dimanche … 6 = samedi). Vide : pas de distinction. */
	workDays: number[];
	/** Début et fin de la journée de travail (HH:MM), vides si non renseignés. */
	workStart: string;
	workEnd: string;
	tone: BriefingTone;
	length: BriefingLength;
	inboxMode: InboxMode;
	morningSections: Record<MorningSectionId, boolean>;
	eveningSections: Record<EveningSectionId, boolean>;
	/** Consignes propres à chaque briefing (en plus des instructions générales de l'IA). */
	morningInstructions: string;
	eveningInstructions: string;
}

export interface BriefingSectionDefinition<T extends string> {
	id: T;
	name: string;
	desc: string;
	defaultEnabled: boolean;
}

export const MORNING_SECTIONS: BriefingSectionDefinition<MorningSectionId>[] = [
	{ id: 'agenda', name: t('plan.agenda'), desc: t('bp.m.agendaDesc'), defaultEnabled: true },
	{ id: 'goals', name: t('bp.m.goals'), desc: t('bp.m.goalsDesc'), defaultEnabled: true },
	{ id: 'advance', name: t('plan.advance'), desc: t('bp.m.advanceDesc'), defaultEnabled: true },
	{ id: 'quickWins', name: t('bp.m.quickWins'), desc: t('bp.m.quickWinsDesc'), defaultEnabled: true },
	{ id: 'triage', name: t('plan.decide'), desc: t('bp.m.triageDesc'), defaultEnabled: true },
	{ id: 'vigilance', name: t('plan.soon'), desc: t('bp.m.vigilanceDesc'), defaultEnabled: true },
	{ id: 'closing', name: t('bp.m.closing'), desc: t('bp.m.closingDesc'), defaultEnabled: true }
];

export const EVENING_SECTIONS: BriefingSectionDefinition<EveningSectionId>[] = [
	{ id: 'triage', name: t('bp.e.triage'), desc: t('bp.e.triageDesc'), defaultEnabled: true },
	{ id: 'commitments', name: t('bp.e.commitments'), desc: t('bp.e.commitmentsDesc'), defaultEnabled: true },
	{ id: 'inbox', name: t('bp.e.inbox'), desc: t('bp.e.inboxDesc'), defaultEnabled: true },
	{ id: 'goals', name: t('bp.e.goals'), desc: t('bp.e.goalsDesc'), defaultEnabled: true },
	{ id: 'tomorrow', name: t('bp.e.tomorrow'), desc: t('bp.e.tomorrowDesc'), defaultEnabled: true },
	{ id: 'reflection', name: t('bp.e.reflection'), desc: t('bp.e.reflectionDesc'), defaultEnabled: false },
	{ id: 'closing', name: t('bp.e.closing'), desc: t('bp.e.closingDesc'), defaultEnabled: true }
];

export const BRIEFING_TONES: Record<BriefingTone, { name: string; rule: string }> = {
	chaleureux: {
		name: t('bp.tone.warm'),
		rule: 'Ton de copilote de confiance : chaleureux, direct et mature. Ni infantilisant, ni moralisateur, ni robotique.'
	},
	direct: {
		name: t('bp.tone.direct'),
		rule: 'Ton factuel et concis : va droit au but, phrases courtes, aucune formule d’encouragement ni de politesse superflue.'
	},
	coach: {
		name: t('bp.tone.coach'),
		rule: 'Ton de coach bienveillant : énergique, tourné vers l’action, encourageant sans exagération ni slogans.'
	},
	sobre: {
		name: t('bp.tone.plain'),
		rule: 'Ton neutre et posé, comme une note de synthèse : pas d’émotion affichée, pas de tutoiement familier.'
	}
};

export const BRIEFING_LENGTHS: Record<BriefingLength, { name: string; rule: string }> = {
	court: {
		name: t('bp.len.short'),
		rule: 'Format court : une dizaine de lignes au plus, l’essentiel seulement, sans justification détaillée.'
	},
	normal: {
		name: t('bp.len.normal'),
		rule: 'Proportionnalité : la longueur suit le volume réel. Journée calme = quelques lignes.'
	},
	detaille: {
		name: t('bp.len.detailed'),
		rule: 'Format détaillé : explique tes choix (pourquoi cette tâche, pourquoi cet ordre) en restant lisible ; la longueur suit toujours le volume réel.'
	}
};

export const INBOX_MODES: Record<InboxMode, { name: string; desc: string }> = {
	file: {
		name: t('plan.file'),
		desc: t('bp.inbox.fileDesc')
	},
	process: {
		name: t('bp.inbox.process'),
		desc: t('bp.inbox.processDesc')
	},
	ignore: {
		name: t('bp.inbox.ignore'),
		desc: t('bp.inbox.ignoreDesc')
	}
};

export const WEEKDAY_NAMES = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];

function sectionDefaults<T extends string>(defs: BriefingSectionDefinition<T>[]): Record<T, boolean> {
	return Object.fromEntries(defs.map(d => [d.id, d.defaultEnabled])) as Record<T, boolean>;
}

export const DEFAULT_BRIEFING_PREFERENCES: BriefingPreferences = {
	profile: '',
	profileNotePath: '',
	goals: '',
	workDays: [],
	workStart: '',
	workEnd: '',
	tone: 'chaleureux',
	length: 'normal',
	inboxMode: 'file',
	morningSections: sectionDefaults(MORNING_SECTIONS),
	eveningSections: sectionDefaults(EVENING_SECTIONS),
	morningInstructions: '',
	eveningInstructions: ''
};

const TIME_RE = /^([01]?\d|2[0-3])[:h]([0-5]\d)$/;

/** « 9h30 », « 09:30 » → minutes depuis minuit ; undefined si l'heure est invalide. */
export function parseClock(value: string | undefined): number | undefined {
	const m = TIME_RE.exec((value || '').trim());
	return m ? Number(m[1]) * 60 + Number(m[2]) : undefined;
}

/** Complète des préférences enregistrées (anciennes versions, champs manquants ou invalides). */
export function normalizeBriefingPreferences(raw: unknown): BriefingPreferences {
	const src = (raw && typeof raw === 'object' ? raw : {}) as Partial<BriefingPreferences>;
	const d = DEFAULT_BRIEFING_PREFERENCES;
	const text = (v: unknown, fallback: string) => (typeof v === 'string' ? v : fallback);
	const sections = <T extends string>(v: unknown, defaults: Record<T, boolean>): Record<T, boolean> => {
		const out = { ...defaults };
		if (v && typeof v === 'object') {
			for (const key of Object.keys(defaults) as T[]) {
				const val = (v as Record<string, unknown>)[key];
				if (typeof val === 'boolean') out[key] = val;
			}
		}
		return out;
	};
	return {
		profile: text(src.profile, d.profile),
		profileNotePath: text(src.profileNotePath, d.profileNotePath),
		goals: text(src.goals, d.goals),
		workDays: Array.isArray(src.workDays)
			? [...new Set(src.workDays.filter(n => Number.isInteger(n) && n >= 0 && n <= 6))].sort()
			: [...d.workDays],
		workStart: text(src.workStart, d.workStart),
		workEnd: text(src.workEnd, d.workEnd),
		tone: src.tone && src.tone in BRIEFING_TONES ? src.tone : d.tone,
		length: src.length && src.length in BRIEFING_LENGTHS ? src.length : d.length,
		inboxMode: src.inboxMode && src.inboxMode in INBOX_MODES ? src.inboxMode : d.inboxMode,
		morningSections: sections(src.morningSections, d.morningSections),
		eveningSections: sections(src.eveningSections, d.eveningSections),
		morningInstructions: text(src.morningInstructions, d.morningInstructions),
		eveningInstructions: text(src.eveningInstructions, d.eveningInstructions)
	};
}

/** Objectifs saisis (un par ligne, puces et lignes vides ignorées). */
export function goalList(prefs: Pick<BriefingPreferences, 'goals'>): string[] {
	return (prefs.goals || '')
		.split(/\r?\n/)
		.map(l => l.replace(/^\s*(?:[-*+•]|\d+[.)])\s*/, '').trim())
		.filter(Boolean);
}
