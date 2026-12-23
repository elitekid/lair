// Route work discovery and migration directly to migrate/work-scan.ts and migrate/work-run.ts.
// Re-export manager lifecycle names for service.ts to avoid additional imports.
import type { MigrateRequest } from '../../shared/requests/migrate';
import type { WorkRuns } from '../migrate/work-run';
import type { WorkScans } from '../migrate/work-scan';
import type { ImportSummaryKind } from './import-summary';
import type { AppRequestHandlers } from './types';

export { createWorkScans, type WorkScans } from '../migrate/work-scan';
export { createWorkRuns, type WorkRunDeps, type WorkRuns } from '../migrate/work-run';
export { engineInstalled } from '../migrate/work-scan';
export { createImportSummaryRequests, importSummaryHandlers, type ImportSummaryDeps, type ImportSummaryKind } from './import-summary';

/** Migration request kinds excluding the four handoff requests handled by requests/import-summary.ts. */
export type MigrateKind = Exclude<MigrateRequest['kind'], ImportSummaryKind>;

/** Handlers by kind. inputs/migrate.ts validates ID lengths, offsets and row counts. Apply identical trust and registration rules to human and AI imports. */
export function migrateHandlers(
  scans: Pick<WorkScans, 'start' | 'read' | 'continueScan' | 'cancel' | 'main' | 'suggestable'>,
  runs: Pick<WorkRuns, 'start' | 'startFirst' | 'suggestAdd' | 'read' | 'cancel' | 'history' | 'threads' | 'checkup' | 'checkupRule' | 'mcpScan' | 'mcpImport' | 'rulesScan' | 'rulesPreview' | 'rulesApply' | 'memoryScan' | 'memoryPaste' | 'memoryApply' | 'undoPreview' | 'undoRun' | 'archive'>,
): AppRequestHandlers<MigrateKind> {
  return {
    'migrate-scan-start': () => scans.start(),
    'migrate-scan-read': request => scans.read(request.id, request.offset),
    'migrate-scan-continue': request => scans.continueScan(request.id),
    'migrate-scan-cancel': request => scans.cancel(request.id),
    'migrate-scan-main': request => scans.main(request.id, request.offset),
    'migrate-work-threads': request => runs.threads(request.id, request.rowId, request.offset),
    'migrate-work-checkup': request => runs.checkup(request.id, request.rowId),
    'migrate-work-rule': request => runs.checkupRule(request.id, request.rowId, request.key, request.offset),
    'migrate-mcp-scan': request => runs.mcpScan(request.id, request.rowId),
    'migrate-mcp-import': request => runs.mcpImport(request),
    'migrate-rules-scan': request => runs.rulesScan(request.id, request.rowId),
    'migrate-rules-preview': request => runs.rulesPreview(request.id, request.rowId, request.key),
    'migrate-rules-apply': request => runs.rulesApply(request),
    'migrate-memory-scan': request => runs.memoryScan(request.id, request.rowId, request.offset),
    'migrate-memory-paste': request => runs.memoryPaste(request.app, request.text, request.offset),
    'migrate-memory-apply': request => runs.memoryApply(request),
    'migrate-archive-sources': request => runs.archive.sources(request.offset),
    'migrate-archive-conversations': request => runs.archive.conversations(request.offset, request.sourceId),
    'migrate-archive-read': request => runs.archive.read(request.conversationId, request.offset, request.from),
    'migrate-archive-import': request => runs.archive.importFiles(request.paths),
    'migrate-archive-resume': request => runs.archive.resume(request.sourceId),
    'migrate-archive-delete': request => runs.archive.remove(request.sourceId),
    'migrate-archive-stop': () => runs.archive.stop(),
    'migrate-work-run': request => runs.start(request),
    'migrate-first-work': request => runs.startFirst(request),
    'migrate-suggest-add': request => runs.suggestAdd(request.folders, folder => scans.suggestable(folder)),
    'migrate-run-read': request => runs.read(request.runId, request.offset),
    'migrate-run-cancel': request => runs.cancel(request.runId),
    'migrate-undo-preview': request => runs.undoPreview(request.runId, request.offset),
    'migrate-undo-run': request => runs.undoRun(request.runId),
    'migrate-history': request => runs.history(request.offset),
  };
}
