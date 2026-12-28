// Saved files that hold user data: only a missing file reads as empty.
// Any other failure (permission, lock, truncated or unknown contents) must block writes so the file is not replaced.
import { readFileSync } from 'node:fs';
import { t } from '../shared/i18n/desktop-system';

// main.cjs and remote-guest.cjs load separate copies of this module, so share the list through globalThis.
const KEY = Symbol.for('lair.unreadableStoredFiles');
interface Unreadable { paths: Set<string>; listener: ((message: string) => void) | null }
const globalSlot = globalThis as unknown as Record<symbol, Unreadable | undefined>;
const unreadable: Unreadable = globalSlot[KEY] ?? (globalSlot[KEY] = { paths: new Set(), listener: null });

const noticeText = (file: string): string => t('desktopSystem.storage.unreadable', { file });

export class StoredFileUnreadableError extends Error {
  constructor(readonly path: string) {
    super(noticeText(path));
    // Creating the error is the moment a file is found unreadable. Report each file once, so automatic saves are not refused silently.
    if (unreadable.paths.has(path)) return;
    unreadable.paths.add(path);
    unreadable.listener?.(noticeText([...unreadable.paths].join(', ')));
  }
}

/** Receive a message whenever another file is found unreadable. It names every such file so far, because one alert replaces another. */
export function watchUnreadableFiles(listener: (message: string) => void): void {
  unreadable.listener = listener;
  if (unreadable.paths.size) listener(noticeText([...unreadable.paths].join(', ')));
}

export function isStoredFileUnreadable(path: string): boolean { return unreadable.paths.has(path); }

/** Text of a saved file, or undefined when it does not exist. */
export function readStoredText(path: string): string | undefined {
  try { return readFileSync(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new StoredFileUnreadableError(path);
  }
}

/** Parsed JSON of a saved file, or undefined when it does not exist. Callers check the shape and version. */
export function readStoredJson(path: string): unknown {
  const text = readStoredText(path);
  if (text === undefined) return undefined;
  try { return JSON.parse(text) as unknown; }
  catch { throw new StoredFileUnreadableError(path); }
}
