// Preview browser UI bridge and remote view contracts re-exported by contracts.ts.
// Remote fingerprints cover these types and constants. Keep logic and display text elsewhere.
import type { BrowserImportInput, BrowserImportPicked, BrowserImportProgress, BrowserImportResult, BrowserImportSources } from './browser-import';
import type { BrowserStorageMode, BrowserStorageSwitch } from './browser-origins';
import type {
  PreviewBookmark, PreviewBookmarkAction, PreviewBookmarkControlResult, PreviewBookmarksChange,
  PreviewHistoryChange, PreviewHistoryDeleteResult, PreviewHistoryDeleteTarget, PreviewHistoryPage, PreviewHistoryQuery, PreviewHistorySuggestion,
  PreviewBounds, PreviewBrowserWindowBridge, PreviewCandidates, PreviewConsoleEntry, PreviewDownloadAction, PreviewDownloadControlResult, PreviewDownloadEntry, PreviewDownloadsChange,
  PreviewBrowserTabKey, PreviewFindOptions, PreviewFindShortcut, PreviewFound, PreviewPageActionResult, PreviewPageMenu,
  PreviewPageMenuItem, PreviewPermissionAnswer, PreviewPick, PreviewSitePermission, PreviewSitePermissionKind, PreviewTab, PreviewZoomStep,
  PreviewLoginState, PreviewVaultList,
  PreviewCodeInput, PreviewCodeResult, PreviewFillPreview, PreviewFillResult, PreviewProfileInput, PreviewProfileSaveResult, PreviewProfileValues,
} from './preview-tab';

/** Mockup selection (data-lair-choice label and data-lair-question heading for multiple questions) and the tab owner's conversation ID. */
export interface PreviewChoice { tabId: string; sessionId: string; label: string; question?: string }

/** History entry with offset relative to the current page (negative for back) and query secrets masked in url. */
export interface PreviewNavEntry { offset: number; title: string; url: string }
/** Per-tab back and forward lists, each nearest first with up to NAV_HISTORY_LIMIT entries. */
export interface PreviewNavHistory { back: PreviewNavEntry[]; forward: PreviewNavEntry[] }
/** Per-direction history limit shared by UI, desktop and AI commands. */
export const NAV_HISTORY_LIMIT = 15;

/** Tab copy attachment statuses shared with preload validation. */
export const PREVIEW_ATTACH_CHECK_STATES = ['same', 'changed', 'closed', 'unknown'] as const;
export type PreviewAttachCheckState = (typeof PREVIEW_ATTACH_CHECK_STATES)[number];
/** Status with tab ID, masked URL and title at copy time. */
export interface PreviewAttachCheckEntry { state: PreviewAttachCheckState; tabId: string; url: string; title: string }
/** Map attachment IDs to checks. Omit IDs missing from the main process table so the UI treats them as ordinary attachments. */
export type PreviewAttachCheck = Record<string, PreviewAttachCheckEntry>;
/** Updated conversation snapshot (Snap) and new attachment ID, or null if the ID cannot be found. */
export interface PreviewTabAttach<Snap = unknown> { snapshot: Snap; attachmentId: string | null }

