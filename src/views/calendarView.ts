import { t, dateLocale } from '../i18n';
import { openSettingsTab } from '../utils/obsidianInternals';
import { ItemView, WorkspaceLeaf, Notice, setIcon, Modal, App } from 'obsidian';
import { GoogleCalendarEvent, CalendarViewType } from '../models/googleCalendar';
import { GoogleCalendarService } from '../services/googleCalendarService';
import { addMinutesToClock, resolveEventEnd } from '../services/calendarEventsService';
import { CalendarDate } from '../services/taskCalendarService';
import SecondBrainPlugin from '../main';

import { addFormFooter, addFormSource } from './formParts';
import { asyncHandler } from '../utils/asyncHandler';
import { ConfirmModal } from '../modals/confirmModal';
import { localYmd } from '../utils/date';
export const VIEW_TYPE_CALENDAR = 'sbm-calendar-view';

export class CalendarView extends ItemView {
	private plugin: SecondBrainPlugin;
	private currentViewMode: CalendarViewType = 'day';
	private currentDate: Date = new Date();
	private miniCalMonth: Date = new Date();
	private allMonthEvents: GoogleCalendarEvent[] = [];
	private monthlyEventsMap: Map<string, GoogleCalendarEvent[]> = new Map();
	private isLoading = false;

	constructor(leaf: WorkspaceLeaf, plugin: SecondBrainPlugin) {
		super(leaf);
		this.plugin = plugin;
		this.miniCalMonth = new Date(this.currentDate.getFullYear(), this.currentDate.getMonth(), 1);
	}

	getViewType(): string {
		return VIEW_TYPE_CALENDAR;
	}

	getDisplayText(): string {
		return t('view.googleCalendar');
	}

	getIcon(): string {
		return 'calendar';
	}

	async onOpen(): Promise<void> {
		await this.refreshEvents();
	}

	public async refreshEvents(): Promise<void> {
		this.isLoading = true;
		await this.render();

		if (this.plugin.settings.googleRefreshToken && this.plugin.settings.googleClientId && this.plugin.settings.googleClientSecret) {
			try {
				const year = this.miniCalMonth.getFullYear();
				const month = this.miniCalMonth.getMonth();
				const startOfMonth = new Date(year, month, 1);
				const endOfMonth = new Date(year, month + 1, 0, 23, 59, 59, 999);

				// Période couvrant le mois visible + 30 jours supplémentaires pour la vue Planning
				const timeMin = new Date(startOfMonth.getTime() - 7 * 86400000).toISOString();
				const timeMax = new Date(endOfMonth.getTime() + 35 * 86400000).toISOString();

				this.allMonthEvents = await GoogleCalendarService.getEvents(this.plugin.settings, {
					timeMin,
					timeMax
				});

				// Indexation par date YYYY-MM-DD
				this.monthlyEventsMap.clear();
				this.allMonthEvents.forEach(ev => {
					const dateKey = ev.start.date || (ev.start.dateTime ? ev.start.dateTime.split('T')[0] : '');
					if (dateKey) {
						if (!this.monthlyEventsMap.has(dateKey)) {
							this.monthlyEventsMap.set(dateKey, []);
						}
						this.monthlyEventsMap.get(dateKey)!.push(ev);
					}
				});
			} catch (err: unknown) {
				const msg = err instanceof Error ? err.message : String(err);
				console.warn('[Second Brain Manager] Erreur chargement agenda:', err);
				new Notice(t('gcal.loadError', { message: msg }));
			}
		}

		this.isLoading = false;
		await this.render();
	}

	private getEventsForCurrentView(): GoogleCalendarEvent[] {
		const { timeMin, timeMax } = this.calculateDateRange();
		const minStr = this.formatDateKey(timeMin);
		const maxStr = this.formatDateKey(timeMax);

		return this.allMonthEvents.filter(ev => {
			const evDate = ev.start.date || (ev.start.dateTime ? ev.start.dateTime.split('T')[0] : '');
			return evDate >= minStr && evDate <= maxStr;
		});
	}

	private calculateDateRange(): { timeMin: Date; timeMax: Date } {
		const base = new Date(this.currentDate);
		base.setHours(0, 0, 0, 0);

		if (this.currentViewMode === 'day') {
			const timeMin = new Date(base);
			const timeMax = new Date(base);
			timeMax.setHours(23, 59, 59, 999);
			return { timeMin, timeMax };
		} else if (this.currentViewMode === 'week') {
			const dayOfWeek = (base.getDay() + 6) % 7; // Lundi = 0
			const timeMin = new Date(base);
			timeMin.setDate(timeMin.getDate() - dayOfWeek);
			const timeMax = new Date(timeMin);
			timeMax.setDate(timeMax.getDate() + 6);
			timeMax.setHours(23, 59, 59, 999);
			return { timeMin, timeMax };
		} else {
			// Planning : flux chronologique continu des 30 prochains jours
			const timeMin = new Date(base);
			const timeMax = new Date(base);
			timeMax.setDate(timeMax.getDate() + 30);
			timeMax.setHours(23, 59, 59, 999);
			return { timeMin, timeMax };
		}
	}

