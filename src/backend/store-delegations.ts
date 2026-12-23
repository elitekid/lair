import { storeNative, sqliteError, type SessionDb } from './store-native';
import { redactedValueCount, redactProviderKeys } from './provider-accounts';

export interface CompactionMemory { prints: Map<string, string>; order: string[]; maxSeq: number }

export interface SaveResult {
  code: number; value: number; message: string; rows: string[]; notices: string[];
  prints: string[]; stale: string[]; temporary: string[]; nested: boolean; draft: string;
}
/** Draft result. value is a SQLite error code or the new version on accepted save. draft appears only on reads or version mismatch (17). */
export interface DraftResult { code: number; value: number; message: string; draft: string }
export interface SaveNative {
  swDelegations(db: SessionDb): SaveResult;
  swCompactions(db: SessionDb): SaveResult;
  swDelegationMeta(db: SessionDb, delegationMetaRows: string[]): SaveResult;
  swSettled(db: SessionDb, settledRows: string[]): SaveResult;
  swChildren(db: SessionDb, childrenRows: string[]): SaveResult;
  swRemovedChildren(db: SessionDb, childrenRows: string[]): SaveResult;
  swBody(db: SessionDb, bodyRows: string[]): SaveResult;
  swReceipt(db: SessionDb, receiptRows: string[]): SaveResult;
  swPrepared(db: SessionDb, preparedRows: string[]): SaveResult;
  swAllPrepared(db: SessionDb, allPreparedRows: string[]): SaveResult;
  swReadDraft(db: SessionDb, readDraftRows: string[]): DraftResult;
  swSave(db: SessionDb, headRows: string[], noticeRows: string[], coldDelRows: string[], coldCompactRows: string[], turnRows: string[], trimRows: string[], memoryRows: string[], paneDropRows: string[], paneRows: string[]): SaveResult;
  swWriteSession(db: SessionDb, headRows: string[], noticeRows: string[], coldDelRows: string[], coldCompactRows: string[], turnRows: string[], trimRows: string[]): SaveResult;
  swSaveTurn(db: SessionDb, headRows: string[], noticeRows: string[], coldDelRows: string[], coldCompactRows: string[], turnRows: string[], trimRows: string[]): SaveResult;
  swSaveHead(db: SessionDb, headRows: string[], noticeRows: string[], coldDelRows: string[], coldCompactRows: string[], turnRows: string[], trimRows: string[]): SaveResult;
  swSaveHeads(db: SessionDb, headRows: string[], noticeRows: string[], coldDelRows: string[], coldCompactRows: string[], turnRows: string[], trimRows: string[], memoryRows: string[], paneDropRows: string[], paneRows: string[]): SaveResult;
  swSaveDefaultFolder(db: SessionDb, folderRows: string[], projectRows: string[], headRows: string[], noticeRows: string[], coldDelRows: string[], coldCompactRows: string[], turnRows: string[], trimRows: string[]): SaveResult;
  swSaveWorktree(db: SessionDb, headRows: string[], noticeRows: string[], coldDelRows: string[], coldCompactRows: string[], turnRows: string[], trimRows: string[], worktreeRows: string[], memoryRows: string[], paneDropRows: string[], paneRows: string[]): SaveResult;
  swWriteDelegations(db: SessionDb, noticeRows: string[], coldDelRows: string[]): SaveResult;
  swWriteCompactions(db: SessionDb, coldCompactRows: string[]): SaveResult;
  swPutDelegationTexts(db: SessionDb, textRows: string[]): SaveResult;
  swRemoveDelegationTexts(db: SessionDb, removeDelegationTextsRows: string[]): SaveResult;
  swRemoveDelegations(db: SessionDb, removeDelegationsRows: string[]): SaveResult;
  swRemoveSessionCompactions(db: SessionDb, removeSessionCompactionsRows: string[]): SaveResult;
  swOrphans(db: SessionDb): SaveResult;
  swPruneDelegations(db: SessionDb, pruneDelegationTextsRows: string[]): SaveResult;
  swPruneRows(db: SessionDb, pruneDelegationsRows: string[]): SaveResult;
  swSaveDraft(db: SessionDb, saveDraftRows: string[]): DraftResult;
  swQuickDraft(db: SessionDb, id: string, text: string, expected: number): number;
  swDraftError(db: SessionDb, code: number): DraftResult;
  swWithdrawTurn(db: SessionDb, retractDraftRows: string[], headRows: string[], noticeRows: string[], coldDelRows: string[], coldCompactRows: string[], turnRows: string[], trimRows: string[], withdrawRows: string[], tombstoneRows: string[]): SaveResult;
  swCancelSentTurn(db: SessionDb, retractDraftRows: string[], headRows: string[], noticeRows: string[], coldDelRows: string[], coldCompactRows: string[], turnRows: string[], trimRows: string[], cancelRows: string[], tombstoneRows: string[]): SaveResult;
  swAccept(db: SessionDb, acceptDraftRows: string[], headRows: string[], noticeRows: string[], coldDelRows: string[], coldCompactRows: string[], turnRows: string[], trimRows: string[], acceptRows: string[], writeDraftRows: string[]): SaveResult;
  swPrepareReceipt(db: SessionDb, prepareDraftRows: string[], prepareRows: string[]): SaveResult;
  swMarkDispatched(db: SessionDb, dispatchRows: string[]): SaveResult;
  swCompleteReceipt(db: SessionDb, completeRows: string[]): SaveResult;
  swDiscardReceipts(db: SessionDb, discardRows: string[]): SaveResult;
  swDismissReceipts(db: SessionDb, dismissRows: string[]): SaveResult;
  swRecoverReceipts(db: SessionDb, recoverRows: string[]): SaveResult;
  swAcceptReceipt(db: SessionDb, acceptRows: string[]): SaveResult;
  swRemove(db: SessionDb, clearArchiveRows: string[], archiveRows: string[], keptRows: string[], removedImportRows: string[]): SaveResult;
  swRestore(db: SessionDb, headRows: string[], noticeRows: string[], coldDelRows: string[], coldCompactRows: string[], turnRows: string[], trimRows: string[], favoriteRows: string[], summaryRows: string[], restoreDraftRows: string[], removeKeptFilesRows: string[], restoreImportRows: string[]): SaveResult;
  swFinish(db: SessionDb, completeRows: string[], headRows: string[], noticeRows: string[], coldDelRows: string[], coldCompactRows: string[], turnRows: string[], trimRows: string[]): SaveResult;
  swFirstPosition(db: SessionDb, ids: string[], wanted: string): SaveResult;
  swMergePrepared(db: SessionDb, receipts: string[]): SaveResult;
  swChangedTurns(db: SessionDb, session: string, texts: string[], prior: string[], marks: string[], withHead: boolean): SaveResult;
  swSaveScope(db: SessionDb, removed: boolean, full: boolean, size: number, saved: number, position: number): SaveResult;
  swValidIds(db: SessionDb, ids: string[]): boolean;
  swValidGeneration(db: SessionDb, host: string, generation: string): boolean;
  swRetractReady(db: SessionDb, removed: boolean, text: string, revision: string, target: string, ids: string[]): number;
  swAcceptReady(db: SessionDb, removed: boolean, revision: string): number;
  swRestoreReady(db: SessionDb, session: string, text: string, revision: string): number;
  swMaskedTasks(db: SessionDb, tasks: string[]): SaveResult;
  swRestoreEvictions(db: SessionDb, ids: string[]): number;
  swOutcomeFiles(db: SessionDb, files: string[]): SaveResult;
  swMatchTurn(db: SessionDb, values: string[]): SaveResult;
  swSameOutcome(db: SessionDb, values: string[]): SaveResult;
  swDispatchTargets(db: SessionDb, ids: string[], temporary: string[]): SaveResult;
}

