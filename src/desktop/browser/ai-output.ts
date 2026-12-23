import { createHash } from 'node:crypto';
import { saveBytes } from '../../backend/save-commit';
import { wire, WireError } from '../../shared/i18n/wire';
import type { PreviewTab } from '../../shared/preview-tab';
import { aiDestination } from '../file-output';
import type { PreviewBrowser } from '../preview-browser';

// AI app.browser-print and app.browser-pdf use the default printer silently or a destination path instead of interactive dialogs.
// Use page-basics remotePage.printSilent (prepare tab then silent printNow) and the remote pdfData path after tab preparation.
// Limit access to AI tabs opened by this conversation or human tabs shared with it. Add no state, subscriptions or timers.

/** Required browser operations are tab listing, silent printing and PDF generation. */
export type AiOutputBrowser = Pick<PreviewBrowser, 'allTabs' | 'remotePage'>;

/** Accept only the calling conversation's AI tabs or shared human tabs. Reject missing and unrelated tabs. */
function accessibleTab(browser: Pick<PreviewBrowser, 'allTabs'>, tabId: unknown, callerSessionId: string): PreviewTab {
  const tab = typeof tabId === 'string' && tabId ? browser.allTabs().find(item => item.id === tabId) : undefined;
  if (!tab) throw new WireError(wire('wireRemote.browser.tabMissing'));
  if (tab.ownerSessionId !== callerSessionId && tab.sharedSessionId !== callerSessionId) throw new WireError(wire('wireRemote.app.browserTabNotYours'));
  return tab;
}

/** Print silently to the default printer and reject failed jobs including missing printers. Always require caller confirmation because printing consumes paper. */
export async function printTabForAi(browser: AiOutputBrowser | undefined, tabId: unknown, callerSessionId: string): Promise<{ printed: true; tabId: string }> {
  if (!browser) throw new WireError(wire('wireRemote.app.browserUnsupported'));
  const tab = accessibleTab(browser, tabId, callerSessionId);
  // Prepare tabs as for PDF (lease, restore and park). Hidden AI tabs can print while interactive printing requires visible tabs.
  const outcome = await browser.remotePage.printSilent(tab.id);
  if (!outcome.ok) throw new WireError(wire('wireRemote.app.browserPrintFailed', { reason: outcome.reason ?? '' }));
  return { printed: true, tabId: tab.id };
}

/** Write a new PDF at destination without overwriting. Reject document changes during generation. */
export async function pdfTabForAi(browser: AiOutputBrowser | undefined, tabId: unknown, callerSessionId: string, destination: unknown): Promise<{ path: string; size: number; sha256: string }> {
  if (!browser) throw new WireError(wire('wireRemote.app.browserUnsupported'));
  const tab = accessibleTab(browser, tabId, callerSessionId);
  const picked = await aiDestination(destination);
  const { data } = await browser.remotePage.pdf(tab.id, true);
  await saveBytes(picked.path, data, picked.target);
  return { path: picked.path, size: data.byteLength, sha256: createHash('sha256').update(data).digest('hex') };
}