	async render(): Promise<void> {
		const container = this.containerEl.children[1] as HTMLElement;
		container.empty();
		container.addClass('sbm-calendar-view-container');

		// 1. Header avec navigation et contrôles
		const headerEl = container.createDiv({ cls: 'sbm-calendar-header' });

		const navRow = headerEl.createDiv({ cls: 'sbm-calendar-nav-row' });
		
		const titleGroup = navRow.createDiv({ cls: 'sbm-calendar-title-group' });
		const calIcon = titleGroup.createSpan({ cls: 'sbm-calendar-header-icon' });
		setIcon(calIcon, 'calendar');
		titleGroup.createEl('h3', { text: t('view.googleCalendar'), cls: 'sbm-calendar-main-title' });

		const controlsGroup = navRow.createDiv({ cls: 'sbm-calendar-controls-group' });

		// Boutons de navigation temporelle
		const prevBtn = controlsGroup.createEl('button', { cls: 'sbm-cal-nav-btn', title: t('gcal.prev') });
		setIcon(prevBtn, 'chevron-left');
		prevBtn.addEventListener('click', asyncHandler(async () => {
			this.navigateTime(-1);
			await this.refreshEvents();
		}));

		const todayBtn = controlsGroup.createEl('button', { cls: 'sbm-cal-nav-btn sbm-cal-today-btn', text: t('date.today') });
		todayBtn.addEventListener('click', asyncHandler(async () => {
			this.currentDate = new Date();
			this.miniCalMonth = new Date(this.currentDate.getFullYear(), this.currentDate.getMonth(), 1);
			await this.refreshEvents();
		}));

		const nextBtn = controlsGroup.createEl('button', { cls: 'sbm-cal-nav-btn', title: t('gcal.next') });
		setIcon(nextBtn, 'chevron-right');
		nextBtn.addEventListener('click', asyncHandler(async () => {
			this.navigateTime(1);
			await this.refreshEvents();
		}));

		// Sélecteur de mode de vue (Jour / Semaine / Planning)
		const modeGroup = controlsGroup.createDiv({ cls: 'sbm-cal-mode-selector' });
		const modes: Array<{ id: CalendarViewType; label: string }> = [
			{ id: 'day', label: t('gcal.day') },
			{ id: 'week', label: t('gcal.week') },
			{ id: 'schedule', label: t('gcal.schedule') }
		];

		modes.forEach(m => {
			const btn = modeGroup.createEl('button', {
				cls: `sbm-cal-mode-btn ${this.currentViewMode === m.id ? 'is-active' : ''}`,
				text: m.label
			});
			btn.addEventListener('click', asyncHandler(async () => {
				this.currentViewMode = m.id;
				await this.refreshEvents();
			}));
		});

		// Bouton Ajouter Événement
		const addEventBtn = controlsGroup.createEl('button', { cls: 'sbm-cal-action-btn mod-cta', title: t('gcal.addEvent') });
		setIcon(addEventBtn, 'plus');
		addEventBtn.createSpan({ text: t('gcal.event') });
		addEventBtn.addEventListener('click', () => {
			const selectedDateStr = this.formatDateKey(this.currentDate);
			new CalendarEventModal(this.app, this.plugin, undefined, selectedDateStr, async () => {
				await this.refreshEvents();
			}).open();
		});

		// Bouton Actualiser
		const refreshBtn = controlsGroup.createEl('button', { cls: 'sbm-cal-action-btn', title: t('gcal.refresh') });
		setIcon(refreshBtn, 'rotate-cw');
		if (this.isLoading) refreshBtn.addClass('is-loading');
		refreshBtn.addEventListener('click', asyncHandler(async () => {
			await this.refreshEvents();
		}));

		// 2. Corps de la vue
		const bodyEl = container.createDiv({ cls: 'sbm-calendar-body' });

		if (!this.plugin.settings.googleRefreshToken) {
			this.renderNotConnectedCard(bodyEl);
			return;
		}

		// Rendu du Mini-Calendrier interactif compact (idéal pour sidebar)
		this.renderMiniCalendar(bodyEl);

		if (this.isLoading) {
			const loadingEl = bodyEl.createDiv({ cls: 'sbm-cal-loading-state' });
			loadingEl.createDiv({ cls: 'sbm-cal-spinner' });
			loadingEl.createSpan({ text: t('gcal.loading') });
			return;
		}

		// 3. Section des événements affichés en dessous selon le mode
		const eventsSection = bodyEl.createDiv({ cls: 'sbm-cal-events-container' });

		const periodHeader = eventsSection.createDiv({ cls: 'sbm-calendar-date-label-row' });
		periodHeader.createSpan({ text: this.getPeriodDisplayLabel(), cls: 'sbm-calendar-period-label' });

		const visibleEvents = this.getEventsForCurrentView();

		if (this.currentViewMode === 'week') {
			this.renderWeekView(eventsSection);
		} else if (this.currentViewMode === 'schedule') {
			if (visibleEvents.length === 0) {
				this.renderEmptyState(eventsSection);
			} else {
				this.renderScheduleView(eventsSection, visibleEvents);
			}
		} else {
			// Mode Jour
			if (visibleEvents.length === 0) {
				this.renderEmptyState(eventsSection);
			} else {
				this.renderDayView(eventsSection, visibleEvents);
			}
		}
	}

