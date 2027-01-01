import { describe, expect, it } from 'vitest';
import { TFile } from 'obsidian';
import { folderOverview, isInboxNote, landmarkKind } from '../../src/services/vaultLandmarks';
import { VaultContextService } from '../../src/services/vaultContextService';
import { DEFAULT_SETTINGS, SecondBrainSettings } from '../../src/main';

const auto = { projects: [], people: [] };
const kind = (path: string, frontmatter?: Record<string, unknown>, folders = auto as { projects: string[]; people: string[] }) => landmarkKind(path, frontmatter, folders);

describe('what a note is', () => {
	it('is read from the folder, whatever its number, accents, language or depth', () => {
		for (const path of ['01 - Projets/Site.md', 'Projects/Site.md', '🚀 Projets/2026/Site.md', 'Travail/PROYECTOS/Site.md', 'Mes projets/Site.md']) expect(kind(path), path).toBe('project');
		for (const path of ['03 - Contacts/Claire.md', 'People/Sam.md', '4 Ressources/personnes/Claire.md', 'CRM/Acme.md']) expect(kind(path), path).toBe('person');
	});

	it('is never guessed from a title, nor from a long folder name', () => {
		for (const path of [
			'4 Ressources/Articles/Comment gérer un projet.md', 'Cuisine/Contact chaleur.md', 'Livres/Une personne à part.md',
			'Cours/Gestion de projet avancée en équipe/Notes.md', 'Ressources/Domaines viticoles.md', 'Projet.md'
		]) expect(kind(path), path).toBeNull();
	});

	it('is read from the properties too, the nearest clue winning', () => {
		expect(kind('Notes/Claire.md', { type: 'Personne' })).toBe('person');
		expect(kind('Notes/Site.md', { Catégorie: ['[[Projet]]'] })).toBe('project');
		expect(kind('Projets/Claire.md', { type: 'contact' })).toBe('person');
		expect(kind('Projets/Site/Contacts/Claire.md')).toBe('person');
		expect(kind('Notes/Divers.md', { type: 'article', auteur: 'personne' })).toBeNull();
	});

	it('follows the folders chosen in the settings instead of guessing', () => {
		const chosen = { projects: ['Chantiers'], people: [] };
		expect(kind('chantiers/Toit.md', undefined, chosen)).toBe('project');
		expect(kind('Projets/Ancien.md', undefined, chosen)).toBeNull();
		expect(kind('Contacts/Claire.md', undefined, chosen)).toBe('person');
		expect(kind('Chantiers bis/Autre.md', undefined, chosen)).toBeNull();
	});
});

describe('notes to sort', () => {
	it('come from the inbox, the root or an untitled note, not from a title', () => {
		for (const path of ['À classer/Idée.md', 'Inbox/Idée.md', 'Racine.md', 'Perso/Sans titre 3.md', 'Perso/Untitled.md', 'Notes en vrac/Idée.md']) expect(isInboxNote(path, 'À classer'), path).toBe(true);
		for (const path of ['À classer plus tard/Idée.md', 'Cuisine/Épices en vrac.md', 'Perso/Un film sans titre.md']) expect(isInboxNote(path, 'À classer'), path).toBe(false);
		expect(isInboxNote('Perso/Idée.md', '/')).toBe(false);
	});
});

describe('folder overview', () => {
	it('lists the folders of the vault with their size', () => {
		const paths = ['B/x/1.md', 'B/x/2.md', 'B/y/3.md', 'B/4.md', 'A/5.md', 'racine.md'];
		expect(folderOverview(paths)).toEqual(['A (1)', 'B (4) : x (2), y (1)']);
	});

	it('stays short on a huge vault', () => {
		const paths = Array.from({ length: 5000 }, (_, i) => `Dossier ${i % 60}/Sous-dossier ${i % 700}/${i}.md`);
		const lines = folderOverview(paths);
		expect(lines).toHaveLength(21);
		expect(lines.at(-1)).toBe('… et 40 autres dossiers');
	});
});

describe('vault described to the AI', () => {
	const vault = (notes: Array<[path: string, mtime: number, frontmatter?: Record<string, unknown>]>, over: Partial<SecondBrainSettings> = {}) => {
		const files = notes.map(([path, mtime]) => Object.assign(new TFile(), { path, extension: 'md', basename: path.split('/').pop()!.replace(/\.md$/, ''), stat: { mtime, ctime: 0, size: 1 } }));
		const app = {
			vault: { getAllLoadedFiles: () => files, getMarkdownFiles: () => files, getAbstractFileByPath: () => null },
			metadataCache: { getFileCache: (f: TFile) => ({ frontmatter: notes.find(n => n[0] === f.path)?.[2] }) }
		};
		return new VaultContextService(app as never, { ...DEFAULT_SETTINGS, ...over });
	};

	it('names real projects and people, the latest first, and no article', () => {
		const text = vault([
			['4 Ressources/Articles/Comment gérer un projet.md', 9], ['4 Ressources/personnes/Claire.md', 1], ['Divers/Sam.md', 5, { nature: 'personne' }], ['Projects/Site.md', 2]
		]).describeVault();
		expect(text).toContain('- 4 Ressources (2) : Articles (1), personnes (1)');
		expect(text).toContain('Notes de projet, les plus récentes : Site');
		expect(text).toContain('Fiches de personnes, les plus récentes : Sam, Claire');
		expect(text).not.toContain('Comment gérer');
	});

	it('leaves out excluded folders, and says nothing about what it did not find', () => {
		const text = vault([['Journal intime/Secret.md', 1], ['Jardin/Semis.md', 2]], { excludedFolders: 'Journal intime' }).describeVault();
		expect(text).toBe('Dossiers du coffre (nombre de notes) :\n- Jardin (1)');
	});
});
