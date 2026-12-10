import { LLMService } from './llmService';
import { LLMConfig, ChatMessage, LLMProvider } from '../models/llm';
import { TaskMutator } from '../mutators/taskMutator';
import { MatrixFeature } from '../adapters/matrixAdapter';
import { TaskParser } from '../parsers/taskParser';
import { stripCodeFence } from './prompts/promptText';
import type SecondBrainPlugin from '../main';
import type { SecondBrainSettings } from '../main';
import { llmLimits } from './llmLimits';
import { localYmd } from '../utils/date';

const PROVIDER_ENDPOINTS: Partial<Record<LLMProvider, string>> = {
	openai: 'https://api.openai.com/v1',
	gemini: 'https://generativelanguage.googleapis.com',
	openrouter: 'https://openrouter.ai/api/v1',
	infomaniak: 'https://api.infomaniak.com',
	ollama: 'http://localhost:11434',
	lmstudio: 'http://localhost:1234'
};

export const NO_TASK_FOUND = 'Aucune action concrète identifiée.';

/** Appels au modèle et post-traitements des actions IA de l'éditeur. */
export class NoteActionsService {
	/** Configuration LLM d'une action : modèle propre au prompt, sinon celui du coffre. */
	public static async getLLMConfig(
		plugin: SecondBrainPlugin,
		modelOverride?: string,
		providerOverride?: LLMProvider,
		signal?: AbortSignal
	): Promise<LLMConfig> {
		const provider = providerOverride || plugin.settings.llmProvider;
		const apiKey = await plugin.getSecretApiKey(provider);
		const chosenModel = (modelOverride && modelOverride.trim()) ? modelOverride.trim() : plugin.settings.llmModel;
		let endpoint = plugin.settings.llmEndpoint;
		if (providerOverride && providerOverride !== plugin.settings.llmProvider) {
			endpoint = PROVIDER_ENDPOINTS[provider] ?? endpoint;
		}
		return {
			provider,
			endpoint,
			model: chosenModel,
			productId: plugin.settings.infomaniakProductId,
			...llmLimits(plugin.settings),
			apiKey,
			signal
		};
	}

	/** Envoie les messages et renvoie la réponse nettoyée d'un éventuel bloc de code englobant. */
	public static async complete(
		messages: ChatMessage[],
		plugin: SecondBrainPlugin,
		model?: string,
		provider?: LLMProvider
	): Promise<string> {
		const config = await this.getLLMConfig(plugin, model, provider);
		const response = await LLMService.generateResponse(messages, config);
		return stripCodeFence(response.content);
	}

	/** Consignes de format ajoutées à l'extraction de tâches (syntaxe configurée du coffre). */
	public static taskRules(settings: SecondBrainSettings): string {
		const todayStr = localYmd();
		const taskSyntaxDesc = TaskMutator.getTaskSyntaxPromptDescription(settings);
		return `CONSIGNES DE FORMAT DES TÂCHES :
1. Chaque action commence par un verbe d'action (infinitif en français, impératif en anglais), dans la langue du texte.
2. Chaque action respecte la syntaxe configurée :
${taskSyntaxDesc}
3. Métadonnées :
   - Date due : date mentionnée dans le texte, ou aujourd'hui (${todayStr}) si c'est urgent. Pas de date de début ni de date planifiée si le texte n'en parle pas.
${MatrixFeature.isEnabled()
		? '   - Matrice : #tm/q1 (urgent & important), #tm/q2 (important de fond), #tm/q3 (urgent non important) ou #tm/q4.\n'
		: '   - Pas de quadrant ni de tag de matrice (fonctionnalité désactivée).\n'}   - Énergie : 1 à 10 (1 = très rapide, 10 = tâche complexe).
4. Garde les wikilinks [[...]] déjà présents dans le texte et entoure d'un wikilink une personne nommée. Ne crée pas de lien pour un nom commun, un lieu ou une entreprise (pas de [[boulangerie]]), ni vers la note analysée (le lien est ajouté automatiquement).
5. Renvoie UNIQUEMENT les lignes de tâches. Si aucune action n'est identifiable, renvoie exactement : "${NO_TASK_FOUND}"`;
	}

