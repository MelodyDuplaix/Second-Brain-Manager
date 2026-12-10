import { getLanguage } from 'obsidian';
import en from './locales/en';
import fr from './locales/fr';

export type TranslationKey = keyof typeof en;
export type Locale = 'en' | 'fr';
type Vars = Record<string, string | number>;

const TABLES: Record<Locale, Record<TranslationKey, string>> = { en, fr };

let cached: Locale | null = null;
let rules: { locale: Locale; rules: Intl.PluralRules } | null = null;

/** Règle de pluriel de la langue de l'interface (en français, 0 et 1 sont au singulier). */
function pluralRules(): Intl.PluralRules {
	const current = locale();
	if (!rules || rules.locale !== current) rules = { locale: current, rules: new Intl.PluralRules(current) };
	return rules.rules;
}

/** Langue de l'interface : celle d'Obsidian si elle est traduite, l'anglais sinon. */
export function locale(): Locale {
	if (cached) return cached;
	let lang = 'en';
	try {
		lang = (getLanguage() || 'en').toLowerCase();
	} catch {
		// Obsidian < 1.8.7 : anglais
	}
	cached = lang.startsWith('fr') ? 'fr' : 'en';
	return cached;
}

/** Force la langue (tests). `null` revient à la détection. */
export function setLocale(value: Locale | null): void {
	cached = value;
}

/** Code de langue pour les formats de date et de nombre (`toLocaleDateString`, `Intl`). */
export function dateLocale(): string {
	return locale() === 'fr' ? 'fr-FR' : 'en-US';
}

/** Texte traduit ; `{nom}` est remplacé par `vars.nom`. */
export function t(key: TranslationKey, vars?: Vars): string {
	const text = TABLES[locale()][key] ?? en[key] ?? key;
	if (!vars) return text;
	// `{nom}` : valeur ; `{nom|singulier|pluriel}` : forme choisie selon la règle de pluriel de la langue
	return text.replace(/\{(\w+)(?:\|([^|{}]*)\|([^|{}]*))?\}/g, (match, name: string, one?: string, other?: string) => {
		if (!(name in vars)) return match;
		if (one === undefined || other === undefined) return String(vars[name]);
		return pluralRules().select(Number(vars[name])) === 'one' ? one : other;
	});
}

/**
 * Texte par défaut resté tel quel ? Vrai si `value` est le texte de `key` dans l'une des langues.
 * Sert à faire suivre la langue d'Obsidian aux réglages par défaut que l'utilisateur n'a pas modifiés.
 */
export function isDefaultText(key: TranslationKey, value: string | undefined): boolean {
	return value !== undefined && (Object.keys(TABLES) as Locale[]).some(loc => TABLES[loc][key] === value);
}

/** Nom de la langue de l'interface, pour demander au modèle de répondre dans cette langue. */
export function languageName(): string {
	return locale() === 'fr' ? 'français' : 'English';
}

/** Nom du jour de la semaine dans la langue de l'interface, en minuscules (0 = dimanche). */
export function weekdayName(day: number): string {
	// Le 7 janvier 2024 était un dimanche
	return new Date(2024, 0, 7 + (((day % 7) + 7) % 7)).toLocaleDateString(dateLocale(), { weekday: 'long' }).toLowerCase();
}