export function swNative(): SaveNative { return storeNative<SaveNative>(); }

export class SaveRows {
  readonly head: string[] = [];
  readonly notice: string[] = [];
  readonly coldDel: string[] = [];
  readonly coldCompact: string[] = [];
  readonly turn: string[] = [];
  readonly trim: string[] = [];
  readonly memory: string[] = [];
  readonly paneDrop: string[] = [];
  readonly pane: string[] = [];
  readonly accept: string[] = [];
  readonly complete: string[] = [];
  readonly committed: Array<() => void> = [];
  readonly targets = new Set<string>();
  readonly coldMemory = new Map<string, DelegationMemory | CompactionMemory>();
  readonly notices = new Map<string, DelegationSettled[]>();
  sessionValues(): [string[], string[], string[], string[], string[], string[]] {
    return [this.head, this.notice, this.coldDel, this.coldCompact, this.turn, this.trim];
  }
  linkedValues(): [string[], string[], string[]] { return [this.memory, this.paneDrop, this.pane]; }
  paneSets(change: { remove: string[]; put: Array<{ id: string; position: number; record?: string }>; now: number }): void {
    this.paneDrop.push(...change.remove);
    for (const item of change.put) this.pane.push(item.id, String(item.position), item.record ?? '', String(change.now));
  }
}

