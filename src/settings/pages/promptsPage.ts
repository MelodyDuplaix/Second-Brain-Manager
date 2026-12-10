import { MarkdownView, Menu, Notice, Setting, setIcon } from 'obsidian';
import { BaseSettingsPage } from '../baseSettingsPage';
import { SettingGroup } from '../settingGroup';
import {
	ConfiguredPrompt,
	DEFAULT_CONFIGURED_PROMPTS,
	OUTPUT_LABELS,
	OutputKind,
	REFERENCE_ICONS,
	REFERENCE_LABELS,
	ReferenceKind,
	TARGET_LABELS,
	TargetKind,
	createCustomPrompt,
	resetBuiltinPipeline
} from '../../models/prompt';
import { ModelDiscoveryService } from '../../services/modelDiscoveryService';
import { ContextPickerModal } from '../../modals/contextPickerModal';
import { askText } from '../../modals/promptPickers';
import { defaultDestinationLabel, runPrompt } from '../../services/prompts/promptRunner';
import { referenceLabel } from '../../services/prompts/promptContext';

import { asyncHandler } from '../../utils/asyncHandler';
/** Choix proposés pour le texte traité (chaînes de repli courantes). */
const TARGET_PRESETS: Array<{ label: string; chain: TargetKind[] }> = [
	{ label: 'Sélection, sinon la note', chain: ['selection', 'body'] },
	{ label: 'Sélection, sinon le paragraphe', chain: ['selection', 'paragraph'] },
	{ label: 'Sélection, sinon la section', chain: ['selection', 'section'] },
	{ label: 'Sélection uniquement', chain: ['selection'] },
	{ label: 'Ligne du curseur', chain: ['line'] },
	{ label: 'Paragraphe du curseur', chain: ['paragraph'] },
	{ label: 'Section du curseur', chain: ['section'] },
	{ label: 'Note (sans les propriétés)', chain: ['body'] },
	{ label: 'Note entière (avec les propriétés)', chain: ['note'] },
	{ label: 'Aucun texte (consigne et contexte seuls)', chain: ['none'] }
];

const OUTPUT_ORDER: OutputKind[] = ['replace', 'after', 'before', 'cursor', 'note-start', 'note-end', 'under-heading', 'property', 'rename', 'fields', 'new-note', 'daily-note', 'clipboard', 'chat'];

const OUTPUT_HINTS: Partial<Record<OutputKind, string>> = {
	replace: 'Remplace le texte traité.',
	after: 'Insère le résultat juste après le texte traité.',
	before: 'Insère le résultat juste avant le texte traité.',
	cursor: 'Insère le résultat à la position du curseur.',
	'note-start': 'Insère en haut de la note, sous les propriétés.',
	'note-end': 'Ajoute le résultat à la fin de la note.',
	'under-heading': 'Ajoute le résultat sous un titre de la note.',
	property: 'Écrit le résultat dans une propriété de la note.',
	rename: 'Renomme la note avec le résultat.',
	fields: 'Remplit plusieurs propriétés (et le titre) en un seul appel.',
	'new-note': 'Crée une note avec le résultat.',
	'daily-note': 'Ajoute le résultat à la note du jour.',
	clipboard: 'Copie le résultat, sans toucher à la note.',
	chat: 'Ouvre le résultat dans le chat pour continuer la discussion.'
};

const ADDABLE_REFERENCES: ReferenceKind[] = ['title', 'properties', 'note', 'open-notes', 'outlinks', 'backlinks', 'daily-note', 'clipboard', 'input'];

const VARIABLES: Array<{ name: string; desc: string }> = [
	{ name: 'texte', desc: 'texte traité' },
	{ name: 'selection', desc: 'sélection' },
	{ name: 'note', desc: 'note sans propriétés' },
	{ name: 'titre', desc: 'titre de la note' },
	{ name: 'date', desc: 'date du jour' },
	{ name: 'saisie', desc: 'question posée au lancement' },
	{ name: 'presse-papier', desc: 'presse-papier' },
	{ name: 'prop.nom', desc: 'valeur d\'une propriété' }
];

const chainKey = (chain: TargetKind[] | undefined) => (chain ?? []).join('>');

export class PromptsPage extends BaseSettingsPage {
	private expandedPromptIds: Set<string> = new Set();

	private async save(opts: { commands?: boolean; rerender?: boolean } = {}): Promise<void> {
		await this.plugin.saveSettings();
		if (opts.commands) this.plugin.registerCustomPromptCommands();
		if (opts.rerender) this.rerender();
	}

