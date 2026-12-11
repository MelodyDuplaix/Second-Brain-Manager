import { t } from '../../i18n';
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
import { ActionChain, ChainStep, createActionChain, moveStep } from '../../models/actionChain';
import { runChain, stepLabel } from '../../services/prompts/chainRunner';
import { CommandPickerModal } from '../../modals/commandPickerModal';
import { FolderPickerModal } from '../../modals/folderPickerModal';


import { asyncHandler } from '../../utils/asyncHandler';
/** Choix proposés pour le texte traité (chaînes de repli courantes). */
const TARGET_PRESETS: Array<{ label: string; chain: TargetKind[] }> = [
	{ label: t('prompts.target.selectionOrNote'), chain: ['selection', 'body'] },
	{ label: t('prompts.target.selectionOrParagraph'), chain: ['selection', 'paragraph'] },
	{ label: t('prompts.target.selectionOrSection'), chain: ['selection', 'section'] },
	{ label: t('prompts.target.selectionOnly'), chain: ['selection'] },
	{ label: t('prompts.target.line'), chain: ['line'] },
	{ label: t('prompts.target.paragraph'), chain: ['paragraph'] },
	{ label: t('prompts.target.section'), chain: ['section'] },
	{ label: t('prompts.target.body'), chain: ['body'] },
	{ label: t('prompts.target.note'), chain: ['note'] },
	{ label: t('prompts.target.none'), chain: ['none'] }
];

const OUTPUT_ORDER: OutputKind[] = ['replace', 'after', 'before', 'cursor', 'note-start', 'note-end', 'under-heading', 'property', 'rename', 'fields', 'new-note', 'daily-note', 'clipboard', 'chat'];

const OUTPUT_HINTS: Partial<Record<OutputKind, string>> = {
	replace: t('prompts.output.replace'),
	after: t('prompts.output.after'),
	before: t('prompts.output.before'),
	cursor: t('prompts.output.cursor'),
	'note-start': t('prompts.output.noteStart'),
	'note-end': t('prompts.output.noteEnd'),
	'under-heading': t('prompts.output.underHeading'),
	property: t('prompts.output.property'),
	rename: t('prompts.output.rename'),
	fields: t('prompts.output.fields'),
	'new-note': t('prompts.output.newNote'),
	'daily-note': t('prompts.output.dailyNote'),
	clipboard: t('prompts.output.clipboard'),
	chat: t('prompts.output.chat')
};

const ADDABLE_REFERENCES: ReferenceKind[] = ['title', 'properties', 'note', 'open-notes', 'outlinks', 'backlinks', 'daily-note', 'clipboard', 'input'];

const VARIABLES: Array<{ name: string; desc: string }> = [
	{ name: 'texte', desc: t('prompts.var.text') },
	{ name: 'selection', desc: t('prompts.var.selection') },
	{ name: 'note', desc: t('prompts.var.note') },
	{ name: 'titre', desc: t('prompts.var.title') },
	{ name: 'date', desc: t('prompts.var.date') },
	{ name: 'saisie', desc: t('prompts.var.input') },
	{ name: 'presse-papier', desc: 'presse-papier' },
	{ name: 'prop.nom', desc: t('prompts.var.prop') }
];

const chainKey = (chain: TargetKind[] | undefined) => (chain ?? []).join('>');

