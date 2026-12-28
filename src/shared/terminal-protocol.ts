// Terminal helper protocol for the main process, renderer and remote gateway.
// Creation, closure, status and listing go through the main process. The helper's per-terminal screen model continuously receives output.
// Viewers attach for a snapshot and subsequent stream. Host windows connect directly and remote devices use viewer ID v through the gateway.

/** Track PTY and descendant PIDs separately from PGIDs. Only ESRCH from a group probe confirms the group is gone. */
export interface CleanupTarget {
  kind: 'process' | 'group';
  role: 'pty' | 'descendant' | 'group';
  /** PID for a process or PGID for a group */
  id: number;
  /** gone means the probe returned ESRCH. unconfirmed means the target was alive or the probe was blocked. */
  status: 'gone' | 'unconfirmed';
  reason?: string;
  /** Start marker for an unconfirmed process, if available */
  startId?: string;
}

export interface CleanupResult {
  /** True only when all targets are gone and descendant lookup was complete. Preserve unconfirmed results. */
  confirmed: boolean;
  /** Descendant lookup may be complete, incomplete (failure or limit exceeded) or not-queried (Windows). */
  descendants: 'complete' | 'incomplete' | 'not-queried';
  targets: CleanupTarget[];
  /** Reasons in Korean, empty when confirmed */
  reasons: string[];
  /** Cleanup start time for display */
  at: string;
  /** Total elapsed time on a monotonic clock */
  elapsedMs: number;
}

/** Main process to helper. */
export type TerminalHostCommand =
  | { type: 'port' }
  | { type: 'remote-port' }
  | { type: 'create'; id: string; file: string; args: string[]; cwd: string; env: Record<string, string>; cols: number; rows: number; shellName: string;
    kind: 'shell' | 'engine'; shellId: string; label: string; engine?: string; sessionId?: string; run?: number }
  /** A shell about to be created. Viewer messages for its ID wait until it is created or the open fails. */
  | { type: 'opening'; id: string }
  | { type: 'open-failed'; id: string }
  | { type: 'kill'; id: string; reason?: 'rested' }
  | { type: 'kill-all' }
  | { type: 'status'; requestId: string; deep?: boolean }
  | { type: 'list'; requestId: string }
  /** Hidden headless backend PTY. Exclude from lists, status, output ports and address detection. Use env unchanged. */
  | { type: 'hidden-create'; id: string; file: string; args: string[]; cwd: string; env: Record<string, string>; cols: number; rows: number }
  | { type: 'hidden-write'; id: string; d: string }
  | { type: 'hidden-kill'; id: string };

/** Helper to main process. */
export type TerminalHostEvent =
  | { type: 'ready' }
  | { type: 'created'; id: string; pid: number }
  | { type: 'create-failed'; id: string; error: string }
  | { type: 'exit'; id: string; code: number; signal: number; reason?: 'rested'; run?: number }
  | { type: 'status'; requestId: string; terminals: TerminalStatus[] }
  | { type: 'list'; requestId: string; terminals: TerminalInfo[] }
  /** Close-all result. result.confirmed is false when unverified. */
  | { type: 'killed-all'; result?: CleanupResult }
  /** Single terminal closure result. */
  | { type: 'kill-result'; id: string; result: CleanupResult }
  /** Parse Codex status signals (OSC 9) and Enter in engine terminals only in the screen model. */
  | { type: 'engine-signal'; id: string; signal: 'input' | 'done' | 'asking' }
  /** Terminal list changed through opening, exit, size, title or viewer visibility. */
  | { type: 'changed' }
  /** First local address detected in output for browser preview, once per address per terminal. cwd is the terminal working directory. */
  | { type: 'detected'; id: string; cwd: string; url: string }
  | { type: 'log'; text: string }
  /** Raw hidden PTY chunks up to 64KB, exit (overflow stops after 1MB cumulative) or creation failure. */
  | { type: 'hidden-data'; id: string; d: string }
  | { type: 'hidden-exit'; id: string; code: number; signal: number; reason?: 'overflow' }
  | { type: 'hidden-failed'; id: string; error: string };

