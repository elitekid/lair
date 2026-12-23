/**
 * Core UI dictionary utilities avoid DOM and Node imports so renderer, main process, web and server bundles can share them.
 * Engine-facing text lives in src/shared/engine-text.ts.
 *
 * Usage
 *   const ko = defineKo({ 'common.cancel': 'Cancel', 'common.count': (p: { n: number }) => String(p.n), 'shell.hello': '{name}' });
 *   const en = defineEn(ko, { 'common.cancel': 'Cancel', 'common.count': (p: { n: number }) => `${p.n} ${p.n === 1 ? 'item' : 'items'}`, 'shell.hello': 'Hi {name}' });
 *   export const t = makeText(ko, en);   t('common.cancel'), t('common.count', { n: 3 }), t('shell.hello', { name: 'A' })
 * tsc enforces matching keys, function arguments and {placeholder} names across both languages. Put translation notes directly above entries.
 */

export type UiLanguage = 'ko' | 'en';
/** Language setting. 'system' uses OS language preferences or browser preferences on the web. */
export type UiLanguageSetting = 'system' | UiLanguage;
export const UI_LANGUAGES: readonly UiLanguage[] = ['ko', 'en'];
export const UI_LANGUAGE_SETTINGS: readonly UiLanguageSetting[] = ['system', 'ko', 'en'];
/** Show each language name in its own language without translation. */
export const UI_LANGUAGE_NATIVE_NAMES: Readonly<Record<UiLanguage, string>> = { ko: '한국어', en: 'English' };

export function isUiLanguageSetting(value: unknown): value is UiLanguageSetting {
  return typeof value === 'string' && (UI_LANGUAGE_SETTINGS as readonly string[]).includes(value);
}

/** Choose the first supported ko or en from app.getPreferredSystemLanguages or navigator.languages. Default to en. */
export function languageFromPreferred(preferred: readonly string[] | undefined): UiLanguage {
  for (const raw of preferred ?? []) {
    const lower = String(raw).trim().toLowerCase();
    for (const code of UI_LANGUAGES) if (lower === code || lower.startsWith(`${code}-`) || lower.startsWith(`${code}_`)) return code;
  }
  return 'en';
}

export function resolveUiLanguage(setting: UiLanguageSetting | undefined, preferred: readonly string[] | undefined): UiLanguage {
  return setting === 'ko' || setting === 'en' ? setting : languageFromPreferred(preferred);
}

// main.cjs and remote-guest.cjs load separate copies of this module in one process, as with secure-storage.ts.
// Share language state through one globalThis property per process. Renderer and web processes remain independent.
const LANGUAGE_KEY = Symbol.for('lair.uiLanguage');
const languageSlot = globalThis as unknown as Record<symbol, UiLanguage | undefined>;

/** Call once from the entry point before UI initialization. Any bundle can set the shared process state. */
export function setUiLanguage(language: UiLanguage): void { languageSlot[LANGUAGE_KEY] = language; }

/**
 * Current UI language. If unset by the entry point, read window.lair.uiLanguage from desktop preload or the web bridge.
 * Fall back to 'ko' to match untranslated server and tool messages. Translate at use time to avoid freezing strings during module initialization.
 */
export function uiLanguage(): UiLanguage {
  const current = languageSlot[LANGUAGE_KEY];
  if (current) return current;
  const bridged = (globalThis as { lair?: { uiLanguage?: unknown } }).lair?.uiLanguage;
  return bridged === 'en' || bridged === 'ko' ? bridged : 'ko';
}

/** Locale for Intl and toLocale*. */
export function uiLocale(language: UiLanguage = uiLanguage()): 'ko-KR' | 'en-US' {
  return language === 'en' ? 'en-US' : 'ko-KR';
}

// Dictionary types

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MessageFunction = (params: any) => string;
export type Message = string | MessageFunction;
export type Messages = Record<string, Message>;

/** Named {placeholders} in a string value. */
export type Holes<S extends string> = S extends `${string}{${infer Name}}${infer Rest}` ? Name | Holes<Rest> : never;

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** Match each Korean entry with an English function accepting the same argument tuple or a string with the same {placeholders}. */
type MatchEntry<K, E> =
  K extends (...args: infer KA) => string
    ? E extends (...args: infer EA) => string ? (Same<KA, EA> extends true ? E : never) : never
    : K extends string
      ? E extends string ? (Same<Holes<K>, Holes<E>> extends true ? E : never) : never
      : never;

