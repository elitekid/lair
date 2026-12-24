/**
 * Internal app action protocol between the backend tool runner and the main process request gate and UI routes.
 * These messages are separate from public AppRequest values.
 */
import type { SentFrom } from './core-types';
import type { WireText } from './i18n/wire';
import type { APP_ACTION_EFFECTS, APP_ACTION_OUTCOMES } from './schedule-lists';

/**
 * Action route. 'bridge' carries UI methods outside the request union such as attachWorkspaceFiles, with the method name in kind.
 * Canonical list for backend discovery, the main process allowlist and search result ranking.
 */
export const APP_ACTION_CHANNELS = ['request', 'changes', 'project-files', 'common-rules', 'memory', 'common-memory', 'project-rules', 'bridge', 'screen', 'notes', 'boards', 'history', 'app'] as const;
export type AppActionChannel = typeof APP_ACTION_CHANNELS[number];

/**
 * Required AI classification for each screen command in src/shared/commands.ts. view changes only the display and skips cards in every mode.
 * setting persists settings under low-risk change rules. read only queries current UI values and skips cards.
 * change affects user browser tabs, terminals and similar resources. ask and workspace prompt, full runs immediately.
 * Like setting, change requires the calling chat to be visible. Before prompting, the backend calls the command with SCREEN_PREVIEW_ARG for a side-effect-free data.summary.
 * closed excludes commands from AI screen access. Data changes go through backend requests.
 */
export type ScreenCommandAi = 'view' | 'setting' | 'read' | 'change' | 'closed';

/** Backend-only argument. When true, validate the target and return a data.summary string without side effects. Reject model-supplied values. */
export const SCREEN_PREVIEW_ARG = 'preview';

/** Screen command arguments accept strings, numbers and booleans only. */
export type ScreenCommandArgs = Record<string, string | number | boolean>;

/**
 * Main process command to a local window (lair:app-command IPC). sessionId limits execution to a pane showing that chat.
 * screen-ai-commands.ts defines args, capped at SCREEN_COMMAND_ARGS_MAX_BYTES of JSON.
 */
export interface ScreenCommandCall {
  callId: string; command: string; sessionId?: string; args?: ScreenCommandArgs;
  /**
   * Optional remote protocol v31 ID of the client page that initiated the triggering request. Only the client app reads it to route exclusively to that page or reject if gone.
   * Older requests and local windows default to the target's last foreground page.
   */
  pageId?: number;
  /** Local-only key pinning the foreground page selected during preview for phone approval cards. Never sent to the renderer. */
  pinKey?: string;
  /** After approval, send only to the page pinned by pinKey and clear the pin. Reject missing pins or pages with page-gone. */
  pinOnly?: boolean;
  /** Local-only caller chat ID when different from the target sessionId. Checks ownership of interrupted screen.call-result lookups. Never sent to the renderer. */
  callerSessionId?: string;
  /**
   * Milliseconds left on the original waiter's deadline, recalculated at send time to accommodate clock differences.
   * Each waiter or renderer rebuilds the deadline on receipt using its own clock. The renderer uses it for save requests. Older versions default to SCREEN_COMMAND_WAIT_MS.
   */
  remainingMs?: number;
  /**
   * Absolute deadline (epoch ms) sent only from the local main process waiter to local windows. The renderer shares its clock and uses the value directly.
   * Omit for web and remote peers with different clocks. The main process waiter discards incoming remote values.
   */
  deadlineAt?: number;
  /** Sent by the local main process waiter only to minimized or hidden windows. The renderer rejects unsupported commands such as swap-panes and pane-close depending on the target. */
  windowHidden?: true;
}

/**
 * Window reply (lair:app-command-reply IPC). started indicates asynchronous dispatch only.
 * undo identifies a reversible layout change in window memory. data carries results as JSON up to SCREEN_COMMAND_DATA_MAX_BYTES.
 * Pre-execution refusals include hidden, blocked, target-not-visible, not-ready, no-window, remote-denied and closed. unconfirmed means dispatch without a verified result
 * due to timeout, renderer reload or window closure. failed covers failed or partial execution.
 */
export type ScreenCommandResult =
  | { ok: true; status: 'done' | 'started'; undo?: string; data?: Record<string, unknown> }
  | {
    ok: false;
    code: 'hidden' | 'blocked' | 'target-not-visible' | 'not-ready' | 'no-window' | 'remote-denied' | 'closed' | 'unconfirmed' | 'failed';
    /**
     * Reason for no-window. page-gone means the initiating page (pageId) vanished. Never retry through another window or connection.
     * Absent for missing windows, unreachable connections and older versions.
     */
    reason?: 'page-gone';
    message: string;
    /** Localization key for message, supplied only for fixed main process errors. */
    messageI18n?: WireText;
    /** Structured failure or partial results (theme-set applied, rejected, warnings and revision). Same SCREEN_COMMAND_DATA_MAX_BYTES cap as successful data. */
    data?: Record<string, unknown>;
  };

