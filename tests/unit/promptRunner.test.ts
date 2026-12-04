import { describe, it, expect, vi, beforeEach } from 'vitest';
import { LLMService } from '../../src/services/llmService';
import { PromptSession, availableDestinations, defaultDestinationLabel, promptBlocker, runPrompt } from '../../src/services/prompts/promptRunner';
import { ConfiguredPrompt, DEFAULT_CONFIGURED_PROMPTS, createCustomPrompt, normalizePrompt } from '../../src/models/prompt';
import { fakeEditor, fakeEnvironment } from '../helpers/promptFakes';

const builtin = (id: string) => JSON.parse(JSON.stringify(DEFAULT_CONFIGURED_PROMPTS.find(p => p.id === id))) as ConfiguredPrompt;

function mockLLM(content: string) {
	return vi.spyOn(LLMService, 'generateResponse').mockResolvedValue({ content } as never);
}

function custom(patch: Partial<ConfiguredPrompt>): ConfiguredPrompt {
	return { ...createCustomPrompt('Test'), systemInstruction: 'Fais quelque chose.', ...patch };
}

async function session(prompt: ConfiguredPrompt, editor: ReturnType<typeof fakeEditor>, env = fakeEnvironment(editor)) {
	const s = await PromptSession.create(env.plugin as never, prompt, editor as never, env.view as never);
	return { s: s!, env };
}

const NOTE = '# Réunion\n\nOn va essayer de faire ça.\n\nAutre paragraphe.\n';

