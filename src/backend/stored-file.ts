// Saved files that hold user data: only a missing file reads as empty.
// Any other failure (permission, lock, truncated or unknown contents) must block writes so the file is not replaced.
import { readFileSync } from 'node:fs';
import { t } from '../shared/i18n/desktop-system';

export class StoredFileUnreadableError extends Error {
  constructor(readonly path: string) { super(t('desktopSystem.storage.unreadable', { file: path })); }
}

/** Parsed JSON of a saved file, or undefined when it does not exist. Callers check the shape and version. */
export function readStoredJson(path: string): unknown {
  let text: string;
  try { text = readFileSync(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new StoredFileUnreadableError(path);
  }
  try { return JSON.parse(text) as unknown; }
  catch { throw new StoredFileUnreadableError(path); }
}
