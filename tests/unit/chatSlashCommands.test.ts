import { describe, it, expect } from 'vitest';
import { matchSlashCommand, slashSuggestions, SlashItem } from '../../src/views/chatSlashCommands';
import { ConfiguredPrompt, createCustomPrompt } from '../../src/models/prompt';

const prompt = (name: string): ConfiguredPrompt => ({ ...createCustomPrompt(name), systemInstruction: 'x' });
const prompts = [prompt('Résumer'), prompt('Résumer en anglais'), prompt('Corriger')];
const items: SlashItem[] = [...prompts.map(p => ({ name: p.name, icon: 'x', detail: '', prompt: p })), { name: 'inclure', icon: 'x', detail: 'Dossier exclu' }];

describe('Commandes « / » du chat', () => {
	it('reconnaît le nom le plus long, sans tenir compte des accents ni de la casse', () => {
		expect(matchSlashCommand('/resumer en ANGLAIS Bonjour', prompts)).toEqual({ prompt: prompts[1], rest: 'Bonjour' });
		expect(matchSlashCommand('/Résumer', prompts)).toEqual({ prompt: prompts[0], rest: '' });
		expect(matchSlashCommand('/Résumer\nligne 1\nligne 2', prompts)?.rest).toBe('ligne 1\nligne 2');
	});

	it('ignore les noms incomplets et le texte ordinaire', () => {
		expect(matchSlashCommand('/Résumerx', prompts)).toBeNull();
		expect(matchSlashCommand('Résumer ça', prompts)).toBeNull();
		expect(matchSlashCommand('/inconnu', prompts)).toBeNull();
	});

	it('filtre la liste pendant la frappe et la ferme une fois la commande choisie', () => {
		expect(slashSuggestions('/', items)?.map(i => i.name)).toEqual(['Résumer', 'Résumer en anglais', 'Corriger', 'inclure']);
		expect(slashSuggestions('/res', items)?.map(i => i.name)).toEqual(['Résumer', 'Résumer en anglais']);
		expect(slashSuggestions('/exclu', items)?.map(i => i.name)).toEqual(['inclure']);
		expect(slashSuggestions('/Corriger ', items)).toBeNull();
		expect(slashSuggestions('bonjour /', items)).toBeNull();
		expect(slashSuggestions('/zzz', items)).toBeNull();
	});
});
