import { t } from '../i18n';
import { MatrixFeature } from '../adapters/matrixAdapter';

export interface Wallet {
	balance: number;
	lifetimeEarned: number;
	lifetimeSpent: number;
}

export interface Reward {
	id: string;
	name: string;
	description: string;
	cost: number;
	enabled: boolean;
}

export interface RewardPurchase {
	id: string;
	rewardId: string;
	rewardName: string;
	cost: number;
	purchasedAt: string;
}

export interface CompletionEvent {
	taskId: string;
	completedAt: string;
	coins: number;
	taskText: string;
	categoryTags?: string[];
	quadrant?: string;
	fromSync?: boolean;
	/** Date de complétion inscrite dans la tâche (✅ AAAA-MM-JJ), si présente */
	doneDate?: string;
	/** Énergie, difficulté et priorité de la tâche au moment où elle a été cochée */
	energy?: number;
	difficulty?: string;
	priority?: string;
}

export interface CoinRules {
	defaultCoins: number;
	quadrantBonus: {
		q1: number;
		q2: number;
		q3: number;
		q4: number;
	};
	difficultyBonus: {
		facile: number;
		moyenne: number;
		difficile: number;
	};
}

export const DEFAULT_COIN_RULES: CoinRules = {
	defaultCoins: 1,
	quadrantBonus: {
		q1: 4,
		q2: 2,
		q3: 1,
		q4: 0,
	},
	difficultyBonus: {
		facile: 0,
		moyenne: 1,
		difficile: 3,
	},
};

export interface StreakData {
	currentStreak: number;
	longestStreak: number;
	lastCompletionDate?: string; // YYYY-MM-DD
}

export type BadgeCategory = 'tasks' | 'streak' | 'habits' | 'variety' | 'effort' | 'matrix' | 'coins' | 'shop' | 'inbox' | 'workflow';

export interface BadgeDefinition {
	id: string;
	name: string;
	description: string;
	icon: string;
	category: BadgeCategory;
	maxProgress: number;
}

export interface UserBadge {
	id: string;
	unlockedAt?: string; // Date ISO de déblocage
	progress: number;
}

export interface WorkflowCounts {
	morningBriefings: number;
	eveningReviews: number;
	recoveries: number;
	notesMovedOrCleaned: number;
}

/** Libellés et ordre d'affichage des familles de trophées. */
export const BADGE_CATEGORY_LABELS: Array<{ id: BadgeCategory; label: string }> = [
	{ id: 'tasks', label: t('badge.cat.tasks') },
	{ id: 'streak', label: t('badge.cat.streak') },
	{ id: 'habits', label: t('badge.cat.habits') },
	{ id: 'effort', label: t('badge.cat.effort') },
	{ id: 'variety', label: t('badge.cat.variety') },
	{ id: 'matrix', label: t('badge.cat.matrix') },
	{ id: 'coins', label: t('badge.cat.coins') },
	{ id: 'shop', label: t('badge.cat.shop') },
	{ id: 'inbox', label: t('badge.cat.inbox') },
	{ id: 'workflow', label: t('badge.cat.workflow') }
];

