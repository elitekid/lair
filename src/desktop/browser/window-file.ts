import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { readStoredJson, StoredFileUnreadableError } from '../../backend/stored-file';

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
interface Slot { open: boolean; bounds?: Rect; displayId?: number }

export interface WindowFile {
  /** Saved open state and validated position for this ordinal. */
  read(slot: number): { open: boolean; bounds: Rect | null };
  /** Update this entry and immediately write the entire file. Throw on failure. */
  write(slot: number, value: { open: boolean; bounds: Rect | null; displayId?: number }): void;
}

function readSlot(raw: { open?: unknown; bounds?: Partial<Rect> | null; displayId?: unknown } | null | undefined): Slot {
  const box: Partial<Rect> = raw?.bounds ?? {};
  const { x, y, width, height } = box;
  const bounds = typeof x === 'number' && typeof y === 'number' && typeof width === 'number' && typeof height === 'number'
    && [x, y, width, height].every(Number.isFinite) && width > 0 && height > 0 ? { x, y, width, height } : null;
  return {
    open: raw?.open === true,
    ...(bounds ? { bounds } : {}),
    ...(typeof raw?.displayId === 'number' ? { displayId: raw.displayId } : {}),
  };
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** Whether a saved entry has a shape that write can produce. A zero-size rectangle is ignored on read but is not damage. */
function isIntactSlot(value: unknown): boolean {
  if (!isObject(value) || typeof value.open !== 'boolean') return false;
  if (value.displayId !== undefined && typeof value.displayId !== 'number') return false;
  const box = value.bounds;
  return box === undefined || box === null || (isObject(box) && [box.x, box.y, box.width, box.height].every(each => typeof each === 'number'));
}

export function createWindowFile(filePath: string): WindowFile {
  const slots = new Map<number, Slot>();
  /** Set when the existing file is unreadable or damaged. write throws it instead of replacing the file. */
  let broken: Error | null = null;
  try {
    const stored = readStoredJson(filePath);
    if (stored !== undefined) {
      const raw = stored as { version?: unknown; open?: unknown; bounds?: Partial<Rect> | null; displayId?: unknown; others?: Record<string, { open?: unknown; bounds?: Partial<Rect> | null; displayId?: unknown }> } | null;
      let intact = raw?.version === 1 && isIntactSlot(raw) && (raw.others === undefined || isObject(raw.others));
      slots.set(1, readSlot(raw));
      for (const [key, value] of Object.entries(raw?.others ?? {})) {
        const slot = Number(key);
        if (Number.isInteger(slot) && slot > 1) slots.set(slot, readSlot(value));
        else intact = false;
        if (!isIntactSlot(value)) intact = false;
      }
      if (!intact) broken = new StoredFileUnreadableError(filePath);
    }
  } catch (error) { broken = error as Error; }
  const plain = (value: Slot) => ({ open: value.open, ...(value.bounds ? { bounds: value.bounds } : {}), ...(value.displayId !== undefined ? { displayId: value.displayId } : {}) });
  return {
    read(slot) {
      const found = slots.get(slot);
      return { open: found?.open ?? false, bounds: found?.bounds ?? null };
    },
    write(slot, value) {
      slots.set(slot, { open: value.open, ...(value.bounds ? { bounds: value.bounds } : {}), ...(value.displayId !== undefined ? { displayId: value.displayId } : {}) });
      if (broken) throw broken;
      const others: Record<string, ReturnType<typeof plain>> = {};
      for (const [number, each] of [...slots].sort((a, b) => a[0] - b[0])) if (number > 1) others[String(number)] = plain(each);
      mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
      const temporary = `${filePath}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify({ version: 1, ...plain(slots.get(1) ?? { open: false }), ...(Object.keys(others).length ? { others } : {}) }), { mode: 0o600 });
      renameSync(temporary, filePath);
    },
  };
}