	private renderEmptyState(parentEl: HTMLElement): void {
		const emptyEl = parentEl.createDiv({ cls: 'sbm-cal-empty-state' });
		setIcon(emptyEl.createDiv({ cls: 'sbm-cal-empty-icon' }), 'calendar-x');
		emptyEl.createEl('h4', { text: t('gcal.noEvents') });
		emptyEl.createEl('p', { text: t('gcal.free') });
		const createBtn = emptyEl.createEl('button', { cls: 'mod-cta', text: t('gcal.createEvent') });
		createBtn.addEventListener('click', () => {
			const selectedDateStr = this.formatDateKey(this.currentDate);
			new CalendarEventModal(this.app, this.plugin, undefined, selectedDateStr, async () => {
				await this.refreshEvents();
			}).open();
		});
	}

	/**
	 * Rendu du mini-calendrier mensuel compact adapté à la barre latérale
	 */
	private renderMiniCalendar(parentEl: HTMLElement): void {
		const miniCalWrap = parentEl.createDiv({ cls: 'sbm-mini-cal-wrapper' });

		// En-tête du mini-calendrier (Mois Année + Navigation)
		const miniHeader = miniCalWrap.createDiv({ cls: 'sbm-mini-cal-header' });

		const prevMonthBtn = miniHeader.createEl('button', { cls: 'sbm-mini-cal-nav-btn', title: t('gcal.prevMonth') });
		setIcon(prevMonthBtn, 'chevron-left');
		prevMonthBtn.addEventListener('click', asyncHandler(async () => {
			this.miniCalMonth.setMonth(this.miniCalMonth.getMonth() - 1);
			await this.refreshEvents();
		}));

		const monthLabel = miniHeader.createSpan({ cls: 'sbm-mini-cal-month-label' });
		const monthName = this.miniCalMonth.toLocaleDateString(dateLocale(), { month: 'long', year: 'numeric' });
		monthLabel.setText(monthName.charAt(0).toUpperCase() + monthName.slice(1));
		monthLabel.addEventListener('click', asyncHandler(async () => {
			this.currentDate = new Date();
			this.miniCalMonth = new Date(this.currentDate.getFullYear(), this.currentDate.getMonth(), 1);
			await this.refreshEvents();
		}));

		const nextMonthBtn = miniHeader.createEl('button', { cls: 'sbm-mini-cal-nav-btn', title: t('gcal.nextMonth') });
		setIcon(nextMonthBtn, 'chevron-right');
		nextMonthBtn.addEventListener('click', asyncHandler(async () => {
			this.miniCalMonth.setMonth(this.miniCalMonth.getMonth() + 1);
			await this.refreshEvents();
		}));

		// Grille des jours
		const grid = miniCalWrap.createDiv({ cls: 'sbm-mini-cal-grid' });

		// En-têtes (Lu, Ma, Me...)
		const dayNames = t('gcal.dayNames').split(',');
		dayNames.forEach(name => {
			grid.createDiv({ cls: 'sbm-mini-cal-day-name', text: name });
		});

		const year = this.miniCalMonth.getFullYear();
		const month = this.miniCalMonth.getMonth();
		const firstDayOfMonth = new Date(year, month, 1);
		const lastDayOfMonth = new Date(year, month + 1, 0);

		const startDayOfWeek = (firstDayOfMonth.getDay() + 6) % 7; // Lundi = 0

		const todayStr = this.formatDateKey(new Date());
		const selectedStr = this.formatDateKey(this.currentDate);

		// Jours du mois précédent
		const prevMonthLastDay = new Date(year, month, 0).getDate();
		for (let i = startDayOfWeek - 1; i >= 0; i--) {
			const dayNum = prevMonthLastDay - i;
			const cellDate = new Date(year, month - 1, dayNum);
			this.renderMiniCalCell(grid, cellDate, true, todayStr, selectedStr);
		}

		// Jours du mois en cours
		for (let dayNum = 1; dayNum <= lastDayOfMonth.getDate(); dayNum++) {
			const cellDate = new Date(year, month, dayNum);
			this.renderMiniCalCell(grid, cellDate, false, todayStr, selectedStr);
		}

		// Jours du mois suivant
		const totalRendered = startDayOfWeek + lastDayOfMonth.getDate();
		const remaining = (7 - (totalRendered % 7)) % 7;
		for (let dayNum = 1; dayNum <= remaining; dayNum++) {
			const cellDate = new Date(year, month + 1, dayNum);
			this.renderMiniCalCell(grid, cellDate, true, todayStr, selectedStr);
		}
	}

