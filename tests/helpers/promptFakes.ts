import { vi } from 'vitest';
import { TFile } from 'obsidian';
import { DEFAULT_SETTINGS } from '../../src/main';

/** Éditeur minimal adossé à une chaîne, avec sélection et curseur. */
export function fakeEditor(initial: string, selFrom = 0, selTo = selFrom) {
	let value = initial;
	let from = selFrom;
	let to = selTo;
	const posToOffset = (pos: { line: number; ch: number }) => {
		const lines = value.split('\n');
		let off = 0;
		for (let i = 0; i < pos.line; i++) off += lines[i].length + 1;
		return off + pos.ch;
	};
	const offsetToPos = (off: number) => {
		const before = value.slice(0, off).split('\n');
		return { line: before.length - 1, ch: before[before.length - 1].length };
	};
	return {
		getValue: () => value,
		setValue: (v: string) => { value = v; },
		getSelection: () => value.slice(from, to),
		getCursor: (which?: string) => offsetToPos(which === 'from' || which === 'anchor' ? from : to),
		posToOffset,
		offsetToPos,
		getLine: (n: number) => value.split('\n')[n] ?? '',
		lineCount: () => value.split('\n').length,
		replaceRange: vi.fn((text: string, a: { line: number; ch: number }, b?: { line: number; ch: number }) => {
			const start = posToOffset(a);
			const end = b ? posToOffset(b) : start;
			value = value.slice(0, start) + text + value.slice(end);
		}),
		/** Place la sélection (simule l'utilisateur qui clique ailleurs pendant la génération). */
		select: (a: number, b = a) => { from = a; to = b; }
	};
}

export function fakeFile(path: string): TFile {
	const file = new TFile();
	file.path = path;
	file.name = path.split('/').pop() ?? path;
	file.basename = file.name.replace(/\.md$/, '');
	(file as unknown as { stat: { mtime: number } }).stat = { mtime: 0 };
	return file;
}

/** Plugin et application factices : un coffre en mémoire, des propriétés modifiables. */
export function fakeEnvironment(editor: ReturnType<typeof fakeEditor>, notePath = 'Notes/Réunion.md') {
	const file = fakeFile(notePath);
	const frontmatter: Record<string, unknown> = {};
	const files = new Map<string, { file: TFile; content: string }>();
	const view = { editor, file };
	const app = {
		workspace: {
			getActiveViewOfType: vi.fn(() => view),
			getLeavesOfType: vi.fn(() => []),
			iterateAllLeaves: vi.fn(),
			getLeaf: vi.fn(() => ({ openFile: vi.fn() }))
		},
		metadataCache: {
			getFileCache: vi.fn(() => ({ frontmatter })),
			resolvedLinks: {} as Record<string, Record<string, number>>,
			getFirstLinkpathDest: vi.fn((link: string) => files.get(`${link}.md`)?.file ?? null)
		},
		vault: {
			getAbstractFileByPath: vi.fn((p: string) => files.get(p)?.file ?? null),
			getMarkdownFiles: vi.fn(() => Array.from(files.values()).map(f => f.file)),
			cachedRead: vi.fn(async (f: TFile) => files.get(f.path)?.content ?? ''),
			process: vi.fn(async (f: TFile, fn: (c: string) => string) => {
				const entry = files.get(f.path);
				if (entry) entry.content = fn(entry.content);
			}),
			create: vi.fn(async (p: string, content: string) => {
				const f = fakeFile(p);
				files.set(p, { file: f, content });
				return f;
			}),
			createFolder: vi.fn(async () => undefined)
		},
		fileManager: {
			processFrontMatter: vi.fn(async (_f: TFile, fn: (fm: Record<string, unknown>) => void) => fn(frontmatter)),
			renameFile: vi.fn(async (f: TFile, newPath: string) => {
				f.path = newPath;
				f.name = newPath.split('/').pop() ?? newPath;
				f.basename = f.name.replace(/\.md$/, '');
			}),
			trashFile: vi.fn(async () => undefined)
		}
	};
	const plugin = {
		app,
		settings: { ...DEFAULT_SETTINGS, llmProvider: 'gemini', llmModel: 'gemini-2.5-pro' },
		getSecretApiKey: vi.fn().mockResolvedValue('test-key'),
		openChatWithConversation: vi.fn(async () => undefined)
	};
	const addNote = (path: string, content: string) => files.set(path, { file: fakeFile(path), content });
	return { app, plugin, file, view, frontmatter, files, addNote };
}
