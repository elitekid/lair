// Evaluate and undo files and shared rules written by rule migration.
// Run asynchronous file reads separately before the work-undo.ts loop, which allows no await between evaluation and deletion.
// Depend only on the rules port and ledger. Return codes without UI text.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readFile } from 'node:fs/promises';
import type { MigrateUndoCode } from '../../shared/requests/migrate';
import type { CommonRulesResult, CommonRulesView } from '../../shared/rules-types';
import { normalizeBody, removeBlock } from '../common-rules';
import type { MigrateItemRow, MigrateLedger } from '../store-migrate';
import type { WorkRulesPort } from './work-rules';

export interface RulesUndoDeps {
  rules: WorkRulesPort;
  ledger(): MigrateLedger;
}

export type RulesUndoVerdicts = Map<number, MigrateUndoCode | undefined>;

/** Is this a rule item? */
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

const sourceSeqsOf = (record: Record<string, unknown>): number[] => (Array.isArray(record.sourceSeqs) ? record.sourceSeqs.filter((seq): seq is number => typeof seq === 'number') : []);
/** Paired item IDs for undoing a move's AGENTS.md copy and restoring its source. */
const pairSeqsOf = (record: Record<string, unknown>): number[] => (Array.isArray(record.pairSeqs) ? record.pairSeqs.filter((seq): seq is number => typeof seq === 'number') : []);
/** Strip the BOM and throw on invalid UTF-8. */
const decode = (bytes: Buffer): string => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
const isReplaceLink = (item: MigrateItemRow): boolean => item.detail.action === 'replace-link';
/** Compare current text outside managed blocks with before (base64). Throw on malformed blocks or invalid UTF-8. */
const outsideSame = (now: Buffer, beforeBase64: string): boolean => normalizeBody(removeBlock(decode(now))) === normalizeBody(removeBlock(decode(Buffer.from(beforeBase64, 'base64'))));

