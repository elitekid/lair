// LairBridge in contracts.ts inherits these UI methods for backup, restore, import and record format upgrades.
import type { WireText } from './i18n/wire';
import type { UpgradeStep } from './startup-record';

/** Backup, restore or import status. active marks a running flow. step describes waits without dialogs and is null during dialogs or selection. */
export interface RecordsPhase { kind: 'backup' | 'restore' | 'import'; step: 'inspect' | 'run' | null; active: boolean }

/** Desktop menu backup result. excludedI18n supplies UI keys in excluded order. */
export interface RecordsBackup {
  path: string;
  ok: boolean;
  integrity: string;
  matchesSource: boolean;
  sessions: number;
  drafts: number;
  folders: number;
  files: number;
  bytes: number;
  attachmentCopies: number;
  attachmentsMissing: number;
  excluded: string[];
  excludedI18n?: WireText[];
  /** Archived conversations stored in another folder, not copied into this backup. */
  external?: { count: number; bytes: number };
}

export interface RecordsBridge {
  /** Local settings use the app menu confirmation dialogs for backup, restore and production Lair imports. */
  records(kind: 'backup' | 'restore' | 'import'): Promise<void>;
  /** Report current backup, restore or import status on subscription and each change thereafter. */
  onRecordsPhase(listener: (phase: RecordsPhase) => void): () => void;
  /** The step of a startup that updates the records, empty otherwise. Report once on subscription. Unavailable on web. */
  onFormatUpgrade?(listener: (step: UpgradeStep) => void): () => void;
}
