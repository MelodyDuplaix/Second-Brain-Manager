import { App, Editor, MarkdownView, Notice, TFile } from 'obsidian';
import {
	ConfiguredPrompt,
	OUTPUT_ICONS,
	OutputKind,
	OutputSpec,
	REFERENCE_ICONS,
	ReferenceKind,
	ReferenceSource,
	TARGET_ICONS,
	TARGET_LABELS,
	TargetKind,
	describeOutput,
	normalizePrompt
} from '../../models/prompt';
import type { LLMProvider } from '../../models/llm';
import { NO_TASK_FOUND, NoteActionsService } from '../noteActionsService';
import { VaultFilterService } from '../vaultFilterService';
import { NoteActionModal } from '../../modals/noteActionModal';
import { askText, pickOrCreate } from '../../modals/promptPickers';
import { ContextPickerModal } from '../../modals/contextPickerModal';
import type SecondBrainPlugin from '../../main';
import {
	EditorSnapshot,
	ResolvedTarget,
	childIndent,
	fieldsToText,
	isTaskLine,
	isTextOutput,
	lineBounds,
	resolveTarget,
	resolveTargetKind
} from './promptText';
import {
	DEFAULT_INPUT_QUESTION,
	PromptEnvironment,
	buildMessages,
	gatherReferences,
	inputQuestions,
	referenceLabel,
	usesClipboard,
	variableValue
} from './promptContext';
import { applyOutput, headingsOf, propertyKeys, showOutcome } from './promptApply';

export interface DestinationChoice {
	spec: OutputSpec;
	label: string;
	icon: string;
}

/** Ce que la fenêtre de résultat sait faire d'une exécution de prompt. */
export interface PromptSessionUI {
	readonly title: string;
	readonly icon: string;
	readonly model?: string;
	targetInfo(): { label: string; icon: string; detail: string };
	targetOptions(): Array<{ kind: TargetKind; label: string; icon: string; active: boolean }>;
	setTarget(kind: TargetKind): boolean;
	referenceChips(): Array<{ label: string; icon: string }>;
	removeReference(index: number): void;
	addReference(kind: ReferenceKind | 'pick'): Promise<boolean>;
	generate(model?: string, provider?: LLMProvider): Promise<string>;
	refine(current: string, followUp: string, model?: string, provider?: LLMProvider): Promise<string>;
	primary(): DestinationChoice;
	destinations(): DestinationChoice[];
	apply(spec: OutputSpec, result: string): Promise<boolean>;
}

/** Contexte d'éditeur utilisé pour décider si un prompt est proposé. */
export interface PromptContextInfo {
	app: App;
	file: TFile | null;
	hasSelection: boolean;
	line: string;
}

