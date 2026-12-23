import type { EngineId } from './core-types';
import type { WireText } from './i18n/wire';

/** Installation stages. */
export type EngineInstallPhase = 'receiving' | 'installing' | 'checking' | 'waiting';

/** Installation type. */
export type EngineSourceKind = 'official' | 'npm' | 'brew' | 'winget' | 'desktop-app' | 'explicit' | 'unknown';

/** Detected installation. update.by app allows in-app updates and guide shows manual steps and a command to copy. */
export interface EngineSourceView {
  kind: EngineSourceKind;
  label: string;
  /** Localization key and arguments for label rendered via wireLocal. */
  labelI18n?: WireText;
  path: string;
  update: { by: 'app'; command: string; selfUpdates?: true } | { by: 'guide'; text: string; textI18n?: WireText; command?: string };
}

/** Detection diagnostics shown in details for missing installations or invalid configured paths. */
export interface EngineLocateView {
  searched: string;
  /** Localization keys and arguments per searched fragment. Render individually with wireLocal and join with ', '. */
  searchedI18n?: WireText[];
  lines: string[];
  /** Keys and arguments aligned with lines. Render each via wireLocal. */
  linesI18n?: WireText[];
  /** Configured executable path unusable. Hide the install button. */
  explicitUnusable?: boolean;
  /** Only a shim was found, leaving installation uncertain. Hide the install button. */
  hideInstall?: boolean;
  /** Expand details if detection still fails after installation. */
  reveal?: boolean;
}

/** Active installation. On completion only the status check result remains. */
export interface EngineInstallView {
  jobId: string;
  phase: EngineInstallPhase;
  /** update indicates an upgrade. Absence means installation. */
  action?: 'update';
  /** While waiting, counts of requests that must finish and engine terminals that must close. */
  waitingFor?: number;
  waitingTerminals?: number;
  /** Plain installer output tail stripped of controls and leading decorations U+2705, U+274C, U+26A0, U+2713, U+2714, U+2717, U+2718, U+2022, U+25CF, U+2728, U+1F680, U+1F389 and U+1F4E6. Limit to 8000 UTF-16 units and 8 lines. */
  tail?: string;
  /** Localization key and arguments for app-generated tail messages only. Omit for raw installer output. */
  tailI18n?: WireText;
  /** When tailNoteI18n exists, remove the truncation notice from this body. Preserve the original tail with its notice for older clients. */
  tailBody?: string;
  /** Truncation notice rendered on the line after tailBody. */
  tailNoteI18n?: WireText;
}

/** Latest version lookup. newer is true only when the latest exceeds the current version. */
export interface EngineLatestView {
  version?: string;
  from: string;
  fromI18n?: WireText;
  checkedAt: string;
  problem?: string;
  problemI18n?: WireText;
  newer: boolean;
  /**
   * A false legacy newer flag does not imply equality. same indicates equality and older means the current version is higher.
   * unknown indicates comparison or lookup trouble. Older hosts omit this field.
   */
  compare?: 'newer' | 'same' | 'older' | 'unknown';
}

/** Latest one-line update result. */
export interface EngineUpdateNote {
  ok: boolean;
  text: string;
  textI18n?: WireText;
  from?: string;
  to?: string;
  /** Manual command displayed with a copy button. */
  command?: string;
  /** Count by code. updated means upgraded or changed, latest already current, failed includes failures, downgrades and different installations, cancelled means cancelled and unverified means version unknown. */
  code?: 'updated' | 'latest' | 'failed' | 'cancelled' | 'unverified';
}

/** One bulk engine update entry. */
export interface EngineUpdateBatchItem {
  engine: EngineId;
  state: 'queued' | 'running' | 'updated' | 'latest' | 'failed' | 'cancelled' | 'unverified';
  /** Localization key and arguments from the startup exception that caused failed status. */
  errorI18n?: WireText;
}

/** Keep only the active or most recently completed bulk engine update. */
export interface EngineUpdateBatchView {
  id: string;
  items: EngineUpdateBatchItem[];
  /** Cancellation requested. Display while waiting for the active item to finish. */
  cancelling?: true;
  /** All items finished. */
  finished?: true;
}

/** Automatic update status per engine. The UI branches on state and code. */
export interface EngineAutoUpdateItem {
  /** waiting awaits idle time (waitReason), running updates, held retries busy files next cycle, failed pauses after two failures on one version until a new release and done confirms automatic update. */
  state: 'waiting' | 'running' | 'held' | 'failed' | 'done';
  /** Time this state began in epoch ms. Absent while waiting. */
  at?: number;
  /** Failure or deferral reason copied from the one-line update result. */
  note?: EngineUpdateNote;
  /** Failure code without note. start-failed indicates launch failure and no-result indicates completion without a result message. */
  code?: 'start-failed' | 'no-result';
  /** Waiting reason. in-use means engine busy, other-update awaits another installation or update and soon means imminent. Older hosts omit this. */
  waitReason?: 'in-use' | 'other-update' | 'soon';
  /** While waiting, send active request and terminal counts separately from the reason and refresh only on usage transitions. Older UIs rely on these counts. */
  busyCount?: number;
}

/** engine-auto-update-state response with codes and keys only to avoid lengthy text. */
export interface EngineAutoUpdateState {
  on: boolean;
  lastCheckAt?: number;
  nextCheckAt?: number;
  engines: Array<{
    engine: EngineId;
    /** Engine enabled. */
    enabled: boolean;
    /** Automatic update target settings. */
    included: boolean;
    updateBy?: 'app' | 'guide';
    installed?: string;
    latest?: string;
    compare?: string;
    state?: EngineAutoUpdateItem['state'];
    waitReason?: EngineAutoUpdateItem['waitReason'];
    busyCount?: number;
    at?: number;
    reasonCode?: string;
    reasonKey?: string;
  }>;
}

/** Persisted automatic update settings and in-memory status. Status starts empty after restart. */
export interface EngineAutoUpdateView {
  /** Global switch defaults to off. */
  on: boolean;
  /** Per-engine switches default to on for missing engines. */
  engines: Partial<Record<EngineId, boolean>>;
  /** Last version check time in epoch ms. */
  lastCheckAt?: number;
  /** Next scheduled check in epoch ms. Omitted when disabled. */
  nextCheckAt?: number;
  items: Partial<Record<EngineId, EngineAutoUpdateItem>>;
}

/** Bulk engine update UI data. */
export interface EngineUpdatesView {
  /** Update All (N) targets app-updatable engines with confirmed newer versions and no active installation or update. */
  eligible: EngineId[];
  /** Manual update guidance only (source.update.by is guide). */
  guide: EngineId[];
  /** User-initiated bulk check progress. Absent after completion. */
  check?: { done: number; total: number };
  batch?: EngineUpdateBatchView;
  /** Automatic update settings and status. Older hosts omit this. */
  auto?: EngineAutoUpdateView;
}