/** busy indicates a non-shell program running under the shell. program gives its name. null means unknown (Windows). */
export interface TerminalStatus { id: string; program: string; busy: boolean | null }

/** Phone terminal.list row. visible indicates at least one viewer for engine CLI suspension decisions. */
export interface TerminalInfo {
  id: string; kind: 'shell' | 'engine'; shellId: string; label: string; cwd: string; sessionId?: string; engine?: string;
  state: 'running' | 'ended'; exitCode?: number | null; cols: number; rows: number; title: string; visible: boolean; createdAt: string;
}

/** Viewer to helper. Only remote gateway traffic includes viewer ID v. */
export type TerminalPortInbound =
  /** Attach for the current screen and recent lines, then stream after that sequence. Desktop can set size and phone cannot. */
  | { t: 'attach'; id: string; visible: boolean; kind?: 'desktop' | 'phone'; v?: string }
  | { t: 'detach'; id: string; v?: string }
  | { t: 'visible'; id: string; visible: boolean; v?: string }
  | { t: 'in'; id: string; d: string; v?: string }
  | { t: 'resize'; id: string; cols: number; rows: number; v?: string }
  | { t: 'ack'; id: string; n: number; v?: string }
  /** Viewer terminal colors. The model answers OSC 4, 10, 11 and 12 queries with the size owner's colors. */
  | { t: 'colors'; colors: TerminalColors; v?: string }
  /** Host window visibility is false when hidden or minimized. Only visible host windows can pause the shell via flow control. */
  | { t: 'shown'; shown: boolean; v?: string }
  /** Remote disconnection through the gateway. Detach the viewer from all terminals. */
  | { t: 'gone'; v: string };

/** Colors use #rrggbb. ansi covers indices 0–15. */
export interface TerminalColors { foreground: string; background: string; cursor: string; ansi: string[] }

/** Helper to viewer. */
export type TerminalPortOutbound =
  /** Snapshot text redraws the current screen and recent lines. seq is the last included stream sequence. */
  | { t: 'screen'; id: string; seq: number; cols: number; rows: number; d: string; title: string; label: string; ended?: { code: number; signal: number }; v?: string }
  | { t: 'out'; id: string; seq: number; d: string; v?: string }
  | { t: 'size'; id: string; cols: number; rows: number; v?: string }
  | { t: 'exit'; id: string; code: number; signal: number; reason?: 'rested'; v?: string }
  /** Attachment target missing after terminal cleanup or app restart. */
  | { t: 'gone'; id: string; v?: string };

/** Renderer-selectable shell. Only the main process knows paths and arguments. */
export interface TerminalShell { id: string; label: string }

/**
 * Backend-defined engine CLI launch. set and unset modify the main process terminal environment.
 * The main process decides whether to wrap it in the user's login shell.
 */
export interface EngineLaunch { sessionId: string; engine: string; label: string; file: string; args: string[]; cwd: string;
  set: Record<string, string>; unset: string[]; resumed: boolean; run: number }

/** Terminal ID format generated by the renderer and checked by the main process. */
export const TERMINAL_ID = /^t-[a-z0-9-]{8,64}$/;

// ---------------------------------------------------------------------------
// Hidden PTY traffic between backend and parent (desktop main process or server host) uses the backend channel like browser-call/browser-result.
// ---------------------------------------------------------------------------

/** Hidden PTY IDs generated by the backend and checked by the parent never overlap terminal IDs (t-). */
export const HIDDEN_PTY_ID = /^h-[a-z0-9-]{8,64}$/;

/** Backend to parent. */
export type HiddenPtyRequest =
  | { kind: 'hidden-pty'; op: 'start'; id: string; file: string; args: string[]; cwd: string; env: Record<string, string>; cols: number; rows: number }
  | { kind: 'hidden-pty'; op: 'write'; id: string; d: string }
  | { kind: 'hidden-pty'; op: 'kill'; id: string };

/** Parent to backend. */
export type HiddenPtyEventMessage = { kind: 'hidden-pty-event'; id: string } & (
  | { event: 'data'; d: string }
  | { event: 'exit'; code: number; signal: number; reason?: 'overflow' }
  | { event: 'failed'; error: string });
