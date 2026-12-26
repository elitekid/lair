// Evaluate and undo files and shared rules written by rule migration. native/checkpoints/work_rules_undo.pruv
// judges the items and orders the reads, restores and undo records; this reads and changes files, runs the
// ledger and shared rule calls and keeps the bytes.
// Run asynchronous file reads separately before the work-undo.ts loop, which allows no await between evaluation and deletion.
// Depend only on the rules port and ledger. Return codes without UI text.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readFile } from 'node:fs/promises';
import type { MigrateUndoCode } from '../../shared/requests/migrate';
import type { CommonRulesResult, CommonRulesView } from '../../shared/rules-types';
import type { MigrateItemRow, MigrateLedger } from '../store-migrate';
import { migrateNative, type NativeUndoItem } from './native';
import type { WorkRulesPort } from './work-rules';

export interface RulesUndoDeps {
  rules: WorkRulesPort;
  ledger(): MigrateLedger;
}

export type RulesUndoVerdicts = Map<number, MigrateUndoCode | undefined>;

export const isRuleItem = (item: MigrateItemRow): boolean => item.kind === 'rule-file' || item.kind === 'common-rule';

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function recordOf(item: MigrateItemRow): Record<string, unknown> {
  return typeof item.undo === 'object' && item.undo !== null && !Array.isArray(item.undo) ? item.undo as Record<string, unknown> : {};
}

const textOf = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

/** Real write path from the item target or, for interrupted writes, the undo metadata. */
const pathOf = (item: MigrateItemRow): string | undefined => item.targetRef ?? textOf(recordOf(item).path);

