import type { BrowserWindow, WebContents } from 'electron';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PreviewZoomStep } from '../shared/preview-tab';
import { UI_ZOOM_STEPS } from '../shared/ui-zoom';
import type { IpcRegister } from './ipc-register';
import { fitWindowButtons } from './window-buttons';

export interface UiZoomDeps {
  dataDirectory: string;
  /** Apply zoom to every live workspace page in the registry. */
  pages: () => readonly { window: BrowserWindow; contents: WebContents }[];
  /** Notify all workspace pages of zoom changes. */
  toAll: (channel: 'lair:ui-zoom', factor: number) => void;
  log: (line: string) => void;
  /** Return true when the active browser panel zoomed its visible tab one step. Otherwise zoom the app. */
  browserZoom?: (step: PreviewZoomStep) => boolean;
}

export interface UiZoom {
  apply(): void;
  step(direction: 1 | -1 | 0): void;
  get(): number;
  set(factor: number): void;
  /** Flush pending delayed saves synchronously on exit. Safe to call repeatedly. */
  flush(): void;
  /** Map menu and palette command IDs to actions for the command table in main.ts. */
  actions: Record<'zoom-in' | 'zoom-out' | 'zoom-reset', () => void>;
  /** Register lair:ui-zoom-get and lair:ui-zoom-set through shared window controls for local and connected modes. */
  registerIpc(ipc: { handle: IpcRegister['handle']; on: IpcRegister['on'] }): void;
}

const SAVE_DELAY_MS = 300;

/**
 * Store device-local app zoom in <app data>/ui-zoom.json and exclude it from sync.
 * Use Chrome zoom steps and default unknown values to 1. Apply and broadcast only to app windows, excluding preview browser web content.
 */
export function createUiZoom(deps: UiZoomDeps): UiZoom {
  const uiZoomPath = (): string => join(deps.dataDirectory, 'ui-zoom.json');
  let uiZoomFactor: number | null = null;
  let pendingSave: NodeJS.Timeout | null = null;
  function readUiZoom(): number {
    if (uiZoomFactor !== null) return uiZoomFactor;
    try {
      const saved = JSON.parse(readFileSync(uiZoomPath(), 'utf8')) as { version?: unknown; zoomFactor?: unknown };
      uiZoomFactor = saved.version === 1 && typeof saved.zoomFactor === 'number' && UI_ZOOM_STEPS.includes(saved.zoomFactor) ? saved.zoomFactor : 1;
    } catch { uiZoomFactor = 1; }
    return uiZoomFactor;
  }
  function writeUiZoom(zoomFactor: number): void {
    const temporary = `${uiZoomPath()}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ version: 1, zoomFactor }), { mode: 0o600 });
    renameSync(temporary, uiZoomPath());
  }
  function flush(): void {
    if (pendingSave === null) return;
    clearTimeout(pendingSave);
    pendingSave = null;
    try { writeUiZoom(readUiZoom()); } catch (error) { deps.log(`화면 배율을 저장하지 못했어(${error instanceof Error ? error.message : String(error)}).`); }
  }
  function scheduleSave(): void {
    if (pendingSave !== null) clearTimeout(pendingSave);
    pendingSave = setTimeout(flush, SAVE_DELAY_MS);
  }
  /** Reapply saved zoom on every did-finish-load, even if unchanged, to survive page reloads. */
  function apply(): void {
    const factor = readUiZoom();
    for (const page of deps.pages()) {
      page.contents.setZoomFactor(factor);
      fitWindowButtons(page.window, factor);
    }
  }
  /** Apply and announce zoom changes. Skip notifications and persistence for unchanged values. */
  function change(next: number): void {
    if (next === readUiZoom()) return;
    uiZoomFactor = next;
    scheduleSave();
    apply();
    deps.toAll('lair:ui-zoom', next);
  }
  /** Step forward (1) or backward (-1), stopping at either end. Use 0 for actual size. */
  function step(direction: 1 | -1 | 0): void {
    const current = readUiZoom();
    change(direction === 0 ? 1
      : direction > 0 ? (UI_ZOOM_STEPS.find(value => value > current + 1e-6) ?? current)
        : ([...UI_ZOOM_STEPS].reverse().find(value => value < current - 1e-6) ?? current));
  }
  function set(factor: number): void {
    if (typeof factor === 'number' && UI_ZOOM_STEPS.includes(factor)) change(factor);
  }
  return {
    apply, step, get: readUiZoom, set, flush,
    actions: {
      'zoom-in': () => { if (!deps.browserZoom?.('in')) step(1); },
      'zoom-out': () => { if (!deps.browserZoom?.('out')) step(-1); },
      'zoom-reset': () => { if (!deps.browserZoom?.('reset')) step(0); },
    },
    registerIpc(ipc) {
      ipc.handle('lair:ui-zoom-get', () => readUiZoom());
      ipc.on('lair:ui-zoom-set', (_event, factor: unknown) => { if (typeof factor === 'number') set(factor); });
    },
  };
}