/** Core UI bridge. Keep attachImage, which returns a conversation snapshot, on PreviewBrowserBridge in contracts.ts to avoid circular imports. */
export interface PreviewBrowserBridgeBase<Snap = unknown> {
  /**
   * Attach the selected tab's body to this conversation as Markdown on the local desktop.
   * Main rechecks project membership and excludes tabs owned by other conversations. Use UI language only if the instruction language is unavailable.
   * Just before sending, attachCheck reports unchanged, changed, closed or unknown for attachments tracked by main.
   */
  attachTab?(sessionId: string, tabId: string, language?: 'ko' | 'en'): Promise<PreviewTabAttach<Snap>>;
  attachCheck?(sessionId: string, attachmentIds: string[]): Promise<PreviewAttachCheck>;
  /**
   * Capture this tab or normalized rect (0–1) at native resolution as a board card via the web relay ('remote-browser-copy').
   * Local windows use lair:board-capture-browser and lair:board-pick-browser-area.
   */
  boardShot?(tabId: string, boardId: string, rect?: RemoteBrowserRect): Promise<{ cardId: string }>;
  /** Project tabs in opening order. */
  tabs(projectKey: string, options?: { restore?: boolean }): Promise<PreviewTab[]>;
  /** Open a user tab, blank for an empty URL. Throw a user-facing reason for blocked URLs or excess tabs. */
  open(projectKey: string, folder: string, url: string, focus?: boolean): Promise<PreviewTab>;
  navigate(tabId: string, target: { url: string; focus?: boolean } | { action: 'back' | 'forward' | 'reload' | 'reload-hard' | 'stop' }): Promise<void>;
  close(tabId: string): Promise<void>;
  /**
   * Read and navigate back/forward history by PreviewNavEntry offset on the local desktop. Web and connected windows hide these lists.
   * navigateHistory rejects entries whose masked URL has changed since listing. Callers without a list send undefined instead of an empty URL.
   */
  navHistory?(tabId: string): Promise<PreviewNavHistory>;
  navigateHistory?(tabId: string, offset: number, url?: string): Promise<void>;
  /** Local desktop tab bar actions, hidden elsewhere. move uses a zero-based project toIndex. reopenClosed returns null without a closed tab. */
  pin?(tabId: string, on: boolean): Promise<void>;
  mute?(tabId: string, on: boolean): Promise<void>;
  move?(tabId: string, toIndex: number): Promise<void>;
  duplicate?(tabId: string): Promise<PreviewTab>;
  reopenClosed?(projectKey: string, folder: string): Promise<PreviewTab | null>;
  /**
   * Take control from the AI (on) or return it (off). Takeover waits for AI operations to finish cleanup.
   * Throw for tabs outside agent use. keep preserves agent tabs after requests. Web and connected windows use matching relay methods.
   */
  takeover?(tabId: string, on: boolean): Promise<void>;
  keep?(tabId: string, on: boolean): Promise<void>;
  /** Dismiss blocked navigation on the local desktop only if id still matches the current blocked record. */
  dismissBlocked?(tabId: string, id: number): Promise<void>;
  /** Both local allow buttons send only tab ID, block ID and scope. The desktop derives folder, origin and attempt from tab data. */
  allowBlockedOrigin?(tabId: string, id: number, scope: 'once' | 'project'): Promise<void>;
  /** Local chat chip thumbnail with agentOp sequence seq at capture. Return null on failure or changes during capture. */
  thumb?(tabId: string): Promise<{ image: string; seq: number } | null>;
  /** When a request closes its agent tab, the panel shows a notice and reopen action. */
  onTidied?(listener: (event: { projectKey: string; sessionId: string; count: number; limit?: true }) => void): () => void;
  /** Show this tab here and hide others without detaching views. A null tabId hides all on location or window changes. */
  show(tabId: string | null, bounds?: PreviewBounds, gen?: number): void;
  /** Report local panel focus changes across tabs, toolbar, address bar and page. Without this hook retain app zoom and shortcuts. */
  setPanelActive?(active: boolean): void;
  /** Hide the tab and return its last frame as a data URL or null on failure. A stale surface gen returns null without changes. */
  cover(tabId: string, gen?: number): Promise<string | null>;
  console(tabId: string): Promise<PreviewConsoleEntry[]>;
  /** seq is the number of the dialog the person saw. Ignored unless that dialog is still open. */
  answerDialog(tabId: string, accept: boolean, text: string | undefined, seq: number | undefined): Promise<void>;
  continueCertificate(tabId: string): Promise<void>;
  /** Clear project cookies, storage and cache after UI confirmation. Return false without clearing if mode differs from expected or is changing. */
  clearData(projectKey: string, expected?: BrowserStorageMode): Promise<boolean>;
  /** Read or change local storage mode, reopening tabs at the same URLs. Leave connected computers unchanged. */
  storageMode(): Promise<BrowserStorageMode>;
  setStorageMode(mode: BrowserStorageMode): Promise<BrowserStorageSwitch>;
  devtools(tabId: string): Promise<void>;
  /** Open the current URL in the system browser. */
  openExternal(tabId: string): Promise<void>;
  /** Share a user tab with this conversation or pass null to stop. Throw for agent tabs. */
  share(tabId: string, sessionId: string | null): Promise<void>;
  /** Toggle element picking. Clicks trigger onPick. Esc, navigation or disabling triggers onPickEnd. */
  pick(tabId: string, on: boolean): Promise<void>;
  onPick(listener: (pick: PreviewPick) => void): () => void;
  onPickEnd(listener: (tabId: string) => void): () => void;
  /** User selected a mockup option in a conversation-owned tab. Only the local desktop shows the banner. */
  onChoice?(listener: (choice: PreviewChoice) => void): () => void;
  /** Toggle area selection. Release triggers onArea with a cropped PNG/JPEG data URL (image omitted on failure), then onPickEnd. */
  area(tabId: string, on: boolean): Promise<void>;
  onArea(listener: (event: { tabId: string; image?: string }) => void): () => void;
  /** Report the focused page's tab ID on Cmd/Ctrl+Shift+C to toggle picking. */
  onPickToggle(listener: (tabId: string) => void): () => void;
  /** Report the focused page's tab ID on Cmd/Ctrl+Shift+T to reopen a closed tab locally. */
  onReopenShortcut?(listener: (tabId: string) => void): () => void;
  /** Report the focused page's tab ID on Cmd/Ctrl+D to add or edit a bookmark locally like the star button. */
  onBookmarkShortcut?(listener: (tabId: string) => void): () => void;
  /** Tab viewport width (null for full, 390 or 768), reflected in tab width. Unavailable to agent tools. */
  setWidth(tabId: string, width: number | null): Promise<void>;
  /** Cancel a running tab download or reveal a finished file in its folder. */
  downloadCancel(tabId: string): Promise<void>;
  downloadShow(tabId: string): Promise<void>;
  /** First local URL detected in terminal output. folder is the terminal working directory. Also populates candidates.detected. */
  onDetected(listener: (event: { terminalId: string; folder: string; url: string }) => void): () => void;
  /** ports lists starting worktree ports. Return only listening ports at offsets +0 through +9 in each block. */
  candidates(projectKey: string, folder: string, ports?: number[]): Promise<PreviewCandidates>;
  /**
   * Local desktop controls hidden on web and connected windows.
   * zoom moves one step and updates tab zoom. find requires a visible tab without an active agent operation and reports through onFound.
   * stopFind also works on hidden tabs. pageAction requires an onPageMenu token and item. savePdf returns a path or null on cancellation or failure.
   * answerPermission uses the tab permission ID. sitePermissions and removeSitePermission use current project storage.
   */
  zoom?(tabId: string, step: PreviewZoomStep): Promise<void>;
  find?(tabId: string, text: string, options: PreviewFindOptions): Promise<void>;
  stopFind?(tabId: string): Promise<void>;
  pageAction?(tabId: string, token: string, action: PreviewPageMenuItem): Promise<PreviewPageActionResult>;
  print?(tabId: string): Promise<void>;
  savePdf?(tabId: string): Promise<string | null>;
  answerPermission?(tabId: string, id: string, answer: PreviewPermissionAnswer): Promise<void>;
  sitePermissions?(projectKey: string): Promise<PreviewSitePermission[]>;
  removeSitePermission?(projectKey: string, origin: string, kind: PreviewSitePermissionKind): Promise<void>;
  /** User downloads. Act by ID only, return refusal reasons and report changes via onDownloadsChanged. */
  downloads?(projectKey: string, check?: boolean): Promise<PreviewDownloadEntry[]>;
  downloadControl?(projectKey: string, id: string, action: PreviewDownloadAction): Promise<PreviewDownloadControlResult>;
  onDownloadsChanged?(listener: (change: PreviewDownloadsChange) => void): () => void;
  /**
   * Local desktop history, bookmarks and address suggestions.
   * history pages newest first (limit up to 100) and returns all entries for UI calls. historyDelete removes selected IDs or time/actor matches and cleans recent URLs.
   * historySuggest returns up to 5 address suggestions. Allow 500 bookmarks per project. bookmarkControl returns refusal reasons.
   * onHistoryChanged identifies affected projects only. onBookmarksChanged supplies the full list.
   */
  history?(projectKey: string, query: PreviewHistoryQuery): Promise<PreviewHistoryPage>;
  historyDelete?(projectKey: string, target: PreviewHistoryDeleteTarget): Promise<PreviewHistoryDeleteResult>;
  historySuggest?(projectKey: string, text: string): Promise<PreviewHistorySuggestion[]>;
  bookmarks?(projectKey: string): Promise<PreviewBookmark[]>;
  bookmarkControl?(projectKey: string, action: PreviewBookmarkAction): Promise<PreviewBookmarkControlResult>;
  onHistoryChanged?(listener: (change: PreviewHistoryChange) => void): () => void;
  onBookmarksChanged?(listener: (change: PreviewBookmarksChange) => void): () => void;
  /**
   * Login vault for local desktop users only.
   * vaultList omits secrets from project entries. vaultDelete removes by ID, vaultForget removes a suppressed origin and vaultFill accepts only an entry ID for the tab.
   * loginAnswer responds to a save offer by offerId. onLogin reports tab vault state changes.
   */
  vaultList?(projectKey: string): Promise<PreviewVaultList>;
  vaultDelete?(projectKey: string, ids: string[]): Promise<void>;
  vaultForget?(projectKey: string, origins: string[]): Promise<void>;
  vaultFill?(tabId: string, id: string, part?: 'login' | 'code'): Promise<void>;
  /**
   * Two-factor codes and profiles for local desktop users only. vaultCode registers a key from text or a QR code in a tab or image file.
   * vaultCodeRemove deletes the code and any code-only entry. vaultCodeCopy generates and copies the code in main without exposing it to the UI.
   * profileGet supplies edit values. profileSave and profileRemove persist changes. profileFillPreview previews the tab plan. profileFill uses the selected section and enabled preview indices (on).
   */
  vaultCode?(projectKey: string, input: PreviewCodeInput): Promise<PreviewCodeResult>;
  /** Cancel QR registration when the dialog closes. Discard canceled registrations. */
  vaultCodeCancel?(): Promise<void>;
  /** Reject on vault corruption or write failure. Also applies to profileRemove. */
  vaultCodeRemove?(projectKey: string, id: string): Promise<void>;
  vaultCodeCopy?(projectKey: string, id: string): Promise<{ ok: boolean }>;
  /** Import other browsers' logins for local desktop users only. Signatures match BrowserImportBridge. */
  importSources?(projectKey: string): Promise<BrowserImportSources>;
  importPick?(projectKey: string): Promise<BrowserImportPicked | null>;
  importStart?(projectKey: string, input: BrowserImportInput): Promise<BrowserImportResult>;
  importCancel?(): Promise<void>;
  importDeleteFile?(token: string): Promise<boolean>;
  onImportProgress?(listener: (progress: BrowserImportProgress) => void): () => void;
  profileGet?(projectKey: string, id: string): Promise<PreviewProfileValues | null>;
  profileSave?(projectKey: string, input: PreviewProfileInput): Promise<PreviewProfileSaveResult>;
  profileRemove?(projectKey: string, ids: string[]): Promise<void>;
  /** error carries a fill failure code for UI translation. */
  profileFillPreview?(tabId: string, profileId: string): Promise<PreviewFillPreview | { error: string }>;
  profileFill?(tabId: string, planId: string, section: number, on: number[]): Promise<PreviewFillResult>;
  loginAnswer?(tabId: string, offerId: string, answer: 'save' | 'skip' | 'never'): Promise<void>;
  onLogin?(listener: (state: PreviewLoginState) => void): () => void;
  /** Fetch all tab vault states once when subscribing to onLogin to recover missed events. */
  loginStates?(): Promise<PreviewLoginState[]>;
  onFound?(listener: (event: PreviewFound) => void): () => void;
  onFindShortcut?(listener: (event: PreviewFindShortcut) => void): () => void;
  /** Cmd/Ctrl+L on a focused page requests focus for its address bar. */
  onFocusAddress?(listener: (tabId: string) => void): () => void;
  /** Local new, close, next and previous tab shortcuts while the page has focus. */
  onTabKey?(listener: (event: PreviewBrowserTabKey) => void): () => void;
  onPageMenu?(listener: (event: PreviewPageMenu) => void): () => void;
  /** Tab change or closure. */
  onTab(listener: (tab: PreviewTab | { id: string; closed: true }) => void): () => void;
  /** Remote web view. Render the viewport from captures when available. */
  relay?: RemoteBrowserRelay;
  /** Separate window on the local desktop only. */
  window?: PreviewBrowserWindowBridge;
  /** Chrome extension tab view on desktop or via the connected computer on web. Unavailable on phones. */
  chrome?: import('./browser-chrome').ChromeBridgeApi;
}