	private renderMiniCalCell(
		gridEl: HTMLElement,
		date: Date,
		isOtherMonth: boolean,
		todayStr: string,
		selectedStr: string
	): void {
		const dateStr = this.formatDateKey(date);
		const dayEvents = this.monthlyEventsMap.get(dateStr) || [];
		const hasEvents = dayEvents.length > 0;
		const isToday = dateStr === todayStr;
		const isSelected = dateStr === selectedStr;

		const cell = gridEl.createDiv({
			cls: `sbm-mini-cal-cell ${isOtherMonth ? 'is-other-month' : ''} ${isToday ? 'is-today' : ''} ${isSelected ? 'is-selected' : ''} ${hasEvents ? 'has-events' : ''}`
		});

		// Numéro du jour
		cell.createSpan({ cls: 'sbm-mini-cal-day-num', text: String(date.getDate()) });

		// Point(s) indicateur(s) d'événements
		if (hasEvents) {
			const dotsWrap = cell.createDiv({ cls: 'sbm-mini-cal-dots' });
			const dotCount = Math.min(dayEvents.length, 3);
			for (let i = 0; i < dotCount; i++) {
				dotsWrap.createSpan({ cls: 'sbm-mini-cal-dot' });
			}

			const eventSummaries = dayEvents.map(e => `• ${e.summary}`).join('\n');
			cell.title = t('gcal.cellTitle', { date: date.toLocaleDateString(dateLocale(), { weekday: 'long', day: 'numeric', month: 'long' }), count: dayEvents.length, list: eventSummaries });
		} else {
			cell.title = date.toLocaleDateString(dateLocale(), { weekday: 'long', day: 'numeric', month: 'long' });
		}

		// Clic sur la date -> Déplace la sélection sur ce jour et bascule en mode Jour
		cell.addEventListener('click', asyncHandler(async () => {
			this.currentDate = new Date(date);
			this.currentViewMode = 'day';
			await this.refreshEvents();
		}));
	}

	/**
	 * VUE JOUR : Affiche les événements de la journée sélectionnée
	 */
	private renderDayView(parentEl: HTMLElement, eventsToRender: GoogleCalendarEvent[]): void {
		const dayContainer = parentEl.createDiv({ cls: 'sbm-cal-day-view' });
		eventsToRender.forEach(ev => {
			this.renderEventCard(dayContainer, ev);
		});
	}

	/**
	 * VUE SEMAINE : Présentation des 7 jours de la semaine (Lundi à Dimanche)
	 * Permet de visualiser les jours chargés et les jours libres en un coup d'œil.
	 */
	private renderWeekView(parentEl: HTMLElement): void {
		const { timeMin } = this.calculateDateRange();
		const monday = new Date(timeMin);

		const weekContainer = parentEl.createDiv({ cls: 'sbm-cal-week-view' });

		const todayStr = this.formatDateKey(new Date());
		const selectedStr = this.formatDateKey(this.currentDate);

		for (let i = 0; i < 7; i++) {
			const dayDate = new Date(monday);
			dayDate.setDate(dayDate.getDate() + i);
			const dateKey = this.formatDateKey(dayDate);
			const dayEvents = this.monthlyEventsMap.get(dateKey) || [];

			const isToday = dateKey === todayStr;
			const isSelected = dateKey === selectedStr;
			const hasEvents = dayEvents.length > 0;

			const dayCard = weekContainer.createDiv({
				cls: `sbm-week-day-card ${isToday ? 'is-today' : ''} ${isSelected ? 'is-selected' : ''} ${hasEvents ? 'has-events' : 'is-free'}`
			});

			const dayHeader = dayCard.createDiv({ cls: 'sbm-week-day-header' });
			const dayLabel = dayDate.toLocaleDateString(dateLocale(), { weekday: 'long', day: 'numeric', month: 'short' });
			dayHeader.createSpan({
				cls: `sbm-week-day-title ${isToday ? 'is-today' : ''}`,
				text: isToday ? t('gcal.todayLabel', { date: dayLabel }) : dayLabel.charAt(0).toUpperCase() + dayLabel.slice(1)
			});

			const headerRight = dayHeader.createDiv({ cls: 'sbm-week-day-header-right' });
			if (hasEvents) {
				headerRight.createSpan({ cls: 'sbm-week-events-badge', text: t('gcal.appts', { count: dayEvents.length }) });
			} else {
				headerRight.createSpan({ cls: 'sbm-week-free-badge', text: t('gcal.freeBadge') });
			}

			const addBtn = headerRight.createEl('button', { cls: 'sbm-week-quick-add', title: t('gcal.addOnDay') });
			setIcon(addBtn, 'plus');
			addBtn.addEventListener('click', (e) => {
				e.stopPropagation();
				new CalendarEventModal(this.app, this.plugin, undefined, dateKey, async () => {
					await this.refreshEvents();
				}).open();
			});

			if (hasEvents) {
				const eventsList = dayCard.createDiv({ cls: 'sbm-week-day-events-list' });
				dayEvents.forEach(ev => {
					this.renderEventCard(eventsList, ev);
				});
			}

			// Clic sur l'en-tête pour zoomer sur la vue Jour
			dayHeader.addEventListener('click', asyncHandler(async () => {
				this.currentDate = new Date(dayDate);
				this.currentViewMode = 'day';
				await this.refreshEvents();
			}));
		}
	}

