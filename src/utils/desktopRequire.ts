/**
 * Charge un module Node sur ordinateur (Electron). Les modules Node n'existent pas sur mobile :
 * n'appeler que derrière Platform.isDesktop, et prévoir l'échec.
 */
export function desktopRequire<T>(name: string): T {
	const host = typeof window === 'undefined' ? undefined : window as unknown as { require?: (module: string) => unknown };
	const load = host?.require;
	if (typeof load !== 'function') throw new Error(`Node module "${name}" is not available here`);
	return load(name) as T;
}