	render(): void {
		this.containerEl.empty();
		this.renderHeader();

		const infoBox = this.containerEl.createDiv({ cls: 'sbm-subpage-info-box' });
		setIcon(infoBox.createSpan({ cls: 'sbm-subpage-info-icon' }), 'info');
		infoBox.createDiv({
			text: 'Chaque action IA lit un texte (la sélection, le paragraphe, la note…), éventuellement du contexte en plus, puis envoie le résultat où vous voulez : à la place du texte, sous un titre, dans une propriété, comme titre de la note… Lancez-les depuis le clic droit, la palette, ou la commande « Lancer une action IA… » (à placer dans la barre d\'outils mobile).',
			cls: 'sbm-subpage-info-text'
		});

		this.renderCatalog();
		this.renderCreateGroup();
	}

	private closeSettings(): void {
		(this.plugin.app as unknown as { setting?: { close(): void } }).setting?.close();
	}

	/* ---------- Catalogue ---------- */

	private renderCatalog(): void {
		const catalogGroup = new SettingGroup(this.containerEl).setHeading('Catalogue des actions IA', 'sparkles');
		const groupEl = catalogGroup.getGroupEl();
		for (const prompt of this.plugin.getPrompts()) this.renderCard(groupEl, prompt);
	}

	private renderCard(parent: HTMLElement, prompt: ConfiguredPrompt): void {
		const isExpanded = this.expandedPromptIds.has(prompt.id);
		const card = parent.createDiv({
			cls: `sbm-prompt-card ${isExpanded ? 'sbm-prompt-card-expanded' : ''} ${!prompt.enabled ? 'sbm-prompt-card-disabled' : ''}`
		});

		const header = card.createDiv({ cls: 'sbm-prompt-card-header' });
		const left = header.createDiv({ cls: 'sbm-prompt-header-left' });
		setIcon(left.createSpan({ cls: 'sbm-prompt-icon' }), prompt.icon || 'sparkles');
		const titleGroup = left.createDiv({ cls: 'sbm-prompt-title-group' });
		titleGroup.createDiv({ cls: 'sbm-prompt-title-row' }).createSpan({ text: prompt.name, cls: 'sbm-prompt-name' });

		const badges = titleGroup.createDiv({ cls: 'sbm-prompt-badges-row' });
		if (prompt.actionType === 'builtin') badges.createSpan({ text: 'Intégré', cls: 'sbm-prompt-badge sbm-badge-builtin' });
		else badges.createSpan({ text: 'Personnalisé', cls: 'sbm-prompt-badge sbm-badge-custom' });
		badges.createSpan({
			text: `${TARGET_LABELS[prompt.target?.[0] ?? 'selection']} → ${defaultDestinationLabel(prompt)}`,
			cls: 'sbm-prompt-badge sbm-badge-pipeline'
		});
		if (prompt.applyMode === 'direct') badges.createSpan({ text: 'Direct', cls: 'sbm-prompt-badge sbm-badge-direct' });
		if (prompt.model?.trim()) badges.createSpan({ text: `⚡ ${prompt.model}`, cls: 'sbm-prompt-badge sbm-badge-model' });

		const right = header.createDiv({ cls: 'sbm-prompt-header-right' });
		new Setting(right).setClass('sbm-prompt-header-toggle').addToggle(toggle => {
			toggle.setTooltip(prompt.enabled ? 'Désactiver cette action' : 'Activer cette action')
				.setValue(prompt.enabled)
				.onChange(async val => {
					prompt.enabled = val;
					await this.save({ commands: true, rerender: true });
				});
		});
		const expandBtn = right.createEl('button', { cls: 'sbm-prompt-expand-btn', attr: { 'aria-label': isExpanded ? 'Replier' : 'Déplier' } });
		setIcon(expandBtn, isExpanded ? 'chevron-up' : 'chevron-down');
		const toggleExpand = (e: Event) => {
			e.stopPropagation();
			if (isExpanded) this.expandedPromptIds.delete(prompt.id);
			else this.expandedPromptIds.add(prompt.id);
			this.rerender();
		};
		expandBtn.addEventListener('click', toggleExpand);
		header.addEventListener('click', toggleExpand);
		right.addEventListener('click', e => e.stopPropagation());

		if (!isExpanded) return;
		const details = card.createDiv({ cls: 'sbm-prompt-card-details' });
		this.renderDetails(details, prompt);
	}

