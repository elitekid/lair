import { publishTurnStart, turnStartInput, turnStartNative, type TurnAdmission, type TurnChanges } from './store-turn-start';
import { steerNative, type SteerInput, type SteerChanges, type SteerSave } from './store-steer';
import { admissionInput, admissionNative, publishAdmission, type Admission, type AdmissionChanges } from './store-admission';
import { settlementNative, applySettlement, withBudgetTurns, order, type Hold, type Settlement, type SettlementInput } from './store-settlement';
import { flowInput, flowNative, type FlowChanges, type QueueFlow } from './store-queue-flow';
import { applyChainHold, applyQueueFlow, applyStuck } from './queue-state';
import { DELIVERED_KEPT, childNative, childRows, publishReport, publishRequeue, reportInput, requeueInput, type ChildChanges, type ChildReport } from './store-child';
import { queueRuleInput, queueRulesNative, type ChainHold, type QueueRuleInput } from './store-queue-rules';
import { archivedOutcome, deferReplies, finishedTurn, leaveStoredTurns, recordText, type LoadState } from './store-native-load';
import type { PackReader } from './pack-reader';
import { sqliteError, type SessionDb } from './store-native';
import { type Session, type Turn, type EngineId, type Draft, type Delegation, type SessionFolder, type Project, type WorktreeRecord } from '../shared/contracts';
import type { TemporaryLedger } from './temp-ledger';
import type { ReceiptAccept, StoredReceipt, DelegationTextRecord, KeptFiles } from './store-types';
import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { threadSlot } from '../logic/records';
import { WireError, wire } from '../shared/i18n/wire';
import { ENGINE_TEXT, engineText } from '../shared/engine-text';
import { redactProviderKeysDeep } from './provider-accounts';
import { taskIngest } from './automation/ingest-port';
import { sessionHead, unreadFacts } from './turn-facts';
import { deferredOf, lazyReply, withReply, storedText } from './turn-detail';
import { SaveRows, swRead, commitSaveRows, type SaveResult as Result, type QueueResult, swNative, swMaskedArchive, readRemovedDelegationRecords, appendColdRows, type DelegationItem } from './store-delegations';
import { ATTACHMENTS_PER_REQUEST } from '../shared/session-run';
import type { QueuedRequest } from '../shared/queued-request';
import type { CompactionItem } from './store-compactions';

interface Outcome { sessionId: string; turn: Turn; threadId?: string; costTotalUsd?: number }
function idValue(value: unknown): string { return typeof value === 'string' ? value : ''; }
function countValue(value: unknown): string { return typeof value === 'number' ? String(value) : '?'; }
export interface SaveState {
  /** Archived conversations. Their heads are saved as always, their turns never. */
  packs: PackReader;
  removed: Set<string>;
  endedTemporaryIds: Set<string>;
  temporaryLedger: TemporaryLedger;
  firstPositions: WeakMap<Turn[], number>;
  outcomeDirectory: string;
  TemporaryWriteError: new () => Error;
  isTemporary(id: string): boolean;
  refuseEndedTemporary(id: string): void;
  fillDetails(session: Session, turns: readonly Turn[]): void;
  filledText(session: Session, position: number): string;
  leaveUnread(session: Session): void;
  forget(id: string): void;
  syncOutcomeDirectory(): void;
  outcomeSettled(path: string): void;
}

function check<T extends Pick<Result, 'code' | 'value' | 'message' | 'draft'>>(r: T): T {
  switch (r.code) {
    case 0: case 19: return r;
    case 2: throw sqliteError(r);
    case 10: throw new WireError(wire('wireRecords.store.sessionRemoveNotFound'), '지울 대화를 찾을 수 없어.');
    case 11: throw new WireError(wire('wireRecords.store.receiptDeliverNotFound'), '전달할 접수를 찾지 못했어.');
    case 12: throw new WireError(wire('wireRecords.store.receiptCompleteNotFound'), '완료할 접수를 찾지 못했어.');
    case 13: throw new WireError(wire('wireRecords.store.receiptNotFound'), '준비된 접수를 찾지 못했어. 같은 요청 번호를 다시 확인해 줘.');
    case 14: throw new WireError(wire('wireRecords.store.receiptOtherRun'), '같은 요청 번호에 다른 실행이 연결돼 있어.');
    case 15: throw new WireError(wire('wireDoor.refuse.requestConflict'), 'LAIR_RECEIPT_MISMATCH:같은 요청 번호에 다른 내용이 들어왔어.');
    case 16: throw new WireError(wire('wireRecords.store.draftFormat'), '저장된 초안의 형식을 확인할 수 없어. 원본을 보존하고 읽기를 멈췄어.');
    case 17: throw new Error(`LAIR_DRAFT_CONFLICT:${r.draft}`);
    case 18: throw new WireError(wire('wireRecords.store.draftChanged'), '초안이 바뀌었어. 다시 확인한 뒤 접수를 준비해 줘.');

    case 20: throw new WireError(wire('wireRecords.store.draftRevisionOverflow'), '초안 버전의 저장 범위를 넘었어. 기존 초안을 보존했어.');
    case 22: throw new WireError(wire('wireRecords.store.receiptLedgerFormat'), '접수 장부 형식을 확인할 수 없어. 원본을 보존하고 시작을 멈췄어.');
    case 23: throw new WireError(wire('wireRecords.store.receiptUnreadable'), '접수 준비 내용을 확인할 수 없어.');
    case 24: throw new WireError(wire('wireRecords.store.receiptSessionRemoved'), '삭제한 대화라 접수를 준비하지 않았어.');
    case 25: throw new WireError(wire('wireRecords.store.draftInvalid'), '초안은 50,000자 이하여야 하고 유효한 저장 버전이 필요해.');
    case 26: throw new WireError(wire('wireRecords.store.draftSessionRemoved'), '삭제한 대화라 초안을 저장하지 않았어.');
    default: throw new Error(r.message);
  }
}

const archivedError = () => new WireError(wire('wireWork.archive.readOnly'), undefined, 'archive-read-only');

/** The rows of these turns are in a pack. Writing them here would leave two halves of one conversation. */
function refuseArchived(ctx: SaveState, id: string): void { if (ctx.packs.has(id)) throw archivedError(); }

export function copyForSave(db: SessionDb, ctx: SaveState, session: Session): Session {
  // A pack that cannot be read shows no turns. A copy must not take that for an empty conversation.
  if (ctx.packs.has(session.id) && unreadFacts(session)) ctx.packs.turns(session.id);
  const deferred = new Set<number>();
  const turns = session.turns.map((turn, position) => {
    const mark = deferredOf(turn);
    if (!mark || mark.sessionId !== session.id || mark.position !== position || !lazyReply(turn)) return turn;
    deferred.add(position);
    return withReply(turn, null) as unknown as Turn;
  });
  // Clone turns in batches. Cloning long conversations at once allocates a new multi-MB serialization buffer each time.
  // The macOS large allocation cache cannot reuse the freed buffer, increasing resident memory with every save.
  const copy = structuredClone({ ...session, turns: [] as Turn[] });
  for (let at = 0; at < turns.length; at += CLONE_TURNS) {
    for (const turn of structuredClone(turns.slice(at, at + CLONE_TURNS))) copy.turns.push(turn);
  }
  // Rebind getters on the copy because original getters retain the original turns and pending list.
  if (deferred.size) deferReplies(db, copy, deferred, ctx.packs);
  return copy;
}

