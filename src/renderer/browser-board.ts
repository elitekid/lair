// Web relay entry point for adding the visible browser tab or a region of it to the capture board.
// The connected computer captures at native resolution. Send only tab and board IDs. Local windows use boardCaptureBrowser in board-panel.
import type { PreviewTab } from '../shared/contracts.js';
import { t } from '../shared/i18n/browser.js';
import { t as boardText } from '../shared/i18n/board.js';
import { boardHooksOf, onBrowserPainted } from './browser-area.js';
import { toast } from './modals.js';

/** Maximum wait for the tab to render after opening the panel, matching desktop boardCapture */
const TAB_WAIT_MS = 2000;

/** Visible browser tab, absent until the panel installs its hook */
const shownBrowserTab = (): PreviewTab | undefined => boardHooksOf()?.shownTab();

/** Does this window have a relay bridge and does the connected computer advertise boardShot? */
export function relayBoardAvailable(): boolean {
  const browser = window.lair.browser;
  return Boolean(browser?.relay && browser.boardShot);
}

/** Wait up to TAB_WAIT_MS for the visible tab to render. Release both the render subscription and timer on completion. */
function waitShownTab(): Promise<PreviewTab | undefined> {
  const now = shownBrowserTab();
  if (now) return Promise.resolve(now);
  return new Promise(resolve => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stop: (() => void) | undefined;
    const done = (tab: PreviewTab | undefined) => {
      if (timer) clearTimeout(timer);
      stop?.();
      resolve(tab);
    };
    stop = onBrowserPainted(() => {
      const tab = shownBrowserTab();
      if (tab) done(tab);
    });
    timer = setTimeout(() => done(shownBrowserTab()), TAB_WAIT_MS);
  });
}

/** Get the tab to capture or throw the reason so the board panel can report capture failure. */
async function boardTab(): Promise<PreviewTab> {
  const tab = await waitShownTab();
  if (!tab) throw new Error(t('browser.window.noTab'));
  return tab;
}

/** Capture the visible relay tab for this board. The card arrives via a board change event. */
export async function captureRelayToBoard(boardId: string, name: string): Promise<void> {
  const tab = await boardTab();
  const shot = window.lair.browser?.boardShot;
  if (!shot) throw new Error(boardText('board.toast.unsupported'));
  await shot(tab.id, boardId);
  toast(boardText('board.toast.captured', { name }), 3000);
}

/** Select a region of the visible relay tab for this board. The browser panel reports completion. */
export async function pickRelayAreaToBoard(boardId: string, name: string): Promise<void> {
  await boardTab();
  const hooks = boardHooksOf();
  if (!hooks) throw new Error(t('browser.window.noTab'));
  await hooks.startBoardArea(boardId, name);
}
