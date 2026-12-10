import { t, isDefaultText } from '../i18n';
export type BuiltinPromptType = 'correct' | 'summarize' | 'rephrase' | 'extract_tasks' | 'breakdown_task';

/** Texte traité par le prompt (la « cible ») : c'est lui que « Remplacer » remplace. */
export type TargetKind = 'selection' | 'line' | 'paragraph' | 'section' | 'body' | 'note' | 'none';

/** Contexte lu par le prompt sans jamais être modifié. */
export type ReferenceKind =
	| 'title'
	| 'properties'
	| 'note'
	| 'open-notes'
	| 'outlinks'
	| 'backlinks'
	| 'daily-note'
	| 'clipboard'
	| 'input'
	| 'file'
	| 'folder'
	| 'tag';

export interface ReferenceSource {
	kind: ReferenceKind;
	/** Chemin ou lien (file), dossier (folder), tag (tag) ou question posée au lancement (input). */
	value?: string;
}

/** Destination du résultat. */
export type OutputKind =
	| 'replace'
	| 'after'
	| 'before'
	| 'cursor'
	| 'note-start'
	| 'note-end'
	| 'under-heading'
	| 'property'
	| 'rename'
	| 'fields'
	| 'new-note'
	| 'daily-note'
	| 'clipboard'
	| 'chat';

export interface OutputSpec {
	kind: OutputKind;
	/** Titre de section (under-heading, daily-note) : créé à la fin de la note s'il n'existe pas. */
	heading?: string;
	/** Nom de la propriété (property). */
	property?: string;
	/** property : ajoute à la liste au lieu de remplacer la valeur. */
	append?: boolean;
	/** fields : clés à remplir (« titre » renomme la note, les autres sont des propriétés). */
	fields?: string[];
	/** new-note : dossier de la nouvelle note (racine si vide). */
	folder?: string;
	/** new-note : insère un lien vers la nouvelle note après le texte traité. */
	link?: boolean;
}

export type OutputFormatKind = 'raw' | 'quote' | 'callout';

export interface FormatSpec {
	kind: OutputFormatKind;
	/** Type de callout (note, summary, tip…). */
	callout?: string;
	/** Titre du callout. */
	title?: string;
}

/** Conditions d'affichage dans le menu contextuel et le lanceur. */
export interface PromptConditions {
	selection?: boolean;
	taskLine?: boolean;
	/** Dossier (préfixe de chemin) où le prompt est proposé. */
	folder?: string;
	/** Tag que la note doit porter. */
	tag?: string;
}

export type PostProcess = 'tasks' | 'subtasks';
export type ApplyMode = 'preview' | 'direct';

export interface ConfiguredPrompt {
	id: string;
	name: string;
	description: string;
	systemInstruction: string;
	model?: string; // Model override. Empty string or undefined means default global model
	icon: string;
	showInContextMenu: boolean;
	showInCommandPalette: boolean;
	/** Ancien champ, remplacé par `target` ; conservé pour la conversion des anciens réglages. */
	requiresSelection?: boolean;
	actionType: 'builtin' | 'custom';
	builtinType?: BuiltinPromptType;
	enabled: boolean;
	/** Chaîne de repli : la première cible non vide est utilisée. */
	target?: TargetKind[];
	references?: ReferenceSource[];
	output?: OutputSpec;
	format?: FormatSpec;
	applyMode?: ApplyMode;
	when?: PromptConditions;
	postProcess?: PostProcess;
}

/** Réglages de pipeline par défaut des actions intégrées. */
export const BUILTIN_PIPELINES: Record<BuiltinPromptType, Required<Pick<ConfiguredPrompt, 'target' | 'output' | 'format' | 'applyMode'>> & Pick<ConfiguredPrompt, 'when' | 'postProcess'>> = {
	correct: { target: ['selection', 'body'], output: { kind: 'replace' }, format: { kind: 'raw' }, applyMode: 'preview' },
	summarize: { target: ['selection', 'body'], output: { kind: 'before' }, format: { kind: 'callout', callout: 'summary', title: t('prompt.summaryTitle') }, applyMode: 'preview' },
	rephrase: { target: ['selection'], output: { kind: 'replace' }, format: { kind: 'raw' }, applyMode: 'preview' },
	extract_tasks: { target: ['selection', 'body'], output: { kind: 'under-heading', heading: t('prompt.extractedHeading') }, format: { kind: 'raw' }, applyMode: 'preview', postProcess: 'tasks' },
	breakdown_task: { target: ['line'], output: { kind: 'after' }, format: { kind: 'raw' }, applyMode: 'preview', when: { taskLine: true }, postProcess: 'subtasks' }
};

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/**
 * Complète un prompt enregistré avec les champs du pipeline (cible, sortie…), à partir de
 * ses anciens réglages. Modifie l'objet et le renvoie ; sans effet sur un prompt déjà complet.
 */
