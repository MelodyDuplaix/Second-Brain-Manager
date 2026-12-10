import { moment } from 'obsidian';

/** Ce dont le plugin a besoin de moment, typé localement (le type fourni par Obsidian dépend du paquet moment). */
export interface MomentLike {
	isValid(): boolean;
	format(format?: string): string;
}

type MomentFactory = (input: string, format: string) => MomentLike;

const factory = moment as unknown as MomentFactory | undefined;

export function hasMoment(): boolean {
	return typeof factory === 'function';
}

/** Date AAAA-MM-JJ lue avec moment, pour la formater comme les notes quotidiennes. */
export function ymdMoment(iso: string): MomentLike {
	if (typeof factory !== 'function') throw new Error('moment is not available');
	return factory(iso, 'YYYY-MM-DD');
}
