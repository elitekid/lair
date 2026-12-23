// Handle popup policy and opening for window.open, targeted links and form targets.
// Precreate an approved tab view for Electron to use its webContents, preserving opener, window.name, postMessage and window.close.
// Inject only needed fields and functions independent of tab types and services.
import type { WebContents, WebContentsView, WindowOpenHandlerResponse } from 'electron';

export interface PopupGuard { sessionId: string; origins: Set<string> }

/** Fields read from the opening tab. */
export interface PopupTab<G extends PopupGuard> {
  partition: string;
  run: unknown;
  guard: G | null;
  info: { id: string; projectKey: string; folder: string; ownerSessionId?: string };
}

/** Popup subset of createTab options. */
export interface PopupOptions<G extends PopupGuard, M> {
  owner?: string;
  opener: string;
  guard?: G;
  firstMark: M;
  view?: WebContentsView;
}

export interface PopupDeps<T extends PopupTab<G>, G extends PopupGuard, M> {
  isWebUrl(url: string): boolean;
  /** Check origin or navigation permission and increment the tab's blocked count on rejection. */
  admit(tab: T, url: string): boolean;
  markOf(tab: T): M;
  /** Confirmed manual control through takeover or handoff creates unowned manual popups. */
  humanControl(tab: T): boolean;
  /** With adopt, the view takes over the popup page already created by Electron. */
  newView(partition: string, adopt?: WebContents): WebContentsView;
  createTab(projectKey: string, folder: string, url: string, options: PopupOptions<G, M>): Promise<T>;
  notice(tab: T, text: string): void;
  /** Record only the blocked popup origin in tab navigation history and notify the UI. */
  blocked(tab: T, url: string): void;
  errorText(error: unknown): string;
  /** Notify the UI of tab creation. */
  announce(created: T): void;
  /** Queue an owned popup event for the owning conversation's next result. */
  opened(sessionId: string, created: T, openerTabId: string, url: string): void;
}

export function handlePopup<T extends PopupTab<G>, G extends PopupGuard, M>(deps: PopupDeps<T, G, M>, tab: T, url: string): WindowOpenHandlerResponse {
  // Allow about:blank for windows populated after opening. Continue blocking javascript:, data:, file:, blob: and similar schemes.
  if (url !== 'about:blank' && (!deps.isWebUrl(url) || !deps.admit(tab, url))) {
    deps.blocked(tab, url);
    return { action: 'deny' };
  }
  // Popups from agent tabs or actions inherit the caller conversation and origin grants. Confirmed manual control and all other cases create user tabs.
  const agentSession = deps.humanControl(tab) ? undefined : tab.info.ownerSessionId ?? (tab.run ? tab.guard?.sessionId : undefined);
  const guard = agentSession && tab.guard ? { ...tab.guard, origins: new Set(tab.guard.origins) } : undefined;
  const open = (target: string, view?: WebContentsView): Promise<T> => deps.createTab(tab.info.projectKey, tab.info.folder, target, { owner: agentSession, opener: tab.info.id, guard, firstMark: deps.markOf(tab), ...(view ? { view } : {}) });
  return {
    action: 'allow',
    // As in Chrome, popups remain independent after parent suspension or close.
    outlivesOpener: true,
    // Override navigation focus on adopted agent popup webContents as in newView. Manual popups receive focus as in Chrome.
    // Apply disableHtmlFullscreenWindowResize as in newView to keep popup fullscreen from enlarging the app window.
    overrideBrowserWindowOptions: { webPreferences: { ...(agentSession ? { focusOnNavigation: false } : {}), disableHtmlFullscreenWindowResize: true } },
    // Adopt Electron's opener-linked options.webContents to display the actual popup page. Electron navigates directly.
    createWindow: options => {
      const adopted = (options as { webContents?: WebContents }).webContents;
      const view = deps.newView(tab.partition, adopted);
      const contents = view.webContents;
      // Modified and middle clicks lack an adoptable popup and window.opener, so the tab opens the URL directly.
      void open(adopted ? '' : url, view).then(created => {
        deps.announce(created);
        // Exclude unowned popups such as manual handoffs. Bind ownership from the newly created tab.
        const owner = created.info.ownerSessionId;
        if (owner) deps.opened(owner, created, tab.info.id, url);
      }, error => {
        deps.notice(tab, deps.errorText(error));
        if (!contents.isDestroyed()) contents.close({ waitForBeforeUnload: false });
      });
      return view.webContents;
    },
  };
}
