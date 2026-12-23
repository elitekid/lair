// Central checks for browser library, address suggestions and save options in web windows using the relay bridge.
// Check only for callable methods. The bridge exposes them on supported connections, so the UI never inspects capability strings.
// For connected desktop windows with a hybrid bridge, when librarySideHost in browser-bridge.ts selects the remote host, treat its relay bridge
// like a web window bridge so the same checks, downloads and reconnection subscriptions work remotely.
import type { PreviewBrowserBridge } from '../shared/contracts.js';
import type { BrowserLibraryReceiveBridge } from '../shared/web-gap-bridge.js';
import { hostLibraryBridge, librarySideHost, mixedBridge, tabSideHost } from './browser-bridge.js';
import { inputBlockReason, inputOpen } from './view-only.js';

type WebBridge = PreviewBrowserBridge & BrowserLibraryReceiveBridge;

/** Bridge reading the host library, either the web window bridge or the hybrid bridge's host relay when selected. Otherwise undefined. */
function webBridge(): WebBridge | undefined {
  const bridge = window.lair.browser as WebBridge | undefined;
  if (bridge?.relay) return bridge;
  return mixedBridge() && librarySideHost() ? hostLibraryBridge() : undefined;
}

/** Are downloads, history and bookmarks all callable on the bridge? */
function hasLibrary(bridge: WebBridge | undefined): boolean {
  return bridge !== undefined
    && typeof bridge.downloads === 'function' && typeof bridge.downloadControl === 'function'
    && typeof bridge.history === 'function' && typeof bridge.historyDelete === 'function' && typeof bridge.historySuggest === 'function'
    && typeof bridge.bookmarks === 'function' && typeof bridge.bookmarkControl === 'function';
}

/** Web library access requires reading the host library and callable downloads, history and bookmarks methods on a supported connection. */
export function webLibrary(): boolean {
  return hasLibrary(webBridge());
}

/**
 * Check host library availability for navigation regardless of side. Use webLibrary() on web and require all library methods on the hybrid host bridge.
 */
export function hostLibraryAvailable(): boolean {
  const bridge = window.lair.browser as WebBridge | undefined;
  return bridge?.relay ? webLibrary() : hasLibrary(hostLibraryBridge());
}

/**
 * Reason a read-only web window with library access blocks changes, or empty if allowed.
 * Check only when reading the host library on web or the remote side of a connected window. Never block local library operations.
 */
export function webChangeBlock(): string {
  return webLibrary() && !inputOpen() ? inputBlockReason() : '';
}

/** Fetch completed downloads locally only if exposed on web or for a selected host tab, ignoring settings page pinning. */
export function webReceive(): ((projectKey: string, id: string) => Promise<string>) | undefined {
  const web = window.lair.browser as WebBridge | undefined;
  const bridge = web?.relay ? web : mixedBridge() && tabSideHost() ? hostLibraryBridge() : undefined;
  return bridge && hasLibrary(bridge) && typeof bridge.downloadReceive === 'function' ? (projectKey, id) => bridge.downloadReceive!(projectKey, id) : undefined;
}

/** Subscribe to reconnection and return an unsubscribe function, or a no-op if unsupported. */
export function onWebResync(listener: () => void): () => void {
  const bridge = webBridge();
  return bridge && webLibrary() && typeof bridge.onLibraryResync === 'function' ? bridge.onLibraryResync(listener) : () => undefined;
}