export class PromptsPage extends BaseSettingsPage {
	private expandedPromptIds: Set<string> = new Set();
	private expandedChainIds: Set<string> = new Set();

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
			text: t('prompts.intro'),
			cls: 'sbm-subpage-info-text'
		});

		this.renderCatalog();
		this.renderCreateGroup();
		this.renderChains();
	}

	private closeSettings(): void {
		(this.plugin.app as unknown as { setting?: { close(): void } }).setting?.close();
	}

	/* ---------- Catalogue ---------- */

	private renderCatalog(): void {
		const catalogGroup = new SettingGroup(this.containerEl).setHeading(t('prompts.catalog'), 'sparkles');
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
		if (prompt.actionType === 'builtin') badges.createSpan({ text: t('prompts.builtin'), cls: 'sbm-prompt-badge sbm-badge-builtin' });
		else badges.createSpan({ text: t('common.custom'), cls: 'sbm-prompt-badge sbm-badge-custom' });
		badges.createSpan({
			text: `${TARGET_LABELS[prompt.target?.[0] ?? 'selection']} → ${defaultDestinationLabel(prompt)}`,
			cls: 'sbm-prompt-badge sbm-badge-pipeline'
		});
		if (prompt.applyMode === 'direct') badges.createSpan({ text: t('prompts.direct'), cls: 'sbm-prompt-badge sbm-badge-direct' });
		if (prompt.model?.trim()) badges.createSpan({ text: `⚡ ${prompt.model}`, cls: 'sbm-prompt-badge sbm-badge-model' });

		const right = header.createDiv({ cls: 'sbm-prompt-header-right' });
		new Setting(right).setClass('sbm-prompt-header-toggle').addToggle(toggle => {
			toggle.setTooltip(prompt.enabled ? t('prompts.disable') : t('prompts.enable'))
				.setValue(prompt.enabled)
				.onChange(async val => {
					prompt.enabled = val;
					await this.save({ commands: true, rerender: true });
				});
		});
		const expandBtn = right.createEl('button', { cls: 'sbm-prompt-expand-btn', attr: { 'aria-label': isExpanded ? t('common.collapse') : t('common.expand') } });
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
		const test = footer.createEl('button', { cls: 'mod-cta', text: t('settings.exclusion.testButton') });
		test.title = t('prompts.testDesc');
		test.addEventListener('click', () => {
			this.closeSettings();
			window.setTimeout(() => {
				const view = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
				if (!view) {
					new Notice(t('prompts.testNoNote'));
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
		const general = this.section(details, t('settings.section.general'), 'settings-2');
		new Setting(general).setName(t('common.name')).setDesc(t('prompts.nameDesc')).addText(text => {
			text.setValue(prompt.name).onChange(async val => {
				if (!val.trim()) return;
				prompt.name = val.trim();
				await this.save({ commands: true });
			});
		});
		new Setting(general).setName(t('common.description')).addText(text => {
			text.setValue(prompt.description || '').onChange(async val => {
				prompt.description = val.trim();
				await this.save();
			});
		});
		const iconSetting = new Setting(general).setName(t('prompts.icon')).setDesc(t('prompts.iconDesc'));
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
		new Setting(general).setName(t('prompts.model')).setDesc(t('prompts.modelDesc')).addDropdown(dropdown => {
			dropdown.addOption('', t('prompts.modelDefault', { model: globalModel }));
			knownModels.forEach(m => {
				const light = /flash|mini|haiku/.test(m.name);
				dropdown.addOption(m.name, light ? t('prompts.modelLight', { name: m.name }) : m.name);
			});
			if (prompt.model && !knownModels.some(m => m.name === prompt.model)) dropdown.addOption(prompt.model, t('prompts.modelCustom', { model: prompt.model }));
			dropdown.addOption('__custom__', t('prompts.modelEnter'));
			dropdown.setValue(prompt.model || '');
			dropdown.onChange(async val => {
				if (val === '__custom__') {
					const name = await askText(this.plugin.app, { title: t('prompts.modelName'), placeholder: t('prompts.modelNamePlaceholder') });
					prompt.model = name?.trim() || prompt.model || '';
				} else {
					prompt.model = val;
				}
				await this.save({ rerender: true });
			});
		});

		/* Entrée */
		const input = this.section(details, t('prompts.input'), 'log-in', t('prompts.inputDesc'));
		new Setting(input).setName(t('prompts.processedText')).setDesc(t('prompts.processedTextDesc')).addDropdown(dropdown => {
			TARGET_PRESETS.forEach(p => { dropdown.addOption(chainKey(p.chain), p.label); });
			const current = chainKey(prompt.target);
			if (!TARGET_PRESETS.some(p => chainKey(p.chain) === current)) {
				dropdown.addOption(current, (prompt.target ?? []).map(t => TARGET_LABELS[t]).join(t('prompts.otherwise')));
			}
			dropdown.setValue(current);
			dropdown.onChange(async val => {
				prompt.target = val.split('>') as TargetKind[];
				await this.save({ rerender: true });
			});
		});
		const refsSetting = new Setting(input).setName(t('prompts.context')).setDesc(t('prompts.contextDesc'));
		const chips = refsSetting.controlEl.createDiv({ cls: 'sbm-prompt-ref-chips' });
		(prompt.references ?? []).forEach((ref, index) => {
			const chip = chips.createSpan({ cls: 'sbm-prompt-ref-chip' });
			setIcon(chip.createSpan({ cls: 'sbm-prompt-ref-chip-icon' }), REFERENCE_ICONS[ref.kind]);
			chip.createSpan({ text: referenceLabel(ref) });
			const remove = chip.createEl('button', { cls: 'sbm-prompt-ref-chip-remove', attr: { 'aria-label': t('common.remove') } });
			setIcon(remove, 'x');
			remove.addEventListener('click', asyncHandler(async () => {
				prompt.references?.splice(index, 1);
				await this.save({ rerender: true });
			}));
		});
		const addRef = chips.createEl('button', { cls: 'sbm-prompt-ref-add', text: t('prompts.add') });
		addRef.addEventListener('click', (evt) => this.openAddReferenceMenu(evt, prompt));

		/* Consigne */
		const instruction = this.section(details, t('prompts.instruction'), 'message-square-text').createDiv({ cls: 'sbm-prompt-section-body' });
		const textarea = instruction.createEl('textarea', { cls: 'sbm-prompt-instruction-textarea' });
		textarea.value = prompt.systemInstruction;
		textarea.rows = 6;
		textarea.placeholder = t('prompts.instructionPlaceholder');
		textarea.addEventListener('change', asyncHandler(async () => {
			prompt.systemInstruction = textarea.value.trim();
			await this.save();
		}));
		const vars = instruction.createDiv({ cls: 'sbm-prompt-vars' });
		vars.createSpan({ cls: 'sbm-prompt-vars-label', text: t('prompts.variables') });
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
		instruction.createDiv({ cls: 'sbm-prompt-section-hint', text: t('prompts.noTextVar') });

		/* Sortie */
		this.renderOutputSection(details, prompt);

		/* Affichage */
		const display = this.section(details, t('prompts.where'), 'eye');
		new Setting(display).setName(t('prompts.contextMenu')).addToggle(t => t.setValue(prompt.showInContextMenu).onChange(async v => {
			prompt.showInContextMenu = v;
			await this.save();
		}));
		new Setting(display).setName(t('prompts.palette')).setDesc(t('prompts.paletteDesc')).addToggle(t => t.setValue(prompt.showInCommandPalette).onChange(async v => {
			prompt.showInCommandPalette = v;
			await this.save({ commands: true });
		}));
		const when = prompt.when ?? (prompt.when = {});
		const conditions = this.section(details, t('prompts.conditions'), 'filter', t('prompts.conditionsDesc'));
		new Setting(conditions).setName(t('prompts.whenSelection')).addToggle(t => t.setValue(!!when.selection).onChange(async v => {
			when.selection = v || undefined;
			await this.save();
		}));
		new Setting(conditions).setName(t('prompts.whenTask')).setDesc(t('prompts.whenTaskDesc')).addToggle(t => t.setValue(!!when.taskLine).onChange(async v => {
			when.taskLine = v || undefined;
			await this.save();
		}));
		new Setting(conditions).setName(t('prompts.whenFolderTag')).setClass('sbm-prompt-scope')
			.addText(txt => txt.setPlaceholder(t('common.folder')).setValue(when.folder ?? '').onChange(async v => {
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
		const duplicate = footer.createEl('button', { text: t('prompts.duplicate') });
		duplicate.addEventListener('click', asyncHandler(async () => {
			const copy: ConfiguredPrompt = { ...JSON.parse(JSON.stringify(prompt)) as ConfiguredPrompt, id: `custom-${Date.now()}`, name: t('prompts.copyName', { name: prompt.name }), actionType: 'custom', builtinType: undefined };
			this.plugin.settings.configuredPrompts?.push(copy);
			this.expandedPromptIds.add(copy.id);
			await this.save({ commands: true, rerender: true });
		}));
		if (prompt.actionType === 'builtin') {
			const reset = footer.createEl('button', { cls: 'sbm-prompt-footer-end', text: t('prompts.reset') });
			reset.addEventListener('click', asyncHandler(async () => {
				const def = DEFAULT_CONFIGURED_PROMPTS.find(d => d.id === prompt.id);
				if (!def) return;
				Object.assign(prompt, JSON.parse(JSON.stringify(def)) as ConfiguredPrompt);
				resetBuiltinPipeline(prompt);
				await this.save({ commands: true, rerender: true });
				new Notice(t('prompts.resetDone', { name: prompt.name }));
			}));
		} else {
			const del = footer.createEl('button', { cls: 'mod-warning sbm-prompt-footer-end', text: t('common.delete') });
			del.addEventListener('click', asyncHandler(async () => {
				const list = this.plugin.settings.configuredPrompts ?? [];
				const idx = list.indexOf(prompt);
				if (idx !== -1) list.splice(idx, 1);
				this.expandedPromptIds.delete(prompt.id);
				await this.save({ commands: true, rerender: true });
				new Notice(t('prompts.deleted', { name: prompt.name }));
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
					const question = await askText(this.plugin.app, { title: t('prompts.askQuestion'), placeholder: t('prompts.askQuestionPlaceholder') });
					if (!question) return;
					refs.push({ kind, value: question });
				} else {
					refs.push({ kind });
				}
				await this.save({ rerender: true });
			}));
		}
		menu.addSeparator();
		menu.addItem(item => item.setTitle(t('prompts.refPlaceholder')).setIcon('search').onClick(() => {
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
		const section = this.section(details, t('prompts.output'), 'log-out', t('prompts.outputDesc'));

		new Setting(section).setName(t('prompts.destination')).setDesc(OUTPUT_HINTS[out.kind] ?? '').addDropdown(dropdown => {
			OUTPUT_ORDER.forEach(k => { dropdown.addOption(k, OUTPUT_LABELS[k]); });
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
			textParam(t('prompts.sectionTitle'), out.kind === 'daily-note' ? t('prompts.sectionTitleDaily') : t('prompts.sectionTitleDesc'), t('prompts.sectionTitlePlaceholder'), () => out.heading ?? '', v => { out.heading = v || undefined; });
		}
		if (out.kind === 'property') {
			textParam(t('prompts.property'), t('prompts.askEachTime'), t('prompts.propertyPlaceholder'), () => out.property ?? '', v => { out.property = v || undefined; });
			new Setting(section).setName(t('prompts.appendList')).setDesc(t('prompts.appendListDesc')).addToggle(t => t.setValue(!!out.append).onChange(async v => {
				out.append = v || undefined;
				await this.save();
			}));
		}
		if (out.kind === 'fields') {
			textParam(t('prompts.fields'), t('prompts.fieldsDesc'), 'titre, tags, type', () => (out.fields ?? []).join(', '), v => { out.fields = v.split(',').map(s => s.trim()).filter(Boolean); });
		}
		if (out.kind === 'new-note') {
			textParam(t('common.folder'), t('prompts.folderDesc'), t('prompts.folderPlaceholder'), () => out.folder ?? '', v => { out.folder = v || undefined; });
			new Setting(section).setName(t('prompts.link')).addToggle(t => t.setValue(out.link !== false).onChange(async v => {
				out.link = v ? undefined : false;
				await this.save();
			}));
		}

		const format = prompt.format ?? (prompt.format = { kind: 'raw' });
		new Setting(section).setName(t('prompts.format')).setDesc(t('prompts.formatDesc')).addDropdown(dropdown => {
			dropdown.addOption('raw', t('prompts.formatRaw'));
			dropdown.addOption('quote', t('prompts.formatQuote'));
			dropdown.addOption('callout', t('prompts.formatCallout'));
			dropdown.setValue(format.kind);
			dropdown.onChange(async val => {
				prompt.format = { kind: val as 'raw' | 'quote' | 'callout', ...(val === 'callout' ? { callout: format.callout ?? 'note', title: format.title } : {}) };
				await this.save({ rerender: true });
			});
		});
		if (format.kind === 'callout') {
			new Setting(section).setName(t('prompts.calloutType')).addText(t => t.setPlaceholder('summary').setValue(format.callout ?? '').onChange(async v => {
				format.callout = v.trim() || 'note';
				await this.save();
			})).addText(txt => txt.setPlaceholder(t('prompts.calloutTitle')).setValue(format.title ?? '').onChange(async v => {
				format.title = v.trim() || undefined;
				await this.save();
			}));
		}

		new Setting(section).setName(t('prompts.apply')).setDesc(t('prompts.applyDesc')).addDropdown(dropdown => {
			dropdown.addOption('preview', t('prompts.preview'));
			dropdown.addOption('direct', t('prompts.direct'));
			dropdown.setValue(prompt.applyMode ?? 'preview');
			dropdown.onChange(async val => {
				prompt.applyMode = val as 'preview' | 'direct';
				await this.save({ rerender: true });
			});
		});
	}

	/* ---------- Création ---------- */

	private renderCreateGroup(): void {
		const group = new SettingGroup(this.containerEl).setHeading(t('prompts.new'), 'plus-circle');
		let name = '';
		group.addSetting(setting => {
			setting
				.setName(t('common.name'))
				.setDesc(t('prompts.newDesc'))
				.addText(text => text.setPlaceholder(t('prompts.newPlaceholder')).onChange(v => { name = v.trim(); }))
				.addButton(btn => btn.setButtonText(t('prompts.create')).setCta().onClick(async () => {
					if (!name) {
						new Notice(t('prompts.nameRequired'));
						return;
					}
					const prompt = createCustomPrompt(name);
					this.plugin.getSettingsPrompts().push(prompt);
					this.expandedPromptIds.add(prompt.id);
					await this.save({ commands: true, rerender: true });
				}));
		});
	}

	/* ---------- Enchaînements ---------- */

	private renderChains(): void {
		const group = new SettingGroup(this.containerEl).setHeading(t('chain.heading'), 'list-ordered');
		const groupEl = group.getGroupEl();
		groupEl.createDiv({ cls: 'sbm-prompt-section-hint sbm-chain-intro', text: t('chain.intro') });
		for (const chain of this.plugin.getChains()) this.renderChainCard(groupEl, chain);

		let name = '';
		new Setting(groupEl)
			.setName(t('chain.new'))
			.addText(text => text.setPlaceholder(t('chain.newPlaceholder')).onChange(v => { name = v.trim(); }))
			.addButton(btn => btn.setButtonText(t('prompts.create')).setCta().onClick(async () => {
				if (!name) {
					new Notice(t('prompts.nameRequired'));
					return;
				}
				const chain = createActionChain(name);
				this.plugin.getChains().push(chain);
				this.expandedChainIds.add(chain.id);
				await this.save({ commands: true, rerender: true });
			}));
	}

	private renderChainCard(parent: HTMLElement, chain: ActionChain): void {
		const isExpanded = this.expandedChainIds.has(chain.id);
		const card = parent.createDiv({
			cls: `sbm-prompt-card ${isExpanded ? 'sbm-prompt-card-expanded' : ''} ${!chain.enabled ? 'sbm-prompt-card-disabled' : ''}`
		});
		const header = card.createDiv({ cls: 'sbm-prompt-card-header' });
		const left = header.createDiv({ cls: 'sbm-prompt-header-left' });
		setIcon(left.createSpan({ cls: 'sbm-prompt-icon' }), chain.icon || 'list-ordered');
		const titleGroup = left.createDiv({ cls: 'sbm-prompt-title-group' });
		titleGroup.createDiv({ cls: 'sbm-prompt-title-row' }).createSpan({ text: chain.name, cls: 'sbm-prompt-name' });
		const badges = titleGroup.createDiv({ cls: 'sbm-prompt-badges-row' });
		badges.createSpan({ text: t('chain.stepCount', { count: chain.steps.length }), cls: 'sbm-prompt-badge sbm-badge-pipeline' });

		const right = header.createDiv({ cls: 'sbm-prompt-header-right' });
		new Setting(right).setClass('sbm-prompt-header-toggle').addToggle(toggle => {
			toggle.setTooltip(chain.enabled ? t('prompts.disable') : t('prompts.enable'))
				.setValue(chain.enabled)
				.onChange(async val => {
					chain.enabled = val;
					await this.save({ commands: true, rerender: true });
				});
		});
		const expandBtn = right.createEl('button', { cls: 'sbm-prompt-expand-btn', attr: { 'aria-label': isExpanded ? t('common.collapse') : t('common.expand') } });
		setIcon(expandBtn, isExpanded ? 'chevron-up' : 'chevron-down');
		const toggleExpand = (e: Event) => {
			e.stopPropagation();
			if (isExpanded) this.expandedChainIds.delete(chain.id);
			else this.expandedChainIds.add(chain.id);
			this.rerender();
		};
		expandBtn.addEventListener('click', toggleExpand);
		header.addEventListener('click', toggleExpand);
		right.addEventListener('click', e => e.stopPropagation());
		if (!isExpanded) return;

		const details = card.createDiv({ cls: 'sbm-prompt-card-details' });
		const general = this.section(details, t('settings.section.general'), 'settings-2');
		new Setting(general).setName(t('common.name')).addText(text => {
			text.setValue(chain.name).onChange(async val => {
				if (!val.trim()) return;
				chain.name = val.trim();
				await this.save({ commands: true });
			});
		});

		/* Étapes, dans l'ordre */
		const stepsEl = this.section(details, t('chain.heading'), 'list-ordered', t('chain.commandHint'));
		if (!chain.steps.length) stepsEl.createDiv({ cls: 'sbm-prompt-section-hint', text: t('chain.noSteps') });
		const STEP_ICONS: Record<ChainStep['kind'], string> = { action: 'sparkles', command: 'terminal-square', move: 'folder-input' };
		chain.steps.forEach((step, i) => {
			const row = stepsEl.createDiv({ cls: 'sbm-chain-step' });
			row.createSpan({ cls: 'sbm-chain-step-num', text: String(i + 1) });
			setIcon(row.createSpan({ cls: 'sbm-chain-step-icon' }), STEP_ICONS[step.kind]);
			row.createSpan({ cls: 'sbm-chain-step-label', text: stepLabel(this.plugin, step) });
			const button = (icon: string, label: string, disabled: boolean, onClick: () => Promise<void>) => {
				const btn = row.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': label } });
				setIcon(btn, icon);
				btn.disabled = disabled;
				btn.addEventListener('click', asyncHandler(onClick));
			};
			button('arrow-up', t('chain.up'), i === 0, async () => {
				chain.steps = moveStep(chain.steps, i, -1);
				await this.save({ rerender: true });
			});
			button('arrow-down', t('chain.down'), i === chain.steps.length - 1, async () => {
				chain.steps = moveStep(chain.steps, i, 1);
				await this.save({ rerender: true });
			});
			button('x', t('chain.removeStep'), false, async () => {
				chain.steps.splice(i, 1);
				await this.save({ rerender: true });
			});
		});
		const addRow = stepsEl.createDiv({ cls: 'sbm-chain-add' });
		const addBtn = addRow.createEl('button');
		setIcon(addBtn.createSpan({ cls: 'sbm-chain-add-icon' }), 'plus');
		addBtn.createSpan({ text: t('chain.addStep') });
		const addStep = async (step: ChainStep) => {
			chain.steps.push(step);
			await this.save({ rerender: true });
		};
		addBtn.addEventListener('click', (evt) => {
			const menu = new Menu();
			for (const prompt of this.plugin.getPrompts().filter(p => p.enabled)) {
				menu.addItem(item => item.setTitle(`${t('chain.addAction')} : ${prompt.name}`).setIcon(prompt.icon || 'sparkles')
					.onClick(() => void addStep({ kind: 'action', promptId: prompt.id })));
			}
			menu.addSeparator();
			menu.addItem(item => item.setTitle(t('chain.addCommand')).setIcon('terminal-square').onClick(() => {
				new CommandPickerModal(this.plugin.app, t('chain.pickCommand'), cmd => void addStep({ kind: 'command', commandId: cmd.id, name: cmd.name })).open();
			}));
			menu.addItem(item => item.setTitle(t('chain.addMove')).setIcon('folder-input').onClick(async () => {
				const folder = await FolderPickerModal.ask(this.plugin.app, this.plugin, t('chain.pickFolder'));
				if (folder) await addStep({ kind: 'move', folder: folder.isRoot() ? '/' : folder.path });
			}));
			menu.addItem(item => item.setTitle(t('chain.addMoveAsk')).setIcon('folder-search').onClick(() => void addStep({ kind: 'move', folder: '' })));
			menu.showAtMouseEvent(evt);
		});

		/* Affichage */
		const display = this.section(details, t('prompts.where'), 'eye');
		new Setting(display).setName(t('prompts.contextMenu')).addToggle(tg => tg.setValue(chain.showInContextMenu).onChange(async v => {
			chain.showInContextMenu = v;
			await this.save();
		}));
		new Setting(display).setName(t('prompts.palette')).addToggle(tg => tg.setValue(chain.showInCommandPalette).onChange(async v => {
			chain.showInCommandPalette = v;
			await this.save({ commands: true });
		}));

		const footer = details.createDiv({ cls: 'sbm-prompt-actions-footer' });
		const run = footer.createEl('button', { cls: 'mod-cta', text: t('chain.run') });
		run.addEventListener('click', () => {
			const file = this.plugin.app.workspace.getActiveViewOfType(MarkdownView)?.file ?? this.plugin.app.workspace.getActiveFile();
			this.closeSettings();
			void runChain(this.plugin, chain, file);
		});
		const del = footer.createEl('button', { cls: 'mod-warning', text: t('chain.delete') });
		del.addEventListener('click', asyncHandler(async () => {
			const list = this.plugin.getChains();
			const idx = list.findIndex(c => c.id === chain.id);
			if (idx >= 0) list.splice(idx, 1);
			this.expandedChainIds.delete(chain.id);
			await this.save({ commands: true, rerender: true });
		}));
	}
}