export function firstPosition(db: SessionDb, ctx: SaveState, turns: Turn[], id: string): number {
  // Entries can be replaced, moved or renumbered. Prefer the first row if an earlier duplicate appears even when the position still matches.
  const cached = ctx.firstPositions.get(turns);
  if (cached !== undefined && turns[cached]?.id === id) {
    for (let i = 0; i < cached; i++) {
      if (turns[i].id === id) {
        ctx.firstPositions.set(turns, i);
        return i;
      }
    }
    return cached;
  }
  const position = check(swNative().swFirstPosition(db, turns.map(turn => turn.id), id)).value;
  ctx.firstPositions.set(turns, position);
  return position;
}

// Branch memory and window layout writes take the same row list.
const collecting = new WeakMap<SessionDb, SaveRows>();
const CLONE_TURNS = 100;
export function pendingSaveRows(db: SessionDb): SaveRows | undefined { return collecting.get(db); }

const NEED_FULL = 34, NEED_DETAILS = 35;

function commitSessions<T extends Result>(db: SessionDb, ctx: SaveState, rows: SaveRows, run: () => T, inside?: () => void): T {
  // An expansion or a missing detail can fail before any write. Only invalidate on callback or commit failure.
  return check(runSessionRows(db, ctx, rows, () => {
    try {
      if (inside) {
        collecting.set(db, rows);
        try { inside(); } finally { collecting.delete(db); }
        inside = undefined;
      }
      const result = run();
      if (result.code === NEED_FULL || result.code === NEED_DETAILS) return result;
      return commitSaveRows(check(result));
    } catch (error) {
      for (const id of rows.targets) ctx.forget(id);
      throw error;
    }
  }));
}

function writeHeadRow(rows: SaveRows, id: string, head: Omit<Session, 'turns'>, fresh: boolean, items: readonly DelegationItem[], compacted: readonly CompactionItem[]): void {
  const { delegations: _d, compactions: _c, ...rest } = head;
  rows.targets.add(id);
  rows.head.push(id, JSON.stringify(rest), String(Number(fresh)));
  appendColdRows(rows.coldDel, id, items, false, fresh);
  rows.notice.push(taskIngest()?.watchingDelegations() ? '1' : '0');
  appendColdRows(rows.coldCompact, id, compacted, false, fresh);
}

// Each group starts with [session index, kind, size, single position, end offset].
// Sparse marks are [text index, source session index, source position, flags].
// Flags 1, 2 and 4 denote a preview, undefined delivery.text and a turn filled from storage.
const HEAD = 0, SINGLE = 1, FULL = 2, FRESH = 3;
function undefinedText(turn: Turn): number {
  const d = turn.delivery;
  return typeof d === 'object' && d !== null && !Array.isArray(d) && 'text' in d && d.text === undefined ? 2 : 0;
}

function turnInput(rows: SaveRows, session: Session, kind: number, position = -1, reuse?: string): void {
  const { turns } = session;
  const start = rows.plan.length;
  rows.sessions.set(start, session);
  rows.plan.push(rows.index(session.id), kind, turns.length, position, 0);
  const end = kind === HEAD ? 0 : kind === SINGLE ? Math.min(position + 1, turns.length) : turns.length;
  for (let i = kind === SINGLE ? position : 0; i < end; i++) {
    const turn = turns[i];
    const mark = deferredOf(turn);
    const preview = kind !== SINGLE && !!mark && !!lazyReply(turn);
    const flags = Number(preview) + undefinedText(turn);
    if (mark || flags) rows.plan.push(rows.texts.length, mark?.sessionId ? rows.index(mark.sessionId) : -1, mark?.position ?? -1, flags);
    rows.texts.push(i === position && reuse !== undefined && !preview ? reuse :
      storedText(preview ? withReply(turn, null) as unknown as Turn : turn));
  }
  rows.plan[start + 4] = rows.plan.length;
}

// Only a batch of heads or a single turn can need expansion. Keep the already serialized heads and linked rows.
function expandTurns(db: SessionDb, ctx: SaveState, rows: SaveRows, offsets: string[]): void {
  const full = offsets.map(offset => rows.sessions.get(Number(offset))!);
  const position = rows.plan[3], text = rows.texts[0];
  rows.sessions.clear();
  rows.plan.length = rows.texts.length = 0;
  for (const session of full) {
    if (ctx.packs.has(session.id)) {
      if (!turnsAsStored(db, ctx, session)) throw archivedError();
    } else turnInput(rows, session, FULL, position, text);
    if (!rows.head.length) planHead(rows, session);
  }
}

function fillStale(ctx: SaveState, rows: SaveRows, stale: string[]): void {
  for (let i = 0; i < stale.length;) {
    const start = i, session = rows.sessions.get(Number(stale[i]))!;
    const turns: Turn[] = [];
    while (i < stale.length && stale[i] === stale[start]) {
      turns.push(session.turns[Number(stale[i + 1])]);
      i += 3;
    }
    ctx.fillDetails(session, turns);
    for (let j = start; j < i; j += 3) {
      const position = Number(stale[j + 1]), mark = Number(stale[j + 2]);
      rows.texts[rows.plan[mark]] = ctx.filledText(session, position);
      rows.plan[mark + 1] = -1;
      rows.plan[mark + 3] = 4 + undefinedText(session.turns[position]); // 4: filled from storage.
    }
  }
}

export function runSessionRows<T extends Result>(db: SessionDb, ctx: SaveState, rows: SaveRows, run: () => T): T {
  let result = run();
  if (result.code === NEED_FULL) {
    expandTurns(db, ctx, rows, result.rows);
    result = run();
  }
  if (result.code === NEED_DETAILS) {
    fillStale(ctx, rows, result.stale);
    result = run();
  }
  return result;
}

/** Whether the turns are exactly the stored rows. Unread ones always are. */
function turnsAsStored(db: SessionDb, ctx: SaveState, session: Session): boolean {
  if (unreadFacts(session)) return true;
  // A copy made while the pack could not be read got an empty list. An archived conversation always has turns, so leave them unread in the copy too.
  if (!session.turns.length && ctx.packs.has(session.id)) { ctx.leaveUnread(session); return true; }
  if (!swNative().swPrintsCover(db, session.id, session.turns.length)) return false;
  const rows = new SaveRows();
  turnInput(rows, session, FULL);
  return !!check(swNative().swTurnsAsStored(db, rows.ids, rows.texts, rows.plan)).value;
}

/** Leave the turns to the database, or to the pack, again when memory holds exactly the stored rows. Returns false and changes nothing otherwise. */
export function releaseTurns(db: SessionDb, ctx: SaveState & LoadState, session: Session): boolean {
  if (ctx.isTemporary(session.id) || ctx.removed.has(session.id)) return false;
  if (unreadFacts(session)) { ctx.packs.release(session.id); return true; }
  return turnsAsStored(db, ctx, session) && leaveStoredTurns(db, ctx, session);
}

export function writeSession(db: SessionDb, ctx: SaveState, session: Session, mode: boolean | 'import', _delegationId?: string, batch?: SaveRows): void {
  const fresh = mode !== false;
  const rows = batch ?? new SaveRows();
  if (ctx.packs.has(session.id)) {
    if (fresh || !turnsAsStored(db, ctx, session)) throw archivedError();
  } else turnInput(rows, session, fresh ? FRESH : FULL);
  writeHeadRow(rows, session.id, sessionHead(session), fresh, session.delegations ?? [], session.compactions ?? []);
  if (!batch) commitSessions(db, ctx, rows, () => swNative().swWriteSession(db, ...rows.sessionValues()));
}

