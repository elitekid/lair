import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { app } from 'electron';
import { isUiLanguageSetting, type UiLanguageSetting } from '../shared/i18n/core';

/** Device-local UI language file at <app data>/ui-language.json. Exclude it from sync. */
const uiLanguagePath = (dataDirectory: string): string => join(dataDirectory, 'ui-language.json');

/** Preferred OS languages. Return an empty list on failure for English UI fallback. */
export function preferredSystemLanguages(): string[] {
  let preferred: string[] = [];
  try { preferred = app.getPreferredSystemLanguages(); } catch { /* Fall back to English if unavailable. */ }
  return preferred;
}

export function readUiLanguageSetting(dataDirectory: string): UiLanguageSetting {
  try {
    const saved = JSON.parse(readFileSync(uiLanguagePath(dataDirectory), 'utf8')) as { version?: unknown; setting?: unknown };
    return saved.version === 1 && isUiLanguageSetting(saved.setting) ? saved.setting : 'system';
  } catch { return 'system'; }
}

export function writeUiLanguageSetting(dataDirectory: string, setting: UiLanguageSetting): void {
  const temporary = `${uiLanguagePath(dataDirectory)}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify({ version: 1, setting }), { mode: 0o600 });
  renameSync(temporary, uiLanguagePath(dataDirectory));
}
