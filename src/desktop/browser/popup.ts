// Handle popup policy and opening for window.open, targeted links and form targets.
// Precreate an approved tab view for Electron to use its webContents, preserving opener, window.name, postMessage and window.close.
// Inject only needed fields and functions independent of tab types and services.
import type { HandlerDetails, WebContents, WebContentsView, WebFrameMain, WindowOpenHandlerResponse } from 'electron';
import type { PreviewTab } from '../../shared/preview-tab';
import { lastHumanPress, lastPressRemote, noteHumanPress } from './human-input';
import { noteDialogAnswer } from './page-dialog';
import type { PopupSize } from './popup-window';

export interface PopupGuard { sessionId: string; origins: Set<string> }

/** Fields read from the opening tab. */
export interface PopupTab<G extends PopupGuard> {
  partition: string;
  shown: boolean;
  run: unknown;
  guard: G | null;
  info: { id: string; projectKey: string; folder: string; ownerSessionId?: string; openerTabId?: string };
}

/** Popup subset of createTab options. */
export interface PopupOptions<G extends PopupGuard, M> {
  owner?: string;
  /** Undefined when a small window opened it after the tab it came from was closed. */
  opener: string | undefined;
  /** Opened by a person, so views showing the opener switch to it. */
  raised?: true;
  guard?: G;
  firstMark: M;
  view?: WebContentsView;
  /** Open in a small window of this size instead of a tab. */
  popup?: PopupSize;
}

export interface PopupDeps<T extends PopupTab<G>, G extends PopupGuard, M> {
  isWebUrl(url: string): boolean;
  /** Check origin or navigation permission and increment the tab's blocked count on rejection. */
  admit(tab: T, url: string): boolean;
  markOf(tab: T): M;
  /** Confirmed manual control through takeover or handoff creates unowned manual popups. */
  humanControl(tab: T): boolean;
  /** Is the tab shown in its own small window? */
  inWindow(tab: T): boolean;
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
  opened(sessionId: string, created: T, opener: T, url: string): void;
}

/** Ownership and popup fields of a new tab. */
export function tabOrigin(options: { owner?: string; opener?: string | undefined; raised?: true }): Pick<PreviewTab, 'ownerSessionId' | 'openerTabId' | 'raised'> {
  return {
    ...(options.owner ? { ownerSessionId: options.owner } : {}),
    ...(options.opener ? { openerTabId: options.opener } : {}),
    ...(options.raised ? { raised: 1 } : {}),
  };
}

/** A page opens or navigates its popup this long after a press at most, e.g. after a server round trip. */
const POPUP_PRESS_MS = 10_000;
const justPressed = (tab: object): boolean => Date.now() - lastHumanPress(tab) <= POPUP_PRESS_MS;

/** A person answers a page dialog, here or on another screen (remote). The page may go on to open a window, as after a click. */
export async function answerPageDialog(tab: { view: WebContentsView; info: Pick<PreviewTab, 'dialog'> }, accept: boolean, text: string | undefined, seq: number | undefined, remote = false): Promise<void> {
  // A late answer must not reach the page's next dialog, which the person has not seen.
  if (seq === undefined || tab.info.dialog?.seq !== seq) return;
  noteDialogAnswer(tab);
  noteHumanPress(tab, remote);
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

/** Tab that opened each popup view, and the press it was opened by. The first navigations of the popup belong to that press. */
const openedBy = new WeakMap<object, { opener: object; press: number }>();
/** The tab that opened this one. info.openerTabId names a panel tab instead when that was a small window. */
export const openerOf = <T extends LinkedTab>(tab: T): T | undefined => openedBy.get(tab.view)?.opener as T | undefined;

/** Conversation acting in a tab. Confirmed manual control and all other cases belong to the user. */
const agentSessionOf = <T extends PopupTab<G>, G extends PopupGuard>(deps: { humanControl(tab: T): boolean }, tab: T): string | undefined =>
  deps.humanControl(tab) ? undefined : tab.info.ownerSessionId ?? (tab.run ? tab.guard?.sessionId : undefined);

/**
 * Reusing a named window, by window.open or a form target, skips the window-open handler. It shows only as a navigation of the popup
 * started by a frame of the opener. Count it as raised if a person has just pressed the opener again.
 */
export function popupReopened<T extends PopupTab<G> & LinkedTab, G extends PopupGuard>(deps: { humanControl(tab: T): boolean }, popup: T, initiator: WebFrameMain | null | undefined): boolean {
  const opener = openerOf(popup);
  if (!opener || opener.closed || opener.suspended || !initiator || !justPressed(opener)) return false;
  if (openedBy.get(popup.view)?.press === lastHumanPress(opener) || agentSessionOf(deps, opener)) return false;
  const contents = opener.view.webContents;
  if (contents.isDestroyed() || initiator.top?.frameTreeNodeId !== contents.mainFrame.frameTreeNodeId) return false;
  popup.info.raised = (popup.info.raised ?? 0) + 1;
  return true;
}

/** Suspending the opener would cut window.opener while its popup, e.g. an identity check, is on screen. */
export function popupOnScreen(tabs: Iterable<LinkedTab>, opener: LinkedTab): boolean {
  for (const tab of tabs) if ((tab.info.openerTabId === opener.info.id || openerOf(tab) === opener) && !tab.closed && (tab.shown || tab.remoteLease)) return true;
  return false;
}

/** Electron copies width, height, left and top from the window options and defaults the size. */
function popupSize(options: Electron.BrowserWindowConstructorOptions): PopupSize {
  const number = (value: unknown): number | undefined => { const parsed = Number.parseInt(String(value), 10); return Number.isFinite(parsed) ? parsed : undefined; };
  const [x, y] = [number(options.x), number(options.y)];
  return { width: number(options.width) ?? 800, height: number(options.height) ?? 600, ...(x === undefined ? {} : { x }), ...(y === undefined ? {} : { y }) };
}

export function handlePopup<T extends PopupTab<G>, G extends PopupGuard, M>(deps: PopupDeps<T, G, M>, tab: T, { url, disposition, features }: Pick<HandlerDetails, 'url' | 'disposition' | 'features'>): WindowOpenHandlerResponse {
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
  // Window options mean a small window, such as an identity check. Show it only over the page the person is using at this computer.
  const small = raised && disposition === 'new-window' && features !== '' && tab.shown && !lastPressRemote(tab);
  // The panel does not list small windows. What they open belongs to the panel tab they came from.
  const opener = deps.inWindow(tab) ? tab.info.openerTabId : tab.info.id;
  const open = (target: string, view: WebContentsView, popup?: PopupSize): Promise<T> => deps.createTab(tab.info.projectKey, tab.info.folder, target, { owner: agentSession, opener, ...(raised ? { raised: true as const } : {}), guard, firstMark: deps.markOf(tab), view, ...(popup ? { popup } : {}) });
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
      openedBy.set(view, { opener: tab, press: lastHumanPress(tab) });
      const contents = view.webContents;
      // Modified and middle clicks lack an adoptable popup and window.opener, so the tab opens the URL directly.
      void open(adopted ? '' : url, view, small ? popupSize(options) : undefined).then(created => {
        deps.announce(created);
        // Exclude unowned popups such as manual handoffs. Bind ownership from the newly created tab.
        const owner = created.info.ownerSessionId;
        if (owner) deps.opened(owner, created, tab, url);
      }, error => {
        deps.notice(tab, deps.errorText(error));
        if (!contents.isDestroyed()) contents.close({ waitForBeforeUnload: false });
      });
      return view.webContents;
    },
  };
}
