import { t, locale, languageName } from '../i18n';
import { requestUrl } from 'obsidian';
import { ChatMessage, LLMConfig, UNSLOTH_LOADED_MODEL, providerKind, unslothUrl } from '../models/llm';
import { InfomaniakService } from './infomaniakService';
import { HttpStreamService } from './httpStreamService';
import { isBlockedStop, isLengthStop, parseGeminiPayload, parseOllamaLine, parseOpenAIPayload, readLines, sseData } from './streamParsing';

/** Marge laissée à la réflexion interne des modèles Gemini qui « pensent » : elle est décomptée de maxOutputTokens. */
const GEMINI_THINKING_HEADROOM = 24576;
const GEMINI_MAX_OUTPUT = 65536;
const GEMINI_LEGACY_MAX_OUTPUT = 8192;
/** Température par défaut : assez basse pour des appels d'outils JSON fiables. */
const DEFAULT_TEMPERATURE = 0.4;

/** Plafond de sortie à demander à Gemini, réflexion comprise pour les modèles 2.5 et suivants. */
export function geminiMaxOutputTokens(model: string, maxOutputTokens: number): number {
	const thinking = /gemini-(?:2\.5|[3-9])/i.test(model);
	return thinking
		? Math.min(GEMINI_MAX_OUTPUT, maxOutputTokens + GEMINI_THINKING_HEADROOM)
		: Math.min(GEMINI_LEGACY_MAX_OUTPUT, maxOutputTokens);
}

/** Paramètre de longueur des API compatibles OpenAI, omis quand il n'est pas fixé. */
function maxTokensField(config: LLMConfig, key: 'max_tokens' | 'max_completion_tokens' = 'max_tokens'): Record<string, number> {
	return config.maxOutputTokens ? { [key]: config.maxOutputTokens } : {};
}

/** Signale une fin anormale (limite de longueur, blocage) à l'appelant et dans la console. */
function reportStop(config: LLMConfig, provider: string, reason?: string): void {
	if (isLengthStop(reason)) {
		console.warn(`[Second Brain Manager] Réponse ${provider} interrompue : limite de longueur atteinte.`);
		config.onStop?.('length');
	} else if (provider === 'Gemini' && isBlockedStop(reason)) {
		config.onStop?.('blocked');
	}
}

/** Messages Gemini : consignes système à part, rôles alternés (deux messages de même rôle sont réunis). */
export function toGeminiRequest(messages: ChatMessage[]): { systemInstruction?: { parts: Array<{ text: string }> }; contents: Array<{ role: string; parts: Array<{ text: string }> }> } {
	const system = messages.filter(m => m.role === 'system').map(m => m.content).filter(Boolean);
	const contents: Array<{ role: string; parts: Array<{ text: string }> }> = [];
	for (const m of messages) {
		if (m.role === 'system') continue;
		const role = m.role === 'assistant' ? 'model' : 'user';
		const last = contents[contents.length - 1];
		if (last && last.role === role) last.parts.push({ text: m.content });
		else contents.push({ role, parts: [{ text: m.content }] });
	}
	// Gemini attend un premier message de l'utilisateur
	if (contents.length === 0 || contents[0].role !== 'user') contents.unshift({ role: 'user', parts: [{ text: '…' }] });
	return system.length ? { systemInstruction: { parts: [{ text: system.join('\n\n') }] }, contents } : { contents };
}

async function failure(response: Response, label: string, hint?: string): Promise<Error> {
	let detail = '';
	try {
		detail = await response.text();
		const parsed = JSON.parse(detail) as { error?: { message?: string } | string; message?: string };
		const msg = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message ?? parsed.message;
		if (msg) detail = msg;
	} catch {
		// garder le texte brut
	}
	return new Error(t('llm.httpError', { provider: label, status: response.status, detail: detail || hint || t('llm.emptyResponse') }));
}

/**
 * Les consignes système sont rédigées en français : hors interface française, on demande
 * au modèle de s'adresser à l'utilisateur dans sa langue, sans traduire le contenu des notes.
 */
