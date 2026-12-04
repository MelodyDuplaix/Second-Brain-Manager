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
	/** @deprecated remplacé par `target` ; conservé pour la conversion des anciens réglages. */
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
	/** Prompt lu depuis une note du coffre (jamais enregistré dans les réglages). */
	sourcePath?: string;
}

/** Réglages de pipeline par défaut des actions intégrées. */
export const BUILTIN_PIPELINES: Record<BuiltinPromptType, Required<Pick<ConfiguredPrompt, 'target' | 'output' | 'format' | 'applyMode'>> & Pick<ConfiguredPrompt, 'when' | 'postProcess'>> = {
	correct: { target: ['selection', 'body'], output: { kind: 'replace' }, format: { kind: 'raw' }, applyMode: 'preview' },
	summarize: { target: ['selection', 'body'], output: { kind: 'before' }, format: { kind: 'callout', callout: 'summary', title: 'Résumé' }, applyMode: 'preview' },
	rephrase: { target: ['selection'], output: { kind: 'replace' }, format: { kind: 'raw' }, applyMode: 'preview' },
	extract_tasks: { target: ['selection', 'body'], output: { kind: 'under-heading', heading: '📋 Actions extraites' }, format: { kind: 'raw' }, applyMode: 'preview', postProcess: 'tasks' },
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
	selection: 'Sélection',
	line: 'Ligne du curseur',
	paragraph: 'Paragraphe',
	section: 'Section',
	body: 'Note (sans propriétés)',
	note: 'Note entière',
	none: 'Aucun texte'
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
	title: 'Titre de la note',
	properties: 'Propriétés',
	note: 'Note active',
	'open-notes': 'Notes ouvertes',
	outlinks: 'Notes liées',
	backlinks: 'Rétroliens',
	'daily-note': 'Note du jour',
	clipboard: 'Presse-papier',
	input: 'Saisie au lancement',
	file: 'Note',
	folder: 'Dossier',
	tag: 'Tag'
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
	replace: 'Remplacer',
	after: 'Insérer après',
	before: 'Insérer avant',
	cursor: 'Insérer au curseur',
	'note-start': 'Début de la note',
	'note-end': 'Fin de la note',
	'under-heading': 'Sous un titre',
	property: 'Dans une propriété',
	rename: 'Comme titre de la note',
	fields: 'Remplir les propriétés',
	'new-note': 'Dans une nouvelle note',
	'daily-note': 'Dans la note du jour',
	clipboard: 'Copier',
	chat: 'Continuer dans le chat'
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
		case 'under-heading': return spec.heading ? `Sous « ${spec.heading} »` : 'Sous un titre…';
		case 'property': return spec.property ? `${spec.append ? 'Ajouter à' : 'Propriété'} « ${spec.property} »` : 'Dans une propriété…';
		case 'fields': return spec.fields?.length ? `Remplir ${spec.fields.join(', ')}` : OUTPUT_LABELS.fields;
		case 'new-note': return spec.folder ? `Nouvelle note dans ${spec.folder}` : OUTPUT_LABELS['new-note'];
		case 'daily-note': return spec.heading ? `Note du jour, sous « ${spec.heading} »` : OUTPUT_LABELS['daily-note'];
		default: return OUTPUT_LABELS[spec.kind];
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
		name: 'Corriger sans reformuler',
		description: 'Corrige rigoureusement les fautes d\'orthographe et de grammaire en préservant scrupuleusement le style et la mise en page.',
		systemInstruction: `Corrige rigoureusement les fautes d'orthographe, de grammaire, de conjugaison, d'accords, de ponctuation et de typographie du texte suivant.
CONSIGNES STRICTES :
1. NE REFORMULE PAS : ne modifie ni la structure des phrases, ni le style, ni le vocabulaire de l'auteur. Conserve scrupuleusement chaque mot, ton et registre de langue.
2. Respecte fidèlement la mise en page, les retours à la ligne, les indentations et les balises Markdown déjà présentes (titres #, listes -, cases à cocher - [ ], liens [[...]], gras/italique d'origine, etc.).
3. NE MET JAMAIS EN ÉVIDENCE les corrections : n'ajoute aucun gras, italique, surlignage (==), barré, couleur, balise HTML ni autre formatage sur les mots ou passages corrigés. Le texte rendu doit être propre et identique à l'original, hormis les corrections elles-mêmes.
4. Rends UNIQUEMENT le texte corrigé, sans introduction, sans conclusion, sans méta-commentaire et sans bloc de code markdown englobant.`,
		model: '',
		icon: 'check-check',
		showInContextMenu: true,
		showInCommandPalette: true,
		requiresSelection: false,
		actionType: 'builtin',
		builtinType: 'correct',
		enabled: true
	},
	{
		id: 'summarize',
		name: 'Résumer',
		description: 'Génère un résumé synthétique et clair avec les points clés et conclusions principales.',
		systemInstruction: `Fais un résumé synthétique, clair et percutant du texte suivant. Mets en valeur les conclusions et points clés principaux. Renvoie directement le texte résultant sans méta-commentaire.`,
		model: '',
		icon: 'file-text',
		showInContextMenu: true,
		showInCommandPalette: true,
		requiresSelection: false,
		actionType: 'builtin',
		builtinType: 'summarize',
		enabled: true
	},
	{
		id: 'rephrase',
		name: 'Reformuler la sélection',
		description: 'Améliore la clarté, le professionnalisme et la fluidité tout en conservant le sens initial.',
		systemInstruction: `Reformule le texte suivant pour améliorer sa clarté, son professionnalisme et sa fluidité tout en conservant scrupuleusement son sens d'origine. Renvoie directement le texte sans méta-commentaire.`,
		model: '',
		icon: 'sparkles',
		showInContextMenu: true,
		showInCommandPalette: true,
		requiresSelection: true,
		actionType: 'builtin',
		builtinType: 'rephrase',
		enabled: true
	},
	{
		id: 'extract_tasks',
		name: 'Extraire les tâches',
		description: 'Analyse le texte et en extrait toutes les actions concrètes au format Obsidian Tasks.',
		systemInstruction: `Analyser le texte fourni et en extraire toutes les actions concrètes et réalisables en respectant la syntaxe des tâches Obsidian configurée.`,
		model: '',
		icon: 'check-square',
		showInContextMenu: true,
		showInCommandPalette: true,
		requiresSelection: false,
		actionType: 'builtin',
		builtinType: 'extract_tasks',
		enabled: true
	},
	{
		id: 'breakdown_task',
		name: 'Décomposer cette tâche',
		description: 'Décompose la tâche sous le curseur en 3 à 5 sous-tâches concrètes et atomiques.',
		systemInstruction: `Décomposer la tâche complexe en 3 à 5 sous-étapes simples, chronologiques et immédiatement actionnables ("Next Actions").`,
		model: '',
		icon: 'list-tree',
		showInContextMenu: true,
		showInCommandPalette: true,
		requiresSelection: false,
		actionType: 'builtin',
		builtinType: 'breakdown_task',
		enabled: true
	}
];

export const DEFAULT_CONFIGURED_PROMPTS: ConfiguredPrompt[] = RAW_DEFAULT_PROMPTS.map(p => normalizePrompt(p));
