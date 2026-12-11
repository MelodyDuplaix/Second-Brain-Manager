import { Component, Platform } from 'obsidian';

/** En dessous, l'écart vient de la barre d'adresse ou d'un arrondi, pas d'un clavier. */
const KEYBOARD_MIN_HEIGHT = 80;

export interface KeyboardLayout {
	/** La fenêtre elle-même a rétréci au-dessus du clavier */
	resized: boolean;
	/** Partie de la vue cachée par le clavier : marge du bas à lui donner */
	inset: number;
	/** Vide entre le bas de la vue et le clavier */
	gap: number;
}

/**
 * Où est le clavier par rapport à la vue. `null` : clavier fermé, la vue garde sa marge normale.
 *
 * Deux cas sur téléphone : soit la fenêtre garde sa hauteur et Obsidian donne celle du clavier
 * (--keyboard-height), soit Android rétrécit déjà la fenêtre. Dans le second cas, retrancher
 * encore --keyboard-height compterait le clavier deux fois.
 */
export function keyboardLayout(m: {
	/** Bas de la vue, à l'écran (getBoundingClientRect) */
	viewBottom: number;
	/** Hauteur actuelle de la fenêtre de la vue */
	innerHeight: number;
	/** Plus grande hauteur connue de cette fenêtre, clavier fermé */
	baselineHeight: number;
	/** Valeur de --keyboard-height donnée par Obsidian */
	keyboardHeight: number;
	/** Bas de la partie visible (visualViewport), si le navigateur la donne */
	viewportBottom?: number;
}): KeyboardLayout | null {
	const byViewport = m.viewportBottom ?? m.innerHeight;
	const resized = m.baselineHeight - m.innerHeight >= KEYBOARD_MIN_HEIGHT;
	const open = resized || m.keyboardHeight >= KEYBOARD_MIN_HEIGHT || m.innerHeight - byViewport >= KEYBOARD_MIN_HEIGHT;
	if (!open) return null;
	const visibleBottom = resized ? byViewport : Math.min(byViewport, m.innerHeight - m.keyboardHeight);
	return {
		resized,
		inset: Math.max(0, Math.round(m.viewBottom - visibleBottom)),
		gap: Math.max(0, Math.round(visibleBottom - m.viewBottom))
	};
}

/** Hauteur de chaque fenêtre clavier fermé, par largeur (une rotation change tout). */
const baselines = new WeakMap<Window, { width: number; height: number }>();

function baselineHeight(win: Window): number {
	const known = baselines.get(win);
	if (!known || known.width !== win.innerWidth) {
		baselines.set(win, { width: win.innerWidth, height: win.innerHeight });
		return win.innerHeight;
	}
	if (win.innerHeight > known.height) known.height = win.innerHeight;
	return known.height;
}

/** Durée de la montée du clavier : la vue est suivie à chaque image pendant ce temps. */
const SETTLE_MS = 1200;

const isField = (el: Element | null): boolean =>
	// Par le nom de balise : marche quelle que soit la fenêtre de la vue
	!!el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' || (el as HTMLElement).isContentEditable);

function keyboardVar(doc: Document): number {
	return parseFloat(doc.win.getComputedStyle(doc.documentElement).getPropertyValue('--keyboard-height')) || 0;
}

/**
 * Sur téléphone, garde la zone de saisie d'une vue juste au-dessus du clavier, sans vide.
 *
 * Clavier ouvert, Obsidian remonte déjà le bas de la vue au-dessus du clavier, mais agrandit aussi
 * sa marge du bas (barre d'outils native + zone du clavier) : la zone de saisie s'arrête alors
 * une hauteur de clavier trop haut. Tant que le clavier est annoncé, avec ou sans champ actif
 * (il reste ouvert après la palette de commandes), la marge du bas devient la seule partie
 * de la vue que le clavier recouvre ; clavier fermé, Obsidian reprend la main.
 * Le focus peut aussi faire défiler des conteneurs qui ne défilent jamais : c'est annulé.
 *
 * `viewEl` est le `.view-content` de la vue, qui reste le même d'un rendu à l'autre : à appeler une fois.
 */
