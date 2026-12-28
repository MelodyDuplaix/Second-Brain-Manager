import { t } from '../i18n';
import { App, Menu, Modal, Notice, setIcon } from 'obsidian';
import type SecondBrainPlugin from '../main';
import { BRIEFING_LENGTHS, BRIEFING_TONES, BriefingLength, BriefingTone } from '../models/briefingPreferences';

/* ==========================================================================
   Barre « Adapter les prochains briefings » : sous un briefing ou une revue,
   l'utilisateur règle la longueur, le ton ou ajoute une consigne en un clic.
   ========================================================================== */

export type BriefingKind = 'morning' | 'evening';

const LENGTH_ORDER: BriefingLength[] = ['court', 'normal', 'detaille'];

/** Longueur voisine dans le sens demandé (reste en butée aux extrémités). */
export function adjustLength(current: BriefingLength, direction: 'shorter' | 'longer'): BriefingLength {
	const i = Math.max(0, LENGTH_ORDER.indexOf(current));
	const next = direction === 'shorter' ? Math.max(0, i - 1) : Math.min(LENGTH_ORDER.length - 1, i + 1);
	return LENGTH_ORDER[next];
}

/** Ajoute une consigne en fin de liste, sous forme de puce, sans doublon. */
export function appendInstruction(existing: string, instruction: string): string {
	const text = instruction.trim().replace(/^[-*•]\s*/, '');
	if (!text) return existing;
	const lines = (existing || '').split(/\r?\n/);
	const already = lines.some(l => l.replace(/^\s*[-*•]\s*/, '').trim().toLowerCase() === text.toLowerCase());
	if (already) return existing;
	const base = (existing || '').trimEnd();
	return base ? `${base}\n- ${text}` : `- ${text}`;
}

class InstructionModal extends Modal {
	constructor(app: App, private kind: BriefingKind, private onSubmit: (text: string) => void) {
		super(app);
		this.modalEl.addClass('sbm-modal');
	}

	onOpen(): void {
		const { contentEl } = this;
		this.setTitle(this.kind === 'morning' ? t('tune.titleMorning') : t('tune.titleEvening'));
		contentEl.createEl('p', {
			cls: 'setting-item-description',
			text: t('tune.desc')
		});
		const input = contentEl.createEl('textarea', {
			cls: 'sbm-briefing-pref-textarea',
			attr: { placeholder: this.kind === 'morning' ? t('tune.phMorning') : t('tune.phEvening') }
		});
		input.rows = 3;
		const buttons = contentEl.createDiv({ cls: 'modal-button-container' });
		const submit = () => {
			const value = input.value.trim();
			if (!value) return;
			this.onSubmit(value);
			this.close();
		};
		buttons.createEl('button', { cls: 'mod-cta', text: t('common.add') }).addEventListener('click', submit);
		buttons.createEl('button', { text: t('common.cancel') }).addEventListener('click', () => this.close());
		input.addEventListener('keydown', (e: KeyboardEvent) => {
			if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
				e.preventDefault();
				submit();
			}
		});
		window.setTimeout(() => input.focus(), 0);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/**
 * Affiche la barre de réglage rapide. `regenerate` relance le briefing avec les nouveaux réglages.
 */
export function renderBriefingTuneBar(
	parent: HTMLElement,
	plugin: SecondBrainPlugin,
	kind: BriefingKind,
	regenerate: () => void
): HTMLElement {
	const bar = parent.createDiv({ cls: 'sbm-briefing-tune-bar' });

	const confirm = async (message: string) => {
		await plugin.saveSettings();
		const fragment = createFragment();
		fragment.createSpan({ text: `${message} ` });
		const again = fragment.createEl('button', { cls: 'mod-cta', text: t('tune.regenerate') });
		const notice = new Notice(fragment, 8000);
		again.addEventListener('click', () => {
			notice.hide();
			regenerate();
		});
		draw();
	};

	const draw = () => {
		bar.empty();
		const prefs = plugin.settings.briefingPrefs;
		bar.createSpan({ cls: 'sbm-briefing-tune-label', text: t('tune.next') });

		const button = (label: string, icon: string, title: string, onClick: (e: MouseEvent) => void, disabled = false) => {
			const btn = bar.createEl('button', { cls: 'sbm-briefing-tune-btn' });
			setIcon(btn.createSpan({ cls: 'sbm-briefing-tune-icon' }), icon);
			btn.createSpan({ text: label });
			btn.title = title;
			btn.disabled = disabled;
			btn.addEventListener('click', onClick);
			return btn;
		};

		button(t('tune.shorter'), 'minus', t('tune.currentLength', { name: BRIEFING_LENGTHS[prefs.length].name }), () => {
			prefs.length = adjustLength(prefs.length, 'shorter');
			void confirm(t('tune.length', { name: BRIEFING_LENGTHS[prefs.length].name.toLowerCase() }));
		}, prefs.length === 'court');

		button(t('tune.longer'), 'plus', t('tune.currentLength', { name: BRIEFING_LENGTHS[prefs.length].name }), () => {
			prefs.length = adjustLength(prefs.length, 'longer');
			void confirm(t('tune.length', { name: BRIEFING_LENGTHS[prefs.length].name.toLowerCase() }));
		}, prefs.length === 'detaille');

		button(t('tune.tone', { name: BRIEFING_TONES[prefs.tone].name }), 'message-square', t('tune.toneHelp'), (e) => {
			const menu = new Menu();
			for (const [id, tone] of Object.entries(BRIEFING_TONES) as Array<[BriefingTone, { name: string }]>) {
				menu.addItem(item => item
					.setTitle(tone.name)
					.setChecked(prefs.tone === id)
					.onClick(() => {
						if (prefs.tone === id) return;
						prefs.tone = id;
						void confirm(t('tune.toneSet', { name: tone.name.toLowerCase() }));
					}));
			}
			menu.showAtMouseEvent(e);
		});

		button(t('tune.addInstruction'), 'message-square-plus', t('tune.addInstructionHelp'), () => {
			new InstructionModal(plugin.app, kind, (text) => {
				if (kind === 'morning') prefs.morningInstructions = appendInstruction(prefs.morningInstructions, text);
				else prefs.eveningInstructions = appendInstruction(prefs.eveningInstructions, text);
				void confirm(t('tune.saved'));
			}).open();
		});

		const settingsBtn = bar.createEl('button', { cls: 'sbm-briefing-tune-btn clickable-icon', attr: { 'aria-label': t('tune.settings') } });
		setIcon(settingsBtn, 'settings');
		settingsBtn.addEventListener('click', () => {
			const setting = (plugin.app as unknown as { setting?: { open: () => void; openTabById: (id: string) => void } }).setting;
			if (!setting) return;
			setting.open();
			setting.openTabById(plugin.manifest.id);
		});
	};

	draw();
	return bar;
}
