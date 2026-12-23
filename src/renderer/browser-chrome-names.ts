// Build the display name of a browser connected via the Chrome extension from its reported name and server-assigned browserId.
import { t } from '../shared/i18n/browser.js';

const NAMES = new Map<string, string>([
  ['chrome', 'Chrome'],
  ['edge', 'Edge'],
  ['brave', 'Brave'],
  ['whale', 'Whale'],
  ['vivaldi', 'Vivaldi'],
  ['opera', 'Opera'],
  ['chromium', 'Chromium'],
]);

/** Use a known product name or the generic browser label. Append (N) if the server disambiguated duplicates with -N (N >= 2) on browserId. */
export function browserName(browserId: string, name: string): string {
  const base = NAMES.get(name) ?? t('browser.chrome.browserUnknown');
  const number = Number(/-(\d+)$/.exec(browserId)?.[1] ?? 0);
  return number >= 2 ? `${base} (${number})` : base;
}
