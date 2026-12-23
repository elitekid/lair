// Check the shape of the automatic backup requests.
import * as v from 'valibot';
import { AUTO_BACKUP_DAYS, AUTO_BACKUP_KEEP, type AutoBackupDays, type AutoBackupRequest } from '../../shared/requests/auto-backup';
import { fits, type InputReaders } from './common';

const settingsSchema = v.object({ on: v.boolean(), everyDays: v.picklist(AUTO_BACKUP_DAYS), keep: v.picklist(AUTO_BACKUP_KEEP) });

export const AUTO_BACKUP_INPUTS = {
  'read-auto-backup': () => ({ kind: 'read-auto-backup' }),
  'set-auto-backup': r => fits(settingsSchema, r)
    ? { kind: 'set-auto-backup', on: r.on as boolean, everyDays: r.everyDays as AutoBackupDays, keep: r.keep as number } : undefined,
} satisfies InputReaders<AutoBackupRequest['kind']>;