export function save(db: SessionDb, ctx: SaveState, session: Session, inside?: (() => void) | 'import' | { delegationId: string }): void {
  // Discard late saves for deleted conversations.
  if (ctx.isTemporary(session.id) || ctx.removed.has(session.id)) return;
  const rows = new SaveRows();
  writeSession(db, ctx, session, inside === 'import' ? 'import' : false, undefined, rows);
  commitSessions(db, ctx, rows, () => swNative().swSave(db, ...rows.sessionValues(), ...rows.linkedValues()), typeof inside === 'function' ? inside : undefined);
}

export function saveTurn(db: SessionDb, ctx: SaveState, session: Session, turnId: string, withHead = false, batch?: SaveRows): void {
  if (ctx.isTemporary(session.id) || ctx.removed.has(session.id)) return;
  refuseArchived(ctx, session.id);
  const position = firstPosition(db, ctx, session.turns, turnId);
  const rows = batch ?? new SaveRows();
  rows.targets.add(session.id);
  turnInput(rows, session, SINGLE, position);
  if (withHead) planHead(rows, session);
  if (!batch) commitSessions(db, ctx, rows, () => swNative().swSaveTurn(db, ...rows.sessionValues()));
}

function planHead(rows: SaveRows, session: Session): void {
  writeHeadRow(rows, session.id, sessionHead(session), false, session.delegations ?? [], session.compactions ?? []);
}

/** Head rows of the conversations that are stored. Temporary and removed ones have none. */
function planHeads(ctx: SaveState, rows: SaveRows, sessions: Session[]): void {
  for (const session of sessions) {
    if (ctx.isTemporary(session.id) || ctx.removed.has(session.id)) continue;
    if (!unreadFacts(session)) turnInput(rows, session, HEAD);
    planHead(rows, session);
  }
}

export function saveHeads(db: SessionDb, ctx: SaveState, sessions: Session[], inside?: () => void): void {
  const rows = new SaveRows();
  planHeads(ctx, rows, sessions);
  if (!rows.targets.size) return;
  commitSessions(db, ctx, rows, () => swNative().swSaveHeads(db, ...rows.sessionValues(), ...rows.linkedValues()), inside);
}

export function saveHead(db: SessionDb, ctx: SaveState, session: Session, withTurns: boolean, currentTurnId?: string): void {
  if (ctx.isTemporary(session.id) || ctx.removed.has(session.id)) return;
  // During execution, save pending reply fragments in the same transaction as queue and approval updates.
  if (currentTurnId !== undefined) return saveTurn(db, ctx, session, currentTurnId, true);
  if (withTurns) return save(db, ctx, session);
  const rows = new SaveRows();
  if (!unreadFacts(session)) turnInput(rows, session, HEAD);
  planHead(rows, session);
  commitSessions(db, ctx, rows, () => swNative().swSaveHead(db, ...rows.sessionValues()));
}

export interface QueueFacts {
  kind: 'queue-edit' | 'queue-cancel' | 'queue-clear' | 'queue-resume';
  itemId: string; text: string; sentFrom?: QueuedRequest['sentFrom']; requestSource?: QueuedRequest['requestSource'];
  preparing: boolean; kept: number; withTurns: boolean; currentTurnId?: string;
}

export function queueAct(db: SessionDb, ctx: SaveState, session: Session, input: QueueFacts): QueueResult {
  const rows = new SaveRows();
  const save = !ctx.isTemporary(session.id) && !ctx.removed.has(session.id);
  const resume = input.kind === 'queue-resume';
  if (save) {
    if (input.currentTurnId !== undefined) {
      refuseArchived(ctx, session.id);
      // queueTurn identified the current row. Avoid a separate native position lookup.
      turnInput(rows, session, SINGLE, session.turns.findIndex(turn => turn.id === input.currentTurnId));
    } else if (resume || input.withTurns) {
      if (!ctx.packs.has(session.id)) turnInput(rows, session, FULL);
      // Packed turns are never written, so a resume that would record on one is refused.
      else if (!turnsAsStored(db, ctx, session) || (resume && session.recovery)) throw archivedError();
    } else if (!unreadFacts(session)) turnInput(rows, session, HEAD);
  }
  planHead(rows, session);
  // Quote before crossing the UTF-8 boundary so even unpaired UTF-16 surrogates round-trip.
  const command = [input.kind, input.itemId, JSON.stringify(input.text), JSON.stringify(input.sentFrom) ?? '',
    JSON.stringify(input.requestSource) ?? '', new Date().toISOString()];
  const facts = [Number(input.preparing), Number(save), ATTACHMENTS_PER_REQUEST, input.kept];
  return commitSessions(db, ctx, rows, () => swNative().swQueueAct(db, command, facts, ...rows.sessionValues()));
}

/** Use the same single-turn plan as accept. A detail retry always patches
 * the original rows again, never a row containing the new item already. */
export function admit(db: SessionDb, ctx: SaveState, session: Session, command: Admission, report?: (error: unknown) => void) {
  const native = admissionNative();
  const input = admissionInput(session, command);
  const rows = new SaveRows();
  // A matching repeat has to be checked before readiness and lock checks.
  // A stale wake has no waiting row to serialize. Neither path opens turns.
  if (input.prior || input.queued || ('id' in command && !session.queue?.some(item => item.id === command.id && item.state === 'waiting'))) {
    const result = native.swAdmission(db, input, false, ...rows.sessionValues());
    if (result.conflict) throw new WireError(wire('wireRequests.receipt.sameIdOtherContent'), '같은 요청 번호에 다른 내용이나 첨부가 들어왔어.');
    return publishAdmission(session, command, result.changes);
  }
  const temporary = ctx.isTemporary(session.id);
  const spec = 'spec' in command && command.kind !== 'batch' ? command.spec : undefined;
  const revision = command.kind === 'wait' || command.kind === 'follow' ? command.spec.draftRevision : undefined;
  input.revision = revision === undefined ? '' : countValue(revision);
  input.removed = !temporary && ctx.removed.has(session.id);
  let changes: AdmissionChanges | undefined;
  try {
    if (temporary && spec) ctx.refuseEndedTemporary(session.id);
    input.archived = !!spec && !temporary && ctx.packs.has(session.id);
    const save = !temporary && !input.removed && !input.archived;
    if (save) {
      input.headOrder = Object.keys(session).filter(key => !['turns', 'delegations', 'compactions'].includes(key)).map(key => JSON.stringify(key));
      const current = 'currentTurnId' in command ? command.currentTurnId : undefined;
      if (current !== undefined) {
        turnInput(rows, session, SINGLE, session.turns.findIndex(turn => turn.id === current));
        planHead(rows, session);
      } else {
        if (input.recovery && ctx.packs.has(session.id) && session.turns.some(turn => turn.id === input.stale)) throw archivedError();
        writeSession(db, ctx, session, false, undefined, rows);
      }
      if (spec) input.last = JSON.stringify(session.turns.at(-1)?.prompt ?? null);
      if (input.receipt) input.acceptedAt = new Date().toISOString();
    }
    commitSessions(db, ctx, rows, () => {
      const result = native.swAdmission(db, input, save, ...rows.sessionValues());
      changes = result.changes;
      if (result.saved.code === 29) throw archivedError();
      checkAcceptReady(result.saved.code);
      return result.saved;
    });
    if (temporary && spec && changes!.changed) {
      if (spec.receiptRef && changes!.receipt) ctx.temporaryLedger.acceptReceipt({
        ...spec.receiptRef, state: changes!.receipt, executionId: changes!.execution || undefined,
      }, session.id);
      ctx.temporaryLedger.clearDraftIfSent(session.id, revision, command.kind === 'repeat' ? session.turns.at(-1)?.prompt : spec.text);
    }
  } catch (error) {
    if (!report) throw error;
    changes ??= native.swAdmission(db, input, false, ...new SaveRows().sessionValues()).changes;
    if (changes.changed && !changes.keepOnError) throw error;
    if (changes.keepOnError) report(error);
  }
  return publishAdmission(session, command, changes!);
}

