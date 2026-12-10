import { describe, it, expect, vi, afterEach } from 'vitest';
import { LineSplitter, parseGeminiPayload, parseOpenAIPayload, readLines, sseData } from '../../src/services/streamParsing';
import { LLMService, toGeminiRequest } from '../../src/services/llmService';
import { LLMConfig } from '../../src/models/llm';

function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			chunks.forEach(c => controller.enqueue(c));
			controller.close();
		}
	});
}

describe('stream parsing', () => {
	it('keeps the last line even without a trailing newline', async () => {
		const lines: string[] = [];
		await readLines(streamOf([new TextEncoder().encode('a\nb\nfin sans saut')]), l => { lines.push(l); });
		expect(lines).toEqual(['a', 'b', 'fin sans saut']);
	});

	it('does not break an accented character split across two packets', async () => {
		const bytes = new TextEncoder().encode('Événement\n');
		const lines: string[] = [];
		await readLines(streamOf([bytes.slice(0, 1), bytes.slice(1)]), l => { lines.push(l); });
		expect(lines).toEqual(['Événement']);
	});

	it('splits lines and flushes the rest', () => {
		const s = new LineSplitter();
		expect(s.push('un\ndeu')).toEqual(['un']);
		expect(s.push('x\n')).toEqual(['deux']);
		expect(s.push('reste')).toEqual([]);
		expect(s.flush()).toEqual(['reste']);
	});

	it('reads SSE data lines with or without a space', () => {
		expect(sseData('data: {"a":1}')).toBe('{"a":1}');
		expect(sseData('data:{"a":1}')).toBe('{"a":1}');
		expect(sseData(': commentaire')).toBeNull();
	});

	it('raises errors sent inside the stream', () => {
		expect(() => parseOpenAIPayload('{"error":{"message":"quota dépassé"}}')).toThrow('quota dépassé');
		expect(() => parseGeminiPayload('{"promptFeedback":{"blockReason":"SAFETY"}}')).toThrow('SAFETY');
		expect(parseOpenAIPayload('{"choices":[{"delta":{},"finish_reason":"length"}]}')).toEqual({ text: undefined, finishReason: 'length' });
	});
});

describe('Gemini request', () => {
	const originalFetch = window.fetch;
	afterEach(() => {
		window.fetch = originalFetch;
	});

	it('sends system messages as systemInstruction and merges same-role turns', () => {
		const req = toGeminiRequest([
			{ role: 'system', content: 'Consignes' },
			{ role: 'user', content: 'Q1' },
			{ role: 'user', content: 'Résultats' },
			{ role: 'assistant', content: 'R' }
		]);
		expect(req.systemInstruction).toEqual({ parts: [{ text: 'Consignes' }] });
		expect(req.contents).toEqual([
			{ role: 'user', parts: [{ text: 'Q1' }, { text: 'Résultats' }] },
			{ role: 'model', parts: [{ text: 'R' }] }
		]);
	});

	it('reports a cut answer and keeps the key out of the URL', async () => {
		const chunk = { candidates: [{ content: { parts: [{ text: 'début' }] }, finishReason: 'MAX_TOKENS' }] };
		const fetchMock = vi.fn().mockResolvedValue(new Response(`data: ${JSON.stringify(chunk)}`, { status: 200 }));
		window.fetch = fetchMock as unknown as typeof window.fetch;
		const onStop = vi.fn();
		const config: LLMConfig = { provider: 'gemini', endpoint: '', model: 'gemini-2.5-flash', apiKey: 'secret', onStop };

		const text = await LLMService.generateStreamingResponse([{ role: 'user', content: 'Q' }], config, () => {});

		expect(text).toBe('début');
		expect(onStop).toHaveBeenCalledWith('length');
		expect(fetchMock.mock.calls[0][0]).not.toContain('secret');
		expect(fetchMock.mock.calls[0][1].headers['x-goog-api-key']).toBe('secret');
	});
});
