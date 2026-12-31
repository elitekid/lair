// The backend forwards preview browser tool calls to the desktop, which runs them in a tab and returns results.
// The desktop handles URL normalization, origins and tab binding. The backend manages approvals, modes, limits and logs.

import type { SentFrom } from './core-types';
import type { BrowserActionRisk, BrowserApprovalFill, BrowserApprovalOp, BrowserRiskModes } from './browser-origins';
import type { BrowserWait } from './browser-wait';

export type BrowserAction =
  /** Include project preview candidates from terminal detection and recent URLs. */
  | { op: 'list'; candidates?: boolean }
  /** keep preserves the tab after the request for results or reuse. */
  /** target 'chrome' opens the extension's dedicated Lair window. Otherwise use the Lair browser. The desktop chooses a connection if browserId is absent. */
  | { op: 'open'; url: string; keep?: boolean; target?: 'chrome'; browserId?: string }
  | { op: 'navigate'; tabId: string; url?: string; action?: 'back' | 'forward' | 'reload' | 'reload-hard' }
  /**
   * mode defaults to tree. offset counts traversed lines in tree and characters in markdown. diff rejects it. Only markdown supports whole to read the entire body.
   * Restrict tree reads to one subtree by ref or selector. A selector uses the first match in the top document.
   */
  | { op: 'read'; tabId: string; mode?: BrowserReadMode; offset?: number; whole?: boolean; ref?: string; selector?: string }
  /** Specify exactly one of ref, selector, text (optional one-based nth) or x/y in pixels of this conversation's latest screenshot of this tab. */
  /** Only the backend adds a one-use grant after risk approval. Never derive it from tool arguments. Also applies to type, press and dialog. */
  | { op: 'click'; tabId: string; ref?: string; selector?: string; text?: string; nth?: number; x?: number; y?: number; button?: 'left' | 'right'; double?: boolean; grant?: string }
  | { op: 'type'; tabId: string; ref?: string; text: string; html?: string; submit?: boolean; paste?: boolean; grant?: string }
  | { op: 'press'; tabId: string; key: string; grant?: string }
  | { op: 'dialog'; tabId: string; accept: boolean; text?: string; grant?: string }
  | { op: 'screenshot'; tabId: string }
  | { op: 'console'; tabId: string }
  // Additional agent browser operations.
  | { op: 'hover'; tabId: string; ref?: string; selector?: string }
  | { op: 'scroll'; tabId: string; ref?: string; direction?: 'up' | 'down' | 'left' | 'right'; pages?: number }
  | { op: 'fill'; tabId: string; fields: BrowserFillField[] }
  /**
   * files contains absolute paths to temporary copies the backend validated and created from the working directory. The desktop submits only these paths.
   * meta lists sizes and SHA-256 hashes computed from copied bytes in files order. grant follows the usual approval rules.
   */
  | { op: 'upload'; tabId: string; ref: string; files: string[]; meta?: Array<{ size: number; sha256: string }>; grant?: string }
  | { op: 'network'; tabId: string; requestId?: string; failedOnly?: boolean; contains?: string; all?: boolean }
  /** Choose text, top-document CSS selector or ref. gone waits for disappearance, otherwise require visible, nonzero size. Expired refs return stale. */
  | { op: 'wait'; tabId: string; text?: string; selector?: string; ref?: string; gone?: boolean; seconds?: number }
  | { op: 'close'; tabId: string }
  | { op: 'resize'; tabId: string; width: 'full' | 'desktop' | 'tablet' | 'phone' }
  /** start hands the tab to the user and returns immediately. end releases user control, including takeovers. turn.browser.waits tracks waiting. */
  | { op: 'handoff-start'; tabId: string; reason: string }
  | { op: 'handoff-end'; tabId: string; result: 'done' | 'agent' | 'cancel' }
  // Additional tab and request operations.
  /** Evaluate one expression (1–10000 characters) in the main world of a local agent tab. */
  | { op: 'evaluate'; tabId: string; expression: string }
  /** Require both endpoints to be visible at once. */
  | { op: 'drag'; tabId: string; from: BrowserPoint; to: BrowserPoint }
  /** List agent downloads for this request across tabs. wait ranges from 0 to 15 seconds. */
  | { op: 'downloads'; wait?: number }
  /** browser_screenshot with boardId adds a full PNG as an image card. It changes the board, so exclude it from read-only actions. */
  | { op: 'board-shot'; tabId: string; boardId: string }
  /** browser_downloads cancel stops a running download in this tab and requires write access. */
  | { op: 'download-cancel'; tabId: string }
  /** browser_console devtools opens a separate developer tools window for the user and requires write access. */
  | { op: 'devtools'; tabId: string }
  /** Read-only vault list for the tab's current origin. Include ID, masked username and last use only. */
  | { op: 'logins'; tabId: string }
  /**
   * Fill a saved login. As for click, only the backend adds a one-use grant after user approval. Tool arguments cannot supply it.
   * part 'code' generates and fills the entry's two-factor code. The default is login.
   */
  | { op: 'fill-login'; tabId: string; id: string; part?: 'login' | 'code'; grant?: string }
  /** Read-only profiles in tab storage. Include only sequential IDs, field types and last use. Exclude labels and values. */
  | { op: 'profiles'; tabId: string }
  | { op: 'cookies'; tabId: string }
  | { op: 'clear-site-data'; tabId: string; kinds?: import('./browser-site-data').SiteDataKind[] }
  /** Fill a profile using the section number from a needs-section refusal. grant follows fill-login. */
  | { op: 'fill-profile'; tabId: string; id: string; section?: number; grant?: string };