/** Pruning is visible to save listeners. Hold and release replace the queue after save. */
export function queueFlow(db: SessionDb, ctx: SaveState, session: Session, command: QueueFlow, report: (error: unknown) => void) {
  const queue = session.queue;
  if (!queue?.length) return { changed: false, batch: [] };
  const native = flowNative();
  const input = flowInput(session, queue, command);
  const rows = new SaveRows();
  const drain = command.kind === 'drain';
  // Judge first: a command that changes nothing must not serialize the conversation.
  const judged = native.swQueueFlow(db, input, false, ...rows.sessionValues()).changes;
  if (!judged.changed) return { changed: false, batch: judged.batch.map(index => queue[index]) };
  const save = !ctx.isTemporary(session.id) && !ctx.removed.has(session.id);
  let preparation: { error: unknown } | undefined;
  try {
    if (save) {
      // Unread turns are already stored. A hold never needs to open a pack,
      // even if the archive folder has disappeared.
      if (unreadFacts(session) || (command.kind === 'hold' && ctx.packs.has(session.id))) planHead(rows, session);
      else writeSession(db, ctx, session, false, undefined, rows);
    }
  } catch (error) {
    // Still judge the command once. Only a change that needs a save can fail here.
    preparation = { error };
  }
  let changes: FlowChanges | undefined;
  let published = false;
  try {
    const values = preparation ? new SaveRows() : rows;
    commitSessions(db, ctx, values, () => {
      const result = native.swQueueFlow(db, input, save && !preparation, ...values.sessionValues());
      changes = result.changes;
      if (drain && changes.changed && result.saved.code !== NEED_FULL && result.saved.code !== NEED_DETAILS) {
        applyQueueFlow(session, changes);
        published = true;
      }
      return result.saved;
    });
    if (preparation && changes!.changed) throw preparation.error;
  } catch (error) {
    if (!changes) throw error;
    if (!published && drain && changes.keepOnError) applyQueueFlow(session, changes);
    report(error);
    if (!drain && changes.keepOnError) applyQueueFlow(session, changes);
    return { changed: changes.keepOnError, batch: [] };
  }
  if (!published && changes!.changed) applyQueueFlow(session, changes!);
  return { changed: changes!.changed, batch: changes!.batch.map(index => queue[index]) };
}

/** Judge, change and save a child result and both heads in one call. A failed save is reported and publishes nothing.
 * True means the parent gained a result. */
export function childReport(db: SessionDb, ctx: SaveState, command: ChildReport, report: (error: unknown) => void): boolean {
  const native = childNative();
  const input = reportInput(command);
  const rows = new SaveRows();
  let changes: ChildChanges | undefined;
  try {
    planHeads(ctx, rows, command.result ? [command.child, command.parent] : [command.child]);
    const save = rows.targets.size > 0;
    commitSessions(db, ctx, rows, () => {
      const result = native.wcReportSave(db, input.report, input.queue, save, ...rows.sessionValues());
      changes = result.changes;
      return result.saved;
    });
  } catch (error) { report(error); return false; }
  publishReport(command, changes!);
  return changes!.changed && !changes!.known;
}

/** Startup repair of one parent: prune its results and queue the lost ones held. A failed save is reported and publishes nothing. */
export function childRequeue(db: SessionDb, ctx: SaveState, session: Session, holds: { restart: Hold; unconfirmed: Hold },
  report: (error: unknown) => void): void {
  const native = childNative();
  if (!native.wcRecoverNeeded(childRows(session), DELIVERED_KEPT)) return;
  const input = requeueInput(session, holds);
  // Judge first: results that are all queued already must not serialize the conversation.
  let changes = native.wcRequeueSave(db, input, DELIVERED_KEPT, false, ...new SaveRows().sessionValues()).changes;
  if (!changes.changed) return;
  const rows = new SaveRows();
  try {
    planHeads(ctx, rows, [session]);
    const save = rows.targets.size > 0;
    commitSessions(db, ctx, rows, () => {
      const result = native.wcRequeueSave(db, input, DELIVERED_KEPT, save, ...rows.sessionValues());
      changes = result.changes;
      return result.saved;
    });
  } catch (error) { report(error); return; }
  publishRequeue(session, changes);
}

/** A queue rule saved with its conversation. A failed save throws before the caller publishes anything. */
function saveQueueRule(db: SessionDb, ctx: SaveState, session: Session, input: QueueRuleInput, withTurns: boolean): number[] {
  const native = queueRulesNative();
  const rows = new SaveRows();
  if (ctx.isTemporary(session.id) || ctx.removed.has(session.id)) {
    return native.wrQueueSave(db, input, false, ...rows.sessionValues()).edits;
  }
  if (withTurns) writeSession(db, ctx, session, false, undefined, rows);
  else planHeads(ctx, rows, [session]);
  let edits: number[] = [];
  commitSessions(db, ctx, rows, () => {
    const result = native.wrQueueSave(db, input, true, ...rows.sessionValues());
    edits = result.edits;
    return result.saved;
  });
  return edits;
}

/** Hold the batch that reached the child result chain limit. */
export function chainHold(db: SessionDb, ctx: SaveState, session: Session, hold: ChainHold, withTurns: boolean): void {
  const edits = saveQueueRule(db, ctx, session, queueRuleInput(session, { kind: 'chain', ...hold }, order), withTurns);
  applyChainHold(session, edits, hold.reason, hold.i18n);
}

/** Record why waits on this holder cannot end. False when no entry waits on it, and then nothing is written. */
export function markStuck(db: SessionDb, ctx: SaveState, session: Session, holder: string, stuck: string): boolean {
  if (!session.queue?.length) return false;
  const input = queueRuleInput(session, { kind: 'stuck', holder, stuck }, order);
  if (!queueRulesNative().wrHoldTargets(input).length) return false;
  applyStuck(session, saveQueueRule(db, ctx, session, input, true), stuck);
  return true;
}

/** Keep the original rows for detail expansion. The caller supplies publication
 * only for changes that must survive a failed save and precede ingest callbacks. */