/** defineEn requires matching keys (extra keys become never) and MatchEntry for each value. */
export type Translation<K extends Messages, E> =
  { [Key in keyof K]: Key extends keyof E ? MatchEntry<K[Key], E[Key]> : K[Key] }
  & { [Key in Exclude<keyof E, keyof K>]: never };

/** Keep literal types in the Korean source dictionary to check {placeholder} names. */
export function defineKo<const K extends Messages>(messages: K): K { return messages; }

/** tsc rejects English entries with mismatched keys, arguments or {placeholders}. */
export function defineEn<K extends Messages, const E extends Messages>(_ko: K, messages: E & Translation<K, E>): E { return messages; }

/** Pass the function's arguments, an object keyed by string placeholders or no arguments for plain text. */
export type ArgsOf<V> =
  V extends (params: infer P) => string ? (V extends () => string ? [] : [P])
    : V extends string ? ([Holes<V>] extends [never] ? [] : [Record<Holes<V>, string | number>])
      : never;

function fill(template: string, params: Record<string, unknown> | undefined): string {
  if (!params) return template;
  return template.replace(/\{([^{}]+)\}/g, (whole, name: string) => (name in params ? String(params[name]) : whole));
}

export interface TextFunction<K extends Messages> {
  <Key extends keyof K & string>(key: Key, ...args: ArgsOf<K[Key]>): string;
  /** Runtime keys such as HTML data-i18n. Return only argument-free strings and use undefined for unknown keys or those requiring arguments. */
  plain(key: string): string | undefined;
  has(key: string): boolean;
  keys(): readonly string[];
  /** Render in a specific language independently of the UI, e.g. for the Korean field in wire text. */
  in<Key extends keyof K & string>(language: UiLanguage, key: Key, ...args: ArgsOf<K[Key]>): string;
}

/** Build t() from a pair of domain dictionaries. Read the current language on each call. */
export function makeText<K extends Messages, E extends Messages>(ko: K, en: E): TextFunction<K> {
  const pick = (key: string, language: UiLanguage = uiLanguage()): Message | undefined => {
    const table = (language === 'en' ? en : ko) as Messages;
    return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : (ko as Messages)[key];
  };
  const render = (language: UiLanguage | undefined, key: string, params?: Record<string, unknown>) => {
    const value = pick(key, language);
    if (value === undefined) return key;
    return typeof value === 'function' ? value(params) : fill(value, params);
  };
  const t = ((key: string, params?: Record<string, unknown>) => render(undefined, key, params)) as unknown as TextFunction<K>;
  t.in = ((language: UiLanguage, key: string, params?: Record<string, unknown>) => render(language, key, params)) as TextFunction<K>['in'];
  t.plain = key => {
    const value = pick(key);
    return typeof value === 'string' && !/\{[^{}]+\}/.test(value) ? value : undefined;
  };
  t.has = key => Object.prototype.hasOwnProperty.call(ko, key);
  t.keys = () => Object.keys(ko);
  return t;
}

/**
 * Choose singular for 1 and plural otherwise ("1 file", "2 files"). Accept numbers and numeric strings ("1"). Unreadable counts use plural.
 * Use in defineEn entry functions for English's two plural forms. This pure text helper can live in shared code.
 */
export function pluralEn(count: number | string, one: string, many: string): string {
  return Number(count) === 1 ? one : many;
}

/** Final consonants determine Korean particles. Codex, Claude and production Lair end in vowels in Korean, while Grok ends in a consonant. */
const FINAL_CONSONANT = new Set(['Grok']);

/** Append the appropriate particle to an engine name. For subject particles, Grok takes i and Codex takes ga. */
export function withJosa(label: string, pair: '은/는' | '이/가' | '을/를' | '과/와' | '으로/로'): string {
  const [consonant, vowel] = pair.split('/');
  return label + (FINAL_CONSONANT.has(label) ? consonant : vowel);
}

/** Choose a particle by the last syllable's final consonant. Treat non-Hangul endings as vowel endings. The Korean phrase for branch work takes i. */
export function withBatchim(text: string, pair: '은/는' | '이/가' | '을/를' | '과/와' | '으로/로'): string {
  const [consonant, vowel] = pair.split('/');
  const code = text.trim().charCodeAt(text.trim().length - 1);
  const batchim = code >= 0xac00 && code <= 0xd7a3 ? (code - 0xac00) % 28 : 0;
  // For euro/ro, a final rieul (8) also takes ro, as in Seoul-ro.
  return text + (batchim !== 0 && !(pair === '으로/로' && batchim === 8) ? consonant : vowel);
}