export function keepInputAboveKeyboard(component: Component, viewEl: HTMLElement, onChange?: () => void): void {
	if (!Platform.isMobile) return;

	let frame = 0;
	let settleFrame = 0;
	let settleUntil = 0;
	let appliedInset: number | null = null;
	let boundDoc: Document | null = null;
	let unbind: (() => void) | null = null;

	const setInset = (inset: number | null) => {
		if (inset === appliedInset) return;
		appliedInset = inset;
		if (inset === null) viewEl.style.removeProperty('padding-bottom');
		else viewEl.setCssStyles({ paddingBottom: `${inset}px` });
		onChange?.();
	};

	/** La vue et ses parents ne défilent jamais : un décalage vient du focus, on l'annule. */
	const resetAncestorScroll = () => {
		const root = viewEl.doc.documentElement;
		for (let el: HTMLElement | null = viewEl; el && el !== root; el = el.parentElement) {
			if (el.scrollTop) el.scrollTop = 0;
		}
	};

	const schedule = () => {
		if (!frame) frame = viewEl.win.requestAnimationFrame(update);
	};

	/**
	 * Écoute la fenêtre où se trouve la vue. Sur téléphone, Obsidian déplace la barre latérale
	 * dans sa propre fenêtre : on rebranche si la vue change de fenêtre.
	 */
	const bind = () => {
		const doc = viewEl.doc;
		if (doc === boundDoc) return;
		unbind?.();
		boundDoc = doc;
		const win = doc.win;
		const vv = win.visualViewport;
		baselineHeight(win);
		// Obsidian donne la hauteur du clavier par une variable CSS sur <html>, et anime avec une classe du body
		const observer = new MutationObserver(schedule);
		observer.observe(doc.documentElement, { attributes: true, attributeFilter: ['style', 'class'] });
		observer.observe(doc.body, { attributes: true, attributeFilter: ['class'] });
		const onScroll = (e: Event) => {
			// Seuls comptent la vue et ses parents ; ses zones qui défilent (messages, briefing) sont laissées en paix
			const target = e.target as Node | null;
			if (target && typeof target.contains === 'function' && target.contains(viewEl)) schedule();
		};
		vv?.addEventListener('resize', schedule);
		vv?.addEventListener('scroll', schedule);
		win.addEventListener('resize', schedule);
		doc.addEventListener('scroll', onScroll, { capture: true, passive: true });
		unbind = () => {
			observer.disconnect();
			vv?.removeEventListener('resize', schedule);
			vv?.removeEventListener('scroll', schedule);
			win.removeEventListener('resize', schedule);
			doc.removeEventListener('scroll', onScroll, { capture: true });
		};
	};

	function update(): void {
		frame = 0;
		bind();
		if (!viewEl.isShown()) return;
		const doc = viewEl.doc;
		const win = viewEl.win;
		const vv = win.visualViewport;
		const layout = keyboardLayout({
			viewBottom: viewEl.getBoundingClientRect().bottom,
			innerHeight: win.innerHeight,
			baselineHeight: baselineHeight(win),
			keyboardHeight: keyboardVar(doc),
			viewportBottom: vv ? vv.offsetTop + vv.height : undefined
		});
		if (layout) resetAncestorScroll();
		setInset(layout ? layout.inset : null);
	}

	/** Suit la vue à chaque image pendant la montée du clavier. */
	const settle = () => {
		settleUntil = Date.now() + SETTLE_MS;
		if (settleFrame) return;
		const tick = () => {
			settleFrame = 0;
			update();
			if (Date.now() < settleUntil) settleFrame = viewEl.win.requestAnimationFrame(tick);
		};
		settleFrame = viewEl.win.requestAnimationFrame(tick);
	};

	// Taille de la vue : suit aussi les changements de marge faits par Obsidian, et les changements de fenêtre
	const resizeObserver = new ResizeObserver(schedule);
	resizeObserver.observe(viewEl);
	component.registerDomEvent(viewEl, 'focusin', settle);
	// Toucher un champ qui a déjà le focus rouvre le clavier sans nouveau focus
	component.registerDomEvent(viewEl, 'pointerdown', (e: PointerEvent) => {
		if (isField(e.target as Element | null)) settle();
	});
	component.register(() => {
		resizeObserver.disconnect();
		unbind?.();
		if (frame) viewEl.win.cancelAnimationFrame(frame);
		if (settleFrame) viewEl.win.cancelAnimationFrame(settleFrame);
		setInset(null);
	});
	bind();
	schedule();
}