export const BADGE_DEFINITIONS: BadgeDefinition[] = [
	// --- Accomplissement
	{ id: 'first_task', name: t('badge.first_task.name'), description: t('badge.first_task.desc'), icon: 'check-circle-2', category: 'tasks', maxProgress: 1 },
	{ id: 'tasks_10', name: t('badge.tasks_10.name'), description: t('badge.tasks_10.desc'), icon: 'list-checks', category: 'tasks', maxProgress: 10 },
	{ id: 'tasks_50', name: t('badge.tasks_50.name'), description: t('badge.tasks_50.desc'), icon: 'check-check', category: 'tasks', maxProgress: 50 },
	{ id: 'tasks_100', name: t('badge.tasks_100.name'), description: t('badge.tasks_100.desc'), icon: 'shield-check', category: 'tasks', maxProgress: 100 },
	{ id: 'tasks_250', name: t('badge.tasks_250.name'), description: t('badge.tasks_250.desc'), icon: 'rocket', category: 'tasks', maxProgress: 250 },
	{ id: 'tasks_500', name: t('badge.tasks_500.name'), description: t('badge.tasks_500.desc'), icon: 'crown', category: 'tasks', maxProgress: 500 },
	{ id: 'productive_day', name: t('badge.productive_day.name'), description: t('badge.productive_day.desc'), icon: 'sparkles', category: 'tasks', maxProgress: 5 },
	{ id: 'marathon_day', name: t('badge.marathon_day.name'), description: t('badge.marathon_day.desc'), icon: 'trophy', category: 'tasks', maxProgress: 10 },

	// --- Régularité
	{ id: 'streak_3', name: t('badge.streak_3.name'), description: t('badge.streak_3.desc'), icon: 'zap', category: 'streak', maxProgress: 3 },
	{ id: 'streak_7', name: t('badge.streak_7.name'), description: t('badge.streak_7.desc'), icon: 'calendar-check', category: 'streak', maxProgress: 7 },
	{ id: 'streak_14', name: t('badge.streak_14.name'), description: t('badge.streak_14.desc'), icon: 'flame', category: 'streak', maxProgress: 14 },
	{ id: 'streak_30', name: t('badge.streak_30.name'), description: t('badge.streak_30.desc'), icon: 'award', category: 'streak', maxProgress: 30 },
	{ id: 'streak_60', name: t('badge.streak_60.name'), description: t('badge.streak_60.desc'), icon: 'medal', category: 'streak', maxProgress: 60 },
	{ id: 'streak_100', name: t('badge.streak_100.name'), description: t('badge.streak_100.desc'), icon: 'star', category: 'streak', maxProgress: 100 },
	{ id: 'active_days_30', name: t('badge.active_days_30.name'), description: t('badge.active_days_30.desc'), icon: 'calendar-days', category: 'streak', maxProgress: 30 },

	// --- Habitudes
	{ id: 'early_bird', name: t('badge.early_bird.name'), description: t('badge.early_bird.desc'), icon: 'sunrise', category: 'habits', maxProgress: 10 },
	{ id: 'night_owl', name: t('badge.night_owl.name'), description: t('badge.night_owl.desc'), icon: 'moon-star', category: 'habits', maxProgress: 10 },
	{ id: 'weekend_warrior', name: t('badge.weekend_warrior.name'), description: t('badge.weekend_warrior.desc'), icon: 'swords', category: 'habits', maxProgress: 15 },

	// --- Effort & priorités
	{ id: 'hard_worker', name: t('badge.hard_worker.name'), description: t('badge.hard_worker.desc'), icon: 'mountain', category: 'effort', maxProgress: 10 },
	{ id: 'big_effort', name: t('badge.big_effort.name'), description: t('badge.big_effort.desc'), icon: 'dumbbell', category: 'effort', maxProgress: 5 },
	{ id: 'low_energy_hero', name: t('badge.low_energy_hero.name'), description: t('badge.low_energy_hero.desc'), icon: 'feather', category: 'effort', maxProgress: 10 },
	{ id: 'top_priority', name: t('badge.top_priority.name'), description: t('badge.top_priority.desc'), icon: 'flag', category: 'effort', maxProgress: 10 },
	{ id: 'big_bounty', name: t('badge.big_bounty.name'), description: t('badge.big_bounty.desc'), icon: 'gem', category: 'effort', maxProgress: 1 },

	// --- Diversité
	{ id: 'explorer', name: t('badge.explorer.name'), description: t('badge.explorer.desc'), icon: 'map', category: 'variety', maxProgress: 5 },
	{ id: 'polymath', name: t('badge.polymath.name'), description: t('badge.polymath.desc'), icon: 'library', category: 'variety', maxProgress: 15 },

	// --- Matrice d'Eisenhower (affichés seulement si les quadrants sont activés)
	{ id: 'focus_q1', name: t('badge.focus_q1.name'), description: t('badge.focus_q1.desc'), icon: 'flame', category: 'matrix', maxProgress: 10 },
	{ id: 'vision_q2', name: t('badge.vision_q2.name'), description: t('badge.vision_q2.desc'), icon: 'compass', category: 'matrix', maxProgress: 10 },
	{ id: 'q1_master', name: t('badge.q1_master.name'), description: t('badge.q1_master.desc'), icon: 'siren', category: 'matrix', maxProgress: 50 },
	{ id: 'q2_master', name: t('badge.q2_master.name'), description: t('badge.q2_master.desc'), icon: 'drafting-compass', category: 'matrix', maxProgress: 50 },
	{ id: 'all_quadrants', name: t('badge.all_quadrants.name'), description: t('badge.all_quadrants.desc'), icon: 'grid-2x2', category: 'matrix', maxProgress: 4 },

	// --- Pièces
	{ id: 'coins_50', name: t('badge.coins_50.name'), description: t('badge.coins_50.desc'), icon: 'coins', category: 'coins', maxProgress: 50 },
	{ id: 'coins_200', name: t('badge.coins_200.name'), description: t('badge.coins_200.desc'), icon: 'gem', category: 'coins', maxProgress: 200 },
	{ id: 'coins_500', name: t('badge.coins_500.name'), description: t('badge.coins_500.desc'), icon: 'landmark', category: 'coins', maxProgress: 500 },
	{ id: 'coins_1000', name: t('badge.coins_1000.name'), description: t('badge.coins_1000.desc'), icon: 'piggy-bank', category: 'coins', maxProgress: 1000 },

	// --- Récompenses
	{ id: 'first_reward', name: t('badge.first_reward.name'), description: t('badge.first_reward.desc'), icon: 'gift', category: 'shop', maxProgress: 1 },
	{ id: 'rewards_10', name: t('badge.rewards_10.name'), description: t('badge.rewards_10.desc'), icon: 'party-popper', category: 'shop', maxProgress: 10 },
	{ id: 'spender_200', name: t('badge.spender_200.name'), description: t('badge.spender_200.desc'), icon: 'shopping-bag', category: 'shop', maxProgress: 200 },

	// --- Rangement
	{ id: 'inbox_cleaner', name: t('badge.inbox_cleaner.name'), description: t('badge.inbox_cleaner.desc'), icon: 'folder-archive', category: 'inbox', maxProgress: 5 },
	{ id: 'inbox_master', name: t('badge.inbox_master.name'), description: t('badge.inbox_master.desc'), icon: 'archive', category: 'inbox', maxProgress: 25 },

	// --- Rituels
	{ id: 'briefing_regular', name: t('badge.briefing_regular.name'), description: t('badge.briefing_regular.desc'), icon: 'sun', category: 'workflow', maxProgress: 5 },
	{ id: 'briefing_30', name: t('badge.briefing_30.name'), description: t('badge.briefing_30.desc'), icon: 'sun-medium', category: 'workflow', maxProgress: 30 },
	{ id: 'evening_peace', name: t('badge.evening_peace.name'), description: t('badge.evening_peace.desc'), icon: 'moon', category: 'workflow', maxProgress: 5 },
	{ id: 'evening_30', name: t('badge.evening_30.name'), description: t('badge.evening_30.desc'), icon: 'sunset', category: 'workflow', maxProgress: 30 },
	{ id: 'soft_landing', name: t('badge.soft_landing.name'), description: t('badge.soft_landing.desc'), icon: 'coffee', category: 'workflow', maxProgress: 1 },
	{ id: 'phoenix', name: t('badge.phoenix.name'), description: t('badge.phoenix.desc'), icon: 'bird', category: 'workflow', maxProgress: 5 }
];

/** Trophées actifs : ceux de la matrice sont masqués quand les quadrants sont désactivés. */
export function getActiveBadgeDefinitions(): BadgeDefinition[] {
	return MatrixFeature.isEnabled() ? BADGE_DEFINITIONS : BADGE_DEFINITIONS.filter(b => b.category !== 'matrix');
}
