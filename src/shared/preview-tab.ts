import type { BrowserFillSection, BrowserProfileKind } from './browser-origins';
import type { PageAccess } from './preview-agent';

/**
 * The desktop owns this preview tab and the UI renders it as supplied.
 * Storage is partitioned by projectKey, the registered folder (original project for worktrees) or working directory. folder is the actual opening directory.
 */
export interface PreviewTab {
  id: string;
  projectKey: string;
  folder: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /** Console errors, unhandled exceptions and failed requests. */
  errors: number;
  /** Latest console sequence, omitted when empty. Refresh only on changes, including warnings and evictions at 200 lines. */
  consoleSeq?: number;
  /** Opener tab ID for page popups. */
  openerTabId?: string;
  /** Times a person opened or reopened this popup from its opener. Views showing the opener switch here when it changes. */
  raised?: number;
  /** Conversation owning an agent-created tab. */
  ownerSessionId?: string;
  /** Conversation sharing a user tab. */
  sharedSessionId?: string;
  /** Open page dialog. seq numbers dialogs so a late answer cannot reach the next one. Older hosts omit it. */
  dialog?: { type: 'alert' | 'confirm' | 'prompt' | 'beforeunload'; message: string; defaultPrompt?: string; seq?: number };
  /** Certificate error awaiting a decision to proceed on a local URL. */
  certificate?: { url: string; error: string };
  /** Single-line notice below the tab, e.g. canceled download or failed read. */
  notice?: string;
  /** Latest AI access assessment for the UI block card. Clear on new document commit. */
  pageAccess?: PageAccess;
  /** Chromium code and raw description for the main document error screen. Clear on new document commit. */
  loadError?: { code: number; description: string };
  /**
   * Latest blocked AI navigation to an unapproved external origin. The UI uses this to select text and buttons.
   * The desktop rechecks the per-tab id on click. canAllow enables approval buttons while the AI attempt remains active.
   */
  blocked?: {
    id: number;
    origin: string;
    kind: 'navigate' | 'redirect' | 'popup';
    canAllow?: true;
    /** File block reason. outside means beyond the working directory. popup prevents opening an in-folder file in a new tab. */
    file?: 'outside' | 'popup';
  };
  /** Last display or interaction time in milliseconds. */
  lastUsed: number;
  /** An agent command is running in this tab. */
  agentActive?: boolean;
  /** The latest agent request came from a connected window, web or phone (BrowserCall.remote). Suppress local panel auto-opening on new events. */
  agentRemote?: true;
  /** Host listener process name or tunnel refusal reason while the guest forwards a local URL to the host. */
  tunnel?: { port: number; process?: string; refused?: string };
  /** User-selected width in CSS pixels. Omit for full width. */
  width?: number;
  /** During handoff, the UI finds and answers the conversation's pending browser-handoff approval by tabId. */
  handoff?: { sessionId: string; reason: string; approval?: { id: string; turnId: string; attemptId: string } };
  /**
   * Latest tab download. path is local to that computer. agent downloads use per-conversation app data folders.
   * limit indicates cancellation for exceeding a limit. halted explains interrupted user downloads and is ignored by older clients.
   */
  download?: { id: string; name: string; received: number; total?: number; state: 'progress' | 'done' | 'failed' | 'cancelled' | 'limit'; path?: string; agent?: true; halted?: 'paused' | 'interrupted' };
  /**
   * Last executed agent action. Include viewport-relative point and to (0–1 as in TurnBrowserStep) only if the step log's same check passes.
   * Otherwise mark moved. Render only when doc generation and viewKey from that check match the remote capture.
   */
  agentOp?: {
    sessionId: string; op: string; label: string; outcome: 'done' | 'failed' | 'refused';
    point?: { x: number; y: number }; to?: { x: number; y: number }; moved?: true;
    seq: number; at: number; doc?: number; viewKey?: string;
    /** Action number on this tab within the request attempt, used for the step counter. */
    step?: number;
  };
  /** Current action without input text. step counts actions in this request. Clear on completion. */
  agentNow?: { sessionId: string; op: string; at: number; step?: number };
  /** User input outside the app on an AI-controlled tab will block the next AI modification. */
  userTurn?: true;
  /**
   * User takeover persists across reads and request completion until control is returned.
   * starting blocks remote input during AI cleanup. held means user control. sessionId identifies the conversation using the tab at takeover.
   */
  takeover?: { sessionId: string; state: 'starting' | 'held' };
  /** Automatic return time in host milliseconds during handoff only. User input delays it. */
  giveBackAt?: number;
  /** Keep this agent tab after completion via open's keep option or the tab menu. */
  keep?: true;
  /** Zero-based project position assigned by the tab list owner, pinned tabs first. */
  order?: number;
  /** Tab is pinned. */
  pinned?: true;
  /** Tab is muted. */
  muted?: true;
  /** Tab is playing audio. */
  audible?: true;
  /** Favicon data URL up to 8KB. */
  favicon?: string;
  /** View discarded due to excess hidden tabs. Retain the logical tab and reopen with the same ID on display or use. */
  suspended?: true;
  /** Temporary user zoom factor. Omit at 1 (100%). */
  zoom?: number;
  /** Current site device permission prompt. Queue subsequent prompts per tab and respond via answerPermission. */
  permission?: { id: string; origin: string; kinds: PreviewSitePermissionKind[] };
}

