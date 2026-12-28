import { TFile } from 'obsidian';
import type SecondBrainPlugin from '../main';
import { DAY_START, findDayPlan, fold, parseWeekNote, setLineDuration } from '../models/dayPlanner';
import { DailyEntryParser } from './dailyEntriesService';
import { isSameActivity } from './dayPlannerEngine';
import { weekNoteFile } from './dayPlannerService';
import { CalendarDate } from './taskCalendarService';
import { VaultContextService } from './vaultContextService';

/* ==========================================================================
   Durées prévues dans la semaine type, comparées au temps noté dans les notes
   quotidiennes. Les lignes que le planning a écrites et que personne n'a
   changées ne comptent pas : elles ne disent que ce qui était prévu.
   ========================================================================== */

const DAYS_READ = 28;
/** En dessous, une moyenne ne veut rien dire */
const DAYS_NEEDED = 4;

export interface NotedDay {
	date: string;
	entries: Array<{ start: number; end: number; text: string }>;
}

/** Activité dont la durée prévue s'éloigne de ce qui est noté. */
export interface DurationGap {
	/** Lignes de la note de semaine type (une par groupe de jours), et leur texte au moment de la comparaison */
	lines: Array<{ line: number; source: string }>;
	label: string;
	private: boolean;
	planned: number;
	/** Durée médiane notée, arrondie à 5 minutes */
	actual: number;
	/** Nombre de jours où l'activité a été notée */
	days: number;
}

export interface DurationReview {
	gaps: DurationGap[];
	/** Activités notées assez souvent pour être comparées */
	compared: number;
}

const median = (values: number[]): number => {
	const sorted = [...values].sort((a, b) => a - b);
	const half = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
};

export const gapKey = (gap: Pick<DurationGap, 'label' | 'planned'>): string => `${fold(gap.label)}|${gap.planned}`;
const AFTERNOON = 14 * 60;

export function compareDurations(week: string, days: NotedDay[], kept: Record<string, number> = {}): DurationReview {
	const source = week.split(/\r?\n/);
	const found = new Map<string, { label: string; private: boolean; planned: number; lines: Set<number>; times: number[] }>();
	for (const { date, entries } of days) {
		const blocks = parseWeekNote(week, CalendarDate.fromISO(date).getDay()).blocks.filter(b => b.duration > 0 && b.kind !== 'filler');
		const spent = new Map<string, number>();
		for (const entry of entries) {
			// « Dents » du matin et du soir : la ligne va au bloc le plus proche
			const [block] = blocks.filter(b => isSameActivity(b.label, entry.text)).sort((a, b) => Math.abs(a.start - entry.start) - Math.abs(b.start - entry.start));
			if (!block) continue;
			// Faite en plusieurs fois dans la journée : le total compte
			// La même activité écrite pour plusieurs groupes de jours ; « Dents » du soir reste à part de celle du matin
			const key = `${gapKey({ label: block.label, planned: block.duration })}|${block.start < AFTERNOON}`;
			spent.set(key, (spent.get(key) ?? 0) + entry.end - entry.start);
			const known = found.get(key) ?? { label: block.label, private: Boolean(block.private), planned: block.duration, lines: new Set<number>(), times: [] };
			known.lines.add(block.line);
			found.set(key, known);
		}
		spent.forEach((minutes, key) => found.get(key)?.times.push(minutes));
	}
	const enough = [...found.values()].filter(f => f.times.length >= DAYS_NEEDED);
	const gaps = enough.map((f): DurationGap => ({
		lines: [...f.lines].sort((a, b) => a - b).map(line => ({ line, source: source[line] })), label: f.label, private: f.private, planned: f.planned,
		actual: Math.max(5, Math.round(median(f.times) / 5) * 5), days: f.times.length
	})).filter(g => Math.abs(g.actual - g.planned) >= Math.max(10, g.planned * 0.2)
		&& !(gapKey(g) in kept && Math.abs(kept[gapKey(g)] - g.actual) < 10));
	return { gaps: gaps.sort((a, b) => Math.abs(b.actual - b.planned) - Math.abs(a.actual - a.planned)), compared: enough.length };
}

export class DayPlannerDurations {
	private static cache: { key: string; review: DurationReview } | null = null;

	/** Compare les quatre dernières semaines ; null sans note de semaine type. */
	public static async review(plugin: SecondBrainPlugin, today: string): Promise<DurationReview | null> {
		const file = weekNoteFile(plugin);
		if (!file) return null;
		const key = `${today}|${file.path}|${file.stat?.mtime}`;
		if (this.cache?.key === key) return this.cache.review;
		const vault = new VaultContextService(plugin.app, plugin.settings);
		const parser = new DailyEntryParser(plugin.settings);
		const days = await Promise.all(Array.from({ length: DAYS_READ }, async (_, i): Promise<NotedDay> => {
			const date = CalendarDate.addDays(today, -i - 1);
			const { content = '' } = await vault.getDailyNote(date);
			const planned = new Set([
				...(plugin.pluginData?.dayPlanLines?.[date] ?? []),
				...(findDayPlan(plugin.pluginData, date)?.blocks ?? []).flatMap(b => (b.raw && !b.resized ? [b.raw] : []))
			]);
			return {
				date,
				entries: parser.parse(content, '', '')
					.filter(e => e.end !== null && e.start >= DAY_START && e.statusChar !== '-' && !planned.has(e.raw))
					.map(e => ({ start: e.start, end: (e.end as number) + ((e.end as number) < e.start ? 1440 : 0), text: e.text }))
			};
		}));
		const review = compareDurations(await plugin.app.vault.cachedRead(file), days, plugin.settings.dayPlanner.keptDurations);
		this.cache = { key, review };
		return review;
	}

	/** Écrit les durées notées dans la semaine type ; renvoie celles qui ont pu l'être. */
	public static async apply(plugin: SecondBrainPlugin, gaps: DurationGap[]): Promise<DurationGap[]> {
		const file = weekNoteFile(plugin);
		const applied: DurationGap[] = [];
		if (!(file instanceof TFile)) return applied;
		await plugin.app.vault.process(file, content => {
			applied.length = 0;
			const eol = content.includes('\r\n') ? '\r\n' : '\n';
			const lines = content.split(/\r?\n/);
			for (const gap of gaps) {
				let changed = false;
				for (const { line, source } of gap.lines) {
					// Ligne modifiée depuis la comparaison : elle n'est pas touchée
					const next = lines[line] === source ? setLineDuration(source, gap.actual) : null;
					if (next === null) continue;
					lines[line] = next;
					changed = true;
				}
				if (changed) applied.push(gap);
			}
			return applied.length ? lines.join(eol) : content;
		});
		this.cache = null;
		return applied;
	}

	/** Garde la durée prévue : plus proposée tant que le temps noté ne change pas nettement. */
	public static async keep(plugin: SecondBrainPlugin, gap: DurationGap): Promise<void> {
		plugin.settings.dayPlanner.keptDurations[gapKey(gap)] = gap.actual;
		this.cache = null;
		await plugin.saveSettings();
	}
}
