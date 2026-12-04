import { App, Editor, MarkdownView, Notice, TFile, normalizePath } from 'obsidian';
import type { FormatSpec, OutputSpec } from '../../models/prompt';
import type { ChatMessage } from '../../models/llm';
import { VaultContextService } from '../vaultContextService';
import type SecondBrainPlugin from '../../main';
import {
	ResolvedTarget,
	TextEdit,
	applyTextEdit,
	computeTextEdit,
	formatBlock,
	isTitleField,
	listHeadings,
	parseFieldsText,
	parsePropertyValue,
	sanitizeFileName
} from './promptText';

export interface ApplyContext {
	app: App;
	plugin: SecondBrainPlugin;
	file: TFile | null;
	editor: Editor | null;
	view: MarkdownView | null;
	target: ResolvedTarget;
	promptName: string;
	format?: FormatSpec;
}

export interface ApplyOutcome {
	ok: boolean;
	message: string;
	undo?: () => Promise<void>;
	/** Action secondaire proposée dans la notification (ouvrir la note créée…). */
	extra?: { label: string; run: () => void };
}

const fail = (message: string): ApplyOutcome => ({ ok: false, message });

/** Éditeur encore affiché sur la note source (sinon on passe par le fichier). */
function liveEditor(ctx: ApplyContext): Editor | null {
	if (!ctx.editor) return null;
	if (!ctx.file || !ctx.view) return ctx.editor;
	return ctx.view.file?.path === ctx.file.path ? ctx.editor : null;
}

interface AppliedEdit {
	edit: TextEdit;
	original: string;
}

/**
 * Applique une modification calculée sur le contenu actuel de la note. Dans l'éditeur, elle
 * passe par `replaceRange` : une seule étape d'annulation (Ctrl+Z).
 */
async function editNote(
	ctx: ApplyContext,
	file: TFile | null,
	compute: (content: string, cursor: number) => TextEdit | null
): Promise<AppliedEdit | null> {
	const editor = file && ctx.file && file.path !== ctx.file.path ? null : liveEditor(ctx);
	if (editor) {
		const content = editor.getValue();
		const cursor = editor.posToOffset(editor.getCursor('to'));
		const edit = compute(content, cursor);
		if (!edit) return null;
		const original = content.slice(edit.from, edit.to);
		editor.replaceRange(edit.text, editor.offsetToPos(edit.from), editor.offsetToPos(edit.to));
		return { edit, original };
	}
	const target = file ?? ctx.file;
	if (!target) return null;
	let applied: AppliedEdit | null = null;
	await ctx.app.vault.process(target, content => {
		const edit = compute(content, ctx.target.to);
		if (!edit) return content;
		applied = { edit, original: content.slice(edit.from, edit.to) };
		return applyTextEdit(content, edit);
	});
	return applied;
}

/** Annule une modification si le texte inséré est toujours là. */
function revertEdit(ctx: ApplyContext, file: TFile | null, applied: AppliedEdit): () => Promise<void> {
	return async () => {
		const ok = await editNote(ctx, file, content => {
			const { edit, original } = applied;
			let at = content.slice(edit.from, edit.from + edit.text.length) === edit.text ? edit.from : content.indexOf(edit.text);
			if (at === -1 || (at !== edit.from && content.indexOf(edit.text, at + 1) !== -1)) at = -1;
			return at === -1 ? null : { from: at, to: at + edit.text.length, text: original };
		});
		new Notice(ok ? '↩️ Modification annulée.' : 'Impossible d\'annuler : le texte a été modifié depuis.');
	};
}

async function setProperty(app: App, file: TFile, key: string, value: unknown): Promise<unknown> {
	let previous: unknown;
	await app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
		previous = fm[key] === undefined ? undefined : JSON.parse(JSON.stringify(fm[key]));
		if (value === undefined) delete fm[key];
		else fm[key] = value;
	});
	return previous;
}

async function readProperty(app: App, file: TFile, key: string): Promise<unknown> {
	let value: unknown;
	await app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
		value = fm[key];
	});
	return value;
}

async function renameNote(app: App, file: TFile, rawName: string): Promise<{ ok: true; oldPath: string } | { ok: false; message: string }> {
	const name = sanitizeFileName(rawName);
	if (!name) return { ok: false, message: 'Le résultat ne contient pas de titre utilisable.' };
	const parent = file.parent?.path && file.parent.path !== '/' ? `${file.parent.path}/` : '';
	const newPath = normalizePath(`${parent}${name}.${file.extension}`);
	if (newPath === file.path) return { ok: false, message: 'La note porte déjà ce titre.' };
	if (app.vault.getAbstractFileByPath(newPath)) return { ok: false, message: `Une note « ${name} » existe déjà.` };
	const oldPath = file.path;
	await app.fileManager.renameFile(file, newPath);
	return { ok: true, oldPath };
}

