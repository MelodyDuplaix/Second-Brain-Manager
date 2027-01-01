import { describe, expect, it } from 'vitest';
import {
	ModelCatalog, ModelSettings, PickerState, applyModelChoice, endpointFor, filterModels, modelLabel, normalizeEndpoint, pickerSections, rememberModels, setEndpoint, switchProvider
} from '../../src/services/modelChoice';
import type { ModelOption } from '../../src/services/modelDiscoveryService';
import { NoteActionsService } from '../../src/services/noteActionsService';
import type { LLMProvider } from '../../src/models/llm';

const option = (provider: LLMProvider, name: string): ModelOption => ({ id: name, name, provider, providerName: provider, desc: '', isLive: true });
const settings = (over: Partial<ModelSettings> = {}): ModelSettings => ({
	llmProvider: 'unsloth', llmEndpoint: 'http://192.168.1.20:9000', llmModel: 'unsloth/Qwen3.5-9B-GGUF', ...over
});

describe('switching provider', () => {
	it('keeps the address of a local server for when it comes back', () => {
		const s = settings();
		applyModelChoice(s, { provider: 'openrouter', model: 'a/b' });
		expect(s).toMatchObject({ llmProvider: 'openrouter', llmModel: 'a/b', llmEndpoint: 'https://openrouter.ai/api/v1' });
		expect(endpointFor(s, 'unsloth')).toBe('http://192.168.1.20:9000');
		switchProvider(s, 'unsloth');
		expect(s.llmEndpoint).toBe('http://192.168.1.20:9000');
	});

	it('never gives the active address to another provider', () => {
		expect(endpointFor(settings(), 'openrouter')).toBe('https://openrouter.ai/api/v1');
		expect(endpointFor(settings({ llmProvider: 'gemini', llmEndpoint: 'https://wrong.test' }), 'openai')).toBe('https://api.openai.com/v1');
	});

	it('reads the old lm-studio name as the same provider', () => {
		expect(endpointFor(settings({ llmProvider: 'lm-studio' }), 'lmstudio')).toBe('http://192.168.1.20:9000');
	});

	it('keeps the address when only the model changes', () => {
		const s = settings();
		applyModelChoice(s, { provider: 'unsloth', model: 'default' });
		expect(s.llmEndpoint).toBe('http://192.168.1.20:9000');
	});

	it('uses the address and limits of the provider chosen for one AI action', async () => {
		const plugin = { settings: { ...settings({ llmProvider: 'gemini', llmEndpoint: 'https://g.test', llmEndpoints: { unsloth: 'http://lan:1' } }) }, getSecretApiKey: async () => 'k' };
		const config = await NoteActionsService.getLLMConfig(plugin as never, 'default', 'unsloth');
		expect(config).toMatchObject({ provider: 'unsloth', endpoint: 'http://lan:1', contextWindow: 16384 });
		expect(config.maxOutputTokens).toBeUndefined();
	});
});

describe('address of a local server', () => {
	it('accepts what people type for another device', () => {
		const cases: Array<[string, string]> = [
			['192.168.1.20', 'http://192.168.1.20:8888'],
			[' 192.168.1.20:9000/ ', 'http://192.168.1.20:9000'],
			['192.168.1.20:80', 'http://192.168.1.20'],
			['pc-bureau', 'http://pc-bureau:8888'],
			['localhost:8888', 'http://localhost:8888'],
			['http://192.168.1.20:8888/v1/chat/completions', 'http://192.168.1.20:8888'],
			['https://ia.example.test/v1', 'https://ia.example.test'],
			['https://example.test/unsloth/', 'https://example.test/unsloth'],
			['', 'http://localhost:8888']
		];
		for (const [typed, expected] of cases) expect(normalizeEndpoint('unsloth', typed), typed).toBe(expected);
		expect(normalizeEndpoint('ollama', '192.168.1.20')).toBe('http://192.168.1.20:11434');
		expect(normalizeEndpoint('unsloth', 'pas une adresse')).toBe('pas une adresse');
	});

	it('changes the address of a provider, active or not', () => {
		const s = settings();
		setEndpoint(s, 'ollama', '10.0.0.2');
		expect(s.llmEndpoint).toBe('http://192.168.1.20:9000');
		expect(endpointFor(s, 'ollama')).toBe('http://10.0.0.2:11434');
		setEndpoint(s, 'unsloth', '10.0.0.3');
		expect(s.llmEndpoint).toBe('http://10.0.0.3:8888');
	});
});

