import type { WebContents } from 'electron';
import { t } from '../../shared/i18n/desktop';
import { NAV_HISTORY_LIMIT, type PreviewNavEntry, type PreviewNavHistory } from '../../shared/preview-bridge';
import { redactPasswordQuery, redactText, redactUrl } from './net-redact';

// Read and navigate one tab's back and forward entries via Electron navigationHistory.
// navigate in preview-browser.ts handles lookup, restoration and visit marking first. Only webContents is needed here.

/** One navigate action. History uses PreviewNavEntry offset, a nonzero distance from the current page. */
export type NavigateAction = { action: 'back' | 'forward' | 'reload' | 'reload-hard' | 'stop' } | { action: 'history'; offset: number; url?: string };

const TITLE_MAX = 200;
const URL_MAX = 500;

/** Minimal tab shape for reads, implemented by Tab in preview-browser.ts. */
interface NavTab { suspended: boolean; closed: boolean; view: { webContents: WebContents } }

export interface PreviewNavHistoryMethods {
  /** Read on menu opening only. Suspended tabs without web documents have empty back and forward lists. */
  navHistory?(tabId: string): Promise<PreviewNavHistory>;
}

/** Read up to NAV_HISTORY_LIMIT entries individually in the sign direction, nearest first. */
function listFrom(history: WebContents['navigationHistory'], active: number, sign: 1 | -1): PreviewNavEntry[] {
  const list: PreviewNavEntry[] = [];
  const length = history.length();
  for (let step = 1; step <= NAV_HISTORY_LIMIT; step++) {
    const index = active + sign * step;
    if (index < 0 || index >= length) break;
    const entry = history.getEntryAtIndex(index);
    if (!entry) break;
    const rawUrl = String(entry.url ?? '');
    const url = redactUrl(rawUrl);
    const rawTitle = String(entry.title ?? '');
    // Electron uses URLs for untitled pages. Replace titles equal to or starting with the URL with its redacted form.
    // Mask likely secrets and password queries in other titles, including scheme-free URLs, as in visit history.
    const title = rawUrl && rawTitle.startsWith(rawUrl) ? url : redactPasswordQuery(redactText(rawTitle));
    list.push({ offset: sign * step, title: title.slice(0, TITLE_MAX).replace(/[\uD800-\uDBFF]$/, ''), url: url.slice(0, URL_MAX) });
  }
  return list;
}

export function readNavHistory(contents: WebContents): PreviewNavHistory {
  const history = contents.navigationHistory;
  const active = history.getActiveIndex();
  if (active < 0) return { back: [], forward: [] };
  return { back: listFrom(history, active, -1), forward: listFrom(history, active, 1) };
}

/**
 * Navigate by offset. Reject zero, nonintegers, out-of-range offsets and entries lost as history shrank.
 * If expectUrl differs from the current redacted entry URL, reject to avoid navigating to a changed entry.
 */
export function goToOffset(contents: WebContents, offset: number, expectUrl?: string): void {
  const history = contents.navigationHistory;
  const index = history.getActiveIndex() + offset;
  if (!Number.isInteger(offset) || offset === 0 || Math.abs(offset) > NAV_HISTORY_LIMIT || index < 0 || index >= history.length()) throw new Error(t('desktop.browser.badRequest'));
  if (expectUrl !== undefined) {
    const entry = history.getEntryAtIndex(index);
    if (!entry || redactUrl(String(entry.url ?? '')).slice(0, URL_MAX) !== expectUrl) throw new Error(t('desktop.browser.historyChanged'));
  }
  history.goToIndex(index);
}

/** Apply one manual back, forward, history jump, reload or stop action to webContents. */
/** Call refused on a rejected history jump to clear the provisional manual navigation marker. */
export function navigateAction(contents: WebContents, target: NavigateAction, refused?: () => void): void {
  if (target.action === 'back') contents.navigationHistory.goBack();
  else if (target.action === 'forward') contents.navigationHistory.goForward();
  else if (target.action === 'history') {
    try { goToOffset(contents, target.offset, target.url); } catch (error) { refused?.(); throw error; }
  }
  else if (target.action === 'reload') contents.reload();
  else if (target.action === 'reload-hard') contents.reloadIgnoringCache();
  else contents.stop();
}

export function createNavHistoryMethods(deps: { find(tabId: string): NavTab }): PreviewNavHistoryMethods {
  return {
    async navHistory(tabId) {
      const tab = deps.find(tabId);
      const contents = tab.view.webContents;
      if (tab.closed || tab.suspended || contents.isDestroyed()) return { back: [], forward: [] };
      return readNavHistory(contents);
    },
  };
}
