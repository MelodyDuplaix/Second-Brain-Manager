import { t } from '../i18n';
import { Menu, Notice, debounce, setIcon } from 'obsidian';
import { CalendarLegendEntry } from '../services/calendarEventsService';
import {
	CalendarFilter,
	CalendarFilterPreset,
	DEFAULT_CALENDAR_FILTER,
	GOOGLE_ONLY_PRESETS,
	ROLE_LABELS,
	copyFilter,
	normalizeTagList,
	isPresetModified,
	restoreDefaultPreset,
	activeTaskGroups,
	isCalendarVisible,
	newPresetId,
	sameFilter,
	soloCalendar,
	taskGroupOptions,
	toggleCalendarInFilter,
	toggleRoleInFilter,
	DELEGATION_SELF,
	DELEGATION_OTHERS,
	splitDescriptionInput
} from '../services/calendarFilters';
import { DelegationFeature } from '../models/delegation';

export interface FilterPopoverHost {
	getFilter(): CalendarFilter;
	setFilter(filter: CalendarFilter): void;
	legend(): CalendarLegendEntry[];
	googleReady(): boolean;
	entriesAvailable(): boolean;
	matrixEnabled(): boolean;
	/** Tags présents dans le calendrier, les plus utilisés d'abord (proposés dans les filtres) */
	knownTags(): string[];
	/** Fonctionnalité « tâches données par d'autres » active */
	delegationEnabled(): boolean;
	/** Personnes qui ont donné des tâches, les plus fréquentes d'abord (clé de filtre, nom affiché, nombre) */
	knownDelegators(): Array<{ key: string; name: string; count: number }>;
	/** Tous les préréglages, par défaut compris (liste modifiable) */
	presets(): CalendarFilterPreset[];
	savePresets(presets: CalendarFilterPreset[]): Promise<void>;
	/** Préréglage appliqué à l'ouverture du calendrier ('' : derniers filtres utilisés) */
	startupPresetId(): string;
	setStartupPresetId(id: string): Promise<void>;
}

/** Forme d'une priorité dans sa puce : la couleur seule ne suffirait pas à les distinguer. */
const GROUP_ICONS: Record<string, string> = {
	'prio:highest': 'chevrons-up', 'prio:high': 'chevron-up', 'prio:medium': 'minus',
	'prio:low': 'chevron-down', 'prio:lowest': 'chevrons-down', none: 'circle'
};

/**
 * Panneau des filtres du calendrier : préréglages, types affichés, agendas et catégories de tâches.
 * Chaque clic s'applique tout de suite ; le panneau reste ouvert pour enchaîner les réglages.
 */
export class CalendarFilterPopover {
	private el: HTMLElement | null = null;
	private anchor: HTMLElement | null = null;
	/** Saisie d'un nom : nouveau préréglage, ou renommage d'un préréglage existant */
	private naming: { id: string | null } | null = null;
	/** Mode édition des préréglages : un clic ouvre le menu au lieu d'appliquer */
	private editingPresets = false;
	private cleanup: Array<() => void> = [];
	/** Texte en cours de saisie, pas encore appliqué (null : rien en attente) */
	private textDraft: string | null = null;
	/** Rendre le focus au champ de texte après un redessin du panneau */
	private focusText = false;
	private commitText: ((value: string) => void) | null = null;
	private applyText: ((value: string) => void) | null = null;
	/** Le texte s'applique peu après la frappe, pour ne pas filtrer à chaque lettre */
	private debouncedText = debounce((value: string) => this.applyText?.(value), 300, false);

	constructor(private host: FilterPopoverHost) {}

	isOpen(): boolean {
		return this.el !== null;
	}

	toggle(anchor: HTMLElement): void {
		if (this.el) this.close();
		else this.open(anchor);
	}

