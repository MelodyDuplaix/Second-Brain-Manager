import { t } from '../../i18n';
import { App, MarkdownView, Notice, TFile, normalizePath } from 'obsidian';
import type SecondBrainPlugin from '../../main';
import { ActionChain, ChainStep } from '../../models/actionChain';
import { NoteActionModal } from '../../modals/noteActionModal';
import { FolderPickerModal } from '../../modals/folderPickerModal';
import { PromptSession } from './promptRunner';

/* ==========================================================================
   Exécution d'un enchaînement sur une note : chaque étape attend la fin de la
   précédente. Une étape annulée (aperçu fermé sans appliquer, dossier non choisi)
   ou impossible arrête l'enchaînement ; les étapes déjà faites restent.
   ========================================================================== */

interface CommandRegistry {
	commands: Record<string, { name: string } | undefined>;
	executeCommandById(id: string): boolean;
	listCommands(): Array<{ id: string; name: string }>;
}

export const commandRegistry = (app: App): CommandRegistry => (app as unknown as { commands: CommandRegistry }).commands;

/** Nom lisible d'une étape (réglages, progression). */
export function stepLabel(plugin: SecondBrainPlugin, step: ChainStep): string {
	switch (step.kind) {
		case 'action':
			return plugin.getPrompt(step.promptId)?.name ?? t('chain.missingAction');
		case 'command':
			return commandRegistry(plugin.app).commands[step.commandId]?.name ?? step.name ?? step.commandId;
		case 'move':
			return step.folder ? t('chain.moveTo', { folder: step.folder }) : t('chain.moveAsk');
	}
}

let running = false;

/** Vue Markdown de la note, ouverte et active (l'ouvre si besoin). */
async function viewOf(app: App, file: TFile): Promise<MarkdownView | null> {
	const existing = app.workspace.getLeavesOfType('markdown').find(leaf => (leaf.view as MarkdownView).file?.path === file.path);
	const leaf = existing ?? app.workspace.getLeaf(false);
	if (!existing) await leaf.openFile(file);
	app.workspace.setActiveLeaf(leaf, { focus: true });
	return leaf.view instanceof MarkdownView ? leaf.view : null;
}

const pause = (ms: number) => new Promise<void>(resolve => window.setTimeout(resolve, ms));

/**
 * Attend la fin d'une commande d'un autre plugin, qui ne dit pas quand elle a fini :
 * tant qu'une fenêtre (choix, saisie) est ouverte, puis jusqu'à un moment de calme dans le coffre.
 */
async function settle(app: App, maxMs = 60000): Promise<void> {
	let lastChange = Date.now();
	const touch = () => { lastChange = Date.now(); };
	const refs = [app.vault.on('modify', touch), app.vault.on('rename', touch), app.vault.on('create', touch)];
	const started = Date.now();
	try {
		await pause(150);
		while (Date.now() - started < maxMs) {
			const modalOpen = Boolean(activeDocument.querySelector('.modal-container'));
			if (!modalOpen && Date.now() - lastChange >= 600) return;
			await pause(150);
		}
	} finally {
		refs.forEach(ref => app.vault.offref(ref));
	}
}

async function runAction(plugin: SecondBrainPlugin, promptId: string, file: TFile): Promise<boolean> {
	const prompt = plugin.getPrompt(promptId);
	if (!prompt) {
		new Notice(t('chain.missingAction'));
		return false;
	}
	const view = await viewOf(plugin.app, file);
	if (!view) return false;
	const session = await PromptSession.create(plugin, prompt, view.editor, view);
	if (!session) return false;
	if (session.applyMode === 'direct') {
		const pending = new Notice(`⏳ ${session.title}…`, 0);
		try {
			const result = await session.generate();
			return await session.apply(session.primary().spec, result);
		} catch (err) {
			new Notice(`⚠️ ${session.title} : ${err instanceof Error ? err.message : String(err)}`, 7000);
			return false;
		} finally {
			pending.hide();
		}
	}
	const modal = new NoteActionModal(plugin.app, plugin, session);
	const closed = modal.whenClosed();
	modal.open();
	return closed;
}

async function runCommand(plugin: SecondBrainPlugin, commandId: string, file: TFile): Promise<boolean> {
	const registry = commandRegistry(plugin.app);
	if (!registry.commands[commandId]) {
		new Notice(t('chain.missingCommand', { id: commandId }));
		return false;
	}
	await viewOf(plugin.app, file);
	if (!registry.executeCommandById(commandId)) {
		new Notice(t('chain.commandUnavailable', { name: registry.commands[commandId]?.name ?? commandId }));
		return false;
	}
	await settle(plugin.app);
	return true;
}

async function runMove(plugin: SecondBrainPlugin, folder: string, file: TFile): Promise<boolean> {
	const app = plugin.app;
	let target = normalizePath(folder || '');
	if (!folder) {
		const picked = await FolderPickerModal.ask(app, plugin, t('plan.inboxWhere', { name: file.basename }), file.parent?.path ?? '');
		if (!picked) return false;
		target = picked.isRoot() ? '' : picked.path;
	}
	if ((file.parent?.path ?? '') === target || (target === '/' && file.parent?.isRoot())) return true;
	if (target && !app.vault.getAbstractFileByPath(target)) await app.vault.createFolder(target);
	const dest = normalizePath(target ? `${target}/${file.name}` : file.name);
	if (app.vault.getAbstractFileByPath(dest)) {
		new Notice(t('plan.inboxExists', { folder: target || '/' }));
		return false;
	}
	await app.fileManager.renameFile(file, dest);
	return true;
}

/**
 * Lance l'enchaînement sur la note (la note active par défaut). Renvoie vrai si toutes les étapes
 * ont été faites. La note suivie est le même fichier, même renommé ou déplacé en chemin.
 */
export async function runChain(plugin: SecondBrainPlugin, chain: ActionChain, target?: TFile | null): Promise<boolean> {
	const file = target ?? plugin.app.workspace.getActiveFile();
	if (!file || file.extension !== 'md') {
		new Notice(t('pr.openNote'));
		return false;
	}
	if (!chain.steps.length) {
		new Notice(t('chain.empty', { name: chain.name }));
		return false;
	}
	if (running) {
		new Notice(t('chain.busy'));
		return false;
	}
	running = true;
	try {
		for (const [i, step] of chain.steps.entries()) {
			const label = stepLabel(plugin, step);
			const progress = new Notice(t('chain.progress', { name: chain.name, step: i + 1, total: chain.steps.length, label }), 0);
			let ok = false;
			try {
				if (step.kind === 'action') ok = await runAction(plugin, step.promptId, file);
				else if (step.kind === 'command') ok = await runCommand(plugin, step.commandId, file);
				else ok = await runMove(plugin, step.folder, file);
			} catch (err) {
				console.error('[Second Brain Manager] Étape d’enchaînement en échec :', err);
				new Notice(`⚠️ ${label} : ${err instanceof Error ? err.message : String(err)}`, 7000);
				ok = false;
			} finally {
				progress.hide();
			}
			if (!ok) {
				new Notice(t('chain.stopped', { name: chain.name, step: i + 1, label }), 6000);
				return false;
			}
		}
		new Notice(t('chain.done', { name: chain.name }));
		return true;
	} finally {
		running = false;
	}
}
