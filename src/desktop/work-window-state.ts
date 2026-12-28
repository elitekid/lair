import { screen, type BrowserWindow } from 'electron';
import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isStoredFileUnreadable, readStoredJson, StoredFileUnreadableError } from '../backend/stored-file';
import type { WindowRegistry } from './targets/window-registry';

// Save and restore workspace windows.
// On quit or restart, persist targets, bounds, maximization and focus order in <app data>/work-windows.json for the next launch.

export interface Rect { x: number; y: number; width: number; height: number }

/** Saved state for one restorable window. */
export interface SavedWindow {
  /** 'local' or the connected computer's host ID. */
  targetId: string;
  /** Position and size outside maximized and full-screen modes. */
  bounds: Rect;
  maximized: boolean;
  /** Window number (at least 1) for independent UI layouts. Absent from legacy files. */
  slot?: number;
  /** Targets with layouts saved by this window, ordered by recent visits. */
  saved: string[];
}

/** Cap restored windows to limit the impact of corrupt files. */
const MAX_WINDOWS = 12;
/** Maximum targets recorded per window. */
export const MAX_SAVED = 32;
const SAVE_DELAY_MS = 500;
/** Treat windows with less than this overlap with a visible display as offscreen. */
const MIN_VISIBLE = { width: 200, height: 120 };

export interface WorkWindowStateDeps {
  dataDirectory: string;
  registry: Pick<WindowRegistry, 'ordered'>;
  /** Restore host windows only if the host is still registered locally. */
  hostKnown(hostId: string): boolean;
  /** Target saved in remote-client.json for remote-only users, or null if absent. */
  savedTarget(): string | null;
  /** Ignore individual window closures once app shutdown begins. */
  ending(): boolean;
  /** Window number or undefined if unknown. */
  slotOf(window: BrowserWindow): number | undefined;
  /** Recent targets to persist or undefined if unknown. */
  savedOf(window: BrowserWindow): string[] | undefined;
  log(line: string): void;
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 100000;

function parseWindow(item: unknown): SavedWindow | null {
  const value = item as { targetId?: unknown; bounds?: Partial<Record<keyof Rect, unknown>>; maximized?: unknown; slot?: unknown; saved?: unknown; opened?: unknown } | null;
  const bounds = value?.bounds;
  if (typeof value?.targetId !== 'string' || !value.targetId || !bounds || !finite(bounds.x) || !finite(bounds.y) || !finite(bounds.width) || !finite(bounds.height)) return null;
  if (bounds.width < 100 || bounds.height < 100) return null;
  const slot = value.slot;
  const slotOk = typeof slot === 'number' && Number.isSafeInteger(slot) && slot >= 1;
  const ids = Array.isArray(value.saved) ? value.saved : value.opened;
  const recent = Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 128).slice(-MAX_SAVED) : [];
  const saved = Array.isArray(value.saved) ? recent : [...recent.filter(id => id !== value.targetId), value.targetId];
  return { targetId: value.targetId, bounds: { x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) }, maximized: value.maximized === true, ...(slotOk ? { slot } : {}), saved };
}

/**
 * Whether an entry rejected by parseWindow lacks what every saved window has.
 * Size and coordinate limits only skip restoration because a captured window may exceed them.
 */
function damagedWindow(item: unknown): boolean {
  if (parseWindow(item)) return false;
  const value = item as { targetId?: unknown; bounds?: Partial<Record<keyof Rect, unknown>> } | null;
  const bounds = value?.bounds;
  return typeof value?.targetId !== 'string' || !value.targetId || !bounds
    || ![bounds.x, bounds.y, bounds.width, bounds.height].every(side => typeof side === 'number');
}

const overlap = (a: Rect, b: Rect): { width: number; height: number } => ({
  width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)),
  height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)),
});

/**
 * Fit saved bounds inside a sufficiently overlapping display's work area, shrinking windows larger than the display.
 * If no display overlaps enough, as after monitor removal, center on the primary display. areas lists visible work areas with the primary first.
 */
export function fitBounds(bounds: Rect, areas: readonly Rect[]): Rect {
  if (!areas.length) return bounds;
  let best = areas[0]!;
  let bestArea = -1;
  for (const area of areas) {
    const common = overlap(bounds, area);
    if (common.width * common.height > bestArea) { best = area; bestArea = common.width * common.height; }
  }
  const common = overlap(bounds, best);
  const width = Math.min(bounds.width, best.width);
  const height = Math.min(bounds.height, best.height);
  const visible = common.width >= Math.min(bounds.width, MIN_VISIBLE.width) && common.height >= Math.min(bounds.height, MIN_VISIBLE.height);
  if (!visible) {
    const primary = areas[0]!;
    return { x: primary.x + Math.round((primary.width - width) / 2), y: primary.y + Math.round((primary.height - height) / 2), width, height };
  }
  return {
    x: Math.min(Math.max(bounds.x, best.x), best.x + best.width - width),
    y: Math.min(Math.max(bounds.y, best.y), best.y + best.height - height),
    width, height,
  };
}

/** Window opening options. Omit bounds for a default window. */
export interface WindowPlacement { targetId: string; bounds?: Rect; maximized?: boolean; slot?: number; saved?: string[] }

