import { ObsidianTask } from './task';
import { ActionProposal } from './actions';

export type ProviderKind = 'gemini' | 'openai' | 'openrouter' | 'infomaniak' | 'ollama' | 'lmstudio' | 'lm-studio' | 'unsloth';
export type LocalKind = 'ollama' | 'lmstudio' | 'unsloth';
/** Serveur local supplémentaire (« unsloth:2 ») : un second ordinateur, avec son adresse et sa clé. */
export type LocalServerId = `${LocalKind}:${string}`;
export type LLMProvider = ProviderKind | LocalServerId;

/** Serveur local ajouté à celui d'origine ; son adresse est dans llmEndpoints. */
export interface LocalServer {
	id: LocalServerId;
	secretId?: string;
}

/** Façon de parler à un fournisseur : « unsloth » pour tous les serveurs Unsloth. */
export function providerKind(id: LLMProvider): ProviderKind {
	return id.split(':')[0] as ProviderKind;
}

/** Adresse de départ de chaque fournisseur, reprise quand on passe de l'un à l'autre. */
export const PROVIDER_ENDPOINTS: Record<ProviderKind, string> = {
	openai: 'https://api.openai.com/v1',
	gemini: 'https://generativelanguage.googleapis.com',
	openrouter: 'https://openrouter.ai/api/v1',
	infomaniak: 'https://api.infomaniak.com',
	ollama: 'http://localhost:11434',
	lmstudio: 'http://localhost:1234',
	'lm-studio': 'http://localhost:1234',
	unsloth: 'http://localhost:8888'
};

/** Nom accepté par Unsloth pour « le modèle déjà chargé », quel qu'il soit. */
export const UNSLOTH_LOADED_MODEL = 'default';

/** Adresse d'une route de l'API Unsloth ; l'URL saisie peut déjà finir par /v1, comme Unsloth l'affiche. */
export function unslothUrl(endpoint: string | undefined, route: string): string {
	const base = (endpoint || PROVIDER_ENDPOINTS.unsloth).replace(/\/+$/, '').replace(/\/v1$/, '');
	return `${base}/v1/${route}`;
}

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
