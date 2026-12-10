import { DropdownComponent, Setting, TextComponent, setIcon, Notice, normalizePath, debounce } from 'obsidian';
import { BaseSettingsPage } from '../baseSettingsPage';
import { SettingGroup, SectionOptions } from '../settingGroup';
import { FolderSuggest } from '../../suggesters/folderSuggest';
import { FileSuggest } from '../../suggesters/fileSuggest';
import { SecretsManagementModal, SUPPORTED_PROVIDERS } from '../../modals/secretsManagementModal';
import { ModelDiscoveryService } from '../../services/modelDiscoveryService';
import { GoogleCalendarService } from '../../services/googleCalendarService';
import { GoogleCalendarListEntry, CalendarRole } from '../../models/googleCalendar';
import { STARTUP_SIDEBAR_VIEWS, UiDensity } from '../../main';
import { TaskStatusRegistry, TasksStatusType } from '../../models/taskStatusRegistry';
import { getTaskExclusionRules, ExclusionReason, TaskExclusionSettings } from '../../services/taskExclusionService';
import { TaskParser } from '../../parsers/taskParser';
import { MatrixFeature } from '../../adapters/matrixAdapter';
import { DailyEntryParser, DailyEntryInsertPosition, formatClock, CALENDAR_SNAP_OPTIONS, calendarSnapMinutes, GRID_MAX_END_HOUR } from '../../services/dailyEntriesService';
import { OTHER_PERSON_COLOR, SECONDARY_PALETTE } from '../../services/calendarEventsService';
import { describeFilter, isPresetModified, restoreDefaultPreset, restoreAllDefaultPresets, BUILTIN_FILTER_PRESETS } from '../../services/calendarFilters';
import type { CalendarFilterPreset } from '../../services/calendarFilters';
import { renderRewardsGroups } from './rewardsPage';
import { FEATURE_DEFINITIONS, isFeatureEnabled } from '../../models/features';
import { DelegationFeature, DelegationMode, DELEGATION_LABELS, DELEGATION_MODES } from '../../models/delegation';
import { ColorRule, PriorityRule, PRIORITY_LEVELS, describeConditions, newRuleId } from '../../services/displayRules';
import { DisplayRuleModal } from '../displayRuleModal';
import {
	BRIEFING_LENGTHS,
	BRIEFING_TONES,
	BriefingLength,
	BriefingTone,
	EVENING_SECTIONS,
	INBOX_MODES,
	InboxMode,
	MORNING_SECTIONS,
	WEEKDAY_NAMES,
	goalList,
	parseClock
} from '../../models/briefingPreferences';
import { AUTO_LIMIT, MAX_CONTEXT_WINDOW, MAX_MAX_OUTPUT_TOKENS, MIN_CONTEXT_WINDOW, MIN_MAX_OUTPUT_TOKENS, autoLimits } from '../../services/llmLimits';

import { asyncHandler } from '../../utils/asyncHandler';
export class MainPage extends BaseSettingsPage {
	private discoveredCalendars: GoogleCalendarListEntry[] | null = null;
	private entrySample = '- 11:30 - 12:00 Dentiste #santé\n- 13:16 [[Projet]]\n- [ ] 18:45 - 19:45 Cours de danse';
	private refreshCalendarViews = debounce(() => this.plugin.refreshTaskViews(), 600, true);

