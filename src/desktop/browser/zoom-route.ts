import type { PreviewZoomStep } from '../../shared/preview-tab';

/** Browser interface implemented by PreviewBrowser in preview-browser.ts. */
export interface ZoomRouteBrowser {
  /** With auxOnly, consider only a focused separate browser window. Return null if it lacks a zoomable tab (e.g. library). */
  zoomActivePanel(step: PreviewZoomStep, auxOnly?: boolean): boolean | null;
}

/**
 * Route menu zoom shortcuts first to the tab in any focused separate browser window.
 * Otherwise consult the last focused workspace browser. A false result falls back to app zoom.
 */
export function routeBrowserZoom(all: Iterable<ZoomRouteBrowser>, lastFocused: ZoomRouteBrowser | undefined, step: PreviewZoomStep): boolean {
  for (const browser of all) {
    const taken = browser.zoomActivePanel(step, true);
    // A focused separate window without a tab uses app zoom. Skip other workspace windows.
    if (taken !== false) return taken === true;
  }
  return lastFocused?.zoomActivePanel(step) === true;
}
