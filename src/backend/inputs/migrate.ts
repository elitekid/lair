// Validate discovery and migration requests. Schemas check shape via fits and readers build results.
// Check only lengths of opaque scan, row and run IDs. Handlers return gone or scan-gone for missing IDs.
import * as v from 'valibot';
import { MEMORY_PASTE_APPS, MIGRATE_RUN_LIMITS, MIGRATE_SUGGEST_ADD_MAX, type MemoryPasteApp, type MigrateMemoryApplyItem, type MigrateMemorySource, type MigrateWorkRow } from '../../shared/requests/migrate';
import { ARCHIVE_IMPORT_LIMIT } from '../../shared/requests/migrate-archive';
import type { EngineId } from '../../shared/contracts';
import { absolutePathSchema, accountSchema, engineSchema, fits, idSchema, sessionSchema, type InputReaders } from './common';
import { mcpImportKeysSchema } from './mcp';

type MigrateInputKind = 'migrate-scan-start' | 'migrate-scan-read' | 'migrate-scan-continue' | 'migrate-scan-cancel'
  | 'migrate-scan-main' | 'migrate-work-threads' | 'migrate-work-checkup' | 'migrate-work-rule' | 'migrate-mcp-scan' | 'migrate-mcp-import' | 'migrate-rules-scan' | 'migrate-rules-preview' | 'migrate-rules-apply'
  | 'migrate-memory-scan' | 'migrate-memory-paste' | 'migrate-memory-apply' | 'migrate-work-run' | 'migrate-first-work' | 'migrate-suggest-add' | 'migrate-run-read' | 'migrate-run-cancel' | 'migrate-history'
  | 'migrate-archive-sources' | 'migrate-archive-conversations' | 'migrate-archive-read' | 'migrate-archive-import' | 'migrate-archive-resume' | 'migrate-archive-delete' | 'migrate-archive-stop'
  | 'migrate-undo-preview' | 'migrate-undo-run'
  | 'import-summary-preview' | 'import-summary-start' | 'import-summary-decide' | 'import-card-folder';

const scanIdSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(64));
const rowIdSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(32));
const offsetSchema = v.pipe(v.number(), v.integer(), v.minValue(0));
const idOnlySchema = v.object({ id: scanIdSchema });
const readSchema = v.object({ id: scanIdSchema, offset: offsetSchema });
const threadsSchema = v.object({ id: scanIdSchema, rowId: rowIdSchema, offset: v.optional(offsetSchema) });
const ruleSchema = v.object({ id: scanIdSchema, rowId: rowIdSchema, key: v.pipe(v.string(), v.minLength(1), v.maxLength(64)), offset: v.optional(offsetSchema) });
const firstWorkSchema =v.object({ id: scanIdSchema, rowId: rowIdSchema });
const runIdSchema = v.object({ runId: scanIdSchema });
const runReadSchema = v.object({ runId: scanIdSchema, offset: offsetSchema });
const historySchema = v.object({ offset: offsetSchema });
const threadSchema = v.object({ source: v.pipe(v.string(), v.minLength(1), v.maxLength(128)), thread: v.pipe(v.string(), v.minLength(1), v.maxLength(256)) });
const rowSchema = v.object({ rowId: rowIdSchema, threads: v.optional(v.pipe(v.array(threadSchema), v.maxLength(MIGRATE_RUN_LIMITS.threadsPerRow))) });
const mcpImportSchema = v.object({ id: scanIdSchema, rowId: rowIdSchema, keys: mcpImportKeysSchema });
// Check only length for kind:relative-path:stamp keys. Handlers rescan to validate. Limit batches to 60 and shared rules to claude and codex.
const ruleKeySchema = v.pipe(v.string(), v.minLength(1), v.maxLength(1200));
const rulesPreviewSchema = v.object({ id: scanIdSchema, rowId: rowIdSchema, key: ruleKeySchema });
const rulesApplySchema = v.object({
  id: scanIdSchema, rowId: rowIdSchema, keys: v.pipe(v.array(ruleKeySchema), v.minLength(1), v.maxLength(MIGRATE_RUN_LIMITS.rulesKeys)),
  commonEngines: v.optional(v.pipe(v.array(v.picklist(['claude', 'codex'])), v.maxLength(2))),
});
// Check only length for tool-or-app:display-path:stamp memory keys. Handlers reread to validate. Limit pasted text by character count.
const memoryAppSchema = v.picklist(MEMORY_PASTE_APPS);
const memoryTextSchema = v.pipe(v.string(), v.maxLength(MIGRATE_RUN_LIMITS.memoryPaste));
const memoryScanSchema = v.object({ id: scanIdSchema, rowId: rowIdSchema, offset: v.optional(offsetSchema) });
const memoryPasteSchema = v.object({ app: memoryAppSchema, text: memoryTextSchema, offset: v.optional(offsetSchema) });
const memoryItemSchema = v.object({
  key: v.pipe(v.string(), v.minLength(1), v.maxLength(1200)), scope: v.picklist(['global', 'project']), projectId: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(80))),
  text: v.optional(v.pipe(v.string(), v.maxLength(20_000))), confirmSensitive: v.optional(v.boolean()),
});
const memorySourceSchema = v.union([
  v.object({ kind: v.literal('row'), id: scanIdSchema, rowId: rowIdSchema }),
  v.object({ kind: v.literal('paste'), app: memoryAppSchema, text: memoryTextSchema }),
]);
const memoryApplySchema = v.object({ source: memorySourceSchema, items: v.pipe(v.array(memoryItemSchema), v.minLength(1), v.maxLength(MIGRATE_RUN_LIMITS.memoryItems)) });
// Check archive file and conversation IDs as opaque strings or integers. Handlers verify existence. Allow 1–1,000 absolute paths.
const archiveSourceIdSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(64));
const archiveOffsetSchema = v.object({ offset: v.optional(offsetSchema) });
const archiveConversationsSchema = v.object({ offset: v.optional(offsetSchema), sourceId: v.optional(archiveSourceIdSchema) });
const archiveReadSchema = v.object({ conversationId: v.pipe(v.number(), v.integer(), v.minValue(1)), offset: v.optional(offsetSchema), from: v.optional(offsetSchema) });
/** File import paths must be absolute on the backend machine. */
const archivePathSchema = v.pipe(absolutePathSchema, v.check(path => !path.includes('\0')));
const archiveImportSchema = v.object({ paths: v.pipe(v.array(archivePathSchema), v.minLength(1), v.maxLength(ARCHIVE_IMPORT_LIMIT)) });
const archiveSourceSchema = v.object({ sourceId: archiveSourceIdSchema });
// First-run suggestions accept 1–10 absolute paths as for archive imports. The handler verifies suggested candidates.
const suggestAddSchema = v.object({ folders: v.pipe(v.array(archivePathSchema), v.minLength(1), v.maxLength(MIGRATE_SUGGEST_ADD_MAX)) });
const runSchema =v.object({ id: scanIdSchema, rows: v.pipe(v.array(rowSchema), v.minLength(1), v.maxLength(MIGRATE_RUN_LIMITS.rows)) });
const importStartSchema = v.object({ sessionId: idSchema, requestId: idSchema, to: engineSchema, toAccount: v.optional(accountSchema), summarizer: engineSchema, summarizerAccount: v.optional(accountSchema) });
const importDecideSchema = v.object({ sessionId: idSchema, compactionId: idSchema, decision: v.picklist(['confirm', 'cancel', 'discard']) });
const importConfirmSchema = v.object({ to: engineSchema, toAccount: v.optional(accountSchema) });

