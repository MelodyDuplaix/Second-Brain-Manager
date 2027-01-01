import { t } from '../i18n';
import { LLMProvider, LocalKind, LocalServer, LocalServerId, PROVIDER_ENDPOINTS, UNSLOTH_LOADED_MODEL, providerKind } from '../models/llm';
import type { ModelOption } from './modelDiscoveryService';

export interface ProviderInfo {
	id: LLMProvider;
	name: string;
	icon: string;
	/** Tourne sur la machine : son adresse est réglable, et retenue quand on en change */
	local: boolean;
	key: 'required' | 'optional' | 'none';
}

/** Fournisseurs d'origine, dans l'ordre d'affichage. */
export const PROVIDERS: ProviderInfo[] = [
	{ id: 'gemini', name: 'Gemini', icon: 'sparkles', local: false, key: 'required' },
	{ id: 'openai', name: 'OpenAI', icon: 'bot', local: false, key: 'required' },
	{ id: 'openrouter', name: 'OpenRouter', icon: 'cpu', local: false, key: 'required' },
	{ id: 'infomaniak', name: 'Infomaniak', icon: 'shield-check', local: false, key: 'required' },
	{ id: 'unsloth', name: 'Unsloth', icon: 'hard-drive', local: true, key: 'optional' },
	{ id: 'ollama', name: 'Ollama', icon: 'hard-drive', local: true, key: 'none' },
	{ id: 'lmstudio', name: 'LM Studio', icon: 'hard-drive', local: true, key: 'none' }
];

/** Anciens réglages : « lm-studio » désigne le même fournisseur que « lmstudio ». */
export function canonicalProvider(id: LLMProvider): LLMProvider {
	return id === 'lm-studio' ? 'lmstudio' : id;
}

type ServerSettings = Pick<ModelSettings, 'localServers' | 'serverNames'>;

/** Fournisseur ou serveur local, sous le nom que l'utilisateur lui a donné. */
export function providerInfo(id: LLMProvider, settings?: ServerSettings): ProviderInfo {
	const canonical = canonicalProvider(id);
	const base = PROVIDERS.find(p => p.id === canonicalProvider(providerKind(canonical)));
	if (!base) return { id, name: id, icon: 'bot', local: false, key: 'required' };
	return { ...base, id: canonical, name: settings?.serverNames?.[canonical] || (canonical === base.id ? base.name : `${base.name} ${canonical.split(':')[1]}`) };
}

/** Tout ce qu'on peut choisir : chaque fournisseur, suivi de ses serveurs supplémentaires. */
export function providersOf(settings: ServerSettings): ProviderInfo[] {
	return PROVIDERS.flatMap(p => [p.id, ...serversOf(settings, p.id).map(s => s.id)]).map(id => providerInfo(id, settings));
}

function serversOf(settings: ServerSettings, id: LLMProvider): LocalServer[] {
	const kind = canonicalProvider(providerKind(id));
	return (settings.localServers ?? []).filter(s => providerKind(s.id) === kind);
}

/** Ajoute un serveur de la même sorte (un second ordinateur avec Unsloth) et rend son identifiant. */
export function addServer(settings: ModelSettings, like: LLMProvider): LocalServerId {
	const kind = canonicalProvider(providerKind(like)) as LocalKind;
	const used = new Set(serversOf(settings, kind).map(s => s.id));
	let n = 2;
	while (used.has(`${kind}:${n}`)) n++;
	const id: LocalServerId = `${kind}:${n}`;
	settings.localServers = [...(settings.localServers ?? []), { id }];
	return id;
}

/** Retire un serveur ajouté ; s'il était actif, le premier de la même sorte prend sa place. */
export function removeServer(settings: ModelSettings, id: LLMProvider): void {
	if (id === canonicalProvider(settings.llmProvider)) {
		switchProvider(settings, providerKind(id));
		if (providerKind(id) === 'unsloth') settings.llmModel = UNSLOTH_LOADED_MODEL;
	}
	settings.localServers = settings.localServers?.filter(s => s.id !== id);
	settings.recentModels = settings.recentModels?.filter(c => c.provider !== id);
	for (const map of [settings.llmEndpoints, settings.serverNames]) if (map) delete map[id];
}

/** Donne un nom à un serveur ; vide, il reprend son nom d'origine. */
export function renameServer(settings: ModelSettings, id: LLMProvider, name: string): void {
	settings.serverNames = { ...settings.serverNames, [canonicalProvider(id)]: name.trim().slice(0, 40) || undefined };
}

export interface ModelChoice {
	provider: LLMProvider;
	model: string;
}