export function steerFlow(db: SessionDb, ctx: SaveState, session: Session, input: SteerInput, mode: SteerSave,
  publish?: (changes: SteerChanges) => void): { changes: SteerChanges; error?: unknown } {
  const native = steerNative();
  const save = mode !== 'none' && !ctx.isTemporary(session.id) && !ctx.removed.has(session.id);
  const single = mode === 'single';
  const rows = new SaveRows();
  let changes: SteerChanges | undefined;
  let published = false;
  const apply = () => {
    if (!published && changes?.changed && publish) {
      published = true;
      publish(changes);
    }
  };
  try {
    if (save) {
      for (const step of input.steps) step.body = JSON.stringify(step.original);
      if (!single || input.delivery) {
        input.headOrder = Object.keys(session).filter(key => !['turns', 'delegations', 'compactions'].includes(key)).map(key => JSON.stringify(key));
      }
      if (single) {
        refuseArchived(ctx, session.id);
        rows.targets.add(session.id);
        turnInput(rows, session, SINGLE, input.position);
        if (input.delivery) planHead(rows, session);
      } else writeSession(db, ctx, session, false, undefined, rows);
    }
    commitSessions(db, ctx, rows, () => {
      const result = native.swSteer(db, input, save, single, ...rows.sessionValues());
      changes = result.changes;
      if (result.saved.code !== NEED_FULL && result.saved.code !== NEED_DETAILS) apply();
      return result.saved;
    });
  } catch (error) {
    changes ??= native.swSteer(db, input, false, single, ...new SaveRows().sessionValues()).changes;
    apply();
    return changes.changed ? { changes, error } : { changes };
  }
  return { changes: changes! };
}

/** Unlike queue edits, completed work remains live on a failed save. Retry with the
 * same input and fresh turn data, publishing exactly once even if expansion fails. */
export function settleDelegation(db: SessionDb, ctx: SaveState, session: Session, input: SettlementInput): { changes: Settlement; error?: unknown } {
  const rows = new SaveRows();
  const native = settlementNative();
  const save = !ctx.isTemporary(session.id) && !ctx.removed.has(session.id);
  // Most request ends, channel openings and rechecks save nothing, and planning rows would serialize
  // the whole chat, so those are judged first. A finished run always saves and skips the extra pass.
  const finished = input.kind === 'worker' || input.kind === 'command' || input.kind === 'write';
  const probe = finished ? undefined : native.wdAct(input);
  if (probe && !probe.persist) {
    applySettlement(session, probe, input);
    return { changes: probe };
  }
  const judged = withBudgetTurns(session, input);
  let changes: Settlement | undefined;
  let published = false;
  let error: unknown;
  try {
    // Recovery can touch only the head and delegation records of a still-unread chat.
    if (save && (input.kind === 'recover' || input.kind === 'recheck') && unreadFacts(session)) planHead(rows, session);
    else if (save) writeSession(db, ctx, session, false, undefined, rows);
    commitSessions(db, ctx, rows, () => {
      const result = native.swDelegationAct(db, judged, save, ...rows.sessionValues());
      changes = result.changes;
      if (result.saved.code !== NEED_FULL && result.saved.code !== NEED_DETAILS) {
        // Synchronous task-ingest callbacks must observe the same row as the database.
        published = true;
        applySettlement(session, changes, judged);
      }
      return result.saved;
    });
  } catch (reason) {
    // A pack or detail read can fail before the first native save attempt.
    changes ??= probe && judged === input ? probe : native.wdAct(judged);
    if (!published) applySettlement(session, changes, judged);
    error = reason;
  }
  return { changes: changes!, error };
}

export function putDelegationTexts(db: SessionDb, ctx: SaveState, sessionId: string, items: Array<{ delegationId: string; record?: DelegationTextRecord; task?: string }>): void {
  if (ctx.isTemporary(sessionId)) throw new ctx.TemporaryWriteError();
  // These texts are in the pack too. Rows written here would collide with it when the conversation comes back.
  refuseArchived(ctx, sessionId);
  if (!swNative().swValidIds(db, [idValue(sessionId), ...items.map(item => idValue(item.delegationId))])) throw new Error('delegation_texts: invalid id'); // Internal invariant. Callers supply only recorded IDs. This message is internal.
  check(swNative().swPutDelegationTexts(db, [sessionId, JSON.stringify(items)]));
}

export function removeDelegationTexts(db: SessionDb, sessionId: string): void {
  check(swNative().swRemoveDelegationTexts(db, [sessionId]));
}

export function removedChildDelegations(db: SessionDb, parentId: string): Array<{ sessionId: string; sessionTitle: string; delegations: Delegation[] }> {
  return swRead(check(swNative().swRemovedChildren(db, [parentId])));
}

export function removedDelegationBody(db: SessionDb, sessionId: unknown, delegationId: unknown): { task: string; result: string; partialResult?: string } | undefined {
  const [row] = readRemovedDelegationRecords(db, idValue(sessionId), idValue(delegationId));
  if (!row) return undefined;
  const fields = { task: row.task, result: row.result ?? undefined, partialResult: row.partial || undefined };
  const item = row.command ? redactProviderKeysDeep(fields) : fields;
  const result = row.unfinished
    ? engineText(ENGINE_TEXT.delivery, row.language).partialBody(item.partialResult!)
    : item.result ?? '';
  return { task: item.task, result, ...(item.partialResult ? { partialResult: item.partialResult } : {}) };
}

export function pruneDelegationRecords(db: SessionDb, keep: Map<string, Set<string>>): void {
  const kept = JSON.stringify(Object.fromEntries([...keep].map(([id, ids]) => [id, [...ids]])));
  check(swNative().swPruneDelegations(db, [kept]));
}

export function saveSessionWithDefaultFolder(db: SessionDb, ctx: SaveState, session: Session, folderValue: SessionFolder, projectValue: Project): void {
  if (ctx.isTemporary(session.id)) throw new ctx.TemporaryWriteError();
  const folder = recordText(db, 'folder', JSON.stringify(folderValue));
  const { rolePolicyRaw = projectValue.rolePolicy, ...fields } = projectValue as Project & { rolePolicyRaw?: unknown };
  const project = recordText(db, 'project', JSON.stringify({ ...fields, rolePolicy: rolePolicyRaw }));
  const rows = new SaveRows();
  writeSession(db, ctx, session, false, undefined, rows);
  commitSessions(db, ctx, rows, () => swNative().swSaveDefaultFolder(db, [folderValue.id, folder], [projectValue.id, project], ...rows.sessionValues()));
}

export function saveSessionWithWorktree(db: SessionDb, ctx: SaveState, session: Session, value: WorktreeRecord, inside?: () => void): void {
  if (ctx.isTemporary(session.id)) throw new ctx.TemporaryWriteError();
  const worktree = recordText(db, 'worktree', JSON.stringify(value));
  const rows = new SaveRows();
  const removed = ctx.removed.has(session.id);
  if (!removed) writeSession(db, ctx, session, false, undefined, rows);
  commitSessions(db, ctx, rows, () => swNative().swSaveWorktree(db, ...rows.sessionValues(), [value.id, worktree], ...rows.linkedValues()), removed ? undefined : inside);
}

export function readDraft(db: SessionDb, ctx: SaveState, sessionId: string): Draft {
  if (ctx.isTemporary(sessionId)) return ctx.temporaryLedger.readDraft(sessionId);
  return JSON.parse(check(swNative().swReadDraft(db, [sessionId, '', ''])).draft);
}

export function saveDraft(db: SessionDb, ctx: SaveState, sessionId: string, text: string, expectedRevision: number): Draft {
  if (ctx.isTemporary(sessionId)) { ctx.refuseEndedTemporary(sessionId); return ctx.temporaryLedger.saveDraft(sessionId, text, expectedRevision); }
  // Most saves need only one number. Zero means nothing was written, so defer to the full transaction.
  if (typeof text === 'string' && Number.isSafeInteger(expectedRevision) && !ctx.removed.has(sessionId)) {
    const revision = swNative().swQuickDraft(db, sessionId, text, expectedRevision);
    if (revision > 0) return { text, revision };
    if (revision < 0) check(swNative().swDraftError(db, -revision));
  }
  const saved = check(swNative().swSaveDraft(db, [
    sessionId, typeof text === 'string' && typeof expectedRevision === 'number' ? String(expectedRevision) : '', String(text), String(Number(ctx.removed.has(sessionId))),
  ]));
  return { text, revision: saved.value };
}

