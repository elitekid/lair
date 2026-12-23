import { configureDeferredRestore, scheduleAfterRequests } from './deferred-restart';
import type { BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { dirname } from 'node:path';
import type { RecordsBackup, RemoteBlocker, RemoteResolve } from '../shared/contracts';
import type { UiLanguage } from '../shared/i18n/core';
import { t as wireText, wire, wireLocal, type WireText } from '../shared/i18n/wire';
import type { Origin, PickPurpose } from '../host/request-gate';
import { wireRefusal as doorRefusal, type RemoteChannel } from '../host/remote-channels/common';
import { lastRestoreFile } from '../host/remote-channels/records';
import { inspectRecordsBackup, recordsBackupFingerprint, removeRestorePlan, requireSameRecordsBackup, RestorePrepareError, writeRestorePlan } from '../backend/restore';
import type { CallBackendOptions } from './backend-link';
import type { UpdateManager } from './update/manager';
import type { UpdateJob } from './update/types';

export function remoteResolve(value: unknown): RemoteResolve {
  const resolve = (value ?? {}) as { closeTerminals?: unknown; discardUnsaved?: unknown; endTemporary?: unknown };
  return { closeTerminals: resolve.closeTerminals === true, discardUnsaved: resolve.discardUnsaved === true, endTemporary: resolve.endTemporary === true };
}

/** pc-blocked refusal with a user-facing summary and a list in detail.blockers. */
export function blockedRefusal(what: 'restart' | 'backup' | 'restore' | 'import', blockers: RemoteBlocker[]): Error {
  // Keep the message format. Render list in the host UI language for older clients and include listKo and listEn for client language selection.
  // detail.blockers provides the machine-readable list.
  const lineIn = (language: UiLanguage, item: RemoteBlocker): string => item.kind === 'active-work' ? wireText.in(language, 'wireRemote.blocked.activeWork', { count: item.count })
    : item.kind === 'storage-error' ? wireText.in(language, 'wireRemote.blocked.storageError')
      : item.kind === 'copy-saving' ? wireText.in(language, 'wireRemote.blocked.copySaving')
        : item.kind === 'send-pending' ? wireText.in(language, 'wireRemote.blocked.sendPending')
          : item.kind === 'busy-terminals' ? wireText.in(language, 'wireRemote.blocked.busyTerminals', { count: item.items.length })
            : item.kind === 'temporary' ? wireText.in(language, 'wireRemote.blocked.temporary', { count: item.count })
              : wireText.in(language, 'wireRemote.blocked.unsaved', { count: item.items.length });
  const pieces = blockers.map((item): [WireText, string] => item.kind === 'active-work' ? [wire('wireRemote.blocked.activeWork', { count: item.count }), `진행 중이거나 승인 대기인 작업 ${item.count}개`]
    : item.kind === 'storage-error' ? [wire('wireRemote.blocked.storageError'), '저장하지 못한 결과']
      : item.kind === 'copy-saving' ? [wire('wireRemote.blocked.copySaving'), '사본 저장이나 백업 중']
        : item.kind === 'send-pending' ? [wire('wireRemote.blocked.sendPending'), '연결한 컴퓨터의 Lair 창에서 보낸 요청의 접수 확인 중']
          : item.kind === 'busy-terminals' ? [wire('wireRemote.blocked.busyTerminals', { count: item.items.length }), `프로그램이 도는 터미널 ${item.items.length}개`]
            : item.kind === 'temporary' ? [wire('wireRemote.blocked.temporary', { count: item.count }), `임시 대화 ${item.count}개(다시 시작하면 사라져)`]
              : [wire('wireRemote.blocked.unsaved', { count: item.items.length }), `연결한 컴퓨터의 Lair 창에 저장하지 않은 글 ${item.items.length}개`]);
  const lines = pieces.map(([, sentence]) => sentence);
  const list = pieces.map(([text, sentence]) => wireLocal(text, sentence)).join(', ');
  const listKo = blockers.map(item => lineIn('ko', item)).join(', ');
  const listEn = blockers.map(item => lineIn('en', item)).join(', ');
  const key = what === 'restart' ? 'wireRemote.blocked.restart' : what === 'backup' ? 'wireRemote.blocked.backup' : what === 'restore' ? 'wireRemote.blocked.restore' : 'wireRemote.blocked.import';
  const args = { list, listKo, listEn };
  return doorRefusal('pc-blocked', wire(key, args), `연결한 컴퓨터를 ${what === 'restart' ? '다시 시작' : what === 'backup' ? '백업' : what === 'restore' ? '복원' : '가져오기'}할 수 없어. ${lines.join(', ')}.`, { blockers });
}

/** Update preparation result shared by local and remote update application. */
export type PreparedUpdate = { manager: UpdateManager; ready: UpdateJob; job: UpdateJob; workDir: string };

export interface RemoteLifecycleDependencies {
  /** App data directory containing restore plans and the last restore result. */
  dataDirectory: string;
  /** Write one main process log line. */
  log(line: string): void;
  /** Runtime request. */
  callBackend(request: unknown, options?: CallBackendOptions | (() => void)): Promise<unknown>;
  /** Look up the optional app update manager per request. */
  updates(): UpdateManager | undefined;
  /** Resolve the current main window or null per request because windows can be recreated. */
  window(): BrowserWindow | null;
  /** Check whether the app is closing at request time. */
  closed(): boolean;
  /** Set the records backup or restore busy flag. */
  setBackupBusy(value: boolean): void;
  /** Acquire the transition lock for remote restart or restore. */
  beginRemoteTransition(): void;
  /** Release the transition lock for remote restart or restore. */
  endRemoteTransition(): void;
  /** List restart blockers or return an empty array. */
  remoteCloseCheck(origin: Origin, resolve: RemoteResolve): Promise<RemoteBlocker[]>;
  /** Schedule a checked remote restart and call afterFail on failure. */
  scheduleRemoteRestart(reason: 'restart' | 'restore', by: string, consent: RemoteResolve, afterFail?: () => Promise<void>, update?: { job: UpdateJob; workDir: string }, deferred?: boolean): void | Promise<void>;
  /** Prepare to apply the update. */
  prepareUpdateJob(): Promise<PreparedUpdate>;
  /** Update directory path or undefined. */
  updateFolderTarget(manager: UpdateManager): string | undefined;
  /** Check whether this origin selected the path for this purpose. */
  picked(origin: Origin, path: string, purpose: PickPurpose): boolean;
}

/** Remote restart, update check, download, application and records restore channels. */
export function createRemoteLifecycleChannels(deps: RemoteLifecycleDependencies): Record<'remote:restart' | 'remote:update' | 'remote:update-apply' | 'remote:restore', RemoteChannel> {
  // Validate AI backup folders immediately and defer restoration until all requests finish. User-initiated remote restores still run immediately.
  configureDeferredRestore(async (origin, path) => {
    if (typeof path !== 'string') throw doorRefusal('invalid-args', wire('wireRemote.refuse.restoreFolderPick'), '복원할 백업 폴더 경로가 필요합니다.');
    const backup = await inspectRestoreTarget(path);
    const target = { path: backup.path, fingerprint: recordsBackupFingerprint(backup) };
    return scheduleAfterRequests(async id => {
      await restore(origin, { path: target.path, confirmed: true, restoreId: id }, target);
    });
  });
  return {
    // Return blockers for remote restart without opening host dialogs.
    'remote:restart': { run: async (origin, [value]) => {
      // Block new remote work from checks through restart to avoid disconnecting subsequently opened terminals without consent.
      const consent = remoteResolve((value as { resolve?: unknown } | undefined)?.resolve);
      deps.beginRemoteTransition();
      try {
        const blockers = await deps.remoteCloseCheck(origin, consent);
        if (blockers.length) throw blockedRefusal('restart', blockers);
        const by = origin.kind === 'remote' ? origin.deviceName : '';
        deps.log(`원격 다시 시작 · ${by}`);
        deps.scheduleRemoteRestart('restart', by, consent);
        return { restarting: true };
      } catch (error) { deps.endRemoteTransition(); throw error; }
    } },
    // Remote app update status, checks, downloads, cancellation, auto-checks and directory path. Server builds lack an update manager and omit this capability.
    'remote:update': { run: async (origin, [value]) => {
      const request = (value ?? {}) as { action?: unknown; on?: unknown };
      const by = origin.kind === 'remote' ? origin.deviceName : '';
      const manager = deps.updates();
      if (!manager) throw doorRefusal('rejected', wire('wireRemote.refuse.updateUnavailable'), '이 컴퓨터에서 앱 업데이트를 쓸 수 없어.');
      switch (request.action) {
        case 'status': return manager.status();
        case 'check': deps.log(`원격 앱 업데이트 확인 · ${by}`); return manager.check();
        case 'download': deps.log(`원격 앱 업데이트 받기 · ${by}`); return manager.download();
        case 'cancel': deps.log(`원격 앱 업데이트 받기 취소 · ${by}`); manager.cancel(); return manager.status();
        case 'auto':
          if (typeof request.on !== 'boolean') throw doorRefusal('invalid-args', wire('wireRemote.refuse.updateAutoInvalid'), '자동 확인은 켜기나 끄기로 보내 줘.');
          deps.log(`원격 앱 업데이트 자동 확인 ${request.on ? '켬' : '끔'} · ${by}`);
          return manager.setAutoCheck(request.on);
        case 'folder': {
          const path = deps.updateFolderTarget(manager);
          if (!path) throw doorRefusal('not-found', wire('wireRemote.refuse.updateNoFolder'), '업데이트 폴더를 찾지 못했어.');
          return { path };
        }
        default: throw doorRefusal('invalid-args', wire('wireRemote.refuse.updateActionCheck'), '업데이트 동작을 확인해 줘.');
      }
    } },
    // Apply remote updates via the restart sequence of transition lock, blocker check, update lock, notification and restart. Roll back all steps on failure.
    'remote:update-apply': { run: async (origin, [value]) => {
      const consent = remoteResolve((value as { resolve?: unknown } | undefined)?.resolve);
      deps.beginRemoteTransition();
      let applying: { manager: UpdateManager; jobId: string } | null = null;
      try {
        // As in local windows, download any newer release before applying an update.
        const updates = deps.updates();
        if (updates && !(await updates.latestBeforeApply())) throw doorRefusal('rejected', wire('wireRemote.refuse.updateNewerFound'), '더 새로운 버전이 나왔습니다. 그 버전을 받은 뒤 다시 시작하세요.');
        const { manager, job, workDir, ready } = await deps.prepareUpdateJob().catch(error => {
          throw doorRefusal('rejected', wire('wireRemote.refuse.updateApplyFailed', { reason: error instanceof Error ? error.message : String(error) }), error instanceof Error ? error.message : String(error));
        });
        const blockers = await deps.remoteCloseCheck(origin, consent);
        if (blockers.length) throw blockedRefusal('restart', blockers);
        if (!(await manager.beginApply(ready.jobId))) throw doorRefusal('rejected', wire('wireRemote.refuse.updateBusyApply'), '앱 업데이트를 이미 적용하고 있어.');
        applying = { manager, jobId: ready.jobId };
        const by = origin.kind === 'remote' ? origin.deviceName : '';
        deps.log(`원격 앱 업데이트 적용 · ${by}`);
        deps.scheduleRemoteRestart('restart', by, consent, async () => { manager.endApply(); }, { job, workDir });
        return { restarting: true };
      } catch (error) {
        if (applying && !deps.closed()) applying.manager.endApply();
        deps.endRemoteTransition();
        throw error;
      }
    } },
    'remote:restore': { run: async (origin, [value]) => restore(origin, value) },
  };
  async function inspectRestoreTarget(path: string): ReturnType<typeof inspectRecordsBackup> {
    try { return await inspectRecordsBackup(path, deps.dataDirectory); }
    catch (error) {
      if (error instanceof RestorePrepareError) {
        throw doorRefusal(error.kind, wire('wireRemote.refuse.restoreInsideData'), '앱 데이터 폴더 안의 폴더로는 복원할 수 없어.');
      }
      throw error;
    }
  }

  /** target is the backup inspected by the AI action before scheduling. */
  async function restore(origin: Origin, value: unknown, target?: { path: string; fingerprint: string }): Promise<{ restarting: true; restoreId: string }> {
      const request = (value ?? {}) as { path?: unknown; confirmed?: unknown; resolve?: unknown; restoreId?: unknown };
      if (typeof request.path !== 'string' || (!target && !deps.picked(origin, request.path, 'restore'))) throw doorRefusal('invalid-args', wire('wireRemote.refuse.restoreFolderPick'), '복원할 백업 폴더를 연결한 컴퓨터 폴더 고르기로 골라 줘.');
      if (request.confirmed !== true) throw doorRefusal('confirm-required', wire('wireRemote.refuse.restoreConfirm'), '복원은 바뀌는 범위를 확인한 뒤 보내 줘.');
      // ID for the requesting device to distinguish this restore from previous results after reconnection.
      const restoreId = typeof request.restoreId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(request.restoreId) ? request.restoreId : randomUUID();
      const consent = remoteResolve(request.resolve);
      // Acquire the transition lock before the first await. Roll back plan, windows and locks on any failure through restart scheduling.
      deps.beginRemoteTransition();
      let planned = false;
      try {
        const backup = await inspectRestoreTarget(request.path);
        if (target) requireSameRecordsBackup(backup, target.path, target.fingerprint);
        const blockers = await deps.remoteCloseCheck(origin, consent);
        if (blockers.length) throw blockedRefusal('restore', blockers);
        deps.setBackupBusy(true);
        try {
          // Save current records as a regular restorable backup in the same directory as for local restore.
          const before = await deps.callBackend({ kind: 'backup-records', destination: dirname(backup.path) }) as RecordsBackup;
          if (before.integrity !== 'ok' || !before.matchesSource) throw doorRefusal('rejected', wire('wireRemote.refuse.restoreBackupUnverified', { path: before.path }), `지금 기록의 복원 전 백업이 확인되지 않아 복원하지 않았어. ${before.path}`);
          // Clear previous restore results first to prevent reconnecting devices mistaking them for this result.
          rmSync(lastRestoreFile(deps.dataDirectory), { force: true });
          await writeRestorePlan(deps.dataDirectory, backup.path, before.path, restoreId, target?.fingerprint);
          planned = true;
        } finally { deps.setBackupBusy(false); }
        const by = origin.kind === 'remote' ? origin.deviceName : '';
        deps.log(`원격 복원 · ${by} · ${backup.path}`);
        if (target) await deps.scheduleRemoteRestart('restore', by, consent, undefined, undefined, true);
        else deps.scheduleRemoteRestart('restore', by, consent, () => removeRestorePlan(deps.dataDirectory));
        return { restarting: true, restoreId };
      } catch (error) {
        if (planned) await removeRestorePlan(deps.dataDirectory).catch(() => undefined);
        deps.endRemoteTransition();
        throw error;
      }
  }
}
