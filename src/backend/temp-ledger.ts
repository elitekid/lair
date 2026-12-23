import type { Draft } from '../shared/contracts';
import type { StoredReceipt, ReceiptAccept } from './store-types';
import { wire, WireError } from '../shared/i18n/wire';

/**
 * Keep temporary conversation drafts and receipt ledgers in memory only.
 * Match SessionStore return values, exceptions and state transitions without writing to disk.
 */
const ID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const identifier = (value: unknown): value is string => typeof value === 'string' && ID.test(value);
const timestamp = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function nextRevision(revision: number): number {
  if (revision === Number.MAX_SAFE_INTEGER) throw new WireError(wire('wireRecords.store.draftRevisionOverflow'), '초안 버전의 저장 범위를 넘었어. 기존 초안을 보존했어.');
  return revision + 1;
}

export class TemporaryLedger {
  private readonly drafts = new Map<string, Draft>();
  private readonly receipts = new Map<string, StoredReceipt>();

  private key(hostId: string, requestId: string): string { return `${hostId}\u0000${requestId}`; }

  readDraft(sessionId: string): Draft {
    const draft = this.drafts.get(sessionId);
    return draft ? { ...draft } : { text: '', revision: 0 };
  }

  /** Match store.saveDraft validation and conflict handling. Accept a replay of the immediately preceding save, otherwise raise LAIR_DRAFT_CONFLICT on mismatch. */
  saveDraft(sessionId: string, text: string, expectedRevision: number): Draft {
    if (typeof text !== 'string' || text.length > 50_000 || !count(expectedRevision)) {
      throw new WireError(wire('wireRecords.store.draftInvalid'), '초안은 50,000자 이하여야 하고 유효한 저장 버전이 필요해.');
    }
    const current = this.readDraft(sessionId);
    if (current.revision !== expectedRevision) {
      if (expectedRevision < Number.MAX_SAFE_INTEGER && current.revision === expectedRevision + 1 && current.text === text) return current;
      throw new Error(`LAIR_DRAFT_CONFLICT:${JSON.stringify(current)}`);
    }
    const next: Draft = { text, revision: nextRevision(current.revision) };
    this.drafts.set(sessionId, next);
    return { ...next };
  }

  /** Match store.accept by clearing and returning only drafts matching the sent version and text. */
  clearDraftIfSent(sessionId: string, draftRevision: number | undefined, sentText: string | undefined): Draft {
    let draft = this.readDraft(sessionId);
    if (draftRevision !== undefined && draft.revision === draftRevision && draft.text === sentText) {
      draft = { text: '', revision: nextRevision(draft.revision) };
      this.drafts.set(sessionId, draft);
    }
    return { ...draft };
  }

  /** Match store.prepareReceipt. Return 'same' for identical ID and content or 'created' for new receipts. Raise LAIR_RECEIPT_MISMATCH on differing content. */
  prepareReceipt(receipt: StoredReceipt): 'created' | 'same' {
    if (!identifier(receipt.hostId) || !identifier(receipt.requestId) || !identifier(receipt.sessionId) || receipt.kind !== 'send'
      || !/^[a-f\d]{64}$/i.test(receipt.contentHash) || receipt.canonicalPayload.length > 200_000 || !count(receipt.bootGeneration)
      || receipt.state !== 'prepared' || !timestamp(receipt.preparedAt)
      || (receipt.draftRevision !== undefined && !count(receipt.draftRevision))) {
      throw new WireError(wire('wireRecords.store.receiptUnreadable'), '접수 준비 내용을 확인할 수 없어.');
    }
    if (receipt.draftRevision !== undefined && this.readDraft(receipt.sessionId).revision !== receipt.draftRevision) {
      throw new WireError(wire('wireRecords.store.draftChanged'), '초안이 바뀌었어. 다시 확인한 뒤 접수를 준비해 줘.');
    }
    const existing = this.receipts.get(this.key(receipt.hostId, receipt.requestId));
    if (existing) {
      if (existing.contentHash !== receipt.contentHash) throw new WireError(wire('wireDoor.refuse.requestConflict'), 'LAIR_RECEIPT_MISMATCH:같은 요청 번호에 다른 내용이 들어왔어.');
      return 'same';
    }
    // Leave acceptance, dispatch and completion fields empty as in the storage INSERT.
    this.receipts.set(this.key(receipt.hostId, receipt.requestId), {
      hostId: receipt.hostId, requestId: receipt.requestId, sessionId: receipt.sessionId, kind: receipt.kind,
      contentHash: receipt.contentHash, canonicalPayload: receipt.canonicalPayload,
      ...(receipt.draftRevision !== undefined ? { draftRevision: receipt.draftRevision } : {}),
      bootGeneration: receipt.bootGeneration, state: receipt.state, preparedAt: receipt.preparedAt });
    return 'created';
  }