/** Rectangle relative to the last capture (0–1). */
export interface RemoteBrowserRect { x: number; y: number; width: number; height: number }
/** Remote browser input with x and y relative to the latest capture (0–1). */
export type RemoteBrowserInput =
  // press pairs right-button down and up by UI owner and sequence (up to 64 characters). page-menu retrieves only the resulting menu.
  | { type: 'mouse'; phase: 'down' | 'up' | 'move'; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number; press?: string; modifiers?: Array<'shift' | 'control' | 'alt' | 'meta'> }
  | { type: 'wheel'; x: number; y: number; dx: number; dy: number }
  | { type: 'key'; key: string; modifiers?: Array<'shift' | 'control' | 'alt' | 'meta'> }
  | { type: 'text'; text: string };
/** Viewer inner dimensions in CSS pixels and devicePixelRatio. Hosts match supplied capture dimensions or retain legacy behavior if omitted. */
export interface RemoteBrowserView { width: number; height: number; scale: number }
export type RemoteBrowserRequest =
  // Without projectKey, list open tabs across projects without restoring any.
  | { action: 'tabs'; projectKey?: string }
  | { action: 'capture'; tabId: string; since?: string; owner?: string; view?: RemoteBrowserView }
  | { action: 'console'; tabId: string }
  | { action: 'candidates'; projectKey: string; folder: string; ports?: number[] }
  | { action: 'view-end'; tabId: string }
  | { action: 'open'; projectKey: string; folder: string; url: string }
  | { action: 'navigate'; tabId: string; target: { url: string } | { action: 'back' | 'forward' | 'reload' | 'reload-hard' | 'stop' } }
  | { action: 'close'; tabId: string }
  | { action: 'share'; tabId: string; sessionId: string | null }
  | { action: 'takeover'; tabId: string; on: boolean }
  | { action: 'width'; tabId: string; width: number | null }
  // seq repeats dialog.seq of the tab. Hosts from version 69 refuse answers without it.
  | { action: 'dialog'; tabId: string; accept: boolean; text?: string; seq?: number }
  | { action: 'certificate'; tabId: string }
  | { action: 'clear-data'; projectKey: string; expectedMode?: BrowserStorageMode }
  | { action: 'download-cancel'; tabId: string }
  | { action: 'input'; tabId: string; input: RemoteBrowserInput }
  | { action: 'pick-at'; tabId: string; x: number; y: number; peek?: boolean }
  | { action: 'download-fetch'; tabId: string; id: string }
  | { action: 'attach'; sessionId: string; source: { tabId: string; name?: string; rect?: RemoteBrowserRect } | { dataUrl: string; name?: string } }
  // Require hosts advertising 'remote-browser-page'. Each UI generates one random owner string of up to 64 characters.
  | { action: 'pin'; tabId: string; on: boolean }
  | { action: 'mute'; tabId: string; on: boolean }
  | { action: 'move'; tabId: string; toIndex: number }
  | { action: 'duplicate'; tabId: string }
  | { action: 'reopen'; projectKey: string; folder: string }
  | { action: 'keep'; tabId: string; on: boolean }
  | { action: 'zoom'; tabId: string; step: PreviewZoomStep }
  | { action: 'find'; tabId: string; owner: string; text: string; options: PreviewFindOptions }
  | { action: 'find-stop'; tabId: string; owner: string }
  | { action: 'page-menu'; tabId: string; press: string }
  | { action: 'page-action'; tabId: string; token: string; item: PreviewPageMenuItem }
  | { action: 'pdf'; tabId: string }
  // Require 'remote-browser-copy' on the host. All three actions require change access.
  | { action: 'attach-tab'; sessionId: string; tabId: string; language?: 'ko' | 'en' }
  | { action: 'attach-check'; sessionId: string; attachmentIds: string[] }
  | { action: 'board-shot'; tabId: string; boardId: string; rect?: RemoteBrowserRect }
  // Require 'remote-browser-library' on the host. The first five actions use view access and the last five use change.
  | { action: 'downloads'; projectKey: string; check?: boolean }
  | { action: 'history'; projectKey: string; query: Omit<PreviewHistoryQuery, 'viewer'> }
  | { action: 'history-suggest'; projectKey: string; text: string }
  | { action: 'bookmarks'; projectKey: string }
  | { action: 'storage-mode' }
  | { action: 'download-control'; projectKey: string; id: string; control: Exclude<PreviewDownloadAction, 'show'> }
  | { action: 'download-receive'; projectKey: string; id: string }
  | { action: 'history-delete'; projectKey: string; target: PreviewHistoryDeleteTarget }
  | { action: 'bookmark-control'; projectKey: string; control: PreviewBookmarkAction }
  | { action: 'set-storage-mode'; mode: BrowserStorageMode }
  // Require 'remote-browser-login-offers'. Both actions carry usernames and require change access. Reject remote 'never' answers.
  | { action: 'login-states'; projectKey?: string }
  | { action: 'login-answer'; tabId: string; offerId: string; answer: 'save' | 'skip' }
  // Chrome extension tabs require authenticated web with 'remote-browser-chrome' or connected windows with 'remote-browser-chrome-desktop'. Status, view, ack and stop use view access. Input requires change.
  | { action: 'chrome-state' }
  | { action: 'chrome-view'; id: string; maxWidth: number; maxHeight: number; front?: boolean }
  | { action: 'chrome-ack'; streamId: string; frameId: number }
  | { action: 'chrome-stop'; streamId: string }
  | { action: 'chrome-input'; input: import('./browser-chrome').ChromeInput };