/** Vault states. ready allows use. no-keyring lacks secure OS storage. unavailable indicates a failed check. waiting awaits the window's keyring response. Only ready allows saving and filling. */
export type PreviewVaultState = 'ready' | 'no-keyring' | 'unavailable' | 'waiting';
/** Storage label for a vault list entry in the UI. */
export type PreviewVaultBackend = 'keychain' | 'dpapi' | 'libsecret' | 'kwallet' | 'unknown';
/** Local UI vault list with plaintext usernames and no secrets. never lists origins excluded from save prompts. */
export interface PreviewVaultList {
  state: PreviewVaultState;
  backend: PreviewVaultBackend;
  /** password and code indicate presence only. Code-only entries have password set to false. */
  items: { id: string; origin: string; username: string; createdAt: number; lastUsedAt: number | null; password: boolean; code: boolean }[];
  never: string[];
  /** Profiles in the same storage. Labels are local-only and older peers omit profiles. */
  profiles?: PreviewProfileSummary[];
}

/** Profile summary without values. kinds lists populated field types. */
export interface PreviewProfileSummary { id: string; label: string; kinds: BrowserProfileKind[]; rev: number; updatedAt: number; lastUsedAt: number | null }
/** Nonempty profile values sent to the local UI only when the user opens the edit form. */
export type PreviewProfileValues = Partial<Record<BrowserProfileKind, string>>;
/** Create without id or update only if rev matches. */
export interface PreviewProfileInput { id?: string; rev?: number; label: string; values: PreviewProfileValues }
/** Save failures include concurrent edits (changed), capacity (full), character limit (too-long) and malformed input such as country codes (bad-value). */
export type PreviewProfileSaveResult = { ok: true; id: string } | { ok: false; reason: 'no-keyring' | 'unavailable' | 'broken' | 'full' | 'too-long' | 'bad-value' | 'changed' | 'save-failed' };

/**
 * Register a two-factor code from pasted base32 or otpauth text, a local panel tab QR code or an image selected through the main process.
 * With itemId, attach to that login. Otherwise create a code-only entry for the tab's current origin.
 * For code-only entries, an empty username defaults to the otpauth account name.
 */
export interface PreviewCodeInput { source: 'text' | 'tab' | 'file'; text?: string; tabId?: string; itemId?: string; username?: string;
  /** Main compares the displayed origin with the actual tab origin before QR capture and saving. Return changed on mismatch. */
  origin?: string }
/** Success returns only nonsecret issuer and account names. cancelled indicates image picker dismissal. */
export type PreviewCodeResult = { ok: true; id: string; issuer: string; account: string }
  | { ok: false; reason: 'bad-key' | 'not-totp' | 'no-qr' | 'too-big' | 'bad-origin' | 'busy' | 'cancelled' | 'no-keyring' | 'unavailable' | 'broken' | 'full' | 'save-failed' | 'not-found' | 'changed' };

/**
 * Local profile fill preview. Main retains the single-use planId for 2 minutes.
 * Each section lists profile field types and 40-character page field names. Disable word-based guesses by default. chosen indexes the default section.
 */
export interface PreviewFillPreview {
  planId: string;
  origin: string;
  sections: { kind: BrowserFillSection; fields: { kind: BrowserProfileKind; name: string; guessed: boolean }[] }[];
  chosen: number;
}
/** Fill result with desktop failure code such as no-field, changed or uncertain. */
export type PreviewFillResult = { ok: true; count: number } | { ok: false; code: string };
/**
 * Local lair:browser-login event. logins counts entries for the current origin or loginOrigins. offer proposes saving or updating a matching username.
 * When unavailable is 'no-keyring', explain the missing OS storage in place of the save prompt.
 */