	/** Couleur d'une variable du thème convertie en hexadécimal (valeur affichée par le sélecteur quand rien n'est choisi). */
	private themeColorHex(cssColor: string, fallback: string): string {
		const probe = document.body.createDiv();
		probe.style.display = 'none';
		probe.style.color = cssColor;
		const rgb = getComputedStyle(probe).color;
		probe.remove();
		const m = rgb.match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/);
		if (!m) return fallback;
		return '#' + [m[1], m[2], m[3]].map(n => Number(n).toString(16).padStart(2, '0')).join('');
	}

	/** Sélecteur de couleur avec bouton de retour à la couleur par défaut ('' = défaut). */
	private addColorControl(setting: Setting, get: () => string, set: (value: string) => void, defaultColor: () => string): void {
		const custom = (get() || '').trim();
		if (!custom) setting.descEl.createSpan({ cls: 'sbm-color-default-hint', text: ' (couleur par défaut)' });
		setting
			.addColorPicker((picker) => {
				picker.setValue(custom || defaultColor()).onChange(async (val) => {
					set(val);
					await this.plugin.saveSettings();
					this.plugin.refreshCalendarColors();
					setting.descEl.querySelector('.sbm-color-default-hint')?.remove();
				});
			})
			.addExtraButton((btn) => {
				btn.setIcon('rotate-ccw').setTooltip('Couleur par défaut').onClick(async () => {
					set('');
					await this.plugin.saveSettings();
					this.plugin.refreshCalendarColors();
					this.rerender();
				});
			});
	}

	/** Couleurs des catégories affichées dans le calendrier (tâches, entrées, agendas Google). */
	private renderCalendarColorSettings(): void {
		const s = this.plugin.settings;
		const group = new SettingGroup(this.containerEl).setHeading(
			'Couleurs du calendrier',
			'palette',
			'Couleur de chaque catégorie dans le calendrier : tâches (par quadrant, ou par priorité si les quadrants sont désactivés), entrées des notes quotidiennes et agendas Google. Le bouton ↺ rend la couleur par défaut.'
		);
		const theme = (cssColor: string, fallback: string) => () => this.themeColorHex(cssColor, fallback);
		const add = (name: string, desc: string, key: 'taskColorQ1' | 'taskColorQ2' | 'taskColorQ3' | 'taskColorQ4' | 'taskColorPrioHighest' | 'taskColorPrioHigh' | 'taskColorPrioMedium' | 'taskColorPrioLow' | 'taskColorPrioLowest' | 'taskColorDefault' | 'dailyEntriesColor' | 'calendarTodayColor' | 'primaryCalendarColor' | 'otherPersonCalendarColor', defaultColor: () => string) => {
			group.addSetting((setting: Setting) => {
				setting.setName(name).setDesc(desc);
				this.addColorControl(setting, () => s[key] || '', (v) => { s[key] = v; }, defaultColor);
			});
		};

		if (s.matrixEnabled !== false) {
			add('Tâches Q1 · urgent et important', 'Aussi utilisée pour les tâches de priorité haute ou maximale.', 'taskColorQ1', theme('var(--color-red)', '#e93147'));
			add('Tâches Q2 · important, pas urgent', 'Quadrant 2 de la matrice d’Eisenhower.', 'taskColorQ2', theme('var(--interactive-accent)', '#8a5cf5'));
			add('Tâches Q3 · urgent, pas important', 'Quadrant 3 de la matrice d’Eisenhower.', 'taskColorQ3', theme('var(--color-orange)', '#ec7500'));
			add('Tâches Q4 · ni urgent ni important', 'Quadrant 4 de la matrice d’Eisenhower.', 'taskColorQ4', theme('var(--text-faint)', '#999999'));
			add('Autres tâches', 'Tâches sans quadrant ni priorité haute.', 'taskColorDefault', theme('var(--background-modifier-border-hover, var(--text-faint))', '#bdbdbd'));
		} else {
			const prioDesc = 'Quadrants désactivés : les tâches sont colorées selon leur priorité.';
			add('Tâches 🔺 priorité maximale', prioDesc, 'taskColorPrioHighest', theme('var(--color-red)', '#e93147'));
			add('Tâches ⏫ priorité haute', prioDesc, 'taskColorPrioHigh', theme('var(--color-orange)', '#ec7500'));
			add('Tâches 🔼 priorité moyenne', prioDesc, 'taskColorPrioMedium', theme('var(--color-yellow)', '#e0ac00'));
			add('Tâches 🔽 priorité basse', prioDesc, 'taskColorPrioLow', theme('var(--color-blue)', '#086ddd'));
			add('Tâches ⏬ priorité minimale', prioDesc, 'taskColorPrioLowest', theme('var(--text-faint)', '#999999'));
			add('Autres tâches', 'Tâches sans priorité.', 'taskColorDefault', theme('var(--background-modifier-border-hover, var(--text-faint))', '#bdbdbd'));
		}
		add('Entrées de la note quotidienne', 'Lignes horodatées (« - 11:30 - 12:00 Dentiste ») affichées dans le calendrier.', 'dailyEntriesColor', theme('var(--color-purple, #a855f7)', '#a855f7'));
		add('Aujourd’hui', 'Repère du jour actuel (en-tête, case du jour, ligne de l’heure).', 'calendarTodayColor', theme('var(--interactive-accent)', '#8a5cf5'));
		add('Agenda Google principal', 'Événements de l’agenda de référence.', 'primaryCalendarColor', theme('var(--interactive-accent)', '#8a5cf5'));
		add('Agendas d’autres personnes', 'Événements des agendas consultatifs.', 'otherPersonCalendarColor', () => OTHER_PERSON_COLOR);

		group.addSetting((setting: Setting) => {
			setting
				.setName('Reprendre les couleurs de Google Agenda')
				.setDesc('Les agendas sans couleur choisie prennent la couleur définie dans Google Agenda. Les agendas secondaires ont sinon une couleur automatique ; chaque agenda peut recevoir sa propre couleur dans Calendrier › Google Agenda.')
				.addToggle((toggle) => {
					toggle.setValue(!!s.useGoogleCalendarColors).onChange(async (val) => {
						s.useGoogleCalendarColors = val;
						await this.plugin.saveSettings();
						this.plugin.refreshCalendarColors();
					});
				});
		});
	}

	/** Où écrire les tâches créées par l'IA (briefing du matin, chat, agenda). */
	private renderTaskCreationSettings(): void {
		const s = this.plugin.settings;
		const group = new SettingGroup(this.containerEl).setHeading(
			'Création de tâches',
			'list-plus',
			'Emplacement des tâches ajoutées quand vous acceptez une proposition de l’IA (briefing du matin, chat), importez les rendez-vous de l’agenda ou créez une tâche depuis le calendrier.'
		);
		group.addSetting((setting: Setting) => {
			setting
				.setName('Section des nouvelles tâches')
				.setDesc('Titre de la section qui reçoit les tâches, si la note en contient une (ex. « A faire aujourd’hui »). Le début du titre suffit, sans les # ni la casse. Vide : détection automatique (« À faire », « Tâches », « Prochaines étapes »…). Les tâches ne sont jamais écrites dans les propriétés.')
				.addText((text) => {
					text
						.setPlaceholder('A faire aujourd’hui')
						.setValue(s.taskInsertHeading || '')
						.onChange(async (val) => {
							s.taskInsertHeading = val.replace(/^#+\s*/, '').trim();
							await this.plugin.saveSettings();
						});
				});
		});
	}

	/** Jauge d'énergie par jour du calendrier. */
	private renderCalendarEnergySettings(): void {
		const s = this.plugin.settings;
		const group = new SettingGroup(this.containerEl).setHeading(
			'Jauge d’énergie par jour',
			'battery-medium',
			'Petite barre sous chaque jour : la charge de la journée (tâches ⚡, événements et entrées selon leur durée) comparée à votre capacité. La partie pleine est déjà faite (tâches cochées, créneaux passés), la partie claire reste à faire ; elle vire à l’orange vers 80 % et au rouge au-delà de la capacité.'
		);
		const save = async (rerender = false) => {
			await this.plugin.saveSettings();
			this.refreshCalendarViews();
			if (rerender) this.rerender();
		};
		const on = s.calendarEnergyMeter !== false;

		group.addSetting((setting: Setting) => {
			setting
				.setName('Afficher la jauge d’énergie')
				.setDesc('Aussi activable depuis le menu ⋯ du calendrier.')
				.addToggle((toggle) => {
					toggle.setValue(on).onChange(async (val) => {
						s.calendarEnergyMeter = val;
						await save(true);
					});
				});
		});
		if (!on) return;

		group.addSetting((setting: Setting) => {
			setting
				.setName('Capacité d’une journée')
				.setDesc('Points d’énergie qu’une journée normale peut absorber. Une tâche sans ⚡ vaut 3 points.')
				.addSlider((slider) => {
					slider.setLimits(5, 50, 1).setValue(Number(s.calendarEnergyCapacity) || 15).setDynamicTooltip().onChange(async (val) => {
						s.calendarEnergyCapacity = val;
						await save();
					});
				});
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName('Adapter aujourd’hui à mon niveau d’énergie')
				.setDesc('La capacité du jour suit le niveau d’énergie indiqué (5/10 = capacité normale, 10/10 = double, 2/10 = 40 %).')
				.addToggle((toggle) => {
					toggle.setValue(s.calendarEnergyFollowLevel !== false).onChange(async (val) => {
						s.calendarEnergyFollowLevel = val;
						await save();
					});
				});
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName('Compter les événements Google')
				.setDesc('Les événements minutés comptent selon leur durée ; les événements sur la journée entière sont ignorés.')
				.addToggle((toggle) => {
					toggle.setValue(s.calendarEnergyCountEvents !== false).onChange(async (val) => {
						s.calendarEnergyCountEvents = val;
						await save();
					});
				});
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName('Compter les entrées des notes quotidiennes')
				.setDesc('Les lignes horodatées comptent selon leur durée (durée par défaut si l’heure de fin manque).')
				.addToggle((toggle) => {
					toggle.setValue(s.calendarEnergyCountEntries !== false).onChange(async (val) => {
						s.calendarEnergyCountEntries = val;
						await save();
					});
				});
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName('Points par heure de créneau')
				.setDesc('Coût d’une heure d’événement ou d’entrée (au moins 1 point par créneau). 2 : une réunion d’1 h 30 vaut autant qu’une tâche moyenne.')
				.addSlider((slider) => {
					slider.setLimits(0.5, 6, 0.5).setValue(Number(s.calendarEnergyPointsPerHour ?? 2)).setDynamicTooltip().onChange(async (val) => {
						s.calendarEnergyPointsPerHour = val;
						await save();
					});
				});
		});
	}

	/** Préréglages de filtres créés depuis le bouton Filtres du calendrier : renommer, supprimer. */
	private renderCalendarFilterPresetSettings(): void {
		const s = this.plugin.settings;
		const group = new SettingGroup(this.containerEl).setHeading(
			'Préréglages de filtres',
			'filter',
			'Préréglages proposés par le bouton Filtres du calendrier (touche F), par défaut compris. Pour changer les filtres d’un préréglage : appliquez-le, ajustez les filtres, puis « Modifier » › « Remplacer par les filtres actuels » dans le panneau.'
		);
		const save = async (next: CalendarFilterPreset[]) => {
			s.calendarFilterPresets = next;
			await this.plugin.saveSettings();
			this.refreshCalendarViews();
			this.rerender();
		};
		const presets = s.calendarFilterPresets || [];

		group.addSetting((setting: Setting) => {
			setting
				.setName('Préréglage à l’ouverture')
				.setDesc('Filtres appliqués à chaque ouverture du calendrier (y compris au démarrage d’Obsidian). Aussi réglable depuis le menu d’un préréglage dans le panneau Filtres.')
				.addDropdown((dropdown) => {
					dropdown.addOption('', 'Derniers filtres utilisés');
					presets.forEach(p => dropdown.addOption(p.id, p.name));
					const current = presets.some(p => p.id === s.calendarStartupPreset) ? s.calendarStartupPreset : '';
					dropdown.setValue(current).onChange(async (val) => {
						s.calendarStartupPreset = val;
						await this.plugin.saveSettings();
					});
				});
		});

		const legend = Object.values(s.calendarsConfig || {}).map(c => ({ id: c.id, name: c.summary || c.id, role: c.role }));

		if (!presets.length) {
			group.addSetting((setting: Setting) => {
				setting
					.setName('Aucun préréglage')
					.setDesc('Rétablissez les préréglages par défaut ci-dessous, ou enregistrez-en depuis le panneau Filtres du calendrier.');
			});
		}

		presets.forEach((preset, index) => {
			group.addSetting((setting: Setting) => {
				const chips = describeFilter(preset.filter, {
					matrixEnabled: s.matrixEnabled !== false,
					googleReady: true,
					entriesAvailable: s.dailyEntriesEnabled !== false,
					legend
				});
				const summary = chips.length ? chips.map(c => c.detail || c.label).join(' · ') : 'Tout afficher';
				const origin = preset.builtin ? (isPresetModified(preset) ? 'Par défaut, modifié' : 'Par défaut') : 'Personnel';
				setting
					.setName(preset.name)
					.setDesc(`${origin} — ${summary}`)
					.addText((text) => {
						text.setPlaceholder('Nom').setValue(preset.name).onChange(async (val) => {
							const name = val.trim();
							if (!name) return;
							preset.name = name;
							setting.setName(name);
							await this.plugin.saveSettings();
							this.refreshCalendarViews();
						});
						text.inputEl.style.width = '150px';
					})
					.addExtraButton((btn) => {
						btn.setIcon('arrow-up').setTooltip('Monter').setDisabled(index === 0).onClick(() => {
							const next = [...presets];
							[next[index - 1], next[index]] = [next[index], next[index - 1]];
							void save(next);
						});
					})
					.addExtraButton((btn) => {
						btn.setIcon('arrow-down').setTooltip('Descendre').setDisabled(index === presets.length - 1).onClick(() => {
							const next = [...presets];
							[next[index + 1], next[index]] = [next[index], next[index + 1]];
							void save(next);
						});
					});
				if (preset.builtin && isPresetModified(preset)) {
					setting.addExtraButton((btn) => {
						btn.setIcon('rotate-ccw').setTooltip('Rétablir le préréglage d’origine').onClick(() => void save(restoreDefaultPreset(presets, preset.id)));
					});
				}
				setting.addExtraButton((btn) => {
					btn.setIcon('trash-2').setTooltip('Supprimer ce préréglage').onClick(() => {
						if (s.calendarStartupPreset === preset.id) s.calendarStartupPreset = '';
						void save(presets.filter(p => p.id !== preset.id));
					});
				});
			});
		});

		group.addSetting((setting: Setting) => {
			const missing = BUILTIN_FILTER_PRESETS.filter(b => !presets.some(p => p.id === b.id)).length;
			const modified = presets.filter(p => p.builtin && isPresetModified(p)).length;
			setting
				.setName('Rétablir les préréglages par défaut')
				.setDesc(missing || modified
					? `Remet Tout, Mon agenda, Tâches, Rendez-vous et À faire dans leur état d’origine (${[missing ? `${missing} supprimé${missing > 1 ? 's' : ''}` : '', modified ? `${modified} modifié${modified > 1 ? 's' : ''}` : ''].filter(Boolean).join(', ')}). Vos préréglages personnels sont conservés.`
					: 'Les préréglages par défaut sont dans leur état d’origine.')
				.addButton((btn) => {
					btn.setButtonText('Rétablir').setDisabled(!missing && !modified).onClick(() => void save(restoreAllDefaultPresets(presets)));
				});
		});
	}

	/* ----- Règles d'affichage : couleurs et priorités selon des conditions ----- */

	/**
	 * Liste de règles éditable : activer, réordonner, modifier, supprimer, ajouter.
	 * L'ordre compte : la première règle active qui correspond l'emporte.
	 */
	private renderRuleList<T extends ColorRule | PriorityRule>(
		group: SettingGroup,
		rules: T[],
		save: (next: T[]) => Promise<void>,
		badge: (rule: T) => string,
		decorate: (setting: Setting, rule: T) => void,
		emptyText: string
	): void {
		if (!rules.length) {
			group.addSetting((setting: Setting) => {
				setting.setName('Aucune règle').setDesc(emptyText);
			});
		}
		rules.forEach((rule, index) => {
			group.addSetting((setting: Setting) => {
				setting
					.setName(rule.name)
					.setDesc(`${badge(rule)} — ${describeConditions(rule)}`);
				decorate(setting, rule);
				setting
					.addToggle((toggle) => {
						toggle.setTooltip(rule.enabled ? 'Désactiver' : 'Activer').setValue(rule.enabled).onChange(async (val) => {
							rule.enabled = val;
							await save([...rules]);
						});
					})
					.addExtraButton((btn) => {
						btn.setIcon('arrow-up').setTooltip('Monter (passe avant les règles suivantes)').setDisabled(index === 0).onClick(() => {
							const next = [...rules];
							[next[index - 1], next[index]] = [next[index], next[index - 1]];
							void save(next);
						});
					})
					.addExtraButton((btn) => {
						btn.setIcon('arrow-down').setTooltip('Descendre').setDisabled(index === rules.length - 1).onClick(() => {
							const next = [...rules];
							[next[index + 1], next[index]] = [next[index], next[index + 1]];
							void save(next);
						});
					})
					.addExtraButton((btn) => {
						btn.setIcon('pencil').setTooltip('Modifier').onClick(() => {
							new DisplayRuleModal(this.plugin.app, rule, async (edited) => {
								await save(rules.map(r => (r.id === rule.id ? edited as T : r)));
							}).open();
						});
					})
					.addExtraButton((btn) => {
						btn.setIcon('trash-2').setTooltip('Supprimer').onClick(() => {
							void save(rules.filter(r => r.id !== rule.id));
						});
					});
			});
		});
	}

	/** Couleurs selon conditions (ex. rouge pour tout ce qui mentionne « @Melody »). */
	private renderColorRuleSettings(): void {
		const s = this.plugin.settings;
		const group = new SettingGroup(this.containerEl).setHeading(
			'Couleurs selon conditions',
			'palette',
			'Colore les tâches, événements et entrées qui remplissent des conditions (texte, tag, type, date, statut, note, agenda). La première règle active qui correspond l’emporte.'
		);
		const rules = s.colorRules || [];
		const save = async (next: ColorRule[]) => {
			s.colorRules = next;
			await this.plugin.saveSettings();
			this.refreshCalendarViews();
			this.rerender();
		};
		this.renderRuleList(
			group,
			rules,
			save,
			(rule) => rule.enabled ? 'Active' : 'Désactivée',
			(setting, rule) => {
				const swatch = createSpan({ cls: 'sbm-rule-swatch' });
				swatch.style.background = rule.color;
				setting.nameEl.prepend(swatch);
			},
			'Ajoutez une règle, par exemple : texte contient « @Melody » → rouge.'
		);
		group.addSetting((setting: Setting) => {
			setting.addButton((btn) => {
				btn.setButtonText('Ajouter une règle de couleur').onClick(() => {
					const draft: ColorRule = {
						id: newRuleId(),
						name: 'Nouvelle règle',
						enabled: true,
						match: 'all',
						conditions: [{ field: 'text', value: '' }],
						color: '#e11d48'
					};
					new DisplayRuleModal(this.plugin.app, draft, async (edited) => {
						await save([...rules, edited as ColorRule]);
					}).open();
				});
			});
		});
	}

	/** Priorités : place des blocs dans les listes du calendrier (en premier, en dernier, masqué…). */
	private renderPriorityRuleSettings(): void {
		const s = this.plugin.settings;
		const group = new SettingGroup(this.containerEl).setHeading(
			'Priorités dans les listes',
			'list-ordered',
			'Remonte, descend ou masque des blocs dans les listes du calendrier : bandeau Journée, Sans date, En retard, cases du mois et agenda. À priorité égale, l’ordre habituel est conservé. La grille horaire garde l’ordre des heures.'
		);
		const rules = s.priorityRules || [];
		const save = async (next: PriorityRule[]) => {
			s.priorityRules = next;
			await this.plugin.saveSettings();
			this.refreshCalendarViews();
			this.rerender();
		};
		this.renderRuleList(
			group,
			rules,
			save,
			(rule) => `${PRIORITY_LEVELS.find(l => l.value === rule.priority)?.label || rule.priority}${rule.enabled ? '' : ' (désactivée)'}`,
			() => { /* pas de pastille */ },
			'Ajoutez une règle, par exemple : texte contient « @Antoine » → En premier, ou « réveil » → Masquer.'
		);
		group.addSetting((setting: Setting) => {
			setting.addButton((btn) => {
				btn.setButtonText('Ajouter une règle de priorité').onClick(() => {
					const draft: PriorityRule = {
						id: newRuleId(),
						name: 'Nouvelle règle',
						enabled: true,
						match: 'all',
						conditions: [{ field: 'text', value: '' }],
						priority: 'first'
					};
					new DisplayRuleModal(this.plugin.app, draft, async (edited) => {
						await save([...rules, edited as PriorityRule]);
					}).open();
				});
			});
		});
	}

	/** Calendrier : grille horaire et entrées horodatées des notes quotidiennes. */
	private renderCalendarEntriesSettings(): void {
		const s = this.plugin.settings;
		const group = new SettingGroup(this.containerEl).setHeading(
			'Grille horaire & entrées de la note quotidienne',
			'calendar-clock',
			'Grille horaire des vues Jour et Semaine, et lignes horodatées des notes quotidiennes (ex. « - 11:30 - 12:00 Dentiste ») affichées et ajoutées depuis le calendrier'
		);
		const save = async () => {
			await this.plugin.saveSettings();
			this.refreshCalendarViews();
		};
		let updatePreview: () => void = () => {};

		group.addSetting((setting: Setting) => {
			setting
				.setName('Afficher les entrées des notes quotidiennes')
				.setDesc('Lit les lignes horodatées des notes quotidiennes et les place dans le calendrier (mois, agenda, grille horaire). Le bouton + permet aussi d’en ajouter.')
				.addToggle((toggle) => {
					toggle.setValue(s.dailyEntriesEnabled !== false).onChange(async (val) => {
						s.dailyEntriesEnabled = val;
						await save();
					});
				});
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName('Sections lues')
				.setDesc('Titres des sections de la note quotidienne à lire, séparés par des virgules (ex. « Recap du jour, Agenda »). Le texte du titre suffit, sans les #. Vide : toute la note.')
				.addText((text) => {
					text
						.setPlaceholder('Recap du jour')
						.setValue(s.dailyEntriesHeadings || '')
						.onChange(async (val) => {
							s.dailyEntriesHeadings = val;
							updatePreview();
							await save();
						});
				});
		});

		group.addSetting((setting: Setting) => {
			setting.settingEl.addClass('sbm-setting-textarea');
			setting
				.setName('Formes de ligne reconnues')
				.setDesc('Une forme par ligne, essayées dans l’ordre, avec {start}, {end} et {text}. La puce (« - », « - [ ] »…) est gérée automatiquement ; un tiret accepte aussi « – » et « — », les espaces sont facultatifs.')
				.addTextArea((area) => {
					area
						.setPlaceholder('{start} - {end} {text}\n{start} {text}')
						.setValue(s.dailyEntriesLineFormats || '')
						.onChange(async (val) => {
							s.dailyEntriesLineFormats = val;
							updatePreview();
							await save();
						});
					area.inputEl.rows = 3;
				});
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName('Format d’heure')
				.setDesc('Jetons : HH / H (heures 0-23), hh / h (1-12), mm (minutes), A / a (AM-PM) ; texte littéral entre crochets. Ex. HH:mm → 09:30, H[h]mm → 9h30, h:mm a → 9:30 am.')
				.addDropdown((dropdown) => {
					const presets = ['HH:mm', 'H:mm', 'HH[h]mm', 'H[h]mm', 'hh:mm A', 'h:mm a'];
					presets.forEach(p => dropdown.addOption(p, p));
					if (!presets.includes(s.dailyEntriesTimeFormat)) dropdown.addOption(s.dailyEntriesTimeFormat, s.dailyEntriesTimeFormat);
					dropdown.setValue(s.dailyEntriesTimeFormat || 'HH:mm');
					dropdown.onChange(async (val) => {
						s.dailyEntriesTimeFormat = val;
						updatePreview();
						await save();
						this.rerender();
					});
				})
				.addText((text) => {
					text
						.setPlaceholder('Personnalisé')
						.setValue(s.dailyEntriesTimeFormat || 'HH:mm')
						.onChange(async (val) => {
							if (!val.trim()) return;
							s.dailyEntriesTimeFormat = val.trim();
							updatePreview();
							await save();
						});
					text.inputEl.style.width = '110px';
				});
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName('Éléments de liste uniquement')
				.setDesc('Ne lit que les lignes commençant par une puce (« - », « * », « + », « 1. »). Désactivé : toute ligne qui commence par une heure.')
				.addToggle((toggle) => {
					toggle.setValue(s.dailyEntriesListOnly !== false).onChange(async (val) => {
						s.dailyEntriesListOnly = val;
						updatePreview();
						await save();
					});
				});
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName('Inclure les tâches horodatées')
				.setDesc('Lit aussi les cases à cocher (« - [ ] 10:00 … »). Elles s’affichent à leur heure, avec leur case, au lieu d’apparaître comme tâches classiques.')
				.addToggle((toggle) => {
					toggle.setValue(s.dailyEntriesIncludeTasks !== false).onChange(async (val) => {
						s.dailyEntriesIncludeTasks = val;
						updatePreview();
						await save();
					});
				});
		});

		group.addSetting((setting: Setting) => {
			setting.settingEl.addClass('sbm-setting-textarea');
			setting
				.setName('Essai')
				.setDesc('Collez des lignes de votre note quotidienne pour vérifier ce qui est reconnu.');
			const preview = setting.descEl.createDiv({ cls: 'sbm-entry-preview' });
			setting.addTextArea((area) => {
				area.setValue(this.entrySample).onChange((val) => {
					this.entrySample = val;
					updatePreview();
				});
				area.inputEl.rows = 3;
			});
			updatePreview = () => {
				preview.empty();
				const parser = new DailyEntryParser(s);
				this.entrySample.split(/\r?\n/).filter(l => l.trim()).forEach(line => {
					const e = parser.parseLine(line);
					const row = preview.createDiv({ cls: e ? 'is-ok' : 'is-ko' });
					if (!e) {
						row.setText(`✗ ${line.trim()}`);
						return;
					}
					const range = e.end !== null ? `${formatClock(e.start)} → ${formatClock(e.end)}` : formatClock(e.start);
					row.setText(`✓ ${range} · ${e.text}${e.statusChar !== undefined ? ` · tâche [${e.statusChar}]` : ''}`);
				});
			};
			updatePreview();
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName('Nouvelle entrée avec heure de fin')
				.setDesc('Ligne écrite dans la note quotidienne depuis le calendrier ({start}, {end}, {text}).')
				.addText((text) => {
					text
						.setPlaceholder('- {start} - {end} {text}')
						.setValue(s.dailyEntriesNewRangeFormat || '')
						.onChange(async (val) => {
							s.dailyEntriesNewRangeFormat = val;
							await save();
						});
				});
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName('Nouvelle entrée sans heure de fin')
				.setDesc('Ligne écrite quand aucune heure de fin n’est donnée ({start}, {text}).')
				.addText((text) => {
					text
						.setPlaceholder('- {start} {text}')
						.setValue(s.dailyEntriesNewPointFormat || '')
						.onChange(async (val) => {
							s.dailyEntriesNewPointFormat = val;
							await save();
						});
				});
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName('Place des nouvelles entrées')
				.setDesc('Dans la première section lue (ou à la fin de la note si aucune section n’est choisie).')
				.addDropdown((dropdown) => {
					dropdown
						.addOption('sorted', 'Triées par heure')
						.addOption('end', 'À la fin de la section')
						.addOption('start', 'Au début de la section')
						.setValue(s.dailyEntriesInsertPosition || 'sorted')
						.onChange(async (val) => {
							s.dailyEntriesInsertPosition = val as DailyEntryInsertPosition;
							await save();
						});
				});
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName('Titre créé si la section manque')
				.setDesc('Ajouté à la fin de la note quotidienne avant la première entrée. Vide : « ## » suivi du premier titre de section.')
				.addText((text) => {
					text
						.setPlaceholder('## Recap du jour')
						.setValue(s.dailyEntriesNewHeading || '')
						.onChange(async (val) => {
							s.dailyEntriesNewHeading = val;
							await save();
						});
				});
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName('Durée d’une entrée sans heure de fin')
				.setDesc('Hauteur donnée dans la grille horaire aux entrées « - HH:mm texte » (minutes).')
				.addSlider((slider) => {
					slider
						.setLimits(5, 120, 5)
						.setValue(Number(s.dailyEntriesDefaultDuration) || 30)
						.setDynamicTooltip()
						.onChange(async (val) => {
							s.dailyEntriesDefaultDuration = val;
							await save();
						});
				});
		});

		const hourOptions = (dropdown: { addOption: (v: string, l: string) => unknown }, from: number, to: number) => {
			for (let h = from; h <= to; h++) {
				dropdown.addOption(String(h), h > 24 ? `${String(h - 24).padStart(2, '0')}:00 (lendemain)` : `${String(h).padStart(2, '0')}:00`);
			}
		};

		group.addSetting((setting: Setting) => {
			let startSelect: DropdownComponent | undefined;
			let endSelect: DropdownComponent | undefined;
			setting
				.setName('Heures affichées dans la grille')
				.setDesc('Première et dernière heure des vues Jour et Semaine. Une fin « lendemain » prolonge chaque journée après minuit (soirées, nuits) : les éléments du lendemain avant cette heure s’affichent en bas de la veille. La fin ne peut pas dépasser l’heure de début du lendemain.')
				.addDropdown((dropdown) => {
					hourOptions(dropdown, 0, 23);
					dropdown.setValue(String(s.calendarGridStartHour ?? 0)).onChange(async (val) => {
						s.calendarGridStartHour = Number(val);
						if (s.calendarGridEndHour <= s.calendarGridStartHour) s.calendarGridEndHour = Math.min(24, s.calendarGridStartHour + 1);
						// Une journée prolongée après minuit s'arrête au début du lendemain
						if (s.calendarGridEndHour > 24 + s.calendarGridStartHour) s.calendarGridEndHour = 24 + s.calendarGridStartHour;
						endSelect?.setValue(String(s.calendarGridEndHour));
						await save();
					});
					startSelect = dropdown;
				})
				.addDropdown((dropdown) => {
					hourOptions(dropdown, 1, GRID_MAX_END_HOUR);
					dropdown.setValue(String(s.calendarGridEndHour ?? 24)).onChange(async (val) => {
						s.calendarGridEndHour = Number(val);
						if (s.calendarGridEndHour <= s.calendarGridStartHour) s.calendarGridStartHour = Math.max(0, s.calendarGridEndHour - 1);
						if (s.calendarGridEndHour > 24 + s.calendarGridStartHour) s.calendarGridStartHour = s.calendarGridEndHour - 24;
						startSelect?.setValue(String(s.calendarGridStartHour));
						await save();
					});
					endSelect = dropdown;
				});
			// Ordre imposé : début à gauche, fin à droite. Le conteneur des contrôles peut être affiché
			// à l'envers (row-reverse) : les deux listes sont regroupées dans un bloc qui garde son sens.
			if (startSelect && endSelect) {
				startSelect.selectEl.title = 'Heure de début';
				endSelect.selectEl.title = 'Heure de fin';
				const range = setting.controlEl.createDiv({ cls: 'sbm-grid-hours-range' });
				range.append(startSelect.selectEl);
				range.createSpan({ cls: 'sbm-grid-hours-sep', text: '→' });
				range.append(endSelect.selectEl);
			}
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName('Pas d’aimantation dans la grille')
				.setDesc('Les blocs glissés, étirés ou déplacés s’accrochent à ce pas (minutes). Vaut aussi pour la sélection d’un créneau.')
				.addDropdown((dropdown) => {
					CALENDAR_SNAP_OPTIONS.forEach(m => dropdown.addOption(String(m), m === 1 ? '1 minute' : `${m} minutes`));
					dropdown.setValue(String(calendarSnapMinutes(s.calendarSnapMinutes))).onChange(async (val) => {
						s.calendarSnapMinutes = Number(val);
						await save();
					});
				});
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName('Calendrier dans la barre latérale : mode à l’ouverture')
				.setDesc('Vue utilisée quand le calendrier est étroit (barre latérale ou fenêtre réduite) : liste des jours ou grille horaire de la journée. Le bouton de la barre d’outils permet toujours de basculer.')
				.addDropdown((dropdown) => {
					dropdown
						.addOption('last', 'Dernier mode utilisé')
						.addOption('agenda', 'Liste')
						.addOption('day', 'Grille horaire')
						.setValue(this.plugin.settings.calendarSidebarDefaultMode || 'last')
						.onChange(async (val) => {
							this.plugin.settings.calendarSidebarDefaultMode = val as 'last' | 'agenda' | 'day';
							await this.plugin.saveSettings();
						});
				});
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName('Heure visible à l’ouverture')
				.setDesc('Heure placée en haut de la grille (le jour même, la grille s’ouvre sur l’heure actuelle).')
				.addDropdown((dropdown) => {
					hourOptions(dropdown, 0, 23);
					dropdown.setValue(String(s.calendarScrollToHour ?? 7)).onChange(async (val) => {
						s.calendarScrollToHour = Number(val);
						await save();
					});
				});
		});
	}

	render(): void {
		this.containerEl.empty();
		this.containerEl.addClass('sbm-main-settings-page');
		const s = this.plugin.settings;

		this.section({
			id: 'features',
			name: 'Fonctionnalités',
			icon: 'toggle-left',
			desc: 'Activez seulement ce que vous utilisez : calendrier, IA, briefings, gamification, tâches données par d’autres.',
			displayValue: () => {
				// Les options (désactivées par défaut) ne comptent pas comme « désactivées »
				const off = FEATURE_DEFINITIONS.filter(f => f.defaultEnabled !== false && !isFeatureEnabled(s, f.key)).length;
				const extra = FEATURE_DEFINITIONS.filter(f => f.defaultEnabled === false && isFeatureEnabled(s, f.key)).length;
				const base = off ? `${off} désactivée${off > 1 ? 's' : ''}` : 'Toutes actives';
				return extra ? `${base} · ${extra} option${extra > 1 ? 's' : ''}` : base;
			}
		}, () => this.renderFeatureSettings());

		this.section({
			id: 'general',
			name: 'Général',
			icon: 'settings-2',
			desc: 'Apparence, vues ouvertes au démarrage, dossiers et modèles de notes.',
			displayValue: () => ({ comfortable: 'Confortable', compact: 'Compacte', dense: 'Très compacte' } as Record<string, string>)[s.uiDensity || 'compact'] || ''
		}, () => {
			this.renderAppearanceSettings();
			this.renderStartupSettings();
			this.renderVaultSettings();
		});

		this.section({
			id: 'tasks',
			name: 'Tâches',
			icon: 'list-checks',
			desc: 'Syntaxe des métadonnées, statuts, mise en pause, matrice d’Eisenhower et exclusions.',
			displayValue: () => s.matrixEnabled === false ? 'Sans quadrants' : 'Avec quadrants'
		}, () => {
			this.renderTaskSyntaxSettings();
			this.renderTaskCreationSettings();
			this.renderStatusSettings();
			this.renderPauseSettings();
			if (isFeatureEnabled(s, 'delegated')) this.renderDelegationSettings();
			this.renderMatrixSettings();
			this.renderExclusionSettings();
		});

		if (isFeatureEnabled(s, 'calendar')) this.section({
			id: 'calendar',
			name: 'Calendrier',
			icon: 'calendar-days',
			desc: 'Grille horaire, entrées des notes quotidiennes, couleurs et Google Agenda.',
			displayValue: () => s.googleRefreshToken ? 'Google connecté' : ''
		}, () => {
			this.renderCalendarEntriesSettings();
			this.renderCalendarEnergySettings();
			this.renderCalendarColorSettings();
			this.renderCalendarFilterPresetSettings();
			this.renderColorRuleSettings();
			this.renderPriorityRuleSettings();
			this.section({
				id: 'google',
				name: 'Google Agenda',
				icon: 'calendar',
				desc: 'Connexion OAuth, agendas lus, rôle et couleur de chaque agenda.',
				displayValue: () => s.googleRefreshToken ? 'Connecté' : 'Non connecté'
			}, () => this.renderGoogleSettings());
		});

		if (isFeatureEnabled(s, 'ai')) this.section({
			id: 'ai',
			name: 'Intelligence artificielle',
			icon: 'bot',
			desc: 'Fournisseur et modèle, prompts de l’éditeur et confidentialité.',
			displayValue: () => s.llmModel || ''
		}, () => {
			this.renderAiSettings();
			this.renderAiPrivacySettings();
		});

		if (isFeatureEnabled(s, 'briefings')) this.section({
			id: 'briefings',
			name: 'Briefings & revues',
			icon: 'sun',
			desc: 'Votre profil, vos objectifs, vos jours travaillés, le ton et les parties du briefing du matin et de la revue du soir.',
			displayValue: () => {
				const p = s.briefingPrefs;
				const goals = goalList(p).length;
				const parts = [
					p.profile.trim() || p.profileNotePath ? 'Profil renseigné' : '',
					goals ? `${goals} objectif${goals > 1 ? 's' : ''}` : ''
				].filter(Boolean);
				return parts.join(' · ') || BRIEFING_TONES[p.tone].name;
			}
		}, () => {
			this.renderBriefingProfileSettings();
			this.renderBriefingRhythmSettings();
			this.renderBriefingStyleSettings();
			this.renderBriefingInboxSettings();
			this.renderBriefingContentSettings('morning');
			this.renderBriefingContentSettings('evening');
			this.renderAiPrioritySettings();
		});

		// La dictée ne sert que dans l'assistant IA
		if (isFeatureEnabled(s, 'ai')) this.section({
			id: 'voice',
			name: 'Dictée vocale',
			icon: 'mic',
			desc: 'Moteur de reconnaissance vocale, modèle Whisper et langue.',
			displayValue: () => s.sttEngine === 'web-speech' ? 'Navigateur' : 'Whisper local'
		}, () => this.renderVoiceSettings());

		const gamificationOn = isFeatureEnabled(s, 'gamification');
		this.section({
			id: 'gamification',
			name: gamificationOn ? 'Gamification & boutique' : 'Énergie',
			icon: gamificationOn ? 'gift' : 'zap',
			desc: gamificationOn ? 'Énergie de base et boutique de récompenses.' : 'Énergie de base (gamification désactivée).',
			displayValue: () => {
				if (!gamificationOn) return `${s.energyLevel}/10`;
				const n = this.plugin.pluginData.rewards.filter(r => r.enabled).length;
				return n ? `${n} récompense${n > 1 ? 's' : ''}` : '';
			}
		}, () => this.renderGamificationSettings());
	}

	/** Section : sous-page native (Obsidian ≥ 1.13) ou bloc repliable (affichage classique). */
	private section(opts: SectionOptions, build: () => void): void {
		const previous = this.containerEl;
		SettingGroup.section(this.containerEl, opts, (contentEl) => {
			this.containerEl = contentEl;
			try {
				build();
			} finally {
				this.containerEl = previous;
			}
		});
	}


	private renderAiSettings(): void {
		// =========================================================================
		// 1. Intelligence Artificielle & Fournisseurs
		// =========================================================================
		const aiGroup = new SettingGroup(this.containerEl).setHeading(
			'Fournisseur & modèle',
			'bot',
			'Configuration des clés d\'API, sélection du modèle actif et instructions système'
		);

		// 1.1 Gestionnaire centralisé de clés d'API et secrets (Popup multi-fournisseurs)
		aiGroup.addSetting((setting: Setting) => {
			setting
				.setName('Gestionnaire de clés d\'API & Secrets')
				.setDesc('Configurez, liez ou déliez vos clés pour Gemini, OpenAI, OpenRouter et Infomaniak AI Services.')
				.addButton((btn) => {
					btn
						.setButtonText('🔑 Gérer les clés d\'API...')
						.setCta()
						.onClick(() => {
							new SecretsManagementModal(this.plugin.app, this.plugin, () => this.rerender()).open();
						});
				});

			// Badges récapitulatifs des fournisseurs configurés
			const badgesEl = activeDocument.createElement('div');
			badgesEl.addClass('sbm-configured-providers-badges');

			SUPPORTED_PROVIDERS.forEach(p => {
				const isConfigured = !!p.getSecretId(this.plugin);
				const badge = badgesEl.createSpan({
					cls: `sbm-provider-status-pill ${isConfigured ? 'active' : 'inactive'}`,
					text: `${p.name}: ${isConfigured ? '✓' : '—'}`
				});
				badge.title = isConfigured ? `Secret lié : ${p.getSecretId(this.plugin)}` : 'Non configuré';
			});

			setting.descEl.appendChild(badgesEl);
		});

		// 1.2 Sélection du Fournisseur LLM actif
		aiGroup.addSetting((setting: Setting) => {
			setting
				.setName('Fournisseur LLM')
				.setDesc('Sélectionnez le fournisseur d\'intelligence artificielle pour le chat et les briefings')
				.addDropdown((dropdown) => {
					dropdown
						.addOption('gemini', 'Google Gemini (Gemini 3.5 / 2.5 / 1.5)')
						.addOption('openai', 'OpenAI ChatGPT (GPT-4o, o3-mini, o1)')
						.addOption('openrouter', 'OpenRouter (Claude 3.5, Llama 3.3, DeepSeek R1...)')
						.addOption('infomaniak', 'Infomaniak AI Services (Souverain / Suisse - Qwen, Mistral, Apertus)')
						.addOption('ollama', 'Ollama (Local sans clé API)')
						.addOption('lmstudio', 'LM Studio (Local sans clé API)')
						.setValue(this.plugin.settings.llmProvider)
						.onChange(async (raw) => {
							const value = raw as 'gemini' | 'openai' | 'openrouter' | 'infomaniak' | 'ollama' | 'lmstudio';
							this.plugin.settings.llmProvider = value;
							if (value === 'gemini') {
								this.plugin.settings.llmModel = 'gemini-2.5-flash';
							} else if (value === 'openai') {
								this.plugin.settings.llmModel = 'gpt-4o-mini';
							} else if (value === 'openrouter') {
								this.plugin.settings.llmEndpoint = 'https://openrouter.ai/api/v1';
								this.plugin.settings.llmModel = 'anthropic/claude-3.5-sonnet';
							} else if (value === 'infomaniak') {
								this.plugin.settings.llmEndpoint = 'https://api.infomaniak.com';
								this.plugin.settings.llmModel = 'qwen3';
							} else if (value === 'ollama') {
								this.plugin.settings.llmEndpoint = 'http://localhost:11434';
								this.plugin.settings.llmModel = 'llama3.2';
							} else if (value === 'lmstudio') {
								this.plugin.settings.llmEndpoint = 'http://localhost:1234';
								this.plugin.settings.llmModel = 'local-model';
							}
							await this.plugin.saveSettings();
							this.rerender();
						});
				});
		});

		const currentProvider = this.plugin.settings.llmProvider;
		const knownModels = ModelDiscoveryService.getFallbackForProvider(currentProvider);

		// 1.3 Modèle par défaut avec détection live
		aiGroup.addSetting((setting: Setting) => {
			setting.settingEl.addClass('sbm-model-setting-item');
			setting
				.setName('Modèle par défaut')
				.setDesc('Sélectionnez le modèle IA actif ou actualisez la liste en direct depuis l\'API')
				.addDropdown((dropdown) => {
					let isCurrentInList = false;
					knownModels.forEach(m => {
						const label = m.name.length > 38 ? `${m.name.slice(0, 35)}...` : m.name;
						dropdown.addOption(m.name, label);
						if (m.name === this.plugin.settings.llmModel) isCurrentInList = true;
					});

					if (!isCurrentInList && this.plugin.settings.llmModel) {
						const currLabel = this.plugin.settings.llmModel.length > 38 ? `${this.plugin.settings.llmModel.slice(0, 35)}...` : this.plugin.settings.llmModel;
						dropdown.addOption(this.plugin.settings.llmModel, `⭐ ${currLabel}`);
					}

					dropdown.addOption('__custom__', '✏️ Saisir un modèle personnalisé...');
					dropdown.setValue(isCurrentInList ? this.plugin.settings.llmModel : (this.plugin.settings.llmModel ? this.plugin.settings.llmModel : '__custom__'));

					dropdown.onChange(async (val) => {
						if (val === '__custom__') {
							this.rerender();
						} else {
							this.plugin.settings.llmModel = val;
							await this.plugin.saveSettings();
							this.rerender();
						}
					});
				})
				.addButton((btn) => {
					btn
						.setButtonText('🔄 Détecter via API')
						.setTooltip('Interroger l\'API du fournisseur pour détecter les nouveaux modèles disponibles')
						.onClick(async () => {
							try {
								btn.setDisabled(true);
								btn.setButtonText('⏳ Recherche...');
								const apiKey = await this.plugin.getSecretApiKey(this.plugin.settings.llmProvider);
								const live = await ModelDiscoveryService.fetchLiveModels(
									this.plugin.settings.llmProvider,
									apiKey,
									this.plugin.settings.llmEndpoint,
									this.plugin.settings.infomaniakProductId
								);
								btn.setDisabled(false);
								btn.setButtonText('🔄 Détecter via API');
								new Notice(`📡 ${live.length} modèle(s) détecté(s) auprès de ${this.plugin.settings.llmProvider.toUpperCase()}`);
								this.rerender();
							} catch {
								btn.setDisabled(false);
								btn.setButtonText('🔄 Détecter via API');
								new Notice('Impossible de contacter l\'API du fournisseur pour lister les modèles.');
							}
						});
				});
		});

		const isPreset = knownModels.some(m => m.name === this.plugin.settings.llmModel);
		if (!isPreset) {
			aiGroup.addSetting((setting: Setting) => {
				setting
					.setName('Nom du modèle personnalisé')
					.setDesc('Saisissez l\'identifiant exact du modèle souhaité (ex: gemini-3.5-flash, custom-model-name)')
					.addText((text) => {
						text
							.setPlaceholder('ex: gemini-3.5-flash')
							.setValue(this.plugin.settings.llmModel)
							.onChange(async (val) => {
								this.plugin.settings.llmModel = val.trim() || 'gemini-2.5-flash';
								await this.plugin.saveSettings();
							});
					});
			});
		}

		if (this.plugin.settings.llmProvider === 'ollama' || this.plugin.settings.llmProvider === 'lm-studio' || this.plugin.settings.llmProvider === 'lmstudio') {
			aiGroup.addSetting((setting: Setting) => {
				setting
					.setName('URL du serveur local')
					.setDesc('URL du serveur IA local (ex: http://localhost:11434)')
					.addText((text) => {
						text
							.setValue(this.plugin.settings.llmEndpoint)
							.onChange(async (value) => {
								this.plugin.settings.llmEndpoint = value.trim();
								await this.plugin.saveSettings();
							});
					});
			});
		}

		this.renderLlmLimitSettings(aiGroup);

		aiGroup.addSetting((setting: Setting) => {
			setting
				.setName('Instructions personnalisées pour le prompt (Custom System Instructions)')
				.setDesc('Règles, préférences ou consignes additionnelles injectées dans tous les prompts de l\'IA (Briefing du matin, Décongestion/Reprise, Revue du soir, Chat Copilot).')
				.addTextArea((textArea) => {
					textArea
						.setPlaceholder('Exemple :\n- Sois concis et direct dans tes synthèses.\n- Mon fuseau horaire est Europe/Paris.\n- Ne me propose jamais de réunions le vendredi après-midi.\n- Tiens compte de mes objectifs du trimestre...')
						.setValue(this.plugin.settings.customPromptInstructions || '')
						.onChange(async (val) => {
							this.plugin.settings.customPromptInstructions = val;
							await this.plugin.saveSettings();
						});
					textArea.inputEl.rows = 5;
					textArea.inputEl.style.width = '100%';
					textArea.inputEl.style.minHeight = '100px';
					textArea.inputEl.style.fontFamily = 'monospace';
					textArea.inputEl.style.fontSize = '12px';
				});
			// Champ long : libellé au-dessus, zone de saisie sur toute la largeur
			setting.settingEl.addClass('sbm-setting-stacked');
		});

		aiGroup.addSetting((setting: Setting) => {
			setting
				.setName('Dossier des conversations sauvegardées')
				.setDesc('Le bouton « Sauvegarder » du chat y enregistre la conversation en note Markdown ; le bouton « Conversations » les recharge.')
				.addText((text) => {
					text
						.setPlaceholder('Conversations IA')
						.setValue(this.plugin.settings.chatFolder ?? '')
						.onChange(async (value) => {
							this.plugin.settings.chatFolder = normalizePath(value.trim() || 'Conversations IA');
							await this.plugin.saveSettings();
						});
					new FolderSuggest(this.plugin.app, text.inputEl);
				});
		});

		// 1.9 Configuration des Prompts & Actions IA (Sous-page)
		aiGroup.addPageLink({
			pageType: 'prompts-page',
			name: 'Prompts & Actions IA personnalisés',
			desc: 'Personnaliser les prompts de l\'éditeur, assigner un modèle léger dédié (ex: correction d\'orthographe) et configurer leur visibilité',
			icon: 'sparkles',
			open: () => this.openPage('prompts-page')
		});
	}

	/** Fenêtre de contexte et longueur des réponses : champ vide = valeur adaptée au fournisseur. */
	private renderLlmLimitSettings(aiGroup: SettingGroup): void {
		const provider = this.plugin.settings.llmProvider;
		const auto = autoLimits(provider);
		const fmt = (n: number) => n.toLocaleString('fr-FR');
		const isOllama = provider === 'ollama';
		const isLmStudio = provider === 'lm-studio' || provider === 'lmstudio';
		const providerHint = isOllama
			? ' Ollama ouvre le modèle avec cette fenêtre : plus elle est grande, plus il consomme de mémoire.'
			: isLmStudio
				? ' Dans LM Studio, réglez aussi la longueur de contexte au chargement du modèle, sur au moins cette valeur.'
				: '';

		const numberSetting = (
			name: string,
			desc: string,
			key: 'llmContextWindow' | 'llmMaxOutputTokens',
			autoLabel: string,
			min: number,
			max: number
		) => {
			aiGroup.addSetting((setting: Setting) => {
				setting
					.setName(name)
					.setDesc(desc)
					.addText((text) => {
						text.inputEl.type = 'number';
						text.inputEl.min = String(min);
						text.inputEl.max = String(max);
						text.inputEl.step = '1024';
						const current = this.plugin.settings[key];
						text
							.setPlaceholder(autoLabel)
							.setValue(current && current > 0 ? String(current) : '')
							.onChange(async (value) => {
								const n = Number(value);
								this.plugin.settings[key] = value.trim() && Number.isFinite(n) && n > 0
									? Math.min(max, Math.max(min, Math.round(n)))
									: AUTO_LIMIT;
								await this.plugin.saveSettings();
							});
					});
			});
		};

		numberSetting(
			'Fenêtre de contexte (tokens)',
			`Taille totale qu'une requête peut occuper chez le modèle. Elle fixe la part des notes envoyées : au-delà, la note est coupée et l'assistant peut en lire la suite. Laissez vide pour la valeur adaptée au fournisseur.${providerHint}`,
			'llmContextWindow',
			`Auto (${fmt(auto.contextWindow)})`,
			MIN_CONTEXT_WINDOW,
			MAX_CONTEXT_WINDOW
		);
		numberSetting(
			'Longueur maximale des réponses (tokens)',
			'Au-delà, la réponse du modèle s\'arrête net. Laissez vide pour la valeur adaptée au fournisseur ; si vous la fixez, ne dépassez pas la limite de sortie du modèle (16 384 pour gpt-4o-mini, par exemple).',
			'llmMaxOutputTokens',
			auto.maxOutputTokens ? `Auto (${fmt(auto.maxOutputTokens)})` : 'Auto (celle du modèle)',
			MIN_MAX_OUTPUT_TOKENS,
			MAX_MAX_OUTPUT_TOKENS
		);
	}

	private renderAppearanceSettings(): void {
		// =========================================================================
		// Apparence : densité de l'interface
		// =========================================================================
		const appearanceGroup = new SettingGroup(this.containerEl).setHeading(
			'Apparence',
			'layout-template',
			'Taille des textes, boutons et espacements dans toutes les vues du plugin.'
		);

		appearanceGroup.addSetting((setting: Setting) => {
			setting
				.setName('Densité de l’interface')
				.setDesc('Compacte réduit les marges, les boutons et les titres. Très compacte maximise l’information affichée, idéal dans la barre latérale.')
				.addDropdown((dropdown) => {
					dropdown
						.addOption('comfortable', 'Confortable (taille d’origine)')
						.addOption('compact', 'Compacte')
						.addOption('dense', 'Très compacte')
						.setValue(this.plugin.settings.uiDensity || 'compact')
						.onChange(async (value) => {
							this.plugin.settings.uiDensity = value as UiDensity;
							this.plugin.applyUiDensity();
							await this.plugin.saveSettings();
						});
				});
		});
	}

	private renderStartupSettings(): void {
		// =========================================================================
		// Démarrage : vues ouvertes automatiquement dans la barre latérale
		// =========================================================================
		const startupGroup = new SettingGroup(this.containerEl).setHeading(
			'Démarrage & barre latérale',
			'panel-right',
			'Vues ouvertes automatiquement dans la barre latérale droite au lancement d’Obsidian, en arrière-plan (sans prendre le focus). Une vue déjà ouverte n’est pas dupliquée.'
		);

		STARTUP_SIDEBAR_VIEWS.forEach((view) => {
			startupGroup.addSetting((setting: Setting) => {
				setting
					.setName(view.name)
					.addToggle((toggle) => {
						toggle
							.setValue((this.plugin.settings.startupSidebarViews || []).includes(view.type))
							.onChange(async (value) => {
								const current = new Set(this.plugin.settings.startupSidebarViews || []);
								if (value) current.add(view.type);
								else current.delete(view.type);
								// Conserve l'ordre du catalogue (ordre des onglets)
								this.plugin.settings.startupSidebarViews = STARTUP_SIDEBAR_VIEWS
									.map(v => v.type)
									.filter(type => current.has(type));
								await this.plugin.saveSettings();
							});
					});
				const iconEl = activeDocument.createElement('span');
				iconEl.addClass('sbm-group-heading-icon');
				setIcon(iconEl, view.icon);
				setting.nameEl.insertBefore(iconEl, setting.nameEl.firstChild);
			});
		});

		startupGroup.addSetting((setting: Setting) => {
			setting
				.setName('Ouvrir maintenant')
				.setDesc('Applique la sélection tout de suite, sans redémarrer Obsidian.')
				.addButton((btn) => {
					btn.setButtonText('Ouvrir les vues sélectionnées').onClick(async () => {
						await this.plugin.openStartupSidebarViews();
						new Notice('Vues ouvertes dans la barre latérale.');
					});
				});
		});
	}

	private renderVaultSettings(): void {
		// =========================================================================
		// 2. Structure du Coffre & Modèles de Notes (Templates)
		// =========================================================================
		const foldersGroup = new SettingGroup(this.containerEl).setHeading(
			'Dossiers & modèles de notes',
			'folder',
			'Dossiers de stockage, répertoire des modèles/templates et gestion du journal quotidien'
		);

		foldersGroup.addSetting((setting: Setting) => {
			setting
				.setName('Dossier boîte de réception (Inbox)')
				.setDesc('Dossier dans lequel les nouvelles notes brutes et captures sont créées')
				.addText((text) => {
					text
						.setPlaceholder('00 - Inbox')
						.setValue(this.plugin.settings.inboxFolder)
						.onChange(async (value) => {
							this.plugin.settings.inboxFolder = normalizePath(value.trim());
							await this.plugin.saveSettings();
						});
					new FolderSuggest(this.plugin.app, text.inputEl);
				});
		});

		foldersGroup.addSetting((setting: Setting) => {
			setting
				.setName('Dossier des modèles & templates')
				.setDesc('Dossier où sont stockés vos modèles de notes (fiches personnes, projets, comptes-rendus). Compatible Obsidian Templates, Templater et QuickAdd.')
				.addText((text) => {
					text
						.setPlaceholder('Templates')
						.setValue(this.plugin.settings.templatesFolder || 'Templates')
						.onChange(async (value) => {
							this.plugin.settings.templatesFolder = normalizePath(value.trim());
							await this.plugin.saveSettings();
						});
					new FolderSuggest(this.plugin.app, text.inputEl);
				});
		});

		foldersGroup.addSetting((setting: Setting) => {
			setting
				.setName('Dossier du journal (Daily notes)')
				.setDesc('Dossier contenant les notes quotidiennes du journal')
				.addText((text) => {
					text
						.setPlaceholder('04 - Journal')
						.setValue(this.plugin.settings.dailyNotesFolder)
						.onChange(async (value) => {
							this.plugin.settings.dailyNotesFolder = normalizePath(value.trim());
							await this.plugin.saveSettings();
						});
					new FolderSuggest(this.plugin.app, text.inputEl);
				});
		});

		foldersGroup.addSetting((setting: Setting) => {
			setting
				.setName('Modèle de note quotidienne (Template journalier)')
				.setDesc('Chemin du fichier modèle (.md) utilisé pour initialiser automatiquement la note quotidienne. Compatible Templater (<% ... %>) et Obsidian Templates.')
				.addText((text) => {
					text
						.setPlaceholder('Templates/Daily Note Template.md')
						.setValue(this.plugin.settings.dailyNoteTemplatePath || '')
						.onChange(async (value) => {
							this.plugin.settings.dailyNoteTemplatePath = normalizePath(value.trim());
							await this.plugin.saveSettings();
						});
					new FileSuggest(this.plugin.app, text.inputEl);
				});
		});

		foldersGroup.addSetting((setting: Setting) => {
			setting
				.setName('Créer et ouvrir automatiquement la note quotidienne lors du briefing')
				.setDesc('Si activé, le lancement du briefing du matin crée la note quotidienne avec le modèle configuré et l\'ouvre dans votre espace de travail.')
				.addToggle((toggle) => {
					toggle
						.setValue(this.plugin.settings.autoOpenDailyNoteOnBriefing !== false)
						.onChange(async (value) => {
							this.plugin.settings.autoOpenDailyNoteOnBriefing = value;
							await this.plugin.saveSettings();
						});
				});
		});
	}

	private renderTaskSyntaxSettings(): void {
		// =========================================================================
		// 3. Gestion des Tâches & Syntaxes de Métadonnées
		// =========================================================================
		const syntaxGroup = new SettingGroup(this.containerEl).setHeading(
			'Syntaxe des métadonnées',
			'check-square',
			'Format des échéances, des priorités, des niveaux d\'énergie et des récompenses'
		);

		syntaxGroup.addSetting((setting: Setting) => {
			setting
				.setName('Format principal des métadonnées de tâches')
				.setDesc('Format utilisé pour insérer ou mettre à jour les échéances, dates et statuts (Emojis Obsidian Tasks, Dataview [due:: ...], ou Tags #due/...)')
				.addDropdown((dropdown) => {
					dropdown
						.addOption('emoji', 'Tasks Emojis (📅, ⏳, 🛫, ✅, 🔺)')
						.addOption('dataview', 'Tasks Dataview ([due:: ...], [scheduled:: ...], [completion:: ...])')
						.addOption('tag', 'Tags (#due/..., #scheduled/..., #done/...)')
						.setValue(this.plugin.settings.taskFormat || 'emoji')
						.onChange(async (raw) => {
							const value = raw as 'emoji' | 'dataview' | 'tag';
							this.plugin.settings.taskFormat = value;
							if (value === 'dataview') {
								this.plugin.settings.priorityMode = 'emoji';
							} else if (value === 'tag') {
								this.plugin.settings.priorityMode = 'tag';
							}
							await this.plugin.saveSettings();
							this.rerender();
						});
				});
		});

		syntaxGroup.addSetting((setting: Setting) => {
			setting
				.setName('Format des priorités')
				.setDesc('Choisissez entre les émojis Obsidian Tasks (🔺 ⏫ 🔼 🔽 ⏬) ou les tags (#priorite/haute, #priority/high...)')
				.addDropdown((dropdown) => {
					dropdown
						.addOption('emoji', 'Emojis Obsidian Tasks (🔺 ⏫ 🔼 🔽 ⏬)')
						.addOption('tag', 'Tags (#priorite/haute, #priority/high...)')
						.setValue(this.plugin.settings.priorityMode)
						.onChange(async (raw) => {
							const value = raw as 'emoji' | 'tag';
							this.plugin.settings.priorityMode = value;
							await this.plugin.saveSettings();
							this.rerender();
						});
				});
		});

		if (this.plugin.settings.priorityMode === 'tag') {
			syntaxGroup.addSetting((setting: Setting) => {
				setting
					.setName('Nom du tag racine de priorité')
					.setDesc('Préfixe utilisé pour les niveaux de priorité sous forme de tags (ex: priorite -> #priorite/haute, #priorite/urgente)')
					.addText((text) => {
						text
							.setPlaceholder('priorite')
							.setValue(this.plugin.settings.priorityTagPrefix)
							.onChange(async (value) => {
								this.plugin.settings.priorityTagPrefix = value.trim() || 'priorite';
								await this.plugin.saveSettings();
							});
					});
			});
		}

		syntaxGroup.addSetting((setting: Setting) => {
			setting
				.setName('Préfixe du tag d\'énergie')
				.setDesc('Préfixe des tags d\'énergie (ex: energie -> #energie/4)')
				.addText((text) => {
					text
						.setValue(this.plugin.settings.energyTagPrefix)
						.onChange(async (value) => {
							this.plugin.settings.energyTagPrefix = value.trim() || 'energie';
							await this.plugin.saveSettings();
						});
				});
		});

		syntaxGroup.addSetting((setting: Setting) => {
			setting
				.setName('Préfixe du tag de pièces')
				.setDesc('Préfixe des tags de récompense gamifiée (ex: pieces -> #pieces/5)')
				.addText((text) => {
					text
						.setValue(this.plugin.settings.piecesTagPrefix)
						.onChange(async (value) => {
							this.plugin.settings.piecesTagPrefix = value.trim() || 'pieces';
							await this.plugin.saveSettings();
						});
				});
		});

		syntaxGroup.addSetting((setting: Setting) => {
			setting
				.setName('Format des dates')
				.setDesc('Format Moment.js (ex: YYYY-MM-DD)')
				.addText((text) => {
					text
						.setPlaceholder('YYYY-MM-DD')
						.setValue(this.plugin.settings.dateFormat)
						.onChange(async (value) => {
							this.plugin.settings.dateFormat = value.trim() || 'YYYY-MM-DD';
							await this.plugin.saveSettings();
						});
				});
		});

		syntaxGroup.addSetting((setting: Setting) => {
			setting
				.setName('Dates sous forme de liens wikilinks')
				.setDesc('Encadrer les dates dans des wikilinks [[YYYY-MM-DD]]')
				.addToggle((toggle) => {
					toggle
						.setValue(this.plugin.settings.useWikilinks)
						.onChange(async (value) => {
							this.plugin.settings.useWikilinks = value;
							await this.plugin.saveSettings();
						});
				});
		});
	}

	private renderPauseSettings(): void {
		// =========================================================================
		// 4. Mise en Pause des Tâches (On Hold)
		// =========================================================================
		const pauseGroup = new SettingGroup(this.containerEl).setHeading(
			'Mise en pause',
			'pause-circle',
			'Mise en veille temporaire des tâches et filtrage lors des briefings'
		);

		pauseGroup.addSetting((setting: Setting) => {
			setting
				.setName('Mode de mise en pause')
				.setDesc('Choisissez comment marquer une tâche mise en pause dans vos notes Markdown : via un tag dédié (#pause) ou via un symbole de statut Obsidian Tasks (- [?], - [p]).')
				.addDropdown((dropdown) => {
					dropdown
						.addOption('tag', '🏷️ Tag dédié (ex: #pause)')
						.addOption('status', '🔣 Symbole de statut Markdown (ex: - [?], - [p])')
						.setValue(this.plugin.settings.pauseMode || 'tag')
						.onChange(async (raw) => {
							const value = raw as 'tag' | 'status';
							this.plugin.settings.pauseMode = value;
							await this.plugin.saveSettings();
							this.rerender();
						});
				});
		});

		if (this.plugin.settings.pauseMode === 'tag') {
			pauseGroup.addSetting((setting: Setting) => {
				setting
					.setName('Tag utilisé pour la pause')
					.setDesc('Nom du tag ajouté aux tâches en pause (ex: pause -> #pause, en-pause -> #en-pause, on-hold -> #on-hold).')
					.addText((text) => {
						text
							.setPlaceholder('pause')
							.setValue(this.plugin.settings.pauseTag || 'pause')
							.onChange(async (value) => {
								this.plugin.settings.pauseTag = value.trim().replace(/^#/, '') || 'pause';
								await this.plugin.saveSettings();
							});
					});
			});
		} else {
			pauseGroup.addSetting((setting: Setting) => {
				setting
					.setName('Symbole de statut Markdown pour la pause')
					.setDesc('Caractère placé entre crochets dans la checkbox pour indiquer la pause (ex: ? pour - [?], p pour - [p]). Compatible avec Obsidian Tasks.')
					.addText((text) => {
						text
							.setPlaceholder('?')
							.setValue(this.plugin.settings.pauseStatusSymbol || '?')
							.onChange(async (value) => {
								const sym = value.trim() || '?';
								this.plugin.settings.pauseStatusSymbol = sym;
								if (!this.plugin.settings.statusSymbols.includes(sym)) {
									this.plugin.settings.statusSymbols.push(sym);
								}
								await this.plugin.saveSettings();
							});
					});
			});
		}
	}

	/** Tâches données par d'autres : jeton placé devant le nom de la personne. */
	private renderDelegationSettings(): void {
		const settings = this.plugin.settings;
		const group = new SettingGroup(this.containerEl).setHeading(
			'Personnes dans les tâches',
			'user-check',
			'Un jeton suivi d’un nom mentionne une personne dans une tâche. Choisissez ce que cette mention signifie pour vous.'
		);

		group.addSetting((setting: Setting) => {
			setting
				.setName('Sens de la mention')
				.setDesc(DELEGATION_LABELS[settings.delegationMode || 'assignee'].modeDesc)
				.addDropdown((dropdown) => {
					for (const mode of DELEGATION_MODES) dropdown.addOption(mode, DELEGATION_LABELS[mode].modeName);
					dropdown
						.setValue(settings.delegationMode || 'assignee')
						.onChange(async (value) => {
							settings.delegationMode = value as DelegationMode;
							await this.plugin.saveSettings();
							this.rerender();
						});
				});
		});

		if ((settings.delegationMode || 'assignee') === 'assignee') {
			group.addSetting((setting: Setting) => {
				const desc = () => {
					const names = DelegationFeature.parseNames(settings.delegationMyNames);
					return names.length
						? `Une tâche qui mentionne ${names.map(n => `${DelegationFeature.getToken()}${n.split(' ')[0]}`).join(' ou ')} reste la vôtre, même si elle cite aussi quelqu’un d’autre.`
						: '⚠️ À renseigner : sans votre nom, une tâche qui vous est attribuée (ex. écrite par un proche dans une note partagée) serait considérée comme celle de quelqu’un d’autre.';
				};
				setting
					.setName('Mes noms')
					.setDesc(desc())
					.addText((text) => {
						text
							.setPlaceholder('Melody, Mélo')
							.setValue(settings.delegationMyNames || '')
							.onChange(async (value) => {
								settings.delegationMyNames = value;
								await this.plugin.saveSettings();
								setting.setDesc(desc());
							});
					});
			});
		}

		const example = (token: string) => {
			const t = DelegationFeature.normalizeToken(token);
			const sep = /[:：]$/.test(t) ? ' ' : '';
			return `Exemples : « Relire le devis ${t}${sep}Antoine », « Appeler la banque ${t}${sep}[[Claire Dupont]] », « Préparer la salle ${t}${sep}"Jean Dupont" ». Un nom seul est relié à la note de contact correspondante quand elle existe (« Antoine » → [[Antoine Dupont]]).`;
		};

		group.addSetting((setting: Setting) => {
			setting
				.setName('Jeton')
				.setDesc(example(settings.delegatedTaskToken))
				.addText((text) => {
					text
						.setPlaceholder('@')
						.setValue(settings.delegatedTaskToken || '@')
						.onChange(async (value) => {
							settings.delegatedTaskToken = DelegationFeature.normalizeToken(value);
							setting.setDesc(example(value));
							await this.plugin.saveSettings();
						});
					text.inputEl.style.width = '7em';
				});
		});
	}

	private renderMatrixSettings(): void {
		// =========================================================================
		// 5. Matrice Eisenhower
		// =========================================================================
		const matrixGroup = new SettingGroup(this.containerEl).setHeading(
			'Matrice d’Eisenhower',
			'layout-grid',
			'Organisation et classification des tâches selon l\'urgence et l\'importance'
		);

		matrixGroup.addSetting((setting: Setting) => {
			setting
				.setName('Activer les quadrants')
				.setDesc('Désactivé : plus aucun quadrant n’est lu ni proposé. L’IA, le briefing, la reprise, les pièces et les trophées n’en tiennent plus compte, et les boutons de quadrant disparaissent. Les tags déjà présents dans vos notes ne sont pas modifiés.')
				.addToggle((toggle) => {
					toggle
						.setValue(this.plugin.settings.matrixEnabled !== false)
						.onChange(async (value) => {
							this.plugin.settings.matrixEnabled = value;
							MatrixFeature.setEnabled(value);
							await this.plugin.saveSettings();
							this.plugin.applyCalendarColors();
							this.plugin.refreshTaskViews();
							this.plugin.refreshGamificationViews();
							this.rerender();
						});
				});
		});

		if (this.plugin.settings.matrixEnabled !== false) matrixGroup.addSetting((setting: Setting) => {
			setting
				.setName('Fournisseur de matrice')
				.setDesc('Sélectionnez le format de tag de matrice utilisé dans votre coffre')
				.addDropdown((dropdown) => {
					dropdown
						.addOption('task-matrix', 'TaskMatrix (#tm/qN)')
						.addOption('focus-first', 'Focus First (#focus, #qN)')
						.addOption('custom', 'Tags personnalisés (#q1, #q2...)')
						.setValue(this.plugin.settings.matrixProvider)
						.onChange(async (raw) => {
							const value = raw as 'focus-first' | 'task-matrix' | 'quad-tasks' | '4d-matrix' | 'custom';
							this.plugin.settings.matrixProvider = value;
							await this.plugin.saveSettings();
						});
				});
		});
	}

	private renderStatusSettings(): void {
		// =========================================================================
		// Statuts de tâche du plugin Tasks
		// =========================================================================
		const statusGroup = new SettingGroup(this.containerEl).setHeading(
			'Statuts de tâche (plugin Tasks)',
			'list-checks',
			'Reprend les statuts personnalisés de Tasks : nom, type et statut suivant au clic sur la case, cases « non-tâche » ignorées, filtre global respecté.'
		);

		statusGroup.addSetting((setting: Setting) => {
			setting
				.setName('Utiliser les statuts du plugin Tasks')
				.setDesc('Les réglages de Tasks sont relus automatiquement dès qu’ils changent.')
				.addToggle((toggle) => {
					toggle
						.setValue(this.plugin.settings.useTasksPluginStatuses !== false)
						.onChange(async (value) => {
							this.plugin.settings.useTasksPluginStatuses = value;
							await this.plugin.saveSettings();
							await this.plugin.syncTasksPluginStatuses();
							this.plugin.refreshTaskViews();
							this.rerender();
						});
				})
				.addExtraButton((btn) => {
					btn.setIcon('refresh-cw').setTooltip('Relire les réglages de Tasks').onClick(async () => {
						const n = await this.plugin.syncTasksPluginStatuses();
						this.plugin.refreshTaskViews();
						new Notice(n ? `${n} statuts lus depuis le plugin Tasks.` : 'Plugin Tasks introuvable : statuts par défaut utilisés.');
						this.rerender();
					});
				});
		});

		statusGroup.addSetting((setting: Setting) => {
			const fromTasks = TaskStatusRegistry.isFromTasksPlugin();
			setting
				.setName(fromTasks ? 'Statuts reconnus' : 'Statuts reconnus (par défaut)')
				.setDesc(fromTasks
					? `Lus depuis le plugin Tasks${TaskStatusRegistry.globalFilter ? ` · filtre global : « ${TaskStatusRegistry.globalFilter} »` : ''}.`
					: 'Le plugin Tasks n’est pas installé dans ce coffre, ou l’option est désactivée.');
			setting.settingEl.addClass('sbm-setting-stacked');
			const typeLabels: Record<TasksStatusType, string> = {
				TODO: 'À faire', DONE: 'Terminée', IN_PROGRESS: 'En cours', CANCELLED: 'Annulée', ON_HOLD: 'En attente', NON_TASK: 'Non-tâche'
			};
			const list = setting.controlEl.createDiv({ cls: 'sbm-status-list' });
			TaskStatusRegistry.all().forEach(st => {
				const row = list.createDiv({ cls: `sbm-status-chip type-${st.type.toLowerCase()}` });
				row.createSpan({ cls: 'sbm-status-symbol', text: `[${st.symbol}]` });
				row.createSpan({ cls: 'sbm-status-name', text: st.name });
				row.createSpan({ cls: 'sbm-status-type', text: typeLabels[st.type] });
				row.createSpan({ cls: 'sbm-status-next', text: `→ [${st.nextStatusSymbol}]` });
			});
		});
	}

	private renderExclusionSettings(): void {
		// =========================================================================
		// Exclusion de tâches (toutes les requêtes du plugin)
		// =========================================================================
		const exclusionGroup = new SettingGroup(this.containerEl).setHeading(
			'Exclusion de tâches',
			'filter-x',
			'Tâches ignorées partout : tableau de bord, calendrier, briefing, revue du soir, reprise et recherches de l’IA. Les sous-tâches suivent leur tâche parente. Les pièces restent gagnées si vous les cochez.'
		);

		// Les vues sont actualisées peu après la fin de la saisie
		const refreshViews = debounce(() => this.plugin.refreshTaskViews(), 700, true);
		const exclusionField = (
			key: keyof TaskExclusionSettings,
			name: string,
			desc: string,
			placeholder: string
		) => {
			exclusionGroup.addSetting((setting: Setting) => {
				setting
					.setName(name)
					.setDesc(desc)
					.addTextArea((textarea) => {
						textarea
							.setPlaceholder(placeholder)
							.setValue(this.plugin.settings[key] || '')
							.onChange(async (value) => {
								this.plugin.settings[key] = value;
								await this.plugin.saveSettings();
								refreshViews();
							});
						textarea.inputEl.rows = 2;
					});
			});
		};

		exclusionField(
			'taskExcludeTags',
			'Tags',
			'Un tag exclut aussi ses sous-tags (#projet exclut #projet/client). Les tags de la note (frontmatter ou corps) comptent aussi.',
			'ex : #archive, #un-jour, #modèle, #idée'
		);
		exclusionField(
			'taskExcludeWords',
			'Mots ou expressions',
			'Recherchés dans le titre de la tâche, sans tenir compte des majuscules. Une expression régulière s’écrit entre barres obliques : /^brouillon/.',
			'ex : à voir plus tard, exemple, /^test\\b/'
		);
		exclusionField(
			'taskExcludePaths',
			'Dossiers ou fichiers',
			'Un dossier exclut tout son contenu. * remplace n’importe quels caractères (ex. *Brouillon*, Archives/2024*).',
			'ex : Archives, Modèles, 99 - Corbeille, *Brouillon*'
		);
		exclusionField(
			'taskExcludeStatuses',
			'Statuts',
			'Caractères de case à ignorer (voir la liste des statuts ci-dessus), ex. - pour les tâches annulées.',
			'ex : -, >, I'
		);

		exclusionGroup.addSetting((setting: Setting) => {
			const resultEl = createDiv({ cls: 'sbm-exclusion-result' });
			setting
				.setName('Tester les règles')
				.setDesc('Compte les tâches exclues dans le coffre et en montre quelques-unes.')
				.addButton((btn) => {
					btn.setButtonText('Tester').onClick(async () => {
						btn.setDisabled(true);
						btn.setButtonText('Analyse…');
						const reasonLabels: Record<ExclusionReason, string> = {
							tag: 'tag', 'note-tag': 'tag de la note', word: 'mot', path: 'dossier/fichier', status: 'statut', parent: 'tâche parente', others: 'attribuée à une autre personne'
						};
						const rules = getTaskExclusionRules(this.plugin.app, this.plugin.settings);
						let total = 0;
						const samples: Array<{ title: string; path: string; reason: string }> = [];
						let excluded = 0;
						for (const file of this.plugin.app.vault.getMarkdownFiles()) {
							const content = await this.plugin.app.vault.cachedRead(file);
							const tasks = TaskParser.parseAllTasks(content, file.path, this.plugin.settings);
							total += tasks.length;
							const kept = new Set(rules.filter(tasks));
							for (const t of tasks) {
								if (kept.has(t)) continue;
								excluded++;
								if (samples.length < 6) {
									samples.push({ title: t.title, path: file.path, reason: reasonLabels[rules.reasonFor(t) || 'parent'] });
								}
							}
						}
						resultEl.empty();
						resultEl.createDiv({ cls: 'sbm-exclusion-summary', text: `${excluded} tâche${excluded > 1 ? 's' : ''} exclue${excluded > 1 ? 's' : ''} sur ${total}.` });
						const ul = resultEl.createEl('ul');
						samples.forEach(sm => {
							const li = ul.createEl('li');
							li.createSpan({ text: sm.title || '(sans titre)' });
							li.createSpan({ cls: 'sbm-exclusion-meta', text: ` · ${sm.reason} · ${sm.path}` });
						});
						btn.setDisabled(false);
						btn.setButtonText('Tester');
					});
				});
			setting.descEl.appendChild(resultEl);
		});
	}

	private renderAiPrivacySettings(): void {
		// =========================================================================
		// 6. Confidentialité & Filtres d'Exclusion IA
		// =========================================================================
		const filtersGroup = new SettingGroup(this.containerEl).setHeading(
			'Confidentialité de l’IA',
			'shield',
			'Notes, dossiers, tags et métadonnées protégés ne devant jamais être envoyés à l\'IA'
		);

		filtersGroup.addSetting((setting: Setting) => {
			setting
				.setName('Dossiers exclus de l\'IA')
				.setDesc('Dossiers dont les fichiers et tâches ne seront jamais indexés, analysés ni envoyés à l\'IA (séparés par des virgules ou retours à la ligne).')
				.addTextArea((textarea) => {
					textarea
						.setPlaceholder('ex: Chaos/Archives, 99 - Privé, Templates, .trash')
						.setValue(this.plugin.settings.excludedFolders || '')
						.onChange(async (value) => {
							this.plugin.settings.excludedFolders = value;
							await this.plugin.saveSettings();
						});
					textarea.inputEl.rows = 2;
				});
		});

		filtersGroup.addSetting((setting: Setting) => {
			setting
				.setName('Fichiers exclus de l\'IA')
				.setDesc('Fichiers ou motifs avec jokers (*) à exclure totalement des requêtes IA (séparés par des virgules ou retours à la ligne).')
				.addTextArea((textarea) => {
					textarea
						.setPlaceholder('ex: MotsDePasse.md, Journal Intime.md, *.secret.md, *Confidentiel*')
						.setValue(this.plugin.settings.excludedFiles || '')
						.onChange(async (value) => {
							this.plugin.settings.excludedFiles = value;
							await this.plugin.saveSettings();
						});
					textarea.inputEl.rows = 2;
				});
		});

		filtersGroup.addSetting((setting: Setting) => {
			setting
				.setName('Tags exclus de l\'IA')
				.setDesc('Tags empêchant l\'envoi d\'une note ou d\'une tâche à l\'IA si elle le contient (séparés par des virgules ou retours à la ligne, ex: #secret, #prive).')
				.addTextArea((textarea) => {
					textarea
						.setPlaceholder('ex: #secret, #prive, #confidentiel, #perso, #no-ai')
						.setValue(this.plugin.settings.excludedTags || '')
						.onChange(async (value) => {
							this.plugin.settings.excludedTags = value;
							await this.plugin.saveSettings();
						});
					textarea.inputEl.rows = 2;
				});
		});

		filtersGroup.addSetting((setting: Setting) => {
			setting
				.setName('Propriétés frontmatter exclues de l\'IA')
				.setDesc('Propriétés YAML de note excluant la note de l\'IA (ex: private, secret: true, publish: false, no-ai).')
				.addTextArea((textarea) => {
					textarea
						.setPlaceholder('ex: private, secret: true, publish: false, confidential: true, no-ai')
						.setValue(this.plugin.settings.excludedProperties || '')
						.onChange(async (value) => {
							this.plugin.settings.excludedProperties = value;
							await this.plugin.saveSettings();
						});
					textarea.inputEl.rows = 2;
				});
		});
	}

	/** Zone de texte sur toute la largeur, libellé au-dessus. */
	private stackedTextArea(group: SettingGroup, opts: { name: string; desc: string; placeholder: string; rows: number; get: () => string; set: (v: string) => void }): void {
		group.addSetting((setting: Setting) => {
			setting
				.setName(opts.name)
				.setDesc(opts.desc)
				.addTextArea((textArea) => {
					textArea
						.setPlaceholder(opts.placeholder)
						.setValue(opts.get())
						.onChange(async (val) => {
							opts.set(val);
							await this.plugin.saveSettings();
						});
					textArea.inputEl.rows = opts.rows;
					textArea.inputEl.addClass('sbm-briefing-pref-textarea');
				});
			setting.settingEl.addClass('sbm-setting-stacked');
		});
	}

	private renderBriefingProfileSettings(): void {
		const prefs = () => this.plugin.settings.briefingPrefs;
		const group = new SettingGroup(this.containerEl).setHeading(
			'Votre profil',
			'user',
			'Ce que les briefings savent de vous. Rien n’est obligatoire : plus c’est précis, plus le plan est juste.'
		);
		this.stackedTextArea(group, {
			name: 'Qui êtes-vous ?',
			desc: 'Métier, contexte de vie, contraintes, façon de travailler. Envoyé à l’IA à chaque briefing.',
			placeholder: 'Ex. : graphiste indépendante, deux enfants. Je suis plus efficace le matin, l’après-midi est souvent coupé par l’école. Je prépare un déménagement en mars.',
			rows: 4,
			get: () => prefs().profile,
			set: (v) => { prefs().profile = v; }
		});
		group.addSetting((setting: Setting) => {
			setting
				.setName('Note de profil')
				.setDesc('Note du coffre lue à chaque briefing, si vous tenez déjà une note « À propos de moi ». Ses propriétés ne sont pas envoyées, et une note exclue des envois à l’IA n’est jamais lue.')
				.addText((text) => {
					text
						.setPlaceholder('Moi/À propos de moi.md')
						.setValue(prefs().profileNotePath)
						.onChange(async (value) => {
							prefs().profileNotePath = value.trim() ? normalizePath(value.trim()) : '';
							await this.plugin.saveSettings();
						});
					new FileSuggest(this.plugin.app, text.inputEl);
				});
		});
		this.stackedTextArea(group, {
			name: 'Objectifs du moment',
			desc: 'Un par ligne. Le matin, le plan privilégie ce qui les sert et signale un objectif que rien ne fait avancer ; le soir, la revue note ce qui a progressé.',
			placeholder: 'Lancer le site du studio avant fin mars\nCourir 3 fois par semaine\nFinir la formation de comptabilité',
			rows: 3,
			get: () => prefs().goals,
			set: (v) => { prefs().goals = v; }
		});
	}

	private renderBriefingRhythmSettings(): void {
		const prefs = () => this.plugin.settings.briefingPrefs;
		const group = new SettingGroup(this.containerEl).setHeading(
			'Votre semaine',
			'calendar-clock',
			'Pour ne pas planifier du travail un jour de repos ni une journée entière à 15 h.'
		);
		group.addSetting((setting: Setting) => {
			setting
				.setName('Jours travaillés')
				.setDesc('Les autres jours, le briefing allège et privilégie le personnel ; le soir, rien n’est reporté sur un jour de repos. Aucun jour choisi : pas de distinction.');
			const row = setting.controlEl.createDiv({ cls: 'sbm-weekday-picker' });
			// Lundi en premier, dimanche en dernier
			const order = [1, 2, 3, 4, 5, 6, 0];
			for (const day of order) {
				const btn = row.createEl('button', { cls: 'sbm-weekday-btn', text: WEEKDAY_NAMES[day].slice(0, 2) });
				btn.title = WEEKDAY_NAMES[day];
				btn.setAttr('aria-label', WEEKDAY_NAMES[day]);
				const sync = () => {
					const on = prefs().workDays.includes(day);
					btn.toggleClass('is-active', on);
					btn.setAttr('aria-pressed', String(on));
				};
				sync();
				btn.addEventListener('click', asyncHandler(async () => {
					const days = new Set(prefs().workDays);
					if (days.has(day)) days.delete(day);
					else days.add(day);
					prefs().workDays = [...days].sort();
					sync();
					await this.plugin.saveSettings();
				}));
			}
		});
		group.addSetting((setting: Setting) => {
			setting
				.setName('Horaires de travail')
				.setDesc('Début et fin, par ex. 9:00 et 17:30. Un briefing lancé en cours de journée ne planifie que ce qui tient dans le temps restant.');
			// Conteneur dédié : l'ordre début → fin ne dépend pas de la mise en page des contrôles
			const range = setting.controlEl.createDiv({ cls: 'sbm-time-range' });
			const field = (key: 'workStart' | 'workEnd', placeholder: string) => {
				const text = new TextComponent(range);
				text
					.setPlaceholder(placeholder)
					.setValue(prefs()[key])
					.onChange(async (value) => {
						const v = value.trim();
						const valid = !v || parseClock(v) !== undefined;
						text.inputEl.toggleClass('sbm-input-invalid', !valid);
						if (!valid) return;
						prefs()[key] = v;
						await this.plugin.saveSettings();
					});
				text.inputEl.addClass('sbm-time-input');
				text.inputEl.setAttr('aria-label', key === 'workStart' ? 'Début de la journée de travail' : 'Fin de la journée de travail');
			};
			field('workStart', '09:00');
			range.createSpan({ cls: 'sbm-time-sep', text: '–' });
			field('workEnd', '17:30');
		});
	}

	private renderBriefingStyleSettings(): void {
		const prefs = () => this.plugin.settings.briefingPrefs;
		const group = new SettingGroup(this.containerEl).setHeading(
			'Style',
			'message-square',
			'Le ton et la longueur des briefings, de la revue du soir et de la reprise.'
		);
		group.addSetting((setting: Setting) => {
			setting
				.setName('Ton')
				.setDesc('Chaleureux : copilote bienveillant. Direct : factuel, sans encouragements. Coach : énergique, tourné vers l’action. Sobre : note de synthèse.')
				.addDropdown((dropdown) => {
					for (const [id, tone] of Object.entries(BRIEFING_TONES)) dropdown.addOption(id, tone.name);
					dropdown.setValue(prefs().tone).onChange(async (val) => {
						prefs().tone = val as BriefingTone;
						await this.plugin.saveSettings();
					});
				});
		});
		group.addSetting((setting: Setting) => {
			setting
				.setName('Longueur')
				.setDesc('Court : une dizaine de lignes. Normal : selon le volume de la journée. Détaillé : avec le pourquoi de chaque choix.')
				.addDropdown((dropdown) => {
					for (const [id, length] of Object.entries(BRIEFING_LENGTHS)) dropdown.addOption(id, length.name);
					dropdown.setValue(prefs().length).onChange(async (val) => {
						prefs().length = val as BriefingLength;
						await this.plugin.saveSettings();
					});
				});
		});
	}

	private renderBriefingInboxSettings(): void {
		const prefs = () => this.plugin.settings.briefingPrefs;
		const group = new SettingGroup(this.containerEl).setHeading(
			'Boîte de réception',
			'inbox',
			'Ce que les briefings font des notes en attente. Réglage propre à ce coffre.'
		);
		group.addSetting((setting: Setting) => {
			const desc = () => INBOX_MODES[prefs().inboxMode].desc;
			setting
				.setName('Notes de la boîte de réception')
				.setDesc(desc())
				.addDropdown((dropdown) => {
					for (const [id, mode] of Object.entries(INBOX_MODES)) dropdown.addOption(id, mode.name);
					dropdown.setValue(prefs().inboxMode).onChange(async (val) => {
						prefs().inboxMode = val as InboxMode;
						setting.setDesc(desc());
						await this.plugin.saveSettings();
					});
				});
		});
	}

	private renderBriefingContentSettings(kind: 'morning' | 'evening'): void {
		const prefs = () => this.plugin.settings.briefingPrefs;
		const morning = kind === 'morning';
		const group = new SettingGroup(this.containerEl).setHeading(
			morning ? 'Briefing du matin' : 'Revue du soir',
			morning ? 'sun' : 'moon',
			morning
				? 'Le plan du jour est calculé par le plugin ; l’IA écrit seulement un court mot du jour. Parties affichées autour du plan ; une partie vide n’apparaît pas.'
				: 'Parties proposées après le bilan de la journée, toujours présent. Une partie sans contenu est omise.'
		);
		const defs = morning ? MORNING_SECTIONS : EVENING_SECTIONS;
		for (const def of defs) {
			group.addSetting((setting: Setting) => {
				setting
					.setName(def.name)
					.setDesc(def.desc)
					.addToggle((toggle) => {
						const sections = (morning ? prefs().morningSections : prefs().eveningSections) as Record<string, boolean>;
						toggle.setValue(sections[def.id] !== false).onChange(async (value) => {
							sections[def.id] = value;
							await this.plugin.saveSettings();
						});
					});
			});
		}
		this.stackedTextArea(group, {
			name: morning ? 'Consignes pour le briefing du matin' : 'Consignes pour la revue du soir',
			desc: 'S’ajoutent aux instructions personnalisées de l’IA, pour ce briefing seulement.',
			placeholder: morning
				? 'Ex. : commence toujours par le sport. Le lundi, rappelle-moi de faire le point sur la semaine.'
				: 'Ex. : demande-moi ce qui m’a donné de l’énergie aujourd’hui. Pas de tâches professionnelles le vendredi soir.',
			rows: 3,
			get: () => (morning ? prefs().morningInstructions : prefs().eveningInstructions),
			set: (v) => {
				if (morning) prefs().morningInstructions = v;
				else prefs().eveningInstructions = v;
			}
		});
	}

	private renderAiPrioritySettings(): void {
		// =========================================================================
		// 7. Règles de Priorité & Valorisation IA (Briefing)
		// =========================================================================
		const priorityGroup = new SettingGroup(this.containerEl).setHeading(
			'Priorités du briefing',
			'sparkles',
			'Tags et propriétés frontmatter accordant une priorité maximale lors du briefing matinal'
		);

		priorityGroup.addSetting((setting: Setting) => {
			setting
				.setName('Tags prioritaires')
				.setDesc('Tags accordant une priorité maximale aux notes et tâches correspondantes lors de l\'analyse du matin et de la sélection des priorités (séparés par des virgules ou retours à la ligne).')
				.addTextArea((textarea) => {
					textarea
						.setPlaceholder('ex: #urgent, #prioritaire, #important, #focus, #p1')
						.setValue(this.plugin.settings.priorityTags || '')
						.onChange(async (value) => {
							this.plugin.settings.priorityTags = value;
							await this.plugin.saveSettings();
						});
					textarea.inputEl.rows = 2;
				});
		});

		priorityGroup.addSetting((setting: Setting) => {
			setting
				.setName('Propriétés frontmatter prioritaires')
				.setDesc('Propriétés YAML valorisant la priorité des notes et de leurs tâches pour l\'IA (ex: priorite: haute, focus: true, statut: actif, priority: high).')
				.addTextArea((textarea) => {
					textarea
						.setPlaceholder('ex: priorite: haute, focus: true, statut: actif, priority: high')
						.setValue(this.plugin.settings.priorityProperties || '')
						.onChange(async (value) => {
							this.plugin.settings.priorityProperties = value;
							await this.plugin.saveSettings();
						});
					textarea.inputEl.rows = 2;
				});
		});
	}

	private renderVoiceSettings(): void {
		// =========================================================================
		// 8. Reconnaissance Vocale & Dictée (Voice-to-Text)
		// =========================================================================
		const sttGroup = new SettingGroup(this.containerEl).setHeading(
			'Reconnaissance vocale',
			'mic',
			'Transcription vocale locale Whisper WebAssembly ou reconnaissance système'
		);

		sttGroup.addSetting((setting: Setting) => {
			setting
				.setName('Moteur de transcription')
				.setDesc('Choisissez entre le modèle Whisper local (100% privé, sans serveur) et la reconnaissance vocale système (Web Speech API).')
				.addDropdown((dropdown) => {
					dropdown
						.addOption('whisper-local', '🧠 Modèle Whisper WebAssembly local (100% Privé & Hors-ligne)')
						.addOption('web-speech', '⚡ Reconnaissance vocale système native (Web Speech API - 0 Mo)')
						.setValue(this.plugin.settings.sttEngine || 'whisper-local')
						.onChange(async (val: any) => {
							this.plugin.settings.sttEngine = val;
							await this.plugin.saveSettings();
							this.rerender();
						});
				});
		});

		if ((this.plugin.settings.sttEngine || 'whisper-local') === 'whisper-local') {
			sttGroup.addSetting((setting: Setting) => {
				setting
					.setName('Modèle Whisper')
					.setDesc('Taille du modèle Whisper quantifié chargé dans le navigateur. "Whisper Base" est vivement recommandé pour le français.')
					.addDropdown((dropdown) => {
						dropdown
							.addOption('whisper-base', '⚖️ Whisper Base (~73 Mo - Précision recommandée en français)')
							.addOption('whisper-tiny', '⚡ Whisper Tiny (~39 Mo - Ultra-rapide & léger)')
							.addOption('whisper-small', '🎯 Whisper Small (~240 Mo - Haute fidélité & précision)')
							.setValue(this.plugin.settings.sttModel || 'whisper-base')
							.onChange(async (val: any) => {
								this.plugin.settings.sttModel = val;
								await this.plugin.saveSettings();
							});
					});
			});
		}

		sttGroup.addSetting((setting: Setting) => {
			setting
				.setName('Langue par défaut de transcription')
				.setDesc('Langue de reconnaissance pour la transcription vocale (Français par défaut).')
				.addDropdown((dropdown) => {
					dropdown
						.addOption('fr', '🇫🇷 Français (Par défaut)')
						.addOption('en', '🇬🇧 Anglais')
						.addOption('auto', '🌐 Détection automatique multilingue')
						.setValue(this.plugin.settings.sttLanguage || 'fr')
						.onChange(async (val: any) => {
							this.plugin.settings.sttLanguage = val;
							await this.plugin.saveSettings();
						});
				});
		});

		sttGroup.addSetting((setting: Setting) => {
			setting
				.setName('Envoi automatique après la dictée')
				.setDesc('Si activé, le message transcrit sera directement soumis à l\'IA dès l\'arrêt de l\'enregistrement vocal.')
				.addToggle((toggle) => {
					toggle
						.setValue(this.plugin.settings.sttAutoSend ?? false)
						.onChange(async (val) => {
							this.plugin.settings.sttAutoSend = val;
							await this.plugin.saveSettings();
						});
				});
		});
	}

	private renderGoogleSettings(): void {
		// =========================================================================
		// 9. Google Calendar & Synchronisation Agendas
		// =========================================================================
		const calGroup = new SettingGroup(this.containerEl).setHeading(
			'Connexion',
			'calendar',
			'Connexion OAuth, synchronisation des calendriers et distinction des rôles'
		);

		calGroup.addSetting((setting: Setting) => {
			setting
				.setName('Client ID Google (Obligatoire)')
				.setDesc('Votre Google Cloud OAuth Client ID (Type Application de bureau ou Application Web).')
				.addText((text) => {
					text
						.setPlaceholder('ex: 123456789-xxx.apps.googleusercontent.com')
						.setValue(this.plugin.settings.googleClientId || '')
						.onChange(async (val) => {
							this.plugin.settings.googleClientId = val.trim();
							await this.plugin.saveSettings();
						});
				});
		});

		calGroup.addSetting((setting: Setting) => {
			setting
				.setName('Client Secret Google (Obligatoire)')
				.setDesc('Votre Google Cloud OAuth Client Secret (GOCSPX-...).')
				.addText((text) => {
					text
						.setPlaceholder('GOCSPX-...')
						.setValue(this.plugin.settings.googleClientSecret || '')
						.onChange(async (val) => {
							this.plugin.settings.googleClientSecret = val.trim();
							await this.plugin.saveSettings();
						});
					text.inputEl.type = 'password';
				});
		});

		const isLoggedIn = !!this.plugin.settings.googleRefreshToken;

		if (isLoggedIn) {
			calGroup.addSetting((setting: Setting) => {
				setting
					.setName('Statut : 🟢 Connecté à Google Calendar')
					.setDesc('Votre compte est authentifié. Personnalisez ci-dessous le rôle et le propriétaire de chaque calendrier pour guider précisément l\'IA.')
					.addButton((btn) => {
						btn
							.setButtonText('🔄 Actualiser la liste')
							.setTooltip('Interroger l\'API Google pour lister tous vos calendriers')
							.onClick(async () => {
								btn.setDisabled(true);
								btn.setButtonText('⏳ Chargement...');
								try {
									this.discoveredCalendars = await GoogleCalendarService.listCalendars(this.plugin.settings);
									btn.setDisabled(false);
									btn.setButtonText('🔄 Actualiser la liste');
									new Notice(`📅 ${this.discoveredCalendars.length} calendrier(s) synchronisé(s).`);
									this.rerender();
								} catch (err: unknown) {
									btn.setDisabled(false);
									btn.setButtonText('🔄 Actualiser la liste');
									const msg = err instanceof Error ? err.message : String(err);
									new Notice(`❌ Erreur récupération calendriers : ${msg}`);
								}
							});
					})
					.addButton((btn) => {
						btn
							.setButtonText('🔄 Tester la connexion')
							.onClick(async () => {
								btn.setDisabled(true);
								btn.setButtonText('⏳ Test...');
								try {
									const events = await GoogleCalendarService.getEvents(this.plugin.settings);
									btn.setDisabled(false);
									btn.setButtonText('🔄 Tester la connexion');
									new Notice(`✅ Connexion réussie ! ${events.length} événement(s) récupéré(s).`);
								} catch (err: unknown) {
									btn.setDisabled(false);
									btn.setButtonText('🔄 Tester la connexion');
									const msg = err instanceof Error ? err.message : String(err);
									new Notice(`❌ Erreur connexion : ${msg}`);
								}
							});
					})
					.addButton((btn) => {
						btn
							.setButtonText('Déconnecter')
							.setWarning()
							.onClick(async () => {
								await GoogleCalendarService.logoutGoogle(this.plugin);
								this.discoveredCalendars = null;
								this.rerender();
							});
					});
			});

			if (!this.plugin.settings.calendarsConfig) {
				this.plugin.settings.calendarsConfig = {};
			}

			// Chargé seulement à l'affichage réel (jamais pendant l'indexation de la recherche)
			calGroup.afterRender(() => {
				if (this.discoveredCalendars !== null) return;
				this.discoveredCalendars = [];
				GoogleCalendarService.listCalendars(this.plugin.settings).then((cals) => {
					this.discoveredCalendars = cals;
					if (cals.length > 0) this.rerender();
				}).catch(() => {
					this.discoveredCalendars = [];
				});
			});

			if (this.discoveredCalendars && this.discoveredCalendars.length > 0) {
				const calendarListGroup = new SettingGroup(this.containerEl).setHeading(
					'Rôle et couleur de chaque agenda',
					'calendar-check',
					'Définissez si chaque calendrier est principal, secondaire ou consultatif'
				);

				this.discoveredCalendars.forEach((c) => {
					const defaultCalId = this.plugin.settings.defaultCalendarId || 'primary';
					const isPrimaryByDefault = c.id === defaultCalId || (defaultCalId === 'primary' && !!c.primary);

					if (!this.plugin.settings.calendarsConfig![c.id]) {
						this.plugin.settings.calendarsConfig![c.id] = {
							id: c.id,
							summary: c.summary,
							role: isPrimaryByDefault ? 'primary' : 'other_person'
						};
					}

					const conf = this.plugin.settings.calendarsConfig![c.id];

					calendarListGroup.addSetting((setting: Setting) => {
						const primaryBadge = c.primary ? ' (Compte principal)' : '';
						setting
							.setName(`📅 ${c.summary}${primaryBadge}`)
							.setDesc(`ID : ${c.id}${c.description ? ` — ${c.description.slice(0, 50)}` : ''}`)
							.addDropdown((dropdown) => {
								dropdown.addOption('primary', '🌟 Calendrier principal (Mon agenda de référence)');
								dropdown.addOption('secondary', '🎯 Calendrier secondaire (Mes événements perso/flexibles)');
								dropdown.addOption('other_person', '👥 Calendrier d\'une autre personne (Consultatif)');
								dropdown.addOption('ignore', '🚫 Ne pas requêter (Ignoré)');

								dropdown.setValue(conf.role);

								dropdown.onChange(async (val) => {
									conf.role = val as CalendarRole;
									if (val === 'primary') {
										this.plugin.settings.defaultCalendarId = c.id;
									}
									await this.plugin.saveSettings();
									this.rerender();
								});
							});

						if (conf.role !== 'ignore') {
							const roleColor = conf.role === 'other_person'
								? () => (this.plugin.settings.otherPersonCalendarColor || '').trim() || OTHER_PERSON_COLOR
								: conf.role === 'primary'
									? () => (this.plugin.settings.primaryCalendarColor || '').trim() || this.themeColorHex('var(--interactive-accent)', '#8a5cf5')
									: () => (this.plugin.settings.useGoogleCalendarColors && c.backgroundColor) || SECONDARY_PALETTE[0];
							this.addColorControl(setting, () => conf.color || '', (v) => { conf.color = v; },
								() => (this.plugin.settings.useGoogleCalendarColors && c.backgroundColor) || roleColor());
						}

						if (conf.role === 'other_person') {
							setting.addText((text) => {
								text
									.setPlaceholder('Qui ? (ex: Sophie (conjointe), Équipe Tech...)')
									.setValue(conf.ownerName || '')
									.onChange(async (name) => {
										conf.ownerName = name.trim();
										await this.plugin.saveSettings();
									});
								text.inputEl.style.width = '200px';
							});
						}
					});
				});
			}
		} else {
			calGroup.addSetting((setting: Setting) => {
				setting
					.setName('Lancer l\'approbation Google Calendar')
					.setDesc('Démarre le serveur local temporaire et ouvre la page d\'autorisation Google dans votre navigateur. Assurez-vous d\'avoir ajouté l\'URI de redirection "http://127.0.0.1:42813/callback" dans votre console Google Cloud.')
					.addButton((btn) => {
						btn
							.setButtonText('🔗 Se connecter à Google Calendar')
							.setCta()
							.onClick(async () => {
								btn.setDisabled(true);
								btn.setButtonText('⏳ Attente d\'approbation...');
								await GoogleCalendarService.startGoogleLogin(this.plugin, (success) => {
									btn.setDisabled(false);
									btn.setButtonText('🔗 Se connecter à Google Calendar');
									if (success) {
										this.rerender();
									}
								});
							});
					});
			});
		}
	}

	/**
	 * Activation des grandes fonctionnalités. Couper une fonctionnalité retire aussitôt ses vues,
	 * ses icônes du ruban, ses commandes et sa section de réglages.
	 */
	private renderFeatureSettings(): void {
		const group = new SettingGroup(this.containerEl).setHeading(
			'Fonctionnalités actives',
			'toggle-left',
			'Ce qui est décoché disparaît du ruban, de la palette de commandes et des réglages. Rien n’est supprimé : réactiver remet tout en place.'
		);

		for (const feature of FEATURE_DEFINITIONS) {
			group.addSetting((setting: Setting) => {
				setting
					.setName(feature.name)
					.setDesc(feature.desc)
					.addToggle((toggle) => {
						toggle
							.setValue(isFeatureEnabled(this.plugin.settings, feature.key))
							.onChange(async (value) => {
								this.plugin.settings[feature.setting] = value;
								await this.plugin.saveSettings();
								this.plugin.syncFeatureUi();
								// Les sections concernées apparaissent ou disparaissent tout de suite
								this.rerender();
							});
					});
				setting.descEl.createDiv({ cls: 'sbm-feature-includes', text: feature.includes });
			});
		}
	}

	private renderGamificationSettings(): void {
		// =========================================================================
		// 10. Gamification & Boutique de Récompenses
		// =========================================================================
		const gamificationGroup = new SettingGroup(this.containerEl).setHeading(
			'Énergie',
			'zap'
		);

		gamificationGroup.addSetting((setting: Setting) => {
			setting
				.setName('Niveau d\'énergie initial')
				.setDesc('Votre niveau d\'énergie de base par défaut (de 1 à 10)')
				.addSlider((slider) => {
					slider
						.setLimits(1, 10, 1)
						.setValue(this.plugin.settings.energyLevel)
						.setDynamicTooltip()
						.onChange(async (value) => {
							this.plugin.settings.energyLevel = value;
							await this.plugin.saveSettings();
						});
				});
		});

		if (!isFeatureEnabled(this.plugin.settings, 'gamification')) return;
		// Boutique affichée directement dans la section (plus de sous-page à un seul lien)
		renderRewardsGroups(this.containerEl, this.plugin, () => this.rerender());
	}
}
