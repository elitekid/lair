import type { Session } from '../shared/contracts';
import { storeNative, sqliteError, type SessionDb } from './store-native';
import { taskIngest } from './automation/ingest-port';
import { redactedValueCount, redactProviderKeys } from './provider-accounts';

export interface SaveResult {
  code: number; value: number; message: string; rows: string[]; notices: string[];
  stale: string[]; temporary: string[]; nested: boolean; draft: string;
}
export interface QueueResult extends SaveResult {
  refusal: number; changed: boolean; from: number[]; items: string[];
  pendingAttachments: string; childResults: string; released: string[];
  recoveryTurnId: string; recoveryEnd: 'cancelled' | '';
}
/** Draft result. value is a SQLite error code or the new version on accepted save. draft appears only on reads or version mismatch (17). */
export interface DraftResult { code: number; value: number; message: string; draft: string }
export interface SaveNative {
  swQueueAct(db: SessionDb, command: string[], facts: number[], headRows: string[], noticeRows: string[], coldDelRows: string[],
    coldCompactRows: string[], ids: string[], texts: string[], plan: number[]): QueueResult;
  swForget(db: SessionDb, id: string): void;
  swDelegationMeta(db: SessionDb, delegationMetaRows: string[]): SaveResult;
  swSettled(db: SessionDb, settledRows: string[]): SaveResult;
  swChildren(db: SessionDb, childrenRows: string[]): SaveResult;
  swRemovedChildren(db: SessionDb, childrenRows: string[]): SaveResult;
  swBody(db: SessionDb, bodyRows: string[]): SaveResult;
  swReceipt(db: SessionDb, receiptRows: string[]): SaveResult;
  swPrepared(db: SessionDb, preparedRows: string[]): SaveResult;
  swAllPrepared(db: SessionDb, allPreparedRows: string[]): SaveResult;
  swReadDraft(db: SessionDb, readDraftRows: string[]): DraftResult;
  swSave(db: SessionDb, headRows: string[], noticeRows: string[], coldDelRows: string[], coldCompactRows: string[], ids: string[], texts: string[], plan: number[], memoryRows: string[], paneDropRows: string[], paneRows: string[]): SaveResult;
  swWriteSession(db: SessionDb, headRows: string[], noticeRows: string[], coldDelRows: string[], coldCompactRows: string[], ids: string[], texts: string[], plan: number[]): SaveResult;
  swSaveTurn(db: SessionDb, headRows: string[], noticeRows: string[], coldDelRows: string[], coldCompactRows: string[], ids: string[], texts: string[], plan: number[]): SaveResult;
  swSaveHead(db: SessionDb, headRows: string[], noticeRows: string[], coldDelRows: string[], coldCompactRows: string[], ids: string[], texts: string[], plan: number[]): SaveResult;
  swSaveHeads(db: SessionDb, headRows: string[], noticeRows: string[], coldDelRows: string[], coldCompactRows: string[], ids: string[], texts: string[], plan: number[], memoryRows: string[], paneDropRows: string[], paneRows: string[]): SaveResult;
  swSaveDefaultFolder(db: SessionDb, folderRows: string[], projectRows: string[], headRows: string[], noticeRows: string[], coldDelRows: string[], coldCompactRows: string[], ids: string[], texts: string[], plan: number[]): SaveResult;
  swSaveWorktree(db: SessionDb, headRows: string[], noticeRows: string[], coldDelRows: string[], coldCompactRows: string[], ids: string[], texts: string[], plan: number[], worktreeRows: string[], memoryRows: string[], paneDropRows: string[], paneRows: string[]): SaveResult;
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
  swWithdrawTurn(db: SessionDb, retractDraftRows: string[], headRows: string[], noticeRows: string[], coldDelRows: string[], coldCompactRows: string[], ids: string[], texts: string[], plan: number[], withdrawRows: string[], tombstoneRows: string[]): SaveResult;
  swCancelSentTurn(db: SessionDb, retractDraftRows: string[], headRows: string[], noticeRows: string[], coldDelRows: string[], coldCompactRows: string[], ids: string[], texts: string[], plan: number[], cancelRows: string[], tombstoneRows: string[]): SaveResult;
  swAccept(db: SessionDb, acceptDraftRows: string[], headRows: string[], noticeRows: string[], coldDelRows: string[], coldCompactRows: string[], ids: string[], texts: string[], plan: number[], acceptRows: string[], writeDraftRows: string[]): SaveResult;
  swPrepareReceipt(db: SessionDb, prepareDraftRows: string[], prepareRows: string[]): SaveResult;
  swMarkDispatched(db: SessionDb, dispatchRows: string[]): SaveResult;
  swCompleteReceipt(db: SessionDb, completeRows: string[]): SaveResult;
  swDiscardReceipts(db: SessionDb, discardRows: string[]): SaveResult;
  swDismissReceipts(db: SessionDb, dismissRows: string[]): SaveResult;
  swRecoverReceipts(db: SessionDb, recoverRows: string[]): SaveResult;
  swAcceptReceipt(db: SessionDb, acceptRows: string[]): SaveResult;
  swRemove(db: SessionDb, clearArchiveRows: string[], archiveRows: string[], keptRows: string[], removedImportRows: string[]): SaveResult;
  swFinish(db: SessionDb, completeRows: string[], headRows: string[], noticeRows: string[], coldDelRows: string[], coldCompactRows: string[], ids: string[], texts: string[], plan: number[]): SaveResult;
  swFirstPosition(db: SessionDb, ids: string[], wanted: string): SaveResult;
  swMergePrepared(db: SessionDb, receipts: string[]): SaveResult;
  swPrintsCover(db: SessionDb, id: string, count: number): boolean;
  swTurnsAsStored(db: SessionDb, ids: string[], texts: string[], plan: number[]): SaveResult;
  swValidIds(db: SessionDb, ids: string[]): boolean;
  swValidGeneration(db: SessionDb, host: string, generation: string): boolean;
  swRetractReady(db: SessionDb, removed: boolean, text: string, revision: string, target: string, ids: string[]): number;
  swAcceptReady(db: SessionDb, removed: boolean, revision: string): number;
  swMaskedTasks(db: SessionDb, tasks: string[]): SaveResult;
  swOutcomeFiles(db: SessionDb, files: string[]): SaveResult;
  swMatchTurn(db: SessionDb, values: string[]): SaveResult;
  swSameOutcome(db: SessionDb, values: string[]): SaveResult;
  swKeepsResult(storedReply: string, reply: string, storedUsage: string, usage: string, restSame: boolean): boolean;
  swDispatchTargets(db: SessionDb, ids: string[], temporary: string[]): SaveResult;
}