export function normalizePrompt(prompt: ConfiguredPrompt): ConfiguredPrompt {
	const builtin = prompt.actionType === 'builtin' && prompt.builtinType ? BUILTIN_PIPELINES[prompt.builtinType] : undefined;
	if (!prompt.target || prompt.target.length === 0) {
		prompt.target = builtin ? clone(builtin.target) : (prompt.requiresSelection ? ['selection'] : ['selection', 'body']);
	}
	if (!prompt.output) prompt.output = builtin ? clone(builtin.output) : { kind: 'replace' };
	if (!prompt.format) prompt.format = builtin ? clone(builtin.format) : { kind: 'raw' };
	if (!prompt.applyMode) prompt.applyMode = builtin ? builtin.applyMode : 'preview';
	if (!prompt.references) prompt.references = [];
	if (builtin) {
		if (prompt.when === undefined && builtin.when) prompt.when = clone(builtin.when);
		if (prompt.postProcess === undefined && builtin.postProcess) prompt.postProcess = builtin.postProcess;
	}
	if (prompt.when === undefined && prompt.requiresSelection) prompt.when = { selection: true };
	return prompt;
}

/** Remet les réglages de pipeline d'une action intégrée à leurs valeurs d'origine. */
export function resetBuiltinPipeline(prompt: ConfiguredPrompt): void {
	if (!prompt.builtinType) return;
	const def = BUILTIN_PIPELINES[prompt.builtinType];
	prompt.target = clone(def.target);
	prompt.output = clone(def.output);
	prompt.format = clone(def.format);
	prompt.applyMode = def.applyMode;
	prompt.when = def.when ? clone(def.when) : undefined;
	prompt.postProcess = def.postProcess;
	prompt.references = [];
}

/** Nouveau prompt personnalisé avec des réglages par défaut raisonnables. */
export function createCustomPrompt(name: string): ConfiguredPrompt {
	return normalizePrompt({
		id: `custom-${Date.now()}`,
		name,
		description: '',
		systemInstruction: '',
		model: '',
		icon: 'sparkles',
		showInContextMenu: true,
		showInCommandPalette: true,
		actionType: 'custom',
		enabled: true,
		target: ['selection', 'body'],
		output: { kind: 'replace' },
		format: { kind: 'raw' },
		applyMode: 'preview',
		references: []
	});
}

export const TARGET_LABELS: Record<TargetKind, string> = {
	selection: t('target.selection'),
	line: t('target.line'),
	paragraph: t('target.paragraph'),
	section: t('target.section'),
	body: t('target.body'),
	note: t('target.note'),
	none: t('target.none')
};

export const TARGET_ICONS: Record<TargetKind, string> = {
	selection: 'text-select',
	line: 'minus',
	paragraph: 'pilcrow',
	section: 'heading',
	body: 'file-text',
	note: 'file',
	none: 'circle-off'
};

export const REFERENCE_LABELS: Record<ReferenceKind, string> = {
	title: t('ref.title'),
	properties: t('ref.properties'),
	note: t('ref.note'),
	'open-notes': t('ref.openNotes'),
	outlinks: t('ref.outlinks'),
	backlinks: t('ref.backlinks'),
	'daily-note': t('ref.dailyNote'),
	clipboard: t('ref.clipboard'),
	input: t('ref.input'),
	file: t('ref.file'),
	folder: t('ref.folder'),
	tag: t('ref.tag')
};

export const REFERENCE_ICONS: Record<ReferenceKind, string> = {
	title: 'heading-1',
	properties: 'list',
	note: 'file-text',
	'open-notes': 'layout-grid',
	outlinks: 'link',
	backlinks: 'undo-2',
	'daily-note': 'calendar',
	clipboard: 'clipboard',
	input: 'keyboard',
	file: 'file',
	folder: 'folder',
	tag: 'hash'
};

export const OUTPUT_LABELS: Record<OutputKind, string> = {
	replace: t('out.replace'),
	after: t('out.after'),
	before: t('out.before'),
	cursor: t('out.cursor'),
	'note-start': t('out.noteStart'),
	'note-end': t('out.noteEnd'),
	'under-heading': t('out.underHeading'),
	property: t('out.property'),
	rename: t('out.rename'),
	fields: t('out.fields'),
	'new-note': t('out.newNote'),
	'daily-note': t('out.dailyNote'),
	clipboard: t('out.clipboard'),
	chat: t('out.chat')
};

export const OUTPUT_ICONS: Record<OutputKind, string> = {
	replace: 'replace',
	after: 'arrow-down-to-line',
	before: 'arrow-up-to-line',
	cursor: 'text-cursor-input',
	'note-start': 'chevrons-up',
	'note-end': 'chevrons-down',
	'under-heading': 'heading',
	property: 'list',
	rename: 'pencil',
	fields: 'list-checks',
	'new-note': 'file-plus',
	'daily-note': 'calendar',
	clipboard: 'copy',
	chat: 'message-square'
};