/** Screen command reply timeout in milliseconds. Return unconfirmed without retrying. */
export const SCREEN_COMMAND_WAIT_MS = 10_000;
/** Longer wait in milliseconds only for window background videos (logic/screen-command-wait-ms.ts). Must stay below the backend's 120-second app action timeout. */
export const SCREEN_COMMAND_VIDEO_WAIT_MS = 110_000;
/** Concurrent local and remote screen reply limit. Return not-ready on overflow. */
export const SCREEN_COMMAND_WAITS_MAX = 8;
/** Combined argument JSON byte limit. Reject oversized input without truncation. */
export const SCREEN_COMMAND_ARGS_MAX_BYTES = 4096;
/** Result data JSON byte limit. Oversized results fail. */
export const SCREEN_COMMAND_DATA_MAX_BYTES = 3000;
/**
 * Private-use U+E000 marks where the renderer truncated result text. The renderer lacks access to the secret registry.
 * The backend masks adjacent secret fragments and removes the marker before returning results to the AI.
 */
export const SCREEN_CUT_MARK = '\uE000';
/**
 * Private-use U+E001 marks semantic cuts at either end of source text, such as prefix removal or origin extraction.
 * The backend masks adjacent fragments only when they overlap secrets by at least four characters and strips the marker before AI delivery.
 */
export const SCREEN_EDGE_MARK = '\uE001';

/** Review limit per plan (15 worktrees for N merges plus N base updates). Provides no performance or security guarantees. */
export const APP_ACTION_PLAN_MAX_STEPS = 30;
/** Total plan argument byte limit. */
export const APP_ACTION_PLAN_MAX_BYTES = 16 * 1024;
/** Additional actions granted by continuing at the chain limit. */
export const APP_ACTION_CHAIN_EXTEND = 100;

/**
 * Read the outcome from each action's return contract independently of outer ok.
 * done completed, accepted started asynchronously, blocked unmet conditions with no changes, conflict collision, partial incomplete changes, failed failure, unknown unverified (e.g. timeout, never retry).
 */
export type AppActionOutcome = (typeof APP_ACTION_OUTCOMES)[number];

/** Activity row category. Only mutations receive the no-confirmation chip. Reads and view commands are separate. */
export type AppActionDisplayEffect = (typeof APP_ACTION_EFFECTS)[number];
/** Activity display metadata. Older or rejected records fall back to summary. detail holds up to 300 characters of message, error, reason or conflict counts, excluding generic completion text. */
export interface AppActionDisplay {
  effect?: AppActionDisplayEffect;
  outcome?: AppActionOutcome;
  detail?: string;
  /** Localization key for detail. Fall back to detail verbatim. */
  detailI18n?: WireText;
}

/**
 * One AI app tool activity per row. Keep the latest 50 per request.
 * action uses route.kind such as changes.commit, summary is a display line and auto indicates execution without a card.
 */
export interface AppActionRecord { id: string; action: string; summary: string; at: string; ok: boolean; auto: boolean;
  /**
   * layout holds a window-local undo ID for pane layout commands. Hide its button in other windows and after reloads.
   * memory names the memory revision this action saved. detail holds the saved text.
   */
  undo?: { kind: 'layout'; id: string } | { kind: 'memory'; id: string; rev: number; scope: 'global' | 'project' | 'session' };
  display?: AppActionDisplay;
  /** Searchable refusal code such as closed or invalid. Absent on success. */
  code?: string }

/** Backend call to main. Model arguments cannot override the original request source sentFrom. */
export interface AppActionCall {
  id: string;
  sessionId: string;
  turnId: string;
  channel: AppActionChannel;
  kind: string;
  args: Record<string, unknown>;
  sentFrom: SentFrom;
  /** Requests triggered solely by delegation or child results inherit the parent source but use foreground window routing because no user UI initiated them. */
  unattended?: true;
}

export type AppActionBridgeMessage =
  | { kind: 'app-action-call'; call: AppActionCall }
  | { kind: 'app-action-cancel'; id: string };

/**
 * Main process reply. Failure codes can pass directly to the AI.
 * messageI18n localizes fixed app errors on plan cards. message carries original text for the AI. External messages have no key.
 * computer-* failures for calls with a computer argument cover missing or ambiguous names, disconnected hosts and version mismatches.
 */
export const APP_ACTION_FAIL_CODES = ['closed', 'needs-pick', 'remote-denied', 'invalid', 'off', 'chain-limit', 'failed', 'plan-running', 'no-window', 'not-ready', 'target-not-visible', 'hidden', 'blocked', 'unconfirmed',
  'computer-not-found', 'computer-disconnected', 'computer-version-mismatch'] as const;

export type AppActionReply =
  | { id: string; ok: true; result: unknown }
  | { id: string; ok: false; code: typeof APP_ACTION_FAIL_CODES[number]; message: string; messageI18n?: WireText; data?: Record<string, unknown> };

/** Cumulative limit per AI instruction chain including instructions that trigger automatic execution. Return 'chain-limit' on overflow. */
export const APP_ACTION_CHAIN_LIMIT = 100;
/** Window in milliseconds for rejecting duplicate text sent to the same chat. */
export const APP_ACTION_DUP_WINDOW_MS = 30_000;
/** Maximum activity rows per request. Drop oldest first. */
export const APP_ACTION_RECORDS_PER_TURN = 50;
