import { t } from '../i18n';
import { toError } from '../utils/text';
import { desktopRequire } from '../utils/desktopRequire';
import { Platform, requestUrl } from 'obsidian';
import { LineSplitter, parseOpenAIPayload, readLines, sseData } from './streamParsing';

/** Temps laissé à un serveur local pour accepter la connexion ; la réponse, elle, peut prendre son temps. */
const CONNECT_TIMEOUT_MS = 6000;

export interface HttpStreamOptions {
	url: string;
	method?: 'POST' | 'GET';
	headers: Record<string, string>;
	body?: string;
	signal?: AbortSignal;
	onChunk: (chunk: string, fullText: string) => void;
	/** Raison de fin de génération signalée par le serveur (stop, length…). */
	onFinish?: (reason?: string) => void;
	/** Serveur local : sur ordinateur, un échec de connexion est définitif (les replis passeraient par la même adresse) */
	direct?: boolean;
}

/**
 * Traite une ligne SSE compatible OpenAI ; renvoie true à la fin du flux ([DONE]).
 * Une erreur envoyée dans le flux est levée (StreamError).
 */
function handleSseLine(line: string, state: { fullText: string }, options: HttpStreamOptions): boolean {
	const payload = sseData(line);
	if (payload === null) return false;
	if (payload === '[DONE]') return true;
	const piece = parseOpenAIPayload(payload);
	if (!piece) return false;
	if (piece.text) {
		state.fullText += piece.text;
		options.onChunk(piece.text, state.fullText);
	}
	if (piece.finishReason) options.onFinish?.(piece.finishReason);
	return false;
}

function isAbort(err: unknown, signal?: AbortSignal): boolean {
	return !!signal?.aborted || (err instanceof Error && err.name === 'AbortError');
}

/**
 * Service de streaming HTTP / SSE haute performance et résilient pour Obsidian.
 * - Utilise nativement Node.js `https` avec pool de connexions Keep-Alive pour réutiliser
 *   les sessions TLS et réduire la latence Time to First Token (TTFT) de ~150-300ms.
 * - Désactive l'algorithme de Nagle (`setNoDelay`) pour un streaming immédiat des chunks.
 * - Contourne les restrictions CORS Chromium (`app://obsidian.md`) sur Desktop.
 * - Utilise `requestUrl` comme fallback universel sur Mobile / Web.
 */
export class HttpStreamService {
	private static persistentHttpsAgent: unknown = null;
	private static persistentHttpAgent: unknown = null;

	private static getAgent(isHttps: boolean): unknown {
		try {
			if (isHttps) {
				if (!this.persistentHttpsAgent) {
					const https = desktopRequire<{ Agent: new (opts: Record<string, unknown>) => unknown }>('https');
					this.persistentHttpsAgent = new https.Agent({
						keepAlive: true,
						keepAliveMsecs: 60000,
						maxSockets: 10,
						maxFreeSockets: 5,
						timeout: 60000
					});
				}
				return this.persistentHttpsAgent;
			} else {
				if (!this.persistentHttpAgent) {
					const http = desktopRequire<{ Agent: new (opts: Record<string, unknown>) => unknown }>('http');
					this.persistentHttpAgent = new http.Agent({
						keepAlive: true,
						keepAliveMsecs: 60000,
						maxSockets: 10,
						maxFreeSockets: 5,
						timeout: 60000
					});
				}
				return this.persistentHttpAgent;
			}
		} catch {
			return undefined;
		}
	}

