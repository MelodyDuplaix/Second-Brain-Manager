import { t } from '../i18n';
import { App, Modal, Notice, setIcon } from 'obsidian';
import SecondBrainPlugin from '../main';
import { VIEW_TYPE_BRIEFING, BriefingView } from '../views/briefingView';
import { VIEW_TYPE_DASHBOARD, DashboardView } from '../views/dashboardView';

import { asyncHandler } from '../utils/asyncHandler';
export class EnergyLevelModal extends Modal {
	private plugin: SecondBrainPlugin;
	private onSelected?: (energy: number) => void;

	constructor(app: App, plugin: SecondBrainPlugin, onSelected?: (energy: number) => void) {
		super(app);
		this.modalEl.addClass('sbm-modal');
		this.plugin = plugin;
		this.onSelected = onSelected;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('sbm-energy-modal');

		const titleRow = contentEl.createDiv({ cls: 'sbm-modal-title-row' });
		const iconSpan = titleRow.createSpan({ cls: 'sbm-modal-title-icon' });
		setIcon(iconSpan, 'zap');
		titleRow.createEl('h2', { text: t('energy.title'), cls: 'sbm-modal-title' });

		const current = this.plugin.settings.energyLevel;

		contentEl.createEl('p', {
			cls: 'sbm-modal-description',
			text: t('energy.desc')
		});

		const grid = contentEl.createDiv({ cls: 'sbm-energy-modal-grid' });

		for (let i = 1; i <= 10; i++) {
			const btn = grid.createEl('button', {
				cls: `sbm-energy-num-btn ${i <= 3 ? 'low' : i <= 7 ? 'med' : 'high'} ${i === current ? 'is-active' : ''}`
			});

			btn.createSpan({ text: i.toString(), cls: 'sbm-energy-num-val' });
			const modeLabel = i <= 3 ? t('energy.eco') : i <= 7 ? t('energy.balanced') : t('energy.full');
			btn.createSpan({ text: modeLabel, cls: 'sbm-energy-num-sub' });

			btn.addEventListener('click', asyncHandler(async () => {
				await this.applyEnergy(i);
			}));
		}

		// Raccourcis clavier : 1 à 9 et 0 pour 10
		this.scope.register([], '1', () => { void this.applyEnergy(1); return false; });
		this.scope.register([], '2', () => { void this.applyEnergy(2); return false; });
		this.scope.register([], '3', () => { void this.applyEnergy(3); return false; });
		this.scope.register([], '4', () => { void this.applyEnergy(4); return false; });
		this.scope.register([], '5', () => { void this.applyEnergy(5); return false; });
		this.scope.register([], '6', () => { void this.applyEnergy(6); return false; });
		this.scope.register([], '7', () => { void this.applyEnergy(7); return false; });
		this.scope.register([], '8', () => { void this.applyEnergy(8); return false; });
		this.scope.register([], '9', () => { void this.applyEnergy(9); return false; });
		this.scope.register([], '0', () => { void this.applyEnergy(10); return false; });
	}

	private async applyEnergy(val: number): Promise<void> {
		this.plugin.settings.energyLevel = val;
		await this.plugin.saveSettings();

		const modeText = val <= 3 ? t('energy.modeEco') : val <= 7 ? t('energy.modeBalanced') : t('energy.modeFull');
		new Notice(t('energy.updated', { level: val, mode: modeText }));

		// Rafraîchir la vue Briefing si ouverte
		const briefingLeaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_BRIEFING);
		for (const leaf of briefingLeaves) {
			if (leaf.view instanceof BriefingView) {
				await leaf.view.render();
			}
		}

		// Rafraîchir la vue Dashboard si ouverte
		const dashboardLeaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_DASHBOARD);
		for (const leaf of dashboardLeaves) {
			if (leaf.view instanceof DashboardView) {
				await leaf.view.render();
			}
		}

		if (this.onSelected) {
			this.onSelected(val);
		}

		this.close();
	}

	onClose(): void {
		const { contentEl } = this;
		contentEl.empty();
	}
}