export interface PreviewLoginState {
  tabId: string;
  logins: number;
  /** Key button counts for two-factor entries at this origin and profiles in this storage. Older peers omit them. */
  codes?: number;
  profiles?: number;
  /**
   * Unique eligible login origins from the top document and child frames with detection context in this session. logins totals their saved entries.
   * Filter key menu logins by these origins. Older peers, codes and profiles use only the top origin.
   */
  loginOrigins?: string[];
  /** Non-loopback HTTP origins in loginOrigins to flag in the key menu. Omit when none require a warning. */
  insecureOrigins?: string[];
  /** Flag insecure in the save prompt only for unencrypted HTTP offer.origin. */
  offer: { id: string; origin: string; username: string; update: boolean; insecure?: boolean } | null;
  unavailable?: 'no-keyring';
}

/** Device permissions prompted and remembered per site. Clipboard writes and fullscreen need no prompt. */
export const PREVIEW_SITE_PERMISSION_KINDS = ['camera', 'microphone', 'geolocation', 'notifications', 'clipboard-read', 'midi'] as const;
export type PreviewSitePermissionKind = (typeof PREVIEW_SITE_PERMISSION_KINDS)[number];
/** Remembered permission keyed by storage partition, origin and kind. */
export interface PreviewSitePermission { origin: string; kind: PreviewSitePermissionKind; value: 'allow' | 'block' }
/** once lasts for this tab and document. Persist allow and block. dismiss denies only this request. */
export type PreviewPermissionAnswer = 'once' | 'allow' | 'block' | 'dismiss';

/** CSS pixel widths shared by menus, desktop validation and AI resizing. Full width (null) is implicit. */
export const PREVIEW_WIDTHS = { desktop: 1280, tablet: 768, phone: 390 } as const;

/**
 * Browser shortcut data. browser-shortcuts.ts in the UI and page-basics.ts on desktop match events independently.
 * primary means Cmd on Mac or Ctrl elsewhere without Alt. alt and ctrl require only that modifier (Ctrl+Tab even on Mac). none requires no modifiers.
 * ctrl-alt excludes Cmd for Windows/Linux tab numbers. primary-alt adds Alt (Cmd+Opt on Mac). Omitted shift excludes Shift. Omitted platform covers all OSes.
 * code matches event.code when modifiers change key characters, as with Mac Cmd+Opt+I or shifted brackets.
 * select-tab uses 1–8 by position and 9 for last as in Chrome. Use Ctrl+digit on Mac and Ctrl+Alt+digit elsewhere. Reserve Cmd/Ctrl+digit for pane sets. Disable on web.
 */
