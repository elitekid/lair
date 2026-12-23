import type { TransferPeer, TransferFlowStart, TransferFlowStartResult, TransferFlowApply, TransferFlowApplyResult, TransferFlowUndoResult, TransferFlowRetarget, TransferProgress } from './requests/transfer';
import type { SettingsApplyResult, SettingsApplyStart, SettingsCompareResult, SettingsCompareStart, SettingsPeer } from './requests/settings-compare';
import type { SystemResourcesRequest } from './requests/system-resources';
/** Window header computer row. targetId is 'local' for this computer or the registered host ID. */
export interface ComputerEntry {
  targetId: string;
  name: string;
  /** Local device name or remote connection and address summary localized by the main process. */
  detail: string;
  /** connected means online, connecting includes retries, disconnected includes failures and explicit disconnects, idle means registered but never connected. */
  state: 'connected' | 'connecting' | 'disconnected' | 'idle';
  /** Pending attention count, null when disconnected and unknown. */
  waiting: number | null;
}

/**
 * Main process lair:window-switch-target result when the previous page survives. Connection, renderer creation and timeout failures throw.
 * switched usually removes the previous page before delivery, same means already selected and ignored means late or pending close confirmation.
 * cancelled indicates user cancellation of close preparation. superseded indicates another switch, window closure or app shutdown.
 */
export type TargetSwitchOutcome = 'switched' | 'same' | 'ignored' | 'cancelled' | 'superseded';

/**
 * Main process lair:window-open-target result. windowSlot matches the new window's renderer slot.
 * painted means first paint reached, opened means created without waiting, closed means closed before first paint and load-failed covers load failure or renderer loss.
 * timeout leaves the window open without a first paint in time. unavailable skips creation during shutdown or restart preparations.
 */
export type TargetWindowOpened =
  | { state: 'painted' | 'opened' | 'closed' | 'load-failed' | 'timeout'; windowSlot: number }
  | { state: 'unavailable' };

/** waitMs asks the main process to wait for first paint up to the specified time within the window load limit. */
export interface TargetWindowOpenOptions { waitMs?: number }

// Window appearance methods for fullscreen notifications and hiding controls, inherited by LairBridge in contracts.ts.
export interface WindowChromeBridge {
  onFlushDrafts?(listener: () => void): () => void;
  transferPeers?(): Promise<TransferPeer[]>;
  transferStart?(input: TransferFlowStart): Promise<TransferFlowStartResult>;
  transferApply?(input: TransferFlowApply): Promise<TransferFlowApplyResult>;
  transferCancel?(input: { flowId: string }): Promise<void>;
  transferUndo?(input: { flowId: string; undoId: string }): Promise<TransferFlowUndoResult>;
  /** Remote connection settings comparison in local desktop windows only. */
  settingsComparePeers?(): Promise<SettingsPeer[]>;
  settingsCompare?(input: SettingsCompareStart): Promise<SettingsCompareResult>;
  settingsApply?(input: SettingsApplyStart): Promise<SettingsApplyResult>;
  /** Preview the folder again with only the destination changed. */
  transferRetarget?(input: TransferFlowRetarget): Promise<TransferFlowStartResult>;
  /** Briefly batched progress for transfers started by this window. */
  onTransferProgress?(listener: (progress: TransferProgress) => void): () => void;
  /** Desktop-only list of local and registered computers. */
  computers?(): Promise<ComputerEntry[]>;
  /** Disconnect a registered computer while retaining registration. Desktop only. */
  disconnectComputer?(hostId: string): Promise<void>;
  /** Desktop-only registered computer session search. Empty queries list recent sessions. Failures return code. */
  computerSessions?(hostId: string, query: string): Promise<{ ok: true; value: Array<{ id: string; title: string; detail?: string }> } | { ok: false; code?: string; message: string }>;
  /** Send to a registered computer's session. Failures return code. Desktop only. */
  computerSend?(hostId: string, sessionId: string, text: string): Promise<{ ok: true; value: void } | { ok: false; code?: string; message: string }>;
  /**
   * A remote window reads legacy pane sets ('lair-next.paneSets.v1@<host ID>') once from the default session via a hidden page, preserving the source.
   * Retry ok=false without marking completion. ok=true with raw=null means no legacy data, also returned locally or outside the session. Desktop only.
   */
  paneSetsLegacy?(): Promise<{ ok: boolean; raw: string | null }>;
  /**
   * Request resource summary, detail, cleanup or model unloading for 'local' or a registered host ID only while the status bar popover is open.
   * Desktop only. Disconnection, version mismatch, denial and timeout return a code without throwing.
   */
  computerResources?(hostId: string, request: SystemResourcesRequest): Promise<{ ok: true; value: unknown; canChange?: boolean } | { ok: false; code?: string; message: string }>;
  /** Desktop-only batched notification for computer list, connection state or pending count changes. */
  onComputersChanged?(listener: () => void): () => void;
  /** Fullscreen entry and exit, maximize and restore. macOS hides fullscreen window controls. Windows uses maximized for button glyphs. */
  onWindowState(listener: (state: { fullscreen: boolean; maximized?: boolean }) => void): () => void;
  /** Hide macOS traffic lights during full-window viewers, action recordings or board videos and restore on close. Overlays cover Windows controls directly. Absent on Linux and web. */
  setWindowButtonsHidden(hidden: boolean): void;
  /** Desktop-only minimize and maximize toggle for Windows renderer controls. Use closeWindow to close. */
  windowControl?(action: 'minimize' | 'toggle-maximize'): void;
  /**
   * Desktop-only switch to 'local' or a registered host ID. Settle after switching to the ready renderer or on failure.
   * Return a reason if the previous page survives. Older connections resolve without a value. Failures throw.
   * With an AI screen command callId, the main process records the result under that ID after switching.
   */
  switchTarget?(targetId: string, callId?: string): Promise<TargetSwitchOutcome | void>;
  /** Desktop-only new window for another computer. May return window ID and first paint result. Older connections resolve without a value. */
  openTargetWindow?(targetId: string, options?: TargetWindowOpenOptions): Promise<TargetWindowOpened | void>;
  /** Desktop-only switch progress reports connecting, loading or failure while the previous page remains visible. */
  onWindowSwitchState?(listener: (state: { targetId: string; phase: 'connecting' | 'loading' | 'failed'; message?: string }) => void): () => void;
  /** Desktop-only notification just before the old app exits to restart for an update. */
  onUpdateRestarting?(listener: (on: boolean) => void): () => void;
  /** True for the first window of a run launched by the update helper. Desktop only. */
  readonly startupUpdate?: boolean;
  /** Positive safe integer window ID for separate renderer layouts per desktop window. */
  readonly windowSlot?: number;
  /** Only on the first page of a newly opened desktop frame. restored reopens a saved window and fresh creates one. Absent on preparation pages. */
  readonly windowStart?: 'restored' | 'fresh';
  deferWindowLayout?(resume: () => void): boolean;
  windowLayoutSaved?(): void;
}
