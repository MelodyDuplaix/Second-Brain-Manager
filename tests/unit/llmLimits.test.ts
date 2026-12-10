import { describe, it, expect, vi, afterEach } from 'vitest';
import {
	MIN_CONTEXT_WINDOW,
	allocateBudget,
	autoLimits,
	compactForModel,
	cutIndex,
	llmLimits,
	noteCharBudget,
	truncateText
} from '../../src/services/llmLimits';
import { LLMService, geminiMaxOutputTokens } from '../../src/services/llmService';
import { HttpStreamService } from '../../src/services/httpStreamService';
import { VaultContextService } from '../../src/services/vaultContextService';
import { DEFAULT_SETTINGS } from '../../src/main';
import { ChatMessage, LLMConfig } from '../../src/models/llm';
import { TFile } from '../mocks/obsidian';

describe('llmLimits', () => {
	it('picks provider defaults in auto mode', () => {
		expect(llmLimits({ llmProvider: 'gemini' })).toEqual({ contextWindow: 1_000_000, maxOutputTokens: 65536 });
		expect(llmLimits({ llmProvider: 'openai', llmContextWindow: 0, llmMaxOutputTokens: 0 })).toEqual({ contextWindow: 128_000, maxOutputTokens: 16384 });
		// OpenRouter et les serveurs locaux gardent leur propre plafond de réponse
		expect(llmLimits({ llmProvider: 'openrouter' })).toEqual({ contextWindow: 128_000 });
		expect(llmLimits({ llmProvider: 'ollama' })).toEqual({ contextWindow: 16384 });
		expect(autoLimits('infomaniak')).toEqual({ contextWindow: 32768, maxOutputTokens: 8192 });
	});

	it('keeps user values, clamped, the answer never above half the window', () => {
		expect(llmLimits({ llmProvider: 'gemini', llmContextWindow: 10 }).contextWindow).toBe(MIN_CONTEXT_WINDOW);
		expect(llmLimits({ llmProvider: 'openai', llmContextWindow: 8192, llmMaxOutputTokens: 100000 }).maxOutputTokens).toBe(4096);
		expect(llmLimits({ llmProvider: 'openrouter', llmMaxOutputTokens: 3000 }).maxOutputTokens).toBe(3000);
	});

	it('grows the note budget with the context window', () => {
		const small = noteCharBudget({ llmContextWindow: 8192, llmMaxOutputTokens: 2048 });
		const large = noteCharBudget({ llmContextWindow: 200000, llmMaxOutputTokens: 8192 });
		expect(small).toBeGreaterThanOrEqual(6000);
		expect(large).toBeGreaterThan(500000);
		// Gemini en auto : une note de 55 000 caractères tient largement
		expect(noteCharBudget({ ...DEFAULT_SETTINGS, llmProvider: 'gemini' }, 0.35)).toBeGreaterThan(500000);
		// Ollama en auto : toujours plus que les anciennes limites fixes (4 000 à 6 000 caractères)
		expect(noteCharBudget({ llmProvider: 'ollama' }, 0.35)).toBeGreaterThan(6000);
	});

	it('removes table alignment padding without losing content', () => {
		const table = [
			'Avant',
			'| nom      | source            |',
			'| -------- | :---------------: |',
			'| Vidéo A  | https://exemple.fr |',
			'Après | pas un tableau'
		].join('\n');
		expect(compactForModel(table)).toBe([
			'Avant',
			'| nom | source |',
			'|---|:---:|',
			'| Vidéo A | https://exemple.fr |',
			'Après | pas un tableau'
		].join('\n'));
		expect(compactForModel('sans tableau')).toBe('sans tableau');
	});

	it('keeps short texts whole and gives the rest to long ones', () => {
		expect(allocateBudget([100, 5000, 50000], 10000)).toEqual([100, 4950, 4950]);
		expect(allocateBudget([100, 200], 10000)).toEqual([100, 200]);
		expect(allocateBudget([], 10000)).toEqual([]);
	});

	it('cuts at a line break when one is close, and reports where', () => {
		const text = `${'a'.repeat(90)}\n${'b'.repeat(50)}`;
		expect(cutIndex(text, 100)).toBe(91);
		expect(cutIndex('x'.repeat(200), 100)).toBe(100);
		expect(cutIndex('court', 100)).toBe(5);
		expect(truncateText(text, 100, cut => `[suite à ${cut}]`)).toBe(`${'a'.repeat(90)}\n[suite à 91]`);
		expect(truncateText('court', 100)).toBe('court');
	});
});

