/**
 * Gestionnaire d'événement asynchrone pour un emplacement qui attend une fonction sans retour
 * (clic, saisie, menu) : l'erreur éventuelle est journalisée au lieu d'être perdue.
 */
export function asyncHandler<A extends unknown[]>(fn: (...args: A) => Promise<unknown> | unknown): (...args: A) => void {
	return (...args: A) => {
		try {
			const result = fn(...args);
			if (result instanceof Promise) {
				result.catch((err: unknown) => console.error('[Second Brain Manager]', err));
			}
		} catch (err) {
			console.error('[Second Brain Manager]', err);
		}
	};
}