	private addTestButton(footer: HTMLElement, prompt: ConfiguredPrompt): void {
		const test = footer.createEl('button', { cls: 'mod-cta', text: 'Tester' });
		test.title = 'Ferme les réglages et lance l\'action (avec aperçu) sur la note ouverte';
		test.addEventListener('click', () => {
			this.closeSettings();
			window.setTimeout(() => {
				const view = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
				if (!view) {
					new Notice('Ouvrez une note pour tester cette action.');
					return;
				}
				void runPrompt(this.plugin, prompt, view.editor, view, { forcePreview: true });
			}, 50);
		});
	}

	/**
	 * Section titrée dont les réglages forment une seule liste (style natif des groupes de
	 * réglages) au lieu d'une carte par ligne. Renvoie le conteneur des lignes.
	 */
	private section(details: HTMLElement, title: string, icon: string, hint?: string): HTMLElement {
		const section = details.createDiv({ cls: 'sbm-prompt-section setting-group' });
		const head = section.createDiv({ cls: 'sbm-prompt-section-title' });
		setIcon(head.createSpan({ cls: 'sbm-prompt-section-icon' }), icon);
		head.createSpan({ text: title });
		if (hint) section.createDiv({ cls: 'sbm-prompt-section-hint', text: hint });
		return section.createDiv({ cls: 'setting-items' });
	}

