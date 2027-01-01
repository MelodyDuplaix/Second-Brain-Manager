import { afterEach, describe, expect, it, vi } from 'vitest';
import { LLMService } from '../../src/services/llmService';
import { HttpStreamService } from '../../src/services/httpStreamService';
import { ModelDiscoveryService } from '../../src/services/modelDiscoveryService';
import { LLMConfig, unslothUrl } from '../../src/models/llm';

const config: LLMConfig = { provider: 'unsloth', endpoint: 'http://localhost:8888', model: 'unsloth/Qwen3.5-9B-GGUF', apiKey: 'sk-unsloth-test' };
const ask = (c: LLMConfig) => LLMService.generateStreamingResponse([{ role: 'user', content: 'Bonjour' }], c, () => {});
const originalFetch = window.fetch;

afterEach(() => {
	vi.restoreAllMocks();
	window.fetch = originalFetch;
});

describe('unslothUrl', () => {
	it('accepts the address with or without /v1', () => {
		for (const endpoint of [undefined, '', 'http://localhost:8888', 'http://localhost:8888/', 'http://localhost:8888/v1', 'http://localhost:8888/v1/']) {
			expect(unslothUrl(endpoint, 'models')).toBe('http://localhost:8888/v1/models');
		}
	});
});

describe('chat through Unsloth', () => {
	it('bypasses fetch (CORS), sends the key and turns off the Unsloth tools', async () => {
		window.fetch = vi.fn();
		const stream = vi.spyOn(HttpStreamService, 'streamSSE').mockResolvedValue('Salut');
		expect(await ask(config)).toBe('Salut');
		expect(window.fetch).not.toHaveBeenCalled();
		const options = stream.mock.calls[0][0];
		expect(options.url).toBe('http://localhost:8888/v1/chat/completions');
		expect(options.headers.Authorization).toBe('Bearer sk-unsloth-test');
		expect(JSON.parse(options.body!)).toMatchObject({ model: 'unsloth/Qwen3.5-9B-GGUF', enable_tools: false, stream: true });
	});

	it('works without a key and with whichever model is loaded', async () => {
		const stream = vi.spyOn(HttpStreamService, 'streamSSE').mockResolvedValue('ok');
		await ask({ ...config, apiKey: undefined, model: '' });
		expect(stream.mock.calls[0][0].headers).not.toHaveProperty('Authorization');
		expect(JSON.parse(stream.mock.calls[0][0].body!).model).toBe('default');
	});

	it('explains a missing key, a rejected key and a stopped server', async () => {
		const stream = vi.spyOn(HttpStreamService, 'streamSSE');
		stream.mockRejectedValue(Object.assign(new Error('401'), { statusCode: 401 }));
		await expect(ask({ ...config, apiKey: undefined })).rejects.toThrow('Clé API Unsloth manquante');
		await expect(ask(config)).rejects.toThrow('Clé API Unsloth refusée');
		stream.mockRejectedValue(new Error('ECONNREFUSED'));
		await expect(ask(config)).rejects.toThrow('Unsloth ne répond pas à http://localhost:8888. ');
	});

	it('gives up at once when the other device is off, instead of retrying the same address', async () => {
		window.fetch = vi.fn();
		const node = vi.spyOn(HttpStreamService as never, 'streamViaNode').mockRejectedValue(Object.assign(new Error(''), { code: 'EHOSTUNREACH' }));
		await expect(ask({ ...config, endpoint: 'http://192.168.1.20:8888' })).rejects.toThrow(/192\.168\.1\.20:8888.*EHOSTUNREACH/);
		expect(node).toHaveBeenCalledTimes(1);
		expect(window.fetch).not.toHaveBeenCalled();
	});

	it('keeps the message Unsloth sends and lets a cancellation through', async () => {
		const stream = vi.spyOn(HttpStreamService, 'streamSSE');
		stream.mockRejectedValue(Object.assign(new Error('No model loaded'), { statusCode: 400 }));
		await expect(ask(config)).rejects.toThrow('No model loaded');
		stream.mockRejectedValue(Object.assign(new Error('stop'), { name: 'AbortError' }));
		await expect(ask(config)).rejects.toMatchObject({ name: 'AbortError' });
	});
});

describe('Unsloth models', () => {
	const serve = (data: unknown[]) => vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data }) }) as Response);

	it('lists chat models only, the loaded one first', async () => {
		window.fetch = serve([{ id: 'a', loaded: false }, { id: 'voice', loaded: true, task: 'text-to-speech' }, { id: 'b', loaded: true }]);
		const models = await ModelDiscoveryService.fetchLiveModels('unsloth', 'k', 'http://localhost:8888');
		expect(models.map(m => m.name)).toEqual(['default', 'b', 'a']);
		expect(models.filter(m => m.isLive)).toHaveLength(2);
	});
});
