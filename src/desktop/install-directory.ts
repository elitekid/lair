/** Return the installed .app bundle on macOS or executable directory on Windows and Linux. Return an empty string for development or unknown locations. */
import { app } from 'electron';
import { dirname } from 'node:path';

export function installDirectory(): string {
  if (!app.isPackaged) return '';
  if (process.platform === 'darwin') {
    let current = dirname(process.execPath);
    for (let depth = 0; depth < 8; depth += 1, current = dirname(current)) {
      if (current.toLowerCase().endsWith('.app')) return current;
      if (dirname(current) === current) break;
    }
    return '';
  }
  return process.platform === 'win32' || process.platform === 'linux' ? dirname(process.execPath) : '';
}