export interface PreviewBrowserKey { key: string; shift?: boolean; mod: 'primary' | 'none' | 'alt' | 'ctrl' | 'ctrl-alt' | 'primary-alt'; platform?: 'mac' | 'other'; code?: string; tab?: PreviewBrowserTabNumber }
/** Tab selected by number shortcut, positions 1–8 or the last tab. */
export type PreviewBrowserTabNumber = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 'last';
export const PREVIEW_BROWSER_KEYS = {
  reload: [{ key: 'r', mod: 'primary' }, { key: 'F5', mod: 'none' }],
  'reload-hard': [{ key: 'r', shift: true, mod: 'primary' }, { key: 'F5', shift: true, mod: 'none' }, { key: 'F5', mod: 'primary', platform: 'other' }],
  address: [{ key: 'l', mod: 'primary' }],
  back: [{ key: '[', mod: 'primary', platform: 'mac' }, { key: 'ArrowLeft', mod: 'alt', platform: 'other' }],
  forward: [{ key: ']', mod: 'primary', platform: 'mac' }, { key: 'ArrowRight', mod: 'alt', platform: 'other' }],
  'new-tab': [{ key: 't', mod: 'primary' }],
  'close-tab': [{ key: 'w', mod: 'primary' }],
  'next-tab': [{ key: 'Tab', mod: 'ctrl' }, { key: ']', code: 'BracketRight', shift: true, mod: 'primary' }],
  'previous-tab': [{ key: 'Tab', shift: true, mod: 'ctrl' }, { key: '[', code: 'BracketLeft', shift: true, mod: 'primary' }],
  'select-tab': [
    { key: '1', code: 'Digit1', mod: 'ctrl', platform: 'mac', tab: 1 }, { key: '2', code: 'Digit2', mod: 'ctrl', platform: 'mac', tab: 2 },
    { key: '3', code: 'Digit3', mod: 'ctrl', platform: 'mac', tab: 3 }, { key: '4', code: 'Digit4', mod: 'ctrl', platform: 'mac', tab: 4 },
    { key: '5', code: 'Digit5', mod: 'ctrl', platform: 'mac', tab: 5 }, { key: '6', code: 'Digit6', mod: 'ctrl', platform: 'mac', tab: 6 },
    { key: '7', code: 'Digit7', mod: 'ctrl', platform: 'mac', tab: 7 }, { key: '8', code: 'Digit8', mod: 'ctrl', platform: 'mac', tab: 8 },
    { key: '9', code: 'Digit9', mod: 'ctrl', platform: 'mac', tab: 'last' },
    { key: '1', code: 'Digit1', mod: 'ctrl-alt', platform: 'other', tab: 1 }, { key: '2', code: 'Digit2', mod: 'ctrl-alt', platform: 'other', tab: 2 },
    { key: '3', code: 'Digit3', mod: 'ctrl-alt', platform: 'other', tab: 3 }, { key: '4', code: 'Digit4', mod: 'ctrl-alt', platform: 'other', tab: 4 },
    { key: '5', code: 'Digit5', mod: 'ctrl-alt', platform: 'other', tab: 5 }, { key: '6', code: 'Digit6', mod: 'ctrl-alt', platform: 'other', tab: 6 },
    { key: '7', code: 'Digit7', mod: 'ctrl-alt', platform: 'other', tab: 7 }, { key: '8', code: 'Digit8', mod: 'ctrl-alt', platform: 'other', tab: 8 },
    { key: '9', code: 'Digit9', mod: 'ctrl-alt', platform: 'other', tab: 'last' },
  ],
  devtools: [{ key: 'i', code: 'KeyI', mod: 'primary-alt', platform: 'mac' }, { key: 'i', shift: true, mod: 'primary', platform: 'other' }, { key: 'F12', mod: 'none' }],
} as const satisfies Record<string, readonly PreviewBrowserKey[]>;
export type PreviewBrowserKeyAction = keyof typeof PREVIEW_BROWSER_KEYS;

/**
 * Main forwards only the focused page shortcut (new, close, next, previous or numbered tab) because the UI knows which tab is visible.
 * show-tab is not a key. It shows tabId itself, a tab that left a small window or was opened from one.
 */
export type PreviewBrowserTabKeyAction = 'new-tab' | 'close-tab' | 'next-tab' | 'previous-tab' | 'select-tab' | 'show-tab';
/** Only select-tab includes the target tab number. asked marks a show-tab that a person asked for, so it may open the panel. */
export interface PreviewBrowserTabKey { tabId: string; action: PreviewBrowserTabKeyAction; tab?: PreviewBrowserTabNumber; asked?: boolean }

/** Menu shortcut labels on the right for Mac and other platforms. */
export const PREVIEW_BROWSER_MENU_KEYS = {
  back: { mac: 'Cmd+[', other: 'Alt+Left' },
  forward: { mac: 'Cmd+]', other: 'Alt+Right' },
  reload: { mac: 'Cmd+R', other: 'Ctrl+R' },
  find: { mac: 'Cmd+F', other: 'Ctrl+F' },
  'zoom-in': { mac: 'Cmd+=', other: 'Ctrl+=' },
  'zoom-out': { mac: 'Cmd+-', other: 'Ctrl+-' },
  'zoom-reset': { mac: 'Cmd+0', other: 'Ctrl+0' },
  'new-tab': { mac: 'Cmd+T', other: 'Ctrl+T' },
  'close-tab': { mac: 'Cmd+W', other: 'Ctrl+W' },
  devtools: { mac: 'Cmd+Alt+I', other: 'Ctrl+Shift+I' },
} as const;

/** Change tab zoom by one step. */
export type PreviewZoomStep = 'in' | 'out' | 'reset';

