import { App, TFile, TFolder, normalizePath, parseFrontMatterAliases } from 'obsidian';
import type { VaultFilterService } from '../services/vaultFilterService';
import { fold } from './chatSlashCommands';

/* ==========================================================================
   Citer une note dans un message du chat : « @ » ou « [[ » ouvre la liste des
   notes, le choix écrit un lien à cet endroit. Les notes en lien dans le
   message envoyé sont jointes pour l'IA.
   ========================================================================== */

export interface MentionTarget {
	kind: 'note' | 'folder';
	name: string;
	path: string;
	/** Lien écrit dans le message (note seulement) */
	link: string;
	aliases: string[];
	/** Autre nom qui correspond à ce qui est tapé */
	alias?: string;
}

interface Mention {
	/** Début du « @ » ou du « [[ » */
	start: number;
	query: string;
}

const MAX_NOTES = 30;
const MAX_FOLDERS = 5;

/** Citation en cours juste avant le curseur ; une adresse e-mail n'en est pas une. */
export function mentionAt(value: string, caret: number): Mention | null {
	const match = /(?:^|[\s("'«’])(@|\[\[)([^\n@[\]|#^]{0,80})$/.exec(value.slice(0, caret)) ?? /(\[\[)([^\n@[\]|#^]{0,80})$/.exec(value.slice(0, caret));
	return match ? { start: caret - match[1].length - match[2].length, query: match[2] } : null;
}

/** Cibles qui correspondent, les plus proches d'abord ; `null` si rien : la liste se ferme et on continue d'écrire. */
export function matchMentions(targets: MentionTarget[], query: string): MentionTarget[] | null {
	const q = fold(query);
	const words = q.split(/\s+/).filter(Boolean);
	const rank = (text: string): number => {
		const name = fold(text);
		if (name === q) return 0;
		if (name.startsWith(q)) return 1;
		const at = name.indexOf(q);
		if (at > 0) return /[\p{L}\p{N}]/u.test(name[at - 1]) ? 3 : 2;
		return words.length > 1 && words.every(w => w.length > 2 && name.includes(w)) ? 4 : Infinity;
	};
	const scored = !q ? targets.map(target => ({ target, score: 0 })) : targets.flatMap(target => {
		const own = rank(target.name);
		const alias = target.aliases.map(a => ({ a, score: rank(a) + 0.5 })).sort((x, y) => x.score - y.score)[0];
		const byPath = q.length > 2 && !/\s$/.test(q) && fold(target.path).includes(q) ? 5 : Infinity;
		const score = Math.min(own, alias?.score ?? Infinity, byPath);
		return score === Infinity ? [] : [{ target: alias && alias.score < Math.min(own, byPath) ? { ...target, alias: alias.a } : target, score }];
	});
	// À égalité, l'ordre de départ (notes récentes d'abord) est gardé
	const sorted = scored.sort((a, b) => a.score - b.score).map(x => x.target);
	const list = [...sorted.filter(x => x.kind === 'note').slice(0, MAX_NOTES), ...sorted.filter(x => x.kind === 'folder').slice(0, MAX_FOLDERS)];
	return list.length ? list : null;
}

/** Texte du lien ; une note rangée dans un dossier garde son nom court à l'affichage. */
export function mentionText(target: MentionTarget): string {
	const shown = target.alias ?? target.name;
	return target.link === shown ? `[[${target.link}]]` : `[[${target.link}|${shown}]]`;
}

/** Remplace la citation en cours par `text`, et place le curseur après. */
export function replaceMention(value: string, caret: number, text: string): { value: string; caret: number } {
	const mention = mentionAt(value, caret);
	const start = mention ? mention.start : caret;
	// « ]] » déjà là : le lien corrigé au milieu ne le double pas
	const after = value.slice(start).startsWith('[[') ? value.slice(caret).replace(/^[^[\]\n]*\]\]/, '') : value.slice(caret);
	const head = value.slice(0, start) + text + (text && !/^[\s.,;:!?)»]/.test(after) ? ' ' : '');
	return { value: head + after, caret: head.length };
}

/** Notes citées par lien dans un message, sans doublon ni image. */
export function citedLinks(text: string): string[] {
	const links = [...text.matchAll(/\[\[([^[\]|#^\n]+)[^[\]\n]*\]\]/g)].map(m => m[1].trim()).filter(Boolean);
	return [...new Set(links)];
}

/** Notes et dossiers que l'IA a le droit de lire, les notes récentes d'abord. */
export function mentionTargets(app: App, filter: VaultFilterService, active: TFile | null): MentionTarget[] {
	const recent = [active?.path, ...app.workspace.getLastOpenFiles()];
	const place = (file: TFile): number => {
		const at = recent.indexOf(file.path);
		return at === -1 ? recent.length : at;
	};
	const notes = app.vault.getMarkdownFiles()
		.filter(file => !filter.isFileExcluded(file))
		.map(file => ({ file, at: place(file) }))
		.sort((a, b) => a.at - b.at || b.file.stat.mtime - a.file.stat.mtime)
		.map(({ file }): MentionTarget => ({
			kind: 'note', name: file.basename, path: file.path,
			link: app.metadataCache.fileToLinktext(file, '', true),
			aliases: parseFrontMatterAliases(app.metadataCache.getFileCache(file)?.frontmatter) ?? []
		}));
	const folders = app.vault.getAllLoadedFiles()
		.filter((f): f is TFolder => f instanceof TFolder && f.path !== '/' && f.path !== '' && !filter.isFolderExcluded(normalizePath(f.path)))
		.map((f): MentionTarget => ({ kind: 'folder', name: f.name, path: f.path, link: '', aliases: [] }));
	return [...notes, ...folders];
}
