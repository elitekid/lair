/**
 * Host and remote window menus share messages for backup, restore and production Lair import.
 */
import type { LairImportPreview, LairImportResult, RecordsBackup } from '../shared/contracts';
import { uiLocale } from '../shared/i18n/core';
import { t } from '../shared/i18n/desktop-system';
import { wireLocal } from '../shared/i18n/wire';

export interface BackupInspection {
  path: string; createdAt: string; sessions: number; drafts: number; folders: number; files: number; bytes: number; missingAttachments: number;
  /** Whether inspection found the library in the backup. Older hosts may omit this field. */
  hasArchive?: boolean;
}

const sizeText = (bytes: number) => bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))}KB` : `${(bytes / 1024 / 1024).toFixed(1)}MB`;
const names = (list: string[]) => list.length > 5 ? t('desktopSystem.records.namesMore', { list: list.slice(0, 5).join(', '), n: list.length - 5 }) : list.join(', ');
let numberLocale: ReturnType<typeof uiLocale>;
let numberFormat: Intl.NumberFormat;
function num(value: number): string {
  const locale = uiLocale();
  if (locale !== numberLocale) {
    numberFormat = new Intl.NumberFormat(locale);
    numberLocale = locale;
  }
  return numberFormat.format(value);
}

export function backupMessage(result: RecordsBackup): { type: 'info' | 'warning'; message: string; detail: string } {
  return {
    type: result.ok ? 'info' : 'warning',
    message: result.ok ? t('desktopSystem.records.backupDone') : t('desktopSystem.records.backupMismatch'),
    detail: [
      result.path,
      t('desktopSystem.records.backupCounts', { sessions: result.sessions, drafts: result.drafts, folders: result.folders, files: result.files, size: sizeText(result.bytes) }),
      t('desktopSystem.records.backupChecks', {
        integrity: result.integrity === 'ok' ? t('desktopSystem.records.integrityOk') : result.integrity,
        match: result.matchesSource ? t('desktopSystem.records.yes') : t('desktopSystem.records.no'),
        found: result.attachmentCopies - result.attachmentsMissing, total: result.attachmentCopies,
      }),
      t('desktopSystem.records.excluded', { list: result.excluded.map((name, index) => wireLocal(result.excludedI18n?.[index], name)).join(', ') }),
      ...(result.external?.count ? [t('desktopSystem.records.backupExternal', { count: result.external.count, size: sizeText(result.external.bytes) })] : []),
      t('desktopSystem.records.backupOpenHint'),
    ].join('\n'),
  };
}

export function restoreQuestion(backup: BackupInspection, currentSessions: number): string {
  return [
    backup.path,
    t('desktopSystem.records.restoreBackupInfo', { at: new Date(backup.createdAt).toLocaleString(uiLocale()), sessions: backup.sessions, drafts: backup.drafts, folders: backup.folders, files: backup.files, size: sizeText(backup.bytes) }),
    t('desktopSystem.records.restoreCurrent', { count: currentSessions }),
    ...(backup.missingAttachments ? [t('desktopSystem.records.restoreMissing', { count: backup.missingAttachments })] : []),
    t('desktopSystem.records.restoreChanges'),
    // Select by value. Show nothing if an older host omitted it.
    ...(backup.hasArchive === undefined ? [] : [t(backup.hasArchive ? 'desktopSystem.records.restoreArchiveIncluded' : 'desktopSystem.records.restoreArchiveNone')]),
    t('desktopSystem.records.restoreKept'),
    t('desktopSystem.records.restoreProcedure'),
  ].join('\n');
}

export function importNothingDetail(preview: LairImportPreview): string {
  return `${t('desktopSystem.records.importNothing', { total: preview.conversations, already: preview.already })}${preview.removed ? t('desktopSystem.records.importNothingRemoved', { count: preview.removed }) : ''}${preview.unreadable.length ? t('desktopSystem.records.importNothingUnreadable', { count: preview.unreadable.length }) : ''}`;
}

export function importQuestion(preview: LairImportPreview): string {
  const { folders, attachments } = preview;
  const filed = folders.filed
    ? `${t('desktopSystem.records.previewFiled', { count: folders.filed })}${folders.created.length ? t('desktopSystem.records.previewCreated', { list: names(folders.created) }) : ''}${folders.merged.length ? t('desktopSystem.records.previewMerged', { list: names(folders.merged) }) : ''} · `
    : '';
  const attachState = attachments.uploads === null ? t('desktopSystem.records.attachNoFolder')
    : attachments.found === attachments.total ? t('desktopSystem.records.attachAll', { uploads: attachments.uploads })
      : t('desktopSystem.records.attachSome', { found: attachments.found ?? 0, lost: attachments.total - (attachments.found ?? 0), uploads: attachments.uploads });
  return [
    preview.folder,
    `${t('desktopSystem.records.previewCounts', { total: preview.conversations, messages: num(preview.messages), fresh: preview.fresh, already: preview.already })}${preview.removed ? t('desktopSystem.records.previewRemoved', { count: preview.removed }) : ''}`,
    ...(preview.unreadable.length ? [t('desktopSystem.records.previewUnreadable', { count: preview.unreadable.length, files: `${preview.unreadable.slice(0, 3).map(item => item.file).join(', ')}${preview.unreadable.length > 3 ? ' …' : ''}` })] : []),
    t('desktopSystem.records.previewFolders', { filed, rest: preview.fresh - folders.filed, favorites: preview.favorites }),
    ...(attachments.total ? [t('desktopSystem.records.previewAttachments', { total: attachments.total, state: attachState })] : []),
    t('desktopSystem.records.importIncludes'),
    t('desktopSystem.records.importExcludes'),
    t('desktopSystem.records.importSourceKept'),
  ].join('\n');
}

export function importResultDetail(result: LairImportResult): string {
  const filed = result.folders.filed
    ? `${t('desktopSystem.records.resultFiled', { count: result.folders.filed })}${result.folders.created.length ? t('desktopSystem.records.resultCreated', { list: names(result.folders.created) }) : ''}${result.folders.merged.length ? t('desktopSystem.records.resultMerged', { list: names(result.folders.merged) }) : ''} · `
    : '';
  return [
    `${t('desktopSystem.records.resultCounts', { turns: num(result.turns), steers: num(result.steers), skipped: result.skipped })}${result.removed ? t('desktopSystem.records.resultRemoved', { count: result.removed }) : ''}`,
    t('desktopSystem.records.resultFolders', { filed, rest: result.imported - result.folders.filed, folderName: result.folderName, favorites: result.favorites }),
    t('desktopSystem.records.resultAttachments', { copies: result.attachmentCopies, notes: result.attachmentNotes, notices: num(result.notices), hidden: result.hiddenInputs, events: num(result.toolEvents) }),
    ...(result.failed.length ? [t('desktopSystem.records.resultFailed', { count: result.failed.length, list: result.failed.slice(0, 5).map(item => `${item.file}(${wireLocal(item.reasonI18n, item.reason)})`).join(', ') })] : []),
  ].join('\n');
}