  readReceipt(hostId: string, requestId: string): StoredReceipt | null {
    if (!identifier(hostId) || !identifier(requestId)) throw new Error('접수 번호를 확인할 수 없어.');
    const row = this.receipts.get(this.key(hostId, requestId));
    return row ? { ...row } : null;
  }

  /** Undismissed prepared receipts only, ordered by preparation time then arrival. */
  listPreparedReceipts(hostId: string, sessionId: string): StoredReceipt[] {
    if (!identifier(hostId) || !identifier(sessionId)) throw new Error('접수 목록을 확인할 수 없어.');
    return [...this.receipts.values()]
      .filter(row => row.hostId === hostId && row.sessionId === sessionId && row.state === 'prepared' && !row.dismissedAt)
      .sort((a, b) => Date.parse(a.preparedAt) - Date.parse(b.preparedAt)).map(row => ({ ...row }));
  }

  /** Temporary portion of store.listAllPreparedReceipts covering all undismissed prepared receipts on this host. */
  listAllPreparedReceipts(hostId: string): StoredReceipt[] {
    if (!identifier(hostId)) throw new Error('접수 목록을 확인할 수 없어.');
    return [...this.receipts.values()]
      .filter(row => row.hostId === hostId && row.state === 'prepared' && !row.dismissedAt)
      .sort((a, b) => Date.parse(a.preparedAt) - Date.parse(b.preparedAt)).map(row => ({ ...row }));
  }

  /** store.discardReceipts moves prepared to discarded and returns changed IDs. */
  discardReceipts(hostId: string, sessionId: string, requestIds: string[]): string[] {
    const now = new Date().toISOString();
    const changed: string[] = [];
    for (const requestId of requestIds) {
      const row = this.receipts.get(this.key(hostId, requestId));
      if (!row || row.sessionId !== sessionId || row.state !== 'prepared') continue;
      this.receipts.set(this.key(hostId, requestId), { ...row, state: 'discarded', discardedAt: now });
      changed.push(requestId);
    }
    return changed;
  }

  /** Temporary store.withdrawTurn path. Mark accepted or queued receipts discarded for requests withdrawn before reaching the engine. */
  withdrawReceipts(sessionId: string, refs: Array<{ hostId: string; requestId: string }>): void {
    const now = new Date().toISOString();
    for (const ref of refs) {
      const row = this.receipts.get(this.key(ref.hostId, ref.requestId));
      if (!row || row.sessionId !== sessionId || (row.state !== 'accepted' && row.state !== 'queued')) continue;
      this.receipts.set(this.key(ref.hostId, ref.requestId), { ...row, state: 'discarded', discardedAt: now });
    }
  }

  /** store.dismissReceipts records only dismissal time, preserves execution state and returns changed IDs. */
  dismissReceipts(hostId: string, sessionId: string, requestIds: string[]): string[] {
    const now = new Date().toISOString();
    const changed: string[] = [];
    for (const requestId of requestIds) {
      const row = this.receipts.get(this.key(hostId, requestId));
      if (!row || row.sessionId !== sessionId || row.dismissedAt) continue;
      this.receipts.set(this.key(hostId, requestId), { ...row, dismissedAt: now });
      changed.push(requestId);
    }
    return changed;
  }