function fileTags(app: App, file: TFile): string[] {
	const cache = app.metadataCache.getFileCache(file);
	const inline = (cache?.tags ?? []).map(t => t.tag);
	const fm = cache?.frontmatter?.tags as unknown;
	const fmTags = Array.isArray(fm) ? fm.map(String) : (typeof fm === 'string' ? fm.split(/[,\s]+/) : []);
	return [...inline, ...fmTags].map(t => t.replace(/^#/, '').toLowerCase()).filter(Boolean);
}

/** Raison pour laquelle le prompt ne s'applique pas ici, ou `null` s'il s'applique. */
export function promptBlocker(prompt: ConfiguredPrompt, ctx: PromptContextInfo): string | null {
	const when = prompt.when ?? {};
	const target = prompt.target ?? [];
	const selectionOnly = target.length > 0 && target.every(t => t === 'selection');
	if ((when.selection || selectionOnly) && !ctx.hasSelection) return `Sélectionnez du texte pour lancer « ${prompt.name} ».`;
	if (when.taskLine && !isTaskLine(ctx.line)) return `Placez le curseur sur une tâche (- [ ]) pour lancer « ${prompt.name} ».`;
	if (when.folder?.trim()) {
		const folder = when.folder.trim().replace(/\/+$/, '');
		if (!ctx.file || !(ctx.file.path === folder || ctx.file.path.startsWith(`${folder}/`))) return `« ${prompt.name} » n'est proposé que dans le dossier ${folder}.`;
	}
	if (when.tag?.trim()) {
		const tag = when.tag.trim().replace(/^#/, '').toLowerCase();
		if (!ctx.file || !fileTags(ctx.app, ctx.file).some(t => t === tag || t.startsWith(`${tag}/`))) return `« ${prompt.name} » n'est proposé que dans les notes #${tag}.`;
	}
	return null;
}

/** Contexte d'éditeur courant pour `promptBlocker`. */
export function editorContextInfo(app: App, editor: Editor, file: TFile | null): PromptContextInfo {
	return {
		app,
		file,
		hasSelection: Boolean(editor.getSelection().trim()),
		line: editor.getLine(editor.getCursor().line)
	};
}

const ALL_DESTINATIONS: OutputKind[] = ['replace', 'after', 'before', 'cursor', 'note-start', 'note-end', 'under-heading', 'property', 'rename', 'new-note', 'daily-note', 'clipboard', 'chat'];

const TARGET_REPLACE_LABEL: Record<TargetKind, string> = {
	selection: 'Remplacer la sélection',
	line: 'Remplacer la ligne',
	paragraph: 'Remplacer le paragraphe',
	section: 'Remplacer la section',
	body: 'Remplacer la note',
	note: 'Remplacer la note',
	none: 'Remplacer'
};

/** Libellé d'une destination, adapté à la cible (« Remplacer la sélection »). */
export function destinationLabel(spec: OutputSpec, target: TargetKind): string {
	if (spec.kind === 'replace') return TARGET_REPLACE_LABEL[target];
	if (spec.kind === 'after' && target === 'line') return 'Insérer sous la ligne';
	return describeOutput(spec);
}

function sameSpec(a: OutputSpec, b: OutputSpec): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

/** Destinations qui écrivent à l'endroit du texte traité (impossibles s'il vient du chat). */
const IN_PLACE: OutputKind[] = ['replace', 'after', 'before', 'cursor'];

export interface DestinationOptions {
	/** Le texte traité ne vient pas d'une note (tapé dans le chat). */
	detached?: boolean;
	/** Le résultat est déjà dans la conversation : « Continuer dans le chat » est inutile. */
	inChat?: boolean;
	/** Aucune note de référence : seules les destinations hors note restent. */
	noFile?: boolean;
}

const NOTE_DESTINATIONS: OutputKind[] = ['replace', 'after', 'before', 'cursor', 'note-start', 'note-end', 'under-heading', 'property', 'rename', 'fields'];

/** La destination est-elle possible d'où l'action est lancée (texte du chat, sans note…) ? */
export function destinationAllowed(kind: OutputKind, opts: DestinationOptions = {}): boolean {
	if (opts.detached && IN_PLACE.includes(kind)) return false;
	if (opts.noFile && NOTE_DESTINATIONS.includes(kind)) return false;
	if (opts.inChat && kind === 'chat') return false;
	return true;
}

/** Destinations du menu qui ont un sens pour la cible (« avant la note » = « en haut »). */
function usefulForTarget(kind: OutputKind, target: TargetKind): boolean {
	if (target === 'none' && (kind === 'replace' || kind === 'after' || kind === 'before')) return false;
	if ((target === 'body' || target === 'note') && (kind === 'after' || kind === 'before')) return false;
	return true;
}

/** Destinations possibles pour une cible et une destination par défaut. */
export function availableDestinations(primary: OutputSpec, target: TargetKind, opts: DestinationOptions = {}): OutputSpec[] {
	if (primary.kind === 'fields') {
		const options: OutputSpec[] = [primary, { kind: 'clipboard' }, { kind: 'chat' }];
		return options.filter(s => destinationAllowed(s.kind, opts));
	}
	const generic = ALL_DESTINATIONS.filter(k => destinationAllowed(k, opts) && usefulForTarget(k, target)).map(kind => ({ kind } as OutputSpec));
	const head = destinationAllowed(primary.kind, opts) ? [primary] : [];
	return [...head, ...generic.filter(s => !sameSpec(s, primary))];
}

/** Une exécution de prompt : cible et contexte capturés au lancement. */
export class PromptSession implements PromptSessionUI {
	readonly title: string;
	readonly icon: string;
	readonly model?: string;
	private references: ReferenceSource[];

	/** Options d'affichage des destinations (fixées par l'appelant, ex. le chat). */
	destinationOptions: DestinationOptions = {};

	private constructor(
		private plugin: SecondBrainPlugin,
		private prompt: ConfiguredPrompt,
		private editor: Editor | null,
		private view: MarkdownView | null,
		private file: TFile | null,
		private env: PromptEnvironment,
		private target: ResolvedTarget,
		/** Texte venu du chat plutôt que de la note. */
		readonly detached = false
	) {
		this.title = prompt.name;
		this.icon = prompt.icon || 'sparkles';
		this.model = prompt.model?.trim() || undefined;
		this.references = [...(prompt.references ?? [])];
	}

	private get app(): App {
		return this.plugin.app;
	}

	/** Prépare une exécution ; `null` (avec une notification) si elle ne peut pas avoir lieu. */
	static async create(plugin: SecondBrainPlugin, rawPrompt: ConfiguredPrompt, editor?: Editor, view?: MarkdownView): Promise<PromptSession | null> {
		const app = plugin.app;
		const prompt = normalizePrompt(JSON.parse(JSON.stringify(rawPrompt)) as ConfiguredPrompt);
		const targetView = view ?? app.workspace.getActiveViewOfType(MarkdownView);
		const targetEditor = editor ?? targetView?.editor;
		const file = targetView?.file ?? null;
		if (!targetEditor) {
			new Notice('Ouvrez une note Markdown pour lancer une action IA.');
			return null;
		}
		if (!PromptSession.checkPrompt(plugin, prompt, file)) return null;

		const blocker = promptBlocker(prompt, editorContextInfo(app, targetEditor, file));
		if (blocker) {
			new Notice(blocker);
			return null;
		}

		const snapshot: EditorSnapshot = {
			content: targetEditor.getValue(),
			selectionFrom: targetEditor.posToOffset(targetEditor.getCursor('from')),
			selectionTo: targetEditor.posToOffset(targetEditor.getCursor('to')),
			cursor: targetEditor.posToOffset(targetEditor.getCursor('head'))
		};
		const target = resolveTarget(snapshot, prompt.target ?? ['selection', 'body']);
		if (!target) {
			const chain = (prompt.target ?? []).map(t => TARGET_LABELS[t].toLowerCase()).join(', sinon ');
			new Notice(`Rien à traiter pour « ${prompt.name} » (${chain}).`);
			return null;
		}

		const env: PromptEnvironment = { app, settings: plugin.settings, file, snapshot, inputs: new Map() };
		if (!await PromptSession.collectInputs(plugin, prompt, env)) return null;
		return new PromptSession(plugin, prompt, targetEditor, targetView ?? null, file, env, target);
	}

	/**
	 * Prépare une exécution sur un texte qui ne vient pas d'une note (tapé dans le chat).
	 * `file` sert de note de contexte (titre, propriétés, destinations dans la note).
	 */
	static async createDetached(plugin: SecondBrainPlugin, rawPrompt: ConfiguredPrompt, text: string, file: TFile | null): Promise<PromptSession | null> {
		const app = plugin.app;
		const prompt = normalizePrompt(JSON.parse(JSON.stringify(rawPrompt)) as ConfiguredPrompt);
		if (!PromptSession.checkPrompt(plugin, prompt, file)) return null;
		if (!text.trim()) {
			new Notice(`Rien à traiter pour « ${prompt.name} ».`);
			return null;
		}

		let view: MarkdownView | null = null;
		if (file) {
			app.workspace.iterateAllLeaves(leaf => {
				if (!view && leaf.view instanceof MarkdownView && leaf.view.file?.path === file.path) view = leaf.view;
			});
		}
		const openView = view as MarkdownView | null;
		const noteContent = openView ? openView.editor.getValue() : (file ? await app.vault.cachedRead(file) : '');

		const snapshot: EditorSnapshot = { content: text, selectionFrom: 0, selectionTo: text.length, cursor: text.length };
		const target: ResolvedTarget = { kind: 'selection', from: 0, to: text.length, text };
		const env: PromptEnvironment = { app, settings: plugin.settings, file, snapshot, inputs: new Map(), noteContent };
		if (!await PromptSession.collectInputs(plugin, prompt, env)) return null;
		return new PromptSession(plugin, prompt, openView?.editor ?? null, openView, file, env, target, true);
	}

	/** Consigne présente et note autorisée par les filtres de confidentialité. */
	private static checkPrompt(plugin: SecondBrainPlugin, prompt: ConfiguredPrompt, file: TFile | null): boolean {
		if (!prompt.systemInstruction.trim()) {
			new Notice(`« ${prompt.name} » n'a pas encore de consigne : complétez-la dans les réglages.`);
			return false;
		}
		if (file && new VaultFilterService(plugin.app, plugin.settings).isFileExcluded(file)) {
			new Notice('🔒 Cette note est protégée par vos filtres de confidentialité (exclusion IA).');
			return false;
		}
		return true;
	}

	/** Pose les questions {{saisie}} et lit le presse-papier si le prompt l'utilise. */
	private static async collectInputs(plugin: SecondBrainPlugin, prompt: ConfiguredPrompt, env: PromptEnvironment): Promise<boolean> {
		for (const question of inputQuestions(prompt)) {
			const answer = await askText(plugin.app, { title: `${prompt.name} — ${question}`, placeholder: question, multiline: true });
			if (answer === null) return false;
			env.inputs.set(question, answer);
		}
		if (usesClipboard(prompt)) {
			try {
				env.clipboard = await navigator.clipboard.readText();
			} catch {
				env.clipboard = '';
			}
		}
		return true;
	}

	get applyMode(): 'preview' | 'direct' {
		return this.prompt.applyMode ?? 'preview';
	}

	/** Nom de la note de travail. */
	get noteName(): string | undefined {
		return this.file?.basename;
	}

	get sourceText(): string {
		return this.target.text;
	}

	targetInfo(): { label: string; icon: string; detail: string } {
		const len = this.target.text.length;
		return {
			label: this.detached ? 'Texte du chat' : TARGET_LABELS[this.target.kind],
			icon: TARGET_ICONS[this.target.kind],
			detail: this.target.kind === 'none' ? '' : `${len} car.`
		};
	}

	targetOptions(): Array<{ kind: TargetKind; label: string; icon: string; active: boolean }> {
		if (this.detached) return [];
		const kinds: TargetKind[] = ['selection', 'line', 'paragraph', 'section', 'body', 'note', 'none'];
		return kinds
			.filter(k => k === 'none' || resolveTargetKind(this.env.snapshot, k))
			.map(k => ({ kind: k, label: TARGET_LABELS[k], icon: TARGET_ICONS[k], active: k === this.target.kind }));
	}

	setTarget(kind: TargetKind): boolean {
		if (this.detached) return false;
		const resolved = resolveTargetKind(this.env.snapshot, kind);
		if (!resolved) return false;
		this.target = resolved;
		return true;
	}

	referenceChips(): Array<{ label: string; icon: string }> {
		return this.references.map(r => ({ label: referenceLabel(r), icon: REFERENCE_ICONS[r.kind] }));
	}

	removeReference(index: number): void {
		this.references.splice(index, 1);
	}

	async addReference(kind: ReferenceKind | 'pick'): Promise<boolean> {
		if (kind === 'pick') {
			const item = await new Promise<{ type: string; path: string } | null>(resolve => {
				let chosen = false;
				const modal = new ContextPickerModal(this.app, (it) => {
					chosen = true;
					resolve(it);
				}, this.plugin.settings);
				const close = modal.onClose.bind(modal);
				modal.onClose = () => {
					close();
					window.setTimeout(() => { if (!chosen) resolve(null); }, 0);
				};
				modal.open();
			});
			if (!item) return false;
			if (item.type === 'folder') this.references.push({ kind: 'folder', value: item.path });
			else if (item.type === 'tag') this.references.push({ kind: 'tag', value: item.path });
			else if (item.type === 'active-note') this.references.push({ kind: 'note' });
			else this.references.push({ kind: 'file', value: item.path });
			return true;
		}
		if (kind === 'input') {
			const answer = await askText(this.app, { title: 'Précision pour le modèle', placeholder: DEFAULT_INPUT_QUESTION, multiline: true });
			if (!answer) return false;
			this.env.inputs.set(DEFAULT_INPUT_QUESTION, answer);
			this.references.push({ kind: 'input' });
			return true;
		}
		if (kind === 'clipboard') {
			try {
				this.env.clipboard = await navigator.clipboard.readText();
			} catch {
				this.env.clipboard = '';
			}
		}
		if (this.references.some(r => r.kind === kind)) return false;
		this.references.push({ kind });
		return true;
	}

	private formatRules(): string | undefined {
		if (this.prompt.postProcess === 'tasks') return NoteActionsService.taskRules(this.plugin.settings);
		if (this.prompt.postProcess === 'subtasks') return NoteActionsService.subtaskRules();
		return undefined;
	}

	private fields(): string[] | undefined {
		return this.prompt.output?.kind === 'fields' ? (this.prompt.output.fields ?? []) : undefined;
	}

	private lastInstruction = '';

	async generate(model?: string, provider?: LLMProvider): Promise<string> {
		const references = await gatherReferences(this.env, this.references);
		const fields = this.fields();
		const { messages, instruction } = buildMessages({
			instruction: this.prompt.systemInstruction,
			target: this.target,
			references,
			vars: name => variableValue(name, this.env, this.target),
			formatRules: this.formatRules(),
			fields
		});
		this.lastInstruction = instruction;
		const raw = await NoteActionsService.complete(messages, this.plugin, model ?? this.model, provider);
		return this.postProcess(raw);
	}

	private postProcess(raw: string): string {
		if (this.fields()) return fieldsToText(raw, this.fields() ?? []);
		if (this.prompt.postProcess === 'tasks') return NoteActionsService.formatExtractedTasks(raw, this.file?.basename ?? '', this.plugin.settings);
		if (this.prompt.postProcess === 'subtasks') {
			const { content } = this.env.snapshot;
			const bounds = lineBounds(content, this.target.from);
			return NoteActionsService.formatSubtasks(raw, childIndent(content.slice(bounds.from, bounds.to)));
		}
		return raw;
	}

	async refine(current: string, followUp: string, model?: string, provider?: LLMProvider): Promise<string> {
		const refined = await NoteActionsService.refineResult(
			{ sourceText: this.target.text, currentResult: current, followUp, instruction: this.lastInstruction || this.prompt.systemInstruction, actionName: this.prompt.name },
			this.plugin,
			model ?? this.model,
			provider
		);
		return this.fields() ? fieldsToText(refined, this.fields() ?? []) : refined;
	}

	private choice(spec: OutputSpec): DestinationChoice {
		return { spec, label: destinationLabel(spec, this.target.kind), icon: OUTPUT_ICONS[spec.kind] };
	}

	private options(): DestinationOptions {
		return { ...this.destinationOptions, detached: this.detached || this.destinationOptions.detached, noFile: !this.file };
	}

	primary(): DestinationChoice {
		const spec = this.prompt.output ?? { kind: 'replace' };
		const opts = this.options();
		const inPlace = ['replace', 'after', 'before'].includes(spec.kind);
		if (this.target.kind === 'none' && inPlace) return this.choice(destinationAllowed('cursor', opts) ? { kind: 'cursor' } : { kind: 'clipboard' });
		return this.choice(destinationAllowed(spec.kind, opts) ? spec : { kind: 'clipboard' });
	}

	destinations(): DestinationChoice[] {
		return availableDestinations(this.primary().spec, this.target.kind, this.options()).map(s => this.choice(s));
	}

	/** Complète les paramètres manquants d'une destination (titre, propriété). */
	private async complete(spec: OutputSpec): Promise<OutputSpec | null> {
		if (spec.kind === 'under-heading' && !spec.heading) {
			const content = this.editor?.getValue() ?? (this.file ? await this.app.vault.cachedRead(this.file) : '');
			const heading = await pickOrCreate(this.app, {
				placeholder: 'Sous quel titre ? (tapez pour en créer un)',
				items: headingsOf(content),
				createLabel: q => `＋ Créer le titre « ${q} » en fin de note`
			});
			return heading ? { ...spec, heading } : null;
		}
		if (spec.kind === 'property' && !spec.property) {
			const property = await pickOrCreate(this.app, {
				placeholder: 'Quelle propriété ? (tapez pour en créer une)',
				items: propertyKeys(this.app, this.file),
				createLabel: q => `＋ Nouvelle propriété « ${q} »`
			});
			return property ? { ...spec, property } : null;
		}
		return spec;
	}

	async apply(rawSpec: OutputSpec, result: string): Promise<boolean> {
		if (this.prompt.postProcess === 'tasks' && result.trim() === NO_TASK_FOUND) {
			new Notice(NO_TASK_FOUND);
			return false;
		}
		const spec = await this.complete(rawSpec);
		if (!spec) return false;
		// Texte venu du chat : les insertions liées à la cible (lien vers une nouvelle note) vont au curseur.
		const end = (this.env.noteContent ?? '').length;
		const outcome = await applyOutput({
			app: this.app,
			plugin: this.plugin,
			file: this.file,
			editor: this.editor,
			view: this.view,
			target: this.detached && spec.kind !== 'chat' ? { kind: 'none', from: end, to: end, text: '' } : this.target,
			promptName: this.prompt.name,
			format: spec.kind === 'clipboard' || spec.kind === 'chat' ? undefined : this.prompt.format
		}, spec, result);
		showOutcome(outcome, isTextOutput(spec.kind) ? result : undefined);
		return outcome.ok;
	}
}

/**
 * Libellé de la destination par défaut d'un prompt (lanceur, réglages). Avec un éditeur, la cible
 * est résolue comme au lancement : « Remplacer la note » s'il n'y a pas de sélection.
 */
export function defaultDestinationLabel(prompt: ConfiguredPrompt, editor?: Editor): string {
	const output = prompt.output ?? { kind: 'replace' };
	const chain = prompt.target?.length ? prompt.target : ['selection', 'body'] as TargetKind[];
	let target: TargetKind = chain[0];
	if (editor) {
		const snapshot: EditorSnapshot = {
			content: editor.getValue(),
			selectionFrom: editor.posToOffset(editor.getCursor('from')),
			selectionTo: editor.posToOffset(editor.getCursor('to')),
			cursor: editor.posToOffset(editor.getCursor('head'))
		};
		target = resolveTarget(snapshot, chain)?.kind ?? target;
		if (target === 'none' && ['replace', 'after', 'before'].includes(output.kind)) return destinationLabel({ kind: 'cursor' }, target);
	}
	return destinationLabel(output, target);
}

/**
 * Lance un prompt sur l'éditeur : fenêtre d'aperçu, ou application directe avec « Annuler ».
 * `forcePreview` ouvre l'aperçu même pour un prompt en mode direct.
 */
export async function runPrompt(
	plugin: SecondBrainPlugin,
	prompt: ConfiguredPrompt,
	editor?: Editor,
	view?: MarkdownView,
	opts: { forcePreview?: boolean } = {}
): Promise<NoteActionModal | void> {
	const session = await PromptSession.create(plugin, prompt, editor, view);
	if (!session) return;

	if (session.applyMode === 'direct' && !opts.forcePreview) {
		const pending = new Notice(`⏳ ${session.title}…`, 0);
		let result: string;
		try {
			result = await session.generate();
		} catch (err) {
			pending.hide();
			new Notice(`⚠️ ${session.title} : ${err instanceof Error ? err.message : String(err)}`, 7000);
			return;
		}
		pending.hide();
		await session.apply(session.primary().spec, result);
		return;
	}

	const modal = new NoteActionModal(plugin.app, plugin, session);
	modal.open();
	return modal;
}