/** Réglages lus et modifiés quand on change de fournisseur ou de modèle. */
export interface ModelSettings {
	llmProvider: LLMProvider;
	llmEndpoint: string;
	llmModel: string;
	/** Adresses des serveurs locaux, retenues pendant qu'un autre fournisseur est actif */
	llmEndpoints?: Partial<Record<LLMProvider, string>>;
	/** Autres ordinateurs qui font tourner un modèle, en plus du premier de chaque sorte */
	localServers?: LocalServer[];
	serverNames?: Partial<Record<LLMProvider, string>>;
	/** Derniers modèles utilisés, le plus récent d'abord */
	recentModels?: ModelChoice[];
}

/** Nombre de modèles récents retenus, actif compris. */
const MAX_RECENT = 4;

export function sameChoice(a: ModelChoice, b: ModelChoice): boolean {
	return a.model === b.model && canonicalProvider(a.provider) === canonicalProvider(b.provider);
}

/** Adresse à utiliser pour un fournisseur : llmEndpoint n'est celle que du fournisseur actif. */
export function endpointFor(settings: ModelSettings, provider: LLMProvider): string {
	const id = canonicalProvider(provider);
	if (id === canonicalProvider(settings.llmProvider) && settings.llmEndpoint) return settings.llmEndpoint;
	return settings.llmEndpoints?.[id] || PROVIDER_ENDPOINTS[providerKind(id)];
}

/**
 * Met en forme l'adresse d'un serveur local telle qu'on la tape : « 192.168.1.20 » reçoit http:// et le port
 * habituel du fournisseur ; la fin recopiée d'une documentation (/v1, /v1/chat/completions) est retirée.
 */
export function normalizeEndpoint(provider: LLMProvider, input: string): string {
	const fallback = PROVIDER_ENDPOINTS[providerKind(provider)];
	const text = input.trim();
	if (!text) return fallback;
	const full = /^https?:\/\//i.test(text) ? text : `http://${text}`;
	try {
		const url = new URL(full);
		// Une adresse https (tunnel, nom de domaine) garde le port par défaut du web
		if (!url.port && url.protocol === 'http:' && !/^http:\/\/[^/]*:\d+(?:\/|$)/i.test(full)) url.port = new URL(fallback).port;
		const path = url.pathname.replace(/\/+$/, '').replace(/\/v1(?:\/.*)?$/, '');
		return `${url.protocol}//${url.host}${path}`;
	} catch {
		return text;
	}
}

/** Enregistre l'adresse d'un serveur local, qu'il soit actif ou non. */
export function setEndpoint(settings: ModelSettings, provider: LLMProvider, input: string): void {
	const id = canonicalProvider(provider);
	const endpoint = normalizeEndpoint(id, input);
	if (id === canonicalProvider(settings.llmProvider)) settings.llmEndpoint = endpoint;
	settings.llmEndpoints = { ...settings.llmEndpoints, [id]: endpoint };
}

/** Rend un fournisseur actif avec son adresse, en retenant celle du serveur local que l'on quitte. */
export function switchProvider(settings: ModelSettings, provider: LLMProvider): void {
	const endpoint = endpointFor(settings, provider);
	const previous = providerInfo(settings.llmProvider);
	if (previous.local && settings.llmEndpoint) {
		settings.llmEndpoints = { ...settings.llmEndpoints, [previous.id]: settings.llmEndpoint };
	}
	settings.llmProvider = provider;
	settings.llmEndpoint = endpoint;
}

/** Ajoute des modèles en tête des récents, sans doublon. */
export function rememberModels(recent: ModelChoice[] | undefined, ...latest: ModelChoice[]): ModelChoice[] {
	const all = [...latest, ...(Array.isArray(recent) ? recent : [])].filter(c => c?.model && c.provider);
	return all.filter((c, i) => all.findIndex(other => sameChoice(c, other)) === i).slice(0, MAX_RECENT);
}

/** Applique un choix aux réglages ; le modèle quitté reste à portée de clic dans les récents. */
export function applyModelChoice(settings: ModelSettings, choice: ModelChoice): void {
	const previous = { provider: settings.llmProvider, model: settings.llmModel };
	settings.recentModels = rememberModels(settings.recentModels, choice, previous);
	switchProvider(settings, choice.provider);
	settings.llmModel = choice.model;
}

/** Nom court d'un modèle : sans l'éditeur (« anthropic/ »), et en clair pour « le modèle chargé » d'Unsloth. */
export function modelLabel(choice: ModelChoice): string {
	if (providerKind(choice.provider) === 'unsloth' && choice.model === UNSLOTH_LOADED_MODEL) return t('model.loaded');
	return choice.model.slice(choice.model.lastIndexOf('/') + 1) || choice.model;
}

