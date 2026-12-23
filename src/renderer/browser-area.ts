// Browser panel area selection destinations and drop handling. imageName and attachAreaSource moved unchanged from browser-panel.ts with panel state supplied via deps.
// Fix the chat attachment or board destination at selection start and consume it synchronously on release.
import type { PreviewBrowserBridge, PreviewTab, RemoteBrowserRect } from '../shared/contracts.js';
import { t } from '../shared/i18n/browser.js';
import { t as boardText } from '../shared/i18n/board.js';
import { refreshAllAndWait } from './state.js';
import { messageOf } from './util.js';

/** Preview attachment names use browser-<time>.png, browser-area-… for areas and browser-element-… for element crops. The backend revalidates the format. */
export function imageName(kind: '' | 'area-' | 'element-'): string {
  return `browser-${kind}${new Date().toISOString().replace(/[:.]/g, '-')}.png`;
}

export type AreaSource = { dataUrl: string; name: string } | { tabId: string; rect: RemoteBrowserRect; name: string };

/** Area image destination. chat fixes the conversation at start. board carries the board ID and notification name supplied by the board panel. */
export type AreaDest<Aim> = { kind: 'chat'; target: Aim } | { kind: 'board'; boardId: string; name: string };

export interface AreaDeps<Aim> {
  bridge(): PreviewBrowserBridge;
  /** Reason the fixed target changed, or empty text if unchanged. */
  problem(target: Aim): string;
  title(target: Aim): string;
  toast(message: string, duration?: number): void;
  flash(text: string): void;
}

/**
 * Browser panel hooks for the board entry point in browser-board.ts, registered once on browser panel module load.
 * Connect here to avoid a circular import from the board through board-panel → browser-board → browser-panel → … → board-panel.
 */
export interface BoardHooks {
  shownTab(): PreviewTab | undefined;
  startBoardArea(boardId: string, name: string): Promise<void>;
}
let boardHooks: BoardHooks | null = null;
export function setBoardHooks(next: BoardHooks): void { boardHooks = next; }
export function boardHooksOf(): BoardHooks | null { return boardHooks; }

// project-panel.ts registers the browser panel opener for board capture here to avoid circular imports.
let browserOpener: (() => void) | null = null;
export function setBrowserOpener(next: () => void): void { browserOpener = next; }
/** Open the browser panel relative to the focused pane. Return false if unregistered. */
export function openBrowserForBoard(): boolean {
  if (!browserOpener) return false;
  browserOpener();
  return true;
}

/** Notify subscribers on every browser panel render. browser-board.ts waits for tabs to render immediately after opening. */
const paintWatchers = new Set<() => void>();
export function onBrowserPainted(listener: () => void): () => void {
  paintWatchers.add(listener);
  return () => { paintWatchers.delete(listener); };
}
export function notifyBrowserPainted(): void {
  // Called on every paint, so return early without copying the array when nobody is waiting.
  if (!paintWatchers.size) return;
  for (const listener of [...paintWatchers]) listener();
}

export function createAreaGoals<Aim extends { sessionId: string }>(deps: AreaDeps<Aim>) {
  let seq = 0;
  let goal: { tabId: string; seq: number; dest: AreaDest<Aim> } | null = null;

  /** At area selection start, bind the tab and destination together, discarding any previous pair. */
  const begin = (tabId: string, dest: AreaDest<Aim>): void => {
    seq += 1;
    goal = { tabId, seq, dest };
  };
  /** On Esc, cancellation or tab change, clear the pair without adding anything. */
  const clear = (): void => { goal = null; };
  /** Consume the pair synchronously. Return the destination only if both tab and generation match. */
  const take = (tabId: string): AreaDest<Aim> | null => {
    const got = goal;
    goal = null;
    return got && got.tabId === tabId && got.seq === seq ? got.dest : null;
  };

  /** For board destinations the connected computer captures at native resolution and adds to the board. The card arrives via board change notifications. */
  async function toBoard(tabId: string, dest: Extract<AreaDest<Aim>, { kind: 'board' }>, source: AreaSource) {
    if (!('rect' in source)) return;
    try {
      const shot = deps.bridge().boardShot;
      if (!shot) throw new Error(boardText('board.toast.unsupported'));
      await shot(tabId, dest.boardId, source.rect);
      deps.toast(boardText('board.toast.captured', { name: dest.name }), 3000);
    } catch (reason) {
      deps.toast(boardText('board.error.capture', { reason: messageOf(reason) }), 5000);
    }
  }

  /**
   * Consume the pair on release and deliver the area to its destination. Without a source (cancellation or failure), only clear the pair.
   * For chat, attach the image to the fixed conversation. Local and relay tabs share success and failure messages.
   */
  async function finish(tabId: string, source: AreaSource | null): Promise<void> {
    const dest = take(tabId);
    if (!dest || !source) return;
    if (dest.kind === 'board') { await toBoard(tabId, dest, source); return; }
    const target = dest.target;
    const problem = deps.problem(target);
    if (problem) { deps.toast(problem, 4000); return; }
    try {
      if (!await deps.bridge().attachImage(target.sessionId, source)) throw new Error(t('browser.panel.attachNoImage'));
      await refreshAllAndWait();
      deps.flash(t('browser.panel.areaAttached', { aim: deps.title(target) }));
    } catch (reason) {
      deps.toast(t('browser.panel.areaAttachFailed', { reason: messageOf(reason) }), 5000);
    }
  }

  return { begin, clear, finish };
}
