import { processes } from '../backend/process-native';
import { lifeError, type LifeFault } from '../backend/process-native-life';
import { join } from 'node:path';
import { app } from 'electron';
import { UI_LANGUAGE_SETTINGS, type UiLanguageSetting } from '../shared/i18n/core';

/** Versioned device settings share the same native read and atomic write calls. */

/** Device-local UI language file at <app data>/ui-language.json. Exclude it from sync. */
const uiLanguagePath = (dataDirectory: string): string => join(dataDirectory, 'ui-language.json');

/** Preferred OS languages. Return an empty list on failure for English UI fallback. */
export function preferredSystemLanguages(): string[] {
  let preferred: string[] = [];
  try { preferred = app.getPreferredSystemLanguages(); } catch { /* Fall back to English if unavailable. */ }
  return preferred;
}

export function readUiLanguageSetting(dataDirectory: string): UiLanguageSetting {
  return processes().deviceRead(uiLanguagePath(dataDirectory), 'language', UI_LANGUAGE_SETTINGS, [], false, false).json as UiLanguageSetting;
}

export function writeUiLanguageSetting(dataDirectory: string, setting: UiLanguageSetting): void {
  const fault = processes().deviceWrite(uiLanguagePath(dataDirectory), 'language', JSON.stringify(setting), process.pid);
  if (fault.call) throw lifeError(fault);
}