export function withLanguageDirective(messages: ChatMessage[]): ChatMessage[] {
	if (locale() === 'fr') return messages;
	const directive = `LANGUAGE: write every message addressed to the user in ${languageName()}, even though these instructions are in French. `
		+ 'When you correct, rewrite, summarize or quote the content of a note, keep that content in its original language unless the user asks for a translation. '
		+ 'Never translate note titles, tags, folder names, links or task syntax. '
		+ 'The reward currency called « pièces » in these instructions is "coins" in English.';
	const index = messages.findIndex(m => m.role === 'system');
	if (index === -1) return [{ role: 'system', content: directive }, ...messages];
	return messages.map((m, i) => (i === index ? { ...m, content: `${m.content}\n\n${directive}` } : m));
}

export class LLMService {
	public static async generateStreamingResponse(
		messages: ChatMessage[],
		config: LLMConfig,
		onChunk: (chunk: string, fullText: string) => void
	): Promise<string> {
		messages = withLanguageDirective(messages);
		switch (providerKind(config.provider)) {
			case 'gemini':
				return this.streamGemini(messages, config, onChunk);
			case 'openai':
				return this.streamOpenAI(messages, config, onChunk);
			case 'openrouter':
				return this.streamOpenRouter(messages, config, onChunk);
			case 'infomaniak':
				return this.streamInfomaniak(messages, config, onChunk);
			case 'ollama':
				return this.streamOllama(messages, config, onChunk);
			case 'lmstudio':
			case 'lm-studio':
				return this.streamLMStudio(messages, config, onChunk);
			case 'unsloth':
				return this.streamUnsloth(messages, config, onChunk);
			default:
				throw new Error(t('llm.unsupported', { provider: String(config.provider) }));
		}
	}

	/** Lit un flux SSE compatible OpenAI jusqu'à [DONE] ou la fin, sans perdre le dernier fragment. */
	private static async readOpenAIStream(
		response: Response,
		config: LLMConfig,
		label: string,
		onChunk: (chunk: string, fullText: string) => void
	): Promise<string> {
		let fullText = '';
		await readLines(response.body!, line => {
			const payload = sseData(line);
			if (payload === null) return;
			if (payload === '[DONE]') return true;
			const piece = parseOpenAIPayload(payload);
			if (!piece) return;
			if (piece.text) {
				fullText += piece.text;
				onChunk(piece.text, fullText);
			}
			reportStop(config, label, piece.finishReason);
		});
		return fullText;
	}