	/**
	 * VUE PLANNING : Flux continu d'agenda des prochains rendez-vous sur 30 jours
	 * avec badges de temps relatif (Aujourd'hui, Demain, Dans X jours...).
	 */
	private renderScheduleView(parentEl: HTMLElement, eventsToRender: GoogleCalendarEvent[]): void {
		const scheduleContainer = parentEl.createDiv({ cls: 'sbm-cal-schedule-view' });

		// Groupement par date
		const grouped = new Map<string, GoogleCalendarEvent[]>();
		eventsToRender.forEach(ev => {
			const dateKey = ev.start.date || (ev.start.dateTime ? ev.start.dateTime.split('T')[0] : t('gcal.noDate'));
			if (!grouped.has(dateKey)) {
				grouped.set(dateKey, []);
			}
			grouped.get(dateKey)!.push(ev);
		});

		const sortedDates = Array.from(grouped.keys()).sort();
		const todayStr = this.formatDateKey(new Date());

		sortedDates.forEach(dateKey => {
			const dayEvents = grouped.get(dateKey)!;
			const section = scheduleContainer.createDiv({ cls: 'sbm-schedule-section' });

			// Calcul de proximité temporelle relative
			let relativeLabel = '';
			const d = new Date(`${dateKey}T00:00:00`);
			const diffDays = Math.round((d.getTime() - new Date(`${todayStr}T00:00:00`).getTime()) / 86400000);

			if (diffDays === 0) relativeLabel = t('date.today');
			else if (diffDays === 1) relativeLabel = t('date.tomorrow');
			else if (diffDays === -1) relativeLabel = t('date.yesterday');
			else if (diffDays > 1 && diffDays <= 6) relativeLabel = t('gcal.inDays', { count: diffDays });
			else if (diffDays >= 7 && diffDays <= 13) relativeLabel = t('gcal.nextWeek');
			else if (diffDays >= 14) relativeLabel = t('gcal.inWeeks', { count: Math.round(diffDays / 7) });

			const sectionHeader = section.createDiv({ cls: 'sbm-schedule-header' });
			const formattedDate = d.toLocaleDateString(dateLocale(), { weekday: 'long', day: 'numeric', month: 'long' });
			const titleText = formattedDate.charAt(0).toUpperCase() + formattedDate.slice(1);

			const leftGroup = sectionHeader.createDiv({ cls: 'sbm-schedule-header-left' });
			leftGroup.createSpan({ cls: `sbm-schedule-date-title ${diffDays === 0 ? 'is-today' : ''}`, text: titleText });
			if (relativeLabel) {
				leftGroup.createSpan({ cls: `sbm-schedule-rel-badge ${diffDays === 0 ? 'is-today' : ''}`, text: relativeLabel });
			}

			sectionHeader.createSpan({ cls: 'sbm-schedule-count', text: t('gcal.eventCount', { count: dayEvents.length }) });

			const eventsGrid = section.createDiv({ cls: 'sbm-schedule-events-grid' });
			dayEvents.forEach(ev => {
				this.renderEventCard(eventsGrid, ev);
			});
		});
	}

	private formatDateKey(d: Date): string {
		const y = d.getFullYear();
		const m = String(d.getMonth() + 1).padStart(2, '0');
		const day = String(d.getDate()).padStart(2, '0');
		return `${y}-${m}-${day}`;
	}

	private navigateTime(direction: number): void {
		if (this.currentViewMode === 'day') {
			this.currentDate.setDate(this.currentDate.getDate() + direction);
		} else if (this.currentViewMode === 'week') {
			this.currentDate.setDate(this.currentDate.getDate() + direction * 7);
		} else {
			this.currentDate.setDate(this.currentDate.getDate() + direction * 30);
		}
		this.miniCalMonth = new Date(this.currentDate.getFullYear(), this.currentDate.getMonth(), 1);
	}

	private getPeriodDisplayLabel(): string {
		const options: Intl.DateTimeFormatOptions = { weekday: 'long', day: 'numeric', month: 'long' };
		if (this.currentViewMode === 'day') {
			const isToday = this.formatDateKey(this.currentDate) === this.formatDateKey(new Date());
			const formatted = this.currentDate.toLocaleDateString(dateLocale(), options);
			const title = formatted.charAt(0).toUpperCase() + formatted.slice(1);
			return isToday ? t('gcal.todayTitle', { date: title }) : `📅 ${title}`;
		} else if (this.currentViewMode === 'week') {
			const { timeMin, timeMax } = this.calculateDateRange();
			const startStr = timeMin.toLocaleDateString(dateLocale(), { day: 'numeric', month: 'short' });
			const endStr = timeMax.toLocaleDateString(dateLocale(), { day: 'numeric', month: 'short' });
			return t('gcal.weekOf', { start: startStr, end: endStr });
		} else {
			return t('gcal.next30');
		}
	}

