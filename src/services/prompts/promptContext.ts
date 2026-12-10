import { toText } from '../../utils/text';
import { App, MarkdownView, TFile, normalizePath } from 'obsidian';
import type { ChatMessage } from '../../models/llm';
import { ConfiguredPrompt, REFERENCE_LABELS, ReferenceSource } from '../../models/prompt';
import { VaultFilterService } from '../vaultFilterService';
import { VaultContextService } from '../vaultContextService';
import type { SecondBrainSettings } from '../../main';
import { EditorSnapshot, ResolvedTarget, fillVariables, frontmatterEnd, variableNames } from './promptText';
import { allocateBudget, compactForModel, noteCharBudget, truncateText } from '../llmLimits';

/** Nombre maximal de notes par source. */
const MAX_NOTES = 8;
/**
 * Part du budget de contexte (voir `noteCharBudget`) accordée à une source :
 * la note courante passe avant les notes liées, le presse-papier et la note du jour.
 */
const NOTE_SHARE = 0.5;
const NOTES_GROUP_SHARE = 0.35;
const SMALL_SOURCE_SHARE = 0.2;

export interface GatheredReference {
	label: string;
	content: string;
}

/** Ce que le prompt sait de la note au lancement. */
export interface PromptEnvironment {
	app: App;
	settings: SecondBrainSettings;
	file: TFile | null;
	snapshot: EditorSnapshot;
	/** Réponses aux saisies demandées au lancement, par question. */
	inputs: Map<string, string>;
	clipboard?: string;
	/**
	 * Contenu de la note quand le texte traité n'en vient pas (texte tapé dans le chat) :
	 * sert aux sources « propriétés » et « note » et à la variable {{note}}.
	 */
	noteContent?: string;
}

const TARGET_VARS = new Set(['texte', 'text', 'cible', 'target']);
const INPUT_VARS = new Set(['saisie', 'input']);
const CLIPBOARD_VARS = new Set(['presse-papier', 'presse-papiers', 'clipboard']);
export const DEFAULT_INPUT_QUESTION = 'Votre consigne';

export function usesTargetVariable(instruction: string): boolean {
	return variableNames(instruction).some(v => TARGET_VARS.has(v.toLowerCase()));
}

export function usesInputVariable(instruction: string): boolean {
	return variableNames(instruction).some(v => INPUT_VARS.has(v.toLowerCase()));
}

export function usesClipboard(prompt: ConfiguredPrompt): boolean {
	return (prompt.references ?? []).some(r => r.kind === 'clipboard')
		|| variableNames(prompt.systemInstruction).some(v => CLIPBOARD_VARS.has(v.toLowerCase()));
}

/** Questions à poser au lancement (saisies du contexte, ou variable {{saisie}}). */
export function inputQuestions(prompt: ConfiguredPrompt): string[] {
	const questions = (prompt.references ?? [])
		.filter(r => r.kind === 'input')
		.map(r => r.value?.trim() || DEFAULT_INPUT_QUESTION);
	if (questions.length === 0 && usesInputVariable(prompt.systemInstruction)) questions.push(DEFAULT_INPUT_QUESTION);
	return Array.from(new Set(questions));
}

function pad(n: number): string {
	return String(n).padStart(2, '0');
}

function frontmatterOf(env: PromptEnvironment): Record<string, unknown> | undefined {
	if (!env.file) return undefined;
	return env.app.metadataCache.getFileCache(env.file)?.frontmatter;
}

/** Valeur d'une variable `{{nom}}` de la consigne. */
export function variableValue(name: string, env: PromptEnvironment, target: ResolvedTarget): string | undefined {
	const key = name.toLowerCase();
	const { content, selectionFrom, selectionTo } = env.snapshot;
	const note = env.noteContent ?? content;
	if (TARGET_VARS.has(key)) return target.text;
	if (key === 'selection' || key === 'sélection') return content.slice(selectionFrom, selectionTo);
	if (key === 'note' || key === 'corps' || key === 'body') return note.slice(frontmatterEnd(note));
	if (key === 'titre' || key === 'title') return env.file?.basename ?? '';
	if (key === 'chemin' || key === 'path') return env.file?.path ?? '';
	if (key === 'dossier' || key === 'folder') return env.file?.parent?.path ?? '';
	const now = new Date();
	if (key === 'date') return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
	if (key === 'heure' || key === 'time') return `${pad(now.getHours())}:${pad(now.getMinutes())}`;
	if (INPUT_VARS.has(key)) return env.inputs.values().next().value ?? '';
	if (CLIPBOARD_VARS.has(key)) return env.clipboard ?? '';
	const prop = /^(?:prop|propriete|propriété|fm)\.(.+)$/.exec(name);
	if (prop) {
		const value = frontmatterOf(env)?.[prop[1]];
		if (value === undefined || value === null) return '';
		return Array.isArray(value) ? value.map(toText).join(', ') : toText(value);
	}
	return undefined;
}