function retract(db: SessionDb, ctx: SaveState, session: Session, action: 'withdraw' | 'cancel', turnId: string | undefined, text: string, revision: number,
  refs: Array<{ hostId: string; requestId: string }>, missing?: { hostId: string; requestIds: string[] }): boolean {
  const now = new Date().toISOString();
  const rows = new SaveRows();
  writeSession(db, ctx, session, false, undefined, rows);
  const updates = refs.flatMap(ref => [now, ref.hostId, ref.requestId, session.id]);
  const tombstones: string[] = [];
  if (missing) for (const requestId of missing.requestIds) {
    const payload = JSON.stringify({ v: 1, kind: 'send', sessionId: session.id, requestId, withdrawn: true });
    tombstones.push(idValue(missing.hostId), idValue(requestId), session.id, payload, now);
  }
  const native = swNative();
  const run = action === 'withdraw' ? native.swWithdrawTurn : native.swCancelSentTurn;
  if (commitSessions(db, ctx, rows, () => run(db, [session.id, String(revision), text], ...rows.sessionValues(), updates, tombstones)).code === 19) return false;
  if (turnId !== undefined) {
    try { unlinkSync(join(ctx.outcomeDirectory, `${session.id}-${turnId}.json`)); } catch { /* Leftover files are harmless. */ }
  }
  return true;
}

export function withdrawTurn(db: SessionDb, ctx: SaveState, session: Session, turnId: string, draftText: string, expectedRevision: number, receipts: Array<{ hostId: string; requestId: string }>,
  discarded?: { hostId: string; requestIds: string[] }): boolean {
  if (!ctx.removed.has(session.id)) refuseArchived(ctx, session.id);
  const ready = swNative().swRetractReady(db, ctx.removed.has(session.id), idValue(draftText),
    typeof draftText === 'string' ? countValue(expectedRevision) : '', turnId ?? '', session.turns.map(turn => turn.id));
  if (!ready) return false;
  if (ready === 2) throw new Error(/* i18n-keep: Internal invariant failure log */ '거둘 글을 입력칸에 돌려놓을 수 없어.');
  if (ready === 3) throw new Error(/* i18n-keep: Internal invariant failure log */ '거둘 요청이 대화에 남아 있어.');
  if (ctx.isTemporary(session.id)) {
    if (ctx.endedTemporaryIds.has(session.id)) return false;
    if (ctx.temporaryLedger.readDraft(session.id).revision !== expectedRevision) return false;
    ctx.temporaryLedger.saveDraft(session.id, draftText, expectedRevision);
    ctx.temporaryLedger.withdrawReceipts(session.id, receipts);
    return true;
  }
  return retract(db, ctx, session, 'withdraw', turnId, draftText, expectedRevision, receipts, discarded);
}

export function cancelSentTurn(db: SessionDb, ctx: SaveState, next: Session, removedTurnId: string | undefined, draftText: string, expectedRevision: number, receipts: Array<{ hostId: string; requestId: string }>,
  tombstones?: { hostId: string; requestIds: string[] }): boolean {
  if (!ctx.removed.has(next.id)) refuseArchived(ctx, next.id);
  const ready = swNative().swRetractReady(db, ctx.removed.has(next.id), idValue(draftText),
    typeof draftText === 'string' ? countValue(expectedRevision) : '', removedTurnId ?? '', next.turns.map(turn => turn.id));
  if (!ready) return false;
  if (ready === 2) throw new Error(/* i18n-keep: Internal check failure log. UI text comes from the code. */ '취소한 글을 입력칸에 돌려놓을 수 없어.');
  if (ready === 3) throw new Error(/* i18n-keep: Internal check failure log. UI text comes from the code. */ '취소할 요청이 대화에 남아 있어.');
  if (ctx.isTemporary(next.id)) {
    if (ctx.endedTemporaryIds.has(next.id)) return false;
    if (ctx.temporaryLedger.readDraft(next.id).revision !== expectedRevision) return false;
    ctx.temporaryLedger.saveDraft(next.id, draftText, expectedRevision);
    ctx.temporaryLedger.withdrawReceipts(next.id, receipts);
    return true;
  }
  return retract(db, ctx, next, 'cancel', removedTurnId, draftText, expectedRevision, receipts, tombstones);
}

function checkAcceptReady(ready: number): void {
  if (ready === 27) throw new WireError(wire('wireRecords.store.sendDraftRevisionInvalid'), '전송할 초안의 저장 버전을 확인할 수 없어.');
  if (ready === 28) throw new WireError(wire('wireRecords.store.requestSessionRemoved'), '삭제한 대화라 요청을 받지 않았어.');
}

/** The new turn is the final save row. Native admission adds it to the full
 * group only after validating the reservation. Retries reuse its original text. */
export function acceptTurn(db: SessionDb, ctx: SaveState, session: Session, command: TurnAdmission, blocked: boolean): void {
  const { turn, spec } = command;
  const temporary = ctx.isTemporary(session.id);
  const input = turnStartInput(session, command, blocked, temporary);
  input.revision = spec.draftRevision === undefined ? '' : countValue(spec.draftRevision);
  input.removed = !temporary && ctx.removed.has(session.id);
  input.archived = !temporary && ctx.packs.has(session.id);
  const rows = new SaveRows();
  let text = '';
  if (!blocked && !temporary && !input.removed && !input.archived) {
    turnInput(rows, session, FULL);
    const flags = undefinedText(turn);
    if (flags) {
      rows.plan.push(rows.texts.length, -1, -1, flags);
      rows.plan[4] = rows.plan.length;
    }
    text = storedText(turn);
    planHead(rows, session);
    for (const ref of input.receipts) ref.at = new Date().toISOString();
    input.headOrder = Object.keys(session).filter(key => !['turns', 'delegations', 'compactions'].includes(key)).map(key => JSON.stringify(key));
  }
  const native = turnStartNative();
  let changes: TurnChanges;
  commitSessions(db, ctx, rows, () => {
    const result = native.swStartTurn(db, input, text, ...rows.sessionValues());
    // Preflight refusals never reached the transaction or its fingerprint caches.
    if (result.conflict || result.saved.code === 27 || result.saved.code === 28 || result.saved.code === 29) rows.targets.clear();
    if (result.conflict) throw new WireError(wire('wireWork.recovery.pendingChanged'), '이어 가기 예약이 바뀌어 시작하지 않았어.');
    if (!blocked && temporary) ctx.refuseEndedTemporary(session.id);
    if (result.saved.code === 29) throw archivedError();
    checkAcceptReady(result.saved.code);
    changes = result.changes;
    return result.saved;
  });
  if (blocked) return;
  if (temporary) {
    for (const { hostId, requestId, state, executionId, rebind } of changes!.receipts) {
      ctx.temporaryLedger.acceptReceipt({ hostId, requestId, state, executionId, ...(rebind ? { rebind: true as const } : {}) }, session.id);
    }
    ctx.temporaryLedger.clearDraftIfSent(session.id, spec.draftRevision, spec.text);
  }
  publishTurnStart(session, turn, changes!);
}

