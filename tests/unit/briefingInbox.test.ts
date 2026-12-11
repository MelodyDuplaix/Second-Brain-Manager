import { describe, it, expect } from 'vitest';
import { InboxNote, inboxAction, inboxCreated, inboxKind, inboxLink, inboxSource, selectInboxNotes } from '../../src/services/briefingInbox';
import { buildDayPlan, planToMarkdown } from '../../src/services/briefingPlan';
import { BriefingVaultData } from '../../src/services/morningBriefingService';
import { DEFAULT_BRIEFING_PREFERENCES, normalizeBriefingPreferences } from '../../src/models/briefingPreferences';

const TODAY = '2026-12-11';

describe('Nature des notes de la boîte', () => {
	it('reconnaît vidéo, post, page enregistrée, document, idée et note', () => {
		expect(inboxKind({ name: 'Youtube - Agent Orchestration', extension: 'md', content: '' })).toBe('video');
		expect(inboxKind({ name: 'Recette', extension: 'md', content: 'source: https://youtu.be/abc' })).toBe('video');
		expect(inboxKind({ name: 'instagram.com 2026-12-09 22-37-13', extension: 'md', content: '' })).toBe('social');
		expect(inboxKind({ name: 'Spice level', extension: 'md', content: '---\nsource: https://www.reddit.com/r/x\n---\nTexte' })).toBe('social');
		expect(inboxKind({ name: 'Article', extension: 'md', content: 'Lu sur https://example.org/page' })).toBe('link');
		expect(inboxKind({ name: 'Boite a outils', extension: 'pdf' })).toBe('document');
		expect(inboxKind({ name: 'Idée', extension: 'md', content: '---\ntags: [idee]\n---\nUn jeu de gestion avec des chevaux' })).toBe('idea');
		expect(inboxKind({ name: 'Réflexion', extension: 'md', content: 'mot '.repeat(60) })).toBe('note');
	});

	it('prend la date de la note, sinon celle du fichier', () => {
		expect(inboxCreated('---\njour: 2026-12-06\n---\nTexte', '2026-12-10')).toBe('2026-12-06');
		expect(inboxCreated('Pas de propriétés', '2026-12-10')).toBe('2026-12-10');
		expect(inboxCreated(undefined, '2026-12-10')).toBe('2026-12-10');
	});

	it('propose une action selon la nature, et de trancher au-delà d’un mois', () => {
		expect(inboxAction('video', 3)).toBe('watch');
		expect(inboxAction('social', 3)).toBe('skim');
		expect(inboxAction('document', 3)).toBe('read');
		expect(inboxAction('idea', 3)).toBe('complete');
		expect(inboxAction('note', 3)).toBe('review');
		expect(inboxAction('video', 30)).toBe('keepOrDelete');
	});

	it('lie un PDF avec son extension', () => {
		expect(inboxLink({ path: '2 Inbox/Idée.md', name: 'Idée' })).toBe('[[Idée]]');
		expect(inboxLink({ path: '2 Inbox/Boite.pdf', name: 'Boite' })).toBe('[[Boite.pdf]]');
	});
});

const note = (name: string, created: string, extra: Partial<InboxNote> = {}): InboxNote => ({
	path: `2 Inbox/${name}.md`, name, created, kind: 'note', ...extra
});

describe('Notes à traiter ce matin', () => {
	const notes = [
		note('Récente', '2026-12-10'),
		note('Ancienne', '2026-10-01', { kind: 'video' }),
		note('Moyenne', '2026-12-01', { kind: 'social' }),
		note('Mise de côté', '2026-09-01')
	];

	it('les plus anciennes d’abord, sans celles mises de côté', () => {
		const { items, total } = selectInboxNotes(notes, TODAY, new Set(['note:2 Inbox/Mise de côté.md']), 2);
		expect(total).toBe(3);
		expect(items.map(n => n.name)).toEqual(['Ancienne', 'Moyenne']);
		expect(items[0]).toMatchObject({ ageDays: 71, action: 'keepOrDelete' });
		expect(items[1]).toMatchObject({ ageDays: 10, action: 'skim' });
	});

	const data = (over: Partial<BriefingVaultData> = {}): BriefingVaultData => ({
		dateStr: TODAY, formattedDate: 'Vendredi 11 décembre 2026', energy: 6, modeText: '',
		overdueTasks: [], todayTasks: [], priorityTasks: [], inboxTasks: [], projectTasks: [], projects: [], contacts: [],
		inboxNotes: notes,
		...over
	});
	const process = normalizeBriefingPreferences({ ...DEFAULT_BRIEFING_PREFERENCES, inboxMode: 'process' });

	it('trois cartes en mode « traiter », une seule les jours de faible énergie, aucune sinon', () => {
		expect(buildDayPlan(data({ prefs: process })).inbox).toHaveLength(3);
		expect(buildDayPlan(data({ prefs: process, energy: 3 })).inbox).toHaveLength(1);
		expect(buildDayPlan(data({ prefs: { ...process, inboxMode: 'file' } })).inbox).toHaveLength(0);
	});

	it('les écrit dans la note du jour avec l’action proposée', () => {
		const plan = buildDayPlan(data({ prefs: process, energy: 3 }));
		expect(planToMarkdown(plan, '', TODAY)).toContain('### À traiter\n- [[Mise de côté]] : Encore utile ? Garder l’idée, ou la supprimer');
	});
});

describe('Textes des cartes « À traiter »', () => {
	it('donnent le nombre, pas seulement le mot', async () => {
		const { t } = await import('../../src/i18n');
		expect(t('plan.inboxHint', { count: 9 })).toBe('9 notes dans la boîte, les plus anciennes d’abord');
		expect(t('plan.inboxAge', { count: 1 })).toBe('là depuis 1 jour');
	});
});

describe('Lien d’origine d’une note', () => {
	it('prend la propriété source, sinon le premier lien', () => {
		expect(inboxSource('---\nnature: note\nsource: https://www.instagram.com/share/_sI7ErOhH\n---\n<iframe src="https://x.org/a">')).toBe('https://www.instagram.com/share/_sI7ErOhH');
		expect(inboxSource('Vu sur https://example.org/page, à lire')).toBe('https://example.org/page');
		expect(inboxSource('Pas de lien')).toBeUndefined();
	});
});
