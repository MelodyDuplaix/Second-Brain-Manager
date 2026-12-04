import { describe, it, expect } from 'vitest';
import {
	EditorSnapshot,
	applyTextEdit,
	computeTextEdit,
	fieldsToText,
	fillVariables,
	formatBlock,
	frontmatterEnd,
	locateTarget,
	parseFieldsText,
	parsePropertyValue,
	resolveTarget,
	resolveTargetKind,
	sanitizeFileName,
	stripCodeFence
} from '../../src/services/prompts/promptText';

const NOTE = `---
tags: [projet]
---
# Projet

Premier paragraphe
sur deux lignes.

Deuxième paragraphe.

## Tâches
- [ ] Écrire le rapport
- [ ] Relire

## Notes
Fin.`;

function snap(content: string, cursorText: string, selection?: string): EditorSnapshot {
	const cursor = content.indexOf(cursorText);
	if (selection) {
		const from = content.indexOf(selection);
		return { content, selectionFrom: from, selectionTo: from + selection.length, cursor: from + selection.length };
	}
	return { content, selectionFrom: cursor, selectionTo: cursor, cursor };
}

function apply(content: string, edit: ReturnType<typeof computeTextEdit>): string {
	expect(edit).not.toBeNull();
	return applyTextEdit(content, edit!);
}