describe('recent models', () => {
	it('puts the latest first without duplicates, and keeps the one being left', () => {
		const s = settings();
		applyModelChoice(s, { provider: 'gemini', model: 'g' });
		applyModelChoice(s, { provider: 'unsloth', model: 'unsloth/Qwen3.5-9B-GGUF' });
		expect(s.recentModels?.map(r => r.model)).toEqual(['unsloth/Qwen3.5-9B-GGUF', 'g']);
	});

	it('is limited and survives damaged settings', () => {
		expect(rememberModels(undefined, ...['a', 'b', 'c', 'd', 'e'].map(model => ({ provider: 'openai' as const, model })))).toHaveLength(4);
		expect(rememberModels([null, {}] as never, { provider: 'openai', model: 'a' })).toHaveLength(1);
	});
});

describe('model names and search', () => {
	it('shortens names without the publisher', () => {
		expect(modelLabel({ provider: 'openrouter', model: 'anthropic/claude-3.5-sonnet' })).toBe('claude-3.5-sonnet');
		expect(modelLabel({ provider: 'unsloth', model: 'default' })).toBe('Modèle chargé');
		expect(modelLabel({ provider: 'ollama', model: 'default' })).toBe('default');
	});

	it('matches every word, names that start with the search first', () => {
		const models = ['big-qwen', 'x/qwen3-mini', 'qwen3', 'llama'].map(n => option('openrouter', n));
		expect(filterModels(models, 'qwen').map(m => m.name)).toEqual(['x/qwen3-mini', 'qwen3', 'big-qwen']);
		expect(filterModels(models, 'mini QWEN').map(m => m.name)).toEqual(['x/qwen3-mini']);
		expect(filterModels(models, 'zzz')).toEqual([]);
	});
});

describe('picker content', () => {
	const live = (...models: ModelOption[]): ModelCatalog => ({ status: 'live', models });
	const state = (over: Partial<PickerState> = {}): PickerState => ({
		query: '', provider: 'gemini', current: { provider: 'gemini', model: 'g2' }, showRecent: true,
		recent: [{ provider: 'gemini', model: 'g2' }, { provider: 'unsloth', model: 'qwen' }],
		catalogs: new Map<LLMProvider, ModelCatalog>([
			['gemini', live(option('gemini', 'g1'), option('gemini', 'g2'))],
			['unsloth', live(option('unsloth', 'qwen'), option('unsloth', 'g-local'))]
		]),
		...over
	});
	const summary = (s: PickerState) => pickerSections(s).map(x => [x.kind, x.provider, x.rows.map(r => r.model)]);

	it('opens on the previous model, then the active provider with its model first', () => {
		expect(summary(state())).toEqual([['recent', undefined, ['qwen']], ['provider', 'gemini', ['g2', 'g1']]]);
	});

	it('shows one provider once it is chosen', () => {
		expect(summary(state({ provider: 'unsloth', showRecent: false }))).toEqual([['provider', 'unsloth', ['qwen', 'g-local']]]);
	});

	it('keeps the active model visible when the list does not have it', () => {
		const s = state({ showRecent: false, catalogs: new Map() });
		expect(summary(s)).toEqual([['provider', 'gemini', ['g2']]]);
	});

	it('searches every loaded provider and offers the typed name last', () => {
		expect(summary(state({ query: 'g' }))).toEqual([
			['provider', 'gemini', ['g1', 'g2']],
			['provider', 'unsloth', ['g-local']],
			['custom', undefined, ['g']]
		]);
		expect(summary(state({ query: 'g1' })).some(s => s[0] === 'custom')).toBe(false);
	});

	it('cuts very long lists and says how many are left', () => {
		const many = Array.from({ length: 300 }, (_, i) => option('openrouter', `m${i}`));
		const [section] = pickerSections(state({ provider: 'openrouter', showRecent: false, catalogs: new Map([['openrouter', live(...many)]]) }));
		expect(section.rows).toHaveLength(80);
		expect(section.hidden).toBe(220);
	});
});
