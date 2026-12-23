import { app, dialog } from 'electron';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { t } from '../shared/i18n/desktop';
import { wireLocal, wireOf } from '../shared/i18n/wire';
import { logLine } from '../backend/app-log';
import type { LairImportPreview, LairImportResult, RecordsBackup, RecordsPhase, Snapshot } from '../shared/contracts';
import { lastRestoreFile, type RecordsChannelDeps } from '../host/remote-channels/records';
import { inspectRecordsBackup, removeRestorePlan, writeRestorePlan } from '../backend/restore';
import { ownedMessageBox } from './message-box';
import { createRecordsAi } from './records-ai';
import { backupMessage, importNothingDetail, importQuestion, importResultDetail, restoreQuestion } from './records-text';
import { blockedRefusal } from './remote-lifecycle';
import type { IpcRegister } from './ipc-register';
import type { createAppLifecycle } from './app-lifecycle';
import type { createBackendLink } from './backend-link';
import type { Send } from './targets/send';
import type { PageContext, PageEntry, WindowRegistry } from './targets/window-registry';
import { testHidden } from './test-hidden';

type AppLifecycle = ReturnType<typeof createAppLifecycle>;
type BackendLink = ReturnType<typeof createBackendLink>;

export interface RecordsFlowDeps {
  dataDirectory: string;
  ipc: IpcRegister;
  callBackend: BackendLink['call'];
  status: BackendLink['status'];
  quitting: AppLifecycle['quitting'];
  closed: AppLifecycle['closed'];
  restart: AppLifecycle['restart'];
  confirmTemporaryLoss: AppLifecycle['confirmTemporaryLoss'];
  /** Fallback flow target for menu actions without an initiating page, either 'local' or the remote host ID. */
  targetId: string;
  lastFocused: WindowRegistry['lastFocused'];
  /** Registry entry if the pinned page is still alive. */
  entry: WindowRegistry['entry'];
  fromSender: WindowRegistry['fromSender'];
  toOwner: Send['toOwner'];
  /** Whether file export is running. */
  fileOutputBusy(): boolean;
  pickedRealPath(path: string): string;
}

