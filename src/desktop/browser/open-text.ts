// Shared browser_open messages for built-in openForAgent in preview-browser.ts and openChromeTab in chrome/tabs.ts.
import { engineText, type EngineLanguage } from '../../shared/engine-text';
import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';
import { redactAgentUrl } from './net-redact';

/** Unloaded tab URL, either empty on creation or about:blank. */
export const isBlankAddress = (url: string): boolean => url === '' || url === 'about:blank';

/**
 * If the tab is still blank for a nonblank request, report the requested URL as pending before the current URL. Otherwise return null.
 * Reporting only about:blank can lead AI to infer navigation failure.
 */
export function openedPendingText(language: EngineLanguage, tabId: string, current: string, requested: string): string | null {
  return isBlankAddress(current) && !isBlankAddress(requested) ? engineText(RT.openedPending, language)(tabId, requestedForAgent(requested)) : null;
}

/** Strip credentials and fragments that may contain tokens and mask sensitive queries in the original pending URL before page normalization. */
function requestedForAgent(address: string): string {
  try {
    const parsed = new URL(address);
    parsed.username = '';
    parsed.password = '';
    parsed.hash = '';
    return redactAgentUrl(parsed.toString());
  } catch { return redactAgentUrl(address.split('#')[0]); }
}

/**
 * Wait for loading to finish. Allow an extra second for loading to begin on a blank page.
 * Stop immediately for dialogs and return true on timeout.
 */
export async function waitOpened(tab: { sleep(ms: number): Promise<void>; pollMs: number; dialog(): boolean; loading(): boolean; url(): string; deadline: number }): Promise<boolean> {
  const started = Date.now();
  for (;;) {
    await tab.sleep(tab.pollMs);
    if (tab.dialog()) return false;
    const elapsed = Date.now() - started;
    if (elapsed >= 100 && !tab.loading() && (!isBlankAddress(tab.url()) || elapsed >= 1000)) return false;
    if (Date.now() >= tab.deadline) return true;
  }
}