async function readBytes(path: string): Promise<Buffer | undefined> {
  try { return await readFile(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Previous shared rule setting, or null if absent. */
function beforeOf(record: Record<string, unknown>): { text: string; engines: string[]; revision: number; blocks?: unknown[] } | null {
  const value = record.before;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const entry = value as Record<string, unknown>;
  return {
    ...(Array.isArray(entry.blocks) ? { blocks: entry.blocks } : {}),
    text: typeof entry.text === 'string' ? entry.text : '',
    engines: Array.isArray(entry.engines) ? entry.engines.filter((engine): engine is string => typeof engine === 'string') : [],
    revision: typeof entry.revision === 'number' ? entry.revision : 0,
  };
}

/** Ledger numbers in a record list. Other values never name an item. */
const seqsOf = (value: unknown): number[] => (Array.isArray(value) ? value.filter((seq): seq is number => Number.isSafeInteger(seq)) : []);
/** A version that is not a whole number matches no shared rule version. */
const versionOf = (value: number): number => (Number.isSafeInteger(value) ? value : -5);
/** Strip the BOM and throw on invalid UTF-8. */
const decode = (bytes: Buffer): string => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
/** Original file bytes kept in a rule file record. */
const originalOf = (item: MigrateItemRow): Buffer => Buffer.from(recordOf(item).before as string, 'base64');

function nativeItem(item: MigrateItemRow): NativeUndoItem {
  const record = recordOf(item);
  const after = record.afterRevision;
  return {
    seq: item.seq, file: item.kind === 'rule-file', link: item.detail.action === 'replace-link', hasPath: Boolean(pathOf(item)),
    existed: record.existed === true, undoing: record.undoing === true,
    afterHash: textOf(record.afterHash) ?? '', beforeHash: textOf(record.beforeHash) ?? '', hasBefore: typeof record.before === 'string',
    hasAfterRev: typeof after === 'number', afterRev: typeof after === 'number' ? versionOf(after) : 0,
    beforeRev: versionOf(beforeOf(record)?.revision ?? 0), sources: seqsOf(record.sourceSeqs), pairs: seqsOf(record.pairSeqs),
  };
}

export function createRulesUndo(deps: RulesUndoDeps) {
  /** Run the native steps to the end, doing each read and change they ask for. */
  async function drive(rows: MigrateItemRow[], judgeOnly: boolean, runId: string, halt: () => boolean) {
    const native = migrateNative();
    const state = native.wuRulesStart(rows.map(nativeItem), judgeOnly);
    let bytes: Buffer | undefined;
    let user: CommonRulesView['scopes']['user'] | undefined;
    let applied: CommonRulesResult[] | undefined;
    let action = native.wuRulesNext(state, 0, 0, '', false);
    while (action.op !== 0) {
      const item = rows[action.item] as MigrateItemRow;
      let status = 0;
      let revision = 0;
      let hash = '';
      let matches = false;
      try {
        if (action.op === 1) {
          bytes = await readBytes(pathOf(item) as string);
          if (bytes) hash = sha256(bytes); else status = 1;
        } else if (action.op === 2) {
          user = (await deps.rules.commonRules({ kind: 'read' })).scopes.user;
          revision = user.revision;
          const before = beforeOf(recordOf(item));
          matches = before?.blocks ? isDeepStrictEqual(before.blocks, user.blocks) : user.text === (before?.text ?? '');
        } else if (action.op === 3) {
          status = native.wuOutside(decode(bytes as Buffer), decode(originalOf(item)));
        } else if (action.op === 4) {
          status = halt() ? 1 : 0;
        } else if (action.op === 5) {
          const record = recordOf(item);
          if (action.mark === 3) deps.ledger().setItemUndo(runId, item.seq, { ...record, undoing: true });
          else {
            let next: Record<string, unknown>;
            if (action.mark === 1) next = { ...record, ...(action.undoing ? { undoing: true } : {}), skipped: action.code };
            else {
              const { skipped: _dropped, undoing: _undoing, ...rest } = record;
              const extra = item.kind === 'common-rule' ? { applied: (applied ?? []).map(entry => ({ engine: entry.engine, path: entry.path, action: entry.action })) } : {};
              if (item.kind === 'common-rule') applied = undefined;
              next = { ...rest, ...extra, undoneAt: new Date().toISOString() };
            }
            try { deps.ledger().setItemUndo(runId, item.seq, next); } catch { /* Reevaluate on retry if logging fails. */ }
          }
        } else if (action.op === 6) {
          const original = originalOf(item);
          if ((await deps.rules.files.replaceRuleFile(pathOf(item) as string, action.hash, () => original)).conflict) status = 1;
        } else if (action.op === 7) {
          if ((await deps.rules.files.removeRuleFile(pathOf(item) as string, action.hash)).conflict) status = 1;
        } else if (action.op === 8) {
          const record = recordOf(item);
          const before = beforeOf(record);
          const previous = before?.blocks ? { blocks: before.blocks }
            : { text: before?.text ?? '', engines: before?.engines ?? (user as CommonRulesView['scopes']['user']).engines };
          applied = (await deps.rules.commonRules({ kind: 'save', scope: 'user', ...previous, expectedRevision: typeof record.afterRevision === 'number' ? record.afterRevision : null })).results;
        }
      } catch { status = 2; }
      action = native.wuRulesNext(state, status, revision, hash, matches);
    }
    return { state, undone: action.undone, skipped: action.skipped };
  }

  /** Evaluate current state for rule items only. Shared rules pair with source files and fail with them. */
  async function judge(items: MigrateItemRow[]): Promise<RulesUndoVerdicts> {
    const { state } = await drive(items.filter(isRuleItem), true, '', () => false);
    return new Map(migrateNative().wuRulesVerdicts(state).map(item => [item.seq, (item.code || undefined) as MigrateUndoCode | undefined]));
  }

  /**
   * Undo eligible rule items. For shared rules the source texts come back first, then the previous shared text is
   * saved and the sources are restored again, so a copy survives any interruption. Restore other files from the
   * written version to before, deleting new files. Log each item immediately and leave the rest untouched on halt.
   */
  async function run(runId: string, items: MigrateItemRow[], halt: () => boolean): Promise<{ undone: number; skipped: number }> {
    const done = await drive(items.filter(isRuleItem), false, runId, halt);
    return { undone: done.undone, skipped: done.skipped };
  }

  return { judge, run };
}

export type RulesUndo = ReturnType<typeof createRulesUndo>;
