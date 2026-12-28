import { ObsidianTask } from './task';
import { ActionProposal } from './actions';

export type LLMProvider = 'gemini' | 'openai' | 'openrouter' | 'infomaniak' | 'ollama' | 'lmstudio' | 'lm-studio';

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
