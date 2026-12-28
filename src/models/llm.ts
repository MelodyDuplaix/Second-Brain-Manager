import { ObsidianTask } from './task';
import { ActionProposal } from './actions';

export type LLMProvider = 'gemini' | 'openai' | 'openrouter' | 'infomaniak' | 'ollama' | 'lmstudio' | 'lm-studio';

/** Rendu au modèle avec l'historique : sans lui, il imite le résultat au lieu d'appeler l'outil. */
export interface ToolTrace {
	/** Jour où ses identifiants sont valables */
	day: string;
	text: string;
	calls: string;
	result: string;
}

export interface ChatMessage {
	role: 'user' | 'assistant' | 'system';
	content: string;
	timestamp?: string;
	tasks?: ObsidianTask[];
	proposals?: ActionProposal[];
	/** Le planning de la journée s'affiche sous ce message */
	dayPlan?: boolean;
	/** Jours dont le planning a changé ; aujourd'hui si absent */
	planDates?: string[];
	/** Outil du planning réellement appelé dans cette réponse, et ce qu'il a répondu */
	trace?: ToolTrace;
}

export interface LLMConfig {
	provider: LLMProvider;
	endpoint: string;
	model: string;
	apiKey?: string;
	productId?: string;
	temperature?: number;
	/** Longueur maximale de la réponse, en tokens. */
	maxOutputTokens?: number;
	/** Fenêtre de contexte demandée au modèle (fournisseurs locaux), en tokens. */
	contextWindow?: number;
	signal?: AbortSignal;
	/** Appelé si la réponse s'arrête avant la fin : limite de longueur, ou contenu bloqué par le fournisseur. */
	onStop?: (reason: 'length' | 'blocked') => void;
}