export function createWorkWindowState(deps: WorkWindowStateDeps) {
  const filePath = (): string => join(deps.dataDirectory, 'work-windows.json');
  /** Last known windows in focus order, most recently focused last. Freeze positions and order when shutdown begins. */
  let last: SavedWindow[] | null = null;
  let written = '';
  let timer: NodeJS.Timeout | null = null;
  /** Prevent partial window lists from overwriting the file between startup and restoration completion. */
  let restoring = true;
  /** Last settled normal bounds per window outside maximized and full-screen modes. Discard on close. */
  const normals = new WeakMap<object, Rect>();
  /** Track restored windows awaiting deferred maximization on Linux. Save as maximized even if quitting during the delay. */
  const pendingMaximize = new WeakSet<object>();

  /** Set when the saved list could not be read or restored in full, so this run never replaces it. */
  let keepFile = false;

  function read(): SavedWindow[] {
    try {
      const saved = readStoredJson(filePath()) as { version?: unknown; windows?: unknown } | null | undefined;
      if (saved === undefined) return [];
      if (saved?.version !== 1 || !Array.isArray(saved.windows)) {
        new StoredFileUnreadableError(filePath());
        keepFile = true;
        return [];
      }
      if (saved.windows.some(damagedWindow)) {
        new StoredFileUnreadableError(filePath());
        keepFile = true;
      }
      return saved.windows.map(parseWindow).filter((item): item is SavedWindow => item !== null).slice(-MAX_WINDOWS);
    } catch {
      keepFile = true;
      return [];
    }
  }

  function write(): void {
    if (!last || keepFile) return;
    const text = JSON.stringify({ version: 1, windows: last });
    if (text === written) return;
    try {
      const temporary = `${filePath()}.${process.pid}.tmp`;
      writeFileSync(temporary, text, { mode: 0o600 });
      renameSync(temporary, filePath());
      written = text;
    } catch (error) { deps.log(`작업 창 목록을 저장하지 못했어 · ${error instanceof Error ? error.message : String(error)}`); }
  }

  /**
   * Read open workspace windows in focus order, oldest first. settled indicates no changes for SAVE_DELAY_MS.
   * On Linux X11, maximizing via window manager buttons can make getNormalBounds return maximized bounds. Cache settled normal bounds per window
   * and use them if reported normal and current bounds coincide while maximized or full-screen. Skip transitional resize events because maximized flags may lag.
   */
  function snapshot(settled: boolean): SavedWindow[] {
    const result: SavedWindow[] = [];
    for (const page of deps.registry.ordered()) {
      const window = page.window;
      if (window.isDestroyed()) continue;
      const maximized = window.isMaximized();
      let bounds = window.getNormalBounds();
      if (maximized || window.isFullScreen()) {
        const current = window.getBounds();
        if (bounds.width === current.width && bounds.height === current.height) bounds = normals.get(window) ?? bounds;
      } else if ((settled || !normals.has(window)) && !window.isMinimized()) {
        // Capture initial bounds before settling while newly opened or restored windows are still stable, in case of immediate maximization and quit.
        normals.set(window, bounds);
      }
      const slot = deps.slotOf(window);
      const saved = deps.savedOf(window) ?? [];
      result.push({ targetId: page.ctx.targetId, bounds, maximized: maximized || pendingMaximize.has(window), ...(slot !== undefined ? { slot } : {}), saved });
    }
    return result.slice(-MAX_WINDOWS);
  }

  /** Capture immediately on open, close, move, resize, focus or target changes. Reread and persist after settling. */
  function changed(): void {
    if (restoring || deps.ending()) return;
    last = snapshot(false);
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; if (!deps.ending()) last = snapshot(true); write(); }, SAVE_DELAY_MS);
  }

  function savedChanged(slot: number, saved: string[]): void {
    if (deps.ending()) {
      const record = last?.find(item => item.slot === slot);
      if (record) record.saved = saved;
    } else changed();
  }

  /** Flush the last captured list on quit or restart. Skip if no window has ever opened. */
  function flush(): void {
    if (timer) { clearTimeout(timer); timer = null; }
    write();
  }

  /**
   * At startup call open in saved order, skipping removed hosts and fitting windows to visible displays.
   * If no saved windows can be restored, open the remote-client.json target when present or a local window otherwise.
   * Suspend saves during restoration and capture the final list once.
   */
  async function restore(open: (placement: WindowPlacement) => Promise<void>, openFirst: (targetId: string | null) => Promise<void>): Promise<void> {
    try {
      const areas = screen.getAllDisplays().map(display => display.workArea);
      // Put the primary display first.
      const primary = screen.getPrimaryDisplay().workArea;
      const ordered = [primary, ...areas.filter(area => area.x !== primary.x || area.y !== primary.y || area.width !== primary.width || area.height !== primary.height)];
      const saved = read();
      const windows = saved.filter(item => item.targetId === 'local' || deps.hostKnown(item.targetId));
      // With unreadable connection settings no remote host is known, so those windows must stay in the file.
      if (windows.length !== saved.length && isStoredFileUnreadable(join(deps.dataDirectory, 'remote-client.json'))) keepFile = true;
      if (!windows.length) { await openFirst(deps.savedTarget()); return; }
      for (const item of windows) await open({ targetId: item.targetId, bounds: fitBounds(item.bounds, ordered), maximized: item.maximized, ...(item.slot !== undefined ? { slot: item.slot } : {}), saved: item.saved });
    } catch (error) {
      // Windows left unopened must stay in the file for the next launch.
      keepFile = true;
      throw error;
    } finally {
      restoring = false;
      changed();
    }
  }

  /** Start or finish waiting for deferred maximization. */
  function maximizing(window: object, waiting: boolean): void {
    if (waiting) pendingMaximize.add(window); else pendingMaximize.delete(window);
  }

  return { changed, savedChanged, flush, restore, restoring: () => restoring, maximizing };
}

export type WorkWindowState = ReturnType<typeof createWorkWindowState>;
