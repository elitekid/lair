/** View and control host browser tabs via remote:browser using the renderer's relay bridge. */
import type { PreviewBrowserBridge, RemoteBrowserRelay } from '../shared/contracts';
import { REMOTE_BROWSER_VIEW_ACTIONS } from '../logic/remote-browser-actions';
import type { BrowserLibraryReceiveBridge } from '../shared/web-gap-bridge';
import { createRelayBrowser } from '../renderer/relay-browser';
import { createWebChrome, type WebChromeDeps } from './bridge-chrome';
import { t } from '../shared/i18n/browser';
import { WebUiError, triggerBrowserDownload } from './util';

type Call = (channel: string, args: unknown[], override?: { mutate: boolean; long?: boolean }) => Promise<unknown>;

/** The web bridge and UI ship separately. Determine availability from the handshake without importing UI checks. */
export interface BrowserDeps {
  call: Call;
  enabled(): boolean;
  /** Check remote-browser-page on each call because handshake features arrive after connection. */
  page?(): boolean;
  /** Check remote-browser-copy on each call because handshake features arrive after connection. */
  copy?(): boolean;
  /** Check remote-browser-library on each call because handshake features arrive after connection. */
  library?(): boolean;
  /** Check remote-browser-login-offers on each call because handshake features arrive after connection. */
  login?(): boolean;
  /** Subscribe to host browser changes and handshakes. Return an unsubscribe function. */
  events?(listener: (channel: string, args: unknown[]) => void): () => void;
  /** Expose browser.chrome when the Chrome extension tab viewer is available (bridge-chrome.ts). */
  chrome?: Omit<WebChromeDeps, 'call'>;
}

export function createWebBrowser(deps: BrowserDeps): PreviewBrowserBridge & BrowserLibraryReceiveBridge & { relay: RemoteBrowserRelay } {
  const { call } = deps;
  const browser = createRelayBrowser({
    send: request => call('remote:browser', [request], { mutate: !REMOTE_BROWSER_VIEW_ACTIONS.has(request.action) }),
    fail: message => new WebUiError(message),
    enabled: deps.enabled,
    page: deps.page,
    copy: deps.copy,
    library: deps.library,
    login: deps.login,
    events: deps.events,
    fetchDownload: async request => {
      const got = await call('remote:browser', [request], { mutate: true, long: true }) as { downloadId?: string; name?: string } | null;
      if (!got?.downloadId || !got.name) throw new WebUiError(t('browser.remote.fetchFailed'));
      triggerBrowserDownload(`/lair/web/download/${encodeURIComponent(got.downloadId)}`, got.name);
      return { name: got.name };
    },
  });
  // Add one property in place to avoid spreading the relay bridge's many getters.
  if (deps.chrome) browser.chrome = createWebChrome({ call, enabled: deps.chrome.enabled, events: deps.chrome.events });
  return browser;
}
