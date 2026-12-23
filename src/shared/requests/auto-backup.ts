import type { WireText } from '../i18n/wire';

/** Automatic history backups beside the data folder. */
export type AutoBackupRequest =
  | { kind: 'read-auto-backup' }
  /** Turn automatic backups on or off and choose how often they run and how many stay. Returns AutoBackupView. */
  | { kind: 'set-auto-backup'; on: boolean; everyDays: AutoBackupDays; keep: number };

export type AutoBackupDays = 1 | 7;

/** Stored only when the user changed it. */
export interface AutoBackupSettings { on: boolean; everyDays: AutoBackupDays; keep: number }

export interface AutoBackupView extends AutoBackupSettings {
  /** Folder that holds the backups. */
  folder: string;
  running: boolean;
  /** Newest first. `ok` is false when a file in the backup did not match its record. */
  backups: Array<{ path: string; createdAt: number; ok: boolean; bytes: number }>;
  /** The last attempt since the app started failed or could not confirm every file. */
  failedAt?: number;
  /** Why it failed, when the app knows. */
  failure?: WireText;
}

/**
 * Daily, so at most one day is lost. Three, because every backup holds its own copy of the database: 1.3 GB of 19.1 GB in the measured
 * data folder, so three take about 4 GB. Attachments and packs are shared between backups. The lower bound of two leaves an older backup
 * when the newest one copied damage.
 */
export const AUTO_BACKUP_DEFAULT: AutoBackupSettings = { on: true, everyDays: 1, keep: 3 };
export const AUTO_BACKUP_DAYS = [1, 7] as const;
export const AUTO_BACKUP_KEEP = [2, 3, 5, 7, 14] as const;