export function createRecordsFlow(deps: RecordsFlowDeps) {
  // Route quit requests through menu confirmation to prevent the updater from forcibly closing a running app.
  let backupBusy = false;
  // Lock the flow from folder selection through result or error dialogs. Track backupBusy separately because restart checks require clearing it just before restart.
  let recordsFlow = false;
  // Last flow state sent to the UI, queried once on reload. Return null when inactive.
  let recordsPhaseNow: RecordsPhase | null = null;
  // The single flow lock allows one initiating page. Send step updates only there.
  let phaseCtx: PageContext | null = null;
  /** Pin the initiating page or the most recently focused page for menu actions. */
  function beginFlow(origin?: PageContext): PageEntry | null {
    const page = (origin ? deps.entry(origin) : null) ?? deps.lastFocused(deps.targetId);
    phaseCtx = page?.ctx ?? null;
    return page;
  }
  /** Notify the initiating page of records flow state. */
  function sendRecordsPhase(phase: RecordsPhase): void {
    recordsPhaseNow = phase.active ? phase : null;
    if (phaseCtx) deps.toOwner(phaseCtx, 'lair:records-phase', phase);
    if (!phase.active) phaseCtx = null;
  }
  /** Report a dialog-free pending request as a step. Reset step to null on success or failure. */
  async function recordsWait<T>(kind: RecordsPhase['kind'], step: 'inspect' | 'run', work: () => Promise<T>): Promise<T> {
    sendRecordsPhase({ kind, step, active: true });
    try { return await work(); } finally { sendRecordsPhase({ kind, step: null, active: true }); }
  }
  /** Reconnecting devices read the last restore result via app.lastRestore. */
  function lastRestorePath(): string { return lastRestoreFile(deps.dataDirectory); }

  /** Back up without a picker (--backup-records-to). Report results to the console and backup directory manifest. */
  async function backupRecordsTo(target: string): Promise<void> {
    if (backupBusy || deps.quitting()) { console.error('Lair backup skipped: 다른 백업이나 종료가 진행 중이야.'); return; }
    backupBusy = true;
    try {
      if (!target || !isAbsolute(target) || !existsSync(target) || !statSync(target).isDirectory()) throw new Error(
            /* i18n-keep: CLI backup catch reports this error only through console.error and logLine */ `백업할 폴더를 찾을 수 없어: ${target}`);
      const result = await deps.callBackend({ kind: 'backup-records', destination: realpathSync(target) }) as RecordsBackup;
      console.log(`Lair backup ${result.ok ? 'ok' : 'unverified'} ${JSON.stringify(result)}`);
      logLine('main', `기록 백업(명령) ${backupSummary(result)}`);
    } catch (error) {
      console.error(`Lair backup failed: ${error instanceof Error ? error.message : String(error)}`);
      logLine('main', `기록 백업(명령) 실패 · ${error instanceof Error ? error.message : String(error)}`);
    } finally { backupBusy = false; }
  }

  /** Log backup results without the user-selected destination. */
  function backupSummary(result: RecordsBackup): string {
    // Keep this lair.log-only summary in Korean for all three logLine calls.
    const verdict = result.ok
      ?
      /* i18n-keep: backupSummary is used only by logLine */
      '확인됨'
      :
      /* i18n-keep: backupSummary is used only by logLine */
      '확인 안 됨';
    const matches = result.matchesSource
      ?
      /* i18n-keep: backupSummary is used only by logLine */
      '예'
      :
      /* i18n-keep: backupSummary is used only by logLine */
      '아니오';
    return (
      /* i18n-keep: backupSummary is used only by logLine */
      `${verdict} · 대화 ${result.sessions}개 · 파일 ${result.files}개 · DB 무결성 ${result.integrity}`
      +
      /* i18n-keep: backupSummary is used only by logLine */
      ` · 원본과 행 일치 ${matches}`);
  }

  /** Menu backup uses only the OS folder picker for the destination and reports results in a dialog. */
  async function backupRecords(origin?: PageContext): Promise<void> {
    if (backupBusy || recordsFlow || deps.quitting()) return;
    backupBusy = true;
    recordsFlow = true;
    const page = beginFlow(origin);
    sendRecordsPhase({ kind: 'backup', step: null, active: true });
    const owner = page && !page.window.isDestroyed() ? page.window : undefined;
    const show = (options: Electron.MessageBoxOptions) => ownedMessageBox(options, owner);
    try {
      const options: Electron.OpenDialogOptions = { title: t('desktop.backup.pickTitle'), buttonLabel: t('desktop.backup.pickButton'),
        properties: ['openDirectory', 'createDirectory'], message: t('desktop.backup.pickMessage') };
      const chosen = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
      if (chosen.canceled || !chosen.filePaths[0]) return;
      const destination = deps.pickedRealPath(chosen.filePaths[0]);
      const result = await recordsWait('backup', 'run', () => deps.callBackend({ kind: 'backup-records', destination })) as RecordsBackup;
      logLine('main', `기록 백업 ${backupSummary(result)}`);
      await show({ ...backupMessage(result), buttons: [t('desktop.dialog.ok')] });
    } catch (error) {
      logLine('main', `기록 백업 실패 · ${error instanceof Error ? error.message : String(error)}`);
      await show({ type: 'error', buttons: [t('desktop.dialog.ok')], message: t('desktop.backup.failed'), detail: wireLocal(wireOf(error), error instanceof Error ? error.message : String(error)) });
    } finally {
      backupBusy = false;
      recordsFlow = false;
      sendRecordsPhase({ kind: 'backup', step: null, active: false });
    }
  }

  /**
   * For menu restore, inspect the backup and confirm the affected scope. Back up current records in the same folder,
   * write a plan and restart. Apply changes on restart before launching the runtime.
   */
  async function restoreRecords(origin?: PageContext): Promise<void> {
    if (backupBusy || recordsFlow || deps.quitting()) return;
    backupBusy = true;
    recordsFlow = true;
    const page = beginFlow(origin);
    sendRecordsPhase({ kind: 'restore', step: null, active: true });
    const owner = page && !page.window.isDestroyed() ? page.window : undefined;
    const show = (options: Electron.MessageBoxOptions) => ownedMessageBox(options, owner);
    let planned = false;
    try {
      const status = await deps.status();
      if (status.active + status.delegations > 0) throw new Error(t('desktop.work.restoreBlocked', { active: String(status.active), delegations: String(status.delegations) }));
      if (status.storageError) throw new Error(t('desktop.restore.saveFirst'));
      const temporaryAsked = !!status.temporary;
      if (!await deps.confirmTemporaryLoss(status.temporary)) return;
      if (deps.fileOutputBusy()) throw new Error(t('desktop.restore.fileBusy'));
      const options: Electron.OpenDialogOptions = { title: t('desktop.restore.pickTitle'), buttonLabel: t('desktop.restore.pickButton'), properties: ['openDirectory'],
        message: t('desktop.restore.pickMessage') };
      const chosen = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
      if (chosen.canceled || !chosen.filePaths[0]) return;
      const folder = deps.pickedRealPath(chosen.filePaths[0]);
      const data = realpathSync(deps.dataDirectory);
      if (folder === data || folder.startsWith(data + sep)) throw new Error(t('desktop.restore.insideData'));
      const { backup, current } = await recordsWait('restore', 'inspect', async () => ({
        backup: await inspectRecordsBackup(folder),
        current: await deps.callBackend({ kind: 'snapshot' }) as Snapshot,
      }));
      const answer = await show({ type: 'warning', buttons: [t('desktop.restore.confirmButton'), t('desktop.dialog.cancel')], defaultId: 1, cancelId: 1,
        message: t('desktop.restore.confirmTitle'), detail: restoreQuestion(backup, current.sessions.length) });
      if (answer.response !== 0) return;
      // Make a regular pre-restore backup so the same menu can restore it.
      await recordsWait('restore', 'run', async () => {
        const before = await deps.callBackend({ kind: 'backup-records', destination: dirname(backup.path) }) as RecordsBackup;
        // Allow mismatches limited to archived attachments already missing from current records.
        if (before.integrity !== 'ok' || !before.matchesSource) throw new Error(t('desktop.restore.beforeUnverified', { path: before.path }));
        await writeRestorePlan(deps.dataDirectory, backup.path, before.path);
        planned = true;
      });
      backupBusy = false;
      await deps.restart(false, temporaryAsked);
      // Delete the plan if restart is blocked to prevent unintended restoration at next launch.
      if (!deps.closed()) { await removeRestorePlan(deps.dataDirectory); planned = false; }
    } catch (error) {
      if (planned) await removeRestorePlan(deps.dataDirectory).catch(() => undefined);
      logLine('main', `복원 준비 실패 · ${error instanceof Error ? error.message : String(error)}`);
      await show({ type: 'error', buttons: [t('desktop.dialog.ok')], message: t('desktop.restore.failed'), detail: wireLocal(wireOf(error), error instanceof Error ? error.message : String(error)) });
    } finally {
      backupBusy = false;
      recordsFlow = false;
      sendRecordsPhase({ kind: 'restore', step: null, active: false });
    }
  }

  /**
   * Menu import reads the selected production Lair conversation folder without modifying it.
   * Preview included and excluded items for confirmation before importing as new conversations.
   */
  async function importLairRecords(origin?: PageContext): Promise<void> {
    if (backupBusy || recordsFlow || deps.quitting()) return;
    backupBusy = true;
    recordsFlow = true;
    const page = beginFlow(origin);
    sendRecordsPhase({ kind: 'import', step: null, active: true });
    const owner = page && !page.window.isDestroyed() ? page.window : undefined;
    const show = (options: Electron.MessageBoxOptions) => ownedMessageBox(options, owner);
    const pick = (options: Electron.OpenDialogOptions) => owner ? dialog.showOpenDialog(owner, options) : dialog.showOpenDialog(options);
    try {
      const home = join(app.getPath('home'), '.lair', 'lair-sessions');
      const chosen = await pick({ title: t('desktop.import.pickTitle'), buttonLabel: t('desktop.import.pickButton'),
        defaultPath: existsSync(home) ? home : app.getPath('home'), properties: ['openDirectory', 'showHiddenFiles'],
        message: t('desktop.import.pickMessage') });
      if (chosen.canceled || !chosen.filePaths[0]) return;
      const folder = deps.pickedRealPath(chosen.filePaths[0]);
      let preview = await recordsWait('import', 'inspect', () => deps.callBackend({ kind: 'inspect-lair-import', folder })) as LairImportPreview;
      if (!preview.fresh) {
        await show({ type: 'info', buttons: [t('desktop.dialog.ok')], message: t('desktop.import.nothing'), detail: importNothingDetail(preview) });
        return;
      }
      // Ask once for production Lair's data/uploads location because the data folder omits the attachment path.
      if (preview.attachments.total) {
        const uploads = await pick({ title: t('desktop.import.uploadsTitle'), buttonLabel: t('desktop.import.uploadsButton'), defaultPath: app.getPath('home'),
          properties: ['openDirectory', 'showHiddenFiles'],
          message: t('desktop.import.uploadsMessage', { count: preview.attachments.total }) });
        if (!uploads.canceled && uploads.filePaths[0]) {
          const uploadsFolder = deps.pickedRealPath(uploads.filePaths[0]);
          preview = await recordsWait('import', 'inspect', () => deps.callBackend({ kind: 'inspect-lair-import', folder, uploads: uploadsFolder })) as LairImportPreview;
        }
      }
      const answer = await show({ type: 'question', buttons: [t('desktop.import.confirmButton'), t('desktop.dialog.cancel')], defaultId: 0, cancelId: 1,
        message: t('desktop.import.confirmTitle', { count: preview.fresh }), detail: importQuestion(preview) });
      if (answer.response !== 0) return;
      const result = await recordsWait('import', 'run', () => deps.callBackend({ kind: 'import-lair', folder, uploads: preview.attachments.uploads ?? undefined })) as LairImportResult;
      logLine('main', `운영 Lair 기록 가져오기 · 대화 ${result.imported}개 · 건너뜀 ${result.skipped}개 · 지운 대화 건너뜀 ${result.removed}개 · 실패 ${result.failed.length}개 · 첨부 사본 ${result.attachmentCopies}개`);
      // Offer project path mapping for conversations imported into sidebar folders.
      const filed = result.folders.filed > 0;
      const finished = await show({ type: result.failed.length ? 'warning' : 'info', buttons: filed ? [t('desktop.dialog.ok'), t('desktop.import.fixPaths')] : [t('desktop.dialog.ok')], defaultId: 0, cancelId: 0,
        message: t('desktop.import.doneTitle', { count: result.imported }), detail: importResultDetail(result) });
      if (filed && finished.response === 1) showImportedFolders(page?.ctx);
    } catch (error) {
      logLine('main', `운영 Lair 기록 가져오기 실패 · ${error instanceof Error ? error.message : String(error)}`);
      await show({ type: 'error', buttons: [t('desktop.dialog.ok')], message: t('desktop.import.failed'), detail: wireLocal(wireOf(error), error instanceof Error ? error.message : String(error)) });
    } finally {
      backupBusy = false;
      recordsFlow = false;
      sendRecordsPhase({ kind: 'import', step: null, active: false });
    }
  }

  /** Raise the window and signal it to open imported conversation path mapping. Reopen closed windows and let preload buffer early signals. */
  function showImportedFolders(source: PageContext | null | undefined): void {
    // Target only the initiating page. Skip UI work if it disappeared.
    const target = source ? deps.entry(source)?.window : undefined;
    if (!target || target.isDestroyed()) return;
    if (!testHidden()) {
      if (target.isMinimized()) target.restore();
      target.show();
      target.focus();
    }
    if (source) deps.toOwner(source, 'lair:show-imported-folders');
  }

  /** Two records UI IPC handlers. */
  function registerIpc(): void {
    // Backup and restore settings buttons share menu functions and confirmation dialogs.
    // Pin button flows to the sender page for step updates and dialog parenting.
    deps.ipc.handle('lair:records', async (event, kind: unknown) => {
      const origin = deps.fromSender(event) ?? undefined;
      if (kind === 'backup') return backupRecords(origin);
      if (kind === 'restore') return restoreRecords(origin);
      if (kind === 'import') return importLairRecords(origin);
      throw new Error(t('desktop.records.badAction'));
    });
    // A reloaded UI queries state once. Only the initiating window's contents receives it.
    deps.ipc.handle('lair:records-phase', async event => {
      const asker = deps.fromSender(event);
      return asker && phaseCtx && asker.contentsId === phaseCtx.contentsId ? recordsPhaseNow : null;
    });
  }

  /** Remote backup and import lock used by the remote records channel. */
  const runRecordsJob: RecordsChannelDeps['runRecordsJob'] = async (job, origin, run) => {
    if (backupBusy || recordsFlow || deps.quitting()) throw blockedRefusal(job, [{ kind: 'copy-saving' }]);
    backupBusy = true;
    try {
      const result = await run();
      if (job === 'backup') logLine('main', `원격 기록 백업 · ${origin.kind === 'remote' ? origin.deviceName : ''} · ${backupSummary(result as RecordsBackup)}`);
      else {
        const imported = result as LairImportResult;
        logLine('main', `원격 운영 Lair 기록 가져오기 · ${origin.kind === 'remote' ? origin.deviceName : ''} · 대화 ${imported.imported}개 · 건너뜀 ${imported.skipped}개 · 실패 ${imported.failed.length}개`);
      }
      return result;
    } finally { backupBusy = false; }
  };

  /** Read backup activity for lifecycle restart checks. */
  function busy(): boolean {
    return backupBusy;
  }

  /** Update only backup activity during remote restore via the remote lifecycle channel. */
  function setBackupBusy(value: boolean): void {
    backupBusy = value;
  }

  /** AI actions app.records-backup, records-import-inspect and records-import share runRecordsJob with the remote records channel. Restore execution stays unavailable. */
  const ai = createRecordsAi({ callBackend: deps.callBackend, runRecordsJob, dataDirectory: deps.dataDirectory });

  return { busy, setBackupBusy, lastRestorePath, backupRecordsTo, backupRecords, restoreRecords, importLairRecords, registerIpc, runRecordsJob, ai };
}