export function swNative(): SaveNative { return storeNative<SaveNative>(); }

export class SaveRows {
  readonly head: string[] = [];
  readonly notice: string[] = [];
  readonly coldDel: string[] = [];
  readonly coldCompact: string[] = [];
  readonly ids: string[] = [];
  readonly texts: string[] = [];
  readonly plan: number[] = [];
  readonly sessions = new Map<number, Session>();
  private readonly indices = new Map<string, number>();
  index(id: string): number {
    const known = this.indices.get(id);
    if (known !== undefined) return known;
    const index = this.ids.push(id) - 1;
    this.indices.set(id, index);
    return index;
  }
  readonly memory: string[] = [];
  readonly paneDrop: string[] = [];
  readonly pane: string[] = [];
  readonly accept: string[] = [];
  readonly complete: string[] = [];
  readonly targets = new Set<string>();
  sessionValues(): [string[], string[], string[], string[], string[], string[], number[]] {
    return [this.head, this.notice, this.coldDel, this.coldCompact, this.ids, this.texts, this.plan];
  }
  linkedValues(): [string[], string[], string[]] { return [this.memory, this.paneDrop, this.pane]; }
  paneSets(change: { remove: string[]; put: Array<{ id: string; position: number; record?: string }>; now: number }): void {
    this.paneDrop.push(...change.remove);
    for (const item of change.put) this.pane.push(item.id, String(item.position), item.record ?? '', String(change.now));
  }
}

export function commitSaveRows<T extends SaveResult>(result: T): T {
  if (result.code === 19) return result;
  if (result.code === 2) throw sqliteError(result);
  if (result.code !== 0) throw new Error(result.message);
  if (!result.nested && result.notices.length) {
    const ingest = taskIngest();
    for (const info of settledValues(result)) ingest?.delegationSettled(info);
  }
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

export type DelegationItem = { id: string };

/** First transition of a delegation to completed or failed. The caller forwards it to execution after confirming commit. at uses completedAt if available. */
export interface DelegationSettled {
  sessionId: string; delegationId: string; state: 'completed' | 'failed'; title?: string; excerpt: string; requestId?: string; at?: string;
}

function settledValues(result: SaveResult): DelegationSettled[] {
  return result.notices.map(raw => JSON.parse(raw) as DelegationSettled);
}

export function readSettledDelegations(db: SessionDb, since: string): DelegationSettled[] {
  const result = swNative().swSettled(db, [since]);
  swRead(result);
  return settledValues(result);
}

// Send each record once. Only the native connection knows the previous list.
export function appendColdRows(rows: string[], sessionId: string, items: readonly DelegationItem[], partial: boolean, fresh: boolean): void {
  rows.push(sessionId, String(Number(partial)), String(Number(fresh)), String(items.length));
  for (const item of items) rows.push(item.id, JSON.stringify(item));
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
