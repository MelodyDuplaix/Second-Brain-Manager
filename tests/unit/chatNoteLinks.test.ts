import { describe, expect, it } from 'vitest';
import { MentionTarget, citedLinks, matchMentions, mentionAt, mentionText, replaceMention } from '../../src/views/chatNoteLinks';

const note = (path: string, link?: string, aliases: string[] = []): MentionTarget => {
	const name = path.split('/').pop() as string;
	return { kind: 'note', name, path: `${path}.md`, link: link ?? name, aliases };
};
const targets = [note('Projets/Site web'), note('Réunion projet'), note('Projet jardin'), note('Contacts/Sam Martin', undefined, ['Le voisin']), { ...note('Projets'), kind: 'folder' as const }];
const names = (query: string) => matchMentions(targets, query)?.map(x => x.name) ?? null;
const at = (text: string) => mentionAt(text, text.length);

describe('citer une note dans le chat', () => {
	it('repère « @ » et « [[ » avant le curseur, pas une adresse e-mail', () => {
		expect(at('résume @pro')).toEqual({ start: 7, query: 'pro' });
		expect(at('@')).toEqual({ start: 0, query: '' });
		expect(at('l’idée (@site w')).toEqual({ start: 8, query: 'site w' });
		expect(at('voir[[Pro')).toEqual({ start: 4, query: 'Pro' });
		for (const text of ['sam@exemple.org', 'résume [[Projet jardin]] ', '@pro\nsuite', 'bonjour']) expect(at(text), text).toBeNull();
		expect(mentionAt('@pro et la suite', 4)).toEqual({ start: 0, query: 'pro' });
	});

	it('trie par proximité du nom, sans accents, avec les autres noms et les dossiers à la fin', () => {
		expect(names('projet')).toEqual(['Projet jardin', 'Réunion projet', 'Site web', 'Projets']);
		expect(names('reunion')).toEqual(['Réunion projet']);
		expect(names('jardin projet')).toEqual(['Projet jardin']);
		expect(matchMentions(targets, 'voisin')?.map(mentionText)).toEqual(['[[Sam Martin|Le voisin]]']);
		expect(names('')).toHaveLength(5);
	});

	it('se ferme quand la phrase continue sans correspondre à une note', () => {
		expect(names('Sam ')).toEqual(['Sam Martin']);
		expect(names('Sam demain')).toBeNull();
		expect(names('jardin ')).toBeNull();
	});

	it('écrit le lien à l’endroit du curseur, sans toucher au reste', () => {
		const text = 'compare @jar avec le budget';
		expect(replaceMention(text, 12, '[[Projet jardin]]')).toEqual({ value: 'compare [[Projet jardin]] avec le budget', caret: 25 });
		expect(replaceMention('résume @jar', 11, '[[Projet jardin]]').value).toBe('résume [[Projet jardin]] ');
		expect(replaceMention('résume [[jar]] stp', 12, '[[Projet jardin]]').value).toBe('résume [[Projet jardin]] stp');
		expect(replaceMention('range @proj', 11, '')).toEqual({ value: 'range ', caret: 6 });
		expect(mentionText(note('A/Notes', 'A/Notes'))).toBe('[[A/Notes|Notes]]');
	});

	it('retrouve les notes citées dans le message', () => {
		expect(citedLinks('résume [[Projet jardin]], [[A/Notes|Notes]] et [[Projet jardin#Idées]]')).toEqual(['Projet jardin', 'A/Notes']);
		expect(citedLinks('rien [[ ici')).toEqual([]);
	});
});
