import { describe, it, expect } from 'vitest';
import { DEFAULT_CONFIGURED_PROMPTS, createCustomPrompt, describeOutput, resetBuiltinPipeline } from '../../src/models/prompt';

describe('Configuration des actions IA', () => {
	it('contient les 5 actions intégrées, avec leur pipeline', () => {
		expect(DEFAULT_CONFIGURED_PROMPTS.map(p => p.id)).toEqual(['correct', 'summarize', 'rephrase', 'extract_tasks', 'breakdown_task']);
		const byId = Object.fromEntries(DEFAULT_CONFIGURED_PROMPTS.map(p => [p.id, p]));
		expect(byId.correct.systemInstruction).toContain('NE REFORMULE PAS');
		expect(byId.correct.target).toEqual(['selection', 'body']);
		expect(byId.correct.output).toEqual({ kind: 'replace' });
		expect(byId.rephrase.target).toEqual(['selection']);
		expect(byId.summarize.output).toEqual({ kind: 'before' });
		expect(byId.summarize.format?.kind).toBe('callout');
		expect(byId.extract_tasks.output).toEqual({ kind: 'under-heading', heading: '📋 Actions extraites' });
		expect(byId.extract_tasks.postProcess).toBe('tasks');
		expect(byId.breakdown_task.when).toEqual({ taskLine: true });
		expect(byId.breakdown_task.postProcess).toBe('subtasks');
	});

	it('un nouveau prompt a des réglages par défaut utilisables', () => {
		const p = createCustomPrompt('Traduire');
		expect(p.actionType).toBe('custom');
		expect(p.target).toEqual(['selection', 'body']);
		expect(p.output).toEqual({ kind: 'replace' });
		expect(p.applyMode).toBe('preview');
		expect(p.references).toEqual([]);
	});

	it('la réinitialisation remet le pipeline d\'origine', () => {
		const p = JSON.parse(JSON.stringify(DEFAULT_CONFIGURED_PROMPTS[3]));
		p.output = { kind: 'clipboard' };
		p.references = [{ kind: 'title' }];
		resetBuiltinPipeline(p);
		expect(p.output).toEqual({ kind: 'under-heading', heading: '📋 Actions extraites' });
		expect(p.references).toEqual([]);
	});

	it('décrit les destinations avec leur paramètre', () => {
		expect(describeOutput({ kind: 'under-heading', heading: 'Idées' })).toBe('Sous « Idées »');
		expect(describeOutput({ kind: 'property', property: 'tags', append: true })).toBe('Ajouter à « tags »');
		expect(describeOutput({ kind: 'property' })).toBe('Dans une propriété…');
	});
});