	open(anchor: HTMLElement): void {
		this.close();
		this.anchor = anchor;
		const doc = anchor.ownerDocument;
		this.el = doc.body.createDiv({ cls: 'sbm-tcal-filter-pop' });
		this.el.setAttribute('role', 'dialog');
		// Nommé par son titre : un aria-label ferait surgir une info-bulle d'Obsidian sur tout le panneau
		this.el.setAttribute('aria-labelledby', 'sbm-tcal-filter-title');
		this.render();
		this.position();

		const onPointerDown = (e: PointerEvent) => {
			const target = e.target as HTMLElement | null;
			if (!target || this.el?.contains(target) || target.closest('.sbm-tcal-filter-btn')) return;
			// Les menus d'Obsidian ouverts depuis le panneau ne le ferment pas
			if (target.closest('.menu, .modal-container')) return;
			this.close();
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === 'Escape') {
				e.stopPropagation();
				this.close();
				this.anchor?.focus();
			}
		};
		const onResize = () => this.position();
		doc.addEventListener('pointerdown', onPointerDown, true);
		doc.addEventListener('keydown', onKey, true);
		doc.defaultView?.addEventListener('resize', onResize);
		this.cleanup.push(() => {
			doc.removeEventListener('pointerdown', onPointerDown, true);
			doc.removeEventListener('keydown', onKey, true);
			doc.defaultView?.removeEventListener('resize', onResize);
		});
		window.requestAnimationFrame(() => this.el?.addClass('is-visible'));
	}

	close(): void {
		// Texte saisi mais pas encore appliqué : on l'applique plutôt que de le perdre
		this.debouncedText.cancel();
		if (this.textDraft !== null && this.commitText) {
			const pending = this.textDraft;
			this.textDraft = null;
			this.commitText(pending);
		}
		this.cleanup.forEach(fn => fn());
		this.cleanup = [];
		this.el?.remove();
		this.el = null;
		this.anchor?.removeClass('is-open');
		this.naming = null;
		this.editingPresets = false;
		this.textDraft = null;
		this.focusText = false;
		this.commitText = null;
		this.applyText = null;
	}

	/** Le calendrier a été redessiné : nouvelle ancre (bouton recréé) et contenu à jour. */
	refresh(anchor?: HTMLElement | null): void {
		if (!this.el) return;
		if (anchor) this.anchor = anchor;
		this.render();
		this.position();
	}

	private apply(filter: CalendarFilter): void {
		this.host.setFilter(filter);
		this.render();
	}

	private position(): void {
		if (!this.el || !this.anchor) return;
		this.anchor.addClass('is-open');
		const win = this.anchor.ownerDocument.defaultView || window;
		const rect = this.anchor.getBoundingClientRect();
		// En barre latérale et au téléphone, le panneau prend la largeur du calendrier
		const view = this.anchor.closest<HTMLElement>('.sbm-tcal');
		const area = view?.getBoundingClientRect();
		const room = Math.min(area?.width ?? win.innerWidth, win.innerWidth) - 16;
		const full = view?.hasClass('is-compact') ?? false;
		const width = full ? room : Math.min(420, room);
		this.el.style.width = `${width}px`;
		const from = full && area ? area.left + 8 : rect.left;
		const left = Math.max(8, Math.min(from, win.innerWidth - width - 8));
		const top = rect.bottom + 6;
		// Les barres d'Obsidian (état, navigation mobile) recouvrent le bas de la vue
		const inset = parseFloat(view?.style.getPropertyValue('--sbm-tcal-bottom-inset') || '') || 0;
		this.el.style.left = `${left}px`;
		this.el.style.top = `${top}px`;
		this.el.style.maxHeight = `${Math.max(200, win.innerHeight - inset - top - 8)}px`;
	}

	/* ----- Rendu ----- */

	private render(): void {
		const el = this.el;
		if (!el) return;
		const scroll = el.scrollTop;
		el.empty();
		const filter = this.host.getFilter();

		const head = el.createDiv({ cls: 'sbm-tcal-filter-head' });
		head.createSpan({ cls: 'sbm-tcal-filter-title', text: t('filter.title'), attr: { id: 'sbm-tcal-filter-title' } });
		const reset = head.createEl('button', { cls: 'sbm-tcal-filter-reset', text: t('filter.showAll') });
		reset.disabled = sameFilter(filter, DEFAULT_CALENDAR_FILTER);
		reset.addEventListener('click', () => this.apply({ ...DEFAULT_CALENDAR_FILTER }));
		const close = head.createEl('button', { cls: 'sbm-tcal-filter-close clickable-icon' });
		setIcon(close, 'x');
		close.title = t('common.close');
		close.setAttribute('aria-label', t('common.close'));
		close.addEventListener('click', () => this.close());

		this.renderPresets(el, filter);
		this.renderTypes(el, filter);
		this.renderDescription(el, filter);
		if (this.host.googleReady() && this.host.legend().length) this.renderCalendars(el, filter);
		if (filter.showTasks) this.renderTaskGroups(el, filter);
		if (filter.showTasks && this.host.delegationEnabled()) this.renderDelegation(el, filter);

		el.scrollTop = scroll;
	}

	private section(parent: HTMLElement, title: string, hint?: string): HTMLElement {
		const sec = parent.createDiv({ cls: 'sbm-tcal-filter-section' });
		const h = sec.createDiv({ cls: 'sbm-tcal-filter-section-title', text: title });
		if (hint) h.createSpan({ cls: 'sbm-tcal-filter-hint', text: hint });
		return sec;
	}

	private chip(parent: HTMLElement, label: string, opts: { active: boolean; icon?: string; color?: string; title?: string; check?: boolean; onClick: () => void }): HTMLButtonElement {
		const b = parent.createEl('button', { cls: 'sbm-tcal-filter-chip' });
		b.toggleClass('is-active', opts.active);
		b.setAttribute('aria-pressed', String(opts.active));
		if (opts.check) {
			// Case à cocher en forme de puce : la coche dit « affiché »
			if (opts.active) setIcon(b.createSpan({ cls: 'sbm-tcal-filter-chip-icon' }), 'check');
		} else if (opts.color && opts.icon) {
			const icon = b.createSpan({ cls: 'sbm-tcal-filter-chip-icon is-colored' });
			icon.style.setProperty('--dot-color', opts.color);
			setIcon(icon, opts.icon);
		} else if (opts.color) {
			const dot = b.createSpan({ cls: 'sbm-tcal-filter-dot' });
			dot.style.setProperty('--dot-color', opts.color);
		} else if (opts.icon) {
			setIcon(b.createSpan({ cls: 'sbm-tcal-filter-chip-icon' }), opts.icon);
		}
		b.createSpan({ text: label });
		if (opts.title) b.title = opts.title;
		b.addEventListener('click', opts.onClick);
		return b;
	}

	private renderPresets(parent: HTMLElement, filter: CalendarFilter): void {
		const sec = parent.createDiv({ cls: 'sbm-tcal-filter-section' });
		const title = sec.createDiv({ cls: 'sbm-tcal-filter-section-title', text: t('filter.presets') });
		const all = this.host.presets();
		const google = this.host.googleReady();
		const presets = all.filter(p => google || !GOOGLE_ONLY_PRESETS.has(p.id));

		if (presets.length) {
			const toggle = title.createEl('button', { cls: 'sbm-tcal-filter-edit', text: this.editingPresets ? t('filter.done') : t('common.edit') });
			toggle.title = this.editingPresets ? t('filter.backToApply') : t('filter.editHelp');
			toggle.addEventListener('click', () => {
				this.editingPresets = !this.editingPresets;
				this.naming = null;
				this.render();
			});
		}

		const row = sec.createDiv({ cls: 'sbm-tcal-filter-chips' });
		row.toggleClass('is-editing', this.editingPresets);
		for (const preset of presets) {
			const active = sameFilter(filter, preset.filter);
			const chip = this.chip(row, preset.name, {
				active: active && !this.editingPresets,
				icon: preset.icon || 'bookmark',
				title: this.editingPresets ? t('filter.editPreset') : undefined,
				onClick: () => {
					if (this.editingPresets) return;
					this.apply({ ...preset.filter });
				}
			});
			chip.addClass('is-preset');
			if (preset.id === this.host.startupPresetId()) {
				chip.addClass('is-startup');
				setIcon(chip.createSpan({ cls: 'sbm-tcal-filter-chip-startup' }), 'power');
				chip.title = `${chip.title ? `${chip.title} · ` : ''}${t('filter.startupSuffix')}`;
			}
			if (this.editingPresets) {
				setIcon(chip.createSpan({ cls: 'sbm-tcal-filter-chip-more' }), 'more-horizontal');
				chip.addEventListener('click', (e) => this.openPresetMenu(e, preset, filter));
			}
			chip.addEventListener('contextmenu', (e) => {
				e.preventDefault();
				this.openPresetMenu(e, preset, filter);
			});
		}

		const matches = presets.some(p => sameFilter(filter, p.filter));
		if (!this.naming && !this.editingPresets) {
			const add = this.chip(row, t('filter.saveEllipsis'), {
				active: false,
				icon: 'plus',
				title: t('filter.saveTooltip'),
				onClick: () => {
					this.naming = { id: null };
					this.render();
				}
			});
			add.addClass('is-add');
			add.disabled = matches;
			if (matches) add.title = t('filter.alreadyPreset');
		}
		if (this.naming) this.renderNameForm(sec, filter);
	}

	/** Menu d'un préréglage : mettre à jour, renommer, déplacer, rétablir, supprimer. */
	private openPresetMenu(e: MouseEvent, preset: CalendarFilterPreset, filter: CalendarFilter): void {
		e.stopPropagation();
		const all = this.host.presets();
		const idx = all.findIndex(p => p.id === preset.id);
		const save = async (next: CalendarFilterPreset[], notice: string) => {
			await this.host.savePresets(next);
			new Notice(notice);
			this.render();
		};
		const menu = new Menu();
		menu.addItem(i => i
			.setTitle(t('filter.replace'))
			.setIcon('refresh-cw')
			.setDisabled(sameFilter(filter, preset.filter))
			.onClick(() => void save(all.map(p => p.id === preset.id ? { ...p, filter: { ...filter } } : p), t('filter.updated', { name: preset.name }))));
		menu.addItem(i => i.setTitle(t('filter.renameEllipsis')).setIcon('pencil').onClick(() => {
			this.naming = { id: preset.id };
			this.render();
		}));
		const isStartup = this.host.startupPresetId() === preset.id;
		menu.addItem(i => i
			.setTitle(t('filter.applyOnOpen'))
			.setIcon('power')
			.setChecked(isStartup)
			.onClick(async () => {
				await this.host.setStartupPresetId(isStartup ? '' : preset.id);
				new Notice(isStartup ? t('filter.openWithLast') : t('filter.openWith', { name: preset.name }));
				this.render();
			}));
		menu.addSeparator();
		menu.addItem(i => i.setTitle(t('filter.moveLeft')).setIcon('arrow-left').setDisabled(idx <= 0).onClick(() => {
			const next = [...all];
			[next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
			void save(next, t('filter.moved', { name: preset.name }));
		}));
		menu.addItem(i => i.setTitle(t('filter.moveRight')).setIcon('arrow-right').setDisabled(idx === -1 || idx >= all.length - 1).onClick(() => {
			const next = [...all];
			[next[idx + 1], next[idx]] = [next[idx], next[idx + 1]];
			void save(next, t('filter.moved', { name: preset.name }));
		}));
		if (preset.builtin) {
			menu.addSeparator();
			menu.addItem(i => i
				.setTitle(t('filter.restore'))
				.setIcon('rotate-ccw')
				.setDisabled(!isPresetModified(preset))
				.onClick(() => void save(restoreDefaultPreset(all, preset.id), t('filter.restored', { name: preset.name }))));
		}
		menu.addSeparator();
		menu.addItem(i => {
			i.setTitle(t('common.delete')).setIcon('trash-2').onClick(async () => {
				if (isStartup) await this.host.setStartupPresetId('');
				await save(all.filter(p => p.id !== preset.id), t('filter.deleted', { name: preset.name, suffix: preset.builtin ? t('filter.restorable') : '' }));
			});
			(i as unknown as { setWarning?: (w: boolean) => void }).setWarning?.(true);
		});
		menu.showAtMouseEvent(e);
	}

	/** Champ de nom : enregistrer les filtres actuels comme nouveau préréglage, ou renommer. */
	private renderNameForm(sec: HTMLElement, filter: CalendarFilter): void {
		const naming = this.naming;
		if (!naming) return;
		const all = this.host.presets();
		const renaming = naming.id ? all.find(p => p.id === naming.id) : undefined;
		const form = sec.createDiv({ cls: 'sbm-tcal-filter-save' });
		const input = form.createEl('input', { type: 'text', cls: 'sbm-tcal-filter-save-input' });
		input.placeholder = t('filter.presetName');
		if (renaming) input.value = renaming.name;
		const ok = form.createEl('button', { cls: 'mod-cta', text: renaming ? t('filter.rename') : t('common.save') });
		const cancel = form.createEl('button', { text: t('common.cancel') });
		const close = () => {
			this.naming = null;
			this.render();
		};
		const submit = async () => {
			const name = input.value.trim();
			if (!name) {
				input.focus();
				return;
			}
			if (renaming) {
				await this.host.savePresets(all.map(p => p.id === renaming.id ? { ...p, name } : p));
				new Notice(t('filter.renamed', { name }));
			} else {
				const preset: CalendarFilterPreset = { id: newPresetId(), name, filter: { ...filter } };
				await this.host.savePresets([...all, preset]);
				new Notice(t('filter.saved', { name }));
			}
			close();
		};
		ok.addEventListener('click', () => void submit());
		cancel.addEventListener('click', close);
		input.addEventListener('keydown', (e) => {
			if (e.key === 'Enter') {
				e.preventDefault();
				void submit();
			} else if (e.key === 'Escape') {
				e.preventDefault();
				e.stopPropagation();
				close();
			}
		});
		window.setTimeout(() => {
			input.focus();
			input.select();
		}, 0);
	}

	/**
	 * Filtres de description, dans un seul champ : le texte s'applique au fil de la saisie (court
	 * délai), les `#tag` et `-tag` avec Entrée ou en quittant le champ. Il garde le focus et le
	 * curseur malgré le redessin du panneau.
	 */
	private renderDescription(parent: HTMLElement, filter: CalendarFilter): void {
		const sec = this.section(parent, t('filter.description'));

		const textRow = sec.createDiv({ cls: 'sbm-tcal-filter-search' });
		setIcon(textRow.createSpan({ cls: 'sbm-tcal-filter-search-icon' }), 'search');
		const text = textRow.createEl('input', { type: 'text', cls: 'sbm-tcal-filter-search-input' });
		text.placeholder = t('filter.contains');
		text.value = this.textDraft ?? filter.searchText ?? '';
		text.title = `${t('filter.containsHelp')}\n${t('filter.tagHelp')}`;
		// En cours de frappe : seul le texte compte, un tag à moitié écrit viderait le calendrier
		const applyText = (value: string) => {
			const current = this.host.getFilter();
			const typed = splitDescriptionInput(value).text;
			if ((current.searchText || '') !== typed) this.apply({ ...copyFilter(current), searchText: typed });
		};
		const commitText = (value: string) => {
			this.textDraft = null;
			const current = this.host.getFilter();
			const typed = splitDescriptionInput(value);
			if (!typed.tags.length && !typed.excluded.length && (current.searchText || '') === typed.text) return;
			this.apply({
				...copyFilter(current),
				searchText: typed.text,
				tags: normalizeTagList([...(current.tags || []).filter(tag => !typed.excluded.includes(tag)), ...typed.tags]),
				excludedTags: normalizeTagList([...(current.excludedTags || []).filter(tag => !typed.tags.includes(tag)), ...typed.excluded])
			});
		};
		this.applyText = applyText;
		this.commitText = commitText;
		text.addEventListener('input', () => {
			this.textDraft = text.value;
			this.focusText = true;
			this.debouncedText(text.value);
		});
		text.addEventListener('blur', () => {
			// Champ remplacé par un redessin : la saisie continue dans le nouveau
			if (this.textDraft === null || !text.isConnected) return;
			this.debouncedText.cancel();
			this.focusText = false;
			const value = text.value;
			// Après le clic qui a fait quitter le champ : un redessin immédiat le ferait perdre
			window.setTimeout(() => {
				if (this.el && this.textDraft === value) commitText(value);
			}, 200);
		});
		text.addEventListener('keydown', (e) => {
			if (e.key === 'Enter') {
				e.preventDefault();
				this.debouncedText.cancel();
				this.focusText = true;
				commitText(text.value);
			} else if (e.key === 'Escape' && text.value) {
				// Échap vide le champ avant de fermer le panneau
				e.preventDefault();
				e.stopPropagation();
				this.debouncedText.cancel();
				this.focusText = true;
				text.value = '';
				commitText('');
			}
		});
		if (text.value) {
			const clear = textRow.createEl('button', { cls: 'sbm-tcal-filter-search-clear clickable-icon' });
			setIcon(clear, 'x');
			clear.title = t('filter.clearText');
			clear.setAttribute('aria-label', t('filter.clearText'));
			clear.addEventListener('pointerdown', (e) => e.preventDefault());
			clear.addEventListener('click', () => {
				this.debouncedText.cancel();
				this.focusText = true;
				text.value = '';
				commitText('');
			});
		}

		const setTags = (patch: Partial<Pick<CalendarFilter, 'tags' | 'excludedTags'>>) => {
			this.apply({ ...copyFilter(this.host.getFilter()), ...patch });
		};
		const wanted = filter.tags || [];
		const excluded = filter.excludedTags || [];
		const row = sec.createDiv({ cls: 'sbm-tcal-filter-chips' });
		const tagChip = (tag: string, opts: { active: boolean; title: string; onClick: () => void }) => {
			const chip = this.chip(row, `#${tag}`, opts);
			chip.addClass('is-tag');
			return chip;
		};
		// Tags retenus et tags exclus, retirables d'un clic
		for (const tag of wanted) {
			tagChip(tag, { active: true, title: t('filter.tagOnly'), onClick: () => setTags({ tags: wanted.filter(other => other !== tag) }) });
		}
		for (const tag of excluded) {
			tagChip(tag, { active: true, title: t('filter.tagExcluded'), onClick: () => setTags({ excludedTags: excluded.filter(other => other !== tag) }) })
				.addClass('is-excluded');
		}
		// Tags présents dans le calendrier : clic pour garder, Alt+clic (ou clic droit) pour exclure
		const used = new Set([...wanted, ...excluded]);
		for (const tag of this.host.knownTags().filter(other => !used.has(other)).slice(0, 10)) {
			const chip = tagChip(tag, { active: false, title: t('filter.tagChipHelp'), onClick: () => {} });
			chip.addEventListener('click', (e) => {
				if (e.altKey) setTags({ excludedTags: normalizeTagList([...excluded, tag]) });
				else setTags({ tags: normalizeTagList([...wanted, tag]) });
			});
			chip.addEventListener('contextmenu', (e) => {
				e.preventDefault();
				setTags({ excludedTags: normalizeTagList([...excluded, tag]) });
			});
		}

		// Focus rendu au champ après le redessin du panneau
		if (this.focusText) {
			window.setTimeout(() => {
				text.focus();
				text.setSelectionRange(text.value.length, text.value.length);
			}, 0);
		}
	}

	private renderTypes(parent: HTMLElement, filter: CalendarFilter): void {
		const sec = this.section(parent, t('filter.show'));
		const row = sec.createDiv({ cls: 'sbm-tcal-filter-chips' });
		this.chip(row, t('filter.tasks'), { active: filter.showTasks, check: true, onClick: () => this.apply({ ...filter, showTasks: !filter.showTasks }) });
		this.chip(row, t('filter.completed'), { active: filter.showDone, check: true, title: t('filter.completedHelp'), onClick: () => this.apply({ ...filter, showDone: !filter.showDone }) });
		if (this.host.entriesAvailable()) {
			this.chip(row, t('filter.entries'), { active: filter.showEntries, check: true, title: t('filter.entriesHelp'), onClick: () => this.apply({ ...filter, showEntries: !filter.showEntries }) });
		}
		if (this.host.googleReady()) {
			this.chip(row, t('filter.events'), { active: filter.showEvents, check: true, title: t('filter.eventsHelp'), onClick: () => this.apply({ ...filter, showEvents: !filter.showEvents }) });
		}
	}

	private renderCalendars(parent: HTMLElement, filter: CalendarFilter): void {
		const legend = this.host.legend();
		const sec = this.section(parent, t('filter.calendars'));
		sec.toggleClass('is-muted', !filter.showEvents);

		// Un clic masque ou réaffiche tout un rôle (ex. les agendas secondaires)
		const roles = (['primary', 'secondary', 'other_person'] as const).filter(r => legend.some(l => l.role === r));
		if (roles.length > 1) {
			const row = sec.createDiv({ cls: 'sbm-tcal-filter-chips' });
			for (const role of roles) {
				const members = legend.filter(l => l.role === role);
				const visible = filter.showEvents && members.some(l => isCalendarVisible(filter, l.id, l.role));
				this.chip(row, ROLE_LABELS[role], {
					active: visible,
					check: true,
					title: visible ? t('filter.hideCalendars', { what: members.length > 1 ? t('filter.theCalendars', { count: members.length }) : t('filter.thisCalendar') }) : t('filter.show'),
					onClick: () => this.apply(toggleRoleInFilter(filter, role, legend))
				});
			}
		}

		const list = sec.createDiv({ cls: 'sbm-tcal-filter-cals' });
		for (const cal of legend) {
			const visible = filter.showEvents && isCalendarVisible(filter, cal.id, cal.role);
			const item = list.createDiv({ cls: 'sbm-tcal-filter-cal' });
			item.toggleClass('is-hidden', !visible);
			item.setAttribute('role', 'checkbox');
			item.setAttribute('aria-checked', String(visible));
			item.tabIndex = 0;
			const box = item.createSpan({ cls: 'sbm-tcal-filter-cal-box' });
			box.style.setProperty('--dot-color', cal.color);
			if (visible) setIcon(box, 'check');
			const name = item.createSpan({ cls: 'sbm-tcal-filter-cal-name', text: cal.name });
			if (cal.role === 'other_person' && cal.ownerName) name.createSpan({ cls: 'sbm-tcal-filter-owner', text: ` · ${cal.ownerName}` });
			const toggle = () => this.apply(filter.showEvents ? toggleCalendarInFilter(filter, cal.id, legend) : soloCalendar(filter, cal.id, legend));
			item.addEventListener('click', toggle);
			item.addEventListener('keydown', (e) => {
				if (e.key === 'Enter' || e.key === ' ') {
					e.preventDefault();
					toggle();
				}
			});
			if (cal.role !== 'ignore') item.createSpan({ cls: 'sbm-tcal-filter-cal-role', text: t(`cf.one.${cal.role}`) });
			if (legend.length > 1) {
				const only = item.createEl('button', { cls: 'sbm-tcal-filter-only', text: t('filter.only') });
				only.title = t('filter.onlyThis');
				only.addEventListener('click', (e) => {
					e.stopPropagation();
					this.apply(soloCalendar(filter, cal.id, legend));
				});
			}
		}
	}

	private renderTaskGroups(parent: HTMLElement, filter: CalendarFilter): void {
		const matrix = this.host.matrixEnabled();
		const options = taskGroupOptions(matrix);
		const selected = activeTaskGroups(filter, matrix);
		const sec = this.section(parent, matrix ? t('filter.quadrants') : t('filter.priorities'), selected ? '' : t('filter.allTasks'));
		const row = sec.createDiv({ cls: 'sbm-tcal-filter-chips' });
		for (const opt of options) {
			const active = selected?.has(opt.key) ?? false;
			this.chip(row, opt.label, {
				active,
				color: opt.color,
				icon: matrix ? undefined : GROUP_ICONS[opt.key],
				onClick: () => {
					const next = new Set(selected ?? []);
					if (next.has(opt.key)) next.delete(opt.key);
					else next.add(opt.key);
					// Toutes cochées = aucun filtre
					const keys = next.size === options.length ? [] : [...next];
					this.apply({ ...filter, taskGroups: keys });
				}
			});
		}
	}

	/** Personnes dans les tâches : les miennes, toutes celles qui mentionnent quelqu'un, ou une personne. */
	private renderDelegation(parent: HTMLElement, filter: CalendarFilter): void {
		const kept = new Set(filter.delegation || []);
		const people = this.host.knownDelegators();
		const labels = DelegationFeature.labels();
		const defaultHint = DelegationFeature.hidesOthers() ? t('filter.mineHint') : t('filter.allTasks');
		const sec = this.section(parent, labels.section, kept.size ? '' : defaultHint);
		const row = sec.createDiv({ cls: 'sbm-tcal-filter-chips' });
		const toggle = (key: string) => {
			const next = new Set(kept);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			// La puce « autres » englobe chaque personne : on garde l'un ou l'autre
			if (key === DELEGATION_OTHERS && next.has(key)) [...next].filter(k => k.startsWith('person:')).forEach(k => next.delete(k));
			if (key.startsWith('person:') && next.has(key)) next.delete(DELEGATION_OTHERS);
			this.apply({ ...filter, delegation: [...next] });
		};
		this.chip(row, t('filter.mine'), { active: kept.has(DELEGATION_SELF), icon: 'user', onClick: () => toggle(DELEGATION_SELF) });
		this.chip(row, labels.othersChip, { active: kept.has(DELEGATION_OTHERS), icon: 'users', onClick: () => toggle(DELEGATION_OTHERS) });
		for (const person of people.slice(0, 12)) {
			this.chip(row, person.name, {
				active: kept.has(person.key) || kept.has(DELEGATION_OTHERS),
				icon: 'user-check',
				title: t('filter.personCount', { count: person.count, desc: labels.describe(person.name) }),
				onClick: () => toggle(person.key)
			});
		}
		if (!people.length) {
			sec.createDiv({ cls: 'sbm-tcal-filter-hint', text: t('filter.noMentions', { token: DelegationFeature.getToken() }) });
		}
	}
}
