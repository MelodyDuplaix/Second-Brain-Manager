import { t } from '../i18n';
import { requestUrl } from 'obsidian';
import { LLMProvider, UNSLOTH_LOADED_MODEL, unslothUrl } from '../models/llm';
import { InfomaniakService } from './infomaniakService';

export interface ModelOption {
	id: string;
	name: string;
	provider: LLMProvider;
	desc: string;
	providerName: string;
	isLive?: boolean;
}

export const FALLBACK_MODELS: ModelOption[] = [
	// Google Gemini (dernières versions et futures 3.5 / 2.5 / 1.5)
	{
		id: 'gemini-3.5-flash',
		name: 'gemini-3.5-flash',
		provider: 'gemini',
		providerName: 'Google Gemini',
		desc: t('md.geminiFlashNew')
	},
	{
		id: 'gemini-3.5-pro',
		name: 'gemini-3.5-pro',
		provider: 'gemini',
		providerName: 'Google Gemini',
		desc: t('md.geminiProNew')
	},
	{
		id: 'gemini-2.5-flash',
		name: 'gemini-2.5-flash',
		provider: 'gemini',
		providerName: 'Google Gemini',
		desc: t('md.recommendedFast')
	},
	{
		id: 'gemini-2.5-pro',
		name: 'gemini-2.5-pro',
		provider: 'gemini',
		providerName: 'Google Gemini',
		desc: t('md.deepReasoning')
	},
	{
		id: 'gemini-1.5-flash',
		name: 'gemini-1.5-flash',
		provider: 'gemini',
		providerName: 'Google Gemini',
		desc: t('md.light')
	},
	{
		id: 'gemini-1.5-pro',
		name: 'gemini-1.5-pro',
		provider: 'gemini',
		providerName: 'Google Gemini',
		desc: t('md.bigContext')
	},
	// OpenAI
	{
		id: 'gpt-4o',
		name: 'gpt-4o',
		provider: 'openai',
		providerName: 'OpenAI',
		desc: t('md.gpt4o')
	},
	{
		id: 'gpt-4o-mini',
		name: 'gpt-4o-mini',
		provider: 'openai',
		providerName: 'OpenAI',
		desc: t('md.cheap')
	},
	{
		id: 'o3-mini',
		name: 'o3-mini',
		provider: 'openai',
		providerName: 'OpenAI',
		desc: t('md.stepReasoning')
	},
	{
		id: 'o1',
		name: 'o1',
		provider: 'openai',
		providerName: 'OpenAI',
		desc: t('md.complexCode')
	},
	// Ollama (Local)
	{
		id: 'llama3.2',
		name: 'llama3.2',
		provider: 'ollama',
		providerName: 'Ollama (Local)',
		desc: t('md.llamaLocal')
	},
	{
		id: 'qwen2.5',
		name: 'qwen2.5',
		provider: 'ollama',
		providerName: 'Ollama (Local)',
		desc: t('md.multilingual')
	},
	{
		id: 'mistral',
		name: 'mistral',
		provider: 'ollama',
		providerName: 'Ollama (Local)',
		desc: t('md.mistral7b')
	},
	{
		id: 'deepseek-r1:8b',
		name: 'deepseek-r1:8b',
		provider: 'ollama',
		providerName: 'Ollama (Local)',
		desc: t('md.r1Local')
	},
	// LM Studio (Local)
	{
		id: 'local-model',
		name: 'local-model',
		provider: 'lmstudio',
		providerName: 'LM Studio (Local)',
		desc: t('md.lmLoaded')
	},
	// Unsloth (Local)
	{
		id: UNSLOTH_LOADED_MODEL,
		name: UNSLOTH_LOADED_MODEL,
		provider: 'unsloth',
		providerName: 'Unsloth (Local)',
		desc: t('md.unslothDefault')
	},
	// Infomaniak AI Services (Souverain Suisse)
	{
		id: 'qwen3',
		name: 'qwen3',
		provider: 'infomaniak',
		providerName: 'Infomaniak AI',
		desc: t('md.qwen3')
	},
	{
		id: 'mistral3',
		name: 'mistral3',
		provider: 'infomaniak',
		providerName: 'Infomaniak AI',
		desc: t('md.mistral3')
	},
	{
		id: 'mistral24b',
		name: 'mistral24b',
		provider: 'infomaniak',
		providerName: 'Infomaniak AI',
		desc: t('md.nemo')
	},
	{
		id: 'swiss-ai/Apertus-70B-Instruct-2509',
		name: 'swiss-ai/Apertus-70B-Instruct-2509',
		provider: 'infomaniak',
		providerName: 'Infomaniak AI',
		desc: t('md.swiss70')
	},
	{
		id: 'swiss-ai/Apertus-v1.5-70B',
		name: 'swiss-ai/Apertus-v1.5-70B',
		provider: 'infomaniak',
		providerName: 'Infomaniak AI',
		desc: t('md.apertus')
	},
	{
		id: 'mistralai/Ministral-3-14B-Instruct-2512',
		name: 'mistralai/Ministral-3-14B-Instruct-2512',
		provider: 'infomaniak',
		providerName: 'Infomaniak AI',
		desc: t('md.ministral')
	},
	{
		id: 'mistralai/Mistral-Small-4-119B-2603',
		name: 'mistralai/Mistral-Small-4-119B-2603',
		provider: 'infomaniak',
		providerName: 'Infomaniak AI',
		desc: t('md.mistralSmall')
	},
	{
		id: 'Qwen/Qwen3.5-122B-A10B-FP8',
		name: 'Qwen/Qwen3.5-122B-A10B-FP8',
		provider: 'infomaniak',
		providerName: 'Infomaniak AI',
		desc: t('md.qwen122')
	},
	{
		id: 'Qwen/Qwen3.5-397B-A17B-FP8',
		name: 'Qwen/Qwen3.5-397B-A17B-FP8',
		provider: 'infomaniak',
		providerName: 'Infomaniak AI',
		desc: t('md.qwen397')
	},
	{
		id: 'google/gemma-4-31B-it',
		name: 'google/gemma-4-31B-it',
		provider: 'infomaniak',
		providerName: 'Infomaniak AI',
		desc: 'Google Gemma 4 31B Instruct'
	},
	{
		id: 'moonshotai/Kimi-K2.6',
		name: 'moonshotai/Kimi-K2.6',
		provider: 'infomaniak',
		providerName: 'Infomaniak AI',
		desc: t('md.kimi')
	},
	{
		id: 'nvidia/NVIDIA-Nemotron-3-Nano-30B-A3B-FP8',
		name: 'nvidia/NVIDIA-Nemotron-3-Nano-30B-A3B-FP8',
		provider: 'infomaniak',
		providerName: 'Infomaniak AI',
		desc: 'NVIDIA Nemotron 3 Nano 30B'
	},
	{
		id: 'bge_multilingual_gemma2',
		name: 'bge_multilingual_gemma2',
		provider: 'infomaniak',
		providerName: 'Infomaniak AI (Embeddings)',
		desc: t('md.embeddings')
	},
	// OpenRouter
	{
		id: 'anthropic/claude-3.5-sonnet',
		name: 'anthropic/claude-3.5-sonnet',
		provider: 'openrouter',
		providerName: 'OpenRouter',
		desc: t('md.claude')
	},
	{
		id: 'deepseek/deepseek-r1',
		name: 'deepseek/deepseek-r1',
		provider: 'openrouter',
		providerName: 'OpenRouter',
		desc: t('md.r1')
	},
	{
		id: 'meta-llama/llama-3.3-70b-instruct',
		name: 'meta-llama/llama-3.3-70b-instruct',
		provider: 'openrouter',
		providerName: 'OpenRouter',
		desc: t('md.llama70')
	},
	{
		id: 'google/gemini-2.5-flash',
		name: 'google/gemini-2.5-flash',
		provider: 'openrouter',
		providerName: 'OpenRouter',
		desc: t('md.geminiOR')
	},
	{
		id: 'mistralai/mistral-large-2411',
		name: 'mistralai/mistral-large-2411',
		provider: 'openrouter',
		providerName: 'OpenRouter',
		desc: t('md.mistralLarge')
	}
];