function uniquePath(app: App, folder: string, name: string): string {
	const base = folder ? `${folder}/` : '';
	let path = normalizePath(`${base}${name}.md`);
	for (let i = 2; app.vault.getAbstractFileByPath(path); i++) path = normalizePath(`${base}${name} ${i}.md`);
	return path;
}

/** Applique le résultat à une destination. Les paramètres manquants doivent déjà être complétés. */
export async function applyOutput(ctx: ApplyContext, spec: OutputSpec, result: string): Promise<ApplyOutcome> {
	const { app, file } = ctx;
	// On garde l'indentation de la première ligne (sous-tâches) : seules les lignes vides sont retirées
	const text = result.replace(/^\s*\n/, '').replace(/\s+$/, '');
	if (!text.trim()) return fail('Le résultat est vide.');
	const block = formatBlock(text, ctx.format);

	switch (spec.kind) {
		case 'replace':
		case 'after':
		case 'before':
		case 'cursor':
		case 'note-start':
		case 'note-end':
		case 'under-heading': {
			const applied = await editNote(ctx, null, (content, cursor) =>
				computeTextEdit(content, spec, ctx.target, block, cursor));
			if (!applied) return fail('Le texte d\'origine a changé depuis le lancement : rien n\'a été modifié. Le résultat est copié dans le presse-papier.');
			const messages: Partial<Record<OutputSpec['kind'], string>> = { replace: 'Texte remplacé.', 'under-heading': `Ajouté sous « ${spec.heading} ».` };
			return { ok: true, message: messages[spec.kind] ?? 'Résultat inséré.', undo: revertEdit(ctx, null, applied) };
		}

		case 'daily-note': {
			const daily = await new VaultContextService(app, ctx.plugin.settings).getOrCreateDailyNote(undefined, ctx.plugin.settings.dailyNoteTemplatePath);
			if (!daily.file) return fail('Note du jour introuvable.');
			const dailyFile = daily.file;
			const applied = await editNote({ ...ctx, editor: ctx.file?.path === dailyFile.path ? ctx.editor : null }, dailyFile, (content, cursor) =>
				computeTextEdit(content, spec.heading ? spec : { kind: 'note-end' }, ctx.target, block, cursor));
			if (!applied) return fail('Impossible d\'écrire dans la note du jour.');
			return {
				ok: true,
				message: `Ajouté à la note du jour${spec.heading ? `, sous « ${spec.heading} »` : ''}.`,
				undo: revertEdit({ ...ctx, editor: null }, dailyFile, applied),
				extra: { label: 'Ouvrir', run: () => void app.workspace.getLeaf('tab').openFile(dailyFile) }
			};
		}

		case 'new-note': {
			const firstHeading = /^#\s+(.+)$/m.exec(text)?.[1];
			const name = sanitizeFileName(firstHeading || `${file?.basename ?? 'Note'} – ${ctx.promptName}`) || 'Nouvelle note';
			const folder = normalizePath(spec.folder?.trim() || file?.parent?.path || '').replace(/^\/$/, '');
			if (folder && !app.vault.getAbstractFileByPath(folder)) await app.vault.createFolder(folder);
			const created = await app.vault.create(uniquePath(app, folder, name), `${block}\n`);
			let linkEdit: AppliedEdit | null = null;
			if (spec.link !== false && file) {
				const link = `[[${created.basename}]]`;
				linkEdit = await editNote(ctx, null, content => computeTextEdit(content, { kind: ctx.target.kind === 'none' ? 'cursor' : 'after' }, ctx.target, link, ctx.target.to));
			}
			return {
				ok: true,
				message: `Note créée : ${created.basename}.`,
				undo: async () => {
					if (linkEdit) await revertEdit(ctx, null, linkEdit)();
					await app.fileManager.trashFile(created);
				},
				extra: { label: 'Ouvrir', run: () => void app.workspace.getLeaf('tab').openFile(created) }
			};
		}

		case 'property': {
			if (!file) return fail('Aucune note active.');
			const key = spec.property?.trim();
			if (!key) return fail('Aucune propriété choisie.');
			const current = await readProperty(app, file, key);
			const value = parsePropertyValue(text, key, current, spec.append);
			const previous = await setProperty(app, file, key, value);
			return {
				ok: true,
				message: `Propriété « ${key} » mise à jour.`,
				undo: async () => {
					await setProperty(app, file, key, previous);
					new Notice('↩️ Propriété restaurée.');
				}
			};
		}

		case 'rename': {
			if (!file) return fail('Aucune note active.');
			const r = await renameNote(app, file, text);
			if (!r.ok) return fail(r.message);
			return {
				ok: true,
				message: `Note renommée en « ${file.basename} ».`,
				undo: async () => {
					await app.fileManager.renameFile(file, r.oldPath);
					new Notice('↩️ Titre restauré.');
				}
			};
		}

		case 'fields': {
			if (!file) return fail('Aucune note active.');
			const entries = parseFieldsText(text);
			if (entries.length === 0) return fail('Aucun champ reconnu dans le résultat (format attendu : « clé: valeur »).');
			const undos: Array<() => Promise<void>> = [];
			const done: string[] = [];
			for (const { key, value } of entries.filter(e => !isTitleField(e.key))) {
				const current = await readProperty(app, file, key);
				const previous = await setProperty(app, file, key, parsePropertyValue(value, key, current));
				undos.push(async () => { await setProperty(app, file, key, previous); });
				done.push(key);
			}
			const title = entries.find(e => isTitleField(e.key));
			if (title) {
				const r = await renameNote(app, file, title.value);
				if (r.ok) {
					undos.push(async () => { await app.fileManager.renameFile(file, r.oldPath); });
					done.push('titre');
				} else if (r.message !== 'La note porte déjà ce titre.') {
					new Notice(r.message);
				}
			}
			if (done.length === 0) return fail('Aucune propriété modifiée.');
			return {
				ok: true,
				message: `Mis à jour : ${done.join(', ')}.`,
				undo: async () => {
					for (const u of undos.reverse()) await u();
					new Notice('↩️ Propriétés restaurées.');
				}
			};
		}

		case 'clipboard':
			try {
				await navigator.clipboard.writeText(text);
				return { ok: true, message: 'Copié dans le presse-papier.' };
			} catch {
				return fail('Impossible d\'écrire dans le presse-papier.');
			}

		case 'chat': {
			const messages: ChatMessage[] = [
				{ role: 'user', content: ctx.target.text ? `${ctx.promptName}\n\n${ctx.target.text}` : ctx.promptName },
				{ role: 'assistant', content: text }
			];
			await ctx.plugin.openChatWithConversation(messages);
			return { ok: true, message: 'Conversation ouverte dans le chat.' };
		}
	}
	return fail('Destination inconnue.');
}