class ReferenceReader {
	private filter: VaultFilterService;
	constructor(private env: PromptEnvironment) {
		this.filter = new VaultFilterService(env.app, env.settings);
	}

	private budget(share: number): number {
		return noteCharBudget(this.env.settings, share);
	}

	private allowed(file: TFile | null | undefined): file is TFile {
		return !!file && file.extension === 'md' && file.path !== this.env.file?.path && !this.filter.isFileExcluded(file);
	}

	private async readNotes(files: Array<TFile | null | undefined>): Promise<string> {
		const unique = Array.from(new Map(files.filter(f => this.allowed(f)).map(f => [f.path, f])).values()).slice(0, MAX_NOTES);
		const texts: string[] = [];
		for (const f of unique) texts.push(compactForModel(await this.env.app.vault.cachedRead(f)));
		// Les notes d'une même source se partagent son budget : les courtes restent entières
		const budgets = allocateBudget(texts.map(t => t.length), this.budget(NOTES_GROUP_SHARE));
		return unique.map((f, i) => `#### [[${f.basename}]]\n${truncateText(texts[i], budgets[i])}`).join('\n\n');
	}

	private fileByPath(path: string): TFile | null {
		const f = this.env.app.vault.getAbstractFileByPath(path);
		return f instanceof TFile ? f : null;
	}

	private resolveLink(value: string): TFile | null {
		const link = value.replace(/^\[\[|\]\]$/g, '').split('|')[0].trim();
		const byLink = this.env.app.metadataCache.getFirstLinkpathDest(link, this.env.file?.path ?? '');
		return byLink ?? this.fileByPath(normalizePath(link.endsWith('.md') ? link : `${link}.md`));
	}