/** Libellé court d'une destination, paramètre compris (« Sous « Idées » »). */
export function describeOutput(spec: OutputSpec): string {
	switch (spec.kind) {
		case 'under-heading': return spec.heading ? t('out.underNamed', { heading: spec.heading }) : t('out.underEllipsis');
		case 'property': return spec.property ? t('out.propNamed', { verb: spec.append ? t('out.appendTo') : t('out.propertyWord'), name: spec.property }) : t('out.propEllipsis');
		case 'fields': return spec.fields?.length ? t('out.fillNamed', { fields: spec.fields.join(', ') }) : OUTPUT_LABELS.fields;
		case 'new-note': return spec.folder ? t('out.newNoteIn', { folder: spec.folder }) : OUTPUT_LABELS['new-note'];
		case 'daily-note': return spec.heading ? t('out.dailyUnder', { heading: spec.heading }) : OUTPUT_LABELS['daily-note'];
		default: return OUTPUT_LABELS[spec.kind];
	}
}

const BUILTIN_TEXT_IDS = ['correct', 'summarize', 'rephrase', 'extract_tasks', 'breakdown_task'] as const;

/**
 * Les actions intégrées encore à leur texte d'origine (dans n'importe quelle langue) prennent celui
 * de la langue d'Obsidian ; un nom, une description ou une consigne modifiés restent tels quels.
 */
export function localizeDefaultPrompts(prompts: ConfiguredPrompt[]): void {
	for (const id of BUILTIN_TEXT_IDS) {
		const prompt = prompts.find(p => p.id === id);
		if (!prompt) continue;
		if (isDefaultText(`prompt.${id}.name`, prompt.name)) prompt.name = t(`prompt.${id}.name`);
		if (isDefaultText(`prompt.${id}.desc`, prompt.description)) prompt.description = t(`prompt.${id}.desc`);
		if (isDefaultText(`prompt.${id}.instruction`, prompt.systemInstruction)) prompt.systemInstruction = t(`prompt.${id}.instruction`);
		if (prompt.output && isDefaultText('prompt.extractedHeading', prompt.output.heading)) prompt.output.heading = t('prompt.extractedHeading');
	}
}

export const LEGACY_CORRECT_INSTRUCTIONS: string[] = [
	`Corrige rigoureusement les fautes d'orthographe, de grammaire, de conjugaison, d'accords, de ponctuation et de typographie du texte suivant.
CONSIGNES STRICTES :
1. NE REFORMULE PAS : ne modifie ni la structure des phrases, ni le style, ni le vocabulaire de l'auteur. Conserve scrupuleusement chaque mot, ton et registre de langue.
2. Respecte fidèlement la mise en page, les retours à la ligne, les indentations et les balises Markdown (titres #, listes -, cases à cocher - [ ], liens [[...]], mise en forme gras/italique, etc.).
3. Rends UNIQUEMENT le texte corrigé, sans introduction, sans conclusion, sans méta-commentaire et sans bloc de code markdown englobant.`,
];

const RAW_DEFAULT_PROMPTS: ConfiguredPrompt[] = [
	{
		id: 'correct',
		name: t('prompt.correct.name'),
		description: t('prompt.correct.desc'),
		systemInstruction: t('prompt.correct.instruction'),
		model: '',
		icon: 'check-check',
		showInContextMenu: true,
		showInCommandPalette: true,
		actionType: 'builtin',
		builtinType: 'correct',
		enabled: true
	},
	{
		id: 'summarize',
		name: t('prompt.summarize.name'),
		description: t('prompt.summarize.desc'),
		systemInstruction: t('prompt.summarize.instruction'),
		model: '',
		icon: 'file-text',
		showInContextMenu: true,
		showInCommandPalette: true,
		actionType: 'builtin',
		builtinType: 'summarize',
		enabled: true
	},
	{
		id: 'rephrase',
		name: t('prompt.rephrase.name'),
		description: t('prompt.rephrase.desc'),
		systemInstruction: t('prompt.rephrase.instruction'),
		model: '',
		icon: 'sparkles',
		showInContextMenu: true,
		showInCommandPalette: true,
		actionType: 'builtin',
		builtinType: 'rephrase',
		enabled: true
	},
	{
		id: 'extract_tasks',
		name: t('prompt.extract_tasks.name'),
		description: t('prompt.extract_tasks.desc'),
		systemInstruction: t('prompt.extract_tasks.instruction'),
		model: '',
		icon: 'check-square',
		showInContextMenu: true,
		showInCommandPalette: true,
		actionType: 'builtin',
		builtinType: 'extract_tasks',
		enabled: true
	},
	{
		id: 'breakdown_task',
		name: t('prompt.breakdown_task.name'),
		description: t('prompt.breakdown_task.desc'),
		systemInstruction: t('prompt.breakdown_task.instruction'),
		model: '',
		icon: 'list-tree',
		showInContextMenu: true,
		showInCommandPalette: true,
		actionType: 'builtin',
		builtinType: 'breakdown_task',
		enabled: true
	}
];

export const DEFAULT_CONFIGURED_PROMPTS: ConfiguredPrompt[] = RAW_DEFAULT_PROMPTS.map(p => normalizePrompt(p));
