// Runs automatic backups while the app is open and shows what they left behind.
import type { RecordsBackup } from '../shared/contracts';
import { wireOf, type WireText } from '../shared/i18n/wire';
import type { AutoBackupSettings, AutoBackupView } from '../shared/requests/auto-backup';
import { autoBackupDue, autoBackupFolder, listAutoBackups } from './auto-backup';
import { logLine } from './app-log';

/** Leave the disk to startup and to what the user opens first. */
const START_DELAY_MS = 5 * 60_000;

export interface AutoBackupDeps {
  directory: string;
  settings(): AutoBackupSettings;
  save(settings: AutoBackupSettings): void;
  /** Another job reads or replaces the whole history, or the app is closing. */
  busy(): boolean;
  /** Make one backup and drop the ones over `keep`. */
  run(keep: number): Promise<Pick<RecordsBackup, 'integrity' | 'matchesSource'>>;
}

export function createAutoBackups(deps: AutoBackupDeps) {
  const folder = autoBackupFolder(deps.directory);
  const startedAt = Date.now();
  let lastTriedAt: number | undefined;
  let lastAt: number | undefined;
  let failedAt: number | undefined;
  let failure: WireText | undefined;
  let running = false;

  async function view(): Promise<AutoBackupView> {
    const backups = await listAutoBackups(folder);
    return {
      ...deps.settings(), folder, running,
      backups: backups.map(({ path, createdAt, ok, bytes }) => ({ path, createdAt: Date.parse(createdAt), ok, bytes })),
      ...(failedAt === undefined ? {} : { failedAt }),
      ...(failure ? { failure } : {}),
    };
  }

  /** Start a backup when one is due. Never rejects. */
  async function tick(): Promise<void> {
    const { on, everyDays, keep } = deps.settings();
    const now = Date.now();
    if (!on || running || deps.busy() || now - startedAt < START_DELAY_MS) return;
    running = true;
    try {
      // Reading the list parses every manifest, so do it only when memory cannot rule a backup out.
      if (!autoBackupDue({ everyDays, lastAt, lastTriedAt, now })) return;
      // One that cannot be restored does not count as done.
      const newest = (await listAutoBackups(folder)).find(backup => backup.restorable);
      lastAt = newest && Date.parse(newest.createdAt);
      if (!autoBackupDue({ everyDays, lastAt, lastTriedAt, now }) || deps.busy()) return;
      lastTriedAt = now;
      const made = await deps.run(keep);
      failure = undefined;
      if (made.integrity === 'ok' && made.matchesSource) {
        lastAt = Date.now();
        failedAt = undefined;
      } else failedAt = Date.now();
    } catch (error) {
      failedAt = Date.now();
      failure = wireOf(error);
      logLine('backend', `automatic backup failed: ${error}`);
    } finally { running = false; }
  }

  return {
    view, tick,
    set(settings: AutoBackupSettings): Promise<AutoBackupView> {
      deps.save(settings);
      return view();
    },
  };
}

export type AutoBackups = ReturnType<typeof createAutoBackups>;