/** Nom sur le bouton : précédé de l'ordinateur quand il y en a plusieurs, « modèle chargé » valant pour chacun. */
export function buttonLabel(choice: ModelChoice, settings: ServerSettings): string {
	const { name } = providerInfo(choice.provider, settings);
	if (!choice.model) return name;
	if (serversOf(settings, choice.provider).length === 0) return modelLabel(choice);
	return choice.model === UNSLOTH_LOADED_MODEL ? name : `${name} · ${modelLabel(choice)}`;
}

/** Modèles contenant tous les mots cherchés ; ceux dont le nom commence par la recherche viennent d'abord. */
export function filterModels(models: ModelOption[], query: string): ModelOption[] {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (words.length === 0) return models;
	const rank = (m: ModelOption): number => {
		const name = m.name.toLowerCase();
		const label = modelLabel({ provider: m.provider, model: m.name }).toLowerCase();
		if (name.startsWith(words[0]) || label.startsWith(words[0])) return 0;
		return words.every(w => name.includes(w)) ? 1 : 2;
	};
	return models
		.filter(m => {
			const text = `${m.name} ${modelLabel({ provider: m.provider, model: m.name })} ${m.providerName}`.toLowerCase();
			return words.every(w => text.includes(w));
		})
		.map(m => ({ m, r: rank(m) }))
		.sort((a, b) => a.r - b.r)
		.map(x => x.m);
}

/** Ce qu'on sait des modèles d'un fournisseur. `offline` : il n'a pas répondu, ou a refusé la demande. */
export interface ModelCatalog {
	status: 'loading' | 'live' | 'offline';
	models: ModelOption[];
}

export interface PickerRow extends ModelChoice {
	desc: string;
	/** Nom saisi à la main, absent des listes */
	custom?: boolean;
}

export interface PickerSection {
	kind: 'recent' | 'provider' | 'custom';
	provider?: LLMProvider;
	rows: PickerRow[];
	/** Modèles trouvés mais non affichés */
	hidden: number;
}

export interface PickerState {
	query: string;
	/** Fournisseur dont on parcourt les modèles */
	provider: LLMProvider;
	current: ModelChoice;
	recent: ModelChoice[];
	/** Faux dès qu'on a choisi un fournisseur : on ne veut alors voir que ses modèles */
	showRecent: boolean;
	catalogs: Map<LLMProvider, ModelCatalog>;
	/** Fournisseurs et serveurs affichés ; ceux d'origine par défaut */
	providers?: ProviderInfo[];
}

/** Au-delà, mieux vaut préciser la recherche que dérouler la liste (OpenRouter en a des centaines). */
const MAX_ROWS = 80;
const MAX_ROWS_OTHERS = 6;

/** Contenu de la liste, de haut en bas. La recherche porte sur tous les fournisseurs déjà chargés. */
export function pickerSections(state: PickerState): PickerSection[] {
	const query = state.query.trim();
	const sections: PickerSection[] = [];
	const providers = state.providers ?? PROVIDERS;

	if (!query && state.showRecent) {
		const rows = state.recent
			.filter(c => !sameChoice(c, state.current))
			.map(c => ({ ...c, desc: providers.find(p => p.id === canonicalProvider(c.provider))?.name ?? providerInfo(c.provider).name }));
		if (rows.length > 0) sections.push({ kind: 'recent', rows, hidden: 0 });
	}

	const section = (provider: LLMProvider, max: number): PickerSection => {
		const rows: PickerRow[] = filterModels(state.catalogs.get(provider)?.models ?? [], query)
			.map(m => ({ provider, model: m.name, desc: m.desc }));
		if (!query && provider === canonicalProvider(state.current.provider) && state.current.model) {
			// Modèle utilisé en tête, même s'il a été saisi à la main ou n'est plus dans la liste
			const index = rows.findIndex(r => sameChoice(r, state.current));
			const active = index >= 0 ? rows.splice(index, 1)[0] : { ...state.current, provider, desc: '' };
			rows.unshift(active);
		}
		return { kind: 'provider', provider, rows: rows.slice(0, max), hidden: Math.max(0, rows.length - max) };
	};

	sections.push(section(state.provider, MAX_ROWS));
	if (query) {
		for (const { id } of providers) {
			if (id === state.provider) continue;
			const other = section(id, MAX_ROWS_OTHERS);
			if (other.rows.length > 0) sections.push(other);
		}
		const known = (state.catalogs.get(state.provider)?.models ?? []).some(m => m.name.toLowerCase() === query.toLowerCase());
		if (!known) {
			sections.push({ kind: 'custom', rows: [{ provider: state.provider, model: query, desc: '', custom: true }], hidden: 0 });
		}
	}
	return sections;
}
