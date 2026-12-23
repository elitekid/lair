// Render UI command failures stored as WireText keys and arguments in the current app language using existing UI dictionaries.
// Keep the prefix mapping here. Handlers pass keys to fail() and app-action-lines.ts uses the same mapping for past actions.
import { t as actionText } from '../shared/i18n/app-actions.js';
import { t as browserText } from '../shared/i18n/browser.js';
import { t as keyboardText } from '../shared/i18n/keyboard.js';
import { t as settingsText } from '../shared/i18n/settings.js';
import { uiLanguage, type UiLanguage } from '../shared/i18n/core.js';
import type { WireText } from '../shared/i18n/wire.js';

type Params = Record<string, string | number>;
interface Catalog { raw: { keys(): readonly string[]; in(language: UiLanguage, key: string, params?: Params): string }; has(key: string): boolean; render(key: string, params?: Params, language?: UiLanguage): string }
const catalog = (text: unknown): Catalog => {
  const fn = text as ((key: string, params?: Params) => string) & { has(key: string): boolean; in(language: UiLanguage, key: string, params?: Params): string };
  return { raw: fn as unknown as Catalog['raw'], has: key => fn.has(key), render: (key, params, language) => (language ? fn.in(language, key, params) : fn(key, params)) };
};
const CATALOGS: readonly (readonly [string, Catalog])[] = [
  ['appActions.screen.', catalog(actionText)],
  ['browser.', catalog(browserText)],
  ['keyboard.', catalog(keyboardText)],
  ['settings.themeAi.', catalog(settingsText)],
  ['settings.themeList.', catalog(settingsText)],
];

/** Store reasons in Korean and English argument fields (name and nameEn). English uses nameEn. Legacy entries with only name remain readable. */
export const bilingual = (name: string, make: (language: UiLanguage) => string): Record<string, string> => ({ [name]: make('ko'), [`${name}En`]: make('en') });

function languageParams(params: Params | undefined, language: UiLanguage): Params | undefined {
  if (!params || language !== 'en') return params;
  const picked = { ...params };
  for (const name of Object.keys(params)) if (name.endsWith('En') && name.length > 2 && typeof params[name] === 'string') picked[name.slice(0, -2)] = params[name];
  return picked;
}

/** scripts/phone-wire-text.mjs reads the dictionaries mapped above and keys with bilingual name and nameEn arguments for mobile. */
export const keyedTables = { catalogs: CATALOGS, bilingual: {
  'settings.themeAi.rejectedAll': ['rejected'], 'settings.themeAi.partial': ['rejected'], 'settings.themeAi.failedRejected': ['reason', 'rejected'], 'browser.vault.failed': ['reason'],
  ...Object.fromEntries(['failed', 'openFailed', 'updateFailed', 'browserFailed', 'langFailed', 'terminalStartFailed', 'terminalCreateFailedReason'].map(name => [`appActions.screen.${name}`, ['reason']])),
} as Readonly<Record<string, readonly string[]>> };

/** Render in the current or specified language. Return undefined for unknown keys or missing arguments so callers can use stored text. */
export function keyedText(value: WireText | undefined, language?: UiLanguage): string | undefined {
  if (!value) return undefined;
  for (const [prefix, text] of CATALOGS) {
    if (!value.key.startsWith(prefix) || !text.has(value.key)) continue;
    try { return text.render(value.key, languageParams(value.args as Params | undefined, language ?? uiLanguage()), language); } catch { return undefined; }
  }
  return undefined;
}

/** Build a key and argument value. Omit args when empty. */
export const keyed = (key: string, params?: Params): WireText => (params && Object.keys(params).length ? { key, args: { ...params } } : { key });
