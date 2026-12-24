// Handle popup policy and opening for window.open, targeted links and form targets.
// Precreate an approved tab view for Electron to use its webContents, preserving opener, window.name, postMessage and window.close.
// Inject only needed fields and functions independent of tab types and services.
import type { HandlerDetails, WebContents, WebContentsView, WebFrameMain, WindowOpenHandlerResponse } from 'electron';
import type { PreviewTab } from '../../shared/preview-tab';
import { lastHumanPress, noteHumanPress } from './human-input';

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
  /** Opened by a person, so views showing the opener switch to it. */
  raised?: true;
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

/** Ownership and popup fields of a new tab. */
export function tabOrigin(options: { owner?: string; opener?: string; raised?: true }): Pick<PreviewTab, 'ownerSessionId' | 'openerTabId' | 'raised'> {
  return {
    ...(options.owner ? { ownerSessionId: options.owner } : {}),
    ...(options.opener ? { openerTabId: options.opener } : {}),
    ...(options.raised ? { raised: 1 } : {}),
  };
}

/** A page opens or navigates its popup this long after a press at most, e.g. after a server round trip. */
const POPUP_PRESS_MS = 10_000;
const justPressed = (tab: object): boolean => Date.now() - lastHumanPress(tab) <= POPUP_PRESS_MS;

/** A person answers a page dialog. The page may go on to open a window, as after a click. */
export async function answerPageDialog(tab: { view: WebContentsView }, accept: boolean, text: string | undefined): Promise<void> {
  noteHumanPress(tab);
  await tab.view.webContents.debugger.sendCommand('Page.handleJavaScriptDialog', { accept, ...(typeof text === 'string' ? { promptText: text } : {}) });
}

interface LinkedTab {
  closed: boolean;
  suspended: boolean;
  shown: boolean;
  remoteLease: unknown;
  view: WebContentsView;
  info: Pick<PreviewTab, 'id' | 'openerTabId' | 'raised'>;
}

/** Press on the opener that each popup view was opened by. Its first navigations belong to that press. */
const openedBy = new WeakMap<object, number>();

/** Conversation acting in a tab. Confirmed manual control and all other cases belong to the user. */
const agentSessionOf = <T extends PopupTab<G>, G extends PopupGuard>(deps: { humanControl(tab: T): boolean }, tab: T): string | undefined =>
  deps.humanControl(tab) ? undefined : tab.info.ownerSessionId ?? (tab.run ? tab.guard?.sessionId : undefined);

/**
 * Reusing a named window, by window.open or a form target, skips the window-open handler. It shows only as a navigation of the popup
 * started by a frame of the opener. Count it as raised if a person has just pressed the opener again.
 */
export function popupReopened<T extends PopupTab<G> & LinkedTab, G extends PopupGuard>(deps: { humanControl(tab: T): boolean }, popup: T, opener: T | undefined, initiator: WebFrameMain | null | undefined): boolean {
  if (!opener || opener.closed || opener.suspended || !initiator || !justPressed(opener)) return false;
  if (openedBy.get(popup.view) === lastHumanPress(opener) || agentSessionOf(deps, opener)) return false;
  const contents = opener.view.webContents;
  if (contents.isDestroyed() || initiator.top?.frameTreeNodeId !== contents.mainFrame.frameTreeNodeId) return false;
  popup.info.raised = (popup.info.raised ?? 0) + 1;
  return true;
}

/** Suspending the opener would cut window.opener while its popup, e.g. an identity check, is on screen. */
export function popupOnScreen(tabs: Iterable<LinkedTab>, opener: LinkedTab): boolean {
  for (const tab of tabs) if (tab.info.openerTabId === opener.info.id && !tab.closed && (tab.shown || tab.remoteLease)) return true;
  return false;
}

export function handlePopup<T extends PopupTab<G>, G extends PopupGuard, M>(deps: PopupDeps<T, G, M>, tab: T, { url, disposition }: Pick<HandlerDetails, 'url' | 'disposition'>): WindowOpenHandlerResponse {
  // Allow about:blank for windows populated after opening. Continue blocking javascript:, data:, file:, blob: and similar schemes.
  if (url !== 'about:blank' && (!deps.isWebUrl(url) || !deps.admit(tab, url))) {
    deps.blocked(tab, url);
    return { action: 'deny' };
  }
  // Popups from agent tabs or actions inherit the caller conversation and origin grants. Confirmed manual control and all other cases create user tabs.
  const agentSession = agentSessionOf(deps, tab);
  const guard = agentSession && tab.guard ? { ...tab.guard, origins: new Set(tab.guard.origins) } : undefined;
  // Bring only windows a person asked for to the front. Modified and middle clicks ask for a background tab.
  const raised = !agentSession && disposition !== 'background-tab' && justPressed(tab);
  const open = (target: string, view?: WebContentsView): Promise<T> => deps.createTab(tab.info.projectKey, tab.info.folder, target, { owner: agentSession, opener: tab.info.id, ...(raised ? { raised: true as const } : {}), guard, firstMark: deps.markOf(tab), ...(view ? { view } : {}) });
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
      openedBy.set(view, lastHumanPress(tab));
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