/** browser_read modes shared by the tool schema enum and validation. */
export const BROWSER_READ_MODES = ['tree', 'diff', 'markdown'] as const;
export type BrowserReadMode = (typeof BROWSER_READ_MODES)[number];

/** Drag endpoint specified by exactly one of ref, selector or x/y in screenshot pixels. */
export interface BrowserPoint { ref?: string; selector?: string; x?: number; y?: number }

/** Give either a ref or a label with optional one-based nth. Only multi-select controls use values. */
export interface BrowserFillField { ref?: string; label?: string; nth?: number; value?: string; values?: string[] }

/** Read operations requiring no external change log. */
export const READ_ONLY_OPS: ReadonlySet<BrowserAction['op']> = new Set(['list', 'read', 'screenshot', 'console',
  'network', 'wait', 'handoff-start', 'handoff-end',
  'downloads',
  'logins', 'profiles', 'cookies']);

/** Backend command to the desktop (kind 'browser-call'). */
export interface BrowserCall {
  kind: 'browser-call';
  callId: string;
  /** Backend run generation. The desktop runs commands only for the current generation. */
  generation: string;
  sessionId: string;
  turnId: string;
  attemptId: string;
  /** Actual working directory and project key derived from it by the backend using browser-panel rules. */
  projectKey: string;
  folder: string;
  /** Previous working root whose tabs were inherited when the first regular chat request finalized an automatic folder. */
  chatFolderRoot?: string;
  /** Optional output directory granted to this conversation for this request. browser_open can also open files under it. */
  outputFolder?: string;
  /** External origins allowed permanently for the project or only for this attempt (e.g. https://example.com). */
  projectOrigins: string[];
  attemptOrigins: string[];
  /** Allow this attempt's agent downloads in app data. Keep blocking them for legacy Codex conversations. */
  agentDownloads?: boolean;
  /** Allow post-action capture based on backend image counts, reservations and steps for the request. Otherwise send only the label. */
  stepImage?: boolean;
  /** board-shot sender. The desktop rechecks access using app gateway rules just before saving and rejects unknown senders. */
  sentFrom?: SentFrom;
  /** A connected window, web or phone initiated the request or AI instruction chain. The desktop copies this to tab.agentRemote. */
  remote?: true;
  /** For list(candidates), the backend reads the assigned port from the authoritative conversation worktree record. */
  port?: number;
  /** Conversation instruction language for results and errors returned to the engine. */
  language: 'ko' | 'en';
  /** Project risk exemptions ('origin|kind'). Skip prompts only if all matching kinds are exempt and none requires human action. */
  actionGrants?: string[];
  /** Backend approval mode in project, computer, default order. If absent, use the defaults table. */
  riskModes?: BrowserRiskModes & { autoApproveOrigins?: boolean };
  action: BrowserAction;
}

