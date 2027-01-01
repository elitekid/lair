import { screen, type BrowserWindow } from 'electron';
import { processes } from '../backend/process-native';
import { lifeError, type LifeFault } from '../backend/process-native-life';
import { join } from 'node:path';
import { isStoredFileUnreadable, StoredFileUnreadableError } from '../backend/stored-file';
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


/** Visible work areas are ordered primary first. */
export function fitBounds(bounds: Rect, areas: readonly Rect[]): Rect {
  return areas.length ? processes().windowFitBounds(bounds, areas) : bounds;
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
      const saved = processes().windowRead(filePath(), MAX_WINDOWS, MAX_SAVED);
      if (saved.unreadable) {
        keepFile = true;
        void new StoredFileUnreadableError(filePath());
      }
      return JSON.parse(saved.json) as SavedWindow[];
    } catch {
      keepFile = true;
      return [];
    }
  }

  function write(): void {
    if (!last || keepFile) return;
    const text = JSON.stringify(last);
    try {
      const fault = processes().windowWrite(filePath(), process.pid, text, written);
      if (fault.call) throw lifeError(fault);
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
      const saved = read();
      const registered = saved.map(item => Number(item.targetId === 'local' || deps.hostKnown(item.targetId)));
      const windows = processes().windowPlacements(saved.map(item => item.bounds), [primary, ...areas], registered);
      // With unreadable connection settings no remote host is known, so those windows must stay in the file.
      if (windows.length !== saved.length && isStoredFileUnreadable(join(deps.dataDirectory, 'remote-client.json'))) keepFile = true;
      if (!windows.length) { await openFirst(deps.savedTarget()); return; }
      for (const { index, bounds } of windows) await open({ ...saved[index]!, bounds });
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
