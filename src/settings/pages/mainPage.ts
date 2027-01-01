import { t, dateLocale } from '../../i18n';
import { DropdownComponent, Setting, TextComponent, setIcon, Notice, normalizePath, debounce } from 'obsidian';
import { BaseSettingsPage } from '../baseSettingsPage';
import { SettingGroup, SectionOptions } from '../settingGroup';
import { FolderSuggest } from '../../suggesters/folderSuggest';
import { FileSuggest } from '../../suggesters/fileSuggest';
import { SecretsManagementModal, secretProviders } from '../../modals/secretsManagementModal';
import { ModelDiscoveryService, ModelOption } from '../../services/modelDiscoveryService';
import { GoogleCalendarService } from '../../services/googleCalendarService';
import { GoogleCalendarListEntry, CalendarRole } from '../../models/googleCalendar';
import { LLMProvider, UNSLOTH_LOADED_MODEL, providerKind } from '../../models/llm';
import { addServer, endpointFor, providerInfo, providersOf, removeServer, renameServer, setEndpoint, switchProvider } from '../../services/modelChoice';
import { STARTUP_SIDEBAR_VIEWS, UiDensity } from '../../main';
import type { SecondBrainSettings } from '../../main';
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
import { DayPlanOutput } from '../../models/dayPlanner';
import { DayPlannerService } from '../../services/dayPlannerService';
import { DurationsModal } from '../../modals/durationsModal';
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
	/** Modèles trouvés par « Détecter », proposés dans la liste à la place des préréglages. */
	private detectedModels: { provider: LLMProvider; models: ModelOption[] } | null = null;
	private entrySample = t('settings.entries.sample');
	private refreshCalendarViews = debounce(() => this.plugin.refreshTaskViews(), 600, true);

	/** Couleur d'une variable du thème convertie en hexadécimal (valeur affichée par le sélecteur quand rien n'est choisi). */
	private themeColorHex(cssColor: string, fallback: string): string {
		const probe = this.containerEl.doc.body.createDiv({ cls: 'sbm-hidden' });
		probe.setCssStyles({ color: cssColor });
		const rgb = probe.win.getComputedStyle(probe).color;
		probe.remove();
		const m = rgb.match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/);
		if (!m) return fallback;
		return '#' + [m[1], m[2], m[3]].map(n => Number(n).toString(16).padStart(2, '0')).join('');
	}

	/** Sélecteur de couleur avec bouton de retour à la couleur par défaut ('' = défaut). */
	private addColorControl(setting: Setting, get: () => string, set: (value: string) => void, defaultColor: () => string): void {
		const custom = (get() || '').trim();
		if (!custom) setting.descEl.createSpan({ cls: 'sbm-color-default-hint', text: t('settings.colors.defaultHint') });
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
				btn.setIcon('rotate-ccw').setTooltip(t('settings.colors.reset')).onClick(async () => {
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
			t('settings.colors.heading'),
			'palette',
			t('settings.colors.desc')
		);
		const theme = (cssColor: string, fallback: string) => () => this.themeColorHex(cssColor, fallback);
		const add = (name: string, desc: string, key: 'taskColorQ1' | 'taskColorQ2' | 'taskColorQ3' | 'taskColorQ4' | 'taskColorPrioHighest' | 'taskColorPrioHigh' | 'taskColorPrioMedium' | 'taskColorPrioLow' | 'taskColorPrioLowest' | 'taskColorDefault' | 'dailyEntriesColor' | 'calendarTodayColor' | 'primaryCalendarColor' | 'otherPersonCalendarColor', defaultColor: () => string) => {
			group.addSetting((setting: Setting) => {
				setting.setName(name).setDesc(desc);
				this.addColorControl(setting, () => s[key] || '', (v) => { s[key] = v; }, defaultColor);
			});
		};

		if (s.matrixEnabled !== false) {
			add(t('settings.colors.q1'), t('settings.colors.q1Desc'), 'taskColorQ1', theme('var(--color-red)', '#e93147'));
			add(t('settings.colors.q2'), t('settings.colors.q2Desc'), 'taskColorQ2', theme('var(--interactive-accent)', '#8a5cf5'));
			add(t('settings.colors.q3'), t('settings.colors.q3Desc'), 'taskColorQ3', theme('var(--color-orange)', '#ec7500'));
			add(t('settings.colors.q4'), t('settings.colors.q4Desc'), 'taskColorQ4', theme('var(--text-faint)', '#999999'));
			add(t('settings.colors.other'), t('settings.colors.otherQuadDesc'), 'taskColorDefault', theme('var(--background-modifier-border-hover, var(--text-faint))', '#bdbdbd'));
		} else {
			const prioDesc = t('settings.colors.byPriority');
			add(t('settings.colors.highest'), prioDesc, 'taskColorPrioHighest', theme('var(--color-red)', '#e93147'));
			add(t('settings.colors.high'), prioDesc, 'taskColorPrioHigh', theme('var(--color-orange)', '#ec7500'));
			add(t('settings.colors.medium'), prioDesc, 'taskColorPrioMedium', theme('var(--color-yellow)', '#e0ac00'));
			add(t('settings.colors.low'), prioDesc, 'taskColorPrioLow', theme('var(--color-blue)', '#086ddd'));
			add(t('settings.colors.lowest'), prioDesc, 'taskColorPrioLowest', theme('var(--text-faint)', '#999999'));
			add(t('settings.colors.other'), t('settings.colors.otherPrioDesc'), 'taskColorDefault', theme('var(--background-modifier-border-hover, var(--text-faint))', '#bdbdbd'));
		}
		add(t('settings.colors.entries'), t('settings.colors.entriesDesc'), 'dailyEntriesColor', theme('var(--color-purple, #a855f7)', '#a855f7'));
		add(t('settings.colors.today'), t('settings.colors.todayDesc'), 'calendarTodayColor', theme('var(--interactive-accent)', '#8a5cf5'));
		add(t('settings.colors.primaryCalendar'), t('settings.colors.primaryCalendarDesc'), 'primaryCalendarColor', theme('var(--interactive-accent)', '#8a5cf5'));
		add(t('settings.colors.otherCalendars'), t('settings.colors.otherCalendarsDesc'), 'otherPersonCalendarColor', () => OTHER_PERSON_COLOR);

		group.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.colors.googleColors'))
				.setDesc(t('settings.colors.googleColorsDesc'))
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
			t('settings.taskCreation.heading'),
			'list-plus',
			t('settings.taskCreation.desc')
		);
		group.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.taskCreation.section'))
				.setDesc(t('settings.taskCreation.sectionDesc'))
				.addText((text) => {
					text
						.setPlaceholder(t('settings.taskCreation.sectionPlaceholder'))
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
			t('settings.energy.heading'),
			'battery-medium',
			t('settings.energy.desc')
		);
		const save = async (rerender = false) => {
			await this.plugin.saveSettings();
			this.refreshCalendarViews();
			if (rerender) this.rerender();
		};
		const on = s.calendarEnergyMeter !== false;

		group.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.energy.show'))
				.setDesc(t('settings.energy.showDesc'))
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
				.setName(t('settings.energy.capacity'))
				.setDesc(t('settings.energy.capacityDesc'))
				.addSlider((slider) => {
					slider.setLimits(5, 50, 1).setValue(Number(s.calendarEnergyCapacity) || 15).onChange(async (val) => {
						s.calendarEnergyCapacity = val;
						await save();
					});
				});
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.energy.adapt'))
				.setDesc(t('settings.energy.adaptDesc'))
				.addToggle((toggle) => {
					toggle.setValue(s.calendarEnergyFollowLevel !== false).onChange(async (val) => {
						s.calendarEnergyFollowLevel = val;
						await save();
					});
				});
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.energy.countEvents'))
				.setDesc(t('settings.energy.countEventsDesc'))
				.addToggle((toggle) => {
					toggle.setValue(s.calendarEnergyCountEvents !== false).onChange(async (val) => {
						s.calendarEnergyCountEvents = val;
						await save();
					});
				});
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.energy.countEntries'))
				.setDesc(t('settings.energy.countEntriesDesc'))
				.addToggle((toggle) => {
					toggle.setValue(s.calendarEnergyCountEntries !== false).onChange(async (val) => {
						s.calendarEnergyCountEntries = val;
						await save();
					});
				});
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.energy.pointsPerHour'))
				.setDesc(t('settings.energy.pointsPerHourDesc'))
				.addSlider((slider) => {
					slider.setLimits(0.5, 6, 0.5).setValue(Number(s.calendarEnergyPointsPerHour ?? 2)).onChange(async (val) => {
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
			t('settings.presets.heading'),
			'filter',
			t('settings.presets.desc')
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
				.setName(t('settings.presets.onOpen'))
				.setDesc(t('settings.presets.onOpenDesc'))
				.addDropdown((dropdown) => {
					dropdown.addOption('', t('settings.presets.lastUsed'));
					presets.forEach(p => { dropdown.addOption(p.id, p.name); });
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
					.setName(t('settings.presets.none'))
					.setDesc(t('settings.presets.noneDesc'));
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
				const summary = chips.length ? chips.map(c => c.detail || c.label).join(' · ') : t('settings.presets.showAll');
				const origin = preset.builtin ? (isPresetModified(preset) ? t('settings.presets.builtinModified') : t('settings.presets.builtin')) : t('settings.presets.custom');
				setting
					.setName(preset.name)
					.setDesc(`${origin} — ${summary}`)
					.addText((text) => {
						text.setPlaceholder(t('common.name')).setValue(preset.name).onChange(async (val) => {
							const name = val.trim();
							if (!name) return;
							preset.name = name;
							setting.setName(name);
							await this.plugin.saveSettings();
							this.refreshCalendarViews();
						});
						text.inputEl.addClass('sbm-input-md');
					})
					.addExtraButton((btn) => {
						btn.setIcon('arrow-up').setTooltip(t('common.moveUp')).setDisabled(index === 0).onClick(() => {
							const next = [...presets];
							[next[index - 1], next[index]] = [next[index], next[index - 1]];
							void save(next);
						});
					})
					.addExtraButton((btn) => {
						btn.setIcon('arrow-down').setTooltip(t('common.moveDown')).setDisabled(index === presets.length - 1).onClick(() => {
							const next = [...presets];
							[next[index + 1], next[index]] = [next[index], next[index + 1]];
							void save(next);
						});
					});
				if (preset.builtin && isPresetModified(preset)) {
					setting.addExtraButton((btn) => {
						btn.setIcon('rotate-ccw').setTooltip(t('settings.presets.restoreOne')).onClick(() => void save(restoreDefaultPreset(presets, preset.id)));
					});
				}
				setting.addExtraButton((btn) => {
					btn.setIcon('trash-2').setTooltip(t('settings.presets.delete')).onClick(() => {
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
				.setName(t('settings.presets.restoreAll'))
				.setDesc(missing || modified
					? t('settings.presets.restoreAllDesc', { changes: [missing ? t('settings.presets.deletedCount', { count: missing }) : '', modified ? t('settings.presets.modifiedCount', { count: modified }) : ''].filter(Boolean).join(', ') })
					: t('settings.presets.allOriginal'))
				.addButton((btn) => {
					btn.setButtonText(t('common.restore')).setDisabled(!missing && !modified).onClick(() => void save(restoreAllDefaultPresets(presets)));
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
				setting.setName(t('settings.rules.none')).setDesc(emptyText);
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
						toggle.setTooltip(rule.enabled ? t('common.disable') : t('common.enable')).setValue(rule.enabled).onChange(async (val) => {
							rule.enabled = val;
							await save([...rules]);
						});
					})
					.addExtraButton((btn) => {
						btn.setIcon('arrow-up').setTooltip(t('settings.rules.moveUp')).setDisabled(index === 0).onClick(() => {
							const next = [...rules];
							[next[index - 1], next[index]] = [next[index], next[index - 1]];
							void save(next);
						});
					})
					.addExtraButton((btn) => {
						btn.setIcon('arrow-down').setTooltip(t('common.moveDown')).setDisabled(index === rules.length - 1).onClick(() => {
							const next = [...rules];
							[next[index + 1], next[index]] = [next[index], next[index + 1]];
							void save(next);
						});
					})
					.addExtraButton((btn) => {
						btn.setIcon('pencil').setTooltip(t('common.edit')).onClick(() => {
							new DisplayRuleModal(this.plugin.app, rule, async (edited) => {
								await save(rules.map(r => (r.id === rule.id ? edited as T : r)));
							}).open();
						});
					})
					.addExtraButton((btn) => {
						btn.setIcon('trash-2').setTooltip(t('common.delete')).onClick(() => {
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
			t('settings.rules.colorHeading'),
			'palette',
			t('settings.rules.colorDesc')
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
			(rule) => rule.enabled ? t('settings.rules.active') : t('settings.rules.inactive'),
			(setting, rule) => {
				const swatch = createSpan({ cls: 'sbm-rule-swatch' });
				swatch.style.background = rule.color;
				setting.nameEl.prepend(swatch);
			},
			t('settings.rules.colorEmpty')
		);
		group.addSetting((setting: Setting) => {
			setting.addButton((btn) => {
				btn.setButtonText(t('settings.rules.addColor')).onClick(() => {
					const draft: ColorRule = {
						id: newRuleId(),
						name: t('settings.rules.new'),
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
			t('settings.rules.priorityHeading'),
			'list-ordered',
			t('settings.rules.priorityDesc')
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
			(rule) => `${PRIORITY_LEVELS.find(l => l.value === rule.priority)?.label || rule.priority}${rule.enabled ? '' : t('settings.rules.disabledSuffix')}`,
			() => { /* pas de pastille */ },
			t('settings.rules.priorityEmpty')
		);
		group.addSetting((setting: Setting) => {
			setting.addButton((btn) => {
				btn.setButtonText(t('settings.rules.addPriority')).onClick(() => {
					const draft: PriorityRule = {
						id: newRuleId(),
						name: t('settings.rules.new'),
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
			t('settings.entries.heading'),
			'calendar-clock',
			t('settings.entries.desc')
		);
		const save = async () => {
			await this.plugin.saveSettings();
			this.refreshCalendarViews();
		};
		let updatePreview: () => void = () => {};

		group.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.entries.show'))
				.setDesc(t('settings.entries.showDesc'))
				.addToggle((toggle) => {
					toggle.setValue(s.dailyEntriesEnabled !== false).onChange(async (val) => {
						s.dailyEntriesEnabled = val;
						await save();
					});
				});
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.entries.sections'))
				.setDesc(t('settings.entries.sectionsDesc'))
				.addText((text) => {
					text
						.setPlaceholder(t('settings.entries.sectionsPlaceholder'))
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
				.setName(t('settings.entries.patterns'))
				.setDesc(t('settings.entries.patternsDesc'))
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
				.setName(t('settings.entries.timeFormat'))
				.setDesc(t('settings.entries.timeFormatDesc'))
				.addDropdown((dropdown) => {
					const presets = ['HH:mm', 'H:mm', 'HH[h]mm', 'H[h]mm', 'hh:mm A', 'h:mm a'];
					presets.forEach(p => { dropdown.addOption(p, p); });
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
						.setPlaceholder(t('common.custom'))
						.setValue(s.dailyEntriesTimeFormat || 'HH:mm')
						.onChange(async (val) => {
							if (!val.trim()) return;
							s.dailyEntriesTimeFormat = val.trim();
							updatePreview();
							await save();
						});
					text.inputEl.addClass('sbm-input-sm');
				});
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.entries.listOnly'))
				.setDesc(t('settings.entries.listOnlyDesc'))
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
				.setName(t('settings.entries.includeTasks'))
				.setDesc(t('settings.entries.includeTasksDesc'))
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
				.setName(t('settings.entries.try'))
				.setDesc(t('settings.entries.tryDesc'));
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
					row.setText(t('settings.entries.tryTask', { range, text: e.text, task: e.statusChar !== undefined ? t('settings.entries.tryTaskSuffix', { status: e.statusChar }) : '' }));
				});
			};
			updatePreview();
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.entries.newWithEnd'))
				.setDesc(t('settings.entries.newWithEndDesc'))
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
				.setName(t('settings.entries.newNoEnd'))
				.setDesc(t('settings.entries.newNoEndDesc'))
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
				.setName(t('settings.entries.placement'))
				.setDesc(t('settings.entries.placementDesc'))
				.addDropdown((dropdown) => {
					dropdown
						.addOption('sorted', t('settings.entries.sortedByTime'))
						.addOption('end', t('settings.entries.atEnd'))
						.addOption('start', t('settings.entries.atStart'))
						.setValue(s.dailyEntriesInsertPosition || 'sorted')
						.onChange(async (val) => {
							s.dailyEntriesInsertPosition = val as DailyEntryInsertPosition;
							await save();
						});
				});
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.entries.createdHeading'))
				.setDesc(t('settings.entries.createdHeadingDesc'))
				.addText((text) => {
					text
						.setPlaceholder(t('settings.entries.createdHeadingPlaceholder'))
						.setValue(s.dailyEntriesNewHeading || '')
						.onChange(async (val) => {
							s.dailyEntriesNewHeading = val;
							await save();
						});
				});
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.grid.defaultDuration'))
				.setDesc(t('settings.grid.defaultDurationDesc'))
				.addSlider((slider) => {
					slider
						.setLimits(5, 120, 5)
						.setValue(Number(s.dailyEntriesDefaultDuration) || 30)
						
						.onChange(async (val) => {
							s.dailyEntriesDefaultDuration = val;
							await save();
						});
				});
		});

		const hourOptions = (dropdown: { addOption: (v: string, l: string) => unknown }, from: number, to: number) => {
			for (let h = from; h <= to; h++) {
				dropdown.addOption(String(h), h > 24 ? t('settings.grid.nextDayHour', { hour: String(h - 24).padStart(2, '0') }) : `${String(h).padStart(2, '0')}:00`);
			}
		};

		group.addSetting((setting: Setting) => {
			let startSelect: DropdownComponent | undefined;
			let endSelect: DropdownComponent | undefined;
			setting
				.setName(t('settings.grid.hours'))
				.setDesc(t('settings.grid.hoursDesc'))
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
				startSelect.selectEl.title = t('settings.grid.start');
				endSelect.selectEl.title = t('settings.grid.end');
				const range = setting.controlEl.createDiv({ cls: 'sbm-grid-hours-range' });
				range.append(startSelect.selectEl);
				range.createSpan({ cls: 'sbm-grid-hours-sep', text: '→' });
				range.append(endSelect.selectEl);
			}
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.grid.snap'))
				.setDesc(t('settings.grid.snapDesc'))
				.addDropdown((dropdown) => {
					CALENDAR_SNAP_OPTIONS.forEach(m => { dropdown.addOption(String(m), m === 1 ? t('settings.grid.oneMinute') : t('settings.grid.minutes', { count: m })); });
					dropdown.setValue(String(calendarSnapMinutes(s.calendarSnapMinutes))).onChange(async (val) => {
						s.calendarSnapMinutes = Number(val);
						await save();
					});
				});
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.grid.sidebarMode'))
				.setDesc(t('settings.grid.sidebarModeDesc'))
				.addDropdown((dropdown) => {
					dropdown
						.addOption('last', t('settings.grid.lastMode'))
						.addOption('agenda', t('settings.grid.list'))
						.addOption('day', t('settings.grid.timeGrid'))
						.setValue(this.plugin.settings.calendarSidebarDefaultMode || 'last')
						.onChange(async (val) => {
							this.plugin.settings.calendarSidebarDefaultMode = val as 'last' | 'agenda' | 'day';
							await this.plugin.saveSettings();
						});
				});
		});

		group.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.grid.scrollHour'))
				.setDesc(t('settings.grid.scrollHourDesc'))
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
			name: t('settings.section.features'),
			icon: 'toggle-left',
			desc: t('settings.section.featuresDesc'),
			displayValue: () => {
				// Les options (désactivées par défaut) ne comptent pas comme « désactivées »
				const off = FEATURE_DEFINITIONS.filter(f => f.defaultEnabled !== false && !isFeatureEnabled(s, f.key)).length;
				const extra = FEATURE_DEFINITIONS.filter(f => f.defaultEnabled === false && isFeatureEnabled(s, f.key)).length;
				const base = off ? t('settings.section.featuresOff', { count: off }) : t('settings.section.featuresAllOn');
				return extra ? t('settings.section.featuresExtra', { base, count: extra }) : base;
			}
		}, () => this.renderFeatureSettings());

		this.section({
			id: 'general',
			name: t('settings.section.general'),
			icon: 'settings-2',
			desc: t('settings.section.generalDesc'),
			displayValue: () => ({ comfortable: t('settings.density.comfortable'), compact: t('settings.density.compact'), dense: t('settings.density.dense') } as Record<string, string>)[s.uiDensity || 'compact'] || ''
		}, () => {
			this.renderAppearanceSettings();
			this.renderStartupSettings();
			this.renderVaultSettings();
		});

		this.section({
			id: 'tasks',
			name: t('settings.section.tasks'),
			icon: 'list-checks',
			desc: t('settings.section.tasksDesc'),
			displayValue: () => s.matrixEnabled === false ? t('settings.section.noQuadrants') : t('settings.section.withQuadrants')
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
			name: t('settings.section.calendar'),
			icon: 'calendar-days',
			desc: t('settings.section.calendarDesc'),
			displayValue: () => s.googleRefreshToken ? t('settings.section.googleConnected') : ''
		}, () => {
			this.renderCalendarEntriesSettings();
			this.renderCalendarEnergySettings();
			this.renderCalendarColorSettings();
			this.renderCalendarFilterPresetSettings();
			this.renderColorRuleSettings();
			this.renderPriorityRuleSettings();
			this.section({
				id: 'google',
				name: t('settings.section.google'),
				icon: 'calendar',
				desc: t('settings.section.googleDesc'),
				displayValue: () => s.googleRefreshToken ? t('settings.section.connected') : t('settings.section.notConnected')
			}, () => this.renderGoogleSettings());
		});

		if (isFeatureEnabled(s, 'ai')) this.section({
			id: 'ai',
			name: t('settings.section.ai'),
			icon: 'bot',
			desc: t('settings.section.aiDesc'),
			displayValue: () => s.llmModel || ''
		}, () => {
			this.renderAiSettings();
			this.renderAiPrivacySettings();
		});

		if (isFeatureEnabled(s, 'briefings')) this.section({
			id: 'briefings',
			name: t('settings.section.briefings'),
			icon: 'sun',
			desc: t('settings.section.briefingsDesc'),
			displayValue: () => {
				const p = s.briefingPrefs;
				const goals = goalList(p).length;
				const parts = [
					p.profile.trim() || p.profileNotePath ? t('settings.section.profileSet') : '',
					goals ? t('settings.section.goals', { count: goals }) : ''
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

		if (isFeatureEnabled(s, 'dayPlanner')) this.section({
			id: 'day-planner',
			name: t('settings.section.dayPlanner'),
			icon: 'calendar-range',
			desc: t('settings.section.dayPlannerDesc'),
			displayValue: () => (s.dayPlanner.output === 'note' ? t('settings.planner.outputNote') : t('settings.planner.outputGhost'))
		}, () => this.renderDayPlannerSettings());

		// La dictée ne sert que dans l'assistant IA
		if (isFeatureEnabled(s, 'ai')) this.section({
			id: 'voice',
			name: t('settings.section.voice'),
			icon: 'mic',
			desc: t('settings.section.voiceDesc'),
			displayValue: () => s.sttEngine === 'web-speech' ? t('settings.section.browserEngine') : t('settings.section.whisperLocal')
		}, () => this.renderVoiceSettings());

		const gamificationOn = isFeatureEnabled(s, 'gamification');
		this.section({
			id: 'gamification',
			name: gamificationOn ? t('settings.section.gamification') : t('settings.section.energy'),
			icon: gamificationOn ? 'gift' : 'zap',
			desc: gamificationOn ? t('settings.section.gamificationDesc') : t('settings.section.energyDesc'),
			displayValue: () => {
				if (!gamificationOn) return `${s.energyLevel}/10`;
				const n = this.plugin.pluginData.rewards.filter(r => r.enabled).length;
				return n ? t('settings.section.rewards', { count: n }) : '';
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
			t('settings.ai.providerHeading'),
			'bot',
			t('settings.ai.providerHeadingDesc')
		);

		// 1.1 Gestionnaire centralisé de clés d'API et secrets (Popup multi-fournisseurs)
		aiGroup.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.ai.keys'))
				.setDesc(t('settings.ai.keysDesc'))
				.addButton((btn) => {
					btn
						.setButtonText(t('settings.ai.manageKeys'))
						.setCta()
						.onClick(() => {
							new SecretsManagementModal(this.plugin.app, this.plugin, () => this.rerender()).open();
						});
				});

			// Badges récapitulatifs des fournisseurs configurés
			const badgesEl = createDiv({ cls: 'sbm-configured-providers-badges' });

			secretProviders(this.plugin).forEach(p => {
				const isConfigured = !!p.getSecretId(this.plugin);
				const badge = badgesEl.createSpan({
					cls: `sbm-provider-status-pill ${isConfigured ? 'active' : 'inactive'}`,
					text: `${p.name}: ${isConfigured ? '✓' : '—'}`
				});
				badge.title = isConfigured ? t('settings.ai.linkedSecret', { id: p.getSecretId(this.plugin) ?? '' }) : t('settings.ai.notConfigured');
			});

			setting.descEl.appendChild(badgesEl);
		});

		// 1.2 Sélection du Fournisseur LLM actif
		aiGroup.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.ai.provider'))
				.setDesc(t('settings.ai.providerDesc'))
				.addDropdown((dropdown) => {
					dropdown
						.addOption('gemini', 'Google Gemini (Gemini 3.5 / 2.5 / 1.5)')
						.addOption('openai', 'OpenAI ChatGPT (GPT-4o, o3-mini, o1)')
						.addOption('openrouter', 'OpenRouter (Claude 3.5, Llama 3.3, DeepSeek R1)')
						.addOption('infomaniak', t('settings.ai.provider.infomaniak'))
						.addOption('ollama', t('settings.ai.provider.ollama'))
						.addOption('lmstudio', t('settings.ai.provider.lmstudio'))
						.addOption('unsloth', t('settings.ai.provider.unsloth'));
					const { localServers = [], serverNames = {} } = this.plugin.settings;
					// Serveurs nommés ou ajoutés : sous leur nom, avec leur adresse pour les distinguer
					for (const p of providersOf(this.plugin.settings)) {
						if (serverNames[p.id] || localServers.some(s => s.id === p.id)) dropdown.addOption(p.id, `${p.name} (${endpointFor(this.plugin.settings, p.id)})`);
					}
					dropdown
						.setValue(this.plugin.settings.llmProvider)
						.onChange(async (raw) => {
							switchProvider(this.plugin.settings, raw as LLMProvider);
							const value = providerKind(raw as LLMProvider);
							if (value === 'gemini') {
								this.plugin.settings.llmModel = 'gemini-2.5-flash';
							} else if (value === 'openai') {
								this.plugin.settings.llmModel = 'gpt-4o-mini';
							} else if (value === 'openrouter') {
								this.plugin.settings.llmModel = 'anthropic/claude-3.5-sonnet';
							} else if (value === 'infomaniak') {
								this.plugin.settings.llmModel = 'qwen3';
							} else if (value === 'ollama') {
								this.plugin.settings.llmModel = 'llama3.2';
							} else if (value === 'lmstudio') {
								this.plugin.settings.llmModel = 'local-model';
							} else if (value === 'unsloth') {
								this.plugin.settings.llmModel = UNSLOTH_LOADED_MODEL;
							}
							await this.plugin.saveSettings();
							this.rerender();
						});
				});
		});

		const currentProvider = this.plugin.settings.llmProvider;
		const knownModels = this.detectedModels?.provider === currentProvider
			? this.detectedModels.models
			: ModelDiscoveryService.getFallbackForProvider(currentProvider);

		// 1.3 Modèle par défaut avec détection live
		aiGroup.addSetting((setting: Setting) => {
			setting.settingEl.addClass('sbm-model-setting-item');
			setting
				.setName(t('settings.ai.model'))
				.setDesc(t('settings.ai.modelDesc'))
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

					dropdown.addOption('__custom__', t('settings.ai.customModelOption'));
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
						.setButtonText(t('settings.ai.detect'))
						.setTooltip(t('settings.ai.detectDesc'))
						.onClick(async () => {
							try {
								btn.setDisabled(true);
								btn.setButtonText(t('settings.ai.detecting'));
								const provider = this.plugin.settings.llmProvider;
								const apiKey = await this.plugin.getSecretApiKey(provider);
								const models = await ModelDiscoveryService.fetchLiveModels(
									provider,
									apiKey,
									this.plugin.settings.llmEndpoint,
									this.plugin.settings.infomaniakProductId
								);
								btn.setDisabled(false);
								btn.setButtonText(t('settings.ai.detect'));
								// Sans réponse du fournisseur, la liste rendue n'est que celle des préréglages
								const count = models.filter(m => m.isLive).length;
								if (count === 0) {
									new Notice(t('settings.ai.detectFailed'));
									return;
								}
								this.detectedModels = { provider, models };
								new Notice(t('settings.ai.detected', { count, provider: providerInfo(provider, this.plugin.settings).name }));
								this.rerender();
							} catch {
								btn.setDisabled(false);
								btn.setButtonText(t('settings.ai.detect'));
								new Notice(t('settings.ai.detectFailed'));
							}
						});
				});
		});

		const isPreset = knownModels.some(m => m.name === this.plugin.settings.llmModel);
		if (!isPreset) {
			aiGroup.addSetting((setting: Setting) => {
				setting
					.setName(t('settings.ai.customModel'))
					.setDesc(t('settings.ai.customModelDesc'))
					.addText((text) => {
						text
							.setPlaceholder(t('settings.ai.customModelPlaceholder'))
							.setValue(this.plugin.settings.llmModel)
							.onChange(async (val) => {
								this.plugin.settings.llmModel = val.trim() || 'gemini-2.5-flash';
								await this.plugin.saveSettings();
							});
					});
			});
		}

		const server = providerInfo(currentProvider, this.plugin.settings);
		if (server.local) {
			aiGroup.addSetting((setting: Setting) => {
				setting
					.setName(t('settings.ai.serverName'))
					.setDesc(t('settings.ai.serverNameDesc'))
					.addText((text) => {
						text
							.setPlaceholder(t('model.serverNamePh'))
							.setValue(this.plugin.settings.serverNames?.[server.id] ?? '')
							.onChange(async (value) => {
								renameServer(this.plugin.settings, server.id, value);
								await this.plugin.saveSettings();
							});
						text.inputEl.addEventListener('blur', () => this.rerender());
					})
					.addButton((btn) => {
						btn
							.setButtonText(t('model.addServer', { provider: providerInfo(providerKind(server.id)).name }))
							.onClick(async () => {
								switchProvider(this.plugin.settings, addServer(this.plugin.settings, server.id));
								await this.plugin.saveSettings();
								this.rerender();
							});
					});
				if (server.id !== providerKind(server.id)) {
					setting.addExtraButton((btn) => {
						btn
							.setIcon('trash-2')
							.setTooltip(t('model.removeServer'))
							.onClick(async () => {
								removeServer(this.plugin.settings, server.id);
								await this.plugin.saveSettings();
								this.rerender();
							});
					});
				}
			});
			aiGroup.addSetting((setting: Setting) => {
				setting
					.setName(t('settings.ai.localUrl'))
					.setDesc(t('settings.ai.localUrlDesc'))
					.addText((text) => {
						text
							.setValue(this.plugin.settings.llmEndpoint)
							.onChange(async (value) => {
								this.plugin.settings.llmEndpoint = value.trim();
								await this.plugin.saveSettings();
							});
						// « 192.168.1.20 » devient « http://192.168.1.20:8888 » une fois la saisie finie
						text.inputEl.addEventListener('blur', asyncHandler(async () => {
							setEndpoint(this.plugin.settings, this.plugin.settings.llmProvider, text.getValue());
							text.setValue(this.plugin.settings.llmEndpoint);
							await this.plugin.saveSettings();
						}));
					});
			});
		}

		this.renderLlmLimitSettings(aiGroup);

		aiGroup.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.ai.instructions'))
				.setDesc(t('settings.ai.instructionsDesc'))
				.addTextArea((textArea) => {
					textArea
						.setPlaceholder(t('settings.ai.instructionsPlaceholder'))
						.setValue(this.plugin.settings.customPromptInstructions || '')
						.onChange(async (val) => {
							this.plugin.settings.customPromptInstructions = val;
							await this.plugin.saveSettings();
						});
					textArea.inputEl.rows = 5;
					textArea.inputEl.addClass('sbm-settings-code-textarea');
				});
			// Champ long : libellé au-dessus, zone de saisie sur toute la largeur
			setting.settingEl.addClass('sbm-setting-stacked');
		});

		aiGroup.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.ai.conversationsFolder'))
				.setDesc(t('settings.ai.conversationsFolderDesc'))
				.addText((text) => {
					text
						.setPlaceholder(t('settings.ai.conversationsPlaceholder'))
						.setValue(this.plugin.settings.chatFolder ?? '')
						.onChange(async (value) => {
							this.plugin.settings.chatFolder = normalizePath(value.trim() || t('settings.ai.conversationsPlaceholder'));
							await this.plugin.saveSettings();
						});
					new FolderSuggest(this.plugin.app, text.inputEl);
				});
		});

		// 1.9 Configuration des Prompts & Actions IA (Sous-page)
		aiGroup.addPageLink({
			pageType: 'prompts-page',
			name: t('settings.ai.prompts'),
			desc: t('settings.ai.promptsDesc'),
			icon: 'sparkles',
			open: () => this.openPage('prompts-page')
		});
	}

	/** Fenêtre de contexte et longueur des réponses : champ vide = valeur adaptée au fournisseur. */
	private renderLlmLimitSettings(aiGroup: SettingGroup): void {
		const provider = providerKind(this.plugin.settings.llmProvider);
		const auto = autoLimits(provider);
		const fmt = (n: number) => n.toLocaleString(dateLocale());
		const isOllama = provider === 'ollama';
		const isLmStudio = provider === 'lm-studio' || provider === 'lmstudio';
		const providerHint = isOllama
			? t('settings.ai.ollamaHint')
			: isLmStudio
				? t('settings.ai.lmstudioHint')
				: provider === 'unsloth'
					? t('settings.ai.unslothHint')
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
						text.inputEl.addClass('sbm-token-input');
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
			t('settings.ai.contextWindow'),
			t('settings.ai.contextWindowDesc', { hint: providerHint }),
			'llmContextWindow',
			`Auto (${fmt(auto.contextWindow)})`,
			MIN_CONTEXT_WINDOW,
			MAX_CONTEXT_WINDOW
		);
		numberSetting(
			t('settings.ai.maxOutput'),
			t('settings.ai.maxOutputDesc'),
			'llmMaxOutputTokens',
			auto.maxOutputTokens ? `Auto (${fmt(auto.maxOutputTokens)})` : t('settings.ai.autoModel'),
			MIN_MAX_OUTPUT_TOKENS,
			MAX_MAX_OUTPUT_TOKENS
		);
	}

	private renderAppearanceSettings(): void {
		// =========================================================================
		// Apparence : densité de l'interface
		// =========================================================================
		const appearanceGroup = new SettingGroup(this.containerEl).setHeading(
			t('settings.appearance.heading'),
			'layout-template',
			t('settings.appearance.desc')
		);

		appearanceGroup.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.appearance.density'))
				.setDesc(t('settings.appearance.densityDesc'))
				.addDropdown((dropdown) => {
					dropdown
						.addOption('comfortable', t('settings.appearance.comfortableOriginal'))
						.addOption('compact', t('settings.density.compact'))
						.addOption('dense', t('settings.density.dense'))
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
			t('settings.startup.heading'),
			'panel-right',
			t('settings.startup.desc')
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
				const iconEl = createSpan({ cls: 'sbm-group-heading-icon' });
				setIcon(iconEl, view.icon);
				setting.nameEl.insertBefore(iconEl, setting.nameEl.firstChild);
			});
		});

		startupGroup.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.startup.openNow'))
				.setDesc(t('settings.startup.openNowDesc'))
				.addButton((btn) => {
					btn.setButtonText(t('settings.startup.openSelected')).onClick(async () => {
						await this.plugin.openStartupSidebarViews();
						new Notice(t('settings.startup.opened'));
					});
				});
		});
	}

	private renderVaultSettings(): void {
		// =========================================================================
		// 2. Structure du Coffre & Modèles de Notes (Templates)
		// =========================================================================
		const foldersGroup = new SettingGroup(this.containerEl).setHeading(
			t('settings.vault.heading'),
			'folder',
			t('settings.vault.desc')
		);

		foldersGroup.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.vault.inbox'))
				.setDesc(t('settings.vault.inboxDesc'))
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

		for (const [key, name, desc] of [
			['projectFolders', t('settings.vault.projects'), t('settings.vault.projectsDesc')],
			['peopleFolders', t('settings.vault.people'), t('settings.vault.peopleDesc')]
		] as const) {
			foldersGroup.addSetting((setting: Setting) => {
				setting
					.setName(name)
					.setDesc(desc)
					.addText((text) => {
						text
							.setPlaceholder(t('settings.vault.auto'))
							.setValue(this.plugin.settings[key] ?? '')
							.onChange(async (value) => {
								this.plugin.settings[key] = value.trim();
								await this.plugin.saveSettings();
							});
						new FolderSuggest(this.plugin.app, text.inputEl);
					});
			});
		}

		foldersGroup.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.vault.templates'))
				.setDesc(t('settings.vault.templatesDesc'))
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
				.setName(t('settings.vault.journal'))
				.setDesc(t('settings.vault.journalDesc'))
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
				.setName(t('settings.vault.dailyTemplate'))
				.setDesc(t('settings.vault.dailyTemplateDesc'))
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
				.setName(t('settings.vault.autoDaily'))
				.setDesc(t('settings.vault.autoDailyDesc'))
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
			t('settings.syntax.heading'),
			'check-square',
			t('settings.syntax.headingDesc')
		);

		syntaxGroup.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.syntax.format'))
				.setDesc(t('settings.syntax.formatDesc'))
				.addDropdown((dropdown) => {
					dropdown
						.addOption('emoji', 'Tasks emojis (📅, ⏳, 🛫, ✅, 🔺)')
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
				.setName(t('settings.syntax.priorityFormat'))
				.setDesc(t('settings.syntax.priorityFormatDesc'))
				.addDropdown((dropdown) => {
					dropdown
						.addOption('emoji', t('settings.syntax.priorityEmoji'))
						.addOption('tag', t('settings.syntax.priorityTags'))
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
					.setName(t('settings.syntax.priorityTag'))
					.setDesc(t('settings.syntax.priorityTagDesc'))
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
				.setName(t('settings.syntax.energyTag'))
				.setDesc(t('settings.syntax.energyTagDesc'))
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
				.setName(t('settings.syntax.coinsTag'))
				.setDesc(t('settings.syntax.coinsTagDesc'))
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
				.setName(t('settings.syntax.dateFormat'))
				.setDesc(t('settings.syntax.dateFormatDesc'))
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
				.setName(t('settings.syntax.wikilinks'))
				.setDesc(t('settings.syntax.wikilinksDesc'))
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
			t('settings.pause.heading'),
			'pause-circle',
			t('settings.pause.headingDesc')
		);

		pauseGroup.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.pause.mode'))
				.setDesc(t('settings.pause.modeDesc'))
				.addDropdown((dropdown) => {
					dropdown
						.addOption('tag', t('settings.pause.modeTag'))
						.addOption('status', t('settings.pause.modeStatus'))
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
					.setName(t('settings.pause.tag'))
					.setDesc(t('settings.pause.tagDesc'))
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
					.setName(t('settings.pause.symbol'))
					.setDesc(t('settings.pause.symbolDesc'))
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
			t('settings.delegation.heading'),
			'user-check',
			t('settings.delegation.headingDesc')
		);

		group.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.delegation.meaning'))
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
						? t('settings.delegation.myNamesSet', { names: names.map(n => `${DelegationFeature.getToken()}${n.split(' ')[0]}`).join(t('common.or')) })
						: t('settings.delegation.myNamesMissing');
				};
				setting
					.setName(t('settings.delegation.myNames'))
					.setDesc(desc())
					.addText((text) => {
						text
							.setPlaceholder(t('settings.delegation.myNamesPlaceholder'))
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
			const tok = DelegationFeature.normalizeToken(token);
			const sep = /[:：]$/.test(tok) ? ' ' : '';
			return t('settings.delegation.examples', { token: tok + sep });
		};

		group.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.delegation.token'))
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
					text.inputEl.addClass('sbm-input-xs');
				});
		});
	}

	private renderMatrixSettings(): void {
		// =========================================================================
		// 5. Matrice Eisenhower
		// =========================================================================
		const matrixGroup = new SettingGroup(this.containerEl).setHeading(
			t('settings.matrix.heading'),
			'layout-grid',
			t('settings.matrix.headingDesc')
		);

		matrixGroup.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.matrix.enable'))
				.setDesc(t('settings.matrix.enableDesc'))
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
				.setName(t('settings.matrix.provider'))
				.setDesc(t('settings.matrix.providerDesc'))
				.addDropdown((dropdown) => {
					dropdown
						.addOption('task-matrix', 'TaskMatrix (#tm/qN)')
						.addOption('focus-first', 'Focus First (#focus, #qN)')
						.addOption('custom', t('settings.matrix.custom'))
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
			t('settings.status.heading'),
			'list-checks',
			t('settings.status.headingDesc')
		);

		statusGroup.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.status.use'))
				.setDesc(t('settings.status.useDesc'))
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
					btn.setIcon('refresh-cw').setTooltip(t('settings.status.reload')).onClick(async () => {
						const n = await this.plugin.syncTasksPluginStatuses();
						this.plugin.refreshTaskViews();
						new Notice(n ? t('settings.status.reloaded', { count: n }) : t('settings.status.notFound'));
						this.rerender();
					});
				});
		});

		statusGroup.addSetting((setting: Setting) => {
			const fromTasks = TaskStatusRegistry.isFromTasksPlugin();
			setting
				.setName(fromTasks ? t('settings.status.recognized') : t('settings.status.recognizedDefault'))
				.setDesc(fromTasks
					? t('settings.status.fromTasks', { filter: TaskStatusRegistry.globalFilter ? t('settings.status.globalFilter', { filter: TaskStatusRegistry.globalFilter }) : '' })
					: t('settings.status.noTasks'));
			setting.settingEl.addClass('sbm-setting-stacked');
			const typeLabels: Record<TasksStatusType, string> = {
				TODO: t('status.todo'), DONE: t('status.done'), IN_PROGRESS: t('status.inProgress'), CANCELLED: t('status.cancelled'), ON_HOLD: t('status.onHold'), NON_TASK: t('status.nonTask')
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
			t('settings.exclusion.heading'),
			'filter-x',
			t('settings.exclusion.headingDesc')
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
			t('settings.exclusion.tags'),
			t('settings.exclusion.tagsDesc'),
			t('settings.exclusion.tagsPlaceholder')
		);
		exclusionField(
			'taskExcludeWords',
			t('settings.exclusion.words'),
			t('settings.exclusion.wordsDesc'),
			t('settings.exclusion.wordsPlaceholder')
		);
		exclusionField(
			'taskExcludePaths',
			t('settings.exclusion.paths'),
			t('settings.exclusion.pathsDesc'),
			t('settings.exclusion.pathsPlaceholder')
		);
		exclusionField(
			'taskExcludeStatuses',
			t('settings.exclusion.statuses'),
			t('settings.exclusion.statusesDesc'),
			t('settings.exclusion.statusesPlaceholder')
		);

		exclusionGroup.addSetting((setting: Setting) => {
			const resultEl = createDiv({ cls: 'sbm-exclusion-result' });
			setting
				.setName(t('settings.exclusion.test'))
				.setDesc(t('settings.exclusion.testDesc'))
				.addButton((btn) => {
					btn.setButtonText(t('settings.exclusion.testButton')).onClick(async () => {
						btn.setDisabled(true);
						btn.setButtonText(t('settings.exclusion.scanning'));
						const reasonLabels: Record<ExclusionReason, string> = {
							tag: t('settings.exclusion.reason.tag'), 'note-tag': t('settings.exclusion.reason.noteTag'), word: t('settings.exclusion.reason.word'), path: t('settings.exclusion.reason.path'), status: t('settings.exclusion.reason.status'), parent: t('settings.exclusion.reason.parent'), others: t('settings.exclusion.reason.others')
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
						resultEl.createDiv({ cls: 'sbm-exclusion-summary', text: t('settings.exclusion.result', { excluded, total }) });
						const ul = resultEl.createEl('ul');
						samples.forEach(sm => {
							const li = ul.createEl('li');
							li.createSpan({ text: sm.title || t('common.untitled') });
							li.createSpan({ cls: 'sbm-exclusion-meta', text: ` · ${sm.reason} · ${sm.path}` });
						});
						btn.setDisabled(false);
						btn.setButtonText(t('settings.exclusion.testButton'));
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
			t('settings.privacy.heading'),
			'shield',
			t('settings.privacy.headingDesc')
		);

		filtersGroup.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.privacy.folders'))
				.setDesc(t('settings.privacy.foldersDesc'))
				.addTextArea((textarea) => {
					textarea
						.setPlaceholder(t('settings.privacy.foldersPlaceholder'))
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
				.setName(t('settings.privacy.files'))
				.setDesc(t('settings.privacy.filesDesc'))
				.addTextArea((textarea) => {
					textarea
						.setPlaceholder(t('settings.privacy.filesPlaceholder'))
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
				.setName(t('settings.privacy.tags'))
				.setDesc(t('settings.privacy.tagsDesc'))
				.addTextArea((textarea) => {
					textarea
						.setPlaceholder(t('settings.privacy.tagsPlaceholder'))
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
				.setName(t('settings.privacy.props'))
				.setDesc(t('settings.privacy.propsDesc'))
				.addTextArea((textarea) => {
					textarea
						.setPlaceholder(t('settings.privacy.propsPlaceholder'))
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
			t('settings.profile.heading'),
			'user',
			t('settings.profile.headingDesc')
		);
		this.stackedTextArea(group, {
			name: t('settings.profile.who'),
			desc: t('settings.profile.whoDesc'),
			placeholder: t('settings.profile.whoPlaceholder'),
			rows: 4,
			get: () => prefs().profile,
			set: (v) => { prefs().profile = v; }
		});
		group.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.profile.note'))
				.setDesc(t('settings.profile.noteDesc'))
				.addText((text) => {
					text
						.setPlaceholder(t('settings.profile.notePlaceholder'))
						.setValue(prefs().profileNotePath)
						.onChange(async (value) => {
							prefs().profileNotePath = value.trim() ? normalizePath(value.trim()) : '';
							await this.plugin.saveSettings();
						});
					new FileSuggest(this.plugin.app, text.inputEl);
				});
		});
		this.stackedTextArea(group, {
			name: t('settings.profile.goals'),
			desc: t('settings.profile.goalsDesc'),
			placeholder: t('settings.profile.goalsPlaceholder'),
			rows: 3,
			get: () => prefs().goals,
			set: (v) => { prefs().goals = v; }
		});
	}

	private renderBriefingRhythmSettings(): void {
		const prefs = () => this.plugin.settings.briefingPrefs;
		const group = new SettingGroup(this.containerEl).setHeading(
			t('settings.week.heading'),
			'calendar-clock',
			t('settings.week.headingDesc')
		);
		group.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.week.days'))
				.setDesc(t('settings.week.daysDesc'));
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
				.setName(t('settings.week.hours'))
				.setDesc(t('settings.week.hoursDesc'));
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
				text.inputEl.setAttr('aria-label', key === 'workStart' ? t('settings.week.start') : t('settings.week.end'));
			};
			field('workStart', '09:00');
			range.createSpan({ cls: 'sbm-time-sep', text: '–' });
			field('workEnd', '17:30');
		});
	}

	private renderBriefingStyleSettings(): void {
		const prefs = () => this.plugin.settings.briefingPrefs;
		const group = new SettingGroup(this.containerEl).setHeading(
			t('settings.style.heading'),
			'message-square',
			t('settings.style.headingDesc')
		);
		group.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.style.tone'))
				.setDesc(t('settings.style.toneDesc'))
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
				.setName(t('settings.style.length'))
				.setDesc(t('settings.style.lengthDesc'))
				.addDropdown((dropdown) => {
					for (const [id, length] of Object.entries(BRIEFING_LENGTHS)) dropdown.addOption(id, length.name);
					dropdown.setValue(prefs().length).onChange(async (val) => {
						prefs().length = val as BriefingLength;
						await this.plugin.saveSettings();
					});
				});
		});
	}

	private renderDayPlannerSettings(): void {
		const planner = () => this.plugin.settings.dayPlanner;
		const group = new SettingGroup(this.containerEl).setHeading(t('settings.section.dayPlanner'), 'calendar-range', t('settings.planner.headingDesc'));
		group.addSetting((setting: Setting) => {
			let path: TextComponent | undefined;
			setting
				.setName(t('settings.planner.weekNote'))
				.setDesc(t('settings.planner.weekNoteDesc'))
				.addText((text) => {
					path = text;
					text
						.setPlaceholder(`${t('planner.weekNoteName')}.md`)
						.setValue(planner().weekNotePath)
						.onChange(async (value) => {
							planner().weekNotePath = value.trim() ? normalizePath(value.trim()) : '';
							await this.plugin.saveSettings();
						});
					new FileSuggest(this.plugin.app, text.inputEl);
				})
				.addButton((button) => button.setButtonText(t('settings.planner.weekNoteOpen')).onClick(async () => {
					try {
						const file = await DayPlannerService.createWeekNote(this.plugin);
						path?.setValue(file.path);
						await this.plugin.app.workspace.getLeaf('tab').openFile(file);
					} catch (err) {
						new Notice(err instanceof Error ? err.message : String(err));
					}
				}));
		});
		group.addSetting((setting: Setting) => {
			setting
				.setName(t('durations.title'))
				.setDesc(t('durations.settingDesc'))
				.addButton((button) => button.setButtonText(t('durations.see')).onClick(() => new DurationsModal(this.plugin.app, this.plugin).open()));
		});
		group.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.planner.output'))
				.setDesc(t('settings.planner.outputDesc'))
				.addDropdown((dropdown) => {
					dropdown
						.addOption('ghost', t('settings.planner.outputGhost'))
						.addOption('note', t('settings.planner.outputNote'))
						.setValue(planner().output)
						.onChange(async (value) => {
							planner().output = value as DayPlanOutput;
							await this.plugin.saveSettings();
						});
				});
		});
		group.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.planner.instructions'))
				.setDesc(t('settings.planner.instructionsDesc'))
				.addTextArea((area) => {
					area.inputEl.rows = 4;
					area
						.setPlaceholder(t('settings.planner.instructionsPlaceholder'))
						.setValue(planner().instructions)
						.onChange(async (value) => {
							planner().instructions = value;
							await this.plugin.saveSettings();
						});
				});
		});
	}

	private renderBriefingInboxSettings(): void {
		const prefs = () => this.plugin.settings.briefingPrefs;
		const group = new SettingGroup(this.containerEl).setHeading(
			t('settings.inbox.heading'),
			'inbox',
			t('settings.inbox.headingDesc')
		);
		group.addSetting((setting: Setting) => {
			const desc = () => INBOX_MODES[prefs().inboxMode].desc;
			setting
				.setName(t('settings.inbox.notes'))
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
			morning ? t('view.morningBriefing') : t('view.eveningReview'),
			morning ? 'sun' : 'moon',
			morning
				? t('settings.briefing.morningDesc')
				: t('settings.briefing.eveningDesc')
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
			name: morning ? t('settings.briefing.morningInstructions') : t('settings.briefing.eveningInstructions'),
			desc: t('settings.briefing.instructionsDesc'),
			placeholder: morning
				? t('settings.briefing.morningPlaceholder')
				: t('settings.briefing.eveningPlaceholder'),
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
			t('settings.aiPriority.heading'),
			'sparkles',
			t('settings.aiPriority.headingDesc')
		);

		priorityGroup.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.aiPriority.tags'))
				.setDesc(t('settings.aiPriority.tagsDesc'))
				.addTextArea((textarea) => {
					textarea
						.setPlaceholder(t('settings.aiPriority.tagsPlaceholder'))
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
				.setName(t('settings.aiPriority.props'))
				.setDesc(t('settings.aiPriority.propsDesc'))
				.addTextArea((textarea) => {
					textarea
						.setPlaceholder(t('settings.aiPriority.propsPlaceholder'))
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
			t('settings.voice.heading'),
			'mic',
			t('settings.voice.headingDesc')
		);

		sttGroup.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.voice.engine'))
				.setDesc(t('settings.voice.engineDesc'))
				.addDropdown((dropdown) => {
					dropdown
						.addOption('whisper-local', t('settings.voice.engineWhisper'))
						.addOption('web-speech', t('settings.voice.engineWeb'))
						.setValue(this.plugin.settings.sttEngine || 'whisper-local')
						.onChange(async (val) => {
							this.plugin.settings.sttEngine = val as SecondBrainSettings['sttEngine'];
							await this.plugin.saveSettings();
							this.rerender();
						});
				});
		});

		if ((this.plugin.settings.sttEngine || 'whisper-local') === 'whisper-local') {
			sttGroup.addSetting((setting: Setting) => {
				setting
					.setName(t('settings.voice.model'))
					.setDesc(t('settings.voice.modelDesc'))
					.addDropdown((dropdown) => {
						dropdown
							.addOption('whisper-base', t('settings.voice.base'))
							.addOption('whisper-tiny', t('settings.voice.tiny'))
							.addOption('whisper-small', t('settings.voice.small'))
							.setValue(this.plugin.settings.sttModel || 'whisper-base')
							.onChange(async (val) => {
								this.plugin.settings.sttModel = val as SecondBrainSettings['sttModel'];
								await this.plugin.saveSettings();
							});
					});
			});
		}

		sttGroup.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.voice.language'))
				.setDesc(t('settings.voice.languageDesc'))
				.addDropdown((dropdown) => {
					dropdown
						.addOption('fr', t('settings.voice.french'))
						.addOption('en', t('settings.voice.english'))
						.addOption('auto', t('settings.voice.auto'))
						.setValue(this.plugin.settings.sttLanguage || 'fr')
						.onChange(async (val) => {
							this.plugin.settings.sttLanguage = val as SecondBrainSettings['sttLanguage'];
							await this.plugin.saveSettings();
						});
				});
		});

		sttGroup.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.voice.autoSend'))
				.setDesc(t('settings.voice.autoSendDesc'))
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
			t('settings.google.heading'),
			'calendar',
			t('settings.google.headingDesc')
		);

		calGroup.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.google.clientId'))
				.setDesc(t('settings.google.clientIdDesc'))
				.addText((text) => {
					text
						.setPlaceholder(t('settings.google.clientIdPlaceholder'))
						.setValue(this.plugin.settings.googleClientId || '')
						.onChange(async (val) => {
							this.plugin.settings.googleClientId = val.trim();
							await this.plugin.saveSettings();
						});
				});
		});

		calGroup.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.google.clientSecret'))
				.setDesc(t('settings.google.clientSecretDesc'))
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
					.setName(t('settings.google.status'))
					.setDesc(t('settings.google.statusDesc'))
					.addButton((btn) => {
						btn
							.setButtonText(t('settings.google.refresh'))
							.setTooltip(t('settings.google.refreshDesc'))
							.onClick(async () => {
								btn.setDisabled(true);
								btn.setButtonText(t('common.loading'));
								try {
									this.discoveredCalendars = await GoogleCalendarService.listCalendars(this.plugin.settings);
									btn.setDisabled(false);
									btn.setButtonText(t('settings.google.refresh'));
									new Notice(t('settings.google.synced', { count: this.discoveredCalendars.length }));
									this.rerender();
								} catch (err: unknown) {
									btn.setDisabled(false);
									btn.setButtonText(t('settings.google.refresh'));
									const msg = err instanceof Error ? err.message : String(err);
									new Notice(t('settings.google.listError', { message: msg }));
								}
							});
					})
					.addButton((btn) => {
						btn
							.setButtonText(t('settings.google.test'))
							.onClick(async () => {
								btn.setDisabled(true);
								btn.setButtonText(t('settings.google.testing'));
								try {
									const events = await GoogleCalendarService.getEvents(this.plugin.settings);
									btn.setDisabled(false);
									btn.setButtonText(t('settings.google.test'));
									new Notice(t('settings.google.testOk', { count: events.length }));
								} catch (err: unknown) {
									btn.setDisabled(false);
									btn.setButtonText(t('settings.google.test'));
									const msg = err instanceof Error ? err.message : String(err);
									new Notice(t('settings.google.testError', { message: msg }));
								}
							});
					})
					.addButton((btn) => {
						btn
							.setButtonText(t('settings.google.disconnect'))
							.setClass('mod-warning')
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
					t('settings.google.roles'),
					'calendar-check',
					t('settings.google.rolesDesc')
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
						const primaryBadge = c.primary ? t('settings.google.primaryAccount') : '';
						setting
							.setName(`📅 ${c.summary}${primaryBadge}`)
							.setDesc(`ID : ${c.id}${c.description ? ` — ${c.description.slice(0, 50)}` : ''}`)
							.addDropdown((dropdown) => {
								dropdown.addOption('primary', t('settings.google.rolePrimary'));
								dropdown.addOption('secondary', t('settings.google.roleSecondary'));
								dropdown.addOption('other_person', t('settings.google.roleOther'));
								dropdown.addOption('ignore', t('settings.google.roleIgnored'));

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
									.setPlaceholder(t('settings.google.ownerPlaceholder'))
									.setValue(conf.ownerName || '')
									.onChange(async (name) => {
										conf.ownerName = name.trim();
										await this.plugin.saveSettings();
									});
								text.inputEl.addClass('sbm-input-lg');
							});
						}
					});
				});
			}
		} else {
			calGroup.addSetting((setting: Setting) => {
				setting
					.setName(t('settings.google.connect'))
					.setDesc(t('settings.google.connectDesc'))
					.addButton((btn) => {
						btn
							.setButtonText(t('settings.google.connectButton'))
							.setCta()
							.onClick(async () => {
								btn.setDisabled(true);
								btn.setButtonText(t('settings.google.waiting'));
								await GoogleCalendarService.startGoogleLogin(this.plugin, (success) => {
									btn.setDisabled(false);
									btn.setButtonText(t('settings.google.connectButton'));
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
			t('settings.features.heading'),
			'toggle-left',
			t('settings.features.headingDesc')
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
			t('settings.section.energy'),
			'zap'
		);

		gamificationGroup.addSetting((setting: Setting) => {
			setting
				.setName(t('settings.energy.base'))
				.setDesc(t('settings.energy.baseDesc'))
				.addSlider((slider) => {
					slider
						.setLimits(1, 10, 1)
						.setValue(this.plugin.settings.energyLevel)
						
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