	/** Consignes de format de la décomposition d'une tâche. */
	public static subtaskRules(): string {
		return `CONSIGNES DE FORMAT :
1. Renvoie 3 à 5 sous-étapes, une par ligne, chacune commençant par un verbe d'action, dans la langue de la tâche.
2. Une personne, un projet ou une note mentionnés sont entourés d'un wikilink [[...]].
3. Renvoie UNIQUEMENT les intitulés des sous-tâches, sans introduction ni conclusion.`;
	}

	/** Reformate les tâches renvoyées par le modèle selon la syntaxe du coffre, liées à la note source. */
	public static formatExtractedTasks(raw: string, noteBasename: string, settings: SecondBrainSettings): string {
		const rawContent = raw.replace(/```(?:markdown)?/g, '').trim();
		if (rawContent.includes('Aucune action')) return NO_TASK_FOUND;

		const formattedLines: string[] = [];
		for (const line of rawContent.split('\n').map(l => l.trim()).filter(Boolean)) {
			if (line.startsWith('#') || line.startsWith('>') || line.startsWith('|')) continue;
			const cleanLine = TaskMutator.cleanTaskPrefix(line);
			if (!cleanLine) continue;
			const parsed = TaskParser.parseLine(`- [ ] ${cleanLine}`, noteBasename, 1, settings);
			if (parsed) {
				formattedLines.push(TaskMutator.formatTaskLine({
					title: parsed.title,
					dueDate: parsed.dueDate,
					scheduledDate: parsed.scheduledDate,
					startDate: parsed.startDate,
					priority: parsed.priority,
					energy: parsed.energy,
					difficulty: parsed.difficulty,
					pieces: parsed.pieces,
					matrixTag: parsed.matrixTag,
					domainTags: parsed.domainTags,
					linkedNotes: noteBasename ? [noteBasename] : []
				}, settings));
			} else {
				const normalized = cleanLine.replace(/`(\[\[[^`\]]+\]\])`/g, '$1');
				formattedLines.push(noteBasename ? `- [ ] ${normalized} [[${noteBasename}]]` : `- [ ] ${normalized}`);
			}
		}
		return formattedLines.length > 0 ? formattedLines.join('\n') : NO_TASK_FOUND;
	}

	/** Transforme les lignes renvoyées par le modèle en sous-tâches indentées. */
	public static formatSubtasks(raw: string, indent = '\t'): string {
		return raw
			.replace(/```(?:markdown)?/g, '')
			.split('\n')
			.map(l => l.trim())
			.filter(Boolean)
			.map(line => {
				const clean = TaskMutator.cleanTaskPrefix(line);
				return clean ? `${indent}- [ ] ${clean}` : '';
			})
			.filter(Boolean)
			.join('\n');
	}

	/**
	 * Ajuste un résultat avec une consigne de suivi. La consigne d'origine du prompt est
	 * rappelée au modèle, pour qu'un ajustement ne lui fasse pas oublier ce qu'on lui demandait.
	 */
	public static async refineResult(
		params: { sourceText: string; currentResult: string; followUp: string; instruction: string; actionName: string },
		plugin: SecondBrainPlugin,
		overrideModel?: string,
		overrideProvider?: LLMProvider
	): Promise<string> {
		const { sourceText, currentResult, followUp, instruction, actionName } = params;
		const systemPrompt = `Tu es l'assistant "Second Brain Manager".
L'utilisateur a lancé l'action "${actionName}" et souhaite ajuster le résultat avec une consigne de suivi.

Consigne d'origine de l'action :
"""
${instruction}
"""
${sourceText ? `
Texte d'origine :
"""
${sourceText}
"""
` : ''}
Résultat actuel à adapter :
"""
${currentResult}
"""

CONSIGNES STRICTES :
1. Applique la consigne de suivi au résultat actuel, en continuant de respecter la consigne d'origine sauf demande contraire.
2. Conserve le format du résultat actuel (liste, tâches, JSON…).
3. Ne renvoie AUCUN commentaire, préambule, conclusion ni bloc markdown englobant : UNIQUEMENT le résultat révisé.`;

		return this.complete(
			[
				{ role: 'system', content: systemPrompt },
				{ role: 'user', content: followUp }
			],
			plugin,
			overrideModel,
			overrideProvider
		);
	}
}
