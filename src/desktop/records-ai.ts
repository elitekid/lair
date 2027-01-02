import { randomUUID } from 'node:crypto';
import { checkpoints, writeIoError } from '../backend/checkpoint-native';
import { clipChars, offsetOf, pageOf } from '../backend/requests/ai-result';
import { inspectRecordsBackup } from '../backend/restore';
import type { RecordsChannelDeps } from '../host/remote-channels/records';
import type { Origin } from '../host/request-gate';
import type { LairImportPreview, LairImportResult, RecordsBackup } from '../shared/contracts';
import { wire, WireError } from '../shared/i18n/wire';

// Implement AI actions app.records-backup, records-import-inspect, records-import, records-result and records-restore-inspect.
// Accept absolute paths in place of dialogs. Share runRecordsJob and runtime requests with remote:backup and remote:import-run.
// Support restore preview only. Keep the last import failures and one inspection result in memory for paging without subscriptions or timers.

export interface RecordsAiDependencies {
  /** Runtime request without options. */
  callBackend(request: unknown): Promise<unknown>;
  /** Records flow lock serializing backups and imports. */
  runRecordsJob: RecordsChannelDeps['runRecordsJob'];
  /** App data directory. Exclude its subdirectories from restoration. */
  dataDirectory: string;
}

export interface RecordsAiActions {
  /** Throw unless request.kind names one of the records-* actions above. */
  run(origin: Origin, request: Record<string, unknown>): Promise<unknown>;
}

/** Result row and text limits for unreadable files and import failures. */
const LIST_MAX = 20;
const REASON_CHARS = 200;
/** Inspection retention starts at inspection time and reads do not extend it. */
const INSPECTION_TTL_MS = 10 * 60_000;

/** Resolve links to an absolute local directory. Reject missing paths and non-directories. */
async function folders(value: unknown, field: string, uploads?: unknown, data?: string): Promise<{ folder: string; uploads?: string }> {
  type Api = { desktopFolders(value: string, second: boolean, uploads: string, restore: boolean, data: string): Promise<{ code: number; folder: string; uploads: string }> };
  const second = uploads !== undefined && uploads !== null;
  const out = await (checkpoints() as unknown as Api).desktopFolders(typeof value === 'string' ? value : '', second,
    typeof uploads === 'string' ? uploads : '', data !== undefined, data ?? '');
  if (out.code === 10 || out.code === 11) throw new WireError(wire('wireRemote.app.folderInvalid', { field: out.code === 11 ? 'uploads' : field }));
  if (out.code === 12) throw new WireError(wire('wireRemote.refuse.restoreInsideData'));
  if (out.code) throw writeIoError(out.code, 'realpath', data ?? '');
  return second ? { folder: out.folder, uploads: out.uploads } : { folder: out.folder };
}

async function existingFolder(value: unknown, field: string): Promise<string> {
  return (await folders(value, field)).folder;
}

async function importFolders(request: Record<string, unknown>): Promise<{ folder: string; uploads?: string }> {
  return folders(request.folder, 'folder', request.uploads);
}

// Keep the request-specific runtime array and replace only rows with long values or translation metadata.
function failedRows(rows: LairImportResult['failed']) {
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.file.length > REASON_CHARS || row.reason.length > REASON_CHARS || row.reasonI18n !== undefined) {
      rows[i] = { file: clipChars(row.file, REASON_CHARS), reason: clipChars(row.reason, REASON_CHARS) };
    }
  }
  return rows;
}