	private renderDetails(details: HTMLElement, prompt: ConfiguredPrompt): void {
		const globalModel = this.plugin.settings.llmModel;
		const knownModels = ModelDiscoveryService.getFallbackForProvider(this.plugin.settings.llmProvider);

		/* Général */
		const general = this.section(details, 'Général', 'settings-2');
		new Setting(general).setName('Nom').setDesc('Affiché dans le menu clic droit, la palette et le lanceur').addText(text => {
			text.setValue(prompt.name).onChange(async val => {
				if (!val.trim()) return;
				prompt.name = val.trim();
				await this.save({ commands: true });
			});
		});
		new Setting(general).setName('Description').addText(text => {
			text.setValue(prompt.description || '').onChange(async val => {
				prompt.description = val.trim();
				await this.save();
			});
		});
		const iconSetting = new Setting(general).setName('Icône').setDesc('Nom d\'icône Lucide (ex : languages, sparkles, list-checks)');
		const iconPreview = iconSetting.controlEl.createSpan({ cls: 'sbm-prompt-icon-preview' });
		setIcon(iconPreview, prompt.icon || 'sparkles');
		iconSetting.addText(text => {
			text.setValue(prompt.icon || '').onChange(async val => {
				prompt.icon = val.trim() || 'sparkles';
				iconPreview.empty();
				setIcon(iconPreview, prompt.icon);
				await this.save({ commands: true });
			});
		});
		new Setting(general).setName('Modèle IA').setDesc('Un modèle léger et rapide suffit souvent (correction, titres)').addDropdown(dropdown => {
			dropdown.addOption('', `(Par défaut : ${globalModel})`);
			knownModels.forEach(m => {
				const light = /flash|mini|haiku/.test(m.name);
				dropdown.addOption(m.name, light ? `${m.name} ⚡ (léger)` : m.name);
			});
			if (prompt.model && !knownModels.some(m => m.name === prompt.model)) dropdown.addOption(prompt.model, `Personnalisé : ${prompt.model}`);
			dropdown.addOption('__custom__', '✏️ Saisir un nom de modèle…');
			dropdown.setValue(prompt.model || '');
			dropdown.onChange(async val => {
				if (val === '__custom__') {
					const name = await askText(this.plugin.app, { title: 'Nom du modèle', placeholder: 'ex : gemini-2.5-flash, gpt-4o-mini' });
					prompt.model = name?.trim() || prompt.model || '';
				} else {
					prompt.model = val;
				}
				await this.save({ rerender: true });
			});
		});

		/* Entrée */
		const input = this.section(details, 'Entrée', 'log-in', 'Le texte traité est celui que « Remplacer » remplace. Le contexte est seulement lu.');
		new Setting(input).setName('Texte traité').setDesc('Le premier disponible est utilisé').addDropdown(dropdown => {
			TARGET_PRESETS.forEach(p => dropdown.addOption(chainKey(p.chain), p.label));
			const current = chainKey(prompt.target);
			if (!TARGET_PRESETS.some(p => chainKey(p.chain) === current)) {
				dropdown.addOption(current, (prompt.target ?? []).map(t => TARGET_LABELS[t]).join(', sinon '));
			}
			dropdown.setValue(current);
			dropdown.onChange(async val => {
				prompt.target = val.split('>') as TargetKind[];
				await this.save({ rerender: true });
			});
		});
		const refsSetting = new Setting(input).setName('Contexte en plus').setDesc('Lu par le modèle, jamais modifié');
		const chips = refsSetting.controlEl.createDiv({ cls: 'sbm-prompt-ref-chips' });
		(prompt.references ?? []).forEach((ref, index) => {
			const chip = chips.createSpan({ cls: 'sbm-prompt-ref-chip' });
			setIcon(chip.createSpan({ cls: 'sbm-prompt-ref-chip-icon' }), REFERENCE_ICONS[ref.kind]);
			chip.createSpan({ text: referenceLabel(ref) });
			const remove = chip.createEl('button', { cls: 'sbm-prompt-ref-chip-remove', attr: { 'aria-label': 'Retirer' } });
			setIcon(remove, 'x');
			remove.addEventListener('click', asyncHandler(async () => {
				prompt.references?.splice(index, 1);
				await this.save({ rerender: true });
			}));
		});
		const addRef = chips.createEl('button', { cls: 'sbm-prompt-ref-add', text: '+ Ajouter' });
		addRef.addEventListener('click', (evt) => this.openAddReferenceMenu(evt, prompt));

		/* Consigne */
		const instruction = this.section(details, 'Consigne', 'message-square-text').createDiv({ cls: 'sbm-prompt-section-body' });
		const textarea = instruction.createEl('textarea', { cls: 'sbm-prompt-instruction-textarea' });
		textarea.value = prompt.systemInstruction;
		textarea.rows = 6;
		textarea.placeholder = 'Ex : Traduis le texte en anglais britannique, ton professionnel.';
		textarea.addEventListener('change', asyncHandler(async () => {
			prompt.systemInstruction = textarea.value.trim();
			await this.save();
		}));
		const vars = instruction.createDiv({ cls: 'sbm-prompt-vars' });
		vars.createSpan({ cls: 'sbm-prompt-vars-label', text: 'Variables :' });
		for (const v of VARIABLES) {
			const btn = vars.createEl('button', { cls: 'sbm-prompt-var', text: `{{${v.name}}}`, attr: { title: v.desc } });
			btn.addEventListener('click', asyncHandler(async () => {
				const start = textarea.selectionStart ?? textarea.value.length;
				const end = textarea.selectionEnd ?? start;
				const token = `{{${v.name}}}`;
				textarea.value = textarea.value.slice(0, start) + token + textarea.value.slice(end);
				textarea.focus();
				textarea.setSelectionRange(start + token.length, start + token.length);
				prompt.systemInstruction = textarea.value.trim();
				await this.save();
			}));
		}
		instruction.createDiv({ cls: 'sbm-prompt-section-hint', text: 'Sans {{texte}}, le texte traité est envoyé à la suite de la consigne.' });

		/* Sortie */
		this.renderOutputSection(details, prompt);

		/* Affichage */
		const display = this.section(details, 'Où proposer cette action', 'eye');
		new Setting(display).setName('Menu clic droit').addToggle(t => t.setValue(prompt.showInContextMenu).onChange(async v => {
			prompt.showInContextMenu = v;
			await this.save();
		}));
		new Setting(display).setName('Palette de commandes').setDesc('Permet aussi d\'assigner un raccourci ou un bouton de barre d\'outils mobile').addToggle(t => t.setValue(prompt.showInCommandPalette).onChange(async v => {
			prompt.showInCommandPalette = v;
			await this.save({ commands: true });
		}));
		const when = prompt.when ?? (prompt.when = {});
		const conditions = this.section(details, 'Conditions', 'filter', 'Facultatif. L\'action n\'est proposée que si toutes les conditions cochées ou remplies sont vraies.');
		new Setting(conditions).setName('Texte sélectionné').addToggle(t => t.setValue(!!when.selection).onChange(async v => {
			when.selection = v || undefined;
			await this.save();
		}));
		new Setting(conditions).setName('Curseur sur une tâche').setDesc('Ligne de la forme - [ ]').addToggle(t => t.setValue(!!when.taskLine).onChange(async v => {
			when.taskLine = v || undefined;
			await this.save();
		}));
		new Setting(conditions).setName('Dossier ou tag de la note').setClass('sbm-prompt-scope')
			.addText(t => t.setPlaceholder('Dossier').setValue(when.folder ?? '').onChange(async v => {
				when.folder = v.trim() || undefined;
				await this.save();
			}))
			.addText(t => t.setPlaceholder('#tag').setValue(when.tag ? `#${when.tag}` : '').onChange(async v => {
				when.tag = v.trim().replace(/^#/, '') || undefined;
				await this.save();
			}));

		/* Actions */
		const footer = details.createDiv({ cls: 'sbm-prompt-actions-footer' });
		this.addTestButton(footer, prompt);
		const duplicate = footer.createEl('button', { text: 'Dupliquer' });
		duplicate.addEventListener('click', asyncHandler(async () => {
			const copy: ConfiguredPrompt = { ...JSON.parse(JSON.stringify(prompt)) as ConfiguredPrompt, id: `custom-${Date.now()}`, name: `${prompt.name} (copie)`, actionType: 'custom', builtinType: undefined };
			this.plugin.settings.configuredPrompts?.push(copy);
			this.expandedPromptIds.add(copy.id);
			await this.save({ commands: true, rerender: true });
		}));
		if (prompt.actionType === 'builtin') {
			const reset = footer.createEl('button', { cls: 'sbm-prompt-footer-end', text: 'Réinitialiser' });
			reset.addEventListener('click', asyncHandler(async () => {
				const def = DEFAULT_CONFIGURED_PROMPTS.find(d => d.id === prompt.id);
				if (!def) return;
				Object.assign(prompt, JSON.parse(JSON.stringify(def)) as ConfiguredPrompt);
				resetBuiltinPipeline(prompt);
				await this.save({ commands: true, rerender: true });
				new Notice(`« ${prompt.name} » réinitialisé.`);
			}));
		} else {
			const del = footer.createEl('button', { cls: 'mod-warning sbm-prompt-footer-end', text: 'Supprimer' });
			del.addEventListener('click', asyncHandler(async () => {
				const list = this.plugin.settings.configuredPrompts ?? [];
				const idx = list.indexOf(prompt);
				if (idx !== -1) list.splice(idx, 1);
				this.expandedPromptIds.delete(prompt.id);
				await this.save({ commands: true, rerender: true });
				new Notice(`« ${prompt.name} » supprimé.`);
			}));
		}
	}

	private openAddReferenceMenu(evt: MouseEvent, prompt: ConfiguredPrompt): void {
		const refs = prompt.references ?? (prompt.references = []);
		const menu = new Menu();
		for (const kind of ADDABLE_REFERENCES) {
			if (kind !== 'input' && refs.some(r => r.kind === kind)) continue;
			menu.addItem(item => item.setTitle(REFERENCE_LABELS[kind]).setIcon(REFERENCE_ICONS[kind]).onClick(async () => {
				if (kind === 'input') {
					const question = await askText(this.plugin.app, { title: 'Question posée au lancement', placeholder: 'Ex : Dans quelle langue ?' });
					if (!question) return;
					refs.push({ kind, value: question });
				} else {
					refs.push({ kind });
				}
				await this.save({ rerender: true });
			}));
		}
		menu.addSeparator();
		menu.addItem(item => item.setTitle('Note, dossier ou tag…').setIcon('search').onClick(() => {
			new ContextPickerModal(this.plugin.app, asyncHandler(async picked => {
				if (picked.type === 'folder') refs.push({ kind: 'folder', value: picked.path });
				else if (picked.type === 'tag') refs.push({ kind: 'tag', value: picked.path.replace(/^#/, '') });
				else if (picked.type === 'active-note') refs.push({ kind: 'note' });
				else refs.push({ kind: 'file', value: picked.path });
				await this.save({ rerender: true });
			}), this.plugin.settings).open();
		}));
		menu.showAtMouseEvent(evt);
	}

	private renderOutputSection(details: HTMLElement, prompt: ConfiguredPrompt): void {
		const out = prompt.output ?? (prompt.output = { kind: 'replace' });
		const section = this.section(details, 'Sortie', 'log-out', 'Destination du bouton principal. Les autres restent accessibles par la flèche ▾ de la fenêtre de résultat.');

		new Setting(section).setName('Destination').setDesc(OUTPUT_HINTS[out.kind] ?? '').addDropdown(dropdown => {
			OUTPUT_ORDER.forEach(k => dropdown.addOption(k, OUTPUT_LABELS[k]));
			dropdown.setValue(out.kind);
			dropdown.onChange(async val => {
				prompt.output = { kind: val as OutputKind };
				if (val === 'fields') prompt.output.fields = ['titre', 'tags'];
				await this.save({ rerender: true });
			});
		});

		const textParam = (name: string, desc: string, placeholder: string, get: () => string, set: (v: string) => void) => {
			new Setting(section).setName(name).setDesc(desc).addText(t => t.setPlaceholder(placeholder).setValue(get()).onChange(async v => {
				set(v.trim());
				await this.save();
			}));
		};

		if (out.kind === 'under-heading' || out.kind === 'daily-note') {
			textParam('Titre de section', out.kind === 'daily-note' ? 'Facultatif : sinon à la fin de la note du jour' : 'Créé en fin de note s\'il n\'existe pas ; vide = demander à chaque fois', 'Ex : Idées', () => out.heading ?? '', v => { out.heading = v || undefined; });
		}
		if (out.kind === 'property') {
			textParam('Propriété', 'Vide = demander à chaque fois', 'Ex : resume, tags', () => out.property ?? '', v => { out.property = v || undefined; });
			new Setting(section).setName('Ajouter à la liste').setDesc('Ajoute aux valeurs existantes au lieu de les remplacer').addToggle(t => t.setValue(!!out.append).onChange(async v => {
				out.append = v || undefined;
				await this.save();
			}));
		}
		if (out.kind === 'fields') {
			textParam('Champs à remplir', 'Séparés par des virgules. « titre » renomme la note, les autres sont des propriétés.', 'titre, tags, type', () => (out.fields ?? []).join(', '), v => { out.fields = v.split(',').map(s => s.trim()).filter(Boolean); });
		}
		if (out.kind === 'new-note') {
			textParam('Dossier', 'Vide = même dossier que la note', 'Ex : Synthèses', () => out.folder ?? '', v => { out.folder = v || undefined; });
			new Setting(section).setName('Lien dans la note d\'origine').addToggle(t => t.setValue(out.link !== false).onChange(async v => {
				out.link = v ? undefined : false;
				await this.save();
			}));
		}

		const format = prompt.format ?? (prompt.format = { kind: 'raw' });
		new Setting(section).setName('Mise en forme').setDesc('Appliquée quand le résultat est écrit dans une note').addDropdown(dropdown => {
			dropdown.addOption('raw', 'Texte brut');
			dropdown.addOption('quote', 'Citation');
			dropdown.addOption('callout', 'Callout');
			dropdown.setValue(format.kind);
			dropdown.onChange(async val => {
				prompt.format = { kind: val as 'raw' | 'quote' | 'callout', ...(val === 'callout' ? { callout: format.callout ?? 'note', title: format.title } : {}) };
				await this.save({ rerender: true });
			});
		});
		if (format.kind === 'callout') {
			new Setting(section).setName('Type et titre du callout').addText(t => t.setPlaceholder('summary').setValue(format.callout ?? '').onChange(async v => {
				format.callout = v.trim() || 'note';
				await this.save();
			})).addText(t => t.setPlaceholder('Titre (facultatif)').setValue(format.title ?? '').onChange(async v => {
				format.title = v.trim() || undefined;
				await this.save();
			}));
		}

		new Setting(section).setName('Application').setDesc('Direct : le résultat est appliqué sans fenêtre, avec « Annuler » dans la notification (pratique sur mobile).').addDropdown(dropdown => {
			dropdown.addOption('preview', 'Aperçu avant d\'appliquer');
			dropdown.addOption('direct', 'Direct');
			dropdown.setValue(prompt.applyMode ?? 'preview');
			dropdown.onChange(async val => {
				prompt.applyMode = val as 'preview' | 'direct';
				await this.save({ rerender: true });
			});
		});
	}

	/* ---------- Création ---------- */

	private renderCreateGroup(): void {
		const group = new SettingGroup(this.containerEl).setHeading('Nouvelle action IA', 'plus-circle');
		let name = '';
		group.addSetting(setting => {
			setting
				.setName('Nom')
				.setDesc('Créée avec des réglages par défaut, puis ouverte pour que vous la complétiez')
				.addText(text => text.setPlaceholder('Ex : Traduire en anglais').onChange(v => { name = v.trim(); }))
				.addButton(btn => btn.setButtonText('Créer').setCta().onClick(async () => {
					if (!name) {
						new Notice('Donnez un nom à l\'action.');
						return;
					}
					const prompt = createCustomPrompt(name);
					this.plugin.getSettingsPrompts().push(prompt);
					this.expandedPromptIds.add(prompt.id);
					await this.save({ commands: true, rerender: true });
				}));
		});
	}
}