	private renderNotConnectedCard(parentEl: HTMLElement): void {
		const card = parentEl.createDiv({ cls: 'sbm-cal-connect-card' });
		const iconSpan = card.createDiv({ cls: 'sbm-cal-connect-icon' });
		setIcon(iconSpan, 'calendar-off');

		card.createEl('h3', { text: t('gcal.notConnected') });
		card.createEl('p', {
			text: t('gcal.connectDesc')
		});

		const actionsRow = card.createDiv({ cls: 'sbm-cal-connect-actions' });

		const hasCredentials = !!(this.plugin.settings.googleClientId && this.plugin.settings.googleClientSecret);

		if (hasCredentials) {
			const loginBtn = actionsRow.createEl('button', {
				cls: 'mod-cta sbm-cal-login-btn',
				text: t('gcal.connect')
			});
			loginBtn.addEventListener('click', asyncHandler(async () => {
				loginBtn.disabled = true;
				loginBtn.setText(t('gcal.connecting'));
				await GoogleCalendarService.startGoogleLogin(this.plugin, asyncHandler(async (success) => {
					loginBtn.disabled = false;
					loginBtn.setText(t('gcal.connect'));
					if (success) {
						await this.refreshEvents();
					}
				}));
			}));
		}

		const settingsBtn = actionsRow.createEl('button', {
			text: hasCredentials ? t('gcal.settings') : t('gcal.enterCreds'),
			cls: hasCredentials ? '' : 'mod-cta'
		});
		settingsBtn.addEventListener('click', () => {
			openSettingsTab(this.app, this.plugin.manifest.id);
		});
	}

	private renderEventCard(parentEl: HTMLElement, ev: GoogleCalendarEvent): void {
		const card = parentEl.createDiv({ cls: 'sbm-cal-event-card' });

		// Horaires
		let timeStr = t('gcal.allDay');
		if (ev.start.dateTime && ev.end.dateTime) {
			const startTime = new Date(ev.start.dateTime).toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit' });
			const endTime = new Date(ev.end.dateTime).toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit' });
			timeStr = `${startTime} - ${endTime}`;
		}

		card.createSpan({ cls: `sbm-cal-time-badge ${ev.allDay ? 'all-day' : ''}`, text: timeStr });

		const contentWrap = card.createDiv({ cls: 'sbm-cal-card-content' });
		contentWrap.createEl('h4', { cls: 'sbm-cal-card-title', text: ev.summary });

		if (ev.location) {
			const locSpan = contentWrap.createDiv({ cls: 'sbm-cal-location-pill' });
			setIcon(locSpan.createSpan({ cls: 'sbm-cal-loc-icon' }), 'map-pin');
			locSpan.createSpan({ text: ev.location });
		}

		if (ev.description) {
			contentWrap.createDiv({ cls: 'sbm-cal-desc-preview', text: ev.description.slice(0, 120) });
		}

		if (ev.calendarName) {
			contentWrap.createSpan({ cls: 'sbm-cal-source-badge', text: `📅 ${ev.calendarName}` });
		}

		const confirmDelete = () => new ConfirmModal(this.app, t('gcal.deleteConfirm', { title: ev.summary }), t('gcal.deleteDesc'), asyncHandler(async () => {
			try {
				await GoogleCalendarService.deleteEvent(this.plugin.settings, ev.id, ev.calendarId);
				new Notice(t('gcal.deleted', { title: ev.summary }));
				await this.refreshEvents();
			} catch (err: unknown) {
				const msg = err instanceof Error ? err.message : String(err);
				new Notice(t('gcal.deleteError', { message: msg }));
			}
		})).open();

		// Actions rapides
		const actionsWrap = card.createDiv({ cls: 'sbm-cal-card-actions' });

		const editBtn = actionsWrap.createEl('button', { cls: 'sbm-cal-item-action-btn', title: t('common.edit') });
		setIcon(editBtn, 'edit-2');
		editBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			new CalendarEventModal(this.app, this.plugin, ev, undefined, async () => {
				await this.refreshEvents();
			}, undefined, undefined, confirmDelete).open();
		});

		const deleteBtn = actionsWrap.createEl('button', { cls: 'sbm-cal-item-action-btn is-delete', title: t('common.delete') });
		setIcon(deleteBtn, 'trash-2');
		deleteBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			confirmDelete();
		});

		if (ev.htmlLink) {
			const linkBtn = actionsWrap.createEl('a', { cls: 'sbm-cal-item-action-btn', href: ev.htmlLink, title: t('gcal.openInGoogle') });
			setIcon(linkBtn, 'external-link');
		}
	}
}