export function createRecordsAi(deps: RecordsAiDependencies): RecordsAiActions {
  const backup = async (origin: Origin, request: Record<string, unknown>) => {
    const destination = await existingFolder(request.destination, 'destination');
    const result = await deps.runRecordsJob('backup', origin, () => deps.callBackend({ kind: 'backup-records', destination })) as RecordsBackup;
    return { path: result.path, ok: result.ok, integrity: result.integrity, matchesSource: result.matchesSource, sessions: result.sessions, drafts: result.drafts, folders: result.folders,
      files: result.files, bytes: result.bytes, attachmentCopies: result.attachmentCopies, attachmentsMissing: result.attachmentsMissing, excluded: result.excluded.slice(0, LIST_MAX).map(item => clipChars(item, REASON_CHARS)) };
  };

  /** Keep only the latest import failure rows for records-result paging. */
  let lastImport: { resultId: string; failed: Array<{ file: string; reason: string }> } | null = null;

  /**
   * Import and restore previews share one latest inspection slot. Subsequent pages slice the same cached result.
   * Actual imports and restores reread the source.
   */
  let inspection: { resultId: string; key: string; value: unknown; timer: ReturnType<typeof setTimeout> } | null = null;
  const dropInspection = (): void => {
    clearTimeout(inspection?.timer);
    inspection = null;
  };

  /**
   * Reuse a matching unexpired resultId for the same target. Otherwise inspect again and store a new resultId.
   * If a supplied resultId required a new inspection, flag reinspected because earlier pages may differ.
   */
  const inspected = async <T>(request: Record<string, unknown>, key: string, check: () => Promise<T>): Promise<{ value: T; mark: { resultId: string; reinspected?: true } }> => {
    if (inspection && inspection.key === key && request.resultId === inspection.resultId) return { value: inspection.value as T, mark: { resultId: inspection.resultId } };
    const value = await check();
    dropInspection();
    const timer = setTimeout(dropInspection, INSPECTION_TTL_MS);
    timer.unref();
    inspection = { resultId: randomUUID(), key, value, timer };
    return { value, mark: { resultId: inspection.resultId, ...(request.resultId === undefined || request.resultId === null ? {} : { reinspected: true as const }) } };
  };

  const inspect = async (request: Record<string, unknown>) => {
    const offset = offsetOf(request.offset);
    const { folder, uploads } = await importFolders(request);
    // Cache rows in output format to avoid rebuilding the entire result per page.
    const { value: preview, mark } = await inspected(request, JSON.stringify(['import', folder, uploads ?? null]), async () => {
      const found = await deps.callBackend({ kind: 'inspect-lair-import', folder, ...(uploads ? { uploads } : {}) }) as LairImportPreview;
      return { ...found, unreadable: failedRows(found.unreadable) };
    });
    const { items, ...page } = pageOf(preview.unreadable, offset);
    return { ...mark, folder: preview.folder, files: preview.files, conversations: preview.conversations, messages: preview.messages, fresh: preview.fresh, already: preview.already, removed: preview.removed,
      unreadableCount: preview.unreadable.length, unreadable: items, ...page, favorites: preview.favorites, attachments: preview.attachments };
  };

  const importRun = async (origin: Origin, request: Record<string, unknown>) => {
    const { folder, uploads } = await importFolders(request);
    const result = await deps.runRecordsJob('import', origin, () => deps.callBackend({ kind: 'import-lair', folder, ...(uploads ? { uploads } : {}) })) as LairImportResult;
    // Import invalidates the preview's new and existing counts.
    dropInspection();
    lastImport = { resultId: randomUUID(), failed: failedRows(result.failed) };
    const { items, ...page } = pageOf(lastImport.failed, 0);
    // Fetch subsequent pages via records-result without rerunning import.
    return { imported: result.imported, turns: result.turns, skipped: result.skipped, removed: result.removed, failedCount: result.failed.length, failed: items, ...page,
      ...(page.nextOffset === undefined ? {} : { resultId: lastImport.resultId, continueWith: 'app.records-result' }),
      folderName: result.folderName, favorites: result.favorites, attachmentCopies: result.attachmentCopies, attachmentNotes: result.attachmentNotes };
  };

  const importResult = (request: Record<string, unknown>) => {
    if (!lastImport || request.resultId !== lastImport.resultId) throw new WireError(wire('wireRemote.app.importResultGone'));
    const { items, ...page } = pageOf(lastImport.failed, offsetOf(request.offset));
    // A field named failed would mark this read itself as failed in tool results.
    return { resultId: lastImport.resultId, importFailures: items, ...page };
  };

  /** Preview the backup inspection and current conversation count shown in the settings restore dialog without writing a plan or restarting. */
  const restoreInspect = async (request: Record<string, unknown>) => {
    const { folder } = await folders(request.path, 'path', undefined, deps.dataDirectory);
    const offset = offsetOf(request.offset);
    const { value: backup, mark } = await inspected(request, JSON.stringify(['restore', folder]), async () => {
      const { manifestFiles, tables, ...found } = await inspectRecordsBackup(folder);
      // Release hash references in this inspection-only list. undefined is omitted from page sizing and JSON output.
      const fileRows: Array<{ path: string; size: number; sha256?: string }> = manifestFiles;
      for (let i = 0; i < fileRows.length; i++) {
        const file = fileRows[i];
        file.sha256 = undefined;
        if (file.path.length > REASON_CHARS) file.path = clipChars(file.path, REASON_CHARS);
      }
      return { ...found, fileRows,
        tableRows: Object.entries(tables).map(([name, table]) => ({ name, rows: table.rows })) };
    });
    if (request.section === 'files') {
      const { items, ...page } = pageOf(backup.fileRows, offset);
      return { ...mark, path: backup.path, section: 'files' as const, files: items, ...page };
    }
    if (request.section === 'tables') {
      const { items, ...page } = pageOf(backup.tableRows, offset);
      return { ...mark, path: backup.path, section: 'tables' as const, tables: items, ...page };
    }
    const current = await deps.callBackend({ kind: 'snapshot' }) as { sessions: unknown[] };
    return { ...mark, path: backup.path, createdAt: backup.createdAt, sessions: backup.sessions, drafts: backup.drafts, folders: backup.folders, files: backup.files, bytes: backup.bytes,
      missingAttachments: backup.missingAttachments, hasArchive: backup.hasArchive, currentSessions: current.sessions.length };
  };

  return {
    run: async (origin, request) => {
      switch (request.kind) {
        case 'records-backup': return backup(origin, request);
        case 'records-import-inspect': return inspect(request);
        case 'records-import': return importRun(origin, request);
        case 'records-result': return importResult(request);
        case 'records-restore-inspect': return restoreInspect(request);
        default: throw new WireError(wire('wireRemote.app.remoteUnknownAction'));
      }
    },
  };
}