describe('résolution de la cible', () => {
	it('repère le bloc de propriétés', () => {
		expect(NOTE.slice(frontmatterEnd(NOTE))).toMatch(/^# Projet/);
		expect(frontmatterEnd('Pas de propriétés')).toBe(0);
	});

	it('prend la sélection quand il y en a une, sinon le maillon suivant', () => {
		const withSel = snap(NOTE, '', 'Deuxième');
		expect(resolveTarget(withSel, ['selection', 'body'])?.text).toBe('Deuxième');
		const noSel = snap(NOTE, 'Deuxième');
		const body = resolveTarget(noSel, ['selection', 'body']);
		expect(body?.kind).toBe('body');
		expect(body?.text.startsWith('# Projet')).toBe(true);
	});

	it('paragraphe : lignes contiguës autour du curseur, sans le titre', () => {
		const t = resolveTargetKind(snap(NOTE, 'sur deux'), 'paragraph');
		expect(t?.text).toBe('Premier paragraphe\nsur deux lignes.');
	});

	it('section : du titre au titre suivant de même niveau', () => {
		const t = resolveTargetKind(snap(NOTE, 'Relire'), 'section');
		expect(t?.text).toBe('## Tâches\n- [ ] Écrire le rapport\n- [ ] Relire');
	});

	it('ligne : la ligne du curseur ; vide = pas de cible', () => {
		expect(resolveTargetKind(snap(NOTE, 'Écrire'), 'line')?.text).toBe('- [ ] Écrire le rapport');
		const empty = { content: 'a\n\nb', selectionFrom: 2, selectionTo: 2, cursor: 2 };
		expect(resolveTargetKind(empty, 'line')).toBeNull();
		expect(resolveTarget(empty, ['selection', 'line'])).toBeNull();
	});
});

describe('ancrage de la cible', () => {
	it('retrouve le texte d\'origine même si la note a changé avant lui', () => {
		const target = resolveTargetKind(snap(NOTE, '', 'Deuxième paragraphe.'), 'selection')!;
		const edited = NOTE.replace('# Projet', '# Projet renommé avec un titre plus long');
		const range = locateTarget(edited, target)!;
		expect(edited.slice(range.from, range.to)).toBe('Deuxième paragraphe.');
	});

	it('ne remplace rien si le texte d\'origine a disparu', () => {
		const target = resolveTargetKind(snap(NOTE, '', 'Deuxième paragraphe.'), 'selection')!;
		const edited = NOTE.replace('Deuxième paragraphe.', 'Autre chose.');
		expect(computeTextEdit(edited, { kind: 'replace' }, target, 'X', 0)).toBeNull();
	});
});

describe('destinations dans le texte', () => {
	const sel = resolveTargetKind(snap(NOTE, '', 'Deuxième paragraphe.'), 'selection')!;

	it('remplace la cible', () => {
		expect(apply(NOTE, computeTextEdit(NOTE, { kind: 'replace' }, sel, 'Second paragraphe.', 0))).toContain('\nSecond paragraphe.\n');
	});

	it('insère après et avant avec une ligne vide', () => {
		const after = apply(NOTE, computeTextEdit(NOTE, { kind: 'after' }, sel, 'Ajout', 0));
		expect(after).toContain('Deuxième paragraphe.\n\nAjout\n\n## Tâches');
		const before = apply(NOTE, computeTextEdit(NOTE, { kind: 'before' }, sel, 'Avant', 0));
		expect(before).toContain('sur deux lignes.\n\nAvant\n\nDeuxième paragraphe.');
	});

	it('sous-tâches juste sous la ligne de tâche', () => {
		const line = resolveTargetKind(snap(NOTE, 'Écrire'), 'line')!;
		const out = apply(NOTE, computeTextEdit(NOTE, { kind: 'after' }, line, '\t- [ ] Plan\n\t- [ ] Données', 0));
		expect(out).toContain('- [ ] Écrire le rapport\n\t- [ ] Plan\n\t- [ ] Données\n- [ ] Relire');
	});

	it('début de note : après les propriétés', () => {
		const out = apply(NOTE, computeTextEdit(NOTE, { kind: 'note-start' }, sel, '> Résumé', 0));
		expect(out.startsWith('---\ntags: [projet]\n---\n> Résumé\n\n# Projet')).toBe(true);
	});

	it('sous un titre existant : à la fin de sa section, en prolongeant la liste', () => {
		const out = apply(NOTE, computeTextEdit(NOTE, { kind: 'under-heading', heading: 'tâches' }, sel, '- [ ] Envoyer', 0));
		expect(out).toContain('- [ ] Relire\n- [ ] Envoyer\n\n## Notes');
	});

	it('sous un titre absent : crée le titre en fin de note', () => {
		const out = apply(NOTE, computeTextEdit(NOTE, { kind: 'under-heading', heading: '📋 Actions extraites' }, sel, '- [ ] A', 0));
		expect(out.endsWith('Fin.\n\n## 📋 Actions extraites\n- [ ] A\n')).toBe(true);
	});

	it('au curseur : insertion exacte', () => {
		const out = apply('ab', computeTextEdit('ab', { kind: 'cursor' }, sel, 'X', 1));
		expect(out).toBe('aXb');
	});
});

describe('mise en forme et nettoyage', () => {
	it('callout et citation', () => {
		expect(formatBlock('a\n\nb', { kind: 'callout', callout: 'summary', title: 'Résumé' })).toBe('> [!summary] Résumé\n> a\n>\n> b');
		expect(formatBlock('a', { kind: 'quote' })).toBe('> a');
		expect(formatBlock('a  \n', { kind: 'raw' })).toBe('a');
	});

	it('retire le bloc de code englobant', () => {
		expect(stripCodeFence('```markdown\nA\nB\n```')).toBe('A\nB');
	});

	it('nom de fichier valide', () => {
		expect(sanitizeFileName('# « Réunion: budget / 2027 ? »\nsuite')).toBe('Réunion budget 2027');
	});

	it('variables connues remplacées, inconnues conservées', () => {
		expect(fillVariables('{{titre}} – {{inconnue}}', n => (n === 'titre' ? 'Note' : undefined))).toBe('Note – {{inconnue}}');
	});
});

describe('propriétés et champs', () => {
	it('valeur simple, nombre et liste', () => {
		expect(parsePropertyValue('Un résumé', 'resume', undefined)).toBe('Un résumé');
		expect(parsePropertyValue('5', 'energie', undefined)).toBe(5);
		expect(parsePropertyValue('#idée, #projet perso', 'tags', undefined)).toEqual(['idée', 'projet-perso']);
		expect(parsePropertyValue('- a\n- b', 'sujets', undefined)).toEqual(['a', 'b']);
	});

	it('ajout à une liste existante sans doublon', () => {
		expect(parsePropertyValue('b, c', 'tags', ['a', 'b'], true)).toEqual(['a', 'b', 'c']);
	});

	it('JSON → « clé: valeur » → relu', () => {
		const text = fieldsToText('```json\n{"titre": "Plan 2027", "tags": ["a", "b"]}\n```', ['titre', 'tags']);
		expect(text).toBe('titre: Plan 2027\ntags: a, b');
		expect(parseFieldsText(text)).toEqual([{ key: 'titre', value: 'Plan 2027' }, { key: 'tags', value: 'a, b' }]);
	});
});
