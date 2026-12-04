/* ==========================================================================
   Préférences des briefings (matin, soir, reprise) : qui est l'utilisateur,
   ce qu'il vise, quand il travaille, et la forme de briefing qu'il souhaite.
   ========================================================================== */

export type BriefingTone = 'chaleureux' | 'direct' | 'coach' | 'sobre';
export type BriefingLength = 'court' | 'normal' | 'detaille';
/** Ce que les briefings font des notes de la boîte de réception. */
export type InboxMode = 'file' | 'process' | 'ignore';

export type MorningSectionId = 'agenda' | 'goals' | 'quickWins' | 'triage' | 'vigilance' | 'closing';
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
	{ id: 'agenda', name: 'Agenda', desc: 'Vos rendez-vous du jour au-dessus du plan, quand Google Agenda est connecté.', defaultEnabled: true },
	{ id: 'goals', name: 'Lien avec vos objectifs', desc: 'Le mot du jour peut relier le plan à vos objectifs, ou signaler un objectif que rien ne fait avancer.', defaultEnabled: true },
	{ id: 'quickWins', name: 'Pour démarrer', desc: 'Une tâche de quelques minutes en plus du plan, pour se lancer.', defaultEnabled: true },
	{ id: 'triage', name: 'À décider', desc: 'Les tâches en retard ou du jour qui n’entrent pas dans le plan, à garder, reporter ou abandonner en un clic. Toujours affiché lors d’une reprise.', defaultEnabled: true },
	{ id: 'vigilance', name: 'Bientôt', desc: 'Les échéances des prochains jours, et les points d’attention du mot du jour (échéance proche, engagement envers quelqu’un).', defaultEnabled: true },
	{ id: 'closing', name: 'Mot de la fin', desc: 'Une courte phrase pratique à la fin du mot du jour.', defaultEnabled: true }
];

export const EVENING_SECTIONS: BriefingSectionDefinition<EveningSectionId>[] = [
	{ id: 'triage', name: 'Tri des tâches restantes', desc: 'Une décision simple pour chaque tâche importante non terminée : demain, plus tard ou abandon.', defaultEnabled: true },
	{ id: 'commitments', name: 'Engagements envers les autres', desc: 'Tâches données par quelqu’un qui arrivent à échéance.', defaultEnabled: true },
	{ id: 'inbox', name: 'Boîte de réception', desc: 'Où ranger les notes en attente.', defaultEnabled: true },
	{ id: 'goals', name: 'Avancée des objectifs', desc: 'Ce que la journée a fait avancer parmi vos objectifs.', defaultEnabled: true },
	{ id: 'tomorrow', name: 'Demain en bref', desc: 'Les une à trois choses qui comptent pour demain.', defaultEnabled: true },
	{ id: 'reflection', name: 'Question de réflexion', desc: 'Une question tirée de la journée, pour écrire quelques lignes dans votre journal.', defaultEnabled: false },
	{ id: 'closing', name: 'Mot de clôture', desc: 'Une phrase pour fermer la journée.', defaultEnabled: true }
];

export const BRIEFING_TONES: Record<BriefingTone, { name: string; rule: string }> = {
	chaleureux: {
		name: 'Chaleureux',
		rule: 'Ton de copilote de confiance : chaleureux, direct et mature. Ni infantilisant, ni moralisateur, ni robotique.'
	},
	direct: {
		name: 'Direct',
		rule: 'Ton factuel et concis : va droit au but, phrases courtes, aucune formule d’encouragement ni de politesse superflue.'
	},
	coach: {
		name: 'Coach motivant',
		rule: 'Ton de coach bienveillant : énergique, tourné vers l’action, encourageant sans exagération ni slogans.'
	},
	sobre: {
		name: 'Sobre',
		rule: 'Ton neutre et posé, comme une note de synthèse : pas d’émotion affichée, pas de tutoiement familier.'
	}
};

export const BRIEFING_LENGTHS: Record<BriefingLength, { name: string; rule: string }> = {
	court: {
		name: 'Court',
		rule: 'Format court : une dizaine de lignes au plus, l’essentiel seulement, sans justification détaillée.'
	},
	normal: {
		name: 'Normal',
		rule: 'Proportionnalité : la longueur suit le volume réel. Journée calme = quelques lignes.'
	},
	detaille: {
		name: 'Détaillé',
		rule: 'Format détaillé : explique tes choix (pourquoi cette tâche, pourquoi cet ordre) en restant lisible ; la longueur suit toujours le volume réel.'
	}
};

export const INBOX_MODES: Record<InboxMode, { name: string; desc: string }> = {
	file: {
		name: 'Ranger',
		desc: 'Le briefing propose de déplacer ou renommer les notes dans les dossiers du coffre.'
	},
	process: {
		name: 'Traiter avant de ranger',
		desc: 'Aucune note n’est déplacée : le briefing propose l’action concrète qu’appelle une ou deux notes (démarche, réponse, reformulation). Vous les rangez vous-même une fois traitées.'
	},
	ignore: {
		name: 'Ignorer',
		desc: 'Les briefings ne parlent pas des notes de la boîte de réception.'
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
