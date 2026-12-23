import type { AutoBackupRequest } from '../../shared/requests/auto-backup';
import type { AutoBackups } from '../session-auto-backup';
import type { AppRequestHandlers } from './types';

export type AutoBackupKind = AutoBackupRequest['kind'];

export function autoBackupHandlers(backups: Pick<AutoBackups, 'view' | 'set'>): AppRequestHandlers<AutoBackupKind> {
  return {
    'read-auto-backup': () => backups.view(),
    'set-auto-backup': ({ on, everyDays, keep }) => backups.set({ on, everyDays, keep }),
  };
}
