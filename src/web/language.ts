/**
 * Shared UI language selection for web login, shared views and the workspace bridge.
 * Use this browser's localStorage value for 'lair.uiLanguage' if ko or en, otherwise use navigator.languages.
 * Resolve static HTML data-i18n attributes here. The workspace uses the renderer's i18n-dom.ts.
 */
import { isUiLanguageSetting, resolveUiLanguage, setUiLanguage, type UiLanguage, type UiLanguageSetting } from '../shared/i18n/core';
import { t as webText } from '../shared/i18n/web';

/** Browser-local UI language key. Fall back to navigator.languages when absent. */
export const UI_LANGUAGE_KEY = 'lair.uiLanguage';

export function storedUiLanguageSetting(): UiLanguageSetting {
  try { const value = localStorage.getItem(UI_LANGUAGE_KEY); if (isUiLanguageSetting(value)) return value; } catch { /* Storage blocked. */ }
  return 'system';
}

/** Call first at startup to select the UI language, set <html lang> and return the selection. */
export function bootWebLanguage(): UiLanguage {
  const language = resolveUiLanguage(storedUiLanguageSetting(), navigator.languages);
  setUiLanguage(language);
  document.documentElement.lang = language;
  return language;
}

const TARGETS: ReadonlyArray<readonly [attr: string, apply: (el: HTMLElement, value: string) => void]> = [
  ['data-i18n', (el, value) => { el.textContent = value; }],
  ['data-i18n-title', (el, value) => { el.title = value; }],
  ['data-i18n-placeholder', (el, value) => { el.setAttribute('placeholder', value); }],
  ['data-i18n-aria-label', (el, value) => { el.setAttribute('aria-label', value); }],
];

/** Translate a static HTML key or return undefined. scripts/i18n-check.mjs uses this to identify keys translated at runtime. */
export function webStaticText(key: string): string | undefined {
  return webText.plain(key);
}

/** Localize data-i18n attributes. Leave the build's Korean text intact for unknown keys. */
export function applyWebStaticText(root: ParentNode = document): void {
  for (const [attr, apply] of TARGETS) {
    for (const el of Array.from(root.querySelectorAll<HTMLElement>(`[${attr}]`))) {
      const value = webStaticText(el.getAttribute(attr) ?? '');
      if (value !== undefined) apply(el, value);
    }
  }
}

/** Reveal the page after localization. CSS falls back to showing it after 3s if scripts fail (app.css and share.css). */
export function finishWebLanguageBoot(): void {
  document.documentElement.removeAttribute('data-i18n-pending');
}