	public static async streamSSE(options: HttpStreamOptions): Promise<string> {
		const method = options.method || 'POST';
		const { url, headers, body, signal } = options;

		// 1. Priorité 1 : Stream natif Node.js (Desktop / Electron) avec Keep-Alive -> 0 CORS, latence minimale
		const hasNodeRequire = typeof window !== 'undefined' && typeof (window as unknown as { require?: (mod: string) => unknown }).require === 'function';
		const hasGlobalRequire = typeof require === 'function';

		// Modules Node : application de bureau seulement (sur mobile, requestUrl plus bas)
		if (Platform.isDesktopApp && (hasNodeRequire || hasGlobalRequire)) {
			try {
				return await this.streamViaNode({ ...options, method });
			} catch (nodeErr: unknown) {
				if (isAbort(nodeErr, signal) || (nodeErr instanceof Error && nodeErr.name === 'StreamError')) throw nodeErr;
				const isHttpError = nodeErr && typeof nodeErr === 'object' && 'isHttpError' in nodeErr;
				// Si le serveur distant a retourné un code d'erreur HTTP explicite (ex: 400 validation, 401 auth), propager directement
				if (isHttpError || options.direct) {
					throw nodeErr;
				}
				console.warn('[HttpStreamService] streamViaNode a échoué (module/réseau), repli sur fetch/requestUrl :', nodeErr);
			}
		}

		// 2. Priorité 2 : Essai standard via window.fetch (si CORS supporté par le serveur)
		try {
			const fetchRes = await window.fetch(url, {
				method,
				headers,
				body,
				signal
			});

			if (fetchRes.ok && fetchRes.body) {
				const state = { fullText: '' };
				await readLines(fetchRes.body, line => handleSseLine(line, state, options));
				if (state.fullText.length > 0) {
					return state.fullText;
				}
			}
		} catch (fetchErr: unknown) {
			// Annulation demandée, ou erreur envoyée par le serveur dans le flux : pas de nouvelle requête de repli
			if (isAbort(fetchErr, signal) || (fetchErr instanceof Error && fetchErr.name === 'StreamError')) throw fetchErr;
			console.warn('[HttpStreamService] fetch a rencontré une restriction CORS ou réseau, repli sur requestUrl :', fetchErr);
		}

		// 3. Fallback universel : requestUrl d'Obsidian (contourne CORS à 100% sur mobile et desktop)
		return await this.fallbackViaRequestUrl({ ...options, method });
	}

	private static streamViaNode(options: HttpStreamOptions & { method: string }): Promise<string> {
		return new Promise((resolve, reject) => {
			const { url, method, headers, body, signal } = options;
			const parsedUrl = new URL(url);

			const isHttps = parsedUrl.protocol === 'https:';
			const httpModule: {
				request: (opts: Record<string, unknown>, cb: (res: {
					statusCode: number;
					on: (event: string, cb: (data?: unknown) => void) => void;
					setEncoding?: (encoding: string) => void;
				}) => void) => {
					on: (event: string, cb: (data?: unknown) => void) => void;
					write: (chunk: string) => void;
					end: () => void;
					destroy: (err?: Error) => void;
				};
			} = desktopRequire(isHttps ? 'https' : 'http');

			const reqHeaders = {
				...headers,
				'Content-Length': body ? String(new TextEncoder().encode(body).length) : '0'
			};

			const agent = this.getAgent(isHttps);
			const reqOptions = {
				hostname: parsedUrl.hostname,
				port: parsedUrl.port ? Number(parsedUrl.port) : (isHttps ? 443 : 80),
				path: `${parsedUrl.pathname}${parsedUrl.search}`,
				method,
				headers: reqHeaders,
				...(agent ? { agent } : {})
			};

			const req = httpModule.request(reqOptions, (res) => {
				if (res.statusCode < 200 || res.statusCode >= 300) {
					let errorBody = '';
					res.on('data', (d: unknown) => {
						errorBody += String(d);
					});
					res.on('end', () => {
						let detail = errorBody;
						try {
							const parsed = JSON.parse(errorBody) as {
								error?: { message?: string; description?: string };
								message?: string;
							};
							detail = parsed.error?.message || parsed.error?.description || parsed.message || errorBody;
						} catch {
							// garder errorBody brut
						}
						const err = new Error(t('http.apiError', { status: res.statusCode ?? 0, detail }));
						Object.assign(err, { isHttpError: true, statusCode: res.statusCode });
						reject(toError(err));
					});
					return;
				}

				// Décodage UTF-8 par Node : un caractère accentué coupé entre deux paquets reste intact
				res.setEncoding?.('utf8');
				const state = { fullText: '' };
				const splitter = new LineSplitter();
				let finished = false;
				const consume = (lines: string[]) => {
					for (const line of lines) {
						if (finished) return;
						try {
							finished = handleSseLine(line, state, options);
						} catch (err) {
							finished = true;
							reject(toError(err));
							return;
						}
					}
				};

				res.on('data', (chunk: unknown) => consume(splitter.push(String(chunk))));

				res.on('end', () => {
					consume(splitter.flush());
					resolve(state.fullText);
				});

				res.on('error', (err: unknown) => {
					reject(toError(err));
				});
			});

			// Optimisation de bas niveau sur le socket : désactiver Nagle et maintenir le Keep-Alive
			req.on('socket', (socket: unknown) => {
				if (socket && typeof socket === 'object') {
					const s = socket as { setNoDelay?: (noDelay: boolean) => void; setKeepAlive?: (enable: boolean, initialDelay: number) => void };
					if (typeof s.setNoDelay === 'function') s.setNoDelay(true);
					if (typeof s.setKeepAlive === 'function') s.setKeepAlive(true, 60000);
				}
				if (options.direct) this.limitConnectTime(socket, req);
			});

			req.on('error', (err: unknown) => {
				reject(toError(err));
			});

			if (signal) {
				signal.addEventListener('abort', () => {
					req.destroy();
					const abortErr = new Error(t('http.cancelled'));
					abortErr.name = 'AbortError';
					reject(abortErr);
				});
			}

			if (body) {
				req.write(body);
			}
			req.end();
		});
	}