	private fileTags(file: TFile): string[] {
		const cache = this.env.app.metadataCache.getFileCache(file);
		const inline = (cache?.tags ?? []).map(t => t.tag);
		const fm = cache?.frontmatter?.tags as unknown;
		const fmTags = Array.isArray(fm) ? fm.map(String) : (typeof fm === 'string' ? fm.split(/[,\s]+/) : []);
		return [...inline, ...fmTags].map(t => t.replace(/^#/, '').toLowerCase()).filter(Boolean);
	}

	async read(ref: ReferenceSource): Promise<GatheredReference | null> {
		const { env } = this;
		const content = env.noteContent ?? env.snapshot.content;
		const label = referenceLabel(ref);
		switch (ref.kind) {
			case 'title':
				return env.file ? { label, content: env.file.basename } : null;
			case 'properties': {
				const end = frontmatterEnd(content);
				const yaml = content.slice(0, end).replace(/^---\r?\n|---\s*$/g, '').trim();
				return yaml ? { label, content: yaml } : null;
			}
			case 'note': {
				const body = content.slice(frontmatterEnd(content)).trim();
				return body ? { label, content: truncateText(compactForModel(body), this.budget(NOTE_SHARE)) } : null;
			}
			case 'open-notes': {
				const files = env.app.workspace.getLeavesOfType('markdown').map(l => (l.view as MarkdownView).file);
				const text = await this.readNotes(files);
				return text ? { label, content: text } : null;
			}
			case 'outlinks': {
				if (!env.file) return null;
				const links = env.app.metadataCache.resolvedLinks[env.file.path] ?? {};
				const text = await this.readNotes(Object.keys(links).map(p => this.fileByPath(p)));
				return text ? { label, content: text } : null;
			}
			case 'backlinks': {
				if (!env.file) return null;
				const path = env.file.path;
				const sources = Object.entries(env.app.metadataCache.resolvedLinks)
					.filter(([, links]) => links[path])
					.map(([src]) => this.fileByPath(src));
				const text = await this.readNotes(sources);
				return text ? { label, content: text } : null;
			}
			case 'daily-note': {
				const daily = await new VaultContextService(env.app, env.settings).getDailyNote();
				const file = daily.exists ? this.fileByPath(daily.path) : null;
				if (!file || file.path === env.file?.path || this.filter.isFileExcluded(file)) return null;
				return { label: `${label} [[${file.basename}]]`, content: truncateText(compactForModel(daily.content ?? await env.app.vault.cachedRead(file)), this.budget(SMALL_SOURCE_SHARE)) };
			}
			case 'clipboard':
				return env.clipboard ? { label, content: truncateText(env.clipboard, this.budget(SMALL_SOURCE_SHARE)) } : null;
			case 'input': {
				const answer = env.inputs.get(ref.value?.trim() || DEFAULT_INPUT_QUESTION);
				return answer ? { label: ref.value?.trim() || label, content: answer } : null;
			}
			case 'file': {
				const file = ref.value ? this.resolveLink(ref.value) : null;
				const text = await this.readNotes([file]);
				return text ? { label: `Note [[${file!.basename}]]`, content: text } : null;
			}
			case 'folder': {
				const folder = normalizePath(ref.value ?? '');
				if (!folder) return null;
				const files = env.app.vault.getMarkdownFiles()
					.filter(f => f.path.startsWith(`${folder}/`))
					.sort((a, b) => b.stat.mtime - a.stat.mtime);
				const text = await this.readNotes(files);
				return text ? { label, content: text } : null;
			}
			case 'tag': {
				const tag = (ref.value ?? '').replace(/^#/, '').toLowerCase();
				if (!tag) return null;
				const files = env.app.vault.getMarkdownFiles()
					.filter(f => this.fileTags(f).some(t => t === tag || t.startsWith(`${tag}/`)))
					.sort((a, b) => b.stat.mtime - a.stat.mtime);
				const text = await this.readNotes(files);
				return text ? { label, content: text } : null;
			}
		}
		return null;
	}
}

/** Libellé d'une source de contexte (« Dossier Projets », « Tag #idée »…). */
export function referenceLabel(ref: ReferenceSource): string {
	const base = REFERENCE_LABELS[ref.kind];
	switch (ref.kind) {
		case 'file': return ref.value ? `[[${ref.value.replace(/^\[\[|\]\]$/g, '').replace(/\.md$/, '')}]]` : base;
		case 'folder': return ref.value ? `${base} ${ref.value}` : base;
		case 'tag': return ref.value ? `#${ref.value.replace(/^#/, '')}` : base;
		case 'input': return ref.value?.trim() || base;
		default: return base;
	}
}

/** Lit toutes les sources de contexte (les sources vides ou exclues sont ignorées). */
export async function gatherReferences(env: PromptEnvironment, refs: ReferenceSource[]): Promise<GatheredReference[]> {
	const reader = new ReferenceReader(env);
	const out: GatheredReference[] = [];
	for (const ref of refs) {
		try {
			const r = await reader.read(ref);
			if (r) out.push(r);
		} catch (err) {
			console.warn('[SBM] Contexte illisible', ref, err);
		}
	}
	return out;
}

const BASE_ROLE = 'Tu es l\'assistant de rédaction "Second Brain Manager".';
/** Le résultat suit la langue de la note, pas celle de ces consignes. */
const SAME_LANGUAGE = 'Écris dans la langue du texte traité (une note en anglais donne un résultat en anglais), sauf si la consigne demande une autre langue.';
const PLAIN_OUTPUT = 'Renvoie directement le texte résultant sans méta-commentaire, sans introduction, sans conclusion et sans bloc markdown englobant.';

/** Consigne de sortie JSON des champs multiples. */
export function fieldsRule(fields: string[]): string {
	const keys = fields.map(f => `"${f}"`).join(', ');
	return `Réponds UNIQUEMENT avec un objet JSON (sans bloc de code) contenant exactement les clés ${keys}. Chaque valeur est une chaîne, ou un tableau de chaînes pour une liste (tags, alias…). Pour "titre", donne un titre de note court, sans caractères interdits dans un nom de fichier.`;
}

export interface BuildMessagesInput {
	instruction: string;
	target: ResolvedTarget;
	references: GatheredReference[];
	vars: (name: string) => string | undefined;
	/** Consignes de format propres au post-traitement (tâches…). */
	formatRules?: string;
	fields?: string[];
}

/** Assemble la consigne, le texte traité et le contexte en messages pour le modèle. */
export function buildMessages(input: BuildMessagesInput): { messages: ChatMessage[]; instruction: string } {
	const { target, references, formatRules, fields } = input;
	const instruction = fillVariables(input.instruction, input.vars).trim();
	const outputRule = fields && fields.length ? fieldsRule(fields) : PLAIN_OUTPUT;
	const contextBlock = references.length
		? `<contexte>\n${references.map(r => `### ${r.label}\n${r.content}`).join('\n\n')}\n</contexte>`
		: '';
	const rules = [formatRules, SAME_LANGUAGE, outputRule].filter(Boolean).join('\n\n');

	if (usesTargetVariable(input.instruction)) {
		const system = `${BASE_ROLE}\n${contextBlock ? 'Le bloc <contexte> sert uniquement de référence.\n' : ''}${rules}`;
		const user = [contextBlock, instruction].filter(Boolean).join('\n\n');
		return { messages: [{ role: 'system', content: system }, { role: 'user', content: user }], instruction: `${instruction}\n\n${rules}` };
	}

	const hasText = target.kind !== 'none' && target.text.trim().length > 0;
	const explain = contextBlock && hasText
		? 'Le texte à traiter est entre <texte> et </texte>. Le bloc <contexte> sert uniquement de référence : ne le réécris pas.\n'
		: '';
	const system = `${BASE_ROLE}\n${instruction}\n\n${explain}${rules}`;
	let user: string;
	if (!hasText) user = contextBlock || 'Applique la consigne.';
	else if (contextBlock) user = `${contextBlock}\n\n<texte>\n${target.text}\n</texte>`;
	else user = target.text;
	return { messages: [{ role: 'system', content: system }, { role: 'user', content: user }], instruction: `${instruction}\n\n${rules}` };
}