export function commitSaveRows(rows: SaveRows, result: SaveResult): SaveResult {
  if (result.code === 19) return result;
  if (result.code === 2) throw sqliteError(result);
  if (result.code !== 0) throw new Error(result.message);
  let index = 0;
  for (const raw of result.rows) {
    const [kind, id, value] = JSON.parse(raw);
    if (kind === 'DelPrint' || kind === 'CompactPrint') {
      const memory = rows.coldMemory.get((kind === 'DelPrint' ? 'Del' : 'Compact') + id)!;
      memory.prints.set(value, result.prints[index++]);
      if ('order' in memory) memory.order.push(value);
    } else {
      const memory = rows.coldMemory.get(kind + id);
      // Only changed lists start with a sequence row. Retain previous cached state for omitted lists.
      if (memory) {
        memory.maxSeq = value;
        memory.prints = new Map();
        if ('order' in memory) memory.order = [];
      }
    }
  }
  for (const info of settledValues(result)) rows.notices.get(info.sessionId)?.push(info);
  for (const commit of rows.committed) commit();
  return result;
}

export function swRead<T>(result: SaveResult): T[] {
  if (result.code === 2) throw sqliteError(result);
  if (result.code !== 0) throw new Error(result.message);
  return result.rows.map(raw => JSON.parse(raw) as T);
}

// The redaction dictionary lives in JS. After rollback pair original and redacted values for revalidation.
export function swMaskedArchive(db: SessionDb, run: (pairs: string) => SaveResult): SaveResult {
  if (!redactedValueCount()) return run('null');
  const pairs = new Map<string, string>();
  for (;;) {
    const result = run(JSON.stringify([...pairs]));
    if (result.code !== 30) return result;
    const masked = swNative().swMaskedTasks(db, result.rows.map(raw => redactProviderKeys(raw)));
    if (masked.code !== 0) return masked;
    result.rows.forEach((raw, i) => pairs.set(raw, masked.rows[i]));
  }
}

/** Per-chat delegation row cache maps IDs to last written raw fingerprints and tracks maximum seq (-1 if none). Represents DB state independently of in-memory objects. */
export interface DelegationMemory { prints: Map<string, string>; maxSeq: number; pending?: Map<string, number> }
export type DelegationItem = { id: string };


/** Scan the table once for per-chat raw arrays in seq order and cached state regardless of header row presence. */
export function readDelegationRows(db: SessionDb, ..._legacy: unknown[]): Map<string, { texts: string[]; memory: DelegationMemory }> {
  const out = new Map<string, { texts: string[]; memory: DelegationMemory }>();
  const result = swNative().swDelegations(db);
  let index = 0;
  for (const row of swRead<{ session_id: string; id: string; seq: number; record: string }>(result)) {
    const entry = out.get(row.session_id) ?? { texts: [], memory: { prints: new Map<string, string>(), maxSeq: -1 } };
    const text = String(row.record);
    entry.texts.push(text);
    entry.memory.prints.set(row.id, result.prints[index++]);
    entry.memory.maxSeq = row.seq;
    out.set(row.session_id, entry);
  }
  return out;
}

export function planDelegationRows(list: readonly { id: string }[] | undefined, ..._legacy: unknown[]): DelegationItem[] {
  return Array.from(list ?? []);
}

