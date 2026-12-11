import { App, FuzzySuggestModal, TFolder } from 'obsidian';
import { VaultFilterService } from '../services/vaultFilterService';
import SecondBrainPlugin from '../main';

/** Choix d'un dossier du coffre (hors dossiers exclus et dossier à quitter), pour y ranger une note. */
export class FolderPickerModal extends FuzzySuggestModal<TFolder> {
	private chosen = false;

	constructor(
		app: App,
		private readonly plugin: SecondBrainPlugin,
		placeholder: string,
		private readonly skipFolder: string,
		private readonly onChoose: (folder: TFolder) => void,
		private readonly onCancel?: () => void
	) {
		super(app);
		this.modalEl.addClass('sbm-modal');
		this.setPlaceholder(placeholder);
	}

	getItems(): TFolder[] {
		const filter = new VaultFilterService(this.app, this.plugin.settings);
		return this.app.vault.getAllLoadedFiles()
			.filter((f): f is TFolder => f instanceof TFolder)
			.filter(f => f.path !== this.skipFolder && !filter.isFolderExcluded(f.path))
			.sort((a, b) => a.path.localeCompare(b.path));
	}

	getItemText(folder: TFolder): string {
		return folder.isRoot() ? '/' : folder.path;
	}

	onChooseItem(folder: TFolder): void {
		if (this.chosen) return;
		this.chosen = true;
		this.onChoose(folder);
	}

	onClose(): void {
		super.onClose();
		// Le choix arrive après la fermeture : on attend un instant avant de conclure à l'abandon
		window.setTimeout(() => {
			if (!this.chosen) this.onCancel?.();
		}, 0);
	}

	/** Demande un dossier ; `null` si la fenêtre est fermée sans choix. */
	static ask(app: App, plugin: SecondBrainPlugin, placeholder: string, skipFolder = ''): Promise<TFolder | null> {
		return new Promise(resolve => new FolderPickerModal(app, plugin, placeholder, skipFolder, resolve, () => resolve(null)).open());
	}
}