export function accept(db: SessionDb, ctx: SaveState, session: Session, draftRevision?: number, sentText?: string, receipt?: ReceiptAccept | ReceiptAccept[], currentTurnId?: string): Draft {
  const ready = swNative().swAcceptReady(db, ctx.removed.has(session.id), draftRevision === undefined ? '' : countValue(draftRevision));
  if (ctx.isTemporary(session.id)) {
    ctx.refuseEndedTemporary(session.id);
    if (ready === 27) throw new WireError(wire('wireRecords.store.sendDraftRevisionInvalid'), '전송할 초안의 저장 버전을 확인할 수 없어.');
    if (receipt) {
      for (const item of Array.isArray(receipt) ? receipt : [receipt]) ctx.temporaryLedger.acceptReceipt(item, session.id);
    }
    return ctx.temporaryLedger.clearDraftIfSent(session.id, draftRevision, sentText ?? session.turns.at(-1)?.prompt);
  }
  checkAcceptReady(ready);
  refuseArchived(ctx, session.id);
  const revision = String(draftRevision ?? '');
  const rows = new SaveRows();
  if (currentTurnId === undefined) writeSession(db, ctx, session, false, undefined, rows);
  else saveTurn(db, ctx, session, currentTurnId, true, rows);
  if (receipt) for (const item of Array.isArray(receipt) ? receipt : [receipt]) acceptReceiptInTx(db, rows, item, session.id);
  let draft: string[] | undefined;
  return JSON.parse(commitSessions(db, ctx, rows, () => swNative().swAccept(db,
    draft ??= [session.id, revision, JSON.stringify(sentText ?? null), JSON.stringify(session.turns.at(-1)?.prompt ?? null)], ...rows.sessionValues(), rows.accept,
    [session.id, revision, ''])).draft);
}

export function prepareReceipt(db: SessionDb, ctx: SaveState, receipt: StoredReceipt): 'created' | 'same' {
  if (ctx.isTemporary(receipt.sessionId)) { ctx.refuseEndedTemporary(receipt.sessionId); return ctx.temporaryLedger.prepareReceipt(receipt); }
  const revision = String(receipt.draftRevision ?? '');
  const result = check(swNative().swPrepareReceipt(db, [receipt.sessionId, revision, ''],
    [receipt.hostId, receipt.requestId, receipt.contentHash, receipt.sessionId, receipt.canonicalPayload, revision, String(receipt.bootGeneration), receipt.preparedAt, receipt.kind, receipt.state, String(Number(ctx.removed.has(receipt.sessionId)))]));
  return result.value === 1 ? 'created' : 'same';
}

export function readReceipt(db: SessionDb, ctx: SaveState, hostId: string, requestId: string): StoredReceipt | null {
  if (!swNative().swValidIds(db, [idValue(hostId), idValue(requestId)])) throw new WireError(wire('wireRecords.store.receiptIdInvalid'), '접수 번호를 확인할 수 없어.');
  // Temporary conversation receipts live only in memory. Random request IDs keep the two ledgers distinct.
  const temporary = ctx.temporaryLedger.readReceipt(hostId, requestId);
  if (temporary) return temporary;
  return swRead<StoredReceipt>(check(swNative().swReceipt(db, [hostId, requestId])))[0] ?? null;
}

export function listPreparedReceipts(db: SessionDb, ctx: SaveState, hostId: string, sessionId: string): StoredReceipt[] {
  if (!swNative().swValidIds(db, [idValue(hostId), idValue(sessionId)])) throw new WireError(wire('wireRequests.service.receiptListUnknown'), '접수 목록을 확인할 수 없어.');
  if (ctx.isTemporary(sessionId)) return ctx.temporaryLedger.listPreparedReceipts(hostId, sessionId);
  return swRead<StoredReceipt>(check(swNative().swPrepared(db, [hostId, sessionId])));
}

export function listAllPreparedReceipts(db: SessionDb, ctx: SaveState, hostId: string, keep: (receipt: StoredReceipt) => boolean): StoredReceipt[] {
  if (!swNative().swValidIds(db, [idValue(hostId)])) throw new WireError(wire('wireRequests.service.receiptListUnknown'), '접수 목록을 확인할 수 없어.');
  const stored = swRead<StoredReceipt>(check(swNative().swAllPrepared(db, [hostId]))).map(item => [item, keep(item)]);
  const temporary = ctx.temporaryLedger.listAllPreparedReceipts(hostId).map(item => [item, keep(item)]);
  return swRead<StoredReceipt>(check(swNative().swMergePrepared(db, [JSON.stringify(stored), JSON.stringify(temporary)])));
}

export function discardReceipts(db: SessionDb, ctx: SaveState, hostId: string, sessionId: string, requestIds: string[]): string[] {
  if (!swNative().swValidIds(db, [idValue(hostId), idValue(sessionId), ...requestIds.map(idValue)])) throw new WireError(wire('wireRecords.store.receiptIdInvalid'), '접수 번호를 확인할 수 없어.');
  if (!requestIds.length) return [];
  if (ctx.isTemporary(sessionId)) return ctx.temporaryLedger.discardReceipts(hostId, sessionId, requestIds);
  const now = new Date().toISOString();
  return check(swNative().swDiscardReceipts(db, requestIds.flatMap(id => [now, hostId, id, sessionId]))).rows;
}

export function dismissReceipts(db: SessionDb, ctx: SaveState, hostId: string, sessionId: string, requestIds: string[]): string[] {
  if (!swNative().swValidIds(db, [idValue(hostId), idValue(sessionId), ...requestIds.map(idValue)])) throw new WireError(wire('wireRecords.store.receiptIdInvalid'), '접수 번호를 확인할 수 없어.');
  if (!requestIds.length) return [];
  if (ctx.isTemporary(sessionId)) return ctx.temporaryLedger.dismissReceipts(hostId, sessionId, requestIds);
  const now = new Date().toISOString();
  return check(swNative().swDismissReceipts(db, requestIds.flatMap(id => [now, hostId, id, sessionId]))).rows;
}

export function recoverReceiptsOnBoot(db: SessionDb, ctx: SaveState, hostId: string, bootGeneration: number): void {
  if (!swNative().swValidGeneration(db, idValue(hostId), countValue(bootGeneration))) throw new Error(/* i18n-keep: Internal invariant failure log */ '기동 세대를 확인할 수 없어.');
  check(swNative().swRecoverReceipts(db, [hostId, String(bootGeneration)]));
}

export function markReceiptDispatched(db: SessionDb, ctx: SaveState, hostId: string, requestIds: string | string[], bootGeneration: number): void {
  if (!swNative().swValidGeneration(db, idValue(hostId), countValue(bootGeneration))) throw new WireError(wire('wireRecords.store.receiptIdInvalid'), '접수 번호를 확인할 수 없어.');
  const ids = typeof requestIds === 'string' ? [requestIds] : requestIds;
  const targets = swNative().swDispatchTargets(db, ids.map(idValue),
    ids.map(id => String(Number(!!ctx.temporaryLedger.readReceipt(hostId, idValue(id))))));
  if (targets.code === 33) throw new WireError(wire('wireRecords.store.receiptIdInvalid'), '접수 번호를 확인할 수 없어.');
  if (targets.temporary.length) ctx.temporaryLedger.markReceiptDispatched(hostId, targets.temporary, bootGeneration);
  if (!targets.rows.length) return;
  const now = new Date().toISOString();
  check(swNative().swMarkDispatched(db, targets.rows.flatMap(id => [hostId, id, now, String(bootGeneration)])));
}