export class CalendarEventModal extends Modal {
	private plugin: SecondBrainPlugin;
	private existingEvent?: GoogleCalendarEvent;
	private presetDate?: string;
	private onSaved: () => Promise<void>;

	private titleInput!: HTMLInputElement;
	private startDateInput!: HTMLInputElement;
	private startTimeInput!: HTMLInputElement;
	private endDateInput!: HTMLInputElement;
	private endTimeInput!: HTMLInputElement;
	private allDayToggle!: HTMLInputElement;
	private locationInput!: HTMLInputElement;
	private descInput!: HTMLTextAreaElement;

	private presetTime?: string;
	private presetEndTime?: string;

	constructor(
		app: App,
		plugin: SecondBrainPlugin,
		existingEvent?: GoogleCalendarEvent,
		presetDate?: string,
		onSaved?: () => Promise<void>,
		presetTime?: string,
		presetEndTime?: string,
		/** Demande de suppression (avec sa confirmation) ; sans elle, pas de bouton « Supprimer » */
		private onDelete?: () => void
	) {
		super(app);
		this.modalEl.addClass('sbm-modal', 'sbm-form-modal');
		this.plugin = plugin;
		this.existingEvent = existingEvent;
		this.presetDate = presetDate;
		this.onSaved = onSaved || (async () => {});
		this.presetTime = presetTime;
		this.presetEndTime = presetEndTime;
	}

	/** Durée proposée par défaut pour un nouvel événement (minutes). */
	private static readonly DEFAULT_DURATION = 60;

	/**
	 * Heure de fin proposée à l'ouverture : celle de l'événement en modification, la plage choisie
	 * dans la grille en création, sinon une heure après le début.
	 */
	private defaultEndTime(startTime: string): string {
		const ev = this.existingEvent;
		if (ev?.end?.dateTime) {
			const end = new Date(ev.end.dateTime);
			if (!isNaN(end.getTime())) {
				return `${String(end.getHours()).padStart(2, '0')}:${String(end.getMinutes()).padStart(2, '0')}`;
			}
		}
		if (!ev && this.presetEndTime) return this.presetEndTime;
		return addMinutesToClock(startTime, CalendarEventModal.DEFAULT_DURATION);
	}

