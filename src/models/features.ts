import { t } from '../i18n';
/* ==========================================================================
   Grandes fonctionnalités activables : calendrier, IA, briefings, gamification, tâches données
   ========================================================================== */

export type FeatureKey = 'calendar' | 'ai' | 'briefings' | 'gamification' | 'delegated' | 'dayPlanner';

/**
 * Réglages d'activation. Absent : valeur par défaut de la fonctionnalité
 * (active pour les fonctionnalités d'origine, inactive pour les options comme les tâches données).
 */
export interface FeatureSettings {
	featureCalendarEnabled: boolean;
	featureAiEnabled: boolean;
	featureBriefingsEnabled: boolean;
	featureGamificationEnabled: boolean;
	featureDelegatedTasksEnabled: boolean;
	featureDayPlannerEnabled: boolean;
}

export const DEFAULT_FEATURE_SETTINGS: FeatureSettings = {
	featureCalendarEnabled: true,
	featureAiEnabled: true,
	featureBriefingsEnabled: true,
	featureGamificationEnabled: true,
	featureDelegatedTasksEnabled: false,
	featureDayPlannerEnabled: false
};

export interface FeatureDefinition {
	key: FeatureKey;
	/** Clé du réglage correspondant */
	setting: keyof FeatureSettings;
	name: string;
	icon: string;
	desc: string;
	/** Ce qui disparaît quand la fonctionnalité est désactivée (affiché dans les réglages) */
	includes: string;
	/** Activée tant que l'utilisateur ne l'a pas réglée (défaut : oui) */
	defaultEnabled?: boolean;
}

export const FEATURE_DEFINITIONS: FeatureDefinition[] = [
	{
		key: 'calendar',
		setting: 'featureCalendarEnabled',
		name: t('feat.calendar'),
		icon: 'calendar-days',
		desc: t('feat.calendarDesc'),
		includes: t('feat.calendarIncludes')
	},
	{
		key: 'ai',
		setting: 'featureAiEnabled',
		name: t('feat.ai'),
		icon: 'bot',
		desc: t('feat.aiDesc'),
		includes: t('feat.aiIncludes')
	},
	{
		key: 'briefings',
		setting: 'featureBriefingsEnabled',
		name: t('feat.briefings'),
		icon: 'sun',
		desc: t('feat.briefingsDesc'),
		includes: t('feat.briefingsIncludes')
	},
	{
		key: 'gamification',
		setting: 'featureGamificationEnabled',
		name: t('feat.gamification'),
		icon: 'coins',
		desc: t('feat.gamificationDesc'),
		includes: t('feat.gamificationIncludes')
	},
	{
		key: 'delegated',
		setting: 'featureDelegatedTasksEnabled',
		name: t('feat.delegated'),
		icon: 'user-check',
		desc: t('feat.delegatedDesc'),
		includes: t('feat.delegatedIncludes'),
		defaultEnabled: false
	},
	{
		key: 'dayPlanner',
		setting: 'featureDayPlannerEnabled',
		name: t('feat.dayPlanner'),
		icon: 'calendar-range',
		desc: t('feat.dayPlannerDesc'),
		includes: t('feat.dayPlannerIncludes'),
		defaultEnabled: false
	}
];

export function isFeatureEnabled(settings: Partial<FeatureSettings> | undefined, key: FeatureKey): boolean {
	const def = FEATURE_DEFINITIONS.find(f => f.key === key);
	if (!def) return true;
	// Un réglage explicite l'emporte ; sinon la valeur par défaut de la fonctionnalité
	// (les coffres existants gardent tout ce qu'ils avaient, les options restent coupées).
	const value = settings?.[def.setting];
	if (typeof value === 'boolean') return value;
	return def.defaultEnabled !== false;
}

export function featureDefinition(key: FeatureKey): FeatureDefinition {
	const def = FEATURE_DEFINITIONS.find(f => f.key === key);
	if (!def) throw new Error(`Fonctionnalité inconnue : ${key}`);
	return def;
}