/** Required host features by action. base needs no flag. page, copy, library, login and chrome correspond to remote-browser-{page,copy,library,login-offers,chrome}. The gateway permits view on read-only devices and restricts change. tsc requires each union member here. src/logic/remote-browser-actions.ts derives the view set. */
export const REMOTE_BROWSER_ACTION_GROUPS: Readonly<Record<RemoteBrowserRequest['action'], { readonly group: 'base' | 'page' | 'copy' | 'library' | 'login' | 'chrome'; readonly access: 'view' | 'change' }>> = {
  tabs: { group: 'base', access: 'view' }, capture: { group: 'base', access: 'view' }, console: { group: 'base', access: 'view' },
  candidates: { group: 'base', access: 'view' }, 'view-end': { group: 'base', access: 'view' }, open: { group: 'base', access: 'change' },
  navigate: { group: 'base', access: 'change' }, close: { group: 'base', access: 'change' }, share: { group: 'base', access: 'change' },
  takeover: { group: 'base', access: 'change' }, width: { group: 'base', access: 'change' }, dialog: { group: 'base', access: 'change' },
  certificate: { group: 'base', access: 'change' }, 'clear-data': { group: 'base', access: 'change' }, 'download-cancel': { group: 'base', access: 'change' },
  input: { group: 'base', access: 'change' }, 'pick-at': { group: 'base', access: 'view' }, 'download-fetch': { group: 'base', access: 'change' },
  attach: { group: 'base', access: 'change' },
  pin: { group: 'page', access: 'change' }, mute: { group: 'page', access: 'change' }, move: { group: 'page', access: 'change' },
  duplicate: { group: 'page', access: 'change' }, reopen: { group: 'page', access: 'change' }, keep: { group: 'page', access: 'change' },
  zoom: { group: 'page', access: 'change' }, find: { group: 'page', access: 'view' }, 'find-stop': { group: 'page', access: 'view' },
  'page-menu': { group: 'page', access: 'change' }, 'page-action': { group: 'page', access: 'change' }, pdf: { group: 'page', access: 'change' },
  'attach-tab': { group: 'copy', access: 'change' }, 'attach-check': { group: 'copy', access: 'change' }, 'board-shot': { group: 'copy', access: 'change' },
  downloads: { group: 'library', access: 'view' }, history: { group: 'library', access: 'view' }, 'history-suggest': { group: 'library', access: 'view' },
  bookmarks: { group: 'library', access: 'view' }, 'storage-mode': { group: 'library', access: 'view' }, 'download-control': { group: 'library', access: 'change' },
  'download-receive': { group: 'library', access: 'change' }, 'history-delete': { group: 'library', access: 'change' },
  'bookmark-control': { group: 'library', access: 'change' }, 'set-storage-mode': { group: 'library', access: 'change' },
  'login-states': { group: 'login', access: 'change' }, 'login-answer': { group: 'login', access: 'change' },
  'chrome-state': { group: 'chrome', access: 'view' }, 'chrome-view': { group: 'chrome', access: 'view' }, 'chrome-ack': { group: 'chrome', access: 'view' },
  'chrome-stop': { group: 'chrome', access: 'view' }, 'chrome-input': { group: 'chrome', access: 'change' },
};
/** input result. copied holds selected text read before dispatching the key. */
export interface RemoteBrowserInputDone { copied?: string }
/** Compare the tab's find epoch with capture findEpoch to discard late results. Timed-out or superseded requests return null. */
export interface RemoteBrowserFound { active: number; matches: number; epoch: number }
/** page-menu provides link and selection for copying. Return null if this press produced no menu. */
export interface RemoteBrowserPageMenu { token: string; items: PreviewPageMenuItem[]; link?: string; selection?: string }
/** pick-at uses a normalized box (0–1). peek omits pick. */
export interface RemoteBrowserPickAt { tag: string; box: RemoteBrowserRect; pick?: PreviewPick }
/** Remote download result. Only connected desktop windows include the saved path. */
export interface RemoteBrowserFetched { name: string; path?: string }
/** Capture returns only same if unchanged since the supplied frame. image uses data:image/jpeg;base64. Omit doc generation and viewKey if they changed during capture. */
// Hosts advertising 'remote-browser-page' include the tab's findEpoch. Clear UI match counts when it changes.
export type RemoteBrowserCapture =
  | { same: true; etag: string; tab: PreviewTab; findEpoch?: number }
  | { same?: false; etag: string; image: string; width: number; height: number; tab: PreviewTab; doc?: number; viewKey?: string; findEpoch?: number };