export function createRulesUndo(deps: RulesUndoDeps) {
  /** Evaluate one rule file. Return undefined on success. */
  async function judgeFile(item: MigrateItemRow): Promise<MigrateUndoCode | undefined> {
    const record = recordOf(item);
    const path = pathOf(item);
    if (!path) return 'unknown';
    const bytes = await readBytes(path);
    if (!bytes) return record.existed === true ? 'rule-changed' : 'gone';
    const hash = sha256(bytes);
    const afterHash = textOf(record.afterHash);
    const beforeHash = textOf(record.beforeHash);
    if (afterHash && hash === afterHash) return undefined;
    // Interrupted undo (undoing) after s1 may match neither hash. Require text outside blocks to match before or report rule-changed for edits.
    if (record.undoing === true && typeof record.before === 'string') {
      try { return outsideSame(bytes, record.before) ? undefined : 'rule-changed'; } catch { return 'rule-changed'; }
    }
    // Missing afterHash indicates interruption after applying shared rules but before removing source text. Unchanged sources need no undo.
    return beforeHash && hash === beforeHash ? 'gone' : 'rule-changed';
  }

  /** Evaluate a shared rule item. Return undefined on success. */
  async function judgeCommon(item: MigrateItemRow): Promise<MigrateUndoCode | undefined> {
    const record = recordOf(item);
    const revision = (await deps.rules.commonRules({ kind: 'read' })).scopes.user.revision;
    if (typeof record.afterRevision === 'number' && revision === record.afterRevision) return undefined;
    // Interrupted undo may have advanced the version once if s2 saved.
    if (record.undoing === true) return typeof record.afterRevision === 'number' && revision === record.afterRevision + 1 ? undefined : 'common-changed';
    return revision === (beforeOf(record)?.revision ?? 0) ? 'gone' : 'common-changed';
  }

  /** Evaluate current state for rule items only. Pair shared rules with source files and skip both if either fails. */
  async function judge(items: MigrateItemRow[]): Promise<RulesUndoVerdicts> {
    const verdicts: RulesUndoVerdicts = new Map();
    const ruleItems = items.filter(isRuleItem);
    for (const item of ruleItems) {
      try { verdicts.set(item.seq, item.kind === 'rule-file' ? await judgeFile(item) : await judgeCommon(item)); } catch { verdicts.set(item.seq, 'unknown'); }
    }
    const files = new Map(ruleItems.filter(item => item.kind === 'rule-file').map(item => [item.seq, item]));
    const commons = ruleItems.filter(item => item.kind === 'common-rule');
    // If either the AGENTS.md copy or move source fails, skip the entire pair for the same reason.
    for (const file of files.values()) {
      const pairs = pairSeqsOf(recordOf(file)).filter(seq => files.has(seq));
      if (!pairs.length) continue;
      const group = [file.seq, ...pairs];
      const bad = group.map(seq => verdicts.get(seq)).find(code => code !== undefined);
      if (bad) for (const seq of group) if (!verdicts.get(seq)) verdicts.set(seq, bad);
    }
    // Preserve at least one copy. If a source with text removed (afterHash present) fails, skip shared rules for the same reason.
    for (const common of commons) {
      for (const seq of sourceSeqsOf(recordOf(common))) {
        const file = files.get(seq);
        const code = verdicts.get(seq);
        if (file && code && textOf(recordOf(file).afterHash) && !verdicts.get(common.seq)) verdicts.set(common.seq, code);
      }
    }
    // Skip source files when their shared rule fails.
    for (const common of commons) {
      const code = verdicts.get(common.seq);
      if (!code) continue;
      for (const seq of sourceSeqsOf(recordOf(common))) if (files.has(seq) && !verdicts.get(seq)) verdicts.set(seq, code);
    }
    return verdicts;
  }

  /**
   * Undo eligible rule items. For shared rules, s1 keeps before text in the source alongside current shared rules. In s2 save and apply the previous shared text.
   * In s3 restore before bytes only if text outside managed blocks matches before. This preserves a copy across interruptions. Set undoneAt after both sides finish.
   * Restore other files from afterHash to before, deleting new files. Restore paired sources first. Log each item immediately and leave remaining items untouched on halt.
   */
  async function run(runId: string, items: MigrateItemRow[], halt: () => boolean): Promise<{ undone: number; skipped: number }> {
    const ruleItems = items.filter(isRuleItem);
    const files = new Map(ruleItems.filter(item => item.kind === 'rule-file').map(item => [item.seq, item]));
    const commons = ruleItems.filter(item => item.kind === 'common-rule').sort((a, b) => b.seq - a.seq);
    const verdicts = await judge(ruleItems);
    let undone = 0;
    let skipped = 0;
    const handled = new Set<number>();
    const ledger = (): MigrateLedger => deps.ledger();
    const put = (item: MigrateItemRow, next: Record<string, unknown>): void => { try { ledger().setItemUndo(runId, item.seq, next); } catch { /* Reevaluate on retry if logging fails. */ } };
    // Track items marked undoing this run. Carry that flag into skip records because the in-memory record lacks it.
    const undoingSeqs = new Set<number>();
    const markSkipped = (item: MigrateItemRow, code: MigrateUndoCode): void => { skipped++; put(item, { ...recordOf(item), ...(undoingSeqs.has(item.seq) ? { undoing: true } : {}), skipped: code }); };
    const markUndone = (item: MigrateItemRow, extra: Record<string, unknown> = {}): void => {
      const { skipped: _dropped, undoing: _undoing, ...rest } = recordOf(item);
      undone++;
      put(item, { ...rest, ...extra, undoneAt: new Date().toISOString() });
    };

    /** Restore only the afterHash version to before. Return undefined on success or a reason otherwise. */
    async function restoreFile(item: MigrateItemRow): Promise<MigrateUndoCode | undefined> {
      const record = recordOf(item);
      const path = pathOf(item);
      if (!path) return 'unknown';
      const bytes = await readBytes(path);
      if (!bytes) return record.existed === true ? 'rule-changed' : 'gone';
      const hash = sha256(bytes);
      if (hash !== textOf(record.afterHash)) return 'rule-changed';
      if (record.existed === true) {
        // Empty files have empty before text.
        if (typeof record.before !== 'string') return 'unknown';
        const original = Buffer.from(record.before, 'base64');
        const result = await deps.rules.files.replaceRuleFile(path, hash, () => original);
        return result.conflict ? 'rule-changed' : undefined;
      }
      const removed = await deps.rules.files.removeRuleFile(path, hash);
      return removed.conflict ? 'rule-changed' : undefined;
    }

    /** Undo and log one file item. Return undefined on success or the skip reason. */
    async function undoFile(item: MigrateItemRow): Promise<MigrateUndoCode | undefined> {
      handled.add(item.seq);
      const code = verdicts.get(item.seq);
      if (code) { markSkipped(item, code); return code; }
      try {
        const failed = await restoreFile(item);
        if (failed) { markSkipped(item, failed); return failed; }
        markUndone(item);
        return undefined;
      } catch { markSkipped(item, 'unknown'); return 'unknown'; }
    }

    /** For move pairs restore the source (replace-link) first. Undo the AGENTS.md copy only on success, leaving it intact on failure. */
    async function undoWithPairs(item: MigrateItemRow): Promise<void> {
      if (handled.has(item.seq)) return;
      const pairs = pairSeqsOf(recordOf(item)).map(seq => files.get(seq)).filter((entry): entry is MigrateItemRow => entry !== undefined && !handled.has(entry.seq));
      if (!pairs.length) { await undoFile(item); return; }
      const group = [item, ...pairs];
      for (const first of group.filter(isReplaceLink)) {
        const failed = await undoFile(first);
        if (failed) {
          for (const rest of group) if (!handled.has(rest.seq)) { handled.add(rest.seq); markSkipped(rest, failed); }
          return;
        }
      }
      for (const rest of group) if (!handled.has(rest.seq)) await undoFile(rest);
    }

    /** Undo a shared rule and its sources in an order that preserves text in at least one location across interruptions. */
    async function undoCommon(common: MigrateItemRow, sources: MigrateItemRow[]): Promise<void> {
      const record = recordOf(common);
      const skipAll = (code: MigrateUndoCode, list: MigrateItemRow[]): void => {
        markSkipped(common, code);
        for (const file of list) { handled.add(file.seq); markSkipped(file, code); }
      };
      // Close previously skipped files with their original reasons, e.g. files whose text was never removed.
      const live: MigrateItemRow[] = [];
      for (const file of sources) {
        const code = verdicts.get(file.seq);
        if (code) { handled.add(file.seq); markSkipped(file, code); } else live.push(file);
      }
      let user: CommonRulesView['scopes']['user'];
      try { user = (await deps.rules.commonRules({ kind: 'read' })).scopes.user; } catch { skipAll('unknown', live); return; }

      const before = beforeOf(record);
      const resumed = record.undoing === true && typeof record.afterRevision === 'number' && user.revision === record.afterRevision + 1
        && (before?.blocks ? isDeepStrictEqual(before.blocks, user.blocks) : user.text === (before?.text ?? ''));
      if (!resumed && typeof record.afterRevision === 'number' && user.revision !== record.afterRevision) {
        skipAll('common-changed', live);
        return;
      }

      // Before s1 require every source to match afterHash and have before data. Write nothing on any mismatch.
      const staged: Array<{ file: MigrateItemRow; path: string; hash: string; original: Buffer; skipS1: boolean }> = [];
      let blocked: MigrateUndoCode | undefined;
      for (const file of live) {
        const fileRecord = recordOf(file);
        const path = pathOf(file);
        try {
          if (!path || typeof fileRecord.before !== 'string') { blocked = 'unknown'; break; }
          const bytes = await readBytes(path);
          if (!bytes) { blocked = 'rule-changed'; break; }
          // On resume, undoing with matching text outside blocks means s1 already ran even if afterHash differs.
          let skipS1 = false;
          if (sha256(bytes) !== textOf(fileRecord.afterHash)) {
            if (fileRecord.undoing === true && outsideSame(bytes, fileRecord.before)) skipS1 = true; else { blocked = 'rule-changed'; break; }
          }
          const original = Buffer.from(fileRecord.before, 'base64');
          // Write before verbatim in s1 to retain both copies. Adding managed blocks could leak engine-specific rules into link targets or shared engine files.
          staged.push({ file, path, hash: sha256(bytes), original, skipS1 });
        } catch { blocked = 'rule-changed'; break; }
      }
      if (blocked) { skipAll(blocked === 'unknown' ? 'unknown' : 'rule-changed', live); return; }

      // Mark shared rules and sources undoing before writing so retries recognize interruptions between s1 and s2. Abort writes if logging fails.
      try {
        for (const entry of [common, ...staged.map(item => item.file)]) {
          ledger().setItemUndo(runId, entry.seq, { ...recordOf(entry), undoing: true });
          undoingSeqs.add(entry.seq);
        }
      } catch { skipAll('unknown', live); return; }

      // In s1 restore source text before changing shared rules. Skip files already matching before outside blocks.
      for (const item of staged) {
        if (item.skipS1) continue;
        let failed: MigrateUndoCode | undefined;
        try {
          const result = await deps.rules.files.replaceRuleFile(item.path, item.hash, () => item.original);
          if (result.conflict) failed = 'rule-changed';
        } catch { failed = 'rule-changed'; }
        if (failed) { skipAll(failed, live); return; }
      }

      // In s2 save and apply previous shared rule text, using empty text for an absent setting.
      let applied: CommonRulesResult[] | undefined;
      let saved = false;
      if (resumed) {
        saved = true;
      } else try {
        const previous = before?.blocks ? { blocks: before.blocks }
          : { text: before?.text ?? '', engines: before?.engines ?? user.engines };
        const view = await deps.rules.commonRules({ kind: 'save', scope: 'user', ...previous, expectedRevision: typeof record.afterRevision === 'number' ? record.afterRevision : null });
        applied = view.results;
        saved = true;
      } catch { saved = false; }
      // On save failure keep files at s1. Duplicate copies prevent data loss.
      if (!saved) { skipAll('common-changed', live); return; }

      // In s3 restore before bytes only when text outside managed blocks matches before. Otherwise keep the file, which already contains the text.
      for (const item of staged) {
        handled.add(item.file.seq);
        try {
          const now = await readBytes(item.path);
          if (!now) { markSkipped(item.file, 'rule-changed'); continue; }
          const same = normalizeBody(removeBlock(decode(now))) === normalizeBody(removeBlock(decode(item.original)));
          if (!same) { markSkipped(item.file, 'rule-changed'); continue; }
          const result = await deps.rules.files.replaceRuleFile(item.path, sha256(now), () => item.original);
          if (result.conflict) markSkipped(item.file, 'rule-changed'); else markUndone(item.file);
        } catch { markSkipped(item.file, 'unknown'); }
      }
      // Record the shared rule undo time after both sides finish.
      markUndone(common, { applied: (applied ?? []).map(entry => ({ engine: entry.engine, path: entry.path, action: entry.action })) });
    }

    for (const common of commons) {
      if (halt()) return { undone, skipped };
      handled.add(common.seq);
      const record = recordOf(common);
      const sources = sourceSeqsOf(record).map(seq => files.get(seq)).filter((item): item is MigrateItemRow => item !== undefined);
      const code = verdicts.get(common.seq);
      if (code) {
        markSkipped(common, code);
        for (const file of sources) await undoFile(file);
        continue;
      }
      await undoCommon(common, sources);
    }

    // Process remaining files in reverse order, restoring paired sources first.
    for (const file of [...files.values()].sort((a, b) => b.seq - a.seq)) {
      if (handled.has(file.seq)) continue;
      if (halt()) return { undone, skipped };
      await undoWithPairs(file);
    }
    return { undone, skipped };
  }

  return { judge, run };
}

export type RulesUndo = ReturnType<typeof createRulesUndo>;