/** In-page search. forward controls direction. next advances an existing query or starts fresh when false. Echo the UI's incrementing gen in results. */
export interface PreviewFindOptions { forward: boolean; next: boolean; gen: number }
/** finalUpdate results only. reset clears counts after main navigation, tab closure or stop. */
export interface PreviewFound { tabId: string; gen: number; active: number; matches: number; reset?: true }
/** Focused page shortcuts. Cmd/Ctrl+F opens find. Cmd/Ctrl+G handles next/previous during search. */
export interface PreviewFindShortcut { tabId: string; action: 'open' | 'next' | 'previous' }

/** Available page context menu items only. */
export const PREVIEW_PAGE_MENU_ITEMS = ['link-new-tab', 'link-copy', 'image-save', 'image-copy', 'selection-copy', 'selection-to-chat', 'back', 'forward', 'reload', 'find', 'inspect'] as const;
export type PreviewPageMenuItem = (typeof PREVIEW_PAGE_MENU_ITEMS)[number];

/**
 * Page menu request. Return the lookup token on execution. gen records the surface generation.
 * x and y are CSS pixels in the menu document, adjusted for app window zoom.
 * Only web remote menus supply copy with link or selection text for the local clipboard.
 */
export interface PreviewPageMenu { tabId: string; token: string; gen: number; x: number; y: number; items: PreviewPageMenuItem[]; copy?: { link?: string; selection?: string } }
/** pageAction returns selected chat text (up to 10,000 characters), source title and URL with account keys masked, and find to open the search bar. */
export interface PreviewPageActionResult { text?: string; find?: true; source?: { url: string; title: string } }

/** User download list status. */
export const PREVIEW_DOWNLOAD_STATES = ['progress', 'paused', 'interrupted', 'done', 'failed', 'cancelled'] as const;
export type PreviewDownloadState = (typeof PREVIEW_DOWNLOAD_STATES)[number];
/**
 * live indicates a DownloadItem still active in this run. Entries restored after restart are never live.
 * Omit URLs over 8,192 characters because truncation changes destinations. sessionId identifies the owning or sharing conversation at download start.
 */
export interface PreviewDownloadEntry {
  id: string; name: string; url?: string; origin: string; path?: string; state: PreviewDownloadState; live: boolean; canResume: boolean;
  received: number; total?: number; startedAt: number; endedAt?: number; missing?: true; sessionId?: string; tabId?: string;
}
/** show reveals a completed file in its folder. The UI sends only an ID and main resolves the path from its table. */
export const PREVIEW_DOWNLOAD_ACTIONS = ['pause', 'resume', 'cancel', 'show', 'remove', 'clear-finished'] as const;
export type PreviewDownloadAction = (typeof PREVIEW_DOWNLOAD_ACTIONS)[number];
/** AI download actions exclude show because it requires a shell decision. */
export const PREVIEW_DOWNLOAD_AI_ACTIONS = ['pause', 'resume', 'cancel', 'remove', 'clear-finished'] as const satisfies readonly PreviewDownloadAction[];
/** Notify changes to one entry (entry) or its removal (removed). */
export type PreviewDownloadsChange = { projectKey: string; entry: PreviewDownloadEntry } | { projectKey: string; removed: string[] };
/** gone means unknown ID, busy prevents deleting an active download, missing means absent file and not-allowed indicates invalid state. */
export type PreviewDownloadControlResult = { ok: true } | { ok: false; reason: 'gone' | 'busy' | 'missing' | 'not-allowed' };

