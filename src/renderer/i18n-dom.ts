// Localize static HTML in the current UI language.
// Source HTML contains only argument-free keys. Replace build-time Korean defaults with current translations.
import { uiLanguage } from '../shared/i18n/core.js';
import { t as mcpSkillsText } from '../shared/i18n/mcp-skills.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { t as appActionsText } from '../shared/i18n/app-actions.js';
import { t as panesText } from '../shared/i18n/panes.js';
import { t as browserText } from '../shared/i18n/browser.js';
import { t as keyboardText } from '../shared/i18n/keyboard.js';

/** Map key prefixes to domain dictionaries. Add one entry per new domain. */
const AREAS: ReadonlyArray<readonly [prefix: string, plain: (key: string) => string | undefined]> = [
  ['shell.', key => shellText.plain(key)],
  ['mcpSkills.', key => mcpSkillsText.plain(key)],
  ['appActions.', key => appActionsText.plain(key)],
  ['panes.', key => panesText.plain(key)],
  ['browser.', key => browserText.plain(key)],
  ['keyboard.', key => keyboardText.plain(key)],
];

/** Resolve static keys in the current language or return undefined. scripts/i18n-check.mjs checks runtime coverage with this function. */
export function staticText(key: string): string | undefined {
  for (const [prefix, plain] of AREAS) if (key.startsWith(prefix)) return plain(key);
  return undefined;
}

/** Map attributes to destinations. data-i18n writes textContent. */
const TARGETS: ReadonlyArray<readonly [attr: string, apply: (el: HTMLElement, value: string) => void]> = [
  ['data-i18n', (el, value) => { el.textContent = value; }],
  ['data-i18n-title', (el, value) => { el.title = value; }],
  ['data-i18n-placeholder', (el, value) => { el.setAttribute('placeholder', value); }],
  ['data-i18n-aria-label', (el, value) => { el.setAttribute('aria-label', value); }],
  // wireSettingsView in settings-view.ts selects the description appropriate to the window.
  ['data-i18n-desc-local', (el, value) => { el.dataset.descLocal = value; }],
  ['data-i18n-desc-remote', (el, value) => { el.dataset.descRemote = value; }],
];

/** Apply current translations to data-i18n attributes. Leave unknown keys at their build-time defaults. */
export function applyStaticText(root: ParentNode = document): void {
  for (const [attr, apply] of TARGETS) {
    for (const el of Array.from(root.querySelectorAll<HTMLElement>(`[${attr}]`))) {
      const value = staticText(el.getAttribute(attr) ?? '');
      if (value !== undefined) apply(el, value);
    }
  }
}

/** Allow first paint after localization. CSS reveals the page after three seconds even if the script fails. */
export function finishLanguageBoot(): void {
  document.documentElement.lang = uiLanguage();
  document.documentElement.removeAttribute('data-i18n-pending');
}