  /** store.markReceiptDispatched moves accepted or queued to dispatching. Skip dispatched, running or completed receipts. Throw for missing or other states and roll back earlier changes on error. */
  markReceiptDispatched(hostId: string, requestIds: string | string[], bootGeneration: number): void {
    if (!identifier(hostId) || !count(bootGeneration)) throw new Error('접수 번호를 확인할 수 없어.');
    const ids = typeof requestIds === 'string' ? [requestIds] : requestIds;
    if (!ids.length || ids.some(id => !identifier(id))) throw new Error('접수 번호를 확인할 수 없어.');
    const now = new Date().toISOString();
    const changes: StoredReceipt[] = [];
    for (const requestId of ids) {
      const row = this.receipts.get(this.key(hostId, requestId));
      if (row && (row.state === 'accepted' || row.state === 'queued')) {
        changes.push({ ...row, state: 'dispatching', dispatchedAt: now, bootGeneration });
        continue;
      }
      if (row?.state === 'dispatching' || row?.state === 'running' || row?.state === 'completed') continue;
      throw new WireError(wire('wireRecords.store.receiptDeliverNotFound'), '전달할 접수를 찾지 못했어.');
    }
    for (const row of changes) this.receipts.set(this.key(row.hostId, row.requestId), row);
  }

  /** store.acceptReceiptInTx moves prepared to accepted or queued. Skip already accepted or later states only for the same run. */
  acceptReceipt(receipt: ReceiptAccept, sessionId: string): void {
    const row = this.receipts.get(this.key(receipt.hostId, receipt.requestId));
    if (row && row.sessionId === sessionId && row.state === 'prepared') {
      this.receipts.set(this.key(receipt.hostId, receipt.requestId), {
        ...row, state: receipt.state, acceptedAt: new Date().toISOString(),
        ...(receipt.executionId !== undefined ? { executionId: receipt.executionId } : {}) });
      return;
    }
    if (!row || row.sessionId !== sessionId) throw new WireError(wire('wireRecords.store.receiptNotFound'), '준비된 접수를 찾지 못했어. 같은 요청 번호를 다시 확인해 줘.');
    if (row.state === 'accepted' && receipt.rebind && receipt.executionId) {
      this.receipts.set(this.key(receipt.hostId, receipt.requestId), { ...row, executionId: receipt.executionId });
      return;
    }
    if (row.state === 'accepted' || row.state === 'queued' || row.state === 'dispatching' || row.state === 'running' || row.state === 'completed') {
      if (receipt.executionId && row.executionId && row.executionId !== receipt.executionId) {
        throw new WireError(wire('wireRecords.store.receiptOtherRun'), '같은 요청 번호에 다른 실행이 연결돼 있어.');
      }
      return;
    }
    throw new WireError(wire('wireRecords.store.receiptNotFound'), '준비된 접수를 찾지 못했어. 같은 요청 번호를 다시 확인해 줘.');
  }

  /** store.completeReceiptInTx moves dispatching, running or accepted to completed. Skip completed receipts for the same run. */
  completeReceipt(hostId: string, requestId: string, executionId: string): void {
    const row = this.receipts.get(this.key(hostId, requestId));
    if (row && (row.state === 'dispatching' || row.state === 'running' || row.state === 'accepted')) {
      this.receipts.set(this.key(hostId, requestId), { ...row, state: 'completed', completedAt: new Date().toISOString(), executionId });
      return;
    }
    if (row?.state === 'completed' && row.executionId === executionId) return;
    throw new WireError(wire('wireRecords.store.receiptCompleteNotFound'), '완료할 접수를 찾지 못했어.');
  }

  /** Discard all drafts and receipts for this conversation. */
  forget(sessionId: string): void {
    this.drafts.delete(sessionId);
    for (const [key, row] of this.receipts) if (row.sessionId === sessionId) this.receipts.delete(key);
  }
}
