import { App, FuzzySuggestModal } from 'obsidian';
import { commandRegistry } from '../services/prompts/chainRunner';

/** Choix d'une commande de la palette (pour une étape d'enchaînement). */
export class CommandPickerModal extends FuzzySuggestModal<{ id: string; name: string }> {
	constructor(app: App, placeholder: string, private readonly onPick: (command: { id: string; name: string }) => void) {
		super(app);
		this.modalEl.addClass('sbm-modal');
		this.setPlaceholder(placeholder);
	}

	getItems(): Array<{ id: string; name: string }> {
		// Les enchaînements ne s'appellent pas entre eux
		return commandRegistry(this.app).listCommands()
			.filter(c => !c.id.startsWith('second-brain-manager:chain-'))
			.sort((a, b) => a.name.localeCompare(b.name));
	}

	getItemText(command: { id: string; name: string }): string {
		return command.name;
	}

	onChooseItem(command: { id: string; name: string }): void {
		this.onPick(command);
	}
}