export function acceptReceiptInTx(db: SessionDb, rows: SaveRows, receipt: ReceiptAccept, sessionId: string): void {
  rows.accept.push(receipt.hostId, receipt.requestId, sessionId, receipt.state, new Date().toISOString(), receipt.executionId ?? '', String(Number(Boolean(receipt.rebind))));
}

export function completeReceiptInTx(db: SessionDb, rows: SaveRows, hostId: string, requestId: string, executionId: string): void {
  rows.complete.push(hostId, requestId, executionId, new Date().toISOString());
}

export function wasRemoved(db: SessionDb, ctx: SaveState, sessionId: string): boolean { return ctx.removed.has(sessionId); }

export function remove(db: SessionDb, ctx: SaveState, sessionId: string, turnIds: string[], kept: KeptFiles | null, importedOrigin?: string): void {
  if (ctx.isTemporary(sessionId)) throw new ctx.TemporaryWriteError();
  if (!swNative().swValidIds(db, [idValue(sessionId), ...turnIds.map(idValue)])) throw new WireError(wire('wireRecords.store.removeIdsInvalid'), '지울 대화와 요청 번호를 확인해 줘.');
  const rawKept = kept ? JSON.stringify(kept) : '';
  if (kept) recordText(db, 'keptFiles', rawKept);
  const now = new Date().toISOString();
  check(swMaskedArchive(db, pairs => swNative().swRemove(db, [sessionId], [sessionId, pairs],
    [sessionId, rawKept], [importedOrigin ?? '', now])));
  ctx.removed.add(sessionId);
  ctx.forget(sessionId);
  ctx.packs.drop(sessionId);
}

/** Delete the result files of a removed conversation. Call only once its removal outlasts a power loss. */
export function removeOutcomes(ctx: SaveState, sessionId: string): void {
  let removed = 0;
  for (const name of readdirSync(ctx.outcomeDirectory)) {
    if (!name.startsWith(`${sessionId}-`)) continue;
    try { unlinkSync(join(ctx.outcomeDirectory, name)); removed++; } catch { /* A leftover file never brings the conversation back. */ }
  }
  if (removed) { try { ctx.syncOutcomeDirectory(); } catch { /* Deletions still stand. */ } }
}

function sameOutcome(db: SessionDb, a: unknown, b: unknown): boolean {
  return check(swNative().swSameOutcome(db, [JSON.stringify(a ?? null), JSON.stringify(b ?? null)])).value === 1;
}

/** Whether next may be written over the result kept in stored. restSame is the caller's comparison of the other fields. */
function keepsResult(stored: Turn, next: Turn, restSame: boolean): boolean {
  const reply = (turn: Turn) => JSON.stringify(turn.reply ?? null);
  // Usage is a flat record. Sorted keys ignore their order, as sameOutcome does.
  const usage = (turn: Turn) => JSON.stringify(turn.usage ?? null, turn.usage ? Object.keys(turn.usage).sort() : undefined);
  return swNative().swKeepsResult(reply(stored), reply(next), usage(stored), usage(next), restSame);
}

/** Whether an archived result file holds exactly this stored turn. */
export function outcomeMatches(db: SessionDb, raw: string, sessionId: string, turn: Turn): boolean {
  const outcome = archivedOutcome(db, raw);
  return outcome.sessionId === sessionId && sameOutcome(db, outcome.turn, turn);
}

/** Fields that identify one received result. Later saves can add notices to the same turn. */
function resultOf(turn: Turn) {
  return { attemptId: turn.attemptId, engineTurnId: turn.engineTurnId, status: turn.status, completedAt: turn.completedAt, reply: turn.reply, usage: turn.usage };
}

export function finish(db: SessionDb, ctx: SaveState, session: Session, turn: Turn, receipt?: { hostId: string; requestId: string } | Array<{ hostId: string; requestId: string }>): void {
  const temporarySession = ctx.isTemporary(session.id);
  if (temporarySession) ctx.refuseEndedTemporary(session.id);
  else if (ctx.removed.has(session.id)) return;
  else refuseArchived(ctx, session.id); // Before the result file is written. The caller keeps the result and tries again.
  const binding = session.engineThreads?.[threadSlot((turn.execution?.engine ?? session.engine ?? 'codex') as EngineId, turn.execution?.account?.id)];
  const outcome = archivedOutcome(db, JSON.stringify({ sessionId: session.id, turn, threadId: binding?.threadId,
    costTotalUsd: binding?.threadId ? binding.costTotalUsd : undefined }));
  const original = session.turns[firstPosition(db, ctx, session.turns, outcome.turn.id)];
  const fields = (item: Turn | undefined) => item && ({
    attemptId: item.attemptId, prompt: item.prompt, createdAt: item.createdAt, engineTurnId: item.engineTurnId,
    execution: item.execution, attachments: item.attachments,
  });
  const match = check(swNative().swMatchTurn(db, [JSON.stringify(fields(original) ?? null), JSON.stringify(fields(outcome.turn))])).value;
  if (match === 2) throw new WireError(wire('wireRecords.store.archivedResultMismatch'), '보관한 결과와 원래 요청의 내용이 달라. 기존 기록을 보존하고 반영을 멈췄어.');
  const target = match === 1 ? original : undefined;
  if (!sameOutcome(db, target, outcome.turn)) {
    throw new WireError(wire('wireRecords.store.resultRunMismatch'), '확정할 결과가 현재 대화의 실행과 일치하지 않아.');
  }
  if (temporarySession) {
    if (receipt) for (const item of Array.isArray(receipt) ? receipt : [receipt]) {
      ctx.temporaryLedger.completeReceipt(item.hostId, item.requestId, turn.id);
    }
    return;
  }
  const path = join(ctx.outcomeDirectory, `${session.id}-${turn.id}.json`);
  let existing: Outcome | undefined;
  try { existing = archivedOutcome(db, readFileSync(path, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  // The file is removed once SQLite holds the result, so compare a repeated save with the stored turn. A file can still
  // be there, and then only the stored answer and usage decide: a matching file says nothing about them.
  const kept = finishedTurn(db, session.id, turn.id);
  if ((existing && !keepsResult(existing.turn, outcome.turn, sameOutcome(db, existing, outcome)))
    || (kept && !keepsResult(kept, outcome.turn, !!existing || sameOutcome(db, resultOf(kept), resultOf(outcome.turn))))) {
    throw new WireError(wire('wireRecords.store.resultAlreadyKept'), '같은 요청 번호에 다른 결과가 이미 보관돼 있어. 기존 결과는 덮어쓰지 않았어.');
  }
  if (!existing) {
    // Retain failed temporary files as evidence. Use a different name for the next retry.
    const temporary = `${path}.${randomUUID()}.pending`;
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(fd, JSON.stringify(outcome), 'utf8');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temporary, path);
  }
  // Sync the directory before updating SQLite even when retrying a previously retained result.
  ctx.syncOutcomeDirectory();
  // After retaining the result, commit session and receipt completion in one transaction.
  const rows = new SaveRows();
  if (receipt) for (const item of Array.isArray(receipt) ? receipt : [receipt]) completeReceiptInTx(db, rows, item.hostId, item.requestId, turn.id);
  writeSession(db, ctx, session, false, undefined, rows);
  commitSessions(db, ctx, rows, () => swNative().swFinish(db, rows.complete, ...rows.sessionValues()));
  ctx.outcomeSettled(path);
}