describe('VaultContextService.readNote paging', () => {
	it('returns the whole note across pages, without losing the end', async () => {
		const lines = Array.from({ length: 250 }, (_, i) => `Ligne ${i} : ${'contenu '.repeat(5)}`);
		const full = lines.join('\n');
		const file = new TFile();
		file.path = 'Notes/Longue.md';
		file.basename = 'Longue';
		const app: any = {
			vault: {
				getMarkdownFiles: () => [file],
				getAllLoadedFiles: () => [file],
				read: async () => full,
				cachedRead: async () => full,
				getFileByPath: (p: string) => (p === file.path ? file : null),
				getAbstractFileByPath: (p: string) => (p === file.path ? file : null)
			},
			metadataCache: { getFileCache: () => null, getFirstLinkpathDest: () => null },
			workspace: { getActiveFile: () => null }
		};
		const ctx = new VaultContextService(app, { ...DEFAULT_SETTINGS });

		let offset = 0;
		let rebuilt = '';
		let pages = 0;
		for (;;) {
			const page = await ctx.readNote('Notes/Longue.md', 3000, offset);
			expect(page).not.toBeNull();
			pages++;
			expect(page!.totalLength).toBe(full.length);
			if (!page!.truncated) {
				rebuilt += page!.content;
				break;
			}
			expect(page!.content).toContain(`offset ${page!.nextOffset}`);
			rebuilt += full.slice(offset, page!.nextOffset);
			offset = page!.nextOffset!;
		}
		expect(pages).toBeGreaterThan(1);
		expect(rebuilt).toBe(full);

		// Avec le budget par défaut, une note de cette taille tient en une seule page
		const whole = await ctx.readNote('Notes/Longue.md');
		expect(whole!.truncated).toBe(false);
		expect(whole!.content).toBe(full);
	});
});

describe('LLMService length parameters', () => {
	const messages: ChatMessage[] = [{ role: 'user', content: 'Bonjour' }];
	const originalFetch = window.fetch;

	afterEach(() => {
		window.fetch = originalFetch;
		vi.restoreAllMocks();
	});

	function mockFetch(body: string) {
		const fetchMock = vi.fn().mockResolvedValue(new Response(body, { status: 200 }));
		window.fetch = fetchMock as unknown as typeof window.fetch;
		return fetchMock;
	}

	function sentBody(fetchMock: ReturnType<typeof vi.fn>): any {
		return JSON.parse(fetchMock.mock.calls[0][1].body);
	}

	it('asks Gemini for a long answer with thinking room, and keeps every text part', async () => {
		const chunk = {
			candidates: [{
				content: { parts: [{ text: 'réflexion', thought: true }, { text: 'Première partie, ' }, { text: 'seconde partie.' }] }
			}]
		};
		const fetchMock = mockFetch(`data: ${JSON.stringify(chunk)}\n\n`);
		const config: LLMConfig = { provider: 'gemini', endpoint: '', model: 'gemini-2.5-flash', apiKey: 'k', maxOutputTokens: 8192 };

		const text = await LLMService.generateStreamingResponse(messages, config, () => {});

		expect(text).toBe('Première partie, seconde partie.');
		expect(sentBody(fetchMock).generationConfig).toMatchObject({ maxOutputTokens: 8192 + 24576 });
	});

	it('caps the Gemini output of models without thinking', () => {
		expect(geminiMaxOutputTokens('gemini-1.5-flash', 20000)).toBe(8192);
		expect(geminiMaxOutputTokens('gemini-2.5-pro', 60000)).toBe(65536);
	});

	it('opens the Ollama context window with num_ctx', async () => {
		const fetchMock = mockFetch(`${JSON.stringify({ message: { content: 'ok' }, done: true })}\n`);
		const config: LLMConfig = { provider: 'ollama', endpoint: 'http://localhost:11434', model: 'qwen3', contextWindow: 32768, maxOutputTokens: 8192 };

		await LLMService.generateStreamingResponse(messages, config, () => {});

		expect(sentBody(fetchMock).options).toMatchObject({ num_ctx: 32768 });
	});

	it('uses max_completion_tokens on api.openai.com and max_tokens on compatible servers', async () => {
		const sse = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n';
		let fetchMock = mockFetch(sse);
		await LLMService.generateStreamingResponse(messages, { provider: 'openai', endpoint: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: 'k', maxOutputTokens: 4000 }, () => {});
		expect(sentBody(fetchMock)).toMatchObject({ max_completion_tokens: 4000 });
		expect(sentBody(fetchMock).max_tokens).toBeUndefined();

		fetchMock = mockFetch(sse);
		await LLMService.generateStreamingResponse(messages, { provider: 'openai', endpoint: 'https://proxy.example.com/v1', model: 'x', apiKey: 'k', maxOutputTokens: 4000 }, () => {});
		expect(sentBody(fetchMock)).toMatchObject({ max_tokens: 4000 });

		fetchMock = mockFetch(sse);
		await LLMService.generateStreamingResponse(messages, { provider: 'openrouter', endpoint: '', model: 'x', apiKey: 'k', maxOutputTokens: 4000 }, () => {});
		expect(sentBody(fetchMock)).toMatchObject({ max_tokens: 4000 });
	});

	it('sends max_tokens to Infomaniak, and nothing when no limit is set', async () => {
		const spy = vi.spyOn(HttpStreamService, 'streamSSE').mockResolvedValue('ok');
		const base: LLMConfig = { provider: 'infomaniak', endpoint: '', model: 'qwen3', productId: '1', apiKey: 'k' };

		await LLMService.generateStreamingResponse(messages, { ...base, maxOutputTokens: 6000 }, () => {});
		expect(JSON.parse(spy.mock.calls[0][0].body as string).max_tokens).toBe(6000);

		await LLMService.generateStreamingResponse(messages, base, () => {});
		expect(JSON.parse(spy.mock.calls[1][0].body as string).max_tokens).toBeUndefined();
	});
});
