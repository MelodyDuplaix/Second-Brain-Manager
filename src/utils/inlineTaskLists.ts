/**
 * Marque les listes qui contiennent une carte de tâche insérée dans une réponse,
 * pour leur retirer puces et retrait en CSS (sans recourir à :has, coûteux).
 */
export function markInlineTaskLists(wrapper: HTMLElement): void {
	let el = wrapper.parentElement;
	while (el && !el.matches('.sbm-msg-text-content, .sbm-briefing-content-flow')) {
		if (el.tagName === 'UL' || el.tagName === 'OL') el.addClass('sbm-has-inline-tasks');
		el = el.parentElement;
	}
}
