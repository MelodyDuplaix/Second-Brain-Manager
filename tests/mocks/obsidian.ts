import momentLib from 'moment';
import 'moment/locale/fr';
/** Obsidian expose moment : le mock fournit la vraie bibliothèque, en français comme le coffre de test. */
momentLib.locale('fr');
export const moment = momentLib;
if (typeof window === 'undefined') {
	(globalThis as unknown as { window: typeof globalThis }).window = globalThis;
}
// Fenêtre active d'Obsidian (popouts) : la fenêtre globale en test
if (typeof (globalThis as { activeWindow?: unknown }).activeWindow === 'undefined') {
	(globalThis as unknown as { activeWindow: typeof globalThis }).activeWindow = globalThis;
}

/** Langue d'Obsidian : le coffre de test est en français. */
export function getLanguage(): string {
	return 'fr';
}

export function normalizePath(path: string): string {
	if (!path) return '';
	return path.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/|\/$/g, '');
}

export class TAbstractFile {
	path = '';
	name = '';
}

export class TFile extends TAbstractFile {
	basename = '';
	extension = 'md';
	parent: TFolder | null = null;
}

export class TFolder extends TAbstractFile {
	children: TAbstractFile[] = [];
}

/** Par defaut les tests simulent le bureau ; un test peut basculer isMobile a true. */
export const Platform = {
	isDesktop: true,
	isDesktopApp: true,
	isMobile: false,
	isPhone: false,
	isTablet: false
};

export class Notice {
	constructor(public message: string, public duration?: number) {}
	hide() {}
}

function createMockElement(): any {
	const el: any = {
		empty: () => {},
		createEl: () => createMockElement(),
		createDiv: () => createMockElement(),
		createSpan: () => createMockElement(),
		addClass: () => {},
		removeClass: () => {},
		toggleClass: () => {},
		addEventListener: () => {},
		setAttribute: () => {},
		focus: () => {},
		style: {},
		classList: { add: () => {}, remove: () => {}, contains: () => false },
		value: ''
	};
	return el;
}

export class Modal {
	contentEl: any = createMockElement();
	modalEl: any = createMockElement();
	scope = { register: () => {} };
	constructor(public app?: any) {}
	open() {
		if (typeof (this as any).onOpen === 'function') {
			(this as any).onOpen();
		}
	}
	close() {
		if (typeof (this as any).onClose === 'function') {
			(this as any).onClose();
		}
	}
}

export class MenuItem {
	setTitle(_t: string) { return this; }
	setIcon(_i: string) { return this; }
	setChecked(_c: boolean) { return this; }
	onClick(_fn: () => void) { return this; }
}

export class Menu {
	addItem(cb: (item: MenuItem) => void) {
		const item = new MenuItem();
		cb(item);
		return this;
	}
	addSeparator() { return this; }
	showAtMouseEvent(_e: MouseEvent) { return this; }
	showAtPosition(_pos: { x: number; y: number }) { return this; }
}

export class SuggestModal<T = unknown> extends Modal {
	_type?: T;
	constructor(public app: unknown) {
		super();
	}
	setPlaceholder(_p: string) {}
	setInstructions(_i: unknown[]) {}
	getSuggestions(_query: string): T[] { return []; }
	renderSuggestion(_item: T, _el: HTMLElement) {}
	onChooseSuggestion(_item: T, _evt: MouseEvent | KeyboardEvent) {}
}

export function debounce<T extends (...args: any[]) => unknown>(fn: T): T {
	return fn;
}

export class FuzzySuggestModal<T = unknown> extends Modal {
	_type?: T;
	constructor(public app: unknown) {
		super();
	}
	setPlaceholder(_p: string) {}
	setInstructions(_i: unknown[]) {}
	getItems(): T[] { return []; }
	getItemText(_item: T): string { return ''; }
	onChooseItem(_item: T, _evt: MouseEvent | KeyboardEvent) {}
}

export class Setting {
	nameEl: any = { textContent: '' };
	descEl: any = { textContent: '' };
	controlEl: any = { querySelectorAll: () => [] };
	settingEl: any = createMockElement();
	constructor(public containerEl?: HTMLElement) {}
	setName(name?: string) { this.nameEl.textContent = name ?? ''; return this; }
	setDesc(desc?: string) { this.descEl.textContent = desc ?? ''; return this; }
	setHeading() { return this; }
	addText() { return this; }
	addTextArea() { return this; }
	addButton() { return this; }
	addToggle() { return this; }
	addDropdown() { return this; }
	addSlider() { return this; }
}

export class Plugin {
	app = {};
	registerView() {}
	registerEvent() {}
	addRibbonIcon() {}
	addStatusBarItem() { return { setText: () => {} }; }
	addCommand() {}
	addSettingTab() {}
	loadData() { return Promise.resolve({}); }
	saveData() { return Promise.resolve(); }
}

export class PluginSettingTab {
	containerEl = { empty: () => {}, addClass: () => {} };
	constructor(public app: unknown, public plugin: unknown) {}
}

export class ItemView {
	containerEl = { children: [{}, { empty: () => {}, addClass: () => {} }] };
	constructor(public leaf: unknown) {}
}

export class MarkdownView {
	file?: TFile;
}

export class AbstractInputSuggest<T = unknown> {
	_type?: T;
	constructor(public app: unknown, public inputEl: unknown) {}
	setValue(_val: string) {}
	close() {}
}

export class MarkdownRenderer {
	static render() { return Promise.resolve(); }
}

export function setIcon() {}

export async function requestUrl(options: { url: string; method?: string; headers?: Record<string, string>; body?: string; throw?: boolean }) {
	const res = await window.fetch(options.url, {
		method: options.method || 'GET',
		headers: options.headers,
		body: options.body
	});
	let text = '';
	let json: unknown = null;
	if (typeof res.text === 'function') {
		text = await res.text();
		try {
			json = JSON.parse(text);
		} catch {
			json = null;
		}
	} else if (typeof res.json === 'function') {
		json = await res.json();
		text = JSON.stringify(json);
	}
	return {
		status: res.status ?? 200,
		text,
		json,
		headers: {}
	};
}

