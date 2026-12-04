import { App, normalizePath, TFile } from 'obsidian';
import { ObsidianTask } from '../models/task';

/**
 * Modification d'une ligne de tâche depuis une carte du briefing, avec possibilité d'annuler.
 * La ligne est retrouvée par son numéro, ou par son intitulé si la note a bougé entre-temps.
 */
export interface LineChange {
	before: string;
	after: string;
	undo: () => Promise<boolean>;
}

function locate(lines: string[], task: Pick<ObsidianTask, 'lineNumber' | 'title'>): number {
	const idx = task.lineNumber - 1;
	if (lines[idx] !== undefined && lines[idx].includes(task.title)) return idx;
	const search = task.title.trim().toLowerCase();
	return lines.findIndex(l => /^\s*[-*+]\s*\[/.test(l) && l.toLowerCase().includes(search));
}

export async function changeTaskLine(
	app: App,
	task: Pick<ObsidianTask, 'filePath' | 'lineNumber' | 'title'>,
	mutate: (line: string) => string
): Promise<LineChange | null> {
	const path = normalizePath(task.filePath);
	const file = app.vault.getFileByPath(path) || app.vault.getAbstractFileByPath(path);
	if (!(file instanceof TFile)) return null;

	let before = '';
	let after = '';
	let lineIdx = -1;
	await app.vault.process(file, (content) => {
		const eol = content.includes('\r\n') ? '\r\n' : '\n';
		const lines = content.split(eol);
		const idx = locate(lines, task);
		if (idx === -1) return content;
		before = lines[idx];
		after = mutate(before);
		if (after === before) return content;
		lines[idx] = after;
		lineIdx = idx;
		return lines.join(eol);
	});
	if (lineIdx === -1) return null;

	return {
		before,
		after,
		undo: async () => {
			let restored = false;
			await app.vault.process(file, (content) => {
				const eol = content.includes('\r\n') ? '\r\n' : '\n';
				const lines = content.split(eol);
				const idx = lines[lineIdx] === after ? lineIdx : lines.indexOf(after);
				if (idx === -1) return content;
				lines[idx] = before;
				restored = true;
				return lines.join(eol);
			});
			return restored;
		}
	};
}
