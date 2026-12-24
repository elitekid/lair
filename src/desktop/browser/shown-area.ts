import type { BrowserWindow, Rectangle } from 'electron';
import { redactUrl } from './net-redact';

// Tell whether a preview tab is visible to the user and where its page is on screen.

interface VisibleTab { shown: boolean; covered: boolean; closed: boolean; viewVisible: boolean }
interface AreaTab extends VisibleTab { info: { projectKey: string }; view: { getBounds(): Rectangle; webContents: { getURL(): string } } }

/** Page address and bounds in global DIPs. */
export interface ShownArea { url: string; bounds: Rectangle }

/** User visibility requires placement (shown), no cover, a visible view and a visible, unminimized host window. */
export function tabVisible(tab: VisibleTab, host: BrowserWindow): boolean {
  if (!tab.shown || tab.covered || tab.closed || !tab.viewVisible) return false;
  try { return !host.isDestroyed() && host.isVisible() && !host.isMinimized(); } catch { return false; }
}

/** Only a tab of the asking project, as in the tab list. */
export function shownArea<T extends AreaTab>(tabs: Iterable<T>, projectKey: string, visible: (tab: T) => boolean, host: (tab: T) => BrowserWindow): ShownArea | null {
  for (const tab of tabs) {
    if (tab.info.projectKey !== projectKey || !visible(tab)) continue;
    const window = host(tab).getContentBounds();
    const view = tab.view.getBounds();
    return { url: redactUrl(tab.view.webContents.getURL()), bounds: { x: window.x + view.x, y: window.y + view.y, width: view.width, height: view.height } };
  }
  return null;
}