	/** Appareil éteint ou mauvaise adresse : sans limite, le système attend plus de 20 secondes avant d'abandonner. */
	private static limitConnectTime(socket: unknown, req: { destroy: (err?: Error) => void }): void {
		const s = socket as { connecting?: boolean; once?: (event: string, cb: () => void) => void } | null;
		if (!s?.connecting || !s.once) return;
		const timer = window.setTimeout(() => req.destroy(new Error('timeout')), CONNECT_TIMEOUT_MS);
		const clear = () => window.clearTimeout(timer);
		s.once('connect', clear);
		s.once('close', clear);
	}

	private static async fallbackViaRequestUrl(options: HttpStreamOptions & { method: string }): Promise<string> {
		const { url, method, headers, body, onChunk } = options;

		let payloadBody = body;
		if (body) {
			try {
				const parsed = JSON.parse(body) as Record<string, unknown>;
				parsed.stream = false;
				payloadBody = JSON.stringify(parsed);
			} catch {
				// garder le body intact
			}
		}

		const response = await requestUrl({
			url,
			method,
			headers,
			body: payloadBody,
			throw: false
		});

		if (response.status < 200 || response.status >= 300) {
			throw Object.assign(new Error(t('http.apiError2', { status: response.status, detail: response.text })), { isHttpError: true, statusCode: response.status });
		}

		let extractedText = '';
		if (response.json) {
			const json = response.json as {
				choices?: Array<{ message?: { content?: string }; text?: string }>;
			};
			extractedText = json.choices?.[0]?.message?.content ?? json.choices?.[0]?.text ?? response.text;
		} else {
			const lines = response.text.split('\n');
			for (const line of lines) {
				const trimmed = line.trim();
				if (trimmed.startsWith('data: ')) {
					const payload = trimmed.slice(6).trim();
					if (payload && payload !== '[DONE]') {
						try {
							const parsed = JSON.parse(payload) as {
								choices?: Array<{ delta?: { content?: string }; message?: { content?: string } }>;
							};
							const delta = parsed.choices?.[0]?.delta?.content ?? parsed.choices?.[0]?.message?.content;
							if (delta) extractedText += delta;
						} catch {
							// fragment
						}
					}
				}
			}
		}

		if (!extractedText) {
			extractedText = response.text;
		}

		onChunk(extractedText, extractedText);
		return extractedText;
	}
}
