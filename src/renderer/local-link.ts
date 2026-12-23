// Intercept local links in conversation bodies and terminal output when the browser panel is available.
// Open a new tab in that pane's browser panel. browser-panel.ts registers the opener so Markdown and terminal depend only on this lightweight module.

import { isLocalUrl } from '../shared/web-sources.js';
import { t as chatText } from '../shared/i18n/chat.js';
import { t as commonText } from '../shared/i18n/common.js';

export { isLocalUrl };

export interface LinkSource { paneId?: string; terminalId?: string }

let opener: ((url: string, source: LinkSource) => boolean) | null = null;

export function setLocalLinkOpener(open: (url: string, source: LinkSource) => boolean) { opener = open; }

/** True if the browser panel handled the link. Otherwise the caller opens it as usual. */
export function openLocalLink(url: string, source: LinkSource = {}): boolean {
  return Boolean(opener) && isLocalUrl(url) && opener!(url, source);
}

/** Nonlocal HTTP(S) URLs qualify for external opening. */
export function isOuterWebUrl(text: string): boolean {
  let url: URL;
  try { url = new URL(text); } catch { return false; }
  return (url.protocol === 'http:' || url.protocol === 'https:') && !isLocalUrl(text);
}

/**
 * Reply links and opening original sources share this logic. Check locality separately first.
 * For local URLs try only the browser panel and report the reason via fail if unhandled. Never fall back to external opening. Otherwise open only HTTP(S) in the viewing computer's external browser.
 * On external failure call fail with a clickable URL. Never open other schemes such as mailto.
 */
/** Loopback names that preview-proxy routes to the engine computer. Exclude private networks and .local. */
function isLoopbackUrl(text: string): boolean {
  try {
    const host = new URL(text).hostname.toLowerCase();
    return host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || host === '0.0.0.0' || /^127(\.\d{1,3}){3}$/.test(host);
  } catch { return false; }
}

/**
 * Share click destination logic between openLinkAnywhere and the destination label beside the link.
 * pane uses the browser pane, blocked prevents opening engine-side network addresses here, no-pane means a local URL lacks an available browser pane,
 * external uses the viewing computer's external browser and new-tab opens a web tab. Return null for unsupported addresses such as mailto.
 */
export type LinkTarget = 'pane' | 'blocked' | 'no-pane' | 'external' | 'new-tab';

export function linkTargetOf(url: string): LinkTarget | null {
  if (isLocalUrl(url)) {
    // Remote computer browser panes connect directly to private addresses on the viewer's network. Warn without opening.
    if (window.lair.remote.mode !== 'local' && !isLoopbackUrl(url)) return 'blocked';
    return opener ? 'pane' : 'no-pane';
  }
  if (!isOuterWebUrl(url)) return null;
  return window.lair.appInfo.version === 'web' ? 'new-tab' : 'external';
}

export function openLinkAnywhere(url: string, source: LinkSource, fail: (message: string, link?: string) => void): void {
  if (isLocalUrl(url)) {
    if (linkTargetOf(url) === 'blocked') { fail(chatText('chat.link.remoteNetwork')); return; }
    if (!openLocalLink(url, source)) fail(chatText('chat.link.localOnly'));
    return;
  }
  if (!isOuterWebUrl(url)) return;
  void window.lair.terminal.openLink(url).catch((reason: unknown) => fail(commonText('common.toast.openLinkFailed', { reason: reason instanceof Error ? reason.message : String(reason) }), url));
}