export const MIGRATE_INPUTS = {
  'migrate-scan-start': () => ({ kind: 'migrate-scan-start' }),
  'migrate-scan-read': r => {
    if (!fits(readSchema, { id: r.id, offset: r.offset })) return undefined;
    return { kind: 'migrate-scan-read', id: r.id as string, offset: r.offset as number };
  },
  'migrate-scan-continue': r => {
    if (!fits(idOnlySchema, { id: r.id })) return undefined;
    return { kind: 'migrate-scan-continue', id: r.id as string };
  },
  'migrate-scan-cancel': r => {
    if (!fits(idOnlySchema, { id: r.id })) return undefined;
    return { kind: 'migrate-scan-cancel', id: r.id as string };
  },
  'migrate-scan-main': r => {
    if (!fits(readSchema, { id: r.id, offset: r.offset })) return undefined;
    return { kind: 'migrate-scan-main', id: r.id as string, offset: r.offset as number };
  },
  'migrate-work-threads': r => {
    if (!fits(threadsSchema, { id: r.id, rowId: r.rowId, offset: r.offset })) return undefined;
    return { kind: 'migrate-work-threads', id: r.id as string, rowId: r.rowId as string, ...(r.offset !== undefined ? { offset: r.offset as number } : {}) };
  },
  'migrate-work-checkup': r => {
    if (!fits(firstWorkSchema, { id: r.id, rowId: r.rowId })) return undefined;
    return { kind: 'migrate-work-checkup', id: r.id as string, rowId: r.rowId as string };
  },
  'migrate-work-rule': r => {
    if (!fits(ruleSchema, { id: r.id, rowId: r.rowId, key: r.key, offset: r.offset })) return undefined;
    return { kind: 'migrate-work-rule', id: r.id as string, rowId: r.rowId as string, key: r.key as string, ...(r.offset !== undefined ? { offset: r.offset as number } : {}) };
  },
  'migrate-mcp-scan': r => {
    if (!fits(firstWorkSchema, { id: r.id, rowId: r.rowId })) return undefined;
    return { kind: 'migrate-mcp-scan', id: r.id as string, rowId: r.rowId as string };
  },
  'migrate-mcp-import': r => {
    if (!fits(mcpImportSchema, { id: r.id, rowId: r.rowId, keys: r.keys })) return undefined;
    return { kind: 'migrate-mcp-import', id: r.id as string, rowId: r.rowId as string, keys: [...(r.keys as string[])] };
  },
  'migrate-rules-scan': r => {
    if (!fits(firstWorkSchema, { id: r.id, rowId: r.rowId })) return undefined;
    return { kind: 'migrate-rules-scan', id: r.id as string, rowId: r.rowId as string };
  },
  'migrate-rules-preview': r => {
    if (!fits(rulesPreviewSchema, { id: r.id, rowId: r.rowId, key: r.key })) return undefined;
    return { kind: 'migrate-rules-preview', id: r.id as string, rowId: r.rowId as string, key: r.key as string };
  },
  'migrate-rules-apply': r => {
    if (!fits(rulesApplySchema, { id: r.id, rowId: r.rowId, keys: r.keys, commonEngines: r.commonEngines })) return undefined;
    return {
      kind: 'migrate-rules-apply', id: r.id as string, rowId: r.rowId as string, keys: [...(r.keys as string[])],
      ...(r.commonEngines !== undefined ? { commonEngines: [...(r.commonEngines as Array<'claude' | 'codex'>)] } : {}),
    };
  },
  'migrate-memory-scan': r => {
    if (!fits(memoryScanSchema, { id: r.id, rowId: r.rowId, offset: r.offset })) return undefined;
    return { kind: 'migrate-memory-scan', id: r.id as string, rowId: r.rowId as string, ...(r.offset !== undefined ? { offset: r.offset as number } : {}) };
  },
  'migrate-memory-paste': r => {
    if (!fits(memoryPasteSchema, { app: r.app, text: r.text, offset: r.offset })) return undefined;
    return { kind: 'migrate-memory-paste', app: r.app as MemoryPasteApp, text: r.text as string, ...(r.offset !== undefined ? { offset: r.offset as number } : {}) };
  },
  'migrate-memory-apply': r => {
    if (!fits(memoryApplySchema, { source: r.source, items: r.items })) return undefined;
    // Copy only known fields.
    const from = r.source as Record<string, unknown>;
    const source: MigrateMemorySource = from.kind === 'row'
      ? { kind: 'row', id: from.id as string, rowId: from.rowId as string }
      : { kind: 'paste', app: from.app as MemoryPasteApp, text: from.text as string };
    const items = (r.items as MigrateMemoryApplyItem[]).map((item): MigrateMemoryApplyItem => ({
      key: item.key, scope: item.scope, ...(item.projectId !== undefined ? { projectId: item.projectId } : {}),
      ...(item.text !== undefined ? { text: item.text } : {}), ...(item.confirmSensitive !== undefined ? { confirmSensitive: item.confirmSensitive } : {}),
    }));
    return { kind: 'migrate-memory-apply', source, items };
  },
  'migrate-archive-sources': r => {
    if (!fits(archiveOffsetSchema, { offset: r.offset })) return undefined;
    return { kind: 'migrate-archive-sources', ...(r.offset !== undefined ? { offset: r.offset as number } : {}) };
  },
  'migrate-archive-conversations': r => {
    if (!fits(archiveConversationsSchema, { offset: r.offset, sourceId: r.sourceId })) return undefined;
    return { kind: 'migrate-archive-conversations', ...(r.offset !== undefined ? { offset: r.offset as number } : {}), ...(r.sourceId !== undefined ? { sourceId: r.sourceId as string } : {}) };
  },
  'migrate-archive-read': r => {
    if (!fits(archiveReadSchema, { conversationId: r.conversationId, offset: r.offset, from: r.from })) return undefined;
    return { kind: 'migrate-archive-read', conversationId: r.conversationId as number, ...(r.offset !== undefined ? { offset: r.offset as number } : {}), ...(r.from !== undefined ? { from: r.from as number } : {}) };
  },
  'migrate-archive-import': r => {
    if (!fits(archiveImportSchema, { paths: r.paths })) return undefined;
    return { kind: 'migrate-archive-import', paths: [...(r.paths as string[])] };
  },
  'migrate-archive-resume': r => {
    if (!fits(archiveSourceSchema, { sourceId: r.sourceId })) return undefined;
    return { kind: 'migrate-archive-resume', sourceId: r.sourceId as string };
  },
  'migrate-archive-delete': r => {
    if (!fits(archiveSourceSchema, { sourceId: r.sourceId })) return undefined;
    return { kind: 'migrate-archive-delete', sourceId: r.sourceId as string };
  },
  'migrate-archive-stop': () => ({ kind: 'migrate-archive-stop' }),
  'migrate-work-run': r => {
    if (!fits(runSchema, { id: r.id, rows: r.rows })) return undefined;
    // Copy only known fields.
    const rows = (r.rows as MigrateWorkRow[]).map((row): MigrateWorkRow => ({
      rowId: row.rowId,
      ...(row.threads ? { threads: row.threads.map(item => ({ source: item.source, thread: item.thread })) } : {}),
    }));
    return { kind: 'migrate-work-run', id: r.id as string, rows };
  },
  // Initial setup excludes paths. The backend resolves folders from rows.
  'migrate-first-work': r => {
    if (!fits(firstWorkSchema, { id: r.id, rowId: r.rowId })) return undefined;
    return { kind: 'migrate-first-work', id: r.id as string, rowId: r.rowId as string };
  },
  // Check suggestion shape only because the backend accepts only discovered first-run candidates.
  'migrate-suggest-add': r => {
    if (!fits(suggestAddSchema, { folders: r.folders })) return undefined;
    return { kind: 'migrate-suggest-add', folders: [...(r.folders as string[])] };
  },
  'migrate-run-read': r => {
    if (!fits(runReadSchema, { runId: r.runId, offset: r.offset })) return undefined;
    return { kind: 'migrate-run-read', runId: r.runId as string, offset: r.offset as number };
  },
  'migrate-run-cancel': r => {
    if (!fits(runIdSchema, { runId: r.runId })) return undefined;
    return { kind: 'migrate-run-cancel', runId: r.runId as string };
  },
  // Check only opaque run ID length for undo preview and execution. The handler returns gone for missing IDs.
  'migrate-undo-preview': r => {
    if (!fits(runReadSchema, { runId: r.runId, offset: r.offset })) return undefined;
    return { kind: 'migrate-undo-preview', runId: r.runId as string, offset: r.offset as number };
  },
  'migrate-undo-run': r => {
    if (!fits(runIdSchema, { runId: r.runId })) return undefined;
    return { kind: 'migrate-undo-run', runId: r.runId as string };
  },
  'migrate-history': r => {
    if (!fits(historySchema, { offset: r.offset })) return undefined;
    return { kind: 'migrate-history', offset: r.offset as number };
  },
  // Imported history summary handoff requires valid identifiers and one of three decisions.
  'import-summary-preview': r => {
    if (!fits(sessionSchema, { sessionId: r.sessionId })) return undefined;
    return { kind: 'import-summary-preview', sessionId: r.sessionId as string };
  },
  'import-summary-start': r => {
    if (!fits(importStartSchema, { sessionId: r.sessionId, requestId: r.requestId, to: r.to, toAccount: r.toAccount, summarizer: r.summarizer, summarizerAccount: r.summarizerAccount })) return undefined;
    return { kind: 'import-summary-start', sessionId: r.sessionId as string, requestId: r.requestId as string, to: r.to as EngineId, ...(r.toAccount !== undefined ? { toAccount: r.toAccount as string } : {}),
      summarizer: r.summarizer as EngineId, ...(r.summarizerAccount !== undefined ? { summarizerAccount: r.summarizerAccount as string } : {}) };
  },
  'import-summary-decide': r => {
    if (!fits(importDecideSchema, { sessionId: r.sessionId, compactionId: r.compactionId, decision: r.decision })) return undefined;
    const base = { kind: 'import-summary-decide' as const, sessionId: r.sessionId as string, compactionId: r.compactionId as string };
    // Only confirmation includes the destination the user reviewed. Retraction and discard omit it.
    if (r.decision !== 'confirm') return { ...base, decision: r.decision as 'cancel' | 'discard' };
    if (!fits(importConfirmSchema, { to: r.to, toAccount: r.toAccount })) return undefined;
    return { ...base, decision: 'confirm', to: r.to as EngineId, ...(r.toAccount !== undefined ? { toAccount: r.toAccount as string } : {}) };
  },
  'import-card-folder': r => {
    if (!fits(sessionSchema, { sessionId: r.sessionId })) return undefined;
    return { kind: 'import-card-folder', sessionId: r.sessionId as string };
  },
} satisfies InputReaders<MigrateInputKind>;
