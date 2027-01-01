import { browserNative, fileError } from './library-native';
import { StoredFileUnreadableError } from '../../backend/stored-file';

// Persist separate browser window visibility and position in browser-window.json.
// One app-wide writer stores state by workspace window ordinal. Window 1 uses the original top-level fields.
// Later windows use their ordinal under others. Write all entries together to preserve other windows' state.
// Combines readWindowFile and writeWindowState from preview-browser.ts.

/** Single-use window name. */
export const WINDOW_NAME_PREFIX = 'lair-browser-window-';
export const WINDOW_WAIT_MS = 15000;
export const WINDOW_MIN = { width: 480, height: 360 };
export const WINDOW_DEFAULT = { width: 1100, height: 760 };
export const WINDOW_SAVE_MS = 500;

type Rect = Electron.Rectangle;

export interface WindowFile {
  /** Saved open state and validated position for this ordinal. */
  read(slot: number): { open: boolean; bounds: Rect | null };
  /** Update this entry and immediately write the entire file. Throw on failure. */
  write(slot: number, value: { open: boolean; bounds: Rect | null; displayId?: number }): void;
}

interface WindowEntries {
  fsWindowsLoad(path: string): object;
  fsWindowsBroken(state: object): boolean;
  fsWindowRead(state: object, ordinal: number): { open: boolean; bounds: string };
  fsWindowWrite(state: object, ordinal: number, open: boolean, bounds: string, hasDisplay: boolean, display: number, temporary: string): string;
}

export function createWindowFile(filePath: string): WindowFile {
  const native = browserNative<WindowEntries>();
  const state = native.fsWindowsLoad(filePath);
  const broken = native.fsWindowsBroken(state) ? new StoredFileUnreadableError(filePath) : null;
  const temporary = `${filePath}.${process.pid}.tmp`;
  return {
    read(slot) {
      const { open, bounds } = native.fsWindowRead(state, slot);
      return { open, bounds: bounds ? JSON.parse(bounds) as Rect : null };
    },
    write(slot, value) {
      // Preserve Electron's property order for a newly supplied rectangle.
      const error = native.fsWindowWrite(state, slot, value.open, value.bounds ? JSON.stringify(value.bounds) : '',
        value.displayId !== undefined, value.displayId ?? 0, temporary);
      if (broken) throw broken;
      if (error) {
        const code = fileError(error);
        throw Object.assign(new Error(`${code}: ${filePath}`), { code, path: filePath });
      }
    },
  };
}
