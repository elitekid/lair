// Messages between main and renderer for the lair command and lair:// links.
// Module augmentation adds optional LairBridge members to contracts.ts.
// Call methods only when available because some bridges, such as the web workspace, omit them.

/** Content from the local browser extension. Select the target and update the draft in the same workspace window. */
export type BrowserPrefill =
  | { op: 'resolve'; target?: string }
  | { op: 'append'; sessionId: string; source: string; selection?: string; image?: { dataUrl: string; name: string } };
/** refused reports why chat creation failed using the same extension error code. lair_not_ready indicates a missing, invalid or restart-pending app working folder. */
export type BrowserPrefillResult =
  | { sessionId: string; projectKey: string; folder: string }
  | { appended: true }
  | { refused: 'lair_not_ready' };

/** Main process notification to prepare composer prefill (lair:prefill-new). */
export interface PrefillNew {
  /** Ticket for a command awaiting submission. The UI reports sending or discarding via cliTicketDone. */
  ticket?: string;
  source: 'link' | 'cli' | 'browser';
  browser?: BrowserPrefill;
  expiresAt?: number;
  /** Open the specified chat and prefill any text, otherwise prepare a new chat. */
  sessionId?: string;
  /** Actual path present only when folderState is 'ok'. */
  folder?: string;
  /** ok identifies a real folder under the workspace root. missing leaves an unusable request awaiting folder selection without substitution. none means no request. */
  folderState: 'ok' | 'missing' | 'none';
  prompt?: string;
  engine?: string;
  model?: string;
}

/** lair://mcp/add payload for lair:mcp-add-link. Matches the mcp-add action in src/logic/lair-link.ts without kind or secrets. */
export interface McpAddLink {
  /** Main assigns an ID per link. The UI acknowledges via mcpLinkDone and receives unfinished links with the same IDs after reload. */
  id?: string;
  name: string;
  transport: { kind: 'http'; url: string } | { kind: 'stdio'; command: string; args: string[] };
  envNames: string[];
  headerNames: string[];
  droppedValues: boolean;
}

/**
 * Renderer ticket updates to main (lair:cli-ticket-done). open, new and send can carry tickets regardless of wait.
 * prepared acknowledges prefill or a pending replacement prompt once (held leaves the composer unchanged). refused indicates prefill failure via CliRefusedCode.
 * sessionId and turnId indicate submission and cancelled indicates discard. Either may follow prepared. Each ticket gets only one terminal outcome.
 */
export type CliTicketDone =
  | { ticket: string; browser: BrowserPrefillResult }
  | { ticket: string; sessionId: string; turnId: string }
  | { ticket: string; cancelled: true }
  | { ticket: string; prepared: true; held?: true }
  | { ticket: string; refused: CliRefusedCode };

/**
 * Refusal codes include no-session for missing chats, terminal for terminal chats and unavailable for disabled input, startup gating, backend disconnection, missing state or UI teardown.
 * failed indicates prefill failure and busy indicates eviction when UI capacity was exceeded.
 */
export type CliRefusedCode = 'no-session' | 'terminal' | 'unavailable' | 'failed' | 'busy';

/**
 * Command line and link settings state and results from src/desktop/cli-install.ts. The UI relies only on state and reason codes.
 * installed indicates installation, missing indicates absence and other protects another program's lair from overwrite.
 * package indicates Linux .deb ownership of /usr/bin/lair, dev hides installation for unpackaged or test data runs and unsupported indicates an unsupported OS.
 */
export type CliInstallState = 'installed' | 'missing' | 'other' | 'package' | 'dev' | 'unsupported';
/** new-terminal follows Windows PATH changes, failed indicates operation failure, other-owner protects another program's file during install or removal and dev-run rejects development runs. */
export type CliInstallReason = 'new-terminal' | 'failed' | 'other-owner' | 'dev-run';
/**
 * Use codes to diagnose CLI endpoint failures. backend means unready and directory indicates an unsafe private folder under the data directory.
 * socket-path indicates an unusable socket path, listen a listener startup failure and record a failed endpoint record write.
 * acl-unsafe indicates other users can access the Windows folder or record, acl-unknown means inconclusive permissions and acl-failed means unreadable permissions.
 * reparse identifies a linked private directory (reparse point).
 */
export type CliDoorReason = 'backend' | 'directory' | 'socket-path' | 'listen' | 'record' | 'acl-unsafe' | 'acl-unknown' | 'acl-failed' | 'reparse';
/** Endpoint state. off means unopened or closed, open means listening and refused provides a reason for failure. */
export interface CliDoorStatus { state: 'open' | 'off' | 'refused'; reason?: CliDoorReason }
export interface CliInstallStatus {
  state: CliInstallState;
  /** Current endpoint state independent of installation. The lair settings row shows the reason only for refused. */
  door?: CliDoorStatus;
  /** Installation path (~/.local/bin/lair symlink on macOS and Linux, bin folder added to PATH on Windows or /usr/bin/lair for package). */
  path?: string;
  /** Whether PATH includes the install location (~/.local/bin on macOS and Linux, user PATH on Windows). */
  onPath?: boolean;
  reason?: CliInstallReason;
}
export type LinkHandlerReason = 'dev-run' | 'failed' | 'unsupported';
export interface LinkHandlerStatus {
  isDefault: boolean;
  /** Display-only name from getApplicationNameForProtocol('lair://'). Never use for comparisons. */
  handlerName?: string;
  canSet: boolean;
  reason?: LinkHandlerReason;
}

export interface CliBridge {
  /** Subscribe and return a cleanup function to call on UI teardown. */
  onPrefillNew?(listener: (prefill: PrefillNew) => void): () => void;
  /** Subscribe to lair://mcp/add links and return an unsubscribe function. Bridges without this method, including web workspaces, receive no links. */
  onMcpAddLink?(listener: (link: McpAddLink) => void): () => void;
  /** Send once after subscribing to lair:prefill-new and again after each reload. */
  cliReady?(): void;
  cliTicketDone?(done: CliTicketDone): void;
  /** Report the ID after handling lair:mcp-add-link by opening the window or rejecting as busy, unavailable or failed. */
  mcpLinkDone?(id: string): void;
  cliInstallStatus?(): Promise<CliInstallStatus>;
  cliInstall?(): Promise<CliInstallStatus>;
  cliUninstall?(): Promise<CliInstallStatus>;
  linkHandlerStatus?(): Promise<LinkHandlerStatus>;
  linkHandlerSet?(): Promise<LinkHandlerStatus>;
}

declare module './contracts' {
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type
  interface LairBridge extends CliBridge {}
}