export interface RemoteBrowserRelay {
  capture(tabId: string, since?: string, view?: RemoteBrowserView): Promise<RemoteBrowserCapture>;
  /** Send one input. Copy and cut return the host page selection in copied, omitted for older hosts or empty selections. */
  input(tabId: string, input: RemoteBrowserInput): Promise<RemoteBrowserInputDone | void>;
  /** Stop viewing this tab and release the host parking lease. Ignore failures. */
  viewEnd(tabId: string): void;
  /** Look up an element at normalized image coordinates (0–1) or return null. peek returns only tag and box for display. */
  pickAt(tabId: string, x: number, y: number, peek?: boolean): Promise<RemoteBrowserPickAt | null>;
  /** Retrieve a completed tab download by ID on this device. */
  fetchDownload(tabId: string, id: string): Promise<RemoteBrowserFetched>;
  /** Take or return control. Older hosts reject this operation. */
  takeover?(tabId: string, on: boolean): Promise<void>;
  /** Notify onPageMenu subscribers of this press's menu at local CSS pixel coordinates x/y. Skip notification if absent. */
  pageMenu?(tabId: string, press: string, x: number, y: number): Promise<void>;
  /** Forward the remote view's find shortcut to onFindShortcut subscribers. */
  findShortcut?(tabId: string, action: 'open' | 'next' | 'previous'): void;
}
