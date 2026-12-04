import { describe, it, expect } from 'vitest';
import { isTaskMatch, normalizeTaskText } from '../../src/views/chatTaskMatch';

describe('Rapprochement réponse du chat ↔ tâche du coffre', () => {
	it('nettoie numéro, case, lien, tag et date', () => {
		expect(normalizeTaskText('4. - [ ] Envoyer le devis à [[Marc Dupont|Marc]] #tm/q1 📅 2026-12-05')).toBe('envoyer le devis à marc');
	});

	describe('comparaison à tout le coffre (stricte)', () => {
		it('ne confond plus une ligne courte avec une tâche qui la contient', () => {
			expect(isTaskMatch('Idée D', 'Idée d\'article sur la productivité douce')).toBe(false);
			expect(isTaskMatch('4. Idée D', 'Idée d\'article sur la productivité douce')).toBe(false);
			expect(isTaskMatch('Budget', 'Préparer le budget 2027 avec Marc')).toBe(false);
		});

		it('ne confond pas deux tâches qui partagent un seul mot', () => {
			expect(isTaskMatch('Préparer la réunion', 'Préparer le pitch investisseurs')).toBe(false);
		});

		it('reconnaît la même tâche, citée avec ses métadonnées ou entre guillemets', () => {
			expect(isTaskMatch('- [ ] Envoyer le devis à Marc 📅 2026-12-05', 'Envoyer le devis à [[Marc]]')).toBe(true);
			expect(isTaskMatch('« Écrire le rapport annuel » (échéance vendredi)', 'Écrire le rapport annuel')).toBe(true);
			expect(isTaskMatch('Appeler', 'Appeler')).toBe(true);
		});

		it('reconnaît une tâche citée sans le lien qu\'elle porte dans le coffre', () => {
			const title = 'Idée d\'article sur la productivité douce [[Idées vrac]]';
			expect(isTaskMatch('Idée d\'article sur la productivité douce (en retard)', title)).toBe(true);
			expect(isTaskMatch('4. Idée D', title)).toBe(false);
		});

		it('refuse une phrase qui ajoute trop de mots à la tâche', () => {
			expect(isTaskMatch('Pensez à écrire le rapport, relire les chiffres et prévenir toute l\'équipe marketing', 'Écrire le rapport')).toBe(false);
		});
	});

	describe('tâches renvoyées par l\'assistant (tolérant)', () => {
		it('accepte une reformulation proche', () => {
			expect(isTaskMatch('Il faut envoyer le devis à Marc avant vendredi', 'Envoyer devis Marc', 'attached')).toBe(true);
		});

		it('n\'accepte une inclusion que sur des mots entiers', () => {
			expect(isTaskMatch('Idée D', 'Idée d\'article sur la productivité douce', 'attached')).toBe(false);
		});
	});
});
