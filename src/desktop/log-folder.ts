import { shell } from 'electron';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { LOG_FILES, logDirectory } from '../backend/app-log';

/**
 * Select lair.log in the file manager if present.
 * Otherwise create the log folder as needed and open it.
 */
export function openLogFolder(dataDirectory: string): void {
  const folder = logDirectory(dataDirectory);
  const file = join(folder, LOG_FILES[0]);
  if (existsSync(file)) { shell.showItemInFolder(file); return; }
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  void shell.openPath(folder);
}
