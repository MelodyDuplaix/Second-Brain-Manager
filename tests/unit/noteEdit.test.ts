import { describe, it, expect } from 'vitest';
import { appendToSection, applyEdit, findPassage, findSection, locateEdit } from '../../src/services/noteEdit';
import { compactForModel } from '../../src/services/llmLimits';
import { JsonUtils } from '../../src/utils/jsonUtils';
import { ToolRegistry } from '../../src/services/toolRegistry';
import { VaultContextService } from '../../src/services/vaultContextService';
import { DEFAULT_SETTINGS } from '../../src/main';
import { TFile } from '../mocks/obsidian';

const NOTE = [
	'---',
	'tags: [autisme]',
	'---',
	'',
	'![[Vidéos.base]]',
	'',
	'# Données',
	'',
	'| nom          | source                 |',
	'| ------------ | ---------------------- |',
	'| Vidéo A      | https://exemple.fr/a   |',
	'| Vidéo B      | https://exemple.fr/b   |',
	'',
	'## Sous-partie',
	'Détail',
	'',
	'# Suite',
	'Fin'
].join('\n');

describe('noteEdit', () => {
	it('finds a section at any heading level, up to the next heading of same or higher level', () => {
		const sec = findSection(NOTE, 'données')!;
		const body = NOTE.slice(sec.from, sec.to);
		expect(body).toContain('| Vidéo B');
		expect(body).toContain('## Sous-partie');
		expect(body).not.toContain('# Suite');
		expect(findSection(NOTE, '## Sous-partie')).not.toBeNull();
		expect(findSection(NOTE, 'Absente')).toBeNull();
	});

	it('ignores headings inside code fences', () => {
		const text = '# A\n```\n# pas un titre\n```\ntexte\n# B\n';
		const sec = findSection(text, 'A')!;
		expect(text.slice(sec.from, sec.to)).toContain('# pas un titre');
	});

	it('replaces a section body and keeps the heading and what follows', () => {
		const out = applyEdit(NOTE, { section: 'Données' }, '- [Vidéo A](https://exemple.fr/a)\n- [Vidéo B](https://exemple.fr/b)');
		expect(out).toBe([
			'---',
			'tags: [autisme]',
			'---',
			'',
			'![[Vidéos.base]]',
			'',
			'# Données',
			'',
			'- [Vidéo A](https://exemple.fr/a)',
			'- [Vidéo B](https://exemple.fr/b)',
			'',
			'# Suite',
			'Fin'
		].join('\n'));
	});

	it('finds a passage copied from the compacted table the model saw', () => {
		const compacted = compactForModel(NOTE);
		const seen = compacted.split('\n').slice(8, 12).join('\n');
		expect(seen).toBe('| nom | source |\n|---|---|\n| Vidéo A | https://exemple.fr/a |\n| Vidéo B | https://exemple.fr/b |');
		const at = findPassage(NOTE, seen);
		expect('error' in at).toBe(false);
		if (!('error' in at)) {
			expect(NOTE.slice(at.from, at.to)).toBe(NOTE.split('\n').slice(8, 12).join('\n'));
		}
		const out = applyEdit(NOTE, { find: seen }, '- A\n- B') as string;
		expect(out).toContain('# Données\n\n- A\n- B\n\n## Sous-partie');
	});

	it('refuses ambiguous or missing passages and missing sections', () => {
		expect(locateEdit('a x a x', { find: 'a' })).toEqual({ error: expect.stringContaining('plusieurs fois') });
		expect(locateEdit(NOTE, { find: 'introuvable' })).toEqual({ error: expect.stringContaining('introuvable') });
		expect(applyEdit(NOTE, { section: 'Absente' }, 'x')).toEqual({ error: expect.stringContaining('Absente') });
	});

	it('replaces the whole body but keeps the frontmatter', () => {
		const out = applyEdit(NOTE, {}, 'Nouveau corps\n') as string;
		expect(out).toBe('---\ntags: [autisme]\n---\nNouveau corps\n');
	});

	it('appends under a section whatever its level, at the end of the section', () => {
		const out = appendToSection(NOTE, '- Vidéo C', 'Suite');
		expect(out.endsWith('# Suite\nFin\n- Vidéo C\n')).toBe(true);
		const mid = appendToSection('# A\nun\n\n# B\ndeux\n', '- ajout', 'A');
		expect(mid).toBe('# A\nun\n- ajout\n\n# B\ndeux\n');
		expect(appendToSection('# A\n', '- x', 'Nouvelle')).toBe('# A\n\n## Nouvelle\n- x\n');
	});
});

describe('tool call recovery', () => {
	it('recognises a bare argument object as the tool whose parameters it matches', () => {
		const output = '```json\n{\n  "filePath": "Note.md",\n  "entryText": "- a\\n- b",\n  "section": "Données"\n}\n```';
		const res = JsonUtils.extractToolCallsFromText(output, args => ToolRegistry.inferToolName(args));
		expect(res.toolCalls).toEqual([{ name: 'propose_append_to_note', arguments: { filePath: 'Note.md', entryText: '- a\n- b', section: 'Données' } }]);
		expect(res.cleanText).toBe('');
	});

	it('does not guess when the keys fit no tool, or several', () => {
		expect(ToolRegistry.inferToolName({ foo: 1 })).toBeUndefined();
		expect(ToolRegistry.inferToolName({ filePath: 'x.md' })).toBeUndefined();
		expect(ToolRegistry.inferToolName({ filePath: 'x.md', replacement: 'y', section: 'S' })).toBe('propose_edit_note');
	});
});

describe('propose_edit_note', () => {
	function registryWith(content: string) {
		const file = new TFile();
		file.path = 'Perso/Vidéos.md';
		file.basename = 'Vidéos';
		const app: any = {
			vault: {
				getMarkdownFiles: () => [file],
				getAllLoadedFiles: () => [file],
				read: async () => content,
				cachedRead: async () => content,
				getFileByPath: (p: string) => (p === file.path ? file : null),
				getAbstractFileByPath: (p: string) => (p === file.path ? file : null)
			},
			metadataCache: { getFileCache: () => null, getFirstLinkpathDest: () => null },
			workspace: { getActiveFile: () => null }
		};
		return new ToolRegistry(new VaultContextService(app, { ...DEFAULT_SETTINGS }));
	}

	it('proposes a section replacement with the text it replaces', async () => {
		const res = await registryWith(NOTE).executeTool({
			name: 'propose_edit_note',
			arguments: { filePath: 'Perso/Vidéos.md', section: 'Données', replacement: '- A\n- B' }
		});
		expect(res.actionProposals).toHaveLength(1);
		const p = res.actionProposals![0] as any;
		expect(p.type).toBe('edit_note');
		expect(p.targetPath).toBe('Perso/Vidéos.md');
		expect(p.previousText).toContain('| Vidéo A');
		expect(p.replacement).toBe('- A\n- B');
	});

	it('explains why nothing is proposed when the section does not exist', async () => {
		const res = await registryWith(NOTE).executeTool({
			name: 'propose_edit_note',
			arguments: { filePath: 'Perso/Vidéos.md', section: 'Inexistante', replacement: 'x' }
		});
		expect(res.actionProposals ?? []).toHaveLength(0);
		expect(res.output).toContain('Inexistante');
	});
});
