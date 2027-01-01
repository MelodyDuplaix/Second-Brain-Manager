import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TFile } from 'obsidian';
import { AgentMode, AgentOrchestrator, recentHistory, withContext } from '../../src/services/agentOrchestrator';
import { planningContext, planningInstructions } from '../../src/services/dayPlannerPrompt';
import { LLMService } from '../../src/services/llmService';
import { ToolRegistry } from '../../src/services/toolRegistry';
import { DEFAULT_SETTINGS, SecondBrainSettings } from '../../src/main';
import type { ChatMessage } from '../../src/models/llm';

const file = (path: string, mtime = 1) => Object.assign(new TFile(), { path, name: path.split('/').pop(), extension: 'md', basename: path.split('/').pop()!.replace(/\.md$/, ''), stat: { mtime, ctime: 0, size: 1 } });

/** Messages envoyés au modèle pour une question, dans un coffre donné. */
async function sent(over: Partial<SecondBrainSettings>, paths: string[], question: string, mode?: AgentMode, history: ChatMessage[] = [], attached: Array<{ path: string; title: string; content: string }> = []): Promise<ChatMessage[]> {
	const files = paths.map(p => file(p));
	const app = {
		vault: { getAllLoadedFiles: () => files, getMarkdownFiles: () => files, getAbstractFileByPath: () => null },
		metadataCache: { getFileCache: () => null },
		workspace: { getActiveFile: () => files[0] ?? null }
	};
	let messages: ChatMessage[] = [];
	vi.spyOn(LLMService, 'generateStreamingResponse').mockImplementation(async (m, _c, onChunk) => {
		messages = m.map(x => ({ ...x }));
		onChunk('ok', 'ok');
		return 'ok';
	});
	const agent = new AgentOrchestrator(app as never, { ...DEFAULT_SETTINGS, ...over });
	await agent.executeAgentLoop([...history, { role: 'user', content: question }], {} as never, attached, () => undefined, () => undefined, files[0] ?? null, mode);
	return messages;
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 11, 30, 9, 0)); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('what is sent to the model', () => {
	const plan = (now: number, weekday: string) => ({ weekday, now, blocks: [], busy: [], plan: [], removed: [], meals: [], doneToday: [], assumed: [], tasks: [], fresh: false, noWeek: false, instructions: '' });
	const mode = (now: number, weekday: string) => ({ instructions: planningInstructions('## Lundi\n- 08:00 Lever', 'Court'), context: planningContext(plan(now, weekday)), tools: {} }) as unknown as AgentMode;

	it('starts with the same instructions whatever the day, the note, the vault or the plan', async () => {
		const first = await sent({ energyLevel: 2 }, ['Jardin/Semis.md'], 'Bonjour', mode(540, 'mercredi'));
		vi.setSystemTime(new Date(2027, 0, 4, 18, 0));
		const second = await sent({ energyLevel: 9 }, ['Projets/Site.md', 'Contacts/Claire.md'], 'Et demain ?', mode(1080, 'lundi'), [], [{ path: 'Projets/Site.md', title: 'Site', content: 'Texte joint' }]);
		expect(second[0].content).toBe(first[0].content);
		expect(first[0].content).toContain('## Lundi\n- 08:00 Lever');
	});

	it('puts the moment, the vault and the attached notes with the request', async () => {
		const [system, last] = await sent({ energyLevel: 2 }, ['Projets/Site.md'], 'Que faire ?', mode(540, 'mercredi'), [], [{ path: 'Projets/Site.md', title: 'Site', content: 'Texte joint' }]);
		for (const piece of ['2026-12-30', 'Mode Économie', 'Note ouverte dans l\'éditeur : "Projets/Site.md"', 'Notes de projet, les plus récentes : Site', 'Texte joint', 'Nous sommes mercredi, il est 09:00']) {
			expect(last.content).toContain(piece);
			expect(system.content).not.toContain(piece);
		}
		expect(last.content).toMatch(/\[Message de l'utilisateur\]\nQue faire \?$/);
	});

	it('never sends the name of a protected open note', async () => {
		const messages = await sent({ excludedFolders: 'Privé' }, ['Privé/Secret.md'], 'Bonjour');
		expect(JSON.stringify(messages)).not.toContain('Secret');
	});

	it('stays short enough for a local model', async () => {
		const [system] = await sent({}, [], 'Bonjour');
		expect(system.content.length).toBeLessThan(15000);
	});

	it('names no folder of its own', async () => {
		const [system] = await sent({ inboxFolder: 'À classer', dailyNotesFolder: 'Carnet' }, [], 'Bonjour');
		expect(system.content).not.toMatch(/\d\d - |Notes? en vrac/);
	});

	it('only speaks of the calendar when it is connected', async () => {
		const [off] = await sent({ googleRefreshToken: '' }, [], 'Bonjour');
		const [on] = await sent({ googleRefreshToken: 'x' }, [], 'Bonjour');
		expect(off.content).not.toContain('search_calendar_events');
		expect(on.content).toContain('- search_calendar_events : ');
		expect(on.content).not.toContain('get_calendar_events');
	});
});

describe('tool list', () => {
	it('names every parameter and marks the required ones', () => {
		const doc = ToolRegistry.getSystemPromptToolDocumentation();
		for (const t of ToolRegistry.getToolDefinitions().filter(x => x.name !== 'get_calendar_events')) {
			const line = doc.split('\n').find(l => l.startsWith(`- ${t.name} : `));
			expect(line, t.name).toBeDefined();
			for (const p of Object.keys(t.parameters.properties)) expect(line).toContain(t.parameters.required.includes(p) ? `${p}*` : p);
		}
	});
});

describe('conversation window', () => {
	const talk = (n: number): ChatMessage[] => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: String(i) }));

	it('keeps the same start for several messages, and begins with the user', () => {
		expect(recentHistory(talk(9))).toHaveLength(9);
		expect([11, 13, 15, 17].map(n => recentHistory(talk(n))[0].content)).toEqual(['4', '4', '8', '8']);
		for (let n = 1; n < 40; n += 2) {
			const kept = recentHistory(talk(n));
			expect(kept.length).toBeLessThanOrEqual(10);
			expect(kept.length).toBeGreaterThanOrEqual(Math.min(n, 7));
			expect(kept[0].role).toBe('user');
			expect(kept.at(-1)?.content).toBe(String(n - 1));
		}
	});

	it('marks the request once, and leaves the history untouched', () => {
		const shown = '[Affiché par le programme après ton appel]\nplan\n\n[Message de l\'utilisateur]\nok';
		const messages = talk(3);
		expect(withContext([...messages.slice(0, 2), { role: 'user', content: shown }], 'C')[2].content.match(/\[Message de l'utilisateur\]/g)).toHaveLength(1);
		expect(withContext(messages, 'C')[0]).toBe(messages[0]);
		expect(messages[2].content).toBe('2');
		expect(withContext(messages, '')).toBe(messages);
	});
});
