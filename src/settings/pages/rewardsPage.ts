import { t } from '../../i18n';
import { Setting, Notice } from 'obsidian';
import type SecondBrainPlugin from '../../main';
import { BaseSettingsPage } from '../baseSettingsPage';
import { SettingGroup } from '../settingGroup';

/** Catalogue et formulaire d'ajout des récompenses (page dédiée ou section Gamification). */
export function renderRewardsGroups(containerEl: HTMLElement, plugin: SecondBrainPlugin, rerender: () => void): void {
	const catalogGroup = new SettingGroup(containerEl).setHeading(t('rewards.heading'), 'gift', t('rewards.headingDesc'));

	if (plugin.pluginData.rewards.length === 0) {
		catalogGroup.addSetting((setting: Setting) => {
			setting.setName(t('rewards.none'))
				.setDesc(t('rewards.noneDesc'));
		});
	} else {
		plugin.pluginData.rewards.forEach((reward, index) => {
			catalogGroup.addSetting((setting: Setting) => {
				setting
					.setName(reward.name)
					.setDesc(reward.description)
					.addText((costText) => {
						costText.inputEl.type = 'number';
						costText.inputEl.min = '1';
						costText.setValue(reward.cost.toString());
						costText.onChange(async (val) => {
							const num = parseInt(val, 10);
							if (!isNaN(num)) {
								reward.cost = num;
								await plugin.savePluginData();
							}
						});
					})
					.addToggle((toggle) => {
						toggle
							.setValue(reward.enabled)
							.onChange(async (val) => {
								reward.enabled = val;
								await plugin.savePluginData();
							});
					})
					.addButton((deleteBtn) => {
						deleteBtn
							.setIcon('trash')
							.setClass('mod-warning')
							.setTooltip(t('rewards.delete'))
							.onClick(async () => {
								plugin.pluginData.rewards.splice(index, 1);
								await plugin.savePluginData();
								rerender();
							});
					});
			});
		});
	}

	// Formulaire d'ajout
	const addGroup = new SettingGroup(containerEl).setHeading(t('rewards.add'), 'plus-circle');

	let newName = '';
	let newDesc = '';
	let newCost = 10;

	addGroup.addSetting((setting: Setting) => {
		setting
			.setName(t('rewards.name'))
			.setDesc(t('rewards.nameDesc'))
			.addText((text) => {
				text.setPlaceholder(t('rewards.namePlaceholder')).onChange((val) => {
					newName = val.trim();
				});
			});
	});

	addGroup.addSetting((setting: Setting) => {
		setting
			.setName(t('common.description'))
			.setDesc(t('rewards.descDesc'))
			.addText((text) => {
				text.setPlaceholder(t('rewards.descPlaceholder')).onChange((val) => {
					newDesc = val.trim();
				});
			});
	});

	addGroup.addSetting((setting: Setting) => {
		setting
			.setName(t('rewards.cost'))
			.setDesc(t('rewards.costDesc'))
			.addText((text) => {
				text.inputEl.type = 'number';
				text.setValue('10');
				text.onChange((val) => {
					const parsed = parseInt(val, 10);
					if (!isNaN(parsed)) newCost = parsed;
				});
			})
			.addButton((btn) => {
				btn
					.setButtonText(t('rewards.create'))
					.setCta()
					.onClick(async () => {
						if (!newName) {
							new Notice(t('rewards.nameRequired'));
							return;
						}

						const id = `reward-${Date.now()}`;
						plugin.pluginData.rewards.push({
							id,
							name: newName,
							description: newDesc,
							cost: newCost,
							enabled: true
						});

						await plugin.savePluginData();
						new Notice(t('rewards.added', { name: newName }));
						rerender();
					});
			});
	});
}

export class RewardsPage extends BaseSettingsPage {
	render(): void {
		this.containerEl.empty();
		this.renderHeader();
		renderRewardsGroups(this.containerEl, this.plugin, () => this.rerender());
	}
}
