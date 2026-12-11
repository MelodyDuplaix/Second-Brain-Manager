/**
 * Mémoire des briefings : la tâche principale choisie chaque matin (et si elle a été faite),
 * le plan affiché, et les propositions écartées pour un temps (« Plus tard »).
 * Elle relie le matin, le soir et le lendemain.
 */

export interface BriefingFocusRecord {
	/** Jour où cette tâche a été la tâche principale (AAAA-MM-JJ) */
	date: string;
	filePath: string;
	title: string;
	lineNumber: number;
	/** Réponse donnée le soir, quand elle existe */
	outcome?: 'done' | 'notDone';
	/** Nombre de jours d'affilée où cette tâche a été reprise comme tâche principale sans être faite */
	carry: number;
}

export interface BriefingMemory {
	/** Tâche principale du dernier briefing */
	focus?: BriefingFocusRecord;
	/** Tâche principale du briefing précédent (un autre jour) */
	previousFocus?: BriefingFocusRecord;
	/** Plan affiché ce jour-là (intitulés), pour la revue du soir */
	plan?: { date: string; titles: string[] };
	/** Propositions écartées : clé → date jusqu'à laquelle ne plus les montrer (incluse) */
	dismissed: Record<string, string>;
	updatedAt?: string;
}

export const emptyBriefingMemory = (): BriefingMemory => ({ dismissed: {} });

export function normalizeBriefingMemory(raw: unknown): BriefingMemory {
	const src = (raw && typeof raw === 'object' ? raw : {}) as Partial<BriefingMemory>;
	const focus = (r: unknown): BriefingFocusRecord | undefined => {
		const f = r as Partial<BriefingFocusRecord> | undefined;
		if (!f || typeof f.date !== 'string' || typeof f.title !== 'string' || typeof f.filePath !== 'string') return undefined;
		return {
			date: f.date,
			filePath: f.filePath,
			title: f.title,
			lineNumber: Number(f.lineNumber) || 1,
			outcome: f.outcome === 'done' || f.outcome === 'notDone' ? f.outcome : undefined,
			carry: Math.max(0, Number(f.carry) || 0)
		};
	};
	const dismissed: Record<string, string> = {};
	if (src.dismissed && typeof src.dismissed === 'object') {
		for (const [k, v] of Object.entries(src.dismissed)) {
			if (typeof v === 'string') dismissed[k] = v;
		}
	}
	const plan = src.plan && typeof src.plan.date === 'string' && Array.isArray(src.plan.titles)
		? { date: src.plan.date, titles: src.plan.titles.filter((t): t is string => typeof t === 'string') }
		: undefined;
	return {
		focus: focus(src.focus),
		previousFocus: focus(src.previousFocus),
		plan,
		dismissed,
		updatedAt: typeof src.updatedAt === 'string' ? src.updatedAt : undefined
	};
}

const sameTask = (a: { filePath: string; title: string }, b: { filePath: string; title: string }) =>
	a.filePath === b.filePath && a.title.trim() === b.title.trim();

/** Dernière tâche principale d'un jour antérieur à `today` (celle dont on prend des nouvelles). */
export function lastFocusBefore(memory: BriefingMemory, today: string): BriefingFocusRecord | undefined {
	if (memory.focus && memory.focus.date < today) return memory.focus;
	if (memory.previousFocus && memory.previousFocus.date < today) return memory.previousFocus;
	return undefined;
}

/**
 * Enregistre la tâche principale du jour. Un nouveau briefing le même jour remplace le choix du jour ;
 * une tâche reprise d'un jour sur l'autre sans être faite voit son compteur augmenter.
 */
export function recordFocus(
	memory: BriefingMemory,
	task: { filePath: string; title: string; lineNumber: number } | undefined,
	today: string,
	plannedTitles: string[] = []
): BriefingMemory {
	const before = lastFocusBefore(memory, today);
	const next: BriefingMemory = { ...memory, dismissed: { ...memory.dismissed }, updatedAt: new Date().toISOString() };
	next.previousFocus = before;
	next.plan = { date: today, titles: plannedTitles };
	if (!task) {
		next.focus = undefined;
		return next;
	}
	const carried = before && before.outcome !== 'done' && sameTask(before, task) ? before.carry + 1 : 0;
	const sameDaySame = memory.focus && memory.focus.date === today && sameTask(memory.focus, task);
	next.focus = {
		date: today,
		filePath: task.filePath,
		title: task.title,
		lineNumber: task.lineNumber,
		outcome: sameDaySame ? memory.focus!.outcome : undefined,
		carry: carried
	};
	return next;
}

/** Réponse du soir : la tâche principale du jour est faite ou non. */
export function setFocusOutcome(memory: BriefingMemory, today: string, outcome: 'done' | 'notDone'): BriefingMemory {
	if (!memory.focus || memory.focus.date !== today) return memory;
	return { ...memory, focus: { ...memory.focus, outcome }, updatedAt: new Date().toISOString() };
}

export function dismissUntil(memory: BriefingMemory, key: string, until: string): BriefingMemory {
	return { ...memory, dismissed: { ...memory.dismissed, [key]: until }, updatedAt: new Date().toISOString() };
}

/** Clés écartées encore actives aujourd'hui ; les anciennes sont oubliées. */
export function activeDismissals(memory: BriefingMemory, today: string): string[] {
	return Object.entries(memory.dismissed).filter(([, until]) => until >= today).map(([k]) => k);
}

export function pruneDismissals(memory: BriefingMemory, today: string): BriefingMemory {
	const dismissed: Record<string, string> = {};
	for (const [k, until] of Object.entries(memory.dismissed)) {
		if (until >= today) dismissed[k] = until;
	}
	return { ...memory, dismissed };
}

/** Fusion entre deux appareils : la mémoire la plus récente gagne, les mises de côté s'additionnent. */
export function mergeBriefingMemory(a?: BriefingMemory, b?: BriefingMemory): BriefingMemory | undefined {
	if (!a) return b;
	if (!b) return a;
	const newer = (b.updatedAt || '') > (a.updatedAt || '') ? b : a;
	const dismissed: Record<string, string> = { ...a.dismissed };
	for (const [k, until] of Object.entries(b.dismissed || {})) {
		if (!dismissed[k] || until > dismissed[k]) dismissed[k] = until;
	}
	return { ...newer, dismissed };
}

export const taskKey = (t: { filePath: string; lineNumber: number }) => `task:${t.filePath}:${t.lineNumber}`;
export const noteKey = (path: string) => `note:${path}`;
export const goalKey = (goal: string) => `goal:${goal}`;
