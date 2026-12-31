/** Share cleanup between will-quit and the path immediately before app.exit because app.exit skips will-quit. */
import { stopPreviewReads } from './assets-native';
import { uploadCopies } from './browser/upload-copies';
import { killBest } from './voice-best';

export interface QuitCleanupDeps {
  /** Unregister the capture shortcut (undefined before registration). */
  disposeCaptureShortcut(): (() => void) | null;
  /** Flush deferred zoom settings. */
  flushUiZoom(): void;
  /** Stop forwarding changes. */
  disposeChangedForward(): void;
  /** Dispose preview browsers in all windows and flush pending tab, library and vault writes. */
  disposeBrowsers(): void;
  /** Flush final work window targets, bounds and stacking order for restoration at next launch. */
  flushWindows(): void;
  /** Remove the tray icon to prevent ghost icons on Windows. */
  destroyTray(): void;
  /** Dispose the CLI door if present. */
  disposeDoor(): void;
  /** Release computer list subscriptions and queued signals if present. */
  disposeComputers?(): void;
  /** Remove this running instance's record. */
  removeInstanceRecord(): void;
  /** Release sleep prevention. */
  stopHostKeeper(): void;
  log(line: string): void;
}

/** Create an idempotent cleanup function that continues after individual steps throw. */
export function createQuitCleanup(deps: QuitCleanupDeps): () => void {
  let done = false;
  // Step names identify log entries.
  const steps: [string, () => void][] = [
    ['capture-shortcut', () => deps.disposeCaptureShortcut()?.()],
    ['ui-zoom', deps.flushUiZoom],
    ['changed-forward', deps.disposeChangedForward],
    ['work-windows', deps.flushWindows],
    // Stop watching upload copies and delete them immediately before removing tabs.
    ['upload-copies', () => uploadCopies.releaseAll()],
    ['preview-browsers', deps.disposeBrowsers],
    ['tray', deps.destroyTray],
    ['cli-door', deps.disposeDoor],
    ['computers', () => deps.disposeComputers?.()],
    ['reading-voice', killBest],
    ['preview-reads', stopPreviewReads],
    ['instance-record', deps.removeInstanceRecord],
    ['host-keeper', deps.stopHostKeeper],
  ];
  return () => {
    if (done) return;
    done = true;
    for (const [name, run] of steps) {
      try { run(); } catch (error) { try { deps.log(`quit cleanup failed · ${name} · ${error instanceof Error ? error.message : String(error)}`); } catch { /* Shutdown in progress. */ } }
    }
  };
}
