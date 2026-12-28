// App update results and state types re-exported by contracts.
import type { WireText } from './i18n/wire';
import type { ReleaseChanges, ReleaseNotesVersion } from './release-notes';

/** Message arguments per updater reason code (a, b, c for text and r for a nested reason). Codes are suffixes of settingsPanels.update.why.<code>. */
export const UPDATE_WHY_PARAMS = {
  appStillRunning: [],
  sandboxMismatch: [],
  sandboxMove: [],
  sandboxRestore: ['r'],
  manifestMissing: [],
  manifestHash: [],
  appFileMissing: ['a'],
  appFileExtra: ['a'],
  appFileHash: ['a'],
  appCheckUnreadable: [],
  signFail: ['a'],
  teamMismatch: ['a'],
  idMismatch: ['a'],
  prevFolderMake: [],
  prevFolderPrepare: ['a'],
  prevUnexpected: ['a'],
  moveLogNothing: [],
  stalePrev: [],
  installToPrev: [],
  installFolderToPrev: ['a'],
  moveLogRestored: [],
  newToInstall: [],
  stageNotWritten: [],
  swapInterrupted: [],
  failedNotEnded: ['r'],
  notEnded: ['r'],
  failedFolder: ['r'],
  clearNew: ['r'],
  prevMissing: ['a'],
  prevMoveFail: ['r'],
  helperCut: ['a'],
  swapCutNoRestore: ['a'],
  emptyInstall: ['a', 'b', 'c'],
  moveLogNoRestore: ['a'],
  swapFailedNoRestore: ['a'],
  healthMissed: ['a'],
  heldCut: [],
  helperClaim: [],
  prevHelperCut: [],
  stageSwapped: [],
  stageLaunch: [],
  reported: [],
  reportedDetail: ['a'],
  endBeforeHealth: [],
  notStarted: [],
  endNoHealth: [],
  obsReported: [],
  obsReportedDetail: ['a'],
  obsEnded: [],
  obsMark: [],
  obsMarkWin: [],
  resumeTail: [],
  failedKept: ['r', 'a'],
  registrationsFailed: ['a'],
} as const satisfies Record<string, readonly ('a' | 'b' | 'c' | 'r')[]>;

export type UpdateWhyCode = keyof typeof UPDATE_WHY_PARAMS;

/** Updater reason from the result file. Keep code as string so unknown codes fall back to text. */
export interface UpdateWhy { code: string; args?: Record<string, string>; inner?: UpdateWhy }

/** Last update result written by the helper to result.json in the update working folder. */
export interface UpdateResult {
  jobId: string;
  /** updated launched successfully, rolled-back restored the previous version after launch failure, held stopped before replacement (e.g. processes remained), unknown launched without a health signal. */
  outcome: 'updated' | 'rolled-back' | 'held' | 'unknown';
  fromBuild: string;
  toBuild: string;
  at: string;
  reason?: string;
  /** Helper code accompanying reason, absent in older files. */
  why?: UpdateWhy;
  /** Helper log file. */
  logPath?: string;
  /** Previous version location for manual rollback. */
  previousPath?: string;
}

/** Main process update state for version and update settings. Remote clients have read-only access. */
export interface UpdateStatus {
  /** Two-computer restart status sent only to windows on this device. */
  pair?: { hostId: string; phase: 'waiting' | 'applying' | 'cancelled' | 'hostFailed' | 'lost' | 'mismatch' | 'unconfirmed' | 'requestFailed' | 'ownFailed'; detail?: string; i18n?: WireText };
  /** off disables updates (disabledReason), idle means unchecked or no update, checking queries availability, available permits download, downloading fetches files,
   * verifying extracts and validates, ready applies on restart, applying shuts down and replaces files, error records the latest failure (lastError). */
  phase: 'off' | 'idle' | 'checking' | 'available' | 'downloading' | 'verifying' | 'ready' | 'applying' | 'error';
  disabledReason?: string;
  /** Localization key for disabledReason in the viewing UI's language. */
  disabledReasonI18n?: WireText;
  autoCheck: boolean;
  /** Whether this OS supports replacement. Windows only opens the download folder until verified. */
  canApply: boolean;
  current: { build: string; release: number | null };
  /** Current release notes selected once from bundled release-notes.json. Empty for missing or older versions. Preferred for connected computers' release history. */
  currentNotes?: ReleaseNotesVersion;
  lastCheckedAt?: string;
  lastError?: string;
  /** Failed operation when phase is error. Retry repeats it without parsing lastError. Cleared on success or a new operation. */
  failed?: 'check' | 'download';
  available?: { release: number; build: string; version: string; publishedAt: string; notes: string; size: number;
    /** The new storage format requires a pre-upgrade backup on first launch. Downgrading requires that backup. */
    storeChanges: boolean;
    /** Release-specific notes from update metadata, falling back to notes. */
    changes?: ReleaseChanges;
    /** Enables Linux link mode. Download this URL to Downloads without extracting or replacing files. Users reinstall manually. */
    downloadUrl?: string;
    /** Link mode reason. deb and rpm indicate system packages. sandbox means the setuid chrome-sandbox cannot carry over. */
    linkReason?: 'deb' | 'rpm' | 'sandbox';
    /** Full path to the link mode download in the user's Downloads folder for manual installation. */
    savedPath?: string };
  progress?: { received: number; total: number };
  lastResult?: UpdateResult;
  /** Only for launches after helper replacement. observing allows rollback and confirmed means this operation reached updated. Only a server check establishes currency. */
  startupUpdate?: 'observing' | 'confirmed';
  /** Present while a lock defers checking. install identifies the installer and other another Lair instance checking or downloading. Cleared when the server request starts. */
  waiting?: 'install' | 'other';
}