/** GET authentifié d'une liste JSON ; requestUrl d'abord, pour les serveurs qui refusent l'origine d'Obsidian. */
async function getJson(url: string, apiKey?: string): Promise<unknown> {
	const headers: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
	if (typeof requestUrl === 'function') {
		const response = await requestUrl({ url, method: 'GET', headers, throw: false });
		return response.status === 200 ? response.json : null;
	}
	const res = await window.fetch(url, { headers });
	return res.ok ? await res.json() : null;
}

export class ModelDiscoveryService {
	/**
	 * Récupère dynamiquement en temps réel la liste des modèles disponibles auprès de l'API du fournisseur.
	 */
	public static async fetchLiveModels(
		provider: LLMProvider,
		apiKey?: string,
		endpoint?: string,
		productId?: string
	): Promise<ModelOption[]> {
		try {
			switch (provider) {
				case 'gemini': {
					if (!apiKey) return this.getFallbackForProvider('gemini');
					const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`;
					const res = await window.fetch(url);
					if (!res.ok) return this.getFallbackForProvider('gemini');
					const data = await res.json() as { models?: Array<{ name: string; displayName?: string; description?: string; supportedGenerationMethods?: string[] }> };
					if (!data.models || !Array.isArray(data.models)) return this.getFallbackForProvider('gemini');

					return data.models
						.filter(m => {
							const methods = m.supportedGenerationMethods || [];
							return methods.includes('generateContent') || m.name.includes('gemini');
						})
						.map(m => {
							const cleanName = m.name.replace(/^models\//, '');
							return {
								id: cleanName,
								name: cleanName,
								provider: 'gemini',
								providerName: 'Google Gemini',
								desc: m.description || m.displayName || t('md.geminiOfficial'),
								isLive: true
							};
						});
				}

				case 'openai': {
					if (!apiKey) return this.getFallbackForProvider('openai');
					const url = 'https://api.openai.com/v1/models';
					const res = await window.fetch(url, {
						headers: { Authorization: `Bearer ${apiKey}` }
					});
					if (!res.ok) return this.getFallbackForProvider('openai');
					const data = await res.json() as { data?: Array<{ id: string }> };
					if (!data.data || !Array.isArray(data.data)) return this.getFallbackForProvider('openai');

					return data.data
						.filter(m => m.id.startsWith('gpt-') || m.id.startsWith('o1') || m.id.startsWith('o3') || m.id.includes('chat'))
						.map(m => ({
							id: m.id,
							name: m.id,
							provider: 'openai' as const,
							providerName: 'OpenAI',
							desc: t('md.openaiOfficial'),
							isLive: true
						}))
						.sort((a, b) => b.name.localeCompare(a.name));
				}

				case 'openrouter': {
					if (!apiKey) return this.getFallbackForProvider('openrouter');
					const baseUrl = endpoint || 'https://openrouter.ai/api/v1';
					const url = `${baseUrl.replace(/\/+$/, '')}/models`;
					const res = await window.fetch(url, {
						headers: { Authorization: `Bearer ${apiKey}` }
					});
					if (!res.ok) return this.getFallbackForProvider('openrouter');
					const data = await res.json() as { data?: Array<{ id: string; name?: string; description?: string }> };
					if (!data.data || !Array.isArray(data.data)) return this.getFallbackForProvider('openrouter');

					return data.data
						.map(m => ({
							id: m.id,
							name: m.id,
							provider: 'openrouter',
							providerName: 'OpenRouter',
							desc: m.description ? m.description.slice(0, 60) : (m.name || t('md.openrouter')),
							isLive: true
						}));
				}

				case 'infomaniak': {
					if (!apiKey) return this.getFallbackForProvider('infomaniak');
					const baseUrl = endpoint || 'https://api.infomaniak.com';
					let resolvedProductId = productId;
					if (!resolvedProductId) {
						resolvedProductId = await InfomaniakService.fetchProductId(apiKey, baseUrl);
					}
					if (!resolvedProductId) return this.getFallbackForProvider('infomaniak');

					const url = `${baseUrl.replace(/\/+$/, '')}/2/ai/${resolvedProductId}/openai/v1/models`;
					const data = await getJson(url, apiKey);
					if (!data) return this.getFallbackForProvider('infomaniak');
					const json = data as { data?: Array<{ id: string; owned_by?: string }> | { id: string; owned_by?: string } };
					if (!json.data) return this.getFallbackForProvider('infomaniak');

					const modelsList = Array.isArray(json.data) ? json.data : [json.data];
					return modelsList.map(m => ({
						id: m.id,
						name: m.id,
						provider: 'infomaniak' as const,
						providerName: 'Infomaniak AI',
						desc: m.owned_by ? t('md.infomaniakOwned', { owner: m.owned_by }) : t('md.infomaniak'),
						isLive: true
					})).sort((a, b) => a.name.localeCompare(b.name));
				}

				case 'ollama': {
					const baseUrl = endpoint || 'http://localhost:11434';
					const res = await window.fetch(`${baseUrl.replace(/\/$/, '')}/api/tags`);
					if (!res.ok) return this.getFallbackForProvider('ollama');
					const data = await res.json() as { models?: Array<{ name: string; details?: { parameter_size?: string; family?: string } }> };
					if (!data.models || !Array.isArray(data.models)) return this.getFallbackForProvider('ollama');

					return data.models.map(m => ({
						id: m.name,
						name: m.name,
						provider: 'ollama',
						providerName: 'Ollama (Local)',
						desc: m.details?.parameter_size ? t('md.localSize', { size: m.details.parameter_size }) : t('md.localInstalled'),
						isLive: true
					}));
				}

				case 'lmstudio':
				case 'lm-studio': {
					const baseUrl = endpoint || 'http://localhost:1234';
					const res = await window.fetch(`${baseUrl.replace(/\/$/, '')}/v1/models`);
					if (!res.ok) return this.getFallbackForProvider('lmstudio');
					const data = await res.json() as { data?: Array<{ id: string }> };
					if (!data.data || !Array.isArray(data.data)) return this.getFallbackForProvider('lmstudio');

					return data.data.map(m => ({
						id: m.id,
						name: m.id,
						provider: 'lmstudio',
						providerName: 'LM Studio (Local)',
						desc: t('md.lmLoaded2'),
						isLive: true
					}));
				}

				case 'unsloth': {
					const data = await getJson(unslothUrl(endpoint, 'models'), apiKey) as { data?: Array<{ id: string; loaded?: boolean; task?: string }> } | null;
					if (!Array.isArray(data?.data)) return this.getFallbackForProvider('unsloth');

					const chatModels = data.data
						// `task` ne figure que sur les modèles d'image, de voix ou de transcription
						.filter(m => !m.task && m.id !== UNSLOTH_LOADED_MODEL)
						.sort((a, b) => Number(!!b.loaded) - Number(!!a.loaded));
					return [
						...this.getFallbackForProvider('unsloth'),
						...chatModels.map(m => ({
							id: m.id,
							name: m.id,
							provider: 'unsloth' as const,
							providerName: 'Unsloth (Local)',
							// Sans indication de chargement : modèle distant relié à Unsloth, pas un modèle local
							desc: m.loaded === undefined ? t('md.unslothConnected') : m.loaded ? t('md.unslothLoaded') : t('md.unslothUnloaded'),
							isLive: true
						}))
					];
				}

				default:
					return FALLBACK_MODELS;
			}
		} catch {
			return this.getFallbackForProvider(provider);
		}
	}

	public static getFallbackForProvider(provider: LLMProvider): ModelOption[] {
		return FALLBACK_MODELS.filter(m => m.provider === provider);
	}

	public static getAllFallbackModels(): ModelOption[] {
		return FALLBACK_MODELS;
	}

	/**
	 * Récupère uniquement les modèles pour lesquels une clé API est configurée (ou les modèles locaux).
	 */
	public static async getAvailableModelsForConfiguredProviders(
		getSecretApiKey: (provider: string) => Promise<string | undefined>,
		currentProvider: LLMProvider,
		endpoint?: string,
		infomaniakProductId?: string
	): Promise<ModelOption[]> {
		const cloudProviders: Array<{ id: LLMProvider; name: string }> = [
			{ id: 'gemini', name: 'Google Gemini' },
			{ id: 'openai', name: 'OpenAI' },
			{ id: 'openrouter', name: 'OpenRouter' },
			{ id: 'infomaniak', name: 'Infomaniak AI' }
		];

		const results: ModelOption[] = [];

		// Fournisseurs Cloud vérifiés en parallèle
		await Promise.all(
			cloudProviders.map(async (p) => {
				const apiKey = await getSecretApiKey(p.id);
				if (!apiKey) {
					// Pas de clé d'API -> exclusion totale de ce fournisseur
					return;
				}

				try {
					const provEndpoint = (p.id === 'infomaniak' || p.id === 'openrouter') ? endpoint : undefined;
					const provProductId = p.id === 'infomaniak' ? infomaniakProductId : undefined;
					const live = await this.fetchLiveModels(p.id, apiKey, provEndpoint, provProductId);
					if (live.length > 0) {
						results.push(...live);
					} else {
						results.push(...this.getFallbackForProvider(p.id));
					}
				} catch {
					results.push(...this.getFallbackForProvider(p.id));
				}
			})
		);

		// Fournisseurs Locaux (Ollama, LM Studio) : inclus si le fournisseur actuel est local
		if (currentProvider === 'ollama' || currentProvider === 'lmstudio' || (currentProvider as string) === 'lm-studio') {
			try {
				const live = await this.fetchLiveModels(currentProvider, undefined, endpoint);
				if (live.length > 0) {
					results.push(...live);
				} else {
					results.push(...this.getFallbackForProvider(currentProvider));
				}
			} catch {
				results.push(...this.getFallbackForProvider(currentProvider));
			}
		}

		return results;
	}
}
