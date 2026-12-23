import { readFileSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import { inspectRecordsBackup, listRestoreLeftovers, removeRestoreLeftover } from '../../backend/restore';
import { isWireText, wire } from '../../shared/i18n/wire';
import type { Origin, PickPurpose } from '../request-gate';
import { wireRefusal, type RemoteChannel } from './common';

/** The restore initiator and result channel share this path for the latest restore result. */
export function lastRestoreFile(dataDirectory: string): string {
  return join(dataDirectory, 'remote', 'last-restore.json');
}

export interface RecordsChannelDeps {
  dataDirectory: string;
  picked(origin: Origin, path: string, purpose: PickPurpose): boolean;
  /** Backup and import requests without options. */
  callBackend(request: unknown): Promise<unknown>;
  /** Fetch a snapshot to count current sessions in the restore preview. */
  currentSessions(origin: Origin): Promise<{ sessions: unknown[] }>;
  /** Serialize backup and import operations and log them. */
  runRecordsJob<T>(job: 'backup' | 'import', origin: Origin, run: () => Promise<T>): Promise<T>;
  log?(line: string): void;
}

// Backup, restore and import from production Lair require host folder selections matching the operation.
export function createRecordsChannels(deps: RecordsChannelDeps): Record<'remote:backup' | 'remote:restore-inspect' | 'remote:last-restore' | 'remote:import-inspect' | 'remote:import-run' | 'lair:list-restore-leftovers' | 'lair:remove-restore-leftover', RemoteChannel> {
  /** Both the source and attachment directories must have been selected for import. */
  const importPicks = (origin: Origin, value: unknown): { folder: string; uploads?: string } => {
    const request = (value ?? {}) as { folder?: unknown; uploads?: unknown };
    if (typeof request.folder !== 'string' || !deps.picked(origin, request.folder, 'import')) throw wireRefusal('invalid-args', wire('wireRemote.refuse.importFolderPick'), '가져올 운영 Lair 폴더를 연결한 컴퓨터 폴더 고르기로 골라 줘.');
    if (request.uploads !== undefined && request.uploads !== null && (typeof request.uploads !== 'string' || !deps.picked(origin, request.uploads, 'import'))) {
      throw wireRefusal('invalid-args', wire('wireRemote.refuse.attachmentFolderPick'), '첨부 실물 폴더를 연결한 컴퓨터 폴더 고르기로 골라 줘.');
    }
    return { folder: request.folder, ...(typeof request.uploads === 'string' ? { uploads: request.uploads } : {}) };
  };
  return {
    'remote:backup': { run: async (origin, [value]) => {
      const path = (value as { path?: unknown } | undefined)?.path;
      if (typeof path !== 'string' || !deps.picked(origin, path, 'backup')) throw wireRefusal('invalid-args', wire('wireRemote.refuse.backupFolderPick'), '백업을 만들 폴더를 연결한 컴퓨터 폴더 고르기로 골라 줘.');
      return deps.runRecordsJob('backup', origin, () => deps.callBackend({ kind: 'backup-records', destination: path }));
    } },
    'remote:restore-inspect': { run: async (origin, [value]) => {
      const path = (value as { path?: unknown } | undefined)?.path;
      if (typeof path !== 'string' || !deps.picked(origin, path, 'restore')) throw wireRefusal('invalid-args', wire('wireRemote.refuse.restoreFolderPick'), '복원할 백업 폴더를 연결한 컴퓨터 폴더 고르기로 골라 줘.');
      const data = realpathSync(deps.dataDirectory);
      if (path === data || path.startsWith(data + sep)) throw wireRefusal('rejected', wire('wireRemote.refuse.restoreInsideData'), '앱 데이터 폴더 안의 폴더로는 복원할 수 없어.');
      const backup = await inspectRecordsBackup(path);
      const current = await deps.currentSessions(origin);
      return { backup, currentSessions: current.sessions.length };
    } },
    'remote:last-restore': { run: async () => {
      try {
        const value = JSON.parse(readFileSync(lastRestoreFile(deps.dataDirectory), 'utf8')) as { ok?: unknown; message?: unknown; messageI18n?: unknown; at?: unknown; id?: unknown };
        if (typeof value.at !== 'string' || Date.now() - Date.parse(value.at) > 86_400_000) return null;
        return { ok: value.ok === true, message: String(value.message ?? ''), ...(isWireText(value.messageI18n) ? { messageI18n: value.messageI18n } : {}), at: value.at, ...(typeof value.id === 'string' ? { id: value.id } : {}) };
      } catch { return null; }
    } },
    'remote:import-inspect': { run: async (origin, [value]) => {
      const { folder, uploads } = importPicks(origin, value);
      return deps.callBackend({ kind: 'inspect-lair-import', folder, ...(uploads ? { uploads } : {}) });
    } },
    'remote:import-run': { run: async (origin, [value]) => {
      if ((value as { confirmed?: unknown } | undefined)?.confirmed !== true) throw wireRefusal('confirm-required', wire('wireRemote.refuse.importConfirm'), '가져오기는 미리보기를 확인한 뒤 보내 줘.');
      const { folder, uploads } = importPicks(origin, value);
      return deps.runRecordsJob('import', origin, () => deps.callBackend({ kind: 'import-lair', folder, ...(uploads ? { uploads } : {}) }));
    } },
    'lair:list-restore-leftovers': { run: async () => listRestoreLeftovers(deps.dataDirectory) },
    'lair:remove-restore-leftover': { run: async (origin, [name]) => {
      const result = await removeRestoreLeftover(deps.dataDirectory, name);
      deps.log?.(`복원 뒤 옛 기록 폴더 지움 · ${String(name)} · ${result.bytes}B · ${origin.kind === 'remote' ? origin.deviceName : '창'}`);
      return result;
    } },
  };
}
