// @ts-check
import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";
import { DEFAULT_BRANDS } from "eslint-plugin-obsidianmd/dist/lib/rules/ui/brands.js";

// Noms propres de l'interface anglaise, à garder tels quels
const BRANDS = [
	...DEFAULT_BRANDS,
	"Google Calendar", "Google Cloud", "Second Brain", "Second Brain Manager", "Eisenhower",
	"Whisper", "Whisper Base", "Whisper Tiny", "Whisper Small", "WebAssembly", "Web Speech API",
	"LM Studio", "Ollama", "Unsloth", "Unsloth Studio", "OpenRouter", "Infomaniak", "Infomaniak AI Services", "Qwen", "Mistral", "Apertus",
	"Templater", "Dataview", "QuickAdd", "DeepSeek", "TaskMatrix", "Focus First",
];

// Mots dont la casse dépend du contexte (nom du plugin Tasks, noms de modèles, vues Day/Week…)
const IGNORE_WORDS = [
	"Tasks", "Flash", "Pro", "Sonnet", "Llama", "Kimi", "R1", "Small", "Large", "Ministral", "Swiss",
	"Platform", "Tools", "Studio", "Day", "Week", "Filters", "Alex", "Sam", "Sophie", "Desktop", "Web", "K2.6",
];

export default defineConfig([
	globalIgnores(["node_modules", "main.js", "esbuild.config.mjs", "vitest.config.mjs", "version-bump.mjs", "coverage"]),
	...obsidianmd.configs.recommendedWithLocalesEn,
	{
		languageOptions: {
			parserOptions: {
				projectService: {
					allowDefaultProject: ["eslint.config.mjs"],
				},
			},
		},
		rules: {
			"obsidianmd/ui/sentence-case": ["warn", { enforceCamelCaseLower: false, brands: BRANDS, ignoreWords: IGNORE_WORDS, ignoreRegex: ["^\\d\\d - "] }],
		},
	},
	{
		files: ["src/i18n/locales/en.ts"],
		rules: {
			// Les fragments en minuscules sont insérés au milieu d'une phrase ({verb}, {when}…)
			"obsidianmd/ui/sentence-case-locale-module": ["warn", {
				brands: BRANDS,
				acronyms: ["Q1", "Q2", "Q3", "Q4"],
				ignoreWords: IGNORE_WORDS,
				// Fragments insérés en milieu de phrase, exemples et extraits de syntaxe
				ignoreRegex: ["^[a-z ,(|]", "^E\\.g\\. ", "e\\.g\\.", "“", "\\n", "/1/ai", "\\([A-Z]\\)$", "^Mo,", "^Tokens:", "^Alex,", "#q1", "#due/", "\\[\\[", "^[A-Z]\\w+/[A-Z]", "00 - ", "^Q[1-4] · ", "^[A-Z](,[A-Z])+$"],
			}],
		},
	},
	{
		// Tests : doublures partielles d'Obsidian, données volontairement incomplètes ou invalides
		files: ["tests/**/*.ts"],
		rules: {
			"@typescript-eslint/no-explicit-any": "off",
			"@typescript-eslint/no-unsafe-member-access": "off",
			"@typescript-eslint/no-unsafe-argument": "off",
			"@typescript-eslint/no-unsafe-assignment": "off",
			"@typescript-eslint/no-unsafe-call": "off",
			"@typescript-eslint/no-unsafe-return": "off",
			"@typescript-eslint/unbound-method": "off",
			"@typescript-eslint/no-base-to-string": "off",
			"@typescript-eslint/no-restricted-imports": "off",
			"import/no-extraneous-dependencies": "off",
			"obsidianmd/ui/sentence-case": "off",
		},
	},
]);
