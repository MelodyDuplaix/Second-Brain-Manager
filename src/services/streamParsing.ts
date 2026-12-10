/**
 * Lecture des flux de réponse des fournisseurs (SSE et NDJSON) : découpage en lignes sans perte
 * du dernier fragment, et lecture des fragments OpenAI, Gemini et Ollama, erreurs comprises.
 */

/** Découpe un texte reçu par morceaux en lignes complètes ; `flush` rend la dernière ligne sans fin de ligne. */
export class LineSplitter {
	private buffer = '';

	push(text: string): string[] {
		this.buffer += text;
		const lines = this.buffer.split('\n');
		this.buffer = lines.pop() ?? '';
		return lines;
	}

	flush(): string[] {
		const rest = this.buffer;
		this.buffer = '';
		return rest.trim() ? [rest] : [];
	}
}

/** Charge utile d'une ligne SSE `data:` (espace facultatif), null pour les autres lignes. */
export function sseData(line: string): string | null {
	const m = /^data:\s?(.*)$/.exec(line.trim());
	return m ? m[1].trim() : null;
}

/** Erreur signalée par le fournisseur au milieu du flux (quota, modèle indisponible, contenu bloqué…). */
export class StreamError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'StreamError';
	}
}

export interface StreamPiece {
	text?: string;
	/** Fin de génération signalée par le fournisseur (stop, length, MAX_TOKENS…). */
	finishReason?: string;
}

function errorMessage(err: unknown): string {
	if (typeof err === 'string') return err;
	if (err && typeof err === 'object') {
		const e = err as { message?: unknown; status?: unknown; code?: unknown };
		if (typeof e.message === 'string' && e.message) return e.message;
		if (typeof e.status === 'string') return e.status;
	}
	return JSON.stringify(err);
}

function tryParse(payload: string): Record<string, unknown> | null {
	try {
		const parsed: unknown = JSON.parse(payload);
		return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
	} catch {
		return null;
	}
}

/** Fragment d'une API compatible OpenAI (OpenAI, OpenRouter, Infomaniak, LM Studio). */
export function parseOpenAIPayload(payload: string): StreamPiece | null {
	if (!payload || payload === '[DONE]') return null;
	const parsed = tryParse(payload);
	if (!parsed) return null;
	if (parsed.error) throw new StreamError(errorMessage(parsed.error));
	const choice = (parsed.choices as Array<{ delta?: { content?: unknown }; message?: { content?: unknown }; text?: unknown; finish_reason?: unknown }> | undefined)?.[0];
	if (!choice) return null;
	const raw = choice.delta?.content ?? choice.message?.content ?? choice.text;
	return {
		text: typeof raw === 'string' ? raw : undefined,
		finishReason: typeof choice.finish_reason === 'string' ? choice.finish_reason : undefined
	};
}

const GEMINI_BLOCKED = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'OTHER']);

/** Fragment Gemini : toutes les parties de texte, hors réflexion interne. */
export function parseGeminiPayload(payload: string): StreamPiece | null {
	const parsed = tryParse(payload);
	if (!parsed) return null;
	if (parsed.error) throw new StreamError(errorMessage(parsed.error));
	const feedback = parsed.promptFeedback as { blockReason?: string } | undefined;
	if (feedback?.blockReason) throw new StreamError(`demande bloquée par Gemini (${feedback.blockReason})`);
	const candidate = (parsed.candidates as Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> }; finishReason?: string }> | undefined)?.[0];
	if (!candidate) return null;
	const text = (candidate.content?.parts ?? []).filter(p => !p.thought && p.text).map(p => p.text).join('');
	return { text: text || undefined, finishReason: candidate.finishReason };
}

/** Fragment Ollama (NDJSON de /api/chat). */
export function parseOllamaLine(line: string): StreamPiece | null {
	const parsed = tryParse(line.trim());
	if (!parsed) return null;
	if (parsed.error) throw new StreamError(errorMessage(parsed.error));
	const message = parsed.message as { content?: unknown } | undefined;
	return {
		text: typeof message?.content === 'string' ? message.content : undefined,
		finishReason: typeof parsed.done_reason === 'string' ? parsed.done_reason : undefined
	};
}

/** Vrai si la génération s'est arrêtée faute de place (limite de longueur). */
export function isLengthStop(reason?: string): boolean {
	return reason === 'length' || reason === 'MAX_TOKENS';
}

/** Vrai si Gemini a interrompu la réponse pour une raison de contenu. */
export function isBlockedStop(reason?: string): boolean {
	return !!reason && GEMINI_BLOCKED.has(reason);
}

/**
 * Lit un flux d'octets ligne par ligne (UTF-8 décodé sans casser les caractères accentués)
 * et passe chaque ligne à `onLine` ; renvoyer true arrête la lecture.
 */
export async function readLines(body: ReadableStream<Uint8Array>, onLine: (line: string) => boolean | void): Promise<void> {
	const reader = body.getReader();
	const decoder = new TextDecoder('utf-8');
	const splitter = new LineSplitter();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			const lines = done ? [...splitter.push(decoder.decode()), ...splitter.flush()] : splitter.push(decoder.decode(value, { stream: true }));
			for (const line of lines) {
				if (onLine(line) === true) return;
			}
			if (done) return;
		}
	} finally {
		reader.releaseLock();
	}
}