/** Reason an action log image is missing. */
export type BrowserStepNoImage = 'external' | 'user-tab' | 'human' | 'limit' | 'dialog' | 'closed' | 'changed' | 'failed';

/**
 * The desktop provides a label, image and coordinates. The backend decides whether to record a step and handles numbering, limits and storage.
 * Exclude typed text, scripts, secret field names and printable keys from label.
 */
export interface BrowserStepReport {
  label: string;
  /** Post-action base64 JPEG (long edge up to 1280px, at most 250KB). Require all image checks and matching before/after state. */
  image?: { data: string; width: number; height: number };
  /** The screenshot result meets the same image requirements and may serve as the step image. */
  useCapture?: boolean;
  noImage?: BrowserStepNoImage;
  /** Coordinates normalized to the viewport at dispatch (0–1), including to for drags. */
  point?: { x: number; y: number };
  to?: { x: number; y: number };
  /** Coordinates omitted because the document, scroll position or viewport changed after the action. */
  moved?: boolean;
}

/** On interruption, completion, pause or shutdown, the backend tells the desktop to drop queued commands, end waits and cancel open dialogs in conversation tabs. */
export interface BrowserCancel {
  kind: 'browser-cancel'; sessionId: string; turnId: string; attemptId: string; reason: 'stopped' | 'ended' | 'user' | 'call';
  /** Cancel only the specified call if withdrawn by the engine, otherwise the entire attempt. */
  callId?: string;
}

/**
 * The backend confirms conversation deletion, worktree cleanup or project removal. Close agent tabs owned by the conversation,
 * under folders or matching projectKeys. Stop sharing user tabs with the conversation but leave them open.
 */
export interface BrowserForget { kind: 'browser-forget'; sessionIds: string[]; folders: string[]; projectKeys: string[] }

/**
 * done means the action was sent and the page had time to settle. The intended change remains unverified.
 * needs-origin awaits external origin approval before open/navigation. refused gives the policy reason in text. stale indicates an expired reference. user indicates user interaction.
 * needs-approval awaits human approval before dispatching a risky action. risk describes the target.
 */
export type BrowserOutcome = 'done' | 'navigated' | 'dialog' | 'blocked' | 'timeout' | 'needs-origin' | 'refused' | 'stale' | 'user' | 'cancelled' | 'needs-approval';

/**
 * The desktop binds the single-use approval token to attempt, tab, document generation, frame, action, target signature and user intervention generation.
 * target includes page name (120 characters), type text summary (120, omitted for secrets) and dialog message (200).
 * image shows the current viewport as base64 JPEG (long edge up to 1280px, at most 250KB). rect bounds the target relative to it (0–1).
 */
export interface BrowserRisk {
  risks: BrowserActionRisk[];
  op: BrowserApprovalOp;
  token: string;
  /** Structured fill fields. Exclude raw page content. */
  fill?: BrowserApprovalFill;
  /** Flag unencrypted HTTP origins for login or code fills in the UI. */
  insecure?: boolean;
  origin: string;
  url: string;
  target?: { role: string; name: string };
  destination?: string;
  text?: string;
  dialog?: string;
  image?: { data: string; width: number; height: number };
  rect?: { x: number; y: number; width: number; height: number };
  /** Upload file names and byte sizes only. Omit full paths. */
  files?: Array<{ name: string; size: number }>;
}

/** Site access independent of outcome. Report denial, human verification, login, throttling or inconclusive abnormal status. Omit for normal access. */
export type PageAccess = 'blocked' | 'challenge' | 'login' | 'rate_limited' | 'unknown';