describe('PromptSession', () => {
	beforeEach(() => {
		vi.restoreAllMocks();
	});

	it('remplace la sélection capturée au lancement, même si l\'utilisateur a cliqué ailleurs', async () => {
		mockLLM('Nous finaliserons cela.');
		const start = NOTE.indexOf('On va');
		const editor = fakeEditor(NOTE, start, start + 'On va essayer de faire ça.'.length);
		const { s } = await session(builtin('rephrase'), editor);

		const result = await s.generate();
		editor.select(NOTE.indexOf('Autre'), NOTE.indexOf('Autre') + 5); // l'utilisateur sélectionne autre chose
		editor.setValue(`Ajout en tête.\n${editor.getValue()}`); // et modifie la note au-dessus
		expect(await s.apply(s.primary().spec, result)).toBe(true);

		expect(editor.getValue()).toBe('Ajout en tête.\n# Réunion\n\nNous finaliserons cela.\n\nAutre paragraphe.\n');
	});

	it('ne touche à rien si le texte d\'origine a été modifié entre-temps', async () => {
		mockLLM('X');
		const start = NOTE.indexOf('Autre');
		const editor = fakeEditor(NOTE, start, start + 'Autre paragraphe.'.length);
		const { s } = await session(builtin('rephrase'), editor);
		const result = await s.generate();
		editor.setValue(NOTE.replace('Autre paragraphe.', 'Texte réécrit.'));
		expect(await s.apply({ kind: 'replace' }, result)).toBe(false);
		expect(editor.getValue()).toBe(NOTE.replace('Autre paragraphe.', 'Texte réécrit.'));
	});

	it('correction sans sélection : traite le corps et préserve les propriétés', async () => {
		const spy = mockLLM('Texte corrigé.');
		const editor = fakeEditor('---\ntags: [a]\n---\nTexte a corigé.\n', 0);
		const { s } = await session(builtin('correct'), editor);
		expect(s.targetInfo().label).toBe('Note (sans propriétés)');
		await s.apply(s.primary().spec, await s.generate());
		expect(editor.getValue()).toBe('---\ntags: [a]\n---\nTexte corrigé.\n');
		expect(spy.mock.calls[0][0][1].content).toBe('Texte a corigé.\n');
		expect(spy.mock.calls[0][0][0].content).toContain('NE REFORMULE PAS');
	});

	it('extraction de tâches : consignes de syntaxe envoyées, résultat sous « Actions extraites »', async () => {
		const spy = mockLLM('- [ ] Envoyer le devis à Marc\n- [ ] Préparer le pitch');
		const editor = fakeEditor('Compte-rendu de la réunion.\n', 0);
		const { s } = await session(builtin('extract_tasks'), editor);
		const result = await s.generate();
		expect(spy.mock.calls[0][0][0].content).toContain('CONSIGNES DE FORMAT DES TÂCHES');
		expect(result).toContain('Envoyer le devis à Marc');
		expect(result).toContain('[[Réunion]]');
		await s.apply(s.primary().spec, result);
		expect(editor.getValue()).toMatch(/Compte-rendu de la réunion\.\n\n## 📋 Actions extraites\n- \[ \] Envoyer le devis/);
	});

	it('décomposition : sous-tâches indentées juste sous la tâche', async () => {
		mockLLM('1. Rédiger le plan\n2. - [ ] - [ ] Collecter les données');
		const text = '- [ ] Écrire le rapport\n- [ ] Autre\n';
		const editor = fakeEditor(text, 5);
		const { s } = await session(builtin('breakdown_task'), editor);
		const result = await s.generate();
		expect(result).toBe('\t- [ ] Rédiger le plan\n\t- [ ] Collecter les données');
		await s.apply(s.primary().spec, result);
		expect(editor.getValue()).toBe('- [ ] Écrire le rapport\n\t- [ ] Rédiger le plan\n\t- [ ] Collecter les données\n- [ ] Autre\n');
	});

	it('contexte en plus : envoyé dans <contexte>, le texte dans <texte>', async () => {
		const spy = mockLLM('ok');
		const editor = fakeEditor('---\nclient: Acme\n---\nTexte.\n', 0);
		const env = fakeEnvironment(editor);
		env.addNote('Glossaire.md', 'SLA : niveau de service');
		const prompt = custom({ references: [{ kind: 'title' }, { kind: 'properties' }, { kind: 'file', value: 'Glossaire' }] });
		const { s } = await session(prompt, editor, env);
		await s.generate();
		const [system, user] = spy.mock.calls[0][0];
		expect(system.content).toContain('<texte>');
		expect(user.content).toContain('### Titre de la note\nRéunion');
		expect(user.content).toContain('client: Acme');
		expect(user.content).toContain('SLA : niveau de service');
		expect(user.content).toContain('<texte>\nTexte.\n\n</texte>');
	});

	it('variables : {{texte}} place le texte dans la consigne', async () => {
		const spy = mockLLM('ok');
		const editor = fakeEditor('Bonjour', 0, 7);
		const prompt = custom({ systemInstruction: 'Traduis « {{texte}} » pour la note {{titre}}.' });
		const { s } = await session(prompt, editor);
		await s.generate();
		expect(spy.mock.calls[0][0][1].content).toBe('Traduis « Bonjour » pour la note Réunion.');
	});

	it('changer de cible dans la fenêtre : la suivante génération utilise le paragraphe', async () => {
		const spy = mockLLM('ok');
		const editor = fakeEditor(NOTE, NOTE.indexOf('essayer'));
		const { s } = await session(builtin('correct'), editor);
		expect(s.targetOptions().map(o => o.kind)).toEqual(['line', 'paragraph', 'section', 'body', 'note', 'none']);
		expect(s.setTarget('paragraph')).toBe(true);
		await s.generate();
		expect(spy.mock.calls[0][0][1].content).toBe('On va essayer de faire ça.');
		expect(s.primary().label).toBe('Remplacer le paragraphe');
	});

	it('propriété : écrit la valeur et « Annuler » restaure l\'ancienne', async () => {
		mockLLM('Point sur le budget');
		const editor = fakeEditor(NOTE, 0);
		const env = fakeEnvironment(editor);
		env.frontmatter.resume = 'ancien';
		const { s } = await session(custom({ output: { kind: 'property', property: 'resume' } }), editor, env);
		expect(await s.apply(s.primary().spec, await s.generate())).toBe(true);
		expect(env.frontmatter.resume).toBe('Point sur le budget');
	});

	it('champs multiples : propriétés et titre en un seul appel', async () => {
		const spy = mockLLM('{"titre": "Budget 2027", "tags": ["finance", "#réunion"]}');
		const editor = fakeEditor(NOTE, 0);
		const env = fakeEnvironment(editor);
		const { s } = await session(custom({ output: { kind: 'fields', fields: ['titre', 'tags'] } }), editor, env);
		const result = await s.generate();
		expect(spy.mock.calls[0][0][0].content).toContain('objet JSON');
		expect(result).toBe('titre: Budget 2027\ntags: finance, #réunion');
		await s.apply(s.primary().spec, result);
		expect(env.frontmatter.tags).toEqual(['finance', 'réunion']);
		expect(env.app.fileManager.renameFile).toHaveBeenCalledWith(env.file, 'Budget 2027.md');
	});

	it('ajustement : la consigne d\'origine est rappelée au modèle', async () => {
		const spy = mockLLM('Plus court.');
		const editor = fakeEditor('Texte', 0, 5);
		const { s } = await session(custom({ systemInstruction: 'Traduis en espagnol.' }), editor);
		await s.refine('Texto largo', 'Plus court', 'gemini-1.5-flash');
		const [system, user] = spy.mock.calls[0][0];
		expect(system.content).toContain('Traduis en espagnol.');
		expect(system.content).toContain('Texto largo');
		expect(user.content).toBe('Plus court');
		expect(spy.mock.calls[0][1].model).toBe('gemini-1.5-flash');
	});

	it('modèle propre au prompt, sinon celui du coffre', async () => {
		const spy = mockLLM('ok');
		const editor = fakeEditor('Texte', 0, 5);
		await (await session(custom({ model: 'gpt-4o-mini' }), editor)).s.generate();
		await (await session(custom({ model: '' }), editor)).s.generate();
		expect(spy.mock.calls[0][1].model).toBe('gpt-4o-mini');
		expect(spy.mock.calls[1][1].model).toBe('gemini-2.5-pro');
	});

	it('mode direct : appliqué sans fenêtre', async () => {
		mockLLM('Bonjour !');
		const editor = fakeEditor('Salut', 0, 5);
		const env = fakeEnvironment(editor);
		const modal = await runPrompt(env.plugin as never, custom({ applyMode: 'direct' }), editor as never, env.view as never);
		expect(modal).toBeUndefined();
		expect(editor.getValue()).toBe('Bonjour !');
	});

	it('aperçu : la fenêtre applique la destination par défaut', async () => {
		mockLLM('Bonjour !');
		const editor = fakeEditor('Salut', 0, 5);
		const env = fakeEnvironment(editor);
		const modal = await runPrompt(env.plugin as never, custom({}), editor as never, env.view as never);
		expect(modal).toBeDefined();
		await modal!.readyPromise;
		expect(await modal!.applyPrimary()).toBe(true);
		expect(editor.getValue()).toBe('Bonjour !');
	});

	it('refuse de lancer un prompt sans consigne ou sans texte à traiter', async () => {
		const spy = mockLLM('ok');
		const editor = fakeEditor('', 0);
		const env = fakeEnvironment(editor);
		expect(await PromptSession.create(env.plugin as never, custom({ systemInstruction: '' }), editor as never, env.view as never)).toBeNull();
		expect(await PromptSession.create(env.plugin as never, builtin('summarize'), editor as never, env.view as never)).toBeNull();
		expect(spy).not.toHaveBeenCalled();
	});
});

describe('Conditions et destinations', () => {
	const ctx = (over: Partial<{ hasSelection: boolean; line: string; path: string }> = {}) => {
		const editor = fakeEditor('');
		const env = fakeEnvironment(editor, over.path ?? 'Notes/A.md');
		return { app: env.app as never, file: env.file, hasSelection: over.hasSelection ?? false, line: over.line ?? 'texte' };
	};

	it('sélection, ligne de tâche, dossier', () => {
		expect(promptBlocker(builtin('rephrase'), ctx())).toMatch(/Sélectionnez/);
		expect(promptBlocker(builtin('rephrase'), ctx({ hasSelection: true }))).toBeNull();
		expect(promptBlocker(builtin('breakdown_task'), ctx())).toMatch(/tâche/);
		expect(promptBlocker(builtin('breakdown_task'), ctx({ line: '  - [ ] Faire' }))).toBeNull();
		const scoped = custom({ when: { folder: 'Clients' } });
		expect(promptBlocker(scoped, ctx({ path: 'Notes/A.md' }))).toMatch(/Clients/);
		expect(promptBlocker(scoped, ctx({ path: 'Clients/Acme.md' }))).toBeNull();
	});

	it('la destination par défaut vient en premier, sans doublon', () => {
		const list = availableDestinations({ kind: 'under-heading', heading: 'Idées' }, 'selection');
		expect(list[0]).toEqual({ kind: 'under-heading', heading: 'Idées' });
		expect(list.filter(s => s.kind === 'under-heading')).toHaveLength(2);
		expect(availableDestinations({ kind: 'replace' }, 'body').map(s => s.kind)).not.toContain('after');
		expect(availableDestinations({ kind: 'fields', fields: ['titre'] }, 'body').map(s => s.kind)).toEqual(['fields', 'clipboard', 'chat']);
	});
});

describe('Texte tapé dans le chat (/action texte)', () => {
	beforeEach(() => {
		vi.restoreAllMocks();
	});

	it('traite le texte du chat, avec la note active comme contexte', async () => {
		const spy = mockLLM('Bonjour à tous.');
		const editor = fakeEditor('');
		const env = fakeEnvironment(editor);
		env.addNote(env.file.path, `---
client: Acme
---
Corps de la note.
`);
		const prompt = custom({ references: [{ kind: 'title' }, { kind: 'properties' }] });
		const s = await PromptSession.createDetached(env.plugin as never, prompt, 'bonjour a tous', env.files.get(env.file.path)!.file);
		expect(s).not.toBeNull();
		expect(s!.targetInfo().label).toBe('Texte du chat');
		expect(s!.targetOptions()).toEqual([]);
		await s!.generate();
		const user = spy.mock.calls[0][0][1].content as string;
		expect(user).toContain(`<texte>
bonjour a tous
</texte>`);
		expect(user).toContain('Réunion');
		expect(user).toContain('Acme');
	});

	it('pas de destination « à la place du texte » ; dans le chat, pas de « Continuer dans le chat »', async () => {
		const env = fakeEnvironment(fakeEditor(''));
		env.addNote(env.file.path, `Note.
`);
		const s = (await PromptSession.createDetached(env.plugin as never, custom({ output: { kind: 'replace' } }), 'texte', env.files.get(env.file.path)!.file))!;
		s.destinationOptions = { inChat: true };
		const kinds = s.destinations().map(d => d.spec.kind);
		expect(s.primary().spec.kind).toBe('clipboard');
		for (const k of ['replace', 'after', 'before', 'cursor', 'chat']) expect(kinds).not.toContain(k);
		expect(kinds).toContain('note-end');

		await s.apply({ kind: 'note-end' }, 'Résultat.');
		expect(env.files.get(env.file.path)!.content).toBe(`Note.

Résultat.
`);
	});

	it('sans note ouverte : seules les destinations hors note restent', async () => {
		const env = fakeEnvironment(fakeEditor(''));
		const s = (await PromptSession.createDetached(env.plugin as never, custom({ output: { kind: 'note-end' } }), 'texte', null))!;
		const kinds = s.destinations().map(d => d.spec.kind);
		expect(kinds).toEqual(expect.arrayContaining(['clipboard', 'new-note', 'daily-note', 'chat']));
		expect(kinds).not.toContain('note-end');
		expect(kinds).not.toContain('property');
	});
});

describe('Destination prévue', () => {
	it('« Résumer » sans sélection garde sa destination (avant la note), dans la fenêtre comme dans le chat', async () => {
		const editor = fakeEditor('Texte de la note.\n', 0);
		const { s } = await session(builtin('summarize'), editor);
		expect(s.primary().spec.kind).toBe('before');
		s.destinationOptions = { inChat: true };
		expect(s.primary().spec.kind).toBe('before');
		expect(s.destinations().map(d => d.spec.kind)).not.toContain('chat');
	});
});

describe('Libellé du lanceur', () => {
	it('suit la cible réellement résolue', () => {
		const correct = builtin('correct');
		expect(defaultDestinationLabel(correct, fakeEditor(NOTE, 0) as never)).toBe('Remplacer la note');
		const start = NOTE.indexOf('On va');
		expect(defaultDestinationLabel(correct, fakeEditor(NOTE, start, start + 5) as never)).toBe('Remplacer la sélection');
		expect(defaultDestinationLabel(builtin('breakdown_task'), fakeEditor(`- [ ] Tâche
`, 2) as never)).toBe('Insérer sous la ligne');
	});
});

describe('Conversion des anciens réglages', () => {
	it('un prompt personnalisé « sélection requise » garde son comportement', () => {
		const legacy = normalizePrompt({
			id: 'custom-1', name: 'Points clés', description: '', systemInstruction: 'Liste', icon: 'list',
			showInContextMenu: true, showInCommandPalette: true, requiresSelection: true, actionType: 'custom', enabled: true
		});
		expect(legacy.target).toEqual(['selection']);
		expect(legacy.when).toEqual({ selection: true });
		expect(legacy.output).toEqual({ kind: 'replace' });
	});

	it('une action intégrée enregistrée avant reçoit son pipeline', () => {
		const old = { ...builtin('summarize') } as ConfiguredPrompt;
		delete old.target; delete old.output; delete old.format;
		normalizePrompt(old);
		expect(old.output).toEqual({ kind: 'before' });
		expect(old.format).toEqual({ kind: 'callout', callout: 'summary', title: 'Résumé' });
	});
});