/** History actor filter for listing and deletion. */
export const PREVIEW_HISTORY_WHO = ['all', 'user', 'agent'] as const;
export type PreviewHistoryWho = (typeof PREVIEW_HISTORY_WHO)[number];
/** History deletion range of 1 hour, 1 day, 1 week, 4 weeks or all time. */
export const PREVIEW_HISTORY_RANGES = ['hour', 'day', 'week', 'month', 'all'] as const;
export type PreviewHistoryRange = (typeof PREVIEW_HISTORY_RANGES)[number];
/** History entries hidden from the calling conversation expose only id, who, at and origin. Omit url, title and sid. */
export interface PreviewHistoryEntry { id: string; at: number; who: 'user' | 'agent'; origin: string; url?: string; title?: string; sid?: string }
export interface PreviewHistoryPage { entries: PreviewHistoryEntry[]; nextOffset?: number }
/** List up to 100 entries. Main derives viewer from call context independently of UI arguments. */
export interface PreviewHistoryQuery { query?: string; who?: PreviewHistoryWho; offset?: number; limit?: number; viewer?: string; id?: string }
/** History page size and maximum entries per scope. */
export const PREVIEW_HISTORY_PAGE_LIMIT = 100;
export const PREVIEW_HISTORY_ROW_LIMIT = 10_000;
export type PreviewHistoryDeleteTarget = { ids: string[] } | { range: PreviewHistoryRange; who: PreviewHistoryWho };
export const PREVIEW_HISTORY_DELETE_FAILURES = ['failed', 'bad-request'] as const;
export type PreviewHistoryDeleteResult = { ok: true; removed: number } | { ok: false; reason: (typeof PREVIEW_HISTORY_DELETE_FAILURES)[number] };
export interface PreviewHistorySuggestion { url: string; title: string }
/** visit covers new visits and title changes. Only remove clears address suggestions. */
export const PREVIEW_HISTORY_CHANGE_KINDS = ['visit', 'remove'] as const;
export interface PreviewHistoryChange { projectKey: string; kind: (typeof PREVIEW_HISTORY_CHANGE_KINDS)[number] }

/** Project bookmark with a title of up to 300 characters. */
export interface PreviewBookmark { id: string; url: string; title: string; addedAt: number }
export const PREVIEW_BOOKMARK_ACTIONS = ['add', 'update', 'remove'] as const;
export type PreviewBookmarkAction =
  | { action: 'add'; url: string; title: string }
  | { action: 'update'; id: string; title?: string; url?: string }
  | { action: 'remove'; id: string };
/** full exceeds 500 bookmarks. too-long exceeds 8,192 URL characters. unsupported excludes non-HTTP(S) or credentials. gone means missing ID, duplicate an existing URL and failed a general error such as closed storage. unavailable protects unreadable files. save-failed rolls back failed writes. */
export const PREVIEW_BOOKMARK_FAILURES = ['full', 'too-long', 'unsupported', 'gone', 'duplicate', 'failed', 'unavailable', 'save-failed'] as const;
export type PreviewBookmarkControlResult = { ok: true; bookmark?: PreviewBookmark } | { ok: false; reason: (typeof PREVIEW_BOOKMARK_FAILURES)[number] };
export interface PreviewBookmarksChange { projectKey: string; bookmarks: PreviewBookmark[] }

/** Quote picked elements in the UI because text comes from the page. image is a cropped JPEG data URL. */
export interface PreviewPick {
  tabId: string; url: string; at: number; selector: string; tag: string; text: string; html: string;
  styles: Record<string, string>; rect: { x: number; y: number; width: number; height: number }; source?: string; component?: string; image?: string;
}

/** Console entry. network indicates a failed request. */
export interface PreviewConsoleEntry { seq: number; at: number; level: 'error' | 'warning' | 'exception' | 'network'; text: string; url?: string; line?: number }

/** Address candidates include terminal URLs (detected), listening worktree ports (ports) and recent project URLs (recent). */
export interface PreviewCandidates { detected: string[]; ports: string[]; recent: string[] }

/** Main window CSS pixels. Desktop multiplies by window zoom to obtain window DIPs. */
export interface PreviewBounds { x: number; y: number; width: number; height: number }

/** Browser rendering surface. Increment gen on each move. */
export interface PreviewSurfaceState { surface: 'panel' | 'window'; gen: number; preparing: boolean; restore?: true }

/** Separate local desktop window, unavailable on web and phone. */
export interface PreviewBrowserWindowBridge {
  /** Current state with restore:true once on startup if a window needs restoring. */
  state(): Promise<PreviewSurfaceState>;
  /** Prepare a single-use name (lair-browser-window- plus random token). Return null if open or pending. restore preserves focus. */
  request(restore?: boolean): Promise<{ name: string } | null>;
  /** After rendering the window.open('about:blank', name) child, desktop moves the view and returns committed state or null without a registered pending window. */
  ready(): Promise<PreviewSurfaceState | null>;
  /** Return to the panel using the window close handler. */
  giveBack(): Promise<void>;
  /** Bring forward without focus via showInactive and moveTop. */
  front(): Promise<void>;
  /** Move into the primary display workArea using monitor disconnection recovery. */
  toPrimary(): Promise<void>;
  onSurface(handler: (state: PreviewSurfaceState) => void): () => void;
  /** Resend bounds after host window movement, resizing or scale changes. */
  onRelayout(handler: () => void): () => void;
}
