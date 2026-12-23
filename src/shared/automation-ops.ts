// Task script tab operation messages. Keep only types and fixed data here.
// Runner to main sends task-op-call (including cancellation) and task-handoff. Main replies with task-op-result and task-handoff-closed.
// Tasks lease dedicated tabs and close them via task-frame-release.

/** Selector length limit shared by backend input parsing and desktop validation. */
export const TASK_SELECTOR_MAX = 1000;
export const TASK_NATIVE_LIMITS = { titleIncludes: 500, includes: 500, accelerator: 100 } as const;
/**
 * Read and site request limits shared by backend parsing and desktop validation. selectors caps selectors per read and perSelector caps elements returned per selector.
 * attrs and attrMax cap attribute count and name length. readChars caps combined element text and attributes (truncated on overflow). resultMax caps evaluate results and fetch response text.
 * expressionMax limits evaluate expressions, bodyMax limits outgoing fetch bodies, headers caps header count, headerName and headerValue cap lengths and index caps click indices.
 * waitMs is the default and maximum wait timeout (minimum 1), waitPollMs the polling interval and urlIncludes the URL fragment length limit.
 * coord caps click x and y in screenshot pixels. label limits element name length in effect records.
 */
export const TASK_READ_LIMITS = {
  selectors: 200, perSelector: 500, attrs: 20, attrMax: 100, readChars: 1_000_000,
  resultMax: 256 * 1024, expressionMax: 100_000, bodyMax: 1024 * 1024, headers: 50, headerName: 200, headerValue: 8000, index: 10_000,
  waitMs: 60_000, waitPollMs: 100, urlIncludes: 4000, coord: 100_000, label: 60,
} as const;
/** Allowed fetch methods. GET and HEAD run even during dry runs and leave no effect record. */
export const TASK_FETCH_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export const TASK_FETCH_READS: Readonly<Record<(typeof TASK_FETCH_METHODS)[number], boolean>> = { GET: true, HEAD: true, POST: false, PUT: false, PATCH: false, DELETE: false };

export type TaskOp =
  | { op: 'cookies' }
  | { op: 'clear-site-data'; kinds?: import('./browser-site-data').SiteDataKind[] }
  /**
   * URL, page text and element text per selector. attrs requests attribute values per element. offset and limit set the starting index and number of elements per selector (defaults 0 and 50).
   * counts reports matches per selector.
   */
  | { op: 'read'; selectors?: string[]; text?: boolean; attrs?: string[]; offset?: number; limit?: number }
  /** Zero-based match index to click (-1 for last). Without index, multiple matches return ambiguous with matched count and skip the click. */
  | { op: 'click'; selector: string; index?: number }
  /** Click targets without selectors, such as canvas regions, using pixel coordinates from the latest screenshot. */
  | { op: 'click'; x: number; y: number }
  /**
   * Poll every waitPollMs for exactly one condition. selector waits for a match, urlIncludes for a URL substring,
   * and expression for a truthy value in the page context. Return timeout after timeoutMs (default and maximum waitMs).
   */
  | { op: 'wait'; selector?: string; urlIncludes?: string; expression?: string; timeoutMs?: number }
  /** Evaluate one expression in the page's own script context, await promises and return a JSON-compatible value. */
  | { op: 'evaluate'; expression: string }
  /** Fetch with the page origin and cookies (credentials include). Return status, URL, headers and body text. */
  | { op: 'fetch'; url: string; method?: (typeof TASK_FETCH_METHODS)[number]; headers?: Record<string, string>; body?: string }
  | { op: 'fill'; selector: string; value: string }
  | { op: 'press'; key: string }
  /** HTTP(S) URL including cross-site destinations. */
  | { op: 'goto'; url: string }
  | { op: 'screenshot' }
  /** Match local windows by title without using a tab. */
  | { op: 'windows'; titleIncludes: string }
  /** Clipboard text. changed compares it with this task's previous read. */
  | { op: 'clipboard'; includes?: string }
  /** Register a global shortcut and check for presses since the last poll. Release it when the task stops or is deleted. */
  | { op: 'hotkey'; accelerator: string };