/** First transition of a delegation to completed or failed. The caller forwards it to execution after confirming commit. at uses completedAt if available. */
export interface DelegationSettled {
  sessionId: string; delegationId: string; state: 'completed' | 'failed'; title?: string; excerpt: string; requestId?: string; at?: string;
}

function settledValues(result: SaveResult): DelegationSettled[] {
  const values: DelegationSettled[] = [];
  for (let i = 0; i < result.notices.length; i += 3) {
    const title = result.notices[i + 1];
    values.push({ ...JSON.parse(result.notices[i]), ...(title ? { title } : {}), excerpt: result.notices[i + 2] });
  }
  return values;
}

export function readSettledDelegations(db: SessionDb, since: string): DelegationSettled[] {
  const result = swNative().swSettled(db, [since]);
  swRead(result);
  return settledValues(result);
}

// Append ID, raw text, previous fingerprint and previous order number after each chat's five header values.
export function appendColdRows(rows: string[], sessionId: string, items: readonly DelegationItem[], memory: DelegationMemory | CompactionMemory | undefined, partial: boolean): void {
  const texts = items.map(item => JSON.stringify(item));
  const order = memory && 'order' in memory ? memory.order : undefined;
  rows.push(sessionId, '[' + texts.join(',') + ']', String(Number(partial)), String(items.length), String(memory?.prints.size ?? -1));
  items.forEach((item, i) => rows.push(item.id, texts[i], memory?.prints.get(item.id) ?? '', order?.[i] ?? ''));
}

// Apply returned sequence numbers and fingerprints to the cache only after the save transaction commits.
export function writeDelegationRows(db: SessionDb, sessionId: string, items: readonly DelegationItem[], memory: DelegationMemory | undefined, settled?: DelegationSettled[], partial = false, batch?: SaveRows): DelegationMemory {
  const rows = batch ?? new SaveRows();
  const next: DelegationMemory = { prints: memory?.prints ?? new Map(), maxSeq: memory?.maxSeq ?? -1 };
  rows.coldMemory.set('Del' + sessionId, next);
  appendColdRows(rows.coldDel, sessionId, items, memory, partial);
  rows.notice.push(String(Number(!!settled)));
  if (settled) rows.notices.set(sessionId, settled);
  if (!batch) commitSaveRows(rows, swNative().swWriteDelegations(db, rows.notice, rows.coldDel));
  return next;
}

/** Delete all delegation rows for one chat. */
export function removeDelegationRows(db: SessionDb, sessionId: string): void {
  swRead(swNative().swRemoveDelegations(db, [sessionId]));
}

/** Raw delegations for deleted child chats retained by the parent. Exclude restored children after undo. */
export function readRemovedChildDelegationRows(db: SessionDb, parentId: string): Array<{ sessionId: string; title: string; record: string }> {
  return swRead(swNative().swChildren(db, [parentId]));
}

/** One delegation for a deleted child chat with a unique ID prefix match. Return nothing if the chat exists. */
export function readRemovedDelegationRecords(db: SessionDb, sessionId: string, idPrefix: string): Array<{ record: string; result: string | null; partial: string | null; command: number; task: string; language: 'en' | 'ko'; unfinished: number }> {
  return swRead(swNative().swBody(db, [sessionId, idPrefix]));
}

/** Within a savepoint delete rows outside each chat's retained ID set. For unlisted chats delete only if no header row exists. Return deleted (chat, ID) pairs. */
export function pruneDelegationRows(db: SessionDb, keep: Map<string, Set<string>>): Array<[string, string]> {
  const kept = JSON.stringify(Object.fromEntries([...keep].map(([k, v]) => [k, [...v]])));
  return swRead(swNative().swPruneRows(db, [kept]));
}

/** Read only delegation metadata needed for retention decisions. Preserve write as raw JSON text. */
export function readDelegationMeta(db: SessionDb, sessionId: string, delegationId: string): { id: string; status: string; write: string | null } | undefined {
  return swRead<{ id: string; status: string; write: string | null }>(swNative().swDelegationMeta(db, [sessionId, delegationId]))[0];
}
