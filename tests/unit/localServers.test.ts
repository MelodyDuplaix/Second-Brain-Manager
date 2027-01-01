import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	ModelSettings, addServer, applyModelChoice, buttonLabel, endpointFor, pickerSections, providersOf, removeServer, renameServer, setEndpoint
} from '../../src/services/modelChoice';
import { secretProviders } from '../../src/modals/secretsManagementModal';
import { NoteActionsService } from '../../src/services/noteActionsService';
import { LLMService } from '../../src/services/llmService';
import { HttpStreamService } from '../../src/services/httpStreamService';
import { ModelDiscoveryService } from '../../src/services/modelDiscoveryService';
import SecondBrainPlugin from '../../src/main';
import { autoLimits } from '../../src/services/llmLimits';

afterEach(() => vi.restoreAllMocks());

/** Deux ordinateurs avec Unsloth : celui d'origine, et « Salon » à une autre adresse. */
function twoComputers(): ModelSettings & { unslothSecretId?: string } {
	const s: ModelSettings & { unslothSecretId?: string } = { llmProvider: 'unsloth', llmEndpoint: 'http://localhost:8888', llmModel: 'default', unslothSecretId: 'key-a' };
	const id = addServer(s, 'unsloth');
	expect(id).toBe('unsloth:2');
	renameServer(s, id, 'Salon');
	setEndpoint(s, id, '192.168.1.30');
	s.localServers = s.localServers?.map(x => ({ ...x, secretId: 'key-b' }));
	return s;
}
const pluginWith = (settings: unknown) => {
	const plugin = Object.create(SecondBrainPlugin.prototype) as SecondBrainPlugin;
	Object.assign(plugin, { settings, app: { secretStorage: { getSecret: (id: string) => ({ 'key-a': 'sk-a', 'key-b': 'sk-b' })[id] ?? null } } });
	return plugin;
};

describe('two computers running Unsloth', () => {
	it('each keep their own address and key when switching back and forth', async () => {
		const s = twoComputers();
		const plugin = pluginWith(s);
		const seen: unknown[] = [];
		for (const provider of ['unsloth:2', 'unsloth', 'unsloth:2'] as const) {
			applyModelChoice(s, { provider, model: 'default' });
			seen.push([s.llmEndpoint, await plugin.getSecretApiKey(s.llmProvider)]);
		}
		expect(seen).toEqual([['http://192.168.1.30:8888', 'sk-b'], ['http://localhost:8888', 'sk-a'], ['http://192.168.1.30:8888', 'sk-b']]);
		expect(s.recentModels).toEqual([{ provider: 'unsloth:2', model: 'default' }, { provider: 'unsloth', model: 'default' }]);
	});

	it('are both called the Unsloth way, never with the key of the other', async () => {
		const s = twoComputers();
		const stream = vi.spyOn(HttpStreamService, 'streamSSE').mockResolvedValue('ok');
		const config = await NoteActionsService.getLLMConfig(pluginWith(s), 'default', 'unsloth:2');
		expect(config.contextWindow).toBe(16384);
		await LLMService.generateStreamingResponse([{ role: 'user', content: 'Bonjour' }], config, () => undefined);
		expect(stream.mock.calls[0][0]).toMatchObject({ url: 'http://192.168.1.30:8888/v1/chat/completions', headers: { Authorization: 'Bearer sk-b' } });
		s.localServers = [{ id: 'unsloth:2' }];
		expect(await pluginWith(s).getSecretApiKey('unsloth:2')).toBeUndefined();
		expect(autoLimits('unsloth:2')).toEqual(autoLimits('unsloth'));
		expect(ModelDiscoveryService.getFallbackForProvider('unsloth:2').map(m => m.name)).toEqual(['default']);
	});

	it('can be told apart in the picker, on the button and among the keys', () => {
		const s = twoComputers();
		expect(providersOf(s).filter(p => p.local).map(p => [p.id, p.name])).toEqual([['unsloth', 'Unsloth'], ['unsloth:2', 'Salon'], ['ollama', 'Ollama'], ['lmstudio', 'LM Studio']]);
		expect(buttonLabel({ provider: 'unsloth:2', model: 'default' }, s)).toBe('Salon');
		expect(buttonLabel({ provider: 'unsloth:2', model: 'unsloth/Qwen3.5-9B' }, s)).toBe('Salon · Qwen3.5-9B');
		expect(buttonLabel({ provider: 'unsloth', model: 'default' }, {})).toBe('Modèle chargé');
		const sections = pickerSections({
			query: '', provider: 'unsloth', current: { provider: 'unsloth', model: 'default' }, recent: [{ provider: 'unsloth:2', model: 'default' }],
			showRecent: true, catalogs: new Map(), providers: providersOf(s)
		});
		expect(sections[0]).toMatchObject({ kind: 'recent', rows: [{ provider: 'unsloth:2', desc: 'Salon' }] });

		const keys = secretProviders(pluginWith(s)).filter(p => p.id.startsWith('unsloth'));
		expect(keys.map(k => [k.name, k.getSecretId(pluginWith(s)), k.defaultSecretId])).toEqual([['Unsloth', 'key-a', 'unsloth-api-key'], ['Salon', 'key-b', 'unsloth-api-key-2']]);
		keys[1].setSecretId(pluginWith(s), 'key-c');
		expect([s.unslothSecretId, s.localServers?.[0].secretId]).toEqual(['key-a', 'key-c']);
	});

	it('go back to the first one when the active one is removed', () => {
		const s = twoComputers();
		applyModelChoice(s, { provider: 'unsloth:2', model: 'big-model' });
		removeServer(s, 'unsloth:2');
		expect(s).toMatchObject({ llmProvider: 'unsloth', llmEndpoint: 'http://localhost:8888', llmModel: 'default', localServers: [], recentModels: [{ provider: 'unsloth', model: 'default' }] });
		expect(endpointFor(s, addServer(s, 'unsloth'))).toBe('http://localhost:8888');
	});
});