	/** Écart en minutes entre deux heures HH:MM (négatif si la seconde précède la première). */
	private static clockDiff(from: string, to: string): number | null {
		const parse = (v: string) => {
			const m = /^(\d{1,2}):(\d{2})$/.exec(v.trim());
			return m ? Number(m[1]) * 60 + Number(m[2]) : null;
		};
		const a = parse(from);
		const b = parse(to);
		return a === null || b === null ? null : b - a;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('sbm-cal-event-modal');

		const isEdit = !!this.existingEvent;
		this.titleEl.setText(isEdit ? t('gcal.editTitle') : t('gcal.newTitle'));
		if (this.existingEvent?.calendarName) addFormSource(contentEl, { icon: 'calendar', text: this.existingEvent.calendarName });

		const form = contentEl.createEl('form', { cls: 'sbm-entry-form' });

		// Titre
		const titleGroup = form.createDiv({ cls: 'sbm-entry-field' });
		titleGroup.createEl('label', { text: t('gcal.titleLabel') });
		this.titleInput = titleGroup.createEl('input', { type: 'text', placeholder: t('gcal.titlePlaceholder'), value: this.existingEvent?.summary || '' });
		this.titleInput.required = true;

		// Date & Heure
		const now = new Date();
		const defaultDate = this.presetDate || localYmd(now);
		const defaultTime = this.presetTime || `${String(now.getHours()).padStart(2, '0')}:00`;

		const defaultStartDateTime = this.existingEvent?.start.dateTime;
		const defaultStartDate = this.existingEvent?.start.date || (defaultStartDateTime ? defaultStartDateTime.split('T')[0] : defaultDate);
		const defaultStartTime = defaultStartDateTime ? defaultStartDateTime.split('T')[1].slice(0, 5) : defaultTime;

		const isAllDayInit = this.existingEvent ? this.existingEvent.allDay : false;

		const allDayRow = form.createDiv({ cls: 'sbm-form-group-inline' });
		this.allDayToggle = allDayRow.createEl('input', { type: 'checkbox', attr: { id: 'sbm-cal-all-day' } });
		this.allDayToggle.checked = isAllDayInit;
		allDayRow.createEl('label', { text: t('gcal.allDayLabel'), attr: { for: 'sbm-cal-all-day' } });

		const startRow = form.createDiv({ cls: 'sbm-entry-row' });
		const startDateGroup = startRow.createDiv({ cls: 'sbm-entry-field' });
		startDateGroup.createEl('label', { text: t('gcal.day') });
		this.startDateInput = startDateGroup.createEl('input', { type: 'date', value: defaultStartDate });

		const startTimeGroup = startRow.createDiv({ cls: 'sbm-entry-field' });
		startTimeGroup.createEl('label', { text: t('entry.start') });
		this.startTimeInput = startTimeGroup.createEl('input', { type: 'time', value: defaultStartTime });

		const endTimeGroup = startRow.createDiv({ cls: 'sbm-entry-field' });
		endTimeGroup.createEl('label', { text: t('entry.end').trim() });
		this.endTimeInput = endTimeGroup.createEl('input', { type: 'time', value: this.defaultEndTime(defaultStartTime) });
		const endHint = endTimeGroup.createDiv({ cls: 'sbm-form-hint' });

		/** Prévient quand la fin passe au lendemain (ex. 23:00 → 00:30). */
		const refreshEndHint = () => {
			const diff = CalendarEventModal.clockDiff(this.startTimeInput.value, this.endTimeInput.value);
			endHint.toggleClass('is-visible', diff !== null && diff <= 0);
			endHint.setText(diff !== null && diff <= 0 ? t('gcal.nextDay') : '');
		};
		refreshEndHint();

		// Heure de fin pas encore touchée : elle suit le début pour garder la même durée
		let endTouched = false;
		this.endTimeInput.addEventListener('input', () => {
			endTouched = true;
			refreshEndHint();
		});
		let previousStart = this.startTimeInput.value;
		this.startTimeInput.addEventListener('input', () => {
			if (!endTouched) {
				const duration = CalendarEventModal.clockDiff(previousStart, this.endTimeInput.value);
				if (duration !== null && duration > 0) {
					this.endTimeInput.value = addMinutesToClock(this.startTimeInput.value, duration);
				}
			}
			previousStart = this.startTimeInput.value;
			refreshEndHint();
		});

		const toggleTimeFields = (allDay: boolean) => {
			startTimeGroup.toggle(!allDay);
			endTimeGroup.toggle(!allDay);
		};
		toggleTimeFields(isAllDayInit);

		this.allDayToggle.addEventListener('change', () => {
			toggleTimeFields(this.allDayToggle.checked);
		});

		// Lieu
		const locGroup = form.createDiv({ cls: 'sbm-entry-field' });
		locGroup.createEl('label', { text: t('gcal.location') });
		this.locationInput = locGroup.createEl('input', { type: 'text', placeholder: t('gcal.locationPlaceholder'), value: this.existingEvent?.location || '' });

		// Description
		const descGroup = form.createDiv({ cls: 'sbm-entry-field' });
		descGroup.createEl('label', { text: t('gcal.description') });
		this.descInput = descGroup.createEl('textarea', { attr: { rows: 3, placeholder: t('gcal.notesPlaceholder') } });
		this.descInput.value = this.existingEvent?.description || '';

		// Boutons
		const submitLabel = isEdit ? t('common.save') : t('common.create');
		const saveBtn = addFormFooter(form, {
			submit: submitLabel,
			onCancel: () => this.close(),
			onDelete: isEdit && this.onDelete ? () => {
				this.close();
				this.onDelete?.();
			} : undefined
		});

		form.addEventListener('submit', asyncHandler(async (e) => {
			e.preventDefault();
			const summary = this.titleInput.value.trim();
			if (!summary) {
				new Notice(t('gcal.titleRequired'));
				return;
			}

			saveBtn.disabled = true;
			saveBtn.setText(t('common.saving'));

			try {
				const isAllDay = this.allDayToggle.checked;
				const startDate = this.startDateInput.value;
				const startTime = isAllDay ? undefined : this.startTimeInput.value;
				let endParts: { endDate?: string; endTime?: string } = {};
				const from = this.existingEvent?.start.date;
				const to = this.existingEvent?.end?.date;
				// Un événement de plusieurs jours garde sa durée
				if (isAllDay && from && to) endParts.endDate = CalendarDate.addDays(startDate, CalendarDate.diffDays(from, to));
				if (startTime) {
					const resolved = resolveEventEnd(startDate, startTime, this.endTimeInput.value);
					if (!resolved) {
						saveBtn.disabled = false;
						saveBtn.setText(submitLabel);
						new Notice(t('gcal.badTime'));
						return;
					}
					endParts = resolved;
				}

				if (this.existingEvent) {
					await GoogleCalendarService.updateEvent(this.plugin.settings, this.existingEvent.id, {
						summary,
						startDate,
						startTime,
						allDay: isAllDay,
						...endParts,
						location: this.locationInput.value.trim() || undefined,
						description: this.descInput.value.trim() || undefined,
						calendarId: this.existingEvent.calendarId
					});
					new Notice(t('gcal.updated', { title: summary }));
				} else {
					await GoogleCalendarService.createEvent(this.plugin.settings, {
						summary,
						startDate,
						startTime,
						...endParts,
						location: this.locationInput.value.trim() || undefined,
						description: this.descInput.value.trim() || undefined
					});
					new Notice(t('gcal.created', { title: summary }));
				}

				this.close();
				await this.onSaved();
			} catch (err: unknown) {
				saveBtn.disabled = false;
				saveBtn.setText(submitLabel);
				const msg = err instanceof Error ? err.message : String(err);
				new Notice(t('common.errorMsg', { message: msg }));
			}
		}));
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
