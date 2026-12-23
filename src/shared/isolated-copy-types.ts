/**
 * Response types for applying and cleaning up isolated copies, moved from and re-exported by src/shared/contracts.ts.
 */
import type { WireText } from './i18n/wire';

/** One isolated copy application preview item. reason explains a conflict. */
export interface CopyApplyItem { path: string; kind: 'changed' | 'new'; size: number; action: 'write' | 'conflict'; reason?: string; /** Wire key for app-defined reasons. Fall back to reason when absent. */ reasonI18n?: WireText }
/**
 * Isolated copy preview for 'copy-view' apply. version hashes the planned writes and supplies expect for execution.
 * deleted lists files removed from the copy but retained in the original. skipped lists excluded items such as oversized files and links.
 */
export interface CopyApplyPreview {
  error?: string;
  errorI18n?: WireText;
  missing?: true;
  version: string;
  items: CopyApplyItem[];
  deleted: string[];
  skipped: Array<{ path: string; reason: string; reasonI18n?: WireText }>;
  write: number;
  conflicts: number;
}
/** Cleanup preview for 'copy-view' clean. lose lists changed and new files that have yet to be applied. */
export interface CopyCleanPreview {
  error?: string;
  errorI18n?: WireText;
  missing?: true;
  changed: number;
  added: number;
  lose: { count: number; names: string[]; /** Wire keys aligned with names for app-defined text. Fall back to names when absent. */ namesI18n?: Array<WireText | null> };
}
/** Result for one applied file. */
export interface CopyApplyFileResult { path: string; kind: 'changed' | 'new'; result: 'written' | 'skipped' | 'failed'; reason?: string; reasonI18n?: WireText }
/** Response to 'copy-change'. On mid-operation failure, return partial and failed along with files already written (results) and the backup location. */
export interface CopyChangeResult {
  outcome: 'applied' | 'nothing' | 'stale' | 'blocked' | 'partial' | 'failed' | 'cleaned';
  message: string;
  messageI18n?: WireText;
  results?: CopyApplyFileResult[];
  backupDir?: string;
}