	private static async streamGemini(
		messages: ChatMessage[],
		config: LLMConfig,
		onChunk: (chunk: string, fullText: string) => void
	): Promise<string> {
		if (!config.apiKey) {
			throw new Error(t('llm.noGeminiKey'));
		}

		const model = config.model || 'gemini-2.5-flash';
		const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`;

		const generationConfig: Record<string, number> = { temperature: config.temperature ?? DEFAULT_TEMPERATURE };
		if (config.maxOutputTokens) generationConfig.maxOutputTokens = geminiMaxOutputTokens(model, config.maxOutputTokens);
		const body = { ...toGeminiRequest(messages), generationConfig };

		const response = await window.fetch(url, {
			method: 'POST',
			// Clé dans l'en-tête plutôt que dans l'URL : elle n'apparaît pas dans les journaux d'erreur
			headers: { 'Content-Type': 'application/json', 'x-goog-api-key': config.apiKey },
			body: JSON.stringify(body),
			signal: config.signal
		});

		if (!response.ok || !response.body) throw await failure(response, 'Gemini');

		let fullText = '';
		await readLines(response.body, line => {
			const payload = sseData(line);
			if (!payload) return;
			const piece = parseGeminiPayload(payload);
			if (!piece) return;
			if (piece.text) {
				fullText += piece.text;
				onChunk(piece.text, fullText);
			}
			reportStop(config, 'Gemini', piece.finishReason);
		});
		return fullText;
	}

	private static async streamOpenAI(
		messages: ChatMessage[],
		config: LLMConfig,
		onChunk: (chunk: string, fullText: string) => void
	): Promise<string> {
		if (!config.apiKey) {
			throw new Error(t('llm.noOpenaiKey'));
		}

		const endpoint = config.endpoint || 'https://api.openai.com/v1';
		const url = `${endpoint.replace(/\/+$/, '')}/chat/completions`;

		const response = await window.fetch(url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'Authorization': `Bearer ${config.apiKey}`
			},
			body: JSON.stringify({
				model: config.model || 'gpt-4o-mini',
				messages: messages.map(m => ({ role: m.role, content: m.content })),
				temperature: config.temperature ?? DEFAULT_TEMPERATURE,
				// L'API OpenAI officielle refuse max_tokens pour ses modèles récents ; les serveurs compatibles l'attendent
				...maxTokensField(config, /^https?:\/\/(?:[^/]*\.)?openai\.com(?:[:/]|$)/i.test(url) ? 'max_completion_tokens' : 'max_tokens'),
				stream: true
			}),
			signal: config.signal
		});

		if (!response.ok || !response.body) throw await failure(response, 'OpenAI');
		return this.readOpenAIStream(response, config, 'OpenAI', onChunk);
	}

	private static async streamOllama(
		messages: ChatMessage[],
		config: LLMConfig,
		onChunk: (chunk: string, fullText: string) => void
	): Promise<string> {
		const endpoint = config.endpoint || 'http://localhost:11434';
		const url = `${endpoint.replace(/\/+$/, '')}/api/chat`;

		const response = await window.fetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				model: config.model || 'llama3:latest',
				messages: messages.map(m => ({ role: m.role, content: m.content })),
				options: {
					temperature: config.temperature ?? DEFAULT_TEMPERATURE,
					// Sans num_ctx, Ollama coupe tout ce qui dépasse sa petite fenêtre par défaut (2 048 à 4 096 tokens)
					...(config.contextWindow ? { num_ctx: config.contextWindow } : {})
				},
				stream: true
			}),
			signal: config.signal
		});

		if (!response.ok || !response.body) throw await failure(response, 'Ollama', t('llm.ollamaHint'));

		let fullText = '';
		await readLines(response.body, line => {
			const piece = parseOllamaLine(line);
			if (!piece) return;
			if (piece.text) {
				fullText += piece.text;
				onChunk(piece.text, fullText);
			}
			reportStop(config, 'Ollama', piece.finishReason);
		});
		return fullText;
	}

	private static async streamLMStudio(
		messages: ChatMessage[],
		config: LLMConfig,
		onChunk: (chunk: string, fullText: string) => void
	): Promise<string> {
		const endpoint = config.endpoint || 'http://localhost:1234';
		const url = `${endpoint.replace(/\/+$/, '')}/v1/chat/completions`;

		const response = await window.fetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				model: config.model || 'local-model',
				messages: messages.map(m => ({ role: m.role, content: m.content })),
				temperature: config.temperature ?? DEFAULT_TEMPERATURE,
				stream: true
			}),
			signal: config.signal
		});

		if (!response.ok || !response.body) throw await failure(response, 'LM Studio', t('llm.lmHint'));
		return this.readOpenAIStream(response, config, 'LM Studio', onChunk);
	}

	/**
	 * Unsloth Studio refuse l'origine d'Obsidian (CORS) et ne permet pas de l'autoriser :
	 * la requête passe par HttpStreamService (Node sur ordinateur, requestUrl sur mobile), jamais par fetch seul.
	 */
	private static async streamUnsloth(
		messages: ChatMessage[],
		config: LLMConfig,
		onChunk: (chunk: string, fullText: string) => void
	): Promise<string> {
		try {
			return await HttpStreamService.streamSSE({
				url: unslothUrl(config.endpoint, 'chat/completions'),
				headers: {
					'Content-Type': 'application/json',
					// La clé reste facultative : Unsloth peut être réglé pour s'en passer
					...(config.apiKey ? { 'Authorization': `Bearer ${config.apiKey}` } : {})
				},
				body: JSON.stringify({
					model: config.model || UNSLOTH_LOADED_MODEL,
					messages: messages.map(m => ({ role: m.role, content: m.content })),
					temperature: config.temperature ?? DEFAULT_TEMPERATURE,
					...maxTokensField(config),
					// Le plugin a ses propres outils : ceux d'Unsloth (web, code) ne doivent pas s'y mêler
					enable_tools: false,
					stream: true
				}),
				signal: config.signal,
				onChunk,
				onFinish: reason => reportStop(config, 'Unsloth', reason),
				direct: true
			});
		} catch (err: unknown) {
			if (config.signal?.aborted || !(err instanceof Error) || err.name === 'AbortError' || err.name === 'StreamError') throw err;
			const status = (err as Error & { statusCode?: number }).statusCode;
			if (status === 401) throw new Error(t(config.apiKey ? 'llm.unslothBadKey' : 'llm.noUnslothKey'));
			if (status !== undefined) throw err;
			// Une erreur de connexion Node n'a parfois qu'un code (ECONNREFUSED) et pas de message
			const detail = err.message || (err as Error & { code?: string }).code || '';
			throw new Error(t('llm.unslothUnreachable', { url: unslothUrl(config.endpoint, '').replace(/\/v1\/$/, ''), detail }));
		}
	}

	private static async streamInfomaniak(
		messages: ChatMessage[],
		config: LLMConfig,
		onChunk: (chunk: string, fullText: string) => void
	): Promise<string> {
		if (!config.apiKey) {
			throw new Error(t('llm.noInfomaniakKey'));
		}

		let productId = config.productId;
		if (!productId) {
			const check = await InfomaniakService.testConnection(config.apiKey, config.endpoint);
			if (check.productId) {
				productId = check.productId;
			} else {
				throw new Error(
					t('llm.noProductId', { error: check.error || t('llm.checkToken') })
				);
			}
		}

		const validInfomaniakModels = [
			'qwen3',
			'mistral3',
			'mistral24b',
			'swiss-ai/Apertus-70B-Instruct-2509',
			'swiss-ai/Apertus-v1.5-70B',
			'mistralai/Ministral-3-14B-Instruct-2512',
			'mistralai/Mistral-Small-4-119B-2603',
			'Qwen/Qwen3.5-122B-A10B-FP8',
			'Qwen/Qwen3.5-397B-A17B-FP8',
			'google/gemma-4-31B-it',
			'moonshotai/Kimi-K2.6',
			'nvidia/NVIDIA-Nemotron-3-Nano-30B-A3B-FP8'
		];

		let modelToUse = (config.model || '').trim();
		if (!validInfomaniakModels.includes(modelToUse)) {
			const matchCaseInsensitive = validInfomaniakModels.find(m => m.toLowerCase() === modelToUse.toLowerCase());
			if (matchCaseInsensitive) {
				modelToUse = matchCaseInsensitive;
			} else {
				modelToUse = 'qwen3';
			}
		}

		const endpoint = config.endpoint || 'https://api.infomaniak.com';
		const url = `${endpoint.replace(/\/+$/, '')}/2/ai/${productId}/openai/v1/chat/completions`;

		return await HttpStreamService.streamSSE({
			url,
			headers: {
				'Content-Type': 'application/json',
				'Authorization': `Bearer ${config.apiKey}`
			},
			body: JSON.stringify({
				model: modelToUse,
				messages: messages.map(m => ({ role: m.role, content: m.content })),
				temperature: config.temperature ?? DEFAULT_TEMPERATURE,
				...maxTokensField(config),
				stream: true
			}),
			signal: config.signal,
			onChunk,
			onFinish: reason => reportStop(config, 'Infomaniak', reason)
		});
	}

	/**
	 * Génère un vecteur d'embeddings pour du texte (compatible Infomaniak et OpenAI pour système RAG).
	 */
	public static async createEmbedding(
		input: string | string[],
		config: LLMConfig
	): Promise<number[][]> {
		if (config.provider === 'infomaniak') {
			if (!config.apiKey) {
				throw new Error(t('llm.noInfomaniakKeyShort'));
			}

			let productId = config.productId;
			if (!productId) {
				productId = await InfomaniakService.fetchProductId(config.apiKey, config.endpoint);
			}

			if (!productId) {
				throw new Error(t('llm.noProductIdShort'));
			}

			const endpoint = config.endpoint || 'https://api.infomaniak.com';
			const url = `${endpoint.replace(/\/+$/, '')}/2/ai/${productId}/openai/v1/embeddings`;

			let status = 0;
			let data: unknown = null;
			let rawText = '';

			if (typeof requestUrl === 'function') {
				const response = await requestUrl({
					url,
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						'Authorization': `Bearer ${config.apiKey}`
					},
					body: JSON.stringify({
						input,
						model: config.model || 'bge_multilingual_gemma2'
					}),
					throw: false
				});
				status = response.status;
				data = response.json;
				rawText = response.text;
			} else {
				const response = await window.fetch(url, {
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						'Authorization': `Bearer ${config.apiKey}`
					},
					body: JSON.stringify({
						input,
						model: config.model || 'bge_multilingual_gemma2'
					}),
					signal: config.signal
				});
				status = response.status;
				rawText = await response.text();
				try {
					data = JSON.parse(rawText);
				} catch {
					data = null;
				}
			}

			if (status < 200 || status >= 300 || !data) {
				throw new Error(`Erreur Infomaniak Embeddings (${status}) : ${rawText}`);
			}

			const json = data as { data?: Array<{ embedding: number[] }> | { embedding: number[] } };
			if (Array.isArray(json.data)) {
				return json.data.map(item => item.embedding);
			} else if (json.data && 'embedding' in json.data) {
				return [(json.data).embedding];
			}
			throw new Error(t('llm.badEmbeddings'));
		} else if (config.provider === 'openai') {
			if (!config.apiKey) throw new Error(t('llm.noOpenaiKeyShort'));
			const endpoint = config.endpoint || 'https://api.openai.com/v1';
			const url = `${endpoint.replace(/\/+$/, '')}/embeddings`;

			const response = await window.fetch(url, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'Authorization': `Bearer ${config.apiKey}`
				},
				body: JSON.stringify({
					input,
					model: config.model || 'text-embedding-3-small'
				}),
				signal: config.signal
			});

			if (!response.ok) {
				const errText = await response.text();
				throw new Error(`Erreur OpenAI Embeddings (${response.status}) : ${errText}`);
			}

			const json = await response.json() as { data: Array<{ embedding: number[] }> };
			return json.data.map(item => item.embedding);
		}

		throw new Error(t('llm.noEmbeddings', { provider: config.provider }));
	}

	private static async streamOpenRouter(
		messages: ChatMessage[],
		config: LLMConfig,
		onChunk: (chunk: string, fullText: string) => void
	): Promise<string> {
		if (!config.apiKey) {
			throw new Error(t('llm.noOpenrouterKey'));
		}

		const endpoint = config.endpoint || 'https://openrouter.ai/api/v1';
		const url = `${endpoint.replace(/\/+$/, '')}/chat/completions`;

		const response = await window.fetch(url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'Authorization': `Bearer ${config.apiKey}`,
				'HTTP-Referer': 'https://obsidian.md',
				'X-Title': 'Second Brain Manager'
			},
			body: JSON.stringify({
				model: config.model || 'anthropic/claude-3.5-sonnet',
				messages: messages.map(m => ({ role: m.role, content: m.content })),
				temperature: config.temperature ?? DEFAULT_TEMPERATURE,
				...maxTokensField(config),
				stream: true
			}),
			signal: config.signal
		});

		if (!response.ok || !response.body) throw await failure(response, 'OpenRouter');
		return this.readOpenAIStream(response, config, 'OpenRouter', onChunk);
	}

	/**
	 * Génère une réponse complète en agrégeant le flux streaming.
	 */
	public static async generateResponse(
		messages: ChatMessage[],
		config: LLMConfig
	): Promise<{ content: string }> {
		const fullText = await this.generateStreamingResponse(messages, config, () => {});
		return { content: fullText };
	}
}