/** Titres de la note (pour choisir où insérer). */
export function headingsOf(content: string): string[] {
	return Array.from(new Set(listHeadings(content).map(h => h.text)));
}

/** Propriétés connues : celles de la note puis celles du coffre. */
export function propertyKeys(app: App, file: TFile | null): string[] {
	const keys = new Set<string>();
	const fm = file ? app.metadataCache.getFileCache(file)?.frontmatter : undefined;
	Object.keys(fm ?? {}).filter(k => k !== 'position').forEach(k => keys.add(k));
	type Infos = Record<string, { name?: string }>;
	const typeManager = (app as unknown as { metadataTypeManager?: { getAllProperties?: () => Infos } }).metadataTypeManager;
	const infos = typeManager?.getAllProperties
		? typeManager.getAllProperties()
		: (app.metadataCache as unknown as { getAllPropertyInfos?: () => Infos }).getAllPropertyInfos?.();
	Object.values(infos ?? {}).forEach(i => i.name && keys.add(i.name));
	return Array.from(keys);
}

/** Notification de résultat, avec « Annuler » et une éventuelle action secondaire. */
export function showOutcome(outcome: ApplyOutcome, fallbackText?: string): void {
	if (!outcome.ok) {
		// Le texte n'est pas perdu : il part dans le presse-papier, quand il y en a un
		const clipboard = (globalThis as { navigator?: Navigator }).navigator?.clipboard;
		if (fallbackText && clipboard) void clipboard.writeText(fallbackText).catch(() => undefined);
		new Notice(`⚠️ ${outcome.message}`, 7000);
		return;
	}
	const actions = [
		...(outcome.undo ? [{ label: 'Annuler', run: () => void outcome.undo!() }] : []),
		...(outcome.extra ? [outcome.extra] : [])
	];
	if (actions.length === 0 || typeof document === 'undefined') {
		new Notice(`✅ ${outcome.message}`);
		return;
	}
	const frag = document.createDocumentFragment();
	const wrap = frag.appendChild(document.createElement('div'));
	wrap.className = 'sbm-outcome-notice';
	wrap.appendChild(document.createElement('span')).textContent = `✅ ${outcome.message}`;
	const notice = new Notice(frag, 8000);
	for (const action of actions) {
		const btn = wrap.appendChild(document.createElement('button'));
		btn.className = 'sbm-outcome-notice-btn';
		btn.textContent = action.label;
		btn.addEventListener('click', (e) => {
			e.stopPropagation();
			notice.hide();
			action.run();
		});
	}
}