/** Desktop result to backend (kind 'browser-result'). */
export interface BrowserResult {
  kind: 'browser-result';
  callId: string;
  outcome: BrowserOutcome;
  noDownloads?: boolean;
  /** Korean response for the model, up to 8KB. */
  text: string;
  tabId?: string;
  /** Origin awaiting approval and original URL for needs-origin. */
  origin?: string;
  url?: string;
  /** Base64 screenshot JPEG for the engine and 320px thumbnail for the log. */
  image?: { data: string; width: number; height: number; thumb: string };
  /** Page after the action. */
  page?: { url: string; title: string; newErrors: number };
  /** Navigations blocked during this call. */
  blocked?: number;
  /** Whether a browser_run program may catch this failure and go on. Unset means only for stale results. */
  retryable?: boolean;
  /** Count dispatched clicks, typing, keys, navigation and dialog responses as interactions on the result card. */
  acted?: boolean;
  /** handoff-end reason. closed means tab closure, unshared means sharing stopped or changed, and ended means end arrived. */
  handoff?: 'closed' | 'unshared' | 'ended';
  /** active suspends actions during user takeover. The backend ignores other values retained for older records. */
  takeover?: 'active' | 'returned' | 'closed' | 'unshared';
  /** Action awaiting approval for needs-approval. */
  risk?: BrowserRisk;
  /** Log steps only for acted calls, successful opens and screenshots. */
  step?: BrowserStepReport;
  /** Incidental events (new tabs, completed downloads and closed tabs) also appended to the result text. */
  events?: string[];
  /** Desktop access assessment of the current document. Omission means normal or unchecked. */
  pageAccess?: PageAccess;
}

/** Handoff operation label keys in browser.ts. The UI and HTML exporter render labels independently from this shared table. */
export const BROWSER_STEP_LABEL_KEYS = {
  'handoff-start': 'browser.evidence.handoffStart',
  'handoff-end': 'browser.evidence.handoffEnd',
  'takeover-start': 'browser.evidence.takeoverStart',
  'takeover-end': 'browser.evidence.takeoverEnd',
} as const;

/** Label key with a {reason} placeholder for handoff-start. */
export const BROWSER_STEP_REASON_LABEL_KEY = 'browser.evidence.handoffStartReason';

/** Per-request browser evidence re-exported by contracts.ts. Read browser-evidence/<conversation>/<request>/<id>.jpg and <id>.thumb.jpg under app data via 'browser-capture'. */
export interface TurnBrowser { actions: number; blocked: number; captures: Array<{ id: string; at: string; url: string; width: number; height: number }>;
  /** Handoff count, defaulting to 0. */
  handoffs?: number;
  /** Waits for control to return (src/shared/browser-wait.ts). Consider open waits only on the latest request. */
  waits?: BrowserWait[];
  /** Keep up to 200 steps per request and count excess steps in stepsDropped. */
  steps?: TurnBrowserStep[];
  stepsDropped?: number }

/**
 * Read <image.id>.jpg in the evidence folder via 'browser-capture'. Reused model screenshots retain their capture IDs.
 * op names a browser action, 'handoff-start' or 'handoff-end'. Strip username, password, query and hash from url.
 */
export interface TurnBrowserStep {
  /** One-based sequence within the request. */
  n: number;
  at: string;
  op: string;
  label: string;
  /** Masked first line of the handoff-start reason appended to the localized label. Older records display label unchanged. */
  reason?: string;
  /** BrowserOutcome or handoff end reason (done, cancel, closed, unshared, stopped or ended). */
  outcome: string;
  url: string;
  tabId?: string;
  callId?: string;
  attemptId?: string;
  image?: { id: string; width: number; height: number };
  /** BrowserStepNoImage reason, 'human' for handoff steps. */
  noImage?: 'external' | 'user-tab' | 'human' | 'limit' | 'dialog' | 'closed' | 'changed' | 'failed';
  /** Viewport-relative coordinates at dispatch (0–1). */
  point?: { x: number; y: number };
  to?: { x: number; y: number };
  moved?: boolean;
}