/** Desktop reads that require no tab. */
export type TaskNativeOp = Extract<TaskOp, { op: 'windows' | 'clipboard' | 'hotkey' }>;
export const TASK_NATIVE_OPS: Readonly<Record<TaskNativeOp['op'], true>> = { windows: true, clipboard: true, hotkey: true };

/** Page mutations. Missing replies after dispatch leave delivery unknown. */
export const TASK_OP_MUTATES: Readonly<Record<TaskOpCall['op']['op'], boolean>> = {
  read: false, click: true, fill: true, press: true, goto: true, screenshot: false, 'handoff-show': false, evaluate: true, fetch: true, wait: false,
  windows: false, clipboard: false, hotkey: false, cookies: false, 'clear-site-data': true,
};

export interface TaskOpCall {
  kind: 'task-op-call';
  callId: string;
  scheduleId: string;
  url: string;
  profile?: string;
  folder: string;
  op: TaskOp | { op: 'handoff-show'; title: string };
  /** Never start mutations after this deadline (epoch milliseconds). */
  deadline: number;
}

/** Clear native read state while retaining the task tab. */
export type TaskNativeRelease = Omit<TaskOpCall, 'op'> & { op: { op: 'native-release' } };

/** Cancel a previous call and suppress unsent operations. Only the original task-op-result is returned. */
export interface TaskOpCancel { kind: 'task-op-call'; cancel: true; callId: string }

export type TaskOpError = 'no-desktop' | 'closing' | 'load-failed' | 'limit' | 'timeout' | 'not-found' | 'waiting-human' | 'failed'
  /** Window listing lacks macOS screen recording permission or failed to read windows. Another app may own the shortcut. */
  | 'permission' | 'register-failed'
  /** Multiple click matches without an index. */
  | 'ambiguous';

/**
 * Events outside scripted operations. popup reports a blocked window URL, download tracks progress and crashed indicates renderer exit.
 * Download events include path for started, path and bytes for done and reason ('cancelled', 'interrupted' or 'reserve-failed') for failed.
 * Deliver once with the next operation result. Keep up to TASK_TAB_EVENTS_MAX per tab, dropping oldest first.
 */
export type TaskTabEvent = { kind: 'popup'; url: string }
  | { kind: 'download'; name: string; state: 'started' | 'done' | 'failed'; path?: string; bytes?: number; reason?: string }
  | { kind: 'crashed'; reason: string };
export const TASK_TAB_EVENTS_MAX = 20;

export interface TaskOpResult {
  kind: 'task-op-result';
  callId: string;
  ok: boolean;
  /** Tab events since the last operation, included on success and failure. */
  events?: TaskTabEvent[];
  error?: TaskOpError;
  /** Whether the page received a mutation. false guarantees no past or future dispatch. 'unknown' indicates uncertainty. */
  sent: boolean | 'unknown';
  value?: { url: string; text?: string; elements?: Record<string, string[]>; png?: string;
    /** read returns requested attributes per matched element (null if missing), match counts per selector and truncation status. */
    attributes?: Record<string, Array<Record<string, string | null>>>; counts?: Record<string, number>; truncated?: boolean;
    /** evaluate result. */
    result?: unknown;
    /** fetch response text is limited to resultMax characters with truncated indicating overflow. */
    response?: { status: number; ok: boolean; url: string; headers: Record<string, string>; text: string; truncated?: boolean };
    /** windows returns SHA-256 of matching window IDs and titles. clipboard reports changes and hotkey reports presses since the previous check. */
    fingerprint?: string; changed?: boolean; pressed?: boolean;
    /** Match count for ambiguous clicks. */
    matched?: number;
    /** Short click or fill target name in priority order (text, aria-label, title, alt). Excludes entered values. */
    label?: string };
}

/** Hide the task tab again after showing it to the user. */
export interface TaskHandoff { kind: 'task-handoff'; scheduleId: string; action: 'return' }
/** The user closed the displayed view and returned control. */
export interface TaskHandoffClosed { kind: 'task-handoff-closed'; scheduleId: string }
